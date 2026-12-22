// 1.5.53：老版本 PR 适配；下载位置和格式改由后台管理
import test from 'node:test';
import assert from 'node:assert/strict';
import premiere from '../lib/premiere.js';
import client from '../lib/libraryClient.js';
import {readFileSync} from 'node:fs';
const src=readFileSync(new URL('../panel.js',import.meta.url),'utf8');
const between=(a,b)=>{const i=src.indexOf(a);assert.ok(i>=0,a);return src.slice(i,src.indexOf(b,i));};

// 仿 26.x：不在锁里创建操作就报错；async=true 时提交结果是 Promise
function oldPremiere({lock=true,async=false,playhead=12,existing=[]}={}) {
  let locked=false,inside=0;const files=[],clips=[],writes=[],bins=[];
  const need=()=>{if(lock&&!locked)throw new Error('Requires locked access');};
  const clip=(name,start,end)=>({start,end,getProjectItem:()=>({name,getMediaFilePath:()=>name}),getStartTime:()=>({seconds:start}),
    getEndTime(){return{seconds:this.end};},createSetEndAction(end){need();return()=>{this.end=end;};}});
  for(const [n,s,e] of existing)clips.push(clip(n,s,e));
  const folder=(name,items)=>({name,getItems:()=>items,createBinAction(n){need();return()=>{items.push(folder(n,[]));bins.push(n);};}});
  const top=[];const root=folder('root',top);
  const seq={guid:'s',name:'EP1',getEndTime:()=>({seconds:Math.max(90,...clips.map(c=>c.end))}),getVideoTrackCount:()=>0,getAudioTrackCount:()=>1,
    getAudioTrack:()=>({name:'MX 1',getTrackItems:t=>t==='clip'?clips:[]}),getPlayerPosition:async()=>({seconds:playhead})};
  const project={guid:'p',path:'x',getActiveSequence:()=>seq,getRootItem:()=>root,
    importFiles(paths,_s,bin){for(const n of paths){const f={name:n,getMediaFilePath:()=>n};files.push(f);bin.getItems().push(f);}return true;},
    executeTransaction(cb){need();inside++;cb({addAction:a=>a()});return async?Promise.resolve(true):true;}};
  if(lock)project.lockedAccess=cb=>{locked=true;try{cb();}finally{locked=false;}};
  const ppro={Project:{getActiveProject:async()=>project},Constants:{TrackItemType:{CLIP:'clip',TRANSITION:'t'}},ClipProjectItem:{cast:i=>i},
    TickTime:{createWithSeconds:t=>t},SequenceEditor:{getEditor:()=>({createOverwriteItemAction(item,at){need();return()=>{writes.push([item.name,at]);clips.push(clip(item.name,at,at+30));};}})}};
  return{ppro,clips,writes,bins,count:()=>inside};
}
for(const opt of [{lock:true},{lock:true,async:true},{lock:false}]) test('老版本落轨：新建素材箱、写入、裁短都成功 '+JSON.stringify(opt),async()=>{
  const f=oldPremiere(opt);
  const r=await premiere.placeSegments(f.ppro,0,[{path:'a.wav',seconds:0,end:20}]);
  assert.deepEqual(r.failed,[]);assert.equal(r.placed,1);assert.equal(f.clips[0].end,20);assert.deepEqual(f.bins,['04 音乐','EP1']);
});
test('锁里出的错会报出来，不会当成功',async()=>{
  const f=oldPremiere();const e=f.ppro.SequenceEditor.getEditor;
  f.ppro.SequenceEditor.getEditor=()=>({createOverwriteItemAction(){throw new Error('轨道锁定');}});
  const r=await premiere.placeSegments(f.ppro,0,[{path:'a.wav',seconds:0,end:20}]);
  assert.equal(r.placed,0);assert.match(r.failed[0].message,/轨道锁定/);
});
test('放到播放头：落在播放头，前后已有素材不动',async()=>{
  const f=oldPremiere({existing:[['x.wav',0,10],['y.wav',60,80]]});
  const r=await premiere.placeAtPlayhead(f.ppro,0,'a.wav',30,'MX 1（A1）');
  assert.equal(r.at,12);assert.deepEqual(f.writes,[['a.wav',12]]);assert.equal(f.clips.length,3);
});
test('放到播放头：会盖到素材、不知道长度、轨名变了时都不写',async()=>{
  for(const [ex,len,label,re] of [[[['y.wav',35,80]],30,'MX 1（A1）',/已有素材/],[[['y.wav',60,80]],undefined,'MX 1（A1）',/已有素材/],[[],30,'MX 2（A1）',/音乐轨已变化/]]){
    const f=oldPremiere({existing:ex});
    await assert.rejects(premiere.placeAtPlayhead(f.ppro,0,'a.wav',len,label),re);assert.deepEqual(f.writes,[]);
  }
});
test('所有写入都经过加锁的提交函数',()=>{
  const p=readFileSync(new URL('../lib/premiere.js',import.meta.url),'utf8');
  assert.equal(p.match(/\.executeTransaction\(/g).length,1);
});
test('27 仍是拖拽，27 之前改成「放到播放头」',()=>{
  const code=between('function takeDragHandle(','\nfunction drawTake(');
  const run=can=>Function('canDragToTimeline','playheadButton','job','batchFolder','part','takeDragPath',code+';return takeDragHandle')
    (can,()=>'按钮',{key:null},null,()=>({setAttribute(){},addEventListener(){}}),()=>'a.wav');
  assert.equal(run(false)({completed:true},true),'按钮');assert.equal(run(false)({completed:true},false),null);
  assert.equal(run(false)({completed:false},true),null);assert.ok(run(true)({completed:true},true).paint);
});
function musicEnv(set,picked){
  const calls=[];let cur=set;
  const dep={libraryServer:{music:async()=>cur,adoptMusic:async(folder,format)=>{calls.push(['adopt',folder,format]);return cur={folder,format};},
    musicDir:d=>({remote:true,nativePath:d}),openSettings:async()=>{calls.push(['open']);}},byId:()=>({}),renderSongs:()=>calls.push(['render']),selectMusicFolder:async()=>'旧版选择框'};
  const api=Function('dep','picked',`with(dep){let batchFolder=picked,musicFormat='mp3';${between('function showFolderName(folder)','\nasync function restoreCachedMusic')};return{refreshMusic,musicFolder,get:()=>({batchFolder,musicFormat})}}`)(dep,picked);
  return{...api,calls,put:v=>{cur=v;}};
}
test('以前在面板选过的位置和格式会带到后台，只带一次',async()=>{
  const e=musicEnv({folder:'',format:'wav'},{nativePath:'D:\\EP33'});
  await e.refreshMusic();await e.refreshMusic();
  assert.deepEqual(e.calls,[['adopt','D:\\EP33','mp3'],['render']]);
  assert.equal(e.get().batchFolder.remote,true);assert.equal(e.get().musicFormat,'mp3');
});
test('后台改了位置和格式，面板跟着变；没变就不重画',async()=>{
  const e=musicEnv({folder:'D:\\EP33',format:'wav'});await e.refreshMusic();const first=e.get().batchFolder;await e.refreshMusic();
  assert.equal(e.get().batchFolder,first);assert.equal(e.calls.length,1);
  e.put({folder:'D:\\EP34',format:'mp3'});assert.equal((await e.musicFolder()).nativePath,'D:\\EP34');assert.equal(e.get().musicFormat,'mp3');
});
test('没选位置会打开后台设置；旧后台或没开时沿用原来的位置',async()=>{
  const e=musicEnv({folder:'',format:'wav'});await assert.rejects(e.musicFolder(),/歌曲下载/);assert.deepEqual(e.calls.at(-1),['open']);
  const old=musicEnv(null,{nativePath:'D:\\旧'});assert.equal((await old.musicFolder()).nativePath,'D:\\旧');
  assert.equal(await musicEnv(null).musicFolder(),'旧版选择框');
});
test('存歌大小对不上就报错',async()=>{
  const lib=new client.LibraryClient({fetch:async u=>({ok:true,text:async()=>JSON.stringify(u.includes('/file')?{ok:true,size:3}:{ok:true,path:'D:\\a.wav'})})});
  const f=await lib.musicDir('D:\\').createFile('a.wav');assert.equal(f.nativePath,'D:\\a.wav');
  await f.write(new ArrayBuffer(3));await assert.rejects(f.write(new ArrayBuffer(9)),/没有存完整/);
});

// 1.5.54：EP39 没有素材箱，新建时 PR 一直报对象失效，整次导入被放弃
function stuck(f,{always,bad}={}) {
  const root=f.ppro.Project.getActiveProject;let tries=0;
  f.ppro.Project.getActiveProject=async()=>{const p=await root();if(!p.fixed){p.fixed=true;const r=p.getRootItem();const wrap=b=>{const make=b.createBinAction;b.createBinAction=n=>{
    if(n==='EP1'&&(++tries<=(always?99:1)))throw new Error('The script object is no longer valid.');const a=make(n);return()=>{a();b.getItems().forEach(c=>{if(c.createBinAction&&!c.w){c.w=1;wrap(c);if(bad&&c.name==='04 音乐')c.getItems().push(bad);}});};};};wrap(r);}return p;};
  return ()=>tries;
}
test('子素材箱第一次建失败会换新对象再建',async()=>{
  const f=oldPremiere();stuck(f);const r=await premiere.placeSegments(f.ppro,0,[{path:'a.wav',seconds:0,end:20}]);
  assert.equal(r.placed,1);assert.equal(r.bin,'EP1');
});
test('子素材箱怎么都建不了时，放进「04 音乐」继续落轨',async()=>{
  const f=oldPremiere();const tries=stuck(f,{always:true});const r=await premiere.placeSegments(f.ppro,0,[{path:'a.wav',seconds:0,end:20}]);
  assert.deepEqual(r.failed,[]);assert.equal(r.placed,1);assert.equal(tries(),3);assert.deepEqual(f.bins,['04 音乐']);
});
test('素材箱里有读不出来的旧素材，也不挡住导入',async()=>{
  const f=oldPremiere();stuck(f,{always:true,bad:{name:'旧.wav',getMediaFilePath(){throw new Error('The script object is no longer valid.');}}});
  const r=await premiere.placeSegments(f.ppro,0,[{path:'a.wav',seconds:0,end:20}]);assert.deepEqual(r.failed,[]);assert.equal(r.placed,1);
});
