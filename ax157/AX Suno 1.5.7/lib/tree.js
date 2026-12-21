// 左右对照图的数据：左边剧本（或字幕）逐行，右边配乐拐点挂在它开始的那一行。拐点以「配乐拐点」文字为准。
'use strict';

const SCENE = /^(?:\d{1,3}\s*[-–.]\s*\d{1,2}\S*\s+\S|(?:INT|EXT|I\/E)\b|第.{1,4}场|场景?\s*\d)/i;
const SPEAKER = /^[A-Z][A-Z0-9 .'’#&/-]{0,30}(?:\s*[(（][^)）]*[)）])*\s*$/;
const TALK = /^([^\s:：，。！？,!?]{1,24}(?:\s[^\s:：，。！？,!?]{1,16}){0,2}(?:\s*[(（][^)）]*[)）])?)\s*[:：]\s*(\S.*)$/;
const NOT_TALK = /^(?:人物|出场人物|时间|地点|道具|场景|CAST)/i;
const hasZh = (text) => /[\u4e00-\u9fff]/.test(text);

// 剧本 → [{ type: scene|speaker|talk|insert|action, text, who? }]，空行不占号
function scriptRows(script) {
  const rows = [];
  let speaking = null;   // 角色名单独一行时，后面同一种文字的行都是台词
  const add = (row) => { rows.push(row); speaking = null; };
  for (const raw of String(script ?? '').split('\n')) {
    const text = raw.trim();
    if (!text) { if (speaking?.lines) speaking = null; continue; }
    const talk = text.match(TALK);
    if (SCENE.test(text)) add({ type: 'scene', text });
    else if (/^[【[]/.test(text)) add({ type: 'insert', text });
    else if (/^△/.test(text)) add({ type: 'action', text });
    else if (SPEAKER.test(text)) { add({ type: 'speaker', text }); speaking = { lines: 0 }; }
    else if (talk && !NOT_TALK.test(talk[1])) add({ type: 'talk', who: talk[1], text: talk[2] });
    else if (speaking && (!speaking.lines || hasZh(text) === speaking.zh)) {
      speaking.zh = hasZh(text);
      speaking.lines++;
      rows.push({ type: 'talk', text });
    } else add({ type: 'action', text });
  }
  return rows;
}

const CUE = /^\s*\[?(?:(\d{1,2}):)?(\d{1,3}):(\d{1,2}(?:\.\d+)?)\]?\s*[-–—·|]?\s*(.*)$/;

// 「配乐拐点」文字 → [{ at: 第几行, time, text }]，认不出时间的行跳过
function cueRows(text) {
  return String(text ?? '').split('\n').map((line, at) => {
    const m = line.match(CUE);
    return m && { at, time: Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]), text: m[4].trim() };
  }).filter(Boolean).sort((a, b) => a.time - b.time);
}

// 每个拐点落在左边第几行。marks[拐点文字].line 是模型给的或手动挪的；没有就按时间估
function placeCues(cues, rows, marks = {}, duration = 0) {
  if (!rows.length) return [];
  const timed = rows[0].start !== undefined;
  const span = Math.max(duration, cues.length ? cues[cues.length - 1].time : 0, 1);
  let last = 0;
  return cues.map((cue) => {
    const mark = marks[cue.text];
    const known = Number.isInteger(mark?.line);
    let row = 0;
    if (timed) rows.forEach((line, i) => { if (line.start <= cue.time + 0.05) row = i; });
    else row = known ? mark.line : Math.floor((cue.time / span) * rows.length);
    last = Math.min(rows.length - 1, Math.max(last, row));   // 时间靠后的不能挂到前面去
    return { ...cue, row: last, kind: mark?.kind ?? '', info: mark ?? {}, guess: !timed && !known };
  });
}

function stamp(seconds) {
  const tenths = Math.round(seconds * 10);
  const two = (value) => String(Math.floor(value)).padStart(2, '0');
  return `${two(tenths / 600)}:${two((tenths % 600) / 10)}.${tenths % 10}`;
}

// 改一条（at 为空是新增，text 为空是删除），按时间排好，返回新的「配乐拐点」文字
function putCue(source, at, time, text) {
  const lines = String(source ?? '').split('\n').filter((line, i) => i !== at);
  if (text) {
    const row = `${stamp(time)} ${text}`;
    const next = cueRows(lines.join('\n')).find((cue) => cue.time > time);
    if (next) lines.splice(next.at, 0, row); else lines.push(row);
  }
  return lines.join('\n').replace(/^\n+|\n+$/g, '');
}

// 估算文字在 width 像素宽的框里要几行：中文按一个字宽，英文按半个多一点，单词不拆开
function textLines(text, width, size) {
  const room = Math.max(size * 4, width);
  let lines = 0;
  for (const row of String(text ?? '').split('\n')) {
    let used = 0;
    lines++;
    for (const word of row.match(/[\u2e80-\uffef]|[^\u2e80-\uffef\s]+|\s+/g) ?? []) {
      const need = /^[\u2e80-\uffef]/.test(word) ? size : word.length * size * 0.57;
      if (used && used + need > room && word.trim()) { lines++; used = 0; }
      used += need;
      while (used > room) { lines++; used -= room; }
    }
  }
  return lines;
}

function readTime(value) {
  const m = String(value ?? '').trim().match(/^(?:(\d+):)?(\d+(?:\.\d+)?)$/);
  return m ? Number(m[1] || 0) * 60 + Number(m[2]) : NaN;
}

module.exports = { scriptRows, cueRows, placeCues, putCue, readTime, stamp, textLines };
