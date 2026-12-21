import test from 'node:test';
import assert from 'node:assert/strict';
import season from '../lib/season.js';
import tree from '../lib/tree.js';
import analyze from '../lib/analyze.js';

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
