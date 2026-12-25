import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import skill from '../lib/musicSkill.js';
import suno from '../lib/sunoPrompt.js';
import analyze from '../lib/analyze.js';
import score from '../lib/score.js';
import api from '../lib/suno.js';
const cues=[{time:0,at:0,text:'羞辱 — cold pulse'}];
const base='Instrumental contemporary underscore. '+'Articulated synth bass answers a tense upper piano motif. '.repeat(6);
test('新 skill 的范例自己都合规则',()=>{
  for(const [use,p] of skill.RECIPES)assert.equal(suno.flaw(p,''),'',use);
  assert.equal(suno.flaw(skill.VOICE_RECIPE[1],'女声无词吟唱'),'');
});
test('默认不要人声和民谣，用户点名才放开',()=>{
  assert.match(suno.flaw(skill.VOICE_RECIPE[1],'黑帮爱情'),/没有要/);
  assert.match(suno.flaw(base+'Warm folk melody with acoustic strumming.',''),/民谣/);
  assert.equal(suno.flaw(base+'No vocals, folk, country or acoustic strumming.',''),'');
  assert.equal(suno.flaw(base+'Warm folk melody.','这首用民谣'),'');
  assert.match(suno.flaw(base+'Foreground wordless vocals. No vocals.','要吟唱'),/矛盾/);
  for(const no of ['不要吟唱','避开：wordless vocals','没有哼唱','no wordless vocals','紧张压迫'])assert.equal(skill.asksVoice(no),false,no);
  for(const yes of ['高潮加女声吟唱','不要鼓，加哼唱'])assert.equal(skill.asksVoice(yes),true,yes);
});
test('分析和写提示词都用新 skill，吟唱规则只在要的时候给',async()=>{
  const plain=suno.sunoMessages({duration:60,brief:'冷硬',list:[{start:0,end:60,cues}]})[0].content;
  assert.match(plain,/反派误以为获救/);assert.match(plain,/不要民谣/);assert.match(plain,/elite charity gala/);assert.doesNotMatch(plain,/用户这次要无词吟唱/);
  assert.match(suno.sunoMessages({duration:60,brief:'加女声吟唱',list:[{start:0,end:60,cues}]})[0].content,/用户这次要无词吟唱/);
  let asked;await analyze.analyzeEpisode({duration:60,synopsis:'甲：跪下',ask:async m=>{asked=m[0].content;return JSON.stringify({style:'s',cues:[{time:0,music:'a',function:'反派假胜利'}]});}});
  assert.match(asked,/金额误会加码/);assert.match(asked,/珍物被毁的震痛/);
  for(const f of ['lib/analyze.js','lib/sunoPrompt.js'])assert.doesNotMatch(readFileSync(new URL('../'+f,import.meta.url),'utf8'),/SevenLcc/);
});
test('草稿和生成开关跟着走',async()=>{
  assert.match(score.makePrompt(40,'冷硬','a'),/No vocals or lyrics\. No folk/);assert.match(score.makePrompt(40,'加吟唱','a'),/Wordless vocals allowed/);
  const s=Object.create(api.Suno.prototype),sent=[];s.mcp={call:async(_,a)=>{sent.push(a.instrumental);return {clip_ids:['a1']};}};
  for(const prompt of [base,base+'No wordless vocals.',skill.VOICE_RECIPE[1],score.makePrompt(40,'冷硬','a')])await s.generate({prompt,duration:40,key:'k'});
  assert.deepEqual(sent,[true,true,false,true]);
});
