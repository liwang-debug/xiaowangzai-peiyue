// WAV 检查与整集处理（裁到序列时长、首尾渐变、-12 dB、对白处再压 7 dB）。
// 与 PR-Suno-Score companion/wav.mjs 算法一致，改成 Uint8Array/DataView，Premiere UXP 内可直接运行。
'use strict';
const { SunoError } = require('./util.js');

const ascii = (bytes, start, end) => String.fromCharCode(...bytes.subarray(start, end));

function inspectWav(input) {
  const bad = () => new SunoError('需要 RIFF/WAVE 格式的 PCM 或 32 位浮点音频。');
  if (input.length < 12 || ascii(input, 0, 4) !== 'RIFF' || ascii(input, 8, 12) !== 'WAVE') throw bad();
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const limit = view.getUint32(4, true) + 8;
  if (limit > input.length || limit < 12) throw bad();
  const chunks = [];
  for (let offset = 12; offset + 8 <= limit;) {
    const id = ascii(input, offset, offset + 4);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const next = start + size + (size % 2);
    if (next > limit) throw bad();
    chunks.push({ id, offset, start, size, next });
    offset = next;
  }
  const fmt = chunks.find((chunk) => chunk.id === 'fmt ');
  const data = chunks.find((chunk) => chunk.id === 'data');
  if (!fmt || fmt.size < 16 || !data) throw bad();
  const at = fmt.start;
  let format = view.getUint16(at, true);
  if (format === 0xfffe && fmt.size >= 40 && view.getUint16(at + 16, true) >= 22) {
    const sub = Array.from(input.subarray(at + 24, at + 40), (b) => b.toString(16).padStart(2, '0')).join('');
    if (sub === '0100000000001000800000aa00389b71') format = 1;
    if (sub === '0300000000001000800000aa00389b71') format = 3;
  }
  const channels = view.getUint16(at + 2, true);
  const sampleRate = view.getUint32(at + 4, true);
  const blockSize = view.getUint16(at + 12, true);
  const width = view.getUint16(at + 14, true) / 8;
  if (!((format === 1 && [2, 3, 4].includes(width)) || (format === 3 && width === 4)) || channels < 1 || channels > 2 ||
      sampleRate < 8000 || sampleRate > 96000 || blockSize !== channels * width || data.size % blockSize !== 0 || data.size === 0) throw bad();
  return { format, channels, sampleRate, blockSize, width, chunks, data, frames: data.size / blockSize };
}

function windowsOf(intervals, sampleRate) {
  const sorted = intervals.map(([s, e]) => [Math.round(s * sampleRate), Math.round(e * sampleRate)]).sort((a, b) => a[0] - b[0]);
  const windows = [];
  for (const interval of sorted) {
    const last = windows[windows.length - 1];
    if (last && interval[0] <= last[1] + sampleRate * 0.35) last[1] = Math.max(last[1], interval[1]);
    else windows.push(interval);
  }
  return windows;
}

const readInt = (view, offset, width) => width === 2 ? view.getInt16(offset, true)
  : width === 4 ? view.getInt32(offset, true)
  : ((view.getUint8(offset) | (view.getUint8(offset + 1) << 8) | (view.getInt8(offset + 2) << 16)));
function writeInt(view, offset, width, value) {
  if (width === 2) view.setInt16(offset, value, true);
  else if (width === 4) view.setInt32(offset, value, true);
  else { view.setUint8(offset, value & 255); view.setUint8(offset + 1, (value >> 8) & 255); view.setUint8(offset + 2, (value >> 16) & 255); }
}

