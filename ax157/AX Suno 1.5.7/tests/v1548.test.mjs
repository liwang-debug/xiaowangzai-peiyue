// 1.5.48：落轨只看目标时间段、配套后台核对、设备页备注名
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import premiere from '../lib/premiere.js';
import Hot from '../lib/hot.js';
import client from '../lib/libraryClient.js';
const panel=readFileSync(new URL('../panel.js',import.meta.url),'utf8').replaceAll('\r\n','\n');
const S=s=>({seconds:s});
// 一条轨：可以预先放别人的片段。覆盖编辑会像 PR 一样裁掉被盖住的部分
function pr({clips=[],transitions=[],name='MX 1',length=30,spill=0}={}) {
  const files=[], wrap=c=>({...c,raw:c,getProjectItem:()=>({getMediaFilePath:()=>c.path}),getStartTime:()=>S(c.start),getEndTime:()=>S(c.end),createSetEndAction:e=>()=>{c.end=e;}});
  const bin={name:'EP',getItems:()=>files}, root={getItems:()=>[{name:'04 音乐',getItems:()=>[bin]}]};
  const track={name,getTrackItems:k=>k==='c'?clips.map(wrap):transitions.map(wrap)};
  const sequence={guid:'s',name:'EP',getEndTime:()=>S(120),getAudioTrackCount:()=>1,getAudioTrack:()=>track};
  const project={guid:'p',getActiveSequence:()=>sequence,getRootItem:()=>root,importFiles(ps){for(const p of ps)files.push({name:p,getMediaFilePath:()=>p});return true;},executeTransaction(cb){cb({addAction:a=>a()});return true;}};
  const ppro={Project:{getActiveProject:()=>project},Constants:{TrackItemType:{CLIP:'c',TRANSITION:'t'}},ClipProjectItem:{cast:i=>i},TickTime:{createWithSeconds:t=>t},
    SequenceEditor:{getEditor:()=>({createOverwriteItemAction:(item,at)=>()=>{for(const c of clips)if(c.start<at+length+spill&&c.start>=at)c.start=at+length+spill;clips.push({path:item.name,start:at,end:at+length});}})}};
  return {ppro,clips,sequence,put:(slot,path='mx.wav')=>premiere.placeSegments(ppro,0,[{path,seconds:slot.start,end:slot.end}],{id:'p/s',duration:120},slot)};
}
const slot=(more)=>({label:'MX 1（A1）',id:'song-1',start:30,end:60,records:[],...more});
test('同轨别处有素材、挪过的片段，都不影响写入空的时间段',async()=>{
  const f=pr({clips:[{path:'other.wav',start:0.04,end:30},{path:'later.wav',start:60,end:90}]});
  const r=await f.put(slot());
  assert.equal(r.done.length,1);assert.equal(r.done[0].touched,undefined);
  assert.deepEqual(f.clips.slice(0,2),[{path:'other.wav',start:0.04,end:30},{path:'later.wav',start:60,end:90}]);
});
test('目标时间段已有素材或转场时不写入，说明时间',async()=>{
  const f=pr({clips:[{path:'other.wav',start:40,end:50}]});
  await assert.rejects(f.put(slot()),/0:30–1:00.*已有其他素材/);assert.equal(f.clips.length,1);
  await assert.rejects(pr({transitions:[{start:29,end:31}]}).put(slot()),/转场/);
  assert.equal((await pr({transitions:[{start:5,end:6}]}).put(slot())).done.length,1);
  await assert.rejects(pr({clips:[{path:'x.wav',start:NaN,end:NaN}]}).put(slot()),/已有其他素材/);
});
test('换电脑没有记录时按文件名里的歌曲编号认出同一版',async()=>{
  const f=pr({clips:[{path:'D:/a/MX-Suno-k-1-song-1-99.wav',start:30,end:60}]});
  assert.equal(await premiere.checkMusicSlot(f.ppro,f.sequence,0,slot()),true);
  await assert.rejects(premiere.checkMusicSlot(f.ppro,f.sequence,0,slot({id:'song-2'})),/已有其他素材/);
});
test('MP3 后面有别的素材时仍拒绝；写入碰到邻居会报告',async()=>{
  await assert.rejects(pr({clips:[{path:'later.wav',start:80,end:90}]}).put(slot({raw:true}),'a.mp3'),/MP3/);
  const r=await pr({clips:[{path:'later.wav',start:60,end:90}],spill:.02}).put(slot());
  assert.equal(r.done[0].touched,1);
});
test('有素材的音乐轨排在空轨后面，对白轨不列出',async()=>{
  const one=async(name,clips)=>{const f=pr({name,clips});return premiere.tracks(f.ppro,f.sequence);};
  const c=[{path:'a.wav',start:0,end:1}];
  assert.equal((await one('MX 1',c))[0].others,true);assert.equal((await one('DX 1',c)).length,0);assert.equal((await one('MX 1',[]))[0].others,undefined);
});
test('只认正式的后台包，按版本挑最高',()=>{
  assert.deepEqual(Hot.pickBackend(['AX曲库后台-2.6.9-Windows.zip','AX曲库后台-2.6.11-Windows（含FFmpeg）.zip','AX-Suno-Premiere-1.5.48-hot.zip','AX曲库后台-2.7.0-Windows.zip.partial']).map(x=>x.version),['2.6.11','2.6.9']);
});
test('后台旧了才出现更新按钮，确认后交给后台，失败说明已换回',async()=>{
  const nodes={},notes=[],calls=[];let live='2.6.10-rust',next='2.6.12-rust',now=0;
  const part=panel.slice(panel.indexOf("const NEED_BACKEND"),panel.indexOf('let hotReady;'));
  const folder={nativePath:'U',getEntries:async()=>[{isFile:true,name:'AX曲库后台-2.6.12-Windows（含FFmpeg）.zip'}],getEntry:async n=>({nativePath:'U/'+n})};
  const env={Hot,byId:id=>nodes[id]??={style:{}},notice:m=>notes.push(m),hotSourceFolder:async()=>folder,stopSound(){},Date:{now:()=>now},setTimeout:(f)=>{now+=1000;f();},
    libraryServer:{update:async p=>{calls.push(p);live=next;},health:async()=>({version:live})},checkBackend:async()=>env.seen()};
  const api=vm.runInNewContext(part+';({updateBackend,set(v){backendSeen=plainVersion(v);showBackendVersion();}})',env);
  env.seen=()=>api.set(live);api.set(live);
  assert.equal(nodes['backend-update'].style.display,'block');
  await api.updateBackend();assert.equal(calls.length,0);
  await api.updateBackend();assert.equal(calls.length,1);assert.match(notes.at(-1),/已更新到 2\.6\.12/);
  assert.equal(nodes['backend-update'].style.display,'none');
  live=next='2.6.10-rust';api.set(live);await api.updateBackend();await assert.rejects(api.updateBackend(),/已换回 2\.6\.10/);
});
test('请求都带面板标记；播放器卡住时会超时',async()=>{
  const seen=[];
  const c=new client.LibraryClient({fetch:async(_,o)=>{seen.push(o.headers['X-AX-Panel']);return {ok:true,text:async()=>'{"ok":true}'};}});
  await c.stats();await c.scan('x');await c.player('status');assert.deepEqual(seen,['1','1','1']);
});
test('导入失败只上报分类编号',()=>{
  const part=panel.slice(panel.indexOf('const placeReasons='),panel.indexOf('function placementStep('));
  const f=vm.runInNewContext(part+';placeReason');
  assert.equal(f('检查音乐轨 · 这段时间（0:30–1:00）已有其他素材'),1);assert.equal(f('素材没进「04 音乐」素材箱'),4);assert.equal(f('说不清'),9);
});
