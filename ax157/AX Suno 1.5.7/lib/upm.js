// UPM（Universal Production Music）没有公开接口：按剧情给出搜索词、打开它的网站，下载由用户在自己的账号里点。
// 搜索词 2026-12-25 在 UPM 网站逐个试过都有结果；词多了反而搜不到，所以最多两个词。
'use strict';
const TERMS = {
  hero: 'heroic triumph', epic: 'epic orchestral', cool: 'cool swagger', jazz: 'elegant jazz', hope: 'hopeful drama', magic: 'magical fantasy', club: 'club dance',
  sadpop: 'sad pop', campus: 'teen pop', cute: 'quirky comedy', love: 'romantic drama', grief: 'grief', tension: 'tense drama', suspense: 'suspense mystery',
  weird: 'mafia', doom: 'tragic strings', rising: 'emotional build', airy: 'ethereal', ethnic: 'war drums', christmas: 'christmas', calm: 'calm piano',
  rain: 'nostalgic piano', vocal: 'vocal ballad', horror: 'horror', documentary: 'documentary underscore',
};
// 10687 是网站「Version Type → Instrumental」的编号。整句是它的 Natural Language Search，登录后才有结果，筛选要在网页上自己选
function upmUrl(text, { sentence, instrumental, bpm } = {}) {
  const base = `https://www.universalproductionmusic.com/en-us/search?searchString=${encodeURIComponent(String(text).trim())}`;
  if (sentence) return `${base}&searchType=naturalLanguage&searchView=track&page=1`;
  return `${base}&searchType=keyword&sort=bestMatch&searchView=track&page=1${instrumental ? '&includedVersionTypes=10687' : ''}${bpm ? `&bpm=${encodeURIComponent(`[${bpm[0]} TO ${bpm[1]}]`)}` : ''}`;
}

// 每首的 UPM 找歌方案：按用户的「短剧声音导演」skill V2.1.2 的配乐规则和三段式检索提示词
const UPM_RULES = [
  'UPM 方案：同时给每首写一份在 Universal Production Music 曲库里找现成音乐的方案，放在 upm 里。按戏剧功能和剪辑结构选音乐，不是贴一个情绪标签：',
  '- label：这段戏的中文短名，2–6 个字，例如 嘲讽、宗师。',
  '- in / out：音乐真正进和出的时间，写时间线秒数，必须在这一首的范围内。台词或音效需要干净时可以晚进、早停，不必铺满；不要每个反应下面都铺满能量。',
  '- flow：中文 40 字以内，这段的功能，以及 起点 → 加压 → 目标情绪。style：中文 50 字以内，风格、主要乐器或质感、脉冲和能量走向。音乐要很快让人听懂，并在揭示或爽点之前转向。',
  '- handoff：中文 90 字以内，写清进点、第一个有用的变化、哪句台词让位、怎么停（骤停、硬切、淡出、留尾音），以及怎么交给下一首（骤停、交叉淡化、硬切或共用剪点）。留白能让揭示、拒绝、威胁或悬念更重时就写停多久、先回来的是什么。只写剧本和剧情点里有依据的。',
  '三段式检索提示词，全部用英文、可直接复制：',
  '- search（自然语言搜索）：一句完整的英文，写风格、主要乐器和质感、能量和场面，例如 heroic orchestral rock with heavy distorted guitar riffs and big brass, giant robot battle。',
  '- keywords（关键词）：2–4 行，每行 2–3 个词，一行搜一次，例如 hybrid action、epic action drums、action hits stops。UPM 要求每个词都匹配，写长了只剩一两首，所以不要逗号长串；也不用 wuxia 这类曲库里没有的词，不写 dramatic 这种单个大词。各行换不同角度：风格、乐器或鼓点、功能或结构。',
  '- 筛选：bpm 写 [最低, 最高]，跨度 20–30；mood 写 1–2 个英文情绪词，例如 Dark / Tense；avoid 写 0–3 个排除项，例如 no long intro、no trailer drums、no comedy。排除项只放在 avoid，绝不写进 search 和 keywords，写进搜索框会被当成要找的词。',
  '- listen：中文 50 字以内。这段需要特定结构时，写试听时怎么认出来，例如要对准击中那一帧的全乐队骤停：听 stop、break、pause，优先带分轨 stems 的版本；不需要就留空字符串。',
  '- 剧情或用户提到参考电影时，用乐器、脉冲、能量形状描述它的声音，不写片名、原声曲名。用户说不要的风格，任何一首都不再出现。',
  '- 各首功能要真的不同，不能把一首连续的音乐拆成几份。不编曲目名、艺人、版本或授权，也不写人物名。',
];
// 这部剧用户说过的口味（skill 的 project-ax65），只在认出是这部剧时加
const AX65 = [
  '这部剧用户明确说过的配乐口味（只用于 UPM 方案）：',
  '- 打斗：hybrid action，重鼓、失真低频、持续推进的暗色电子或工业脉冲，或失真吉他加大铜管加重鼓的管弦摇滚；要低频重量。不要以 dark techno 为主风格。',
  '- 主角高光：热血、推进，决定性接触的那一下全乐队骤停一次。这个手法用得多，一集最多一次，剧情不合适就不用。',
  '- 对峙、争执：紧张、冷，不要悲伤；争执下面不铺忧伤弦乐或钢琴。',
  '- 克制的悲痛：低、慢、庄重，悲伤压在下面。',
  '- 武术戏：在 hybrid action 里加中国乐器（taiko、erhu、dizi、guzheng、suona）；胜利用凯旋的中式管弦。',
];
const isAX65 = (...texts) => /AX65|\bwayne\b|韦恩|维恩/i.test(texts.filter(Boolean).join('\n'));
const upmRules = (...texts) => [...UPM_RULES, ...(isAX65(...texts) ? AX65 : [])];
const UPM_SHAPE = '"upm":{"label":"中文","in":7.7,"out":27.1,"flow":"中文","style":"中文","handoff":"中文","search":"English sentence","keywords":["two words","three word line"],"bpm":[80,100],"mood":"English","avoid":["no trailer drums"],"listen":"中文或空"}';

