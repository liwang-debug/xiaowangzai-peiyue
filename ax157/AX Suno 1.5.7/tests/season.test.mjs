import test from 'node:test';
import assert from 'node:assert/strict';
import season from '../lib/season.js';
import tree from '../lib/tree.js';
import analyze from '../lib/analyze.js';
import score from '../lib/score.js';
import library from '../lib/localLibrary.js';

const { splitSeason, episodeOfName, carryOver, sameShow } = season;
const keys = (text) => splitSeason(text).map((item) => item.key).join();

test('整部剧本拆成每集', () => {
  assert.equal(keys('剧名\n人物：甲\n第1集\n甲：你好\n第二集 重逢\n乙：嗯\n第８集夜里剩12小时，原期限到了\n第二十一集\n丙：走'), '1,2,21');
  assert.equal(keys('EP01: The Flight\na\nEPISODE 2\nb\nEP.3 (Continued)\nc\nEpisode 12\nd'), '1,2,3,12');
  assert.equal(keys('EPISODE 9 INT. CAMPUS - NIGHT\nx\n第10集 10-1 学校 日\ny'), '9,10');
  assert.equal(splitSeason('第10集 10-1 学校 日\ny')[0].text, '10-1 学校 日\ny');
  assert.equal(keys('1-1 家 日\na\n1-2 街 夜\nb\n2-1 家 日\nc\n2-2 街\nd\n3-1 家 日\ne'), '1,2,3');
  const toc = splitSeason('第1集\n第2集\n\n第1集\n正文一\n第1集（续）\n续文\n第2集\n正文二');
  assert.deepEqual(toc.map((item) => item.text), ['正文一\n续文', '正文二']);
  assert.equal(keys('没有分集\n第一章'), '');
  assert.deepEqual(splitSeason('37. 第三十七集\n第37集\n甲\n38. 第三十八集\n第38集\n乙').map((item) => item.text), ['甲', '乙']);
});

test('从时间线名字认集号', () => {
  for (const [name, key] of [['AX40_EP12_v2', '12'], ['EP38', '38'], ['第十二集 精剪', '12'], ['03集', '3'], ['E7 final', '7'], ['05', '5'], ['Sequence 01', ''], ['预告 1080p', '']]) assert.equal(episodeOfName(name), key, name);
});

test('换新版剧本带上原来的分析', () => {
  const old = [{ key: '1', text: 'A', cues: 'x' }, { key: '2', text: 'B改', source: 'B', cues: 'y' }, { key: '3', text: 'C', cues: 'z', marks: {} }];
  const fresh = [{ key: '1', title: 't', text: 'A' }, { key: '2', text: 'B' }, { key: '3', text: 'C2' }, { key: '4', text: 'D' }];
  assert.ok(sameShow(old, fresh));
  const next = carryOver(old, fresh);
  assert.deepEqual(next.map((item) => [item.text, item.cues, Boolean(item.stale)]), [['A', 'x', false], ['B改', 'y', false], ['C2', 'z', true], ['D', undefined, false]]);
});

const script = '39.1 日 外 山门前\n人物：维恩、赵雷\n\nWAYNE (温和道)\nCome on, Zhao.\nGet up.\n来啊，赵。\n\n△警报响起\n【全息画面】断头台\n林晚：你来了';
test('剧本逐行分类', () => {
  assert.deepEqual(tree.scriptRows(script).map((row) => row.type), ['scene', 'action', 'speaker', 'talk', 'talk', 'action', 'action', 'insert', 'talk']);
});

