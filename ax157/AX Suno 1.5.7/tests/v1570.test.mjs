import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const panel=readFileSync(new URL('../panel.js',import.meta.url),'utf8').replaceAll('\r\n','\n');
const i=panel.indexOf('async function copyText'),j=panel.indexOf('function copyButton',i);
const make=(copy,seen='2.6.26',old=false)=>{const said=[];return {said,run:new Function('libraryServer','backendSeen','backendOld','NEED_BACKEND','notice',panel.slice(i,j)+';return copyText')({copy},seen,()=>old,'2.6.26',m=>said.push(m))};};
test('复制成功说明复制了什么；后台没开或太旧说清楚怎么办',async()=>{
  const got=[];const ok=make(async t=>got.push(t));await ok.run('dark pulse','「dark pulse」');assert.deepEqual([got,ok.said],[['dark pulse'],['已复制「dark pulse」。']]);
  const bad=async()=>{throw new Error('剪贴板正被占用');};
  await assert.rejects(make(bad).run('x','x'),/被占用/);await assert.rejects(make(bad,'').run('x','x'),/打开后台/);await assert.rejects(make(bad,'2.6.20',true).run('x','x'),/2\.6\.26/);
});
