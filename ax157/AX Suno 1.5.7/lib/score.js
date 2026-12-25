const { draftLimits } = require('./musicSkill.js');
function clock(seconds) {
  const whole = Math.floor(seconds);
  return `${String(Math.floor(whole / 60)).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`;
}

// 对白只用于理解剧情。仅检查自动生成的文字，不碰用户直接编辑的最终提示词。
const clearTone = 'Keep the full instrumental spectrum clear and consistent, with natural highs and distinct attacks. Shape transitions through harmony, rhythm and orchestration.';
function mixInstruction(text) {
  return /\b(?:dialog(?:ue)?s?|voice[- ]?overs?|spoken (?:lines?|dialogue|words)|narration|ducking|side[- ]?chain(?:ed|ing)?|duck (?:the )?(?:music|score|volume)|(?:under|beneath|behind|for|around|during) (?:the |their )?(?:voices?|speech|breathing)|(?:lower|reduce|dip|drop) (?:the )?volume)\b/i.test(text) ||
    /\b(?:muffl\w*|low[- ]?pass\w*|LPF|band[- ]?pass\w*|underwater|filter(?:ed|ing)? (?:sweeps?|effects?|automation)|sweep\w* (?:the |a )?filter|(?:roll\w* off|dampen|dull|darken|attenuate|cut) (?:the )?(?:highs?|treble|top end|high frequencies)|(?:highs?|treble|top end|high frequencies) (?:roll\w* off|fade|darken|cut|drop))\b/i.test(text) ||
    /(?:对白|台词|旁白).{0,12}(?:压低|让位|留白|留出|留空|空间|减薄|降低|避让)|(?:避让|让位给|压低.{0,8}给)(?:对白|台词|旁白)|扫频|低通|发闷|高频.{0,4}(?:变暗|衰减|消失)/.test(text);
}
function cleanMusic(text) {
  return String(text || '').split('\n').map(line=>{
    if (!mixInstruction(line)) return line;
    return (line.match(/[^.!?。！？；;]+[.!?。！？；;]*/g)||[]).filter(s=>!mixInstruction(s)).join('').trim();
  }).join('\n').trim();
}

function makePrompt(duration, brief, cues) {
  const direction = cleanMusic(brief);
  const beats = cleanMusic(cues);
  if (!direction || !beats) throw new Error('先填写本集剧情、音乐风格和至少一个配乐拐点。');
  const prompt = [
    `Create one continuous original cinematic instrumental underscore for a ${duration.toFixed(1)}-second narrative episode.`,
    `Use a consistent motif and palette with expressive dynamics. ${draftLimits(brief)}`, clearTone,
    `Story and musical direction: ${direction}`,
    `Timecoded music cues (relative to picture start; final cut ${clock(duration)}):\n${beats}`,
    'Shape the transitions within the same musical theme. Resolve or fade the ending at the picture cut, without a separate song intro or a long outro.',
  ].join('\n');
  if (prompt.length > 3000) throw new Error('提示词超过 3000 字符，请压缩梗概和拐点。');
  return prompt;
}

// 一集最多几个剧情点：给每个可独立配乐的转折留位置，短剧 3–6 个，长片放宽到 10 个
function beatLimit(duration) {
  return Math.min(duration > 600 ? 10 : 6, Math.max(3, Math.min(5, Math.floor(duration / 15)), Math.ceil(duration / 30)));
}

// 模型给多了或挨得太近时，把离上一个最近的并进上一段（开场不动），直到够少够开
function keepBeats(cues, duration) {
  const beats = cues.slice();
  const gap = Math.min(8, duration / 8);
  while (beats.length > 1) {
    let at = 1;
    for (let i = 2; i < beats.length; i++) if (beats[i].time - beats[i - 1].time < beats[at].time - beats[at - 1].time) at = i;
    if (beats.length <= beatLimit(duration) && beats[at].time - beats[at - 1].time >= gap) break;
    beats.splice(at, 1);
  }
  return beats;
}

function compilePlan(duration, plan) {
  const timing = (seconds) => {
    const ticks = Math.round(seconds * 10);
    return `${clock(ticks / 10)}.${ticks % 10}`;
  };
  const labels = { underlay: 'underscore', build: 'build', accent: 'accent', silence: 'leave bare', release: 'release' };
  const lines = plan.cues.map((cue) => `${timing(cue.time)} ${labels[cue.kind]} — ${cleanMusic(cue.music) || 'Develop the motif'}`);
  const prompt = [
    `Create a continuous ${duration.toFixed(1)}-second instrumental film score. ${cleanMusic(plan.style)}`,
    `Keep one recurring motif. ${draftLimits(`${plan.brief || ''}\n${plan.style}`)}`, clearTone,
    ...lines,
    ...(cleanMusic(plan.avoid) ? [`Avoid: ${cleanMusic(plan.avoid)}`] : []),
    'Finish at the final picture cut.',
  ].join('\n');
  if (prompt.length > 3000) throw new Error('自动生成的提示词超过 Suno 字数限制。');
  const notes = plan.cues.map((cue) => `${timing(cue.time)} ${cue.event} · ${cue.emotion}${cue.confidence === 'review' ? '（待确认）' : ''}\n${cue.music}`).join('\n');
  return { prompt, notes };
}

const MIN_PIECE = 15;   // Suno 最短 15 秒