test('拐点挂到剧本行，按时间递增，可改可删', () => {
  const rows = tree.scriptRows(script);
  const text = '00:00.0 开场 — pad\n说明\n00:20.0 警报 — hit\n00:40.0 收';
  const put = (marks) => tree.placeCues(tree.cueRows(text), rows, marks, 60).map((cue) => cue.row);
  assert.deepEqual(put({ '开场 — pad': { line: 2 }, '警报 — hit': { line: 6 }, 收: { line: 1 } }), [2, 6, 6]);
  assert.deepEqual(put({}), [0, 3, 6]);
  assert.equal(tree.putCue(text, 2, 45, '警报'), '00:00.0 开场 — pad\n说明\n00:40.0 收\n00:45.0 警报');
  assert.equal(tree.putCue(text, undefined, 10, '新'), '00:00.0 开场 — pad\n说明\n00:10.0 新\n00:20.0 警报 — hit\n00:40.0 收');
  assert.equal(tree.putCue(text, 0, 0, ''), '说明\n00:20.0 警报 — hit\n00:40.0 收');
  assert.equal(tree.readTime('01:05.5'), 65.5);
  assert.ok(Number.isNaN(tree.readTime('x')));
  const lines = [{ start: 1, text: 'a' }, { start: 19, text: 'b' }, { start: 30, text: 'c' }];
  assert.deepEqual(tree.placeCues(tree.cueRows(text), lines, {}, 60).map((cue) => cue.row), [0, 1, 2]);
});

test('剧情点并成三首，各写一份提示词', () => {
  const cues = [0, 49, 102, 143, 204].map((time, i) => ({ time, text: `事${i} — music ${i}` }));
  const spans = (marks, list = cues, duration = 226) => score.splitPieces(list, marks, duration).map((piece) => [piece.start, piece.end, piece.cues.length]);
  assert.deepEqual(spans({}), [[0,49,1],[49,102,1],[102,143,1],[143,204,1],[204,226,1]]);
  const marks = Object.fromEntries(cues.map((cue, i) => [cue.text, { piece: [1, 1, 2, 3, 3][i], kind: 'build' }]));
  assert.deepEqual(spans(marks), [[0, 102, 2], [102, 143, 1], [143, 226, 2]]);
  const three = JSON.parse(JSON.stringify(marks));
  for (const tag of Object.values(three)) delete tag.kind;
  marks['事1 — music 1'].piece = undefined;
  assert.deepEqual(spans(marks), spans({}));
  assert.deepEqual(spans({}, cues.slice(0, 2)), [[0, 49, 1], [49, 137.5, 1], [137.5, 226, 1]]);
  assert.deepEqual(spans({}, [{ time: 0, text: 'a' }, { time: 5, text: 'b' }, { time: 9, text: 'c' }], 20), [[0, 5, 1],[5, 9, 1],[9, 20, 1]]);
  const made = score.piecePrompts(226, '剧情\n风格：dark strings\n避开：no choir', cues, three);
  assert.equal(made.length, 3);
  assert.match(made[1].prompt, /about 41 seconds.*part 2 of 3/);
  assert.match(made[1].prompt, /00:00 music — music 2/);
  assert.match(made[2].prompt, /dark strings[\s\S]*Avoid: no choir\nFinish/);
  assert.ok(!made[0].prompt.includes('剧情') && /End open/.test(made[0].prompt));
  assert.throws(() => score.piecePrompts(226, '', cues, {}));
});

test('歌曲库按剧情推荐', () => {
  const item = (id, prompt, duration, tags = []) => ({ song: { id, duration }, track: library.makeTrack({ path: 'song.wav', title: id, genre: prompt, llmTags: tags }) });
  const items = [item('a', 'tense suspense thriller', 120), item('b', 'calm peaceful acoustic', 120), item('c', 'tense suspense thriller', 20), item('d', '', 120), item('e', 'tense suspense thriller vocal', 120, ['vocal'])];
  const ids = (cues) => library.pickSongs(items, cues, 60).map((hit) => hit.song.id);
  const tense = ids([{ text: '危险逼近 — tense thriller pulse', kind: 'build' }]);
  assert.equal(tense[0], 'a');
  assert.ok(!tense.includes('b') && !tense.includes('c') && !tense.includes('d'));
  assert.equal(ids([{ text: '重逢 — calm peaceful guitar', kind: 'underlay' }])[0], 'b');
  assert.deepEqual(ids([]), []);
  assert.deepEqual(ids([{ text: '危险逼近 — cold drones', kind: 'build', moods: ['tension'] }]).slice(0, 1), ['a']);
  assert.deepEqual(ids([{ text: 'tense', kind: 'build', moods: ['christmas'] }]), []);
});

