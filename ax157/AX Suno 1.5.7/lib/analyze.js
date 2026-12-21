// 本集剧情分析：对白 SRT（按时间线时间）+ 剧本/梗概 → 大模型 → 配乐方案（风格 + 时间线拐点）→ Suno 提示词。
// 模型由曲库后台统一设置和调用（本机已登录的 GPT、OpenAI 或 DeepSeek），这里只管拼提问、校验结果。
'use strict';
const { compilePlan, clock } = require('./score.js');
const { scriptRows } = require('./tree.js');

const KINDS = ['underlay', 'build', 'accent', 'silence', 'release'];
const MAX_SRT_CHARS = 14000;
const MAX_SCRIPT_CHARS = 16000;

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

// 行号和面板左边那一列一致
function numbered(script) {
  return scriptRows(script).map((row, i) => `${i + 1}| ${row.who ? `${row.who}：` : ''}${row.text}`).join('\n').slice(0, MAX_SCRIPT_CHARS);
}

function messages({ duration, name, lines, synopsis }) {
  const system = [
    '你是短剧配乐导演。根据本集对白和剧情，规划一条贯穿全集的纯音乐配乐。',
    '所有时间都用「时间线时间」：从序列开头算起的秒数，范围 0 到序列总长，和下面字幕方括号里的时间一致。',
    '只输出一个 JSON 对象，不要任何其他文字，格式：',
    '{"brief":"中文 2–4 句：本集剧情走向和整体音乐方向",',
    ' "style":"English, one sentence: genre, instrumentation, tempo/feel, overall arc",',
    ' "cues":[{"time":秒数(数字),"line":剧本行号(整数),"kind":"underlay|build|accent|silence|release","event":"中文：这一刻发生了什么","emotion":"中文：情绪","music":"English: what the music does here","confidence":"sure|review"}]}',
    '要求：cues 4–12 个，按时间排序，第一个 time 为 0；拐点放在剧情真正转折处（揭露、冲突、反转、情绪落点、结尾），对白密集处用 underlay 并保持克制；',
    '剧本每行前面有行号，line 写这个拐点从哪一行开始，随时间递增；没有剧本就不写 line；',
    '不确定的拐点 confidence 写 review；不要人声和歌词。',
  ].join('\n');
  const user = [
    `序列：${name || '本集'}，总长 ${duration.toFixed(1)} 秒（${clock(duration)}）。`,
    synopsis ? `剧本 / 梗概（行号| 内容）：\n${numbered(synopsis)}` : '剧本 / 梗概：（未提供）',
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
    const line = Number.isInteger(cue.line) && cue.line > 0 ? cue.line - 1 : undefined;
    cues.push({ time, line, kind: KINDS.includes(cue.kind) ? cue.kind : 'underlay', music, event: clean(cue.event, 80) || '—', emotion: clean(cue.emotion, 40) || '—',
      confidence: cue.confidence === 'review' ? 'review' : 'sure' });
  }
  cues.sort((a, b) => a.time - b.time);
  const unique = cues.filter((cue, i) => i === 0 || cue.time - cues[i - 1].time >= 1).slice(0, 12);
  if (!style || !unique.length) throw new Error('分析结果缺少风格或拐点，请再点一次分析。');
  if (unique[0].time > 0.5) unique.unshift({ ...unique[0], time: 0, kind: 'underlay', line: 0, event: '开场', confidence: 'review' });
  return { style, brief, cues: unique };
}

// 返回 { brief, cues（给「配乐拐点」框的中文行）, prompt（给 Suno 的英文提示词）, plan }
// ask(messages, temperature) → 模型回复正文，由曲库后台去问
async function analyzeEpisode({ ask, duration, name, srt, synopsis }) {
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('请先读取序列。');
  const lines = srt ? srtLines(srt, duration) : [];
  if (!lines.length && !String(synopsis ?? '').trim()) throw new Error('请先载入对白 SRT，或粘贴本集剧本 / 梗概。');
  const plan = normalize(parsePlan(await ask(messages({ duration, name, lines, synopsis }), 0.4)), duration);
  const { prompt } = compilePlan(duration, plan);
  const label = (cue) => `${cue.event} · ${cue.emotion}${cue.confidence === 'review' ? '（待确认）' : ''} — ${cue.music}`;
  const cues = plan.cues.map((cue) => `${stamp(cue.time)} ${label(cue)}`).join('\n');
  const marks = Object.fromEntries(plan.cues.map((cue) => [label(cue), { line: cue.line, kind: cue.kind }]));   // 左右对照图用
  const brief = [plan.brief, `风格：${plan.style}`].filter(Boolean).join('\n');
  return { brief, cues, prompt, plan, marks, lines: lines.length };
}

module.exports = { analyzeEpisode, srtLines, normalize, parsePlan };
