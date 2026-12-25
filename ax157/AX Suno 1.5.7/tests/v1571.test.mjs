import test from 'node:test';
import assert from 'node:assert/strict';
import upm from '../lib/upm.js';
import suno from '../lib/sunoPrompt.js';
import tree from '../lib/tree.js';
const span={start:0,end:30};
test('三段式检索：2–4 行词组，排除词只留在筛选里',()=>{
  const p=upm.upmPlan({search:'dark hybrid action with heavy drums, no vocals, building fast',keywords:['hybrid action','epic action drums','action hits stops','dark pulse','low brass'],avoid:['no trailer drums','中文'],listen:'听 stop'},span);
  assert.equal(p.search,'dark hybrid action with heavy drums, building fast');assert.equal(p.keywords.length,4);assert.deepEqual([p.avoid,p.listen],[['no trailer drums'],'听 stop']);
  assert.deepEqual(upm.upmPlan({keywords:['dramatic','no comedy']},span).keywords,['dramatic']);
  assert.equal(upm.upmPlan({search:'nocturnal piano notes'},span).search,'nocturnal piano notes');
});
test('这部剧的口味只在认出是它时才加',async()=>{
  const cues=tree.cueRows('00:00.0 开场 — a');const system=async synopsis=>{let s;await suno.writeUpmPlans({duration:30,name:'EP40',brief:'x',cues,marks:{},synopsis,pieces:[span],ask:async m=>{s=m[0].content;return '{"pieces":[{"piece":1,"upm":{"search":"dark action"}}]}';}});return s;};
  assert.match(await system('WAYNE: 你好'),/不要以 dark techno/);assert.doesNotMatch(await system('甲：你好'),/dark techno/);
});
