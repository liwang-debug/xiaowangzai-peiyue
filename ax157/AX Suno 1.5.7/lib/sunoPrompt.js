// 给 Suno 的提示词：按用户的 SevenLcc 配乐与音效设计 skill v0.2.0（Suno 与音效）和剪辑版 skill 的 Suno 音乐模块来写。
// 每首一段独立完整的英文提示词加一句中文用途。剧情点的时间只告诉模型先后和长短，不写进提示词。
'use strict';
const { splitPieces, mixInstruction } = require('./score.js');
const { numbered, parsePlan } = require('./analyze.js');
const { placeCues, scriptRows, stamp } = require('./tree.js');

const EXAMPLE = 'Instrumental dramatic underscore for a seemingly calm encounter. Keep the audience alert to a subtle imbalance of power without revealing the hidden plan. Restrained low strings, a sparse soft synth pulse and an incomplete two-note motif. Begin nearly empty, let tension grow through small harmonic changes, then suspend the final phrase without resolution. Keep the strings articulate and the full frequency range clear throughout. No romantic swell, seductive vocal, villain fanfare, horror sting or explicit sound effects.';

const RULES = [
  '你是短剧配乐导演，现在给 Suno 写提示词。配乐方案已经定好，你按下面的方法把每一首写成可以直接复制的英文提示词。',
  '先在心里弄清每一首：它推动观众从什么感受走到什么感受、观众此刻知道什么还不知道什么、人物表面行为和真实意图差在哪、哪件事让音乐进入、变化、退出。再把这些判断翻译成音乐语言，不要把剧情原文、人物名、台词抄进提示词。',
  '每首的英文提示词是一段连贯的话，按这个顺序写全：',
  '1. Narrative function / audience emotion：这首为哪种戏服务，让观众感到什么，同时守住哪条还没揭晓的界线。',
  '2. Palette / rhythm：时代与风格、3–5 件主要音色、无拍或弱脉冲或稳步推进或明确律动、速度感和能量范围（有用才写 BPM）。',
  '3. Development：开头什么织体，怎么发展、加层或减薄、哪里停顿，最后收束还是悬而不决。按先后写，用 begin / then / midway / finally 这类词。',
  '4. Tone：用正面英文描述全程清晰的全频音色、自然的高频细节和清楚的起音。用配器、和声、节奏表达转折，保留剧情需要的强弱起伏。对白仅用来理解剧情，不做混音。即使旧方案有要求，也不写为对白、台词、呼吸让位、减薄、降音量、侧链、扫频、低通、水下感、发闷或高频变暗。避免在否定句中提及这些效果。',
  '5. Avoid：只列这首真实有风险的误读（人声、口号、音效、错误的情绪结论），一句话。',
  '硬规则：',
  '- 各首属于同一部戏：先定一个共同的声音身份（核心音色和一个小动机），每首都用同样的说法写进去；每首再有自己明确不同的功能和能量走向。Suno 看不到别的首，所以不要写 part 1、previous cue、same as before。',
  '- 不写时间码、秒数、镜头号和人物名，不承诺卡点或无缝循环；精确入出点由后期剪辑完成。',
  '- 每个音乐选择都要有剧情依据，不套题材模板：奇幻不等于史诗合唱，拥抱不等于爱情，紧张压迫是持续加压、能量被压住，不要自动写成悬疑探案。剧情没有的揭晓、恋爱、凯旋、恐怖不要写进去。',
  '- 高潮按揭示的时刻发生，不提前泄露；局部胜利不写成全剧胜利；让音乐停下来更有力时就写留白。',
  '- 给了剪辑节奏就参考：镜头密，脉冲更紧、织体更短促；镜头长，留气口、少推动。跟的是整段的快慢，不要逐个镜头卡点。',
  '- 不提任何艺人、作曲家、影视作品或歌曲名，不要求模仿。',
  '- 必须写明 instrumental，没有人声和歌词。不堆互相矛盾的风格标签。',
  '- 不是最后一首：结尾悬着或留一条好剪的尾音；最后一首：按本集结尾的状态收，结尾是悬念就不要给完满的解决。',
  '- 每首 600–1100 个英文字符，只用英文。',
  '写法示例（只学结构和分寸，不要照搬它的配器）：',
  EXAMPLE,
  '写完逐首对照剧情检查：情绪、强度、发展、结尾是否一致，去掉没有依据的乐器和走向。',
  '只输出一个 JSON 对象，不要其他文字：',
  '{"identity":"English, one sentence: the shared palette and motif","pieces":[{"piece":1,"use":"中文 40 字以内：这首用在哪段戏、起什么作用","prompt":"English prompt"}]}',
].join('\n');

