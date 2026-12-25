import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import upm from '../lib/upm.js';
import library from '../lib/localLibrary.js';
const panel=readFileSync(new URL('../panel.js',import.meta.url),'utf8').replaceAll('\r\n','\n');
const slice=(a,b)=>{const i=panel.indexOf(a),j=panel.indexOf(b,i);assert.ok(i>=0&&j>i,a);return panel.slice(i,j);};
test('每种情绪都有 UPM 搜索词，最多两个词',()=>{
  for(const m of library.MOODS){assert.ok(upm.TERMS[m.id],m.id);assert.ok(upm.TERMS[m.id].split(' ').length<=2);}
  assert.equal(new URL(upm.upmUrl(' tense drama ')).searchParams.get('searchString'),'tense drama');
  assert.deepEqual(upm.upmMoods([{moods:['love']},{moods:['tension','grief']},{moods:['tension']},{}]),['tension','love']);
});
function world({music=true,files={}}={}){
  const entry=(name,size)=>({name,nativePath:'D:\\下载\\'+name,getMetadata:async()=>({size}),read:async()=>new ArrayBuffer(size)});
  const down=new Map([['旧歌.wav',entry('旧歌.wav',5)]]),saved=new Map(Object.entries(files)),log=[],nodes={},ticks=[];
  const box=music?{nativePath:'M',getEntry:async n=>({nativePath:'M\\'+n,getMetadata:async()=>({size:saved.get(n)})})}:undefined;
  const deps={byId:id=>nodes[id]??={},notice:m=>log.push(m),localStorage:{getItem:()=>'',setItem(){}},on(){},textOf:()=>'',binary:1,ppro:{},friendly:String,CUT_NAME:/ 选段\d+ /,
    fs:{getFolder:async()=>({nativePath:'D:\\下载',getEntries:async()=>[...down.values()]}),createPersistentToken:async()=>'t'},refreshMusic:async()=>{},batchFolder:box,
    exists:async(_,n)=>saved.has(n),writeBytes:async(_,n,b)=>{saved.set(n,b.length);return 'M\\'+n;},currentEpisode:async()=>({name:'EP40'}),shell:{openExternal:async u=>{log.push(u);return '';}},upmUrl:upm.upmUrl,
    importToEpisode:async(_,p,name)=>{log.push(['导入',p[0],name]);return {bin:name};},setTimeout:f=>{ticks.push(f);}};
  const api=new Function(...Object.keys(deps),`let watcher;${slice('const upmFolderKey',"on('lib-place'")};return {openUpm}`)(...Object.values(deps));
  const tick=async()=>{ticks.splice(0).forEach(f=>f());for(let i=0;i<60;i++)await Promise.resolve();await new Promise(r=>setImmediate(r));};
  return {api,down,saved,log,tick,entry};
}
test('打开搜索，下载完才导入，旧文件不碰，先存到保存位置',async()=>{
  const w=world();await w.api.openUpm('tense drama');assert.match(w.log.find(x=>String(x).startsWith('https')),/searchString=tense%20drama/);
  w.down.set('Black Horizon.aif',w.entry('Black Horizon.aif',3));await w.tick();assert.ok(!w.log.some(Array.isArray));
  w.down.set('Black Horizon.aif',w.entry('Black Horizon.aif',9));await w.tick();assert.ok(!w.log.some(Array.isArray));
  await w.tick();assert.deepEqual(w.log.filter(Array.isArray),[['导入','M\\Black Horizon.aif','EP40']]);
  await w.tick();assert.equal(w.log.filter(Array.isArray).length,1);
  w.down.set('a.zip',w.entry('a.zip',9));await w.tick();assert.ok(w.log.some(x=>/压缩包/.test(x)));
});
test('同名不同歌不覆盖；没设保存位置就用原文件',async()=>{
  const go=async(w)=>{await w.api.openUpm('grief');w.down.set('x.wav',w.entry('x.wav',9));await w.tick();await w.tick();return w.log.find(Array.isArray)[1];};
  const a=world({files:{'x.wav':4}});assert.equal(await go(a),'M\\x (2).wav');assert.equal(a.saved.get('x.wav'),4);
  assert.equal(await go(world({files:{'x.wav':9}})),'M\\x.wav');assert.equal(await go(world({music:false})),'D:\\下载\\x.wav');
});
test('中文和空搜索词说清楚',async()=>{const w=world();await assert.rejects(w.api.openUpm('紧张'),/英文/);await assert.rejects(w.api.openUpm(' '),/搜索词/);});
