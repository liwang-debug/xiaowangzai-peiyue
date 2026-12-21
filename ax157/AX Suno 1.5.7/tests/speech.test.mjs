import test from 'node:test';
import assert from 'node:assert/strict';
import speech from '../lib/speech.js';
import analyze from '../lib/analyze.js';

const data = { found: true, cuts: { 'b.mp4': [3, 9, 40] }, extra: [{ start: 26, end: 38, text: "I'm fine" }],
  lines: [{ start: 0.3, end: 5.7, who: 'WAYNE', text: 'Come on. Get up.', clip: 'a.mp4' }, { start: 39.4, end: 46, who: 'MISA', text: 'Wayne!', clip: 'b.mp4' }],
  captions: [{ start: 0.3, end: 1.1, who: 'WAYNE', text: 'Come on.' }, { start: 1.5, end: 2.3, who: 'WAYNE', text: 'Get up.' }, { start: 39.7, end: 40.5, who: 'MISA', text: 'Wayne!' }] };
const cut = { shots: [{ start: 0, end: 38, name: 'a.mp4', from: 3 }, { start: 38, end: 78, name: 'b.mp4', from: 1 }] };

test('ScriptSync 的台词变成字幕，镜头内的画面切换换算到时间线', () => {
  const got = speech.fitSpeech(data, cut, 78);
  assert.deepEqual([got.state, got.count, got.inner], ['ready', 3, [40, 46, 77]]);
  assert.deepEqual(analyze.srtLines(got.srt, 78).map((line) => [line.start, line.end, line.text]), [[0.3, 1.1, 'WAYNE: Come on.'], [1.5, 2.3, 'WAYNE: Get up.'], [39.7, 40.5, 'MISA: Wayne!']]);
});
test('剪辑改过、记录对不上就不用', () => {
  assert.equal(speech.fitSpeech(data, { shots: [{ start: 0, end: 20, name: 'a.mp4' }, { start: 20, end: 60, name: 'c.mp4' }] }, 60).state, 'stale');
  assert.equal(speech.fitSpeech(null, cut, 78).state, 'none');
  assert.equal(speech.fitSpeech({ found: false }, cut, 78).state, 'none');
});
test('分析时用实际台词时间和没人说话的空当', async () => {
  const got = speech.fitSpeech(data, cut, 78);
  let asked;
  const ask = async (messages) => { asked = messages; return JSON.stringify({ style: 's', cues: [{ time: 0, music: 'a' }, { time: 39.5, music: 'b' }] }); };
  const result = await analyze.analyzeEpisode({ ask, duration: 78, synopsis: 'WAYNE: Come on.', srt: got.srt, cut: { ...cut, inner: got.inner, extra: got.extra } });
  assert.match(asked[0].content, /字幕是成片里真正说出来的时间/);
  assert.match(asked[1].content, /画面切换点：40、46、77[\s\S]*剧本里没有的台词：26 I'm fine[\s\S]*没有台词的地方：00:02\.3–00:39\.7、00:40\.5–01:18\.0/);
  assert.equal(result.plan.cues[1].time, 40);
});
