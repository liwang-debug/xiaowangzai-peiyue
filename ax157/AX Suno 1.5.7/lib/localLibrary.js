// 本地音乐库：文件名 / 目录 / ID3 标签 → 情绪标签；剧情拐点 → 库内曲目打分匹配。
// 纯函数，不碰 UXP 文件系统，Node 里可直接测。
'use strict';
const { beatLimit, keepBeats } = require('./score.js');

const AUDIO_EXT = ['mp3', 'wav', 'm4a', 'aac', 'aif', 'aiff', 'flac', 'ogg', 'wma'];
const MAX_TRACKS = 4000;
const MAX_DEPTH = 8;

const extOf = (path) => {
  const match = /\.([a-z0-9]+)$/i.exec(String(path ?? ''));
  return match ? match[1].toLowerCase() : '';
};
const isAudio = (path) => AUDIO_EXT.includes(extOf(path));

function baseName(path) {
  const text = String(path ?? '').replace(/\\/g, '/');
  return text.split('/').at(-1) ?? '';
}

function stemOf(path) {
  return baseName(path).replace(/\.[a-z0-9]+$/i, '');
}

// 目录名参与分类：音乐库常见「电影配乐/悬疑/紧张-追逐.mp3」
function dirNames(path, root, depth = 3) {
  const text = String(path ?? '').replace(/\\/g, '/');
  const rootText = String(root ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  const rest = rootText && text.toLowerCase().startsWith(rootText.toLowerCase()) ? text.slice(rootText.length) : text;
  const parts = rest.split('/').filter(Boolean);
  return parts.slice(0, Math.max(0, parts.length - 1)).slice(-depth);
}

// 情绪 / 场景词表：words 里的词命中文件名、目录或 ID3 流派就给对应标签。
// energy 0–1（0 最安静，1 最炸），kinds 是这个情绪最常出现的拐点类型。
const MOODS = [
  { id: 'hero', label: '反击爽·英雄', energy: 0.95, kinds: ['accent', 'build'],
    words: ['反击', '爽', '燃', '英雄', '热血', '帅', '解气', '逆袭', 'boss', 'hero', 'heroic', 'battle', 'fight', 'action', 'rock', 'power'] },
  { id: 'epic', label: '史诗宏大', energy: 0.82, kinds: ['accent', 'build', 'release'],
    words: ['史诗', '宏大', '庄严', '命运', '交响', '管弦', 'epic', 'orchestral', 'cinematic', 'trailer', 'choir', 'anthem'] },
  { id: 'cool', label: '帅气酷感', energy: 0.8, kinds: ['build', 'accent'],
    words: ['酷', '帅气', '走位', '张力', '低音贝斯', 'cool', 'swagger', 'groove', 'bass', 'trap', 'beat'] },
  { id: 'jazz', label: '高贵典雅爵士', energy: 0.45, kinds: ['underlay'],
    words: ['爵士', '典雅', '高贵', '豪门', '宴会', '优雅', 'jazz', 'swing', 'lounge', 'classy', 'elegant'] },
  { id: 'hope', label: '温暖有希望', energy: 0.55, kinds: ['underlay', 'release'],
    words: ['希望', '温暖', '阳光', '重新开始', '治愈', '希望感', 'hope', 'hopeful', 'warm', 'uplift', 'sunrise', 'inspire'] },
  { id: 'magic', label: '魔法梦幻', energy: 0.45, kinds: ['underlay'],
    words: ['魔法', '梦幻', '仙境', '闪亮', '奇妙', 'magic', 'magical', 'fairy', 'whimsy', 'wonder', 'dream'] },
  { id: 'club', label: '夜店蹦迪', energy: 0.95, kinds: ['build', 'accent'],
    words: ['夜店', '蹦迪', '派对', '狂欢', 'club', 'edm', 'house', 'party', 'dance', 'techno', 'rave'] },
  { id: 'sadpop', label: '流行伤感', energy: 0.3, kinds: ['underlay', 'release'],
    words: ['伤感', '失恋', '离别', '难过', 'sad', 'sadpop', 'melancholy', 'breakup', 'ballad'] },
  { id: 'campus', label: '校园轻浪漫', energy: 0.5, kinds: ['underlay'],
    words: ['校园', '青春', '青涩', '甜美', 'campus', 'school', 'youth', 'innocent', 'teen'] },
  { id: 'cute', label: '可爱喜剧', energy: 0.55, kinds: ['underlay', 'accent'],
    words: ['可爱', '喜剧', '搞笑', '俏皮', '诙谐', '萌', 'cute', 'comedy', 'quirky', 'playful', 'funny', 'cartoon'] },
  { id: 'love', label: '坠入爱河', energy: 0.35, kinds: ['underlay'],
    words: ['爱河', '心动', '四目相对', '浪漫', '恋爱', 'romance', 'romantic', 'love', 'tender', 'slow'] },
  { id: 'grief', label: '沉重伤心', energy: 0.22, kinds: ['underlay', 'release'],
    words: ['沉重', '伤心', '悲', '心碎', '压抑', '遗憾', 'grief', 'sorrow', 'tragic', 'tear', 'mourn', 'cello'] },
  { id: 'tension', label: '紧张推高', energy: 0.8, kinds: ['build', 'accent'],
    words: ['紧张', '危机', '逼近', '推高', '压迫', '加速', 'tension', 'tense', 'thriller', 'suspense-build', 'pressure', 'chase'] },
  { id: 'suspense', label: '悬疑怀疑', energy: 0.55, kinds: ['build', 'underlay'],
    words: ['悬疑', '怀疑', '算计', '暗流', '不安', 'suspense', 'mystery', 'mysterious', 'eerie', 'unsettle', 'noir'] },
  { id: 'weird', label: '奇怪黑帮', energy: 0.5, kinds: ['underlay'],
    words: ['奇怪', '古怪', '黑帮', '荒诞', '小人物', 'weird', 'quirky-dark', 'mafia', 'gangster', 'whistle', 'clarinet'] },
  { id: 'doom', label: '悲鸣诀别', energy: 0.28, kinds: ['release', 'underlay'],
    words: ['悲鸣', '诀别', '葬礼', '痛彻', '哀伤', 'doom', 'elegy', 'funeral', 'requiem', 'violin', 'lament'] },
  { id: 'rising', label: '悲伤渐起', energy: 0.5, kinds: ['build'],
    words: ['渐起', '渐强', '慢慢上升', '情绪推高', 'rising', 'build-up', 'build', 'gradual'] },
  { id: 'airy', label: '空灵轻快', energy: 0.4, kinds: ['underlay'],
    words: ['空灵', '轻快', '氛围', '清晨', '放空', '干净', 'airy', 'ambient', 'ethereal', 'airy-pop', 'chill'] },
  { id: 'ethnic', label: '民族战争', energy: 0.9, kinds: ['accent', 'build'],
    words: ['民族', '战争', '战鼓', '千军万马', '号角', 'ethnic', 'war', 'drum', 'percussion', 'tribal', 'horn'] },
  { id: 'christmas', label: '圣诞节', energy: 0.55, kinds: ['underlay'],
    words: ['圣诞', '节日', '团聚', 'christmas', 'xmas', 'holiday', 'jingle', 'sleigh'] },
  { id: 'calm', label: '舒缓恬静', energy: 0.25, kinds: ['underlay'],
    words: ['舒缓', '恬静', '安静', '放松', '日常', '温和', 'calm', 'quiet', 'relax', 'gentle', 'soft', 'peaceful', 'acoustic'] },
  { id: 'rain', label: '雨天回忆', energy: 0.3, kinds: ['underlay', 'release'],
    words: ['雨天', '回忆', '往事', '孤独', '雨', 'rain', 'memory', 'nostalgia', 'lonely', 'piano'] },
  { id: 'vocal', label: '人声歌曲', energy: 0.6, kinds: ['accent', 'build'],
    words: ['人声', '女声', '男声', '演唱', '歌曲', 'vocal', 'vocalist', 'singer', 'voice'] },
  { id: 'horror', label: '恐怖惊悚', energy: 0.7, kinds: ['build', 'accent'],
    words: ['恐怖', '惊悚', '灵异', '诡异', 'horror', 'scary', 'creepy', 'dissonant', 'stab'] },
  { id: 'documentary', label: '纪实叙事', energy: 0.35, kinds: ['underlay'],
    words: ['纪实', '叙事', '纪录', '讲述', 'documentary', 'narrative', 'story', 'underscore', 'score'] },
];

const MOOD_BY_ID = new Map(MOODS.map((mood) => [mood.id, mood]));

// 强弱词：直接决定 energy，比情绪词更准
const ENERGY_HIGH = ['快节奏', '强烈', '爆', '震撼', '高潮', '激烈', '疾', 'fast', 'intense', 'hard', 'heavy', 'loud', 'driving', 'high-energy'];
const ENERGY_LOW = ['慢', '安静', '轻柔', '舒缓', '极简', '克制', '空', 'slow', 'quiet', 'subtle', 'minimal', 'soft', 'sparse', 'low'];

function wordsOf(text) {
  return String(text ?? '').toLowerCase().split(/[\s,，、.。;；:：|/\\\-_—()[\]{}"'“”·+&!?！？#]+/).filter((word) => word.length >= 2);
}

function hitsIn(text, word) {
  const haystack = String(text ?? '').toLowerCase();
  const needle = String(word ?? '').toLowerCase();
  if (needle.length < 2) return false;
  if (/[\u4e00-\u9fa5]/.test(needle)) return haystack.includes(needle);
  // 英文词只按整词匹配（前后不能紧挨字母），否则 war 会命中 warm、rain 会命中 training
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z])${escaped}(?![a-z])`).test(haystack);
}

// 一条曲目的标签：{ tags:[moodId], labels:[中文], keywords:[命中的词], energy, moodText }
function tag(text) {
  const source = String(text ?? '');
  const tags = [];
  const keywords = [];
  for (const mood of MOODS) {
    for (const word of mood.words) {
      if (!hitsIn(source, word)) continue;
      keywords.push(word);
      if (!tags.includes(mood.id)) tags.push(mood.id);
      break;
    }
  }
  const high = ENERGY_HIGH.filter((word) => hitsIn(source, word)).length;
  const low = ENERGY_LOW.filter((word) => hitsIn(source, word)).length;
  let energy;
  if (high || low) energy = Math.max(0.05, Math.min(0.98, (high - low) / Math.max(1, high + low) * 0.45 + 0.5));
  else if (tags.length) energy = tags.reduce((sum, id) => sum + MOOD_BY_ID.get(id).energy, 0) / tags.length;
  else energy = 0.5;
  return { tags, labels: tags.map((id) => MOOD_BY_ID.get(id).label), keywords, energy: Math.round(energy * 100) / 100 };
}

function makeTrack({ path, root, genre, title, artist, llmTags, custom }) {
  if (!isAudio(path)) return null;
  const dirs = dirNames(path, root);
  const name = baseName(path);
  const stem = stemOf(path);
  // 文件名同时拆出「-」「_」分隔的段，方便命中「悬疑_紧张_追逐」这类命名
  const washed = [stem, genre, title, artist, dirs.join(' '), (llmTags ?? []).join(' '), custom].filter(Boolean).join(' ');
  const base = tag(washed);
  const extra = (llmTags ?? []).map((id) => String(id).toLowerCase().trim())
    .filter((id) => MOOD_BY_ID.has(id) && !base.tags.includes(id));
  const tags = [...base.tags, ...extra];
  const labels = extra.length ? [...base.labels, ...extra.map((id) => MOOD_BY_ID.get(id).label)] : base.labels;
  const energy = extra.length
    ? Math.round(avg([base.energy, ...extra.map((id) => MOOD_BY_ID.get(id).energy)]) * 100) / 100
    : base.energy;
  return {
    path, name, root: String(root ?? ''), dirs, stem,
    title: String(title ?? '').trim(), artist: String(artist ?? '').trim(), genre: String(genre ?? '').trim(),
    tags: [...new Set(tags)], labels: [...new Set(labels)], keywords: base.keywords, energy,
    llmTags: extra, custom: String(custom ?? '').trim(), search: washed.toLowerCase(),
  };
}

const avg = (numbers) => (numbers.length ? numbers.reduce((a, b) => a + b, 0) / numbers.length : 0);

function mergeTags(track, extraIds) {
  const ids = [...new Set([...(track.tags ?? []), ...extraIds.filter((id) => MOOD_BY_ID.has(id))])];
  return { ...track, tags: ids, labels: ids.map((id) => MOOD_BY_ID.get(id).label) };
}

// ---------- 剧情拐点 ----------

const KIND_LABEL = { underlay: '铺底', build: '推进', accent: '爆发', silence: '留白', release: '收束' };
const KIND_ENERGY = { underlay: 0.32, build: 0.78, accent: 0.92, silence: 0.05, release: 0.4 };

// 「00:31 真相揭露，音乐抬起」/「[01:02.5] 反派登场 · 压制 — strings rise」→ [{ time, text }]
function parseCues(source) {
  const lines = String(source ?? '').replace(/\r/g, '').split('\n');
  const cues = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const stamp = /^\[?\s*(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?(?:[.,](\d{1,3}))?\s*\]?\s*[-—–]?\s*(.*)$/.exec(trimmed);
    if (!stamp) continue;
    const big = stamp[3] === undefined ? Number(stamp[1]) : Number(stamp[1]) * 60 + Number(stamp[2]);
    const small = stamp[3] === undefined ? Number(stamp[2]) : Number(stamp[3]);
    if (small >= 60) continue;
    const time = big * 60 + small + (stamp[4] ? Number(String(stamp[4]).padEnd(3, '0')) / 1000 : 0);
    let text = (stamp[5] ?? '').trim();
    let kind;
    for (const [key, word] of Object.entries(KIND_LABEL)) {
      if (text.startsWith(word)) { kind = key; text = text.slice(word.length).replace(/^[\s:：·—-]+/, ''); break; }
    }
    if (!Number.isFinite(time) || time < 0) continue;
    cues.push({ time: Math.round(time * 1000) / 1000, text: text || trimmed, kind });
  }
  cues.sort((a, b) => a.time - b.time);
  return cues.filter((cue, index) => index === 0 || cue.time - cues[index - 1].time >= 0.5);
}

function cueFromPlan(cue) {
  return {
    time: Number(cue.time) || 0,
    text: [cue.event, cue.emotion, cue.music].filter(Boolean).join(' '),
    kind: cue.kind,
  };
}

function cueText(cue) {
  return `${cue.text ?? ''} ${KIND_LABEL[cue.kind] ?? ''}`.toLowerCase();
}

// ---------- 打分匹配 ----------

function scoreTrack(track, cue, { used = 0 } = {}) {
  const text = cueText(cue);
  const reasons = [];
  let score = 0;
  for (const id of track.tags ?? []) {
    const mood = MOOD_BY_ID.get(id);
    if (!mood) continue;
    const direct = mood.words.filter((word) => hitsIn(text, word)).length;
    if (direct) { score += 3 * Math.min(direct, 3); reasons.push(mood.label); }
    else if (hitsIn(text, mood.label)) { score += 2; reasons.push(mood.label); }
  }
  for (const word of track.keywords ?? []) if (hitsIn(text, word)) { score += 2; if (!reasons.includes(word)) reasons.push(word); }
  const want = KIND_ENERGY[cue.kind] ?? 0.55;
  const fit = 1 - Math.abs((track.energy ?? 0.5) - want);
  score += fit * 4.5;
  if (cue.kind) {
    const moods = (track.tags ?? []).map((id) => MOOD_BY_ID.get(id)).filter(Boolean);
    if (moods.some((mood) => mood.kinds.includes(cue.kind))) { score += 2; }
  }
  if (used) score -= Math.min(used, 3) * 1.6;      // 同一首重复铺，轻微降权
  if (track.custom) score += 0.5;                   // 人工确认过的标签更可信
  const total = Math.max(0, Math.round(score * 10) / 10);
  return { score: total, reasons: [...new Set(reasons)].slice(0, 4), energyFit: Math.round(fit * 100) / 100 };
}

// 一首歌配一段戏合不合适：按这段的剧情点取平均分，类型和分析给的 moods 对上的最优先；带人声、比这段短的往后排
function songFit({ song, track }, cues, length) {
  const each = cues.map((cue) => {
    const base = scoreTrack(track, cue);
    if (!cue.moods?.length) return base;
    const same = cue.moods.filter((id) => track.tags.includes(id));
    // 分析给了类型就以类型为准，文字碰巧对上的不算理由
    return { score: base.score + same.length * 8, reasons: same.map((id) => MOOD_BY_ID.get(id).label) };
  });
  let score = avg(each.map((item) => item.score));
  if (track.tags.includes('vocal')) score -= 4;
  if (Number.isFinite(song.duration) && song.duration < length - 2) score -= 3;
  return { score, reasons: [...new Set(each.flatMap((item) => item.reasons))].slice(0, 3) };
}

// Suno 一次出两版，歌名或提示词一样。有一个相同就算同一首歌
function songKeys(song) {
  const title = String(song.title ?? '').toLowerCase().replace(/[\s_-]*[（(\[]?\s*(?:v|ver\.?|version|版本?)\s*\d+\s*[）)\]]?\s*$/i, '').replace(/\s+/g, ' ').trim();
  const prompt = String(song.prompt ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  return [title && !/^(untitled|未命名|无标题)$/.test(title) ? `t:${title}` : '', prompt.length >= 40 ? `p:${prompt}` : ''].filter(Boolean);
}

// items: [{ song, track }] → 最合适的几首 [{ song, reasons }]。类型一个都对不上的、短于 shortest 秒的不推荐。
// 同一首歌只留最合适的一版；合适程度差不多时，优先给不同类型的
function pickSongs(items, cues, length, shortest = length * 0.6, count = 3) {
  if (!cues.length) return [];
  const left = items.filter(({ song }) => !Number.isFinite(song.duration) || song.duration >= shortest).map((item) => ({ song: item.song, ...songFit(item, cues, length) })).filter((item) => item.reasons.length && item.score > 0)
    .sort((a, b) => b.score - a.score);
  const picked = [];
  const used = new Set();
  // 和已选的某一首类型重合多少：0 完全不同，1 完全一样
  const alike = (item) => Math.max(0, ...picked.map((one) => item.reasons.filter((x) => one.reasons.includes(x)).length / new Set([...item.reasons, ...one.reasons]).size));
  while (picked.length < count) {
    let best = null;
    for (const item of left) {
      if (songKeys(item.song).some((key) => used.has(key)) || picked.includes(item)) continue;
      const value = item.score - alike(item) * 4;
      if (!best || value > best.value) best = { item, value };
    }
    if (!best) break;
    picked.push(best.item);
    for (const key of songKeys(best.item.song)) used.add(key);
  }
  return picked;
}

// cues × tracks → [{ cue, track, score, reasons, weak }]，greedy 按分数挑，默认不重复用同一首。
// ban(cue, track) 返回 true 表示这首不能用于该拐点（界面上「换一首」）。
function matchCues(cues, tracks, { reuse = false, minScore = 0, ban } = {}) {
  const pool = tracks.filter((track) => track && track.path);
  if (!pool.length) return [];
  const usage = new Map();
  const picked = [];
  for (const cue of [...cues].sort((a, b) => a.time - b.time)) {
    // cue.tags：这段只在带这些标签的歌里挑；一首都没有时退回整个曲库（分数低会标「不太贴」）
    const wanted = Array.isArray(cue.tags) ? cue.tags : [];
    const pick = (strict) => {
      let best = null;
      for (const track of pool) {
        if (!reuse && usage.get(track.path)) continue;
        if (typeof ban === 'function' && ban(cue, track)) continue;
        if (strict && !(track.tags ?? []).some((id) => wanted.includes(id))) continue;
        const result = scoreTrack(track, cue, { used: usage.get(track.path) ?? 0 });
        if (!best || result.score > best.score) best = { ...result, track };
      }
      return best;
    };
    const best = (wanted.length && pick(true)) || pick(false);
    if (!best) break;
    usage.set(best.track.path, (usage.get(best.track.path) ?? 0) + 1);
    picked.push({ cue, track: best.track, score: best.score, reasons: best.reasons, energyFit: best.energyFit, weak: best.score < minScore });
  }
  return picked;
}

// ---------- 大模型打标（可选，只对文件名跑一次并缓存） ----------

const TAG_SYSTEM = [
  '你是影视配乐选曲师。给你一批本地音乐文件名（可能含中文关键词），给每一条打情绪/场景标签。',
  `标签只能从这里选，可多选：${MOODS.map((mood) => `${mood.id}（${mood.label}）`).join('、')}。`,
  '只输出 JSON：{"items":[{"i":序号(从 0 开始),"tags":["hero"],"energy":0到1的数字}]}。不要解释。',
  '拿不准就给最接近的一个标签，不认识的类型给空数组。',
].join('\n');

function tagMessages(names) {
  return [
    { role: 'system', content: TAG_SYSTEM },
    { role: 'user', content: names.map((name, i) => `${i}. ${name}`).join('\n') },
  ];
}

function parseTagResponse(content) {
  const raw = String(content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('打标结果不是 JSON，请再点一次。');
  let data;
  try { data = JSON.parse(raw.slice(start, end + 1)); } catch { throw new Error('打标结果不是合法 JSON，请再点一次。'); }
  const items = Array.isArray(data?.items) ? data.items : [];
  const out = new Map();
  for (const item of items) {
    const index = Number(item?.i);
    if (!Number.isInteger(index) || index < 0) continue;
    const tags = (Array.isArray(item.tags) ? item.tags : []).map((id) => String(id).toLowerCase().trim()).filter((id) => MOOD_BY_ID.has(id));
    const energy = Number(item.energy);
    out.set(index, { tags: [...new Set(tags)], energy: Number.isFinite(energy) ? Math.min(1, Math.max(0, energy)) : undefined });
  }
  return out;
}

// 分批请求，每批最多 60 条；onBatch 在每批完成后回调（写索引、刷新界面）
async function tagTracks({ fetch: fetcher, provider, key, model, url, tracks, onBatch, batch = 60 }) {
  if (!url) throw new Error('不认识的分析模型。');
  const names = tracks.map((track) => track.path);
  const result = new Map();
  for (let start = 0; start < names.length; start += batch) {
    const slice = names.slice(start, start + batch).map((path) => baseName(path));
    const response = await fetcher(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${String(key).trim()}` },
      body: JSON.stringify({
        model: model || undefined, temperature: 0.1, response_format: { type: 'json_object' },
        messages: tagMessages(slice),
      }),
    });
    const body = await response.text();
    let data = null;
    try { data = JSON.parse(body); } catch { /* 下面按状态码报错 */ }
    if (!response.ok) {
      const detail = data?.error?.message ? `：${String(data.error.message).slice(0, 160)}` : '';
      throw new Error(`打标失败（HTTP ${response.status}）${detail}`);
    }
    const parsed = parseTagResponse(data?.choices?.[0]?.message?.content);
    for (const [index, value] of parsed) {
      if (!value.tags.length) continue;
      const track = tracks[start + index];
      if (!track) continue;
      result.set(track.path, value.tags);
      if (onBatch) onBatch(track, value);
    }
  }
  return result;
}

