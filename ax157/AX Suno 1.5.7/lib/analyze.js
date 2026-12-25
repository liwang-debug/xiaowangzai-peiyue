// 本集剧情分析：对白 SRT（按时间线时间）+ 剧本/梗概 → 大模型 → 配乐方案（风格 + 时间线剧情点）→ Suno 提示词。
// 模型由曲库后台统一设置和调用（本机已登录的 GPT、OpenAI 或 DeepSeek），这里只管拼提问、校验结果。
'use strict';
const { compilePlan, clock, beatLimit, keepBeats } = require('./score.js');
const { MOODS, MOOD_BY_ID } = require('./localLibrary.js');
const { scriptRows } = require('./tree.js');
const { FUNCTIONS, TASTE, JUDGE } = require('./musicSkill.js');

const KINDS = ['underlay', 'build', 'accent', 'silence', 'release'];
const MAX_SRT_CHARS = 14000;
const MAX_SCRIPT_CHARS = 16000;
// 分段方法、剧情功能和声音偏好来自用户的配乐 skill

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

// 真实剪辑写成几行给模型看：同一条素材连着的镜头并成一行
function cutText(cut) {
  const short = (value) => String(Math.round(value * 10) / 10);
  const rows = [];
  for (const shot of cut?.shots ?? []) {
    const last = rows[rows.length - 1];
    if (last && last.name === shot.name && last.track === shot.track && shot.start - last.end < 0.1) { last.end = shot.end; last.cuts.push(shot.start); } else rows.push({ ...shot, cuts: [] });
  }
  const out = rows.slice(0, 150).map((row) => `[${short(row.start)}–${short(row.end)}] ${row.track > 1 ? `V${row.track} 叠在上面 ` : ''}${row.name || '无名素材'}${row.cuts.length ? `（中间切点 ${row.cuts.map(short).join('、')}）` : ''}`);
  if (rows.length > 150) out.push('…（后面的镜头太多已省略）');
  if (cut?.inner?.length) out.push(`这些镜头里面的画面切换点：${cut.inner.slice(0, 120).map(short).join('、')}`);
  if (cut?.extra?.length) out.push(`听到的、剧本里没有的台词：${cut.extra.slice(0, 20).map((item) => `${short(item.time)} ${item.text.slice(0, 60)}`).join('；')}`);
  if (cut?.quiet?.length) out.push(`没有同期声的地方：${cut.quiet.slice(0, 30).map(([from, to]) => `${short(from)}–${short(to)}`).join('、')}`);
  if (cut?.markers?.length) out.push(`剪辑师打的标记：${cut.markers.slice(0, 40).map((mark) => `${short(mark.time)} ${mark.text.slice(0, 60)}`).join('；')}`);
  return out.join('\n');
}

// 剧情点离切点 1 秒以内就落在切点上
function snapToCut(time, cut) {
  let best = time;
  let near = 1;
  for (const start of [...(cut?.shots ?? []).map((shot) => shot.start), ...(cut?.inner ?? [])]) {
    const gap = Math.abs(start - time);
    if (gap < near) { near = gap; best = start; }
  }
  return best;
}

// 连着 3 秒以上没人说话的地方，音乐可以多做一点
function pauses(lines, duration) {
  const out = [];
  let last = 0;
  for (const line of [...lines, { start: duration, end: duration }]) {
    if (line.start - last >= 3) out.push(`${stamp(last)}–${stamp(line.start)}`);
    last = Math.max(last, line.end);
  }
  return out;
}

