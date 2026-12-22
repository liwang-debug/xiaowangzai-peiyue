import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const src=readFileSync(new URL('../panel.js',import.meta.url),'utf8'), rust=readFileSync(new URL('../library/rust-src/src/online.rs',import.meta.url),'utf8');
const cut=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));
const BARS=Number(src.match(/const BARS = (\d+)/)[1]);
test('面板和后台的波形格数一致',()=>assert.equal(Number(rust.match(/const BARS: usize = (\d+)/)[1]),BARS));
test('波形：没数据的是灰线，旧任务的 64 格铺满，数据没变不重画',()=>{
  const {waveShape,paintWave}=new Function('BARS',cut('const WAVE_COLORS','function showSound(')+';return {waveShape,paintWave}')(BARS);
  assert.ok(waveShape({}).every(v=>v===0));
  const old=waveShape({onlinePeaks:Array(64).fill(50)});assert.equal(old.length,BARS);assert.ok(old.every(v=>v===1));
  const bars=Array.from({length:BARS},()=>({style:{}})),node={bars},clip={peaks:Array(BARS).fill(0).map((_,i)=>i?100:0)};
  paintWave(node,clip);
  assert.equal(bars[0].style.backgroundColor,'#3a3f4a');assert.equal(bars[1].style.height,'48px');
  bars[1].style.height='x';paintWave(node,clip);assert.equal(bars[1].style.height,'x');
});
test('本机文件的波形：后台没开或太旧时等着，恢复后补画；文件坏了改在线扫',async()=>{
  const calls=[],bad=new Set(),job={clips:[{id:'a',local:'C:/a.wav',onlinePeaks:[1]},{id:'b',local:'C:/b.wav'},{id:'c'}]};
  let health=null,scans=0;
  const run=new Function('BARS','job','localPath','libraryServer','saveJob','showSound','Hot','NEED_BACKEND','setInterval','warmLibrary',cut('const waveBad','async function preparePreview(')+';return loadWaves')(BARS,job,c=>c.local||'',
    {health:async()=>health,player:async(_,o)=>{calls.push(o.path);if(o.path.includes('b'))throw Error('x');return {peaks:Array(BARS).fill(7)};}},()=>{},()=>{},
    {compare:(a,b)=>a===b?0:-1},'9',()=>{},()=>scans++);
  await run();health={version:'8-rust'};await run();assert.deepEqual(calls,[]);
  health={version:'9-rust'};await run();await run();
  assert.deepEqual(calls,['C:/a.wav','C:/b.wav']);assert.equal(job.clips[0].peaks.length,BARS);assert.ok(scans);
});
test('歌曲库候选没有本机文件时也在线扫波形，扫过的不再扫',()=>{
  const sent=[],job={clips:[{id:'a',lib:true,completed:true},{id:'b',lib:true,completed:true,scanned:true,onlinePeaks:Array(BARS).fill(1)},{id:'c',lib:true,completed:true,local:'x'}]};
  new Function('job','BARS','localPath','warmVersions','waveBad',cut('function warmLibrary(','// 推荐不要求')+';warmLibrary()')(job,BARS,c=>c.local,x=>sent.push(...x.map(c=>c.id)),new Set());
  assert.deepEqual(sent,['a']);
});