// ---------- 剧本 → 配乐段落（每段带情绪标签） ----------

const KINDS = ['underlay', 'build', 'accent', 'silence', 'release'];

// 留白参与划分边界，但不占用曲目。后台和离线匹配共用相同的段落范围。
function musicCues(segments, allowed, duration) {
  const valid = segments.filter((seg) => Number.isFinite(seg.time) && seg.time >= 0 && seg.time < duration - 0.1)
    .sort((a, b) => a.time - b.time);
  return valid.map((seg, i) => ({ ...segmentCue(seg, allowed), end: valid[i + 1]?.time ?? duration }))
    .filter((cue) => cue.kind !== 'silence' && cue.end - cue.time >= 0.1);
}

// 按能量粗猜段落类型（没有模型时用）
function kindOfEnergy(energy) {
  if (energy >= 0.8) return 'accent';
  if (energy >= 0.6) return 'build';
  return 'underlay';
}

// 没有模型时的粗分：带时间就按时间；不带时间按段落均分到序列长度，标签用关键词词表
function scriptSegments(script, duration) {
  const source = String(script ?? '').replace(/\r/g, '').trim();
  if (!source) return [];
  const stamped = parseCues(source);
  if (stamped.length) {
    return stamped.map((cue) => {
      const hit = tag(cue.text);
      return { time: cue.time, text: cue.text.slice(0, 120), kind: cue.kind || kindOfEnergy(hit.energy), tags: hit.tags };
    });
  }
  let parts = source.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) parts = source.split('\n').map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) parts = source.split(/(?<=[。！？!?])/).map((part) => part.trim()).filter(Boolean);
  // 段数和模型分析一致，多的按顺序合并
  const count = Math.min(beatLimit(duration > 0 ? duration : 180), parts.length);
  const chunks = Array.from({ length: count }, (_, i) => parts.slice(Math.floor(i * parts.length / count), Math.floor((i + 1) * parts.length / count)).join(' '));
  const total = Number.isFinite(duration) && duration > 0 ? duration : count * 20;
  return chunks.map((text, i) => {
    const hit = tag(text);
    return { time: Math.round(total * i / count * 10) / 10, text: text.slice(0, 120), kind: kindOfEnergy(hit.energy), tags: hit.tags };
  });
}

