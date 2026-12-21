// 整部剧本 → 每集一段；从时间线名字认出是第几集。规则参照 ScriptSync 的分集读法。
'use strict';

const ZH = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const NUM = '[0-9零〇一二两三四五六七八九十百]{1,5}';
const NOTE = '(?:[(（][^()（）]{1,30}[)）])?';
const EN_HEAD = new RegExp(`^(?:EPISODE|EPSIODE|EPS|EP)\\s*[.#:：_-]?\\s*(\\d{1,3})(?!\\d|\\s*[-_.]\\s*\\d)\\s*${NOTE}\\s*(?:[:：.、|–—-].*)?$`, 'i');
const ZH_HEAD = new RegExp(`^第\\s*(${NUM})\\s*集\\s*${NOTE}(.*)$`);
// 标题和正文写在同一行：EPISODE 9 INT. CAMPUS / 第9集 1-1 学校 日
const GLUED = new RegExp(`^((?:EPISODE|EPSIODE|EP)\\s*\\d{1,3}\\s*${NOTE}|第\\s*${NUM}\\s*集\\s*${NOTE})\\s+((?:INT|EXT|I/E)\\b.*|\\d+\\s*[-–.]\\s*\\d+.*|[△【].*)$`, 'i');
const SCENE_NO = /^(\d{1,3})\s*[.\-–]\s*\d{1,2}[A-Za-z]?\s+\S/;

const half = (text) => String(text ?? '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

function zhNumber(text) {
  if (/^\d+$/.test(text)) return Number(text);
  let total = 0;
  let digit = 0;
  for (const c of text) {
    if (c === '百') { total += (digit || 1) * 100; digit = 0; }
    else if (c === '十') { total += (digit || 1) * 10; digit = 0; }
    else if (c in ZH) digit = ZH[c];
    else return 0;
  }
  return total + digit;
}

// 去掉 Markdown 符号和标题前的序号（38. 第三十八集）
const bare = (line) => line.trim().replace(/^[#*△\s]+|[*\s]+$/g, '').replace(/^\d{1,3}\s*[.、．]\s*(?=第|EP)/i, '');

// 这一行是分集标题就返回集号，否则 0
function headNumber(line) {
  const text = bare(half(line));
  if (!text || text.length > 40) return 0;
  const zh = text.match(ZH_HEAD);
  if (zh) return /[，。；！？]/.test(zh[2]) ? 0 : zhNumber(zh[1]);   // 「第8集夜里剩12小时，……」是正文
  const en = text.match(EN_HEAD);
  return en ? Number(en[1]) : 0;
}

// 返回 [{ key, title, text }]；认不出分集时返回空数组
function splitSeason(source) {
  let lines = [];
  for (const line of String(source ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const glued = half(line).trim().match(GLUED);
    if (glued && headNumber(glued[1])) lines.push(glued[1], glued[2]); else lines.push(line);
  }
  // 没有分集标题但场次写成 1-1、1.2：集号从场次里来
  if (!lines.some(headNumber) && lines.filter((line) => SCENE_NO.test(half(line).trim())).length >= 5) {
    let last = '';
    lines = lines.flatMap((line) => {
      const scene = half(line).trim().match(SCENE_NO);
      if (!scene || scene[1] === last) return [line];
      last = scene[1];
      return [`第${Number(last)}集`, line];
    });
  }
  const found = new Map();   // 目录、「（续）」、中英双标题会让同一集出现几次，合在一起
  let current;
  for (const line of lines) {
    const number = headNumber(line);
    if (number) {
      const key = String(number);
      if (!found.has(key)) found.set(key, { key, title: bare(line), rows: [] });
      current = found.get(key);
    } else if (current) current.rows.push(line.replace(/\s+$/, ''));
  }
  return [...found.values()]
    .map(({ key, title, rows }) => ({ key, title, text: rows.join('\n').replace(/\n{3,}/g, '\n\n').trim() }))
    .filter((item) => item.text);
}

// 时间线名字里的集号：AX40_EP12_v2、E12、第12集、12集、单独的 12
function episodeOfName(name) {
  const text = half(name).trim();
  const m = text.match(/(?:^|[^A-Za-z])(?:EPISODE|EPS|EP|E)[ _.-]?0*(\d{1,3})(?!\d)/i) || text.match(new RegExp(`第\\s*(${NUM})\\s*集`))
    || text.match(/(?:^|\D)0*(\d{1,3})\s*集/) || text.match(/^0*(\d{1,3})$/);
  const number = m ? zhNumber(m[1]) : 0;
  return number ? String(number) : '';
}

const original = (item) => item.source ?? item.text;   // source：在面板里改过之前的原文

// 换上新剧本：同一部剧的分析结果带过来，原文变过的标上 stale
function carryOver(old, fresh) {
  const before = new Map((old ?? []).map((item) => [item.key, item]));
  return fresh.map((item) => {
    const kept = before.get(item.key);
    if (!kept) return item;
    if (original(kept) === item.text) return { ...kept, title: item.title };
    return { ...kept, ...item, source: undefined, marks: undefined, stale: Boolean(kept.cues || kept.prompt) };
  });
}

const sameShow = (old, fresh) => {
  const texts = new Map((old ?? []).map((item) => [item.key, original(item)]));
  return fresh.some((item) => texts.get(item.key) === item.text);
};

module.exports = { splitSeason, episodeOfName, headNumber, carryOver, sameShow };
