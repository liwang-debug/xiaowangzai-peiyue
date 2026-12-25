import test from 'node:test';
import assert from 'node:assert/strict';
import upm from '../lib/upm.js';
import suno from '../lib/sunoPrompt.js';
import tree from '../lib/tree.js';
const raw={label:'嘲讽',in:7.7,out:'00:27.1',flow:'反派得意、压迫',style:'低音合成脉冲',handoff:'提示音后进',search:'menacing villain underscore with low synth pulse',keywords:['villain tension','Dark Pulse','dark pulse','一个中文','one two three four','dramatic','no vocals'],bpm:[80,100],mood:'Dark / Tense'};
test('UPM 链接：关键词带纯音乐和 BPM，整句走自然语言搜索',()=>{
  const k=new URL(upm.upmUrl('dark pulse',{instrumental:true,bpm:[80,100]})).searchParams;
  assert.deepEqual([k.get('searchType'),k.get('includedVersionTypes'),k.get('bpm')],['keyword','10687','[80 TO 100]']);
  assert.equal(new URL(upm.upmUrl('x y',{sentence:true})).searchParams.get('searchType'),'naturalLanguage');
  assert.equal(new URL(upm.upmUrl('x')).searchParams.get('bpm'),null);
});
test('方案整理：时间收在本首内，坏词去掉，没有搜索词就不要',()=>{
  const p=upm.upmPlan(raw,{start:0,end:30});
  assert.deepEqual([p.in,p.out,p.keywords,p.bpm],[7.7,27.1,['villain tension','dark pulse'],[80,100]]);
  const q=upm.upmPlan({...raw,bpm:[100,80]},{start:40,end:60});assert.deepEqual([q.in,q.out,q.bpm],[40,60,null]);
  assert.equal(upm.upmPlan({...raw,search:'中文',keywords:'x'},{start:0,end:9}),undefined);assert.equal(upm.upmPlan(null,{start:0,end:9}),undefined);
});
const cues=tree.cueRows('00:00.0 开场 — a\n00:38.0 警告 — b\n01:18.0 告别 — c');
const good=`Instrumental underscore. ${'Quiet strings trace a clear rising motif. '.repeat(8)}`;
test('写提示词时一起出方案，方案坏了不影响提示词',async()=>{
  let sys='';const ask=async m=>{sys=m[0].content;return JSON.stringify({pieces:[1,2,3].map(piece=>({piece,use:'用',prompt:good,upm:piece===2?'坏':raw}))});};
  const made=await suno.writeSunoPrompts({ask,duration:132,name:'E',brief:'方向',cues,marks:{},synopsis:''});
  assert.equal(made[0].upm.label,'嘲讽');assert.equal(made[1].upm,undefined);assert.match(sys,/"upm":\{/);
});
test('单独补方案：按现有分段，不碰提示词；全没写出就报错',async()=>{
  const pieces=[{start:0,end:60},{start:60,end:132}];let seen;
  const args={duration:132,name:'E',brief:'方向',cues,marks:{},synopsis:'',pieces};
  const plans=await suno.writeUpmPlans({...args,ask:async m=>{seen=m;return JSON.stringify({pieces:[{piece:2,upm:{...raw,in:70,out:90}}]});}});
  assert.equal(plans[0],undefined);assert.deepEqual([plans[1].in,plans[1].out],[70,90]);assert.match(seen[1].content,/一共写 2 首/);assert.doesNotMatch(seen[0].content,/"prompt"/);
  await assert.rejects(suno.writeUpmPlans({...args,ask:async()=>'{}'}),/没写出/);
  await assert.rejects(suno.writeUpmPlans({...args,ask:async()=>{throw new Error('额度用完');}}),/额度用完/);
});
test('面板引入了方案卡用到的函数',async()=>{
  const {readFileSync}=await import('node:fs');const panel=readFileSync(new URL('../panel.js',import.meta.url),'utf8');
  for(const name of ['hasVoice','upmUrl','upmMoods','writeUpmPlans','stamp'])assert.match(panel,new RegExp(`const \\{[^}]*\\b${name}\\b[^}]*\\} = require`),name);
});
