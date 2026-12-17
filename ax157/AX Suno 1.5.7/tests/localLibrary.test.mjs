// 本地库引擎单测：npm test 里也可以单独跑 node --test tests/localLibrary.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  isAudio, baseName, stemOf, dirNames, tag, makeTrack, mergeTags,
  parseCues, cueFromPlan, scoreTrack, matchCues, serialize, deserialize, libraryStats,
  parseTagResponse, tagTracks, MOOD_BY_ID,
} = require('../lib/localLibrary.js');

test('音频扩展名与路径拆分', () => {
  assert.equal(isAudio('D:/曲库/悬疑/紧张.mp3'), true);
  assert.equal(isAudio('D:/曲库/说明.txt'), false);
  assert.equal(baseName('D:\\曲库\\悬疑\\紧张.wav'), '紧张.wav');
  assert.equal(stemOf('D:/曲库/悬疑/紧张-02.flac'), '紧张-02');
  assert.deepEqual(dirNames('D:/曲库/悬疑/紧张.mp3', 'D:/曲库'), ['悬疑']);
});

test('文件名与目录给出情绪标签和能量', () => {
  const tense = tag('悬疑 紧张 追逐 suspense chase');
  assert.ok(tense.tags.includes('suspense'));
  assert.ok(tense.tags.includes('tension'));
  assert.ok(tense.energy > 0.5);

  const calm = tag('舒缓 安静 钢琴 calm soft piano');
  assert.ok(calm.tags.includes('calm'));
  assert.ok(calm.energy < 0.5);

  const hero = tag('反击 爆发 英雄出场');
  assert.ok(hero.tags.includes('hero'));
  assert.ok(hero.energy > 0.7);

  assert.deepEqual(tag('zzz_nothing.wav').tags, []);
});

test('makeTrack 合并人工/LLM 标签，mergeTags 不重复', () => {
  const track = makeTrack({ path: 'D:/库/悬疑/夜雨.wav', root: 'D:/库', llmTags: ['grief'] });
  assert.equal(track.stem, '夜雨');
  assert.deepEqual(track.dirs, ['悬疑']);
  assert.ok(track.tags.includes('grief'));
  assert.ok(track.labels.includes('沉重伤心'));

  const merged = mergeTags(track, ['hero', 'hero', 'nope']);
  assert.equal(merged.tags.filter((id) => id === 'hero').length, 1);
  assert.equal(merged.labels.length, merged.tags.length);
  assert.ok(!merged.tags.includes('nope'));

  assert.equal(makeTrack({ path: 'D:/库/说明.txt' }), null);
});

test('拐点解析：冒号、毫秒、方括号、中文事件', () => {
  const cues = parseCues([
    '00:00 开场，日常铺底',
    '[00:31.5] 真相揭露，音乐抬起',
    '01:12 反击爆发',
    '不是时间的行',
    '00:31.6 重复时间应被丢掉',
  ].join('\n'));
  assert.equal(cues.length, 3);
  assert.deepEqual(cues.map((cue) => cue.time), [0, 31.5, 72]);
  assert.ok(cues[1].text.includes('真相揭露'));

  const fromPlan = cueFromPlan({ time: 12, kind: 'accent', event: '反派登场', emotion: '压迫', music: 'brass stab' });
  assert.equal(fromPlan.kind, 'accent');
  assert.ok(fromPlan.text.includes('反派登场') && fromPlan.text.includes('brass'));
});

test('打分：紧张段更偏紧张曲，安静段更偏舒缓曲', () => {
  const tense = makeTrack({ path: 'D:/库/悬疑/追逐 紧张.wav', root: 'D:/库' });
  const calm = makeTrack({ path: 'D:/库/舒缓/安静 钢琴.wav', root: 'D:/库' });
  const accent = { time: 30, text: '反派逼近，紧张追逐爆发', kind: 'accent' };
  const underlay = { time: 60, text: '两人安静地坐着，回忆往事', kind: 'underlay' };
  assert.ok(scoreTrack(tense, accent).score > scoreTrack(calm, accent).score);
  assert.ok(scoreTrack(calm, underlay).score > scoreTrack(tense, underlay).score);
  assert.ok(scoreTrack(tense, accent).reasons.length >= 1);
});

test('matchCues 默认不重复用同一首，ban 能排除曲目', () => {
  const tracks = [
    makeTrack({ path: 'D:/库/悬疑/紧张 A.wav', root: 'D:/库' }),
    makeTrack({ path: 'D:/库/悬疑/紧张 B.wav', root: 'D:/库' }),
    makeTrack({ path: 'D:/库/舒缓/安静 C.wav', root: 'D:/库' }),
  ];
  const cues = [
    { time: 0, text: '开场安静', kind: 'underlay' },
    { time: 20, text: '紧张追逐', kind: 'accent' },
  ];
  const picked = matchCues(cues, tracks);
  assert.equal(picked.length, 2);
  assert.notEqual(picked[0].track.path, picked[1].track.path);

  const banned = new Set([picked[1].track.path]);
  const again = matchCues(cues, tracks, { ban: (cue, track) => banned.has(track.path) });
  assert.ok(!again.some((item) => item.track.path === banned.values().next().value));
  assert.equal(matchCues([], tracks).length, 0);
  assert.equal(matchCues(cues, []).length, 0);
});

