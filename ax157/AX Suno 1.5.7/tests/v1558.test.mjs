import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const src=readFileSync(new URL('../panel.js',import.meta.url),'utf8');
const code=src.slice(src.indexOf('const BATCH ='),src.indexOf('function renderMade()'));
const ago=min=>new Date(Date.now()-min*60000).toISOString();
const run=(clips,making='')=>{const f=new Function('job','makingStage',code+';return earlierTake')({clips},()=>making);return clips.map(c=>Boolean(f(c)));};
test('分得清这次生成的和以前生成的',()=>{
  const old={part:2,created_at:ago(1600)},fresh={part:2,created_at:ago(3)};
  assert.deepEqual(run([old,fresh,{part:2}]),[true,false,false]);
  assert.deepEqual(run([old]),[false]);                       // 只有这一批，就是最近的
  assert.deepEqual(run([old],'wait'),[true]);                 // 正在生成新的，旧的马上标出来
  assert.deepEqual(run([{...old,regrouped:true}]),[true]);    // 重新分析后归过来的
  assert.deepEqual(run([{...old,lib:true},fresh]),[false,false]);
});
