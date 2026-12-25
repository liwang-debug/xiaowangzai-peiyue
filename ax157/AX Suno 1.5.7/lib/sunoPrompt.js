// 给 Suno 的提示词：按用户的配乐 skill（规则和范例在 musicSkill.js）来写。
// 每首一段独立完整的英文提示词加一句中文用途。剧情点的时间只告诉模型先后和长短，不写进提示词。
'use strict';
const { splitPieces, mixInstruction } = require('./score.js');
const { numbered, parsePlan } = require('./analyze.js');
const Skill = require('./musicSkill.js');
const { upmRules, UPM_SHAPE, upmPlan } = require('./upm.js');
const { placeCues, scriptRows, stamp } = require('./tree.js');

const rules = (...texts) => [
  '你是短剧配乐导演，现在给 Suno 写提示词。配乐方案已经定好，你按下面的方法把每一首写成可以直接复制的英文提示词。',
  '先在心里弄清每一首：它推动观众从什么感受走到什么感受、观众此刻知道什么还不知道什么、人物表面行为和真实意图差在哪、哪件事让音乐进入、变化、退出。再把这些判断翻译成音乐语言，不要把剧情原文、人物名、台词抄进提示词。',
  ...Skill.WRITE,
  '- 用正面英文描述清楚的起音、自然的高频和完整频段。给对白留空间时写 clear dialogue space、更疏的节奏或更窄的音区；不写降音量、侧链、扫频、低通、发闷或高频变暗，否定句里也不提。',
  ...Skill.TASTE,
  ...Skill.JUDGE.slice(2),
  '硬规则：',
  '- 各首属于同一部戏：先定一个共同的声音身份（核心音色和一个小动机），每首都用同样的说法写进去；每首再有自己明确不同的功能和能量走向。Suno 看不到别的首，所以不要写 part 1、previous cue、same as before。',
  '- 不写时间码、秒数、镜头号和人物名，不承诺卡点或无缝循环；精确入出点由后期剪辑完成。',
  '- 每个音乐选择都要有剧情依据，不套题材模板：奇幻不等于史诗合唱，拥抱不等于爱情，紧张压迫是持续加压、能量被压住，不要自动写成悬疑探案。剧情没有的揭晓、恋爱、凯旋、恐怖不要写进去。',
  '- 高潮按揭示的时刻发生，不提前泄露；局部胜利不写成全剧胜利；让音乐停下来更有力时就写留白。',
  '- 给了剪辑节奏就参考：镜头密，脉冲更紧、织体更短促；镜头长，留气口、少推动。跟的是整段的快慢，不要逐个镜头卡点。',
  '- 不提任何艺人、作曲家、影视作品或歌曲名，不要求模仿。',
  '- 默认写明 instrumental，没有歌词。',
  ...Skill.VOICE,
  '- 不是最后一首：结尾悬着或留一条好剪的尾音；最后一首：按本集结尾的状态收，结尾是悬念就不要给完满的解决。',
  '- 每首 500–1100 个英文字符，只用英文。',
  '写法范例。是起点不是模板：按本集剧情改写，不照搬人物、道具、BPM 和配器：',
  ...[...Skill.RECIPES, Skill.VOICE_RECIPE].map(([use, prompt]) => `【${use}】${prompt}`),
  '写完逐首对照剧情检查：情绪、强度、发展、结尾是否一致，去掉没有依据的乐器和走向。',
  ...upmRules(...texts),
  '只输出一个 JSON 对象，不要其他文字：',
  '{"identity":"English, one sentence: the shared palette and motif","pieces":[{"piece":1,"use":"中文 40 字以内：这首用在哪段戏、起什么作用","prompt":"English prompt",' + UPM_SHAPE + '}]}',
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
  return [{ role: 'system', content: rules(name, brief, synopsis) }, { role: 'user', content: user }];
}

// 不合格的原因；合格返回空
function flaw(prompt, brief) {
  const voice = Skill.hasVoice(prompt);
  if (prompt.length < 200) return '太短，编曲职责和发展没写全';
  if (prompt.length > 2000) return '超过 2000 字符';
  if (/[\u3400-\u9fff]/.test(prompt)) return '夹了中文';
  if (/\b\d{1,2}:\d{2}\b/.test(prompt)) return '写了时间码';
  if (/\bpart (?:\d|one|two|three)\b|previous (?:cue|part|track)/i.test(prompt)) return '提到了别的首';
  if (mixInstruction(prompt)) return '含压低音量、侧链或滤波这类混音要求，请删掉整条要求，只写清晰自然的乐器音色与音乐发展';
  if (voice && Skill.refusesVoice(brief)) return '写了吟唱，用户说了不要';
  if (voice && /\bno vocals?\b|\binstrumental only\b/i.test(prompt)) return '又要吟唱又写 no vocals，自相矛盾';
  if (!voice && !/instrumental/i.test(prompt)) return '没写 instrumental';
  if (Skill.hasFolk(prompt) && !Skill.asksFolk(brief)) return '用了民谣、乡村或原声扫弦，用户不要';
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
      return { start: piece.start, end: piece.end, prompt: text(own?.prompt), use: `${Skill.hasVoice(own?.prompt) ? '【含无词吟唱】' : ''}${text(own?.use).slice(0, 80)}`, upm: upmPlan(own?.upm, piece) };
    });
    wrong = pieces.map((piece, i) => { const why = flaw(piece.prompt, brief); return why && `第 ${i + 1} 首${why}`; }).filter(Boolean);
    if (!wrong.length) return pieces;
    asked.push({ role: 'assistant', content: String(content ?? '').slice(0, 8000) }, { role: 'user', content: `不合规则：${wrong.join('；')}。按规则改好，重新输出完整的 JSON。` });
  }
  throw new Error(`写出来的提示词不合规则（${wrong.join('；')}）`);
}

// 只补 UPM 方案，不动已经写好的 Suno 提示词；list 是现在的分段
async function writeUpmPlans({ ask, duration, name, brief, cues, marks, synopsis, pieces, cut }) {
  const list = pieces.map((piece) => ({ start: piece.start, end: piece.end, cues: cues.filter((cue) => cue.time >= piece.start && cue.time < piece.end) }));
  const user = sunoMessages({ duration, name, brief, synopsis, list, marks, cut })[1];
  const system = { role: 'system', content: ['你是短剧配乐导演。配乐已经分好段，按剧情给每一段写找歌方案。', ...upmRules(name, brief, synopsis), '只输出一个 JSON 对象，不要其他文字：', '{"pieces":[{"piece":1,' + UPM_SHAPE + '}]}'].join('\n') };
  let made = [];
  try { made = parsePlan(await ask([system, user], 0.4)).pieces; } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  const plans = list.map((piece, i) => upmPlan((Array.isArray(made) ? made : []).find((item) => Number(item?.piece) === i + 1)?.upm, piece));
  if (!plans.some(Boolean)) throw new Error('模型没写出 UPM 方案，请再点一次。');
  return plans;
}

module.exports = { writeUpmPlans, writeSunoPrompts, sunoMessages, flaw };
