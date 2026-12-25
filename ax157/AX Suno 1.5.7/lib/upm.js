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

// 每首的 UPM 找歌方案：交给模型的写法
const UPM_RULES = [
  'UPM 方案：同时给每首写一份在 Universal Production Music 曲库里找现成音乐的方案，放在 upm 里：',
  '- label：这段戏的中文短名，2–6 个字，例如 嘲讽、宗师。',
  '- in / out：音乐真正进和出的时间，写时间线秒数，必须在这一首的范围内。台词或音效需要干净时可以晚进、早停，不必铺满。',
  '- flow：中文，功能和走向，30 字以内。style：中文，风格和主要音色，50 字以内。',
  '- handoff：中文，交接办法，80 字以内：在哪句台词、哪个动作或音效后进，哪里让位，怎么停（硬切、留尾音、对准刹停点），要不要接下一首。只写剧本和剧情点里有依据的。',
  '- search：一句英文自然语言搜索，10–20 个词，写情绪、主奏音色、节奏和走向，例如 menacing villain underscore with low synth pulse and staccato low strings, arrogant, tense。',
  '- keywords：3 个英文关键词，每个 1–2 个词，由具体到宽泛，一次搜一个。只用曲库常见的词，例如 dark pulse、hybrid action、tense drama；不用 wuxia 这类生僻词，搜不到。',
  '- bpm：[最低, 最高]，跨度 20–30。mood：1–2 个英文情绪词，例如 Dark / Tense。',
  '- 不写人物名、艺人、作曲家、影视作品或歌曲名。',
];
const UPM_SHAPE = '"upm":{"label":"中文","in":7.7,"out":27.1,"flow":"中文","style":"中文","handoff":"中文","search":"English sentence","keywords":["English","English","English"],"bpm":[80,100],"mood":"English"}';

const clean = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const seconds = (value) => {
  const match = typeof value === 'string' && value.trim().match(/^(\d+):(\d+(?:\.\d+)?)$/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : typeof value === 'number' ? value : NaN;
};
// 模型写的方案整理成能用的；搜索词一个都没有就返回空，不影响 Suno 提示词
function upmPlan(raw, { start, end }) {
  if (!raw || typeof raw !== 'object') return undefined;
  const english = (value, max) => { const text = clean(value, max); return /^[\x20-\x7e]+$/.test(text) && /[a-z]/i.test(text) ? text : ''; };
  const search = english(raw.search, 240);
  const keywords = [...new Set((Array.isArray(raw.keywords) ? raw.keywords : []).map((word) => english(word, 60).toLowerCase()).filter((word) => word && word.split(' ').length <= 3))].slice(0, 3);
  if (!search && !keywords.length) return undefined;
  let from = seconds(raw.in), to = seconds(raw.out);
  from = from >= start && from < end ? from : start;
  to = to > from && to <= end ? to : end;
  if (to - from < 1) { from = start; to = end; }
  const [low, high] = (Array.isArray(raw.bpm) ? raw.bpm : []).map((n) => Math.round(Number(n)));
  return { label: clean(raw.label, 12), in: from, out: to, flow: clean(raw.flow, 60), style: clean(raw.style, 100), handoff: clean(raw.handoff, 160),
    search, keywords, bpm: low >= 30 && high <= 240 && low < high ? [low, high] : null, mood: english(raw.mood, 40) };
}

// 这一首里出现最多的两种情绪；一样多时按出现先后
function upmMoods(cues) {
  const count = new Map();
  for (const cue of cues) for (const id of cue.moods ?? []) if (TERMS[id]) count.set(id, (count.get(id) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([id]) => id);
}
module.exports = { TERMS, upmUrl, upmMoods, upmPlan, UPM_RULES, UPM_SHAPE };
