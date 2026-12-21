import test from 'node:test';
import assert from 'node:assert/strict';
import premiere from '../lib/premiere.js';
import wav from '../lib/wav.js';

const media = (path) => ({ name: path.split('\\').pop(), getMediaFilePath: () => path });
function fixture(tracks, binItems = []) {
  const clip = (path) => ({ getProjectItem: () => (path ? media(path) : null) });
  const list = tracks.map(([name, ...paths]) => ({ name, getTrackItems: (type) => (type === 'clip' ? paths.map(clip) : []) }));
  const bin = { name: '04 音乐', getItems: () => [{ name: 'EP', getItems: () => binItems.map(media) }] };
  const sequence = { guid: 's', name: 'EP', getEndTime: () => ({ seconds: 60 }), getAudioTrackCount: () => list.length, getAudioTrack: (i) => list[i] };
  return {
    Project: { getActiveProject: () => ({ guid: 'p', getActiveSequence: () => sequence, getRootItem: () => ({ getItems: () => [bin] }) }) },
    Constants: { TrackItemType: { CLIP: 'clip', TRANSITION: 'transition' } }, ClipProjectItem: { cast: (item) => item },
  };
}

test('只收音乐：音乐轨全收，其他轨只认音乐素材箱和 Suno 文件', async () => {
  const ppro = fixture([
    ['DX 1', 'D:\\a\\对白 (abcd1234).wav'], ['SFX', 'D:\\a\\门.wav'],
    ['MX 1', 'D:\\a\\Song.WAV', 'D:\\a\\Song.WAV', 'D:\\a\\视频.mp4', ''],
    ['音频 3', 'D:\\a\\脚步.wav', 'D:\\b\\夜行 (abcd1234).wav', 'D:\\m\\箱里的.mp3'],
  ], ['D:\\m\\箱里的.mp3']);
  assert.deepEqual(await premiere.timelineMusic(ppro), ['D:\\a\\Song.WAV', 'D:\\b\\夜行 (abcd1234).wav', 'D:\\m\\箱里的.mp3']);
  assert.equal(await premiere.timelineMark(ppro), 'p/s:1,1,4,3');
});

test('波纹：前轻后响', () => {
  const frames = 8000;
  const bytes = new Uint8Array(44 + frames * 2);
  const view = new DataView(bytes.buffer);
  const word = (at, text) => [...text].forEach((c, i) => { bytes[at + i] = c.charCodeAt(0); });
  word(0, 'RIFF'); view.setUint32(4, 36 + frames * 2, true); word(8, 'WAVEfmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 8000, true); view.setUint32(28, 16000, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); word(36, 'data'); view.setUint32(40, frames * 2, true);
  assert.deepEqual(wav.wavePeaks(bytes, 4), [0, 0, 0, 0]);
  for (let i = 0; i < frames; i++) view.setInt16(44 + i * 2, i < frames / 2 ? 1000 : -20000, true);
  assert.deepEqual(wav.wavePeaks(bytes, 4), [5, 5, 100, 100]);
});
