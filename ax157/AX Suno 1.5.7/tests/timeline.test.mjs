import test from 'node:test';
import assert from 'node:assert/strict';
import premiere from '../lib/premiere.js';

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
