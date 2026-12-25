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
test('吟唱按剧情用，用户说不要就不写；民谣默认不要',()=>{
  const v=skill.VOICE_RECIPE[1];
  assert.equal(suno.flaw(v,'黑帮爱情，成年人的亲密戏'),'');
  assert.match(suno.flaw(v,'整集不要吟唱'),/不要/);assert.match(suno.flaw(v,'不要任何人声'),/不要/);
  assert.equal(suno.flaw(v,'亲密戏\n风格：instrumental, no vocals\n避开：不要人声过满'),'');
  assert.match(suno.flaw(base+'Warm folk melody with acoustic strumming.',''),/民谣/);
  assert.equal(suno.flaw(base+'No vocals, folk, country or acoustic strumming.',''),'');
  assert.equal(suno.flaw(base+'Warm folk melody.','这首用民谣'),'');
  assert.match(suno.flaw(base+'Foreground wordless vocals. No vocals.',''),/矛盾/);
  for(const no of ['不要吟唱','避开：wordless vocals','没有哼唱','no wordless vocals','紧张压迫'])assert.equal(skill.asksVoice(no),false,no);
  for(const yes of ['高潮加女声吟唱','不要鼓，加哼唱'])assert.equal(skill.asksVoice(yes),true,yes);
});
test('分析和写提示词都用新 skill，首数仍是 3–5 首',async()=>{
  const plain=suno.sunoMessages({duration:60,brief:'冷硬',list:[{start:0,end:60,cues}]})[0].content;
  for(const has of [/反派误以为获救/,/不要民谣/,/space for dialogue/,/无词吟唱按需使用/,/close-miked female wordless/])assert.match(plain,has);
  let asked;await analyze.analyzeEpisode({duration:60,synopsis:'甲：跪下',ask:async m=>{asked=m[0].content;return JSON.stringify({style:'s',cues:[{time:0,music:'a',function:'反派假胜利'}]});}});
  for(const has of [/金额误会加码/,/珍物被毁的震痛/,/每集至少 3 首/,/才在那一段的 music 里写 wordless vocals/])assert.match(asked,has);
  for(const f of ['lib/analyze.js','lib/sunoPrompt.js'])assert.doesNotMatch(readFileSync(new URL('../'+f,import.meta.url),'utf8'),/SevenLcc/);
});
test('含吟唱的那首在用途里标出来',async()=>{
  const ask=async()=>JSON.stringify({pieces:[{piece:1,use:'亲密戏',prompt:skill.VOICE_RECIPE[1]}]});
  const [one]=await suno.writeSunoPrompts({ask,duration:60,brief:'亲密戏',cues,marks:{},synopsis:'',whole:true});
  assert.equal(one.use,'【含无词吟唱】亲密戏');
});
test('草稿和生成开关跟着走',async()=>{
  assert.match(score.makePrompt(40,'冷硬','a'),/No vocals or lyrics\. No folk/);assert.match(score.makePrompt(40,'加吟唱','a'),/Wordless vocals allowed/);
  const s=Object.create(api.Suno.prototype),sent=[];s.mcp={call:async(_,a)=>{sent.push(a.instrumental);return {clip_ids:['a1']};}};
  for(const prompt of [base,base+'No wordless vocals.',skill.VOICE_RECIPE[1],score.makePrompt(40,'冷硬','a')])await s.generate({prompt,duration:40,key:'k'});
  assert.deepEqual(sent,[true,true,false,true]);
});