const clean = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const seconds = (value) => {
  const match = typeof value === 'string' && value.trim().match(/^(\d+):(\d+(?:\.\d+)?)$/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : typeof value === 'number' ? value : NaN;
};
// 模型写的方案整理成能用的；搜索词一个都没有就返回空，不影响 Suno 提示词
function upmPlan(raw, { start, end }) {
  if (!raw || typeof raw !== 'object') return undefined;
  const english = (value, max) => { const text = clean(value, max); return /^[\x20-\x7e]+$/.test(text) && /[a-z]/i.test(text) ? text : ''; };
  // 排除词写进搜索框会被当成要找的词：整句里去掉，关键词整行不要
  const search = english(raw.search, 240).replace(/[,;]?\s*\b(?:no|without|not|avoid)\b[^,;.]*/gi, '').replace(/^[\s,;.]+/, '').trim();
  const lines = [...new Set((Array.isArray(raw.keywords) ? raw.keywords : []).map((word) => english(word, 60).toLowerCase()).filter((word) => word && word.split(' ').length <= 3 && !/\b(?:no|non|not|without|avoid)\b/.test(word)))];
  const keywords = (lines.some((word) => word.includes(' ')) ? lines.filter((word) => word.includes(' ')) : lines).slice(0, 4);   // 单个大词太宽，有词组就不要
  if (!search && !keywords.length) return undefined;
  let from = seconds(raw.in), to = seconds(raw.out);
  from = from >= start && from < end ? from : start;
  to = to > from && to <= end ? to : end;
  if (to - from < 1) { from = start; to = end; }
  const [low, high] = (Array.isArray(raw.bpm) ? raw.bpm : []).map((n) => Math.round(Number(n)));
  return { label: clean(raw.label, 12), in: from, out: to, flow: clean(raw.flow, 80), style: clean(raw.style, 100), handoff: clean(raw.handoff, 180),
    search, keywords, bpm: low >= 30 && high <= 240 && low < high ? [low, high] : null, mood: english(raw.mood, 40),
    avoid: (Array.isArray(raw.avoid) ? raw.avoid : []).map((word) => english(word, 40)).filter(Boolean).slice(0, 3), listen: clean(raw.listen, 100) };
}

// 这一首里出现最多的两种情绪；一样多时按出现先后
function upmMoods(cues) {
  const count = new Map();
  for (const cue of cues) for (const id of cue.moods ?? []) if (TERMS[id]) count.set(id, (count.get(id) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([id]) => id);
}
module.exports = { TERMS, upmUrl, upmMoods, upmPlan, upmRules, UPM_SHAPE };
