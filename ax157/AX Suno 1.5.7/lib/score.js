function clock(seconds) {
  const whole = Math.floor(seconds);
  return `${String(Math.floor(whole / 60)).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`;
}

function makePrompt(duration, brief, cues) {
  const direction = brief.trim();
  const beats = cues.trim();
  if (!direction || !beats) throw new Error('先填写本集剧情、音乐风格和至少一个配乐拐点。');
  const prompt = [
    `Create one continuous original cinematic instrumental underscore for a ${duration.toFixed(1)}-second narrative episode.`,
    'Use a consistent motif and palette, with controlled energy, clear dynamic changes, and room for dialogue. No vocals, lyrics, or spoken voice.',
    `Story and musical direction: ${direction}`,
    `Timecoded music cues (relative to picture start; final cut ${clock(duration)}):\n${beats}`,
    'Shape the transitions within the same musical theme. Resolve or fade the ending at the picture cut, without a separate song intro or a long outro.',
  ].join('\n');
  if (prompt.length > 3000) throw new Error('提示词超过 3000 字符，请压缩梗概和拐点。');
  return prompt;
}

// 一集最多几个剧情点：约 45 秒一个，短剧 3–6 个，长片放宽到 10 个
function beatLimit(duration) {
  return Math.min(duration > 600 ? 10 : 6, Math.max(3, Math.ceil(duration / 45)));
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
  const lines = plan.cues.map((cue) => `${timing(cue.time)} ${labels[cue.kind]} — ${cue.music}`);
  const prompt = [
    `Create a continuous ${duration.toFixed(1)}-second instrumental film score. ${plan.style}`,
    'Keep one recurring motif. Use no vocals, lyrics, or speech. Leave space for dialogue and meaningful sound effects.',
    ...lines,
    ...(plan.avoid ? [`Avoid: ${plan.avoid}`] : []),
    'Finish at the final picture cut.',
  ].join('\n');
  if (prompt.length > 3000) throw new Error('自动生成的提示词超过 Suno 字数限制。');
  const notes = plan.cues.map((cue) => `${timing(cue.time)} ${cue.event} · ${cue.emotion}${cue.confidence === 'review' ? '（待确认）' : ''}\n${cue.music}`).join('\n');
  return { prompt, notes };
}

const MIN_PIECE = 15;   // Suno 最短 15 秒

// 剧情点 → 最多三首音乐 [{ start, end, cues }]。先用模型给的分法（marks[文字].piece），不合用就按时长分匀
function splitPieces(cues, marks, duration) {
  if (!cues.length || !(duration > 0)) return [];
  const most = Math.min(3, cues.length, Math.max(1, Math.floor(duration / MIN_PIECE)));
  const build = (starts) => starts.map((from, i) => ({
    start: i ? cues[from].time : 0, end: i + 1 < starts.length ? cues[starts[i + 1]].time : duration, cues: cues.slice(from, starts[i + 1]),
  }));
  const usable = (list) => list.every((piece) => piece.end - piece.start >= Math.min(MIN_PIECE, duration));
  const hint = cues.map((cue) => marks?.[cue.text]?.piece);
  if (hint.every((n, i) => Number.isInteger(n) && (!i || n >= hint[i - 1]))) {
    const list = build(cues.map((cue, i) => i).filter((i) => !i || hint[i] !== hint[i - 1]));
    if (list.length === most && usable(list)) return list;
  }
  for (let count = most; count > 1; count--) {
    let best;
    const pick = (starts) => {
      if (starts.length === count) {
        const list = build(starts);
        const cost = list.reduce((sum, piece) => sum + (piece.end - piece.start - duration / count) ** 2, 0);
        if (usable(list) && (!best || cost < best.cost)) best = { list, cost };
        return;
      }
      for (let i = starts[starts.length - 1] + 1; i < cues.length; i++) pick([...starts, i]);
    };
    pick([0]);
    if (best) return best.list;
  }
  return build([0]);
}

// 每首一份完整的英文提示词；同一套音色和动机，时间从这一首的开头算
function piecePrompts(duration, brief, cues, marks) {
  const pick = (name) => brief.match(new RegExp(`^${name}：(.+)$`, 'm'))?.[1].trim();
  const style = pick('风格') || brief.trim();
  const avoid = pick('避开');
  if (!style || !cues.length) throw new Error('先填写本集剧情、音乐风格和至少一个剧情点。');
  const words = { underlay: 'underscore', build: 'build', accent: 'accent', silence: 'leave bare', release: 'release' };
  const list = splitPieces(cues, marks, duration);
  return list.map(({ start, end, cues: own }, i) => {
    const prompt = [
      `Create one continuous original cinematic instrumental underscore, about ${Math.round(end - start)} seconds long. It is part ${i + 1} of ${list.length} of one episode score.`,
      `Overall style: ${style}`,
      'Keep the same palette and recurring motif in every part. No vocals, lyrics or speech. Leave space for dialogue, breathing and sound effects.',
      'Development, timed from the start of this part:',
      ...own.map((cue) => `${clock(Math.max(0, cue.time - start))} ${words[marks?.[cue.text]?.kind] ?? 'music'} — ${cue.text.split(' — ').slice(1).join(' — ') || cue.text}`),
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

module.exports = { splitPieces, piecePrompts, beatLimit, keepBeats, clock, makePrompt, compilePlan, srtTimes };
