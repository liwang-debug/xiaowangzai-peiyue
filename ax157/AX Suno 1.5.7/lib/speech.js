// ScriptSync 听出来的台词时间 → 配乐分析和压低对白用的字幕。ScriptSync 的记录可能是改剪辑之前的，先和现在的时间线核对。
'use strict';

const pad = (value, size = 2) => String(value).padStart(size, '0');
function srtTime(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}
const toSrt = (lines) => lines.map((line, i) => `${i + 1}\n${srtTime(line.start)} --> ${srtTime(line.end)}\n${line.who ? `${line.who}: ` : ''}${line.text}\n`).join('\n');

// 台词当时用的素材，现在还在不在同一个时间上
const inPlace = (line, shots) => shots.some((shot) => shot.name === line.clip && shot.start <= line.start + 0.3 && shot.end > line.start + 0.05);

// 返回 { state: 'none|stale|ready', srt, count, extra, inner }。inner 是长镜头里面的画面切换点（时间线秒）
function fitSpeech(data, cut, duration) {
  const none = { state: 'none', srt: '', count: 0, extra: [], inner: [] };
  if (!data?.found || !data.lines?.length) return none;
  const shots = cut?.shots ?? [];
  const lines = data.lines.filter((line) => line.start < duration);
  const kept = shots.length ? lines.filter((line) => !line.clip || inPlace(line, shots)) : lines;
  if (!kept.length || kept.length < data.lines.length * 0.7) return { ...none, state: 'stale' };
  const near = (item) => kept.some((line) => item.start >= line.start - 0.6 && item.start < line.end + 0.6);
  const captions = (data.captions ?? []).filter((item) => item.start < duration && near(item));
  const spoken = (captions.length ? captions : kept).map((line) => ({ ...line, end: Math.min(line.end, duration) }));
  const inner = [];
  for (const shot of shots) {
    if (!Number.isFinite(shot.from)) continue;
    for (const at of data.cuts?.[shot.name] ?? []) {
      const time = shot.start + at - shot.from;
      if (time > shot.start + 0.3 && time < shot.end - 0.3) inner.push(Math.round(time * 100) / 100);
    }
  }
  return {
    state: 'ready', srt: toSrt(spoken), count: spoken.length, inner: [...new Set(inner)].sort((a, b) => a - b),
    extra: (data.extra ?? []).filter((item) => item.start < duration).map((item) => ({ time: item.start, text: item.text })),
  };
}

module.exports = { fitSpeech, toSrt };