test('索引序列化往返，坏数据不炸', () => {
  const tracks = [makeTrack({ path: 'D:/库/悬疑/紧张.wav', root: 'D:/库', llmTags: ['tension'] })];
  const restored = deserialize(serialize({ folder: 'D:/库', token: 'tok', tracks }));
  assert.equal(restored.tracks.length, 1);
  assert.equal(restored.tracks[0].path, tracks[0].path);
  assert.deepEqual(restored.tracks[0].tags, tracks[0].tags);
  assert.equal(restored.folder, 'D:/库');
  assert.deepEqual(deserialize('{}').tracks, []);
  assert.deepEqual(deserialize('not json').tracks.length, 0);

  const stats = libraryStats(tracks);
  assert.equal(stats.total, 1);
  assert.ok(stats.tagged >= 1);
});

test('LLM 打标结果解析：丢掉未知标签，容忍代码块', () => {
  const parsed = parseTagResponse('```json\n{"items":[{"i":0,"tags":["hero","bogus"],"energy":0.9},{"i":2,"tags":["calm"]}]}\n```');
  assert.deepEqual(parsed.get(0).tags, ['hero']);
  assert.equal(parsed.get(0).energy, 0.9);
  assert.deepEqual(parsed.get(2).tags, ['calm']);
  assert.equal(parsed.has(1), false);
  assert.throws(() => parseTagResponse('没有 json'));
});

test('tagTracks 分批请求并回调', async () => {
  const calls = [];
  const fakeFetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, count: body.messages[1].content.split('\n').length });
    const content = JSON.stringify({ items: [{ i: 0, tags: ['hero'], energy: 0.8 }] });
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
  };
  const tracks = [
    makeTrack({ path: 'D:/库/a.wav', root: 'D:/库' }),
    makeTrack({ path: 'D:/库/b.wav', root: 'D:/库' }),
  ];
  const seen = [];
  const result = await tagTracks({
    fetch: fakeFetch, provider: 'deepseek', key: 'k', url: 'https://api.deepseek.com/chat/completions',
    tracks, batch: 1, onBatch: (track, value) => seen.push([track.path, value.tags]),
  });
  assert.equal(calls.length, 2);
  assert.equal(result.size, 2);
  assert.equal(seen.length, 2);
});

test('词表 ID 稳定，供后台与插件共用', () => {
  for (const id of ['hero', 'tension', 'calm', 'grief', 'epic']) assert.ok(MOOD_BY_ID.has(id));
});

test('后台探测超时：fetch 一直不回时 health() 约 1.5 秒返回 null，不卡面板', async () => {
  const { LibraryClient, HEALTH_TIMEOUT_MS } = require('../lib/libraryClient.js');
  const client = new LibraryClient({ fetch: () => new Promise(() => {}) });
  const started = Date.now();
  assert.equal(await client.health(), null);
  const spent = Date.now() - started;
  assert.ok(spent >= HEALTH_TIMEOUT_MS - 50 && spent < HEALTH_TIMEOUT_MS + 1000, `用了 ${spent}ms`);
});

test('英文词按整词匹配：warm 不算 war，quiet 归到舒缓', () => {
  const { makeTrack } = require('../lib/localLibrary.js');
  assert.deepEqual(makeTrack({ path: 'C:/x/温暖回忆_warm.wav', root: 'C:/x' }).tags, ['hope', 'rain']);
  assert.ok(makeTrack({ path: 'C:/x/安静钢琴_quiet_piano.wav', root: 'C:/x' }).tags.includes('calm'));
  assert.deepEqual(makeTrack({ path: 'C:/x/war_drums.wav', root: 'C:/x' }).tags, ['ethnic']);
});

test('剧本粗分：不带时间按段落均分，带时间按时间', () => {
  const { scriptSegments } = require('../lib/localLibrary.js');
  const plain = scriptSegments('被同事冷嘲热讽，委屈压抑。\n\n董事会上她当众反击，全场震惊。', 60);
  assert.equal(plain.length, 2);
  assert.equal(plain[1].time, 30);
  assert.ok(plain[1].tags.includes('hero'));
  const stamped = scriptSegments('00:00 安静开场\n00:31 被追 紧张', 60);
  assert.deepEqual(stamped.map((s) => s.time), [0, 31]);
  assert.ok(stamped[1].tags.includes('tension'));
});

test('按段落标签挑歌：只在本段标签里挑，库里没有才退回整个曲库', () => {
  const { matchCues, segmentCue } = require('../lib/localLibrary.js');
  const tracks = [
    { path: 'calm.wav', tags: ['calm'], energy: 0.25 },
    { path: 'hero.wav', tags: ['hero'], energy: 0.95 },
  ];
  const cues = [
    segmentCue({ time: 0, text: '', kind: 'accent', tags: ['calm'] }, new Set(['calm'])),
    segmentCue({ time: 10, text: '', kind: 'accent', tags: ['grief'] }, new Set(['calm'])),
  ];
  const picks = matchCues(cues, tracks);
  assert.equal(picks[0].track.path, 'calm.wav');
  assert.equal(picks[1].track.path, 'hero.wav');
});