const SCRIPT_SYSTEM = (duration) => [
  '你是短剧/影视配乐师。先通读剧本看懂整集走向，再按观众的感受变化把本集分成几个连续的音乐段落，一段用一首音乐，按这段要给观众的感受选情绪标签（不是照着人物表面情绪选）。',
  '只有观众的认知、局面或情绪大方向变了才换段；不要按句子、动作、镜头或说话人拆，同一场冲突合成一段。',
  `标签只能从这里选，每段 1–3 个：${MOODS.map((mood) => `${mood.id}（${mood.label}）`).join('、')}。`,
  'kind 从 underlay（铺底）/ build（推进）/ accent（爆发）/ silence（留白）/ release（收束）里选一个。',
  `全片 ${Math.round(duration)} 秒。剧本里带时间就用剧本时间；没带就按剧情在全片里的位置估算。第一段从 0 秒开始，整集最多 ${beatLimit(duration)} 段，宁少勿多。`,
  '只输出 JSON：{"segments":[{"time":秒数,"summary":"20 字以内的剧情","tags":["tension"],"kind":"build"}]}。不要解释。',
].join('\n');

function parseScriptResponse(content, duration) {
  let data = null;
  const text = String(content ?? '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  try { data = JSON.parse(start >= 0 && end > start ? text.slice(start, end + 1) : text); } catch { data = null; }
  const rows = Array.isArray(data?.segments) ? data.segments : [];
  const limit = Number.isFinite(duration) && duration > 0 ? duration : Infinity;
  // 模型有时返回分:秒，不能把无法解析的时间全部挤到开头。
  const segments = rows.map((row) => {
    const raw = row?.time;
    const time = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim()
      ? (raw.includes(':') ? parseCues(raw)[0]?.time : Number(raw)) : NaN;
    return { ...row, time };
  }).filter((row) => Number.isFinite(row.time) && row.time >= 0 && row.time < limit).map((row) => ({
    time: row.time,
    text: String(row?.summary ?? row?.text ?? '').trim().slice(0, 120),
    kind: KINDS.includes(row?.kind) ? row.kind : 'underlay',
    tags: [...new Set((Array.isArray(row?.tags) ? row.tags : []).map((id) => String(id).trim().toLowerCase()).filter((id) => MOOD_BY_ID.has(id)))].slice(0, 3),
  })).sort((a, b) => a.time - b.time);
  return Number.isFinite(limit) ? keepBeats(segments, limit) : segments;
}

// 大模型分析剧本：返回 [{ time, text, kind, tags }]
async function analyzeScript({ ask, script, duration }) {
  const source = String(script ?? '').trim();
  if (!source) throw new Error('先把剧本粘贴进来。');
  const content = await ask([{ role: 'system', content: SCRIPT_SYSTEM(duration) }, { role: 'user', content: source.slice(0, 14000) }], 0.3);
  const segments = parseScriptResponse(content, duration);
  if (!segments.length) throw new Error('模型没给出可用的段落，请再点一次分析。');
  return segments;
}

// 段落 → 匹配用的拐点：把标签的名字和关键词并进文本，打分时就会命中这些情绪
// allowed：「按标签筛选」里亮着的标签；这段只在这些标签（且是这段自己的标签）里挑歌
function segmentCue(segment, allowed) {
  const tags = (segment.tags ?? []).filter((id) => !allowed || allowed.has(id));
  const words = (allowed?.size ? tags : segment.tags ?? []).map((id) => MOOD_BY_ID.get(id)).filter(Boolean)
    .map((mood) => `${mood.label} ${mood.words.slice(0, 2).join(' ')}`);
  return { time: segment.time, kind: segment.kind, tags, text: [segment.text, ...words].filter(Boolean).join(' ') };
}

// 每个标签在库里有几首
function tagCounts(tracks) {
  const counts = new Map();
  for (const track of tracks ?? []) for (const id of track.tags ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
}

// ---------- 索引序列化 ----------

const INDEX_VERSION = 1;

function serialize({ folder, token, tracks }) {
  return JSON.stringify({
    version: INDEX_VERSION, folder: folder ?? '', token: token ?? '', scannedAt: Date.now(),
    tracks: tracks.map((track) => ({
      path: track.path, root: track.root, name: track.name, title: track.title, artist: track.artist,
      genre: track.genre, tags: track.tags, energy: track.energy, llmTags: track.llmTags, custom: track.custom,
    })),
  });
}

function deserialize(text) {
  let data;
  try { data = JSON.parse(String(text ?? '{}')); } catch { return { version: 0, folder: '', token: '', scannedAt: 0, tracks: [] }; }
  if (!data || typeof data !== 'object') return { version: 0, folder: '', token: '', scannedAt: 0, tracks: [] };
  const tracks = (Array.isArray(data.tracks) ? data.tracks : []).map((track) => {
    if (!track?.path || !isAudio(track.path)) return null;
    const rebuilt = makeTrack({ path: track.path, root: track.root, genre: track.genre, title: track.title, artist: track.artist, llmTags: track.llmTags, custom: track.custom });
    return rebuilt ? { ...rebuilt, tags: Array.isArray(track.tags) && track.tags.length ? track.tags : rebuilt.tags } : null;
  }).filter(Boolean);
  return { version: data.version ?? 0, folder: data.folder ?? '', token: data.token ?? '', scannedAt: data.scannedAt ?? 0, tracks };
}

function libraryStats(tracks) {
  const counts = new Map();
  for (const track of tracks) for (const id of track.tags ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
  return {
    total: tracks.length,
    tagged: tracks.filter((track) => (track.tags ?? []).length).length,
    label: tracks.filter((track) => track.title || track.artist).length,
    top: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([id, count]) => `${MOOD_BY_ID.get(id)?.label ?? id} ${count}`),
  };
}

module.exports = {
  songFit, pickSongs, songKeys,
  AUDIO_EXT, MAX_TRACKS, MAX_DEPTH, MOODS, MOOD_BY_ID, KIND_LABEL, KIND_ENERGY,
  extOf, isAudio, baseName, stemOf, dirNames, tag, makeTrack, mergeTags,
  parseCues, cueFromPlan, cueText, scoreTrack, matchCues,
  tagMessages, parseTagResponse, tagTracks,
  serialize, deserialize, libraryStats, INDEX_VERSION,
  scriptSegments, parseScriptResponse, analyzeScript, segmentCue, musicCues, tagCounts,
};