// 这一首里剪得多快
function pace(piece, cut) {
  const shots = (cut?.shots ?? []).filter((shot) => shot.start < piece.end - 0.05 && shot.end > piece.start + 0.05);
  if (!shots.length) return '';
  const long = shots.map((shot) => Math.min(shot.end, piece.end) - Math.max(shot.start, piece.start));
  return `；剪辑节奏：${shots.length} 个镜头，平均 ${((piece.end - piece.start) / shots.length).toFixed(1)} 秒一个，最长 ${Math.max(...long).toFixed(1)} 秒`;
}

function sunoMessages({ duration, name, brief, synopsis, list, marks, cut }) {
  const rows = scriptRows(synopsis);
  const placed = new Map(placeCues(list.flatMap((piece) => piece.cues), rows, marks, duration).map((cue) => [cue.at, cue.row]));
  const parts = list.map((piece, i) => [
    `第 ${i + 1} 首：${stamp(piece.start)}–${stamp(piece.end)}，约 ${Math.round(piece.end - piece.start)} 秒${pace(piece, cut)}`,
    ...piece.cues.map((cue) => {
      const mark = marks?.[cue.text] ?? {};
      const more = [['观众', mark.path], ['变化', mark.change], ['退出', mark.exit]].filter(([, text]) => text).map(([label, text]) => `${label}：${text}`);
      return `- ${stamp(cue.time)}${placed.has(cue.at) ? `（剧本第 ${placed.get(cue.at) + 1} 行起）` : ''} ${cue.text}${more.length ? `\n  ${more.join('；')}` : ''}`;
    }),
  ].join('\n'));
  const user = [
    `${name || '本集'}，总长 ${duration.toFixed(1)} 秒，一共写 ${list.length} 首。`,
    `配乐方案：\n${brief.trim()}`,
    `每首包含的剧情点：\n${parts.join('\n')}`,
    synopsis?.trim() ? `剧本（行号| 内容）：\n${numbered(synopsis)}` : '',
  ].filter(Boolean).join('\n\n');
  return [{ role: 'system', content: RULES }, { role: 'user', content: user }];
}

// 不合格的原因；合格返回空
function flaw(prompt) {
  if (prompt.length < 200) return '太短，五个部分没写全';
  if (prompt.length > 2000) return '超过 2000 字符';
  if (/[\u3400-\u9fff]/.test(prompt)) return '夹了中文';
  if (/\b\d{1,2}:\d{2}\b/.test(prompt)) return '写了时间码';
  if (/\bpart (?:\d|one|two|three)\b|previous (?:cue|part|track)/i.test(prompt)) return '提到了别的首';
  if (mixInstruction(prompt)) return '含对白避让或滤波混音要求，请删掉整条要求，只写清晰自然的乐器音色与音乐发展';
  if (!/instrumental/i.test(prompt)) return '没写 instrumental';
  return '';
}

// 返回 [{ start, end, prompt, use }]；whole 为真时整集写一首。写得不合规则会带着原因重写一次
async function writeSunoPrompts({ ask, duration, name, brief, cues, marks, synopsis, whole, cut }) {
  if (!String(brief ?? '').trim() || !cues.length) throw new Error('先填写本集剧情、音乐风格和至少一个剧情点。');
  const list = whole ? [{ start: 0, end: duration, cues }] : splitPieces(cues, marks, duration);
  const asked = sunoMessages({ duration, name, brief, synopsis, list, marks, cut });
  let wrong;
  for (let round = 0; round < 2; round++) {
    const content = await ask(asked, 0.5);
    let made = [];
    try { made = parsePlan(content).pieces; } catch { /* 下面按缺了处理 */ }
    const text = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
    const pieces = list.map((piece, i) => {
      const own = (Array.isArray(made) ? made : []).find((item) => Number(item?.piece) === i + 1);
      return { start: piece.start, end: piece.end, prompt: text(own?.prompt), use: text(own?.use).slice(0, 80) };
    });
    wrong = pieces.map((piece, i) => { const why = flaw(piece.prompt); return why && `第 ${i + 1} 首${why}`; }).filter(Boolean);
    if (!wrong.length) return pieces;
    asked.push({ role: 'assistant', content: String(content ?? '').slice(0, 8000) }, { role: 'user', content: `不合规则：${wrong.join('；')}。按规则改好，重新输出完整的 JSON。` });
  }
  throw new Error(`写出来的提示词不合规则（${wrong.join('；')}）`);
}

module.exports = { writeSunoPrompts, sunoMessages, flaw };
