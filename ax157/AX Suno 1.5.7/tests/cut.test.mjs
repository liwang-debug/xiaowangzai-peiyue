import test from 'node:test';
import assert from 'node:assert/strict';
import premiere from '../lib/premiere.js';
import analyze from '../lib/analyze.js';
import suno from '../lib/sunoPrompt.js';
import tree from '../lib/tree.js';

const at = (seconds) => async () => ({ seconds });
const track = (name, clips) => ({ name, getTrackItems: async (type) => (type === 'clip' ? clips.map(([start, end, title]) => ({ getStartTime: at(start), getEndTime: at(end), getName: async () => title })) : []) });
function fixture(video, audio, whole) {
  const sequence = { guid: 's', name: 'EP39', getEndTime: at(whole), getVideoTrackCount: async () => video.length, getVideoTrack: async (i) => video[i], getAudioTrackCount: async () => audio.length, getAudioTrack: async (i) => audio[i] };
  return { Constants: { TrackItemType: { CLIP: 'clip', TRANSITION: 't' } }, Project: { getActiveProject: async () => ({ guid: 'p', getActiveSequence: async () => sequence }) },
    Markers: { getMarkers: async () => ({ getMarkers: async () => [{ getStart: at(50), getName: async () => '反转', getComments: async () => '' }, { getStart: at(200), getName: async () => '画面外', getComments: async () => '' }] }) } };
}
const real = () => fixture([track('V1', [[0, 6, 'E39_S01'], [6, 38, 'E39_S01'], [38, 78, 'E39_S02'], [78, 132, 'E39_S03']]), track('V2', [[66, 69, '叠加']])],
  [track('DX 1', [[0, 38, 'E39_S01'], [45, 132, 'E39_S02']]), track('A7', [[0, 226, 'Bars and Tone - Rec 709']]), track('MX 1', [[38, 45, '歌.wav']])], 226);

test('配乐长度按画面算，占位条撑长的序列不算', async () => {
  const now = await premiere.readSequence(real());
  assert.deepEqual([now.duration, now.whole], [132, 226]);
  assert.equal((await premiere.readSequence(fixture([], [], 60))).duration, 60);   // 没有视频就用序列长度
});

test('读真实剪辑：镜头、没有同期声的空当、标记', async () => {
  const cut = await premiere.readCut(real());
  assert.equal(cut.shots.length, 5);
  assert.deepEqual(cut.quiet, [[38, 45]]);
  assert.deepEqual(cut.markers, [{ time: 50, text: '反转' }]);
  assert.match(analyze.cutText(cut), /^\[0–38\] E39_S01（中间切点 6）\n\[38–78\] E39_S02\n\[66–69\] V2 叠在上面 叠加\n/);
  assert.equal(analyze.cutText(undefined), '');
});

test('分析带上真实剪辑，剧情点落在切点上', async () => {
  const cut = await premiere.readCut(real());
  let asked;
  const ask = async (messages) => { asked = messages; return JSON.stringify({ style: 's', cues: [{ time: 0, music: 'a' }, { time: 38.6, music: 'b' }, { time: 90, music: 'c' }] }); };
  const result = await analyze.analyzeEpisode({ ask, duration: 132, synopsis: '甲：你好', cut });
  assert.match(asked[1].content, /真实时间线（秒，画面到 132\.0 秒结束）/);
  assert.match(asked[0].content, /时间以它为准/);
  assert.deepEqual(result.plan.cues.map((cue) => cue.time), [0, 38, 90]);
  await analyze.analyzeEpisode({ ask, duration: 132, synopsis: '甲：你好' });
  assert.doesNotMatch(asked[0].content, /时间以它为准/);
});

const good = `Instrumental underscore. ${'Quiet strings trace a clear rising motif. '.repeat(8)}`;
test('按音乐 skill 写提示词：每首独立，不合规则带原因重写', async () => {
  const cues = tree.cueRows('00:00.0 开场 — a\n00:38.0 警告 — b\n01:18.0 告别 — c');
  const cut = await premiere.readCut(real());
  const seen = [];
  const replies = [{ pieces: [1, 2, 3].map((piece) => ({ piece, use: '用途', prompt: piece === 2 ? `${good} 00:12 hit` : good })) }, { pieces: [3, 1, 2].map((piece) => ({ piece, use: `用途${piece}`, prompt: good })) }];
  const ask = async (messages) => { seen.push(messages.map((m) => m.content).join('\n')); return JSON.stringify(replies.shift()); };
  const made = await suno.writeSunoPrompts({ ask, duration: 132, name: 'EP39', brief: '方向\n风格：dark', cues, marks: {}, synopsis: '甲：你好', cut });
  assert.deepEqual(made.map((piece) => [piece.start, piece.end, piece.use]), [[0, 38, '用途1'], [38, 78, '用途2'], [78, 132, '用途3']]);
  assert.match(seen[0], /剪辑节奏：2 个镜头，平均 19\.0 秒一个/);
  assert.match(seen[1], /第 2 首写了时间码/);
  await assert.rejects(suno.writeSunoPrompts({ ask: async () => '{}', duration: 132, brief: 'x', cues, marks: {}, synopsis: '' }), /不合规则/);
  assert.equal((await suno.writeSunoPrompts({ ask: async () => JSON.stringify({ pieces: [{ piece: 1, prompt: good }] }), duration: 132, brief: 'x', cues, marks: {}, synopsis: '', whole: true })).length, 1);
});
test('提示词检查', () => {
  assert.equal(suno.flaw(good), '');
  for (const bad of ['short', `${good}中文`, `${good} part 2 of 3`, good.replace('Instrumental', 'A'), good.repeat(9)]) assert.notEqual(suno.flaw(bad), '');
});

test('提示词剔除压音量和滤波扫频，按 skill 可以给对白留空间',async()=>{
 for(const phrase of ['Lower the volume.','Sidechain pumping.','Duck the music.','Low-pass filter sweep.','Muffled texture.','Roll off the highs.','Darken the top end.'])assert.match(suno.flaw(good+phrase),/混音/);
 assert.equal(suno.flaw(good+' Clear dialogue space.'),'');
 assert.equal(suno.flaw(good+' Sweeping low strings, muted trumpet and soft piano.'),'');
 let count=0;
 const result=await suno.writeSunoPrompts({ask:async()=>JSON.stringify({pieces:[{piece:1,prompt:good+(++count===1?' Low-pass filter sweep.':'')}]}),duration:40,brief:'test',cues:[{time:0,text:'a'}],marks:{},whole:true});
 assert.equal(count,2);assert.equal(result[0].prompt,good.trim());
});
test('整集、分段、备用草稿都保留清晰音色要求',async()=>{
 const score=(await import('../lib/score.js')).default;
 const music='Piano motif. Leave room for dialogue. Low pass filter sweep.';
 const list=[score.makePrompt(40,'Piano.',music),score.compilePlan(40,{style:music,cues:[{time:0,kind:'build',music}]}).prompt,score.piecePrompts(40,'风格：'+music,[{time:0,text:'a — '+music}],{})[0].prompt];
 for(const p of list){assert.match(p,/natural highs/);assert.match(p,/Piano/);assert.match(p,/room for dialogue/);assert.doesNotMatch(p,/low pass/i);}
});