function messages({ duration, name, lines, synopsis, cut }) {
  const timeline = cutText(cut);
  const system = [
    '你是短剧配乐导演。按下面的顺序想，最后只交结果：',
    '1. 通读本集，弄清观众从头到尾经历了什么：每一阶段他们从什么感受走到什么感受、还不知道什么。',
    '2. 按观众体验把本集划成几个连续的音乐段落。一段是一整段连续配乐（或明确的留白），不是一个镜头、一句台词或一个动作。',
    '3. 给每段定剧情功能和表达变体，再推导音乐：音色、节奏、动态，以及在哪件事上进入、变化、退出。',
    ...JUDGE,
    ...TASTE,
    '所有时间都用「时间线时间」：从序列开头算起的秒数，范围 0 到序列总长，和下面字幕方括号里的时间一致。',
    ...(timeline ? [
      '下面的「真实时间线」是已经剪好的画面，时间以它为准，剧本只负责告诉你发生了什么。先把剧本对到时间线上：素材名里的段号（S01、S02、粗接 等）按剧本先后对应，再参考字幕、标记，以及台词量（英文约每秒 2.5 词）估每段演到剧本哪里。',
      ...(lines.length ? ['- 有对白字幕时，字幕是成片里真正说出来的时间，比段号和台词量都准：先把剧本每句台词对到字幕，动作描写落在它前后两句台词之间，再用画面切换点定到具体哪一下。转折点按成片里真正发生的时刻写。'] : []),
      '- 剧本里有、时间线上没有放的内容（删掉的或还没剪到的）不写进剧情点，也不写进 brief；看不出演到哪里时按段号和台词量判断，confidence 写 review。',
      '- 剧情点的 time 落在对应的切点或台词起点上，不要平均分；镜头密的地方戏在加速，长镜头和没有同期声的地方可以给音乐更多空间或留白。',
    ] : []),
    '只输出一个 JSON 对象，不要任何其他文字，格式：',
    '{"brief":"中文 2–4 句：本集剧情走向、观众的情绪路线和整体音乐方向",',
    ' "style":"English, one sentence: era and genre, palette, pulse/tempo feel, overall arc",',
    ' "avoid":"English, one short sentence: only the real risks of this episode (e.g. no victory fanfare before the reveal)",',
    ' "cues":[{"time":秒数(数字),"line":剧本行号(整数),"kind":"underlay|build|accent|silence|release",',
    '  "function":"剧情功能","variant":"表达变体，中文 8 字以内","event":"中文 16 字以内：这个剧情点发生了什么，也就是音乐进入的事件","emotion":"中文 10 字以内：观众此刻的感受",',
    '  "path":"中文一句：观众从……到……，还不知道……","change":"中文 30 字以内：这段里音乐在哪件事上怎么变，没有就写延续","exit":"中文 24 字以内：在哪件事上怎么退出或接到下一段（延续、减薄、硬切、交叉淡化、留白）",',
    '  "music":"English, under 200 characters: palette, pulse, dynamics and development of the whole passage","piece":第几首音乐(1–5),"moods":["最贴近的 1–2 个音乐类型 id"],"confidence":"sure|review"}]}',
    `先通读全剧，结合成片时间线、对白和画面确定关键转折。每集至少 3 首，最多 ${Math.max(3, Math.min(5, Math.floor(duration / 15)))} 首。优先按冲突目标、人物关系、情绪方向或场景氛围的转折换曲。剧情平稳时按铺垫、发展、收束的叙事进程安排三首，沿用同一音乐动机，不虚构转折，不机械均分。piece 从 1 开始，沿时间线保持或加 1，每首至少一个剧情点，换首的第一个剧情点写准确起点。${duration>=45?'每首至少 15 秒。':'短集分三首，允许时间线单段短于 15 秒。'}`,
    `moods 只能从这些 id 里选，用来在现成歌曲里找合适的：${MOODS.map((mood) => `${mood.id}=${mood.label}`).join('、')}。`,
    `剧情功能从这里选，都不合适再自拟：${FUNCTIONS.join('、')}。`,
    `段落要求：整集至少 3 个剧情点，最多 ${beatLimit(duration)} 个，按时间排序，第一段 time 为 0。`,
    '只有观众的认知、局面或情绪大方向变了才换段（来了威胁、答案揭晓、局势反转、做出决定、结尾悬念）。同一场冲突里你来我往、连续几个动作都在一段里；一次重音、短暂停顿写进 change，不另开一段。',
    '全集最重要的反转或兑现必须单独一段。音乐服务观众感受，不是照着人物表面情绪走；不能提前泄露还没揭晓的答案；局部胜利不写成全剧胜利。',
    'style、music、avoid、change、exit 都只写音乐本身，密度和音区给对白留空间。保持全频清晰、自然明亮的高频与清楚的起音。转折用节奏、动机、配器、和声表达，不写压低音量、侧链、扫频、低通、闷音这类混音效果。',
    '剧本每行前面有行号，line 写这一段从哪一行开始，随时间递增；没有剧本就不写 line。',
    '看不懂剧情、拿不准该不该换段时 confidence 才写 review，只是时间靠估算不算。默认纯器乐、没有歌词；只有剧情真的需要（如成年、清醒、自愿的亲密戏）才在那一段的 music 里写 wordless vocals，并在 brief 里说明哪一段用无词吟唱。',
  ].join('\n');
  const user = [
    `序列：${name || '本集'}，总长 ${duration.toFixed(1)} 秒（${clock(duration)}）。`,
    timeline ? `真实时间线（秒，画面到 ${duration.toFixed(1)} 秒结束）：\n${timeline}` : '',
    synopsis ? `剧本 / 梗概（行号| 内容）：\n${numbered(synopsis)}` : '剧本 / 梗概：（未提供）',
    lines.length ? `对白字幕（时间线时间）：\n${transcript(lines)}${pauses(lines, duration).length ? `没有台词的地方：${pauses(lines, duration).join('、')}` : ''}` : '对白字幕：（未提供）',
  ].filter(Boolean).join('\n\n');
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
function normalize(plan, duration, cut) {
  const style = clean(plan?.style, 400);
  const brief = clean(plan?.brief, 600);
  const avoid = clean(plan?.avoid, 200);
  const cues = [];
  for (const cue of Array.isArray(plan?.cues) ? plan.cues : []) {
    let time = typeof cue?.time === 'number' ? cue.time : Number(String(cue?.time ?? '').trim());
    if (!Number.isFinite(time) && typeof cue?.time === 'string') {
      const m = cue.time.match(/^(\d+):(\d{1,2}(?:\.\d+)?)$/);
      if (m) time = Number(m[1]) * 60 + Number(m[2]);
    }
    if (!Number.isFinite(time)) continue;
    time = Math.min(Math.max(0, snapToCut(time, cut)), Math.max(0, duration - 0.5));
    const music = clean(cue.music, 220);
    if (!music) continue;
    const line = Number.isInteger(cue.line) && cue.line > 0 ? cue.line - 1 : undefined;
    cues.push({ time, line, kind: KINDS.includes(cue.kind) ? cue.kind : 'underlay', music, event: [[clean(cue.function, 12), clean(cue.variant, 12)].filter(Boolean).join('·'), clean(cue.event, 40)].filter(Boolean).join('：') || '开场',
      piece: Number.isInteger(cue.piece) ? cue.piece : undefined, moods: (Array.isArray(cue.moods) ? cue.moods : []).filter((id) => MOOD_BY_ID.has(id)).slice(0, 2), path: clean(cue.path, 90), change: clean(cue.change, 60), exit: clean(cue.exit, 60), emotion: clean(cue.emotion, 40) || '—',
      confidence: cue.confidence === 'review' ? 'review' : 'sure' });
  }
  cues.sort((a, b) => a.time - b.time);
  const unique = keepBeats(cues, duration);
  if (!style || !unique.length) throw new Error('分析结果缺少风格或剧情点，请再点一次分析。');
  if (unique[0].time > 0.5) unique.unshift({ ...unique[0], time: 0, kind: 'underlay', line: 0, event: '开场', confidence: 'review' });
  return { style, brief, avoid, cues: unique };
}

// 返回 { brief, cues（给「剧情点」框的中文行）, prompt（给 Suno 的英文提示词）, plan }
// ask(messages, temperature) → 模型回复正文，由曲库后台去问
async function analyzeEpisode({ ask, duration, name, srt, synopsis, cut }) {
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('请先读取序列。');
  const lines = srt ? srtLines(srt, duration) : [];
  if (!lines.length && !String(synopsis ?? '').trim()) throw new Error('请先载入对白 SRT，或粘贴本集剧本 / 梗概。');
  const plan = normalize(parsePlan(await ask(messages({ duration, name, lines, synopsis, cut }), 0.4)), duration, cut);
  const { prompt } = compilePlan(duration, plan);
  const label = (cue) => `${cue.event} · ${cue.emotion}${cue.confidence === 'review' ? '（待确认）' : ''} — ${cue.music}`;
  const cues = plan.cues.map((cue) => `${stamp(cue.time)} ${label(cue)}`).join('\n');
  const marks = Object.fromEntries(plan.cues.map((cue) => [label(cue), { line: cue.line, kind: cue.kind, piece: cue.piece, moods: cue.moods, path: cue.path, change: cue.change, exit: cue.exit }]));   // 左右对照图用
  const brief = [plan.brief, `风格：${plan.style}`, plan.avoid && `避开：${plan.avoid}`].filter(Boolean).join('\n');
  return { brief, cues, prompt, plan, marks, lines: lines.length };
}

module.exports = { analyzeEpisode, srtLines, normalize, parsePlan, numbered, cutText };