// 尊重剧情分组。旧项目缺少分组时优先保留音乐功能和情绪变化处。
function splitPieces(cues, marks, duration) {
  if (!cues.length || !(duration > 0)) return [];
  const tags = cues.map(c => marks?.[c.text] || {});
  const grouped = tags[0].piece === 1 && tags.every(({piece},i) =>
    Number.isInteger(piece) && (!i || piece === tags[i-1].piece || piece === tags[i-1].piece+1));
  const weightOf=(a,b)=>(b.kind && a.kind !== b.kind ? 2 : 0) + (b.change ? 1 : 0) +
      (a.moods?.length && b.moods?.length && !a.moods.some(m=>b.moods.includes(m)) ? 2 : 0);
  const starts = [0];
  const candidates = [];
  for (let i=1;i<cues.length;i++) {
    const a=tags[i-1], b=tags[i];
    if (grouped && a.piece === b.piece) continue;
    const weight = weightOf(a,b);
    candidates.push({i,weight});
  }
  for (const {i} of candidates.sort((a,b)=>b.weight-a.weight || a.i-b.i)) {
    const at = cues[i].time;
    if (starts.length>=5) break;
    if (at>=MIN_PIECE && duration-at>=MIN_PIECE && starts.every(j=>!j || Math.abs(at-cues[j].time)>=MIN_PIECE)) starts.push(i);
  }
  // 已有三至五首时保留原剧情边界。分组过少时联合选择两个切点，避免贪心选到中间而挤掉两侧。
  if (starts.length < 3) {
    const gap=duration>=45 ? MIN_PIECE : duration/5;
    const points=[];
    for (let i=1;i<cues.length;i++) {
      const at=cues[i].time;
      if (!(at>=gap && duration-at>=gap)) continue;
      const a=tags[i-1], b=tags[i];
      const rank=(grouped && a.piece!==b.piece ? 20 : 0) + weightOf(a,b);
      points.push({at,rank});
    }
    let best=-Infinity, edges=[];
    function consider(x,y,rank) {
      const spans=[x,y-x,duration-y];
      if (Math.min(...spans)<gap-1e-6) return;
      const value=rank+Math.min(...spans)/duration;
      if (value>best) { best=value;edges=[x,y]; }
    }
    // 先保留明确换曲点，再选有情绪或叙事变化的剧情点；两者都缺时才补时间边界。
    for (const p of points) {
      for (const q of points) consider(p.at,q.at,p.rank+q.rank+2);
      consider(p.at,(p.at+duration)/2,p.rank+1);
      consider(p.at/2,p.at,p.rank+1);
    }
    if (!edges.length) edges=[duration/3,2*duration/3];
    return [0,...edges].map((start,i)=>{
      const end=edges[i] ?? duration;
      const own=cues.filter(c=>c.time>=start && c.time<end);
      // 无新剧情点的段落承接上段音乐，不虚构新的剧情。
      const prior=cues.filter(c=>c.time<start).at(-1) || cues[0];
      return {start,end,cues:own.length ? own : [{...prior,time:start}]};
    });
  }
  starts.sort((a,b)=>a-b);
  return starts.map((from,i)=>({
    start:i ? cues[from].time : 0, end:i+1<starts.length ? cues[starts[i+1]].time : duration,
    cues:cues.slice(from,starts[i+1])
  }));
}

// 每首一份完整的英文提示词；同一套音色和动机，时间从这一首的开头算
function piecePrompts(duration, brief, cues, marks) {
  const pick = (name) => brief.match(new RegExp(`^${name}：(.+)$`, 'm'))?.[1].trim();
  const style = cleanMusic(pick('风格') || brief);
  const avoid = cleanMusic(pick('避开'));
  if (!style || !cues.length) throw new Error('先填写本集剧情、音乐风格和至少一个剧情点。');
  const words = { underlay: 'underscore', build: 'build', accent: 'accent', silence: 'leave bare', release: 'release' };
  const list = splitPieces(cues, marks, duration);
  return list.map(({ start, end, cues: own }, i) => {
    const prompt = [
      `Create one continuous original cinematic instrumental underscore, about ${Math.round(end - start)} seconds long. It is part ${i + 1} of ${list.length} of one episode score.`,
      `Overall style: ${style}`,
      `Keep the same palette and recurring motif in every part. ${draftLimits(brief)}`, clearTone,
      'Development, timed from the start of this part:',
      ...own.map((cue) => `${clock(Math.max(0, cue.time - start))} ${words[marks?.[cue.text]?.kind] ?? 'music'} — ${cleanMusic(cue.text.split(' — ').slice(1).join(' — ') || cue.text) || 'Develop the motif'}`),
      ...(avoid ? [`Avoid: ${avoid}`] : []),
      i + 1 < list.length ? 'End open, without a final cadence, so the next part can take over.' : 'Finish at the final picture cut, without a long outro.',
    ].join('\n');
    if (prompt.length > 3000) throw new Error(`第 ${i + 1} 首的提示词超过 3000 字符，请压缩风格或剧情点。`);
    return { start, end, prompt };
  });
}

function srtTimes(source, duration) {
  const line = /^\s*(\d{1,3}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{1,3}):(\d{2}):(\d{2})[,.](\d{3})(?:\s|$)/gm;
  const toSeconds = (parts) => Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]) + Number(parts[3]) / 1000;
  const result = [];
  for (const match of source.matchAll(line)) {
    if ([match[2], match[3], match[6], match[7]].some((part) => Number(part) >= 60)) continue;
    const start = toSeconds(match.slice(1, 5));
    const end = Math.min(duration, toSeconds(match.slice(5, 9)));
    if (start < end) result.push([start, end]);
  }
  if (!result.length) throw new Error('SRT 中没有落在当前序列内的有效对白时间。');
  if (result.length > 2500) throw new Error('当前序列的对白字幕超过 2500 条。');
  return result.sort((first, second) => first[0] - second[0]);
}

module.exports = { mixInstruction, cleanMusic, splitPieces, piecePrompts, beatLimit, keepBeats, clock, makePrompt, compilePlan, srtTimes };
