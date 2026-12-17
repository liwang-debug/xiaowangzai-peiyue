// 本集剧情分析：对白 SRT（按时间线时间）+ 剧本/梗概 → 大模型 → 配乐方案（风格 + 时间线拐点）→ Suno 提示词。
// 支持 DeepSeek 和 OpenAI（GPT），都是 OpenAI 兼容的 chat/completions 接口，用户自己的 API Key。纯 fetch，UXP 和 Node 都能跑。
'use strict';
const { compilePlan, clock } = require('./score.js');

const PROVIDERS = {
  deepseek: { label: 'DeepSeek', url: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat' },
  openai: { label: 'GPT', url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4.1-mini' },
};
const KINDS = ['underlay', 'build', 'accent', 'silence', 'release'];
const MAX_SRT_CHARS = 14000;

const stamp = (seconds) => { const tenths = Math.round(seconds * 10); return `${clock(tenths / 10)}.${tenths % 10}`; };

// SRT → [{ start, end, text }]，时间是「从序列开头算」的时间线秒数。
// 从时间码 01:00:00:00 起算导出的字幕（全部晚于序列长度）会自动减掉整小时，对齐到时间线。
function srtLines(source, duration) {
  const blocks = String(source ?? '').replace(/\r/g, '').split(/\n\s*\n/);
  const time = /(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})/;
  const seconds = (h, m, s, ms) => Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms.padEnd(3, '0')) / 1000;
  let lines = [];
  for (const block of blocks) {
    const rows = block.split('\n');
    const at = rows.findIndex((row) => time.test(row));
    if (at < 0) continue;
    const m = rows[at].match(time);
    const text = rows.slice(at + 1).join(' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (text) lines.push({ start: seconds(m[1], m[2], m[3], m[4]), end: seconds(m[5], m[6], m[7], m[8]), text });
  }
  if (lines.length && Number.isFinite(duration)) {
    const first = Math.min(...lines.map((line) => line.start));
    if (first >= duration && first >= 3600) {
      const offset = Math.floor(first / 3600) * 3600;
      const ms = (value) => Math.round(value * 1000) / 1000;
      lines = lines.map((line) => ({ ...line, start: ms(line.start - offset), end: ms(line.end - offset) }));
    }
    lines = lines.filter((line) => line.start < duration).map((line) => ({ ...line, end: Math.min(line.end, duration) }));
  }
  return lines.sort((a, b) => a.start - b.start);
}

function transcript(lines) {
  let out = '';
  for (const line of lines) {
    const row = `[${stamp(line.start)}–${stamp(line.end)}] ${line.text}\n`;
    if (out.length + row.length > MAX_SRT_CHARS) { out += '…（后面的对白太长已省略）\n'; break; }
    out += row;
  }
  return out;
}

function messages({ duration, name, lines, synopsis }) {
  const system = [
    '你是短剧配乐导演。根据本集对白和剧情，规划一条贯穿全集的纯音乐配乐。',
    '所有时间都用「时间线时间」：从序列开头算起的秒数，范围 0 到序列总长，和下面字幕方括号里的时间一致。',
    '只输出一个 JSON 对象，不要任何其他文字，格式：',
    '{"brief":"中文 2–4 句：本集剧情走向和整体音乐方向",',
    ' "style":"English, one sentence: genre, instrumentation, tempo/feel, overall arc",',
    ' "cues":[{"time":秒数(数字),"kind":"underlay|build|accent|silence|release","event":"中文：这一刻发生了什么","emotion":"中文：情绪","music":"English: what the music does here","confidence":"sure|review"}]}',
    '要求：cues 4–12 个，按时间排序，第一个 time 为 0；拐点放在剧情真正转折处（揭露、冲突、反转、情绪落点、结尾），对白密集处用 underlay 并保持克制；',
    '不确定的拐点 confidence 写 review；不要人声和歌词。',
  ].join('\n');
  const user = [
    `序列：${name || '本集'}，总长 ${duration.toFixed(1)} 秒（${clock(duration)}）。`,
    synopsis ? `剧本 / 梗概：\n${String(synopsis).trim().slice(0, 6000)}` : '剧本 / 梗概：（未提供）',
    lines.length ? `对白字幕（时间线时间）：\n${transcript(lines)}` : '对白字幕：（未提供）',
  ].join('\n\n');
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

function parsePlan(content) {
  const raw = String(content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('分析结果不是 JSON，请再点一次分析。');
  try { return JSON.parse(raw.slice(start, end + 1)); } catch { throw new Error('分析结果不是合法 JSON，请再点一次分析。'); }
}

const clean = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

// 校验并整理：时间夹在 0..duration，按时间排序去重，类型不认识的当 underlay
function normalize(plan, duration) {
  const style = clean(plan?.style, 400);
  const brief = clean(plan?.brief, 600);
  const cues = [];
  for (const cue of Array.isArray(plan?.cues) ? plan.cues : []) {
    let time = typeof cue?.time === 'number' ? cue.time : Number(String(cue?.time ?? '').trim());
    if (!Number.isFinite(time) && typeof cue?.time === 'string') {
      const m = cue.time.match(/^(\d+):(\d{1,2}(?:\.\d+)?)$/);
      if (m) time = Number(m[1]) * 60 + Number(m[2]);
    }
    if (!Number.isFinite(time)) continue;
    time = Math.min(Math.max(0, time), Math.max(0, duration - 0.5));
    const music = clean(cue.music, 220);
    if (!music) continue;
    cues.push({ time, kind: KINDS.includes(cue.kind) ? cue.kind : 'underlay', music, event: clean(cue.event, 80) || '—', emotion: clean(cue.emotion, 40) || '—',
      confidence: cue.confidence === 'review' ? 'review' : 'sure' });
  }
  cues.sort((a, b) => a.time - b.time);
  const unique = cues.filter((cue, i) => i === 0 || cue.time - cues[i - 1].time >= 1).slice(0, 12);
  if (!style || !unique.length) throw new Error('分析结果缺少风格或拐点，请再点一次分析。');
  if (unique[0].time > 0.5) unique.unshift({ ...unique[0], time: 0, kind: 'underlay', event: '开场', confidence: 'review' });
  return { style, brief, cues: unique };
}

// 返回 { brief, cues（给「配乐拐点」框的中文行）, prompt（给 Suno 的英文提示词）, plan }
async function analyzeEpisode({ fetch: fetcher, provider = 'deepseek', key, model, duration, name, srt, synopsis }) {
  const conf = PROVIDERS[provider];
  if (!conf) throw new Error('不认识的分析模型。');
  if (!key || !String(key).trim()) throw new Error(`请先在「设置」里填 ${conf.label} 的 API Key。`);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('请先读取序列。');
  const lines = srt ? srtLines(srt, duration) : [];
  if (!lines.length && !String(synopsis ?? '').trim()) throw new Error('请先载入对白 SRT，或粘贴本集剧本 / 梗概。');
  const response = await fetcher(conf.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${String(key).trim()}` },
    body: JSON.stringify({ model: (model && String(model).trim()) || conf.model, temperature: 0.4, response_format: { type: 'json_object' },
      messages: messages({ duration, name, lines, synopsis }) }),
  });
  let data = null;
  try { data = JSON.parse(await response.text()); } catch { /* 下面按状态码报错 */ }
  if (!response.ok) {
    const detail = data?.error?.message ? `：${String(data.error.message).slice(0, 160)}` : '';
    if (response.status === 401) throw new Error(`${conf.label} API Key 无效或已过期${detail}`);
    if (response.status === 402 || response.status === 429 && /quota|balance|insufficient/i.test(detail)) throw new Error(`${conf.label} 余额或额度不足${detail}`);
    if (response.status === 404 || response.status === 400 && /model/i.test(detail)) throw new Error(`${conf.label} 模型名不可用，请在设置里改模型名${detail}`);
    throw new Error(`${conf.label} 返回 HTTP ${response.status}${detail}`);
  }
  const plan = normalize(parsePlan(data?.choices?.[0]?.message?.content), duration);
  const { prompt } = compilePlan(duration, plan);
  const cues = plan.cues.map((cue) => `${stamp(cue.time)} ${cue.event} · ${cue.emotion}${cue.confidence === 'review' ? '（待确认）' : ''} — ${cue.music}`).join('\n');
  const brief = [plan.brief, `风格：${plan.style}`].filter(Boolean).join('\n');
  return { brief, cues, prompt, plan, lines: lines.length };
}

// 写词（Suno 官方没有写词工具时用）：返回 { title, lyrics }
async function writeLyrics({ fetch: fetcher, provider = 'deepseek', key, model, idea }) {
  const conf = PROVIDERS[provider];
  if (!conf) throw new Error('不认识的分析模型。');
  if (!key) throw new Error(`请先在「设置」里填 ${conf.label} 的 API Key。`);
  const response = await fetcher(conf.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${String(key).trim()}` },
    body: JSON.stringify({ model: (model && String(model).trim()) || conf.model, temperature: 0.8, response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: '你是流行歌曲作词人。根据灵感写一首可以直接交给 Suno 演唱的原创中文歌词。只输出 JSON：{"title":"歌名","lyrics":"歌词，用 [Verse] [Pre-Chorus] [Chorus] [Bridge] [Outro] 分段，每段 2–6 行"}。不要抄现成歌词。' },
        { role: 'user', content: `灵感：${String(idea).slice(0, 1000)}` },
      ] }),
  });
  let data = null;
  try { data = JSON.parse(await response.text()); } catch { /* 下面报错 */ }
  if (!response.ok) throw new Error(`${conf.label} 写词失败（HTTP ${response.status}）${data?.error?.message ? `：${String(data.error.message).slice(0, 160)}` : ''}`);
  const parsed = parsePlan(data?.choices?.[0]?.message?.content);
  const lyrics = typeof parsed.lyrics === 'string' ? parsed.lyrics.trim().slice(0, 5000) : '';
  if (!lyrics) throw new Error(`${conf.label} 没写出歌词，请再点一次。`);
  return { title: typeof parsed.title === 'string' ? parsed.title.trim().slice(0, 80) : '', lyrics };
}

module.exports = { analyzeEpisode, writeLyrics, srtLines, normalize, parsePlan, PROVIDERS };