function conformWav(input, duration, dialogue = []) {
  const wav = inspectWav(input);
  const { sampleRate, blockSize, data, format, width } = wav;
  const targetFrames = Math.floor(duration * sampleRate);
  const originalDuration = wav.frames / sampleRate;
  if (targetFrames <= 0 || targetFrames * blockSize > 110 * 1024 * 1024) throw new SunoError('目标音频长度超出支持范围。');
  if (duration - originalDuration > 0.75) {
    throw new SunoError(`此版本只有 ${originalDuration.toFixed(1)} 秒，短于当前序列，请选另一版或重新生成。`);
  }
  const musicFrames = Math.min(wav.frames, targetFrames);
  const outputBytes = targetFrames * blockSize;
  const audio = new Uint8Array(8 + outputBytes + (outputBytes % 2));
  const view = new DataView(audio.buffer);
  audio.set([0x64, 0x61, 0x74, 0x61]); // 'data'
  view.setUint32(4, outputBytes, true);
  audio.set(input.subarray(data.start, data.start + musicFrames * blockSize), 8);
  const windows = windowsOf(dialogue, sampleRate);
  const attack = sampleRate * 0.12;
  const release = sampleRate * 0.23;
  const fadeIn = Math.min(sampleRate * 0.12, musicFrames / 4);
  const fadeOut = Math.min(sampleRate * 0.65, musicFrames / 4);
  const musicGain = 10 ** (-12 / 20);
  const duck = 1 - 10 ** (-7 / 20);
  let index = 0;
  for (let frame = 0; frame < musicFrames; frame++) {
    while (index < windows.length && frame > windows[index][1] + release) index++;
    const window = windows[index];
    let level = musicGain * Math.min(1, frame / fadeIn, (musicFrames - frame - 1) / fadeOut);
    if (window) {
      const envelope = Math.max(0, Math.min(1, (frame - window[0] + attack) / attack, (window[1] + release - frame) / release));
      level *= 1 - duck * envelope;
    }
    for (let channel = 0; channel < wav.channels; channel++) {
      const offset = 8 + frame * blockSize + channel * width;
      if (format === 3) {
        const sample = view.getFloat32(offset, true);
        view.setFloat32(offset, Number.isFinite(sample) ? Math.min(1, Math.max(-1, sample)) * level : 0, true);
      } else {
        writeInt(view, offset, width, Math.round(readInt(view, offset, width) * level));
      }
    }
  }
  const parts = wav.chunks.map((chunk) => {
    if (chunk === data) return audio;
    const copy = input.slice(chunk.offset, chunk.next);
    if (chunk.id === 'fact' && chunk.size >= 4) new DataView(copy.buffer).setUint32(8, targetFrames, true);
    return copy;
  });
  const total = 12 + parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  out.set(input.subarray(0, 12));
  new DataView(out.buffer).setUint32(4, total - 8, true);
  let at = 12;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return { audio: out, originalDuration, duration: targetFrames / sampleRate };
}

// 波纹：count 根柱子的峰值，0–100，最响的一根是 100。每根只抽查一部分采样，长歌也很快
function wavePeaks(input, count) {
  const { format, channels, blockSize, width, data, frames } = inspectWav(input);
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const bars = [];
  for (let i = 0; i < count; i++) {
    const from = Math.floor(frames * i / count);
    const to = Math.floor(frames * (i + 1) / count);
    const step = Math.max(1, Math.floor((to - from) / 1500));
    let top = 0;
    for (let frame = from; frame < to; frame += step) {
      const offset = data.start + frame * blockSize + (frame % channels) * width;
      const value = Math.abs(format === 3 ? view.getFloat32(offset, true) : readInt(view, offset, width));
      if (value > top) top = value;
    }
    bars.push(top);
  }
  const loudest = Math.max(...bars) || 1;
  return bars.map((bar) => Math.round(bar * 100 / loudest));
}

// 按 I/O 点切一段原曲。音量不变，只在两头加 8 毫秒渐变防爆音
function cutWav(input, from, to) {
  const { sampleRate, blockSize, channels, width, format, chunks, data, frames } = inspectWav(input);
  const first = Math.max(0, Math.min(frames, Math.round(from * sampleRate))), last = Math.max(first, Math.min(frames, Math.round(to * sampleRate)));
  const count = last - first, bytes = count * blockSize;
  if (count < sampleRate * .1) throw new SunoError('选的这段太短，请重新打 I/O 点。');
  const fmt = chunks.find((chunk) => chunk.id === 'fmt '), head = input.subarray(fmt.offset, fmt.next);
  const out = new Uint8Array(12 + head.length + 8 + bytes + (bytes % 2)), view = new DataView(out.buffer);
  const put = (at, text) => { for (let i = 0; i < 4; i++) out[at + i] = text.charCodeAt(i); };
  put(0, 'RIFF'); view.setUint32(4, out.length - 8, true); put(8, 'WAVE');
  out.set(head, 12);
  const at = 12 + head.length;
  put(at, 'data'); view.setUint32(at + 4, bytes, true);
  out.set(input.subarray(data.start + first * blockSize, data.start + last * blockSize), at + 8);
  const fade = Math.min(Math.round(sampleRate * .008), count >> 1);
  for (let i = 0; i < fade; i++) for (const frame of [i, count - 1 - i]) for (let c = 0; c < channels; c++) {
    const offset = at + 8 + frame * blockSize + c * width;
    if (format === 3) view.setFloat32(offset, view.getFloat32(offset, true) * i / fade, true);
    else writeInt(view, offset, width, Math.round(readInt(view, offset, width) * i / fade));
  }
  return { audio: out, duration: count / sampleRate };
}

module.exports = { inspectWav, conformWav, cutWav, wavePeaks };