test('估算文字框行数', () => {
  assert.equal(tree.textLines('', 100, 10), 1);
  assert.equal(tree.textLines('一二三四五六七八九十甲', 100, 10), 2);
  assert.equal(tree.textLines('ab\ncd', 100, 10), 2);
  assert.equal(tree.textLines('x'.repeat(40), 100, 10), 3);
});

test('拆得太碎时并成几个剧情点', async () => {
  const cues = Array.from({ length: 12 }, (_, i) => ({ time: i * 18, line: i + 1, kind: 'build', function: '行动对抗', variant: '试探', event: `事${i}`, emotion: '紧', path: '观众从静到惊', music: 'm' }));
  const result = await analyze.analyzeEpisode({ ask: async () => JSON.stringify({ style: 's', avoid: 'no choir', cues }), duration: 226, synopsis: script });
  assert.equal(result.plan.cues.length, 6);
  assert.equal(result.plan.cues[0].time, 0);
  assert.match(result.prompt, /Avoid: no choir/);
  assert.match(result.cues, /行动对抗·试探：事0 · 紧 — m/);
  assert.equal(Object.values(result.marks)[0].path, '观众从静到惊');
});

test('分析时给剧本编号，回来的行号对得上', async () => {
  let asked;
  const ask = async (messages) => { asked = messages[1].content; return JSON.stringify({ brief: 'b', style: 'dark', cues: [{ time: 0, line: 1, kind: 'underlay', event: '开场', emotion: '静', music: 'pad' }, { time: 20, line: 7, kind: 'accent', event: '警报', emotion: '惊', music: 'hit' }] }); };
  const result = await analyze.analyzeEpisode({ ask, duration: 60, synopsis: script });
  assert.match(asked, /7\| △警报响起/);
  assert.deepEqual(tree.placeCues(tree.cueRows(result.cues), tree.scriptRows(script), result.marks, 60).map((cue) => [cue.row, cue.kind, cue.guess]), [[0, 'underlay', false], [6, 'accent', false]]);
});

test('服从转折点，三至五首和短段合并',()=>{
 assert.ok(score.beatLimit(80)>=5);
 const cues=[0,16,53,72,130].map((time,i)=>({time,text:'c'+i}));
 const split=ns=>score.splitPieces(cues,Object.fromEntries(cues.map((c,i)=>[c.text,{piece:ns[i]}])),150).map(c=>c.start);
 assert.equal(split([1,1,1,1,1]).length,3);
 assert.deepEqual(split([1,2,2,2,2]),[0,16,53]);
 assert.deepEqual(split([1,2,2,3,4]),[0,16,72,130]);
 assert.deepEqual(split([1,2,3,4,5]),[0,16,53,72,130]);
 cues[1].time=7;
 assert.deepEqual(split([1,2,3,4,5]),[0,53,72,130]);
});

test('稀疏剧情点也能从头到尾安排三首，短集无重叠',()=>{
 for (const duration of [15,20,37.2,44.99,45,46.8,80.38,126.63,226]){
  for (const times of [[0],[0,1],[0,duration/2],[0,8,12,duration-1]]){
   const cues=times.map((time,i)=>({time,text:'beat'+i}));
   const parts=score.splitPieces(cues,{},duration);
   assert.equal(parts.length,3);
   assert.equal(parts[0].start,0);
   assert.equal(parts.at(-1).end,duration);
   parts.forEach((p,i)=>{
    assert.ok(p.cues.length);
    if(i)assert.equal(p.start,parts[i-1].end);
    assert.ok(p.end>p.start && (duration<45 || p.end-p.start>=14.99999));
   });
  }
 }
});
test('单组优先按功能变化选两个真实切点',()=>{
 const cues=[0,16,32,52,76].map((time,i)=>({time,text:'event'+i}));
 const marks=Object.fromEntries(cues.map((c,i)=>[c.text,{piece:1,kind:['build','build','accent','accent','release'][i]}]));
 assert.deepEqual(score.splitPieces(cues,marks,100).map(s=>s.start),[0,32,76]);
});
