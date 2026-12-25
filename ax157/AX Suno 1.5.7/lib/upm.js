// UPM（Universal Production Music）没有公开接口：按剧情给出搜索词、打开它的网站，下载由用户在自己的账号里点。
// 搜索词 2026-12-25 在 UPM 网站逐个试过都有结果；词多了反而搜不到，所以最多两个词。
'use strict';
const TERMS = {
  hero: 'heroic triumph', epic: 'epic orchestral', cool: 'cool swagger', jazz: 'elegant jazz', hope: 'hopeful drama', magic: 'magical fantasy', club: 'club dance',
  sadpop: 'sad pop', campus: 'teen pop', cute: 'quirky comedy', love: 'romantic drama', grief: 'grief', tension: 'tense drama', suspense: 'suspense mystery',
  weird: 'mafia', doom: 'tragic strings', rising: 'emotional build', airy: 'ethereal', ethnic: 'war drums', christmas: 'christmas', calm: 'calm piano',
  rain: 'nostalgic piano', vocal: 'vocal ballad', horror: 'horror', documentary: 'documentary underscore',
};
const upmUrl = (text) => `https://www.universalproductionmusic.com/en-us/search?searchString=${encodeURIComponent(String(text).trim())}&searchType=keyword&sort=bestMatch&searchView=track&page=1`;

// 这一首里出现最多的两种情绪；一样多时按出现先后
function upmMoods(cues) {
  const count = new Map();
  for (const cue of cues) for (const id of cue.moods ?? []) if (TERMS[id]) count.set(id, (count.get(id) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([id]) => id);
}
module.exports = { TERMS, upmUrl, upmMoods };
