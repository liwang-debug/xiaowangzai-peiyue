// 1.5.48：落轨只看目标时间段、配套后台核对、设备页备注名
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import premiere from '../lib/premiere.js';
import Hot from '../lib/hot.js';
import client from '../lib/libraryClient.js';
import library from '../lib/localLibrary.js';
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
test('MP3 后面有别的素材时仍拒绝；写入碰到邻居不算成功',async()=>{
  await assert.rejects(pr({clips:[{path:'later.wav',start:80,end:90}]}).put(slot({raw:true}),'a.mp3'),/MP3/);
  const r=await pr({clips:[{path:'later.wav',start:60,end:90}],spill:.02}).put(slot());
  assert.equal(r.done.length,0);assert.match(r.failed[0].message,/Ctrl\+Z/);assert.equal(r.failed[0].useCut,undefined);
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
  const nodes={},notes=[],calls=[];let live='2.6.10-rust',next='2.6.27-rust',now=0;
  const part=panel.slice(panel.indexOf("const NEED_BACKEND"),panel.indexOf('let hotReady;'));
  const folder={nativePath:'U',getEntries:async()=>[{isFile:true,name:'AX曲库后台-2.6.27-Windows（含FFmpeg）.zip'}],getEntry:async n=>({nativePath:'U/'+n})};
  const env={Hot,byId:id=>nodes[id]??={style:{}},notice:m=>notes.push(m),hotSourceFolder:async()=>folder,stopSound(){},Date:{now:()=>now},setTimeout:(f)=>{now+=1000;f();},
    libraryServer:{update:async p=>{calls.push(p);live=next;},health:async()=>({version:live})},checkBackend:async()=>env.seen()};
  const api=vm.runInNewContext(part+';({updateBackend,set(v){backendSeen=plainVersion(v);showBackendVersion();}})',env);
  env.seen=()=>api.set(live);api.set(live);
  assert.equal(nodes['backend-update'].style.display,'block');
  await api.updateBackend();assert.equal(calls.length,0);
  await api.updateBackend();assert.equal(calls.length,1);assert.match(notes.at(-1),/已更新到 2\.6\.27/);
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
// 1.5.51：热更新只换了面板、后台还是旧的，用户一直停在「正在连接」
const slice=(a,b)=>panel.slice(panel.indexOf(a),panel.indexOf(b));
test('后台落后时每页顶部有提醒，换好后消失',()=>{
  const nodes={},env={Hot,byId:id=>nodes[id]??={style:{}}};
  const set=vm.runInNewContext(slice('const NEED_BACKEND','let hotReady;')+';v=>{backendSeen=v;showBackendVersion();}',env);
  set('2.6.12');assert.equal(nodes['backend-banner'].style.display,'flex');assert.match(nodes['backend-banner-text'].textContent,/2\.6\.12.*2\.6\.27/);
  set('2.6.27');assert.equal(nodes['backend-banner'].style.display,'none');
  set('');assert.equal(nodes['backend-banner'].style.display,'flex');
});
test('热更新一次把面板和后台都换掉，后台失败也不挡面板',async()=>{
  for(const fail of [false,true]){
    const nodes={},notes=[],order=[];
    const env={Hot:{...Hot,readZip:()=>({}),checkBundle:()=>({manifest:{version:'9.9.9'},files:['f']})},storage:{formats:{}},friendly:e=>e.message,
      byId:id=>nodes[id]??={style:{}},notice:m=>notes.push(m),stopSound(){},__bundle:{version:'1.0.0',shell:21},setTimeout(){},
      folder:{nativePath:'U',getEntries:async()=>[{isFile:true,name:'AX-Suno-Premiere-9.9.9-hot.zip'},{isFile:true,name:'AX曲库后台-2.6.27-Windows（含FFmpeg）.zip'}],getEntry:async n=>({nativePath:n,read:async()=>0})},
      order,checkBackend:async()=>{}};
    const run=vm.runInNewContext(slice('const NEED_BACKEND','async function hotSourceFolder')+slice('async function hotList','async function removeTree')+slice('async function checkHotUpdate','// ---------- 文件 ----------')
      +`;hotSourceFolder=async()=>folder;installHot=async()=>order.push('面板');replaceBackend=async(f,t)=>{order.push('后台'+t.version);if(${fail})throw new Error('坏了');};backendSeen='2.6.12';checkHotUpdate`,env);
    await run(false);assert.equal(order.length,0);assert.match(notes.at(-1),/后台也会一起更新到 2\.6\.27/);
    await run(false);assert.deepEqual(order,['后台2.6.27','面板']);
  }
});
test('没出声播放器就停了，会说没连上并给重试',async()=>{
  const notes=[],retry=[];
  const env={libraryServer:{player:async()=>({ok:true,playing:false,position:0,length:0})},notice:(m,bad)=>notes.push([m,bad]),friendly:e=>e.message,offerPreviewRetry:c=>retry.push(c),
    takeState:new Map(),renderTakes(){},showSound(){},rememberSound(){},clearTimeout(){},setTimeout(){},backendOld:()=>true,backendSeen:'2.6.12'};
  const f=vm.runInNewContext(`let soundTimer,playRequest=1,sound={id:'a',clip:'c',on:true,online:true,buffering:true,request:1};`+slice('async function followSound','// 仅用于本机试听对照')+';({followSound,get on(){return sound.on}})',env);
  await f.followSound();assert.match(notes[0][0],/没有连上.*2\.6\.12.*更新后台/);assert.equal(notes[0][1],true);assert.equal(retry.length,1);assert.equal(f.on,false);
});
// 1.5.52：三首推荐里有两首是同一首歌的两个版本
test('推荐不重复同一首歌，合适程度差不多时换类型',()=>{
  const lib=library;
  const style='dark industrial underscore with muted metallic percussion and guqin plucks';
  const s=(id,title,duration,tags,prompt='')=>({song:{id,title,duration,prompt},track:lib.makeTrack({path:'song.wav',title,genre:prompt,llmTags:tags})});
  const cues=[{time:0,text:'',kind:'tension',moods:['suspense','tension','grief']}];
  const items=[s('a1','The Weight of Silence',68,['suspense','tension'],style),s('a2','The Weight of Silence',79,['suspense','tension'],style),s('a3','Another Name',80,['suspense','tension'],style),
    s('b','Hesitant Motif',92,['suspense','tension']),s('c','Cold Rain',92,['suspense','grief'])];
  const ids=lib.pickSongs(items,cues,53).map(x=>x.song.id);
  assert.equal(ids.length,3);assert.equal(ids.filter(x=>x[0]==='a').length,1);assert.equal(ids[1],'c');
  // 没名字也没提示词的歌不能互相当成同一首
  assert.equal(lib.pickSongs([s('x','Untitled',90,['suspense']),s('y','Untitled',90,['suspense'])],cues,53).length,2);
  assert.deepEqual(lib.songKeys({title:'Cold Rain (v2)'}),['t:cold rain']);
});
const splitCode=slice('function splitNow','function dropFromResults').replace(/\/\/ 重新生成时[\s\S]*?(?=\/\/ entries:)/,'');
function splitEnv(job,pieces,three=true){
  const env={job,pieces,threeMode:()=>three,byPart:(a,b)=>(a.part??0)-(b.part??0),textOf:()=>'',saveJob(){},refresh(){},regrouped:false};
  return [env,vm.runInNewContext(splitCode+';({sameSplit,addToResults})',env)];
}
const cutPieces=[{start:0,end:52,prompt:'a'},{start:52,end:72,prompt:'b'}];
test('画面剪短几秒后，歌曲库的歌照样能加入候选',()=>{
  // 用户现场：提示词写到 72 秒，画面剪到 65.25 秒，候选已自动收到 65.25
  const [env,api]=splitEnv({sequence:'s',duration:65.25,picks:{1:'g1'},parts:[{n:1,start:0,end:52,ids:['g1']},{n:2,start:52,end:65.25}],clips:[{id:'g1',part:1}]},cutPieces);
  assert.equal(api.sameSplit({id:'s',duration:65.25}),true);
  assert.equal(api.addToResults({id:'s',duration:65.25},[{song:{id:'x'},n:2}]),1);
  assert.equal(env.regrouped,false);assert.equal(env.job.clips.map(c=>c.id+c.part).join(),'g11,x2');assert.equal(env.job.picks[1],'g1');
});
test('换了分法，生成过的歌按时间归组，不丢也不挡',()=>{
  const [env,api]=splitEnv({sequence:'s',duration:65,status:'generating',picks:{3:'g3'},parts:[{n:1,start:0,end:20,ids:['g1']},{n:2,start:20,end:40,ids:['g2']},{n:3,start:40,end:65,ids:['g3']}],clips:[{id:'g1',part:1},{id:'g2',part:2},{id:'g3',part:3}]},[{start:0,end:42,prompt:'a'},{start:42,end:65,prompt:'b'}]);
  assert.equal(api.addToResults({id:'s',duration:65},[{song:{id:'x'},n:1}]),1);
  assert.equal(env.regrouped,true);assert.equal(env.job.clips.map(c=>c.id+c.part).join(),'g11,g21,x1,g32');
  assert.equal(env.job.parts.map(p=>(p.ids||[]).join('+')).join(),'g1+g2,g3');assert.equal(env.job.picks[2],'g3');assert.equal(env.job.status,'generating');
  // 整集一首的候选改成分段，再改回整集
  const [e2,a2]=splitEnv({sequence:'s',duration:65,picks:{0:'w'},clips:[{id:'w'}]},cutPieces);
  a2.addToResults({id:'s',duration:65},[{song:{id:'x'},n:2}]);assert.equal(e2.job.clips.find(c=>c.id==='w').part,1);assert.equal(e2.job.picks[1],'w');assert.equal(e2.job.parts[1].end,65);
  const [e3,a3]=splitEnv(e2.job,cutPieces,false);a3.addToResults({id:'s',duration:65},[{song:{id:'y'}}]);
  assert.equal(e3.job.parts,undefined);assert.equal(e3.job.picks[0],'w');assert.equal(e3.job.clips.length,3);
  // 画面外的那一首并到最后一首
  const [e4,a4]=splitEnv(undefined,[...cutPieces,{start:72,end:90,prompt:'c'}]);a4.addToResults({id:'s',duration:65},[{song:{id:'z'},n:3}]);assert.equal(e4.job.clips[0].part,2);
});
test('滚轮多走一段；小列表到头后滚整页，输入框不管',()=>{
  const f=vm.runInNewContext(slice('let scrolledAt','document.addEventListener(\'wheel\'')+';speedScroll',{});
  const page={className:'workspace',scrollTop:0,scrollHeight:3000,clientHeight:500},tree={className:'tree',scrollTop:0,scrollHeight:600,clientHeight:500,parentNode:page},text={tagName:'DIV',parentNode:tree};
  f({deltaY:100,deltaMode:0,target:text});assert.equal(tree.scrollTop,100);assert.equal(page.scrollTop,0);
  f({deltaY:100,deltaMode:0,target:text});assert.equal(page.scrollTop,160);
  f({deltaY:-3,deltaMode:1,target:{parentNode:page}});assert.equal(page.scrollTop,0);
  f({deltaY:100,deltaMode:0,target:{tagName:'TEXTAREA',parentNode:page}});assert.equal(page.scrollTop,0);
});
test('写提示词的按钮去掉了，只在剧情点改过或没写成时出现一行字',()=>{
  const row={style:{}},env={byId:()=>row,episode:{id:'s'},cueRows:t=>t?[1]:[],textOf:id=>env.v[id]??'',v:{cues:'x'},pieces:[{use:'a'}],threeMode:()=>env.three,three:true};
  const api=vm.runInNewContext(slice('let rewriteOf;','// 有剧情点但没有提示词')+';({show:showRewrite,edit(v){rewriteOf=v}})',env);
  api.show();assert.equal(row.style.display,'none');
  api.edit('s');api.show();assert.match(row.textContent,/还没按现在的剧情点/);assert.equal(row.style.display,'block');
  api.edit('别的序列');api.show();assert.equal(row.style.display,'none');
  env.pieces=[{}];api.show();assert.match(row.textContent,/草稿/);
  env.three=false;api.show();assert.match(row.textContent,/还没有提示词/);env.v.prompt='p';api.show();assert.equal(row.style.display,'none');
  env.v.cues='';api.edit('s');api.show();assert.equal(row.style.display,'none');
  assert.ok(!/<button[^>]*write-prompt/.test(readFileSync(new URL('../app.html',import.meta.url),'utf8')));
});
test('1.5.72：有转场的轨不会被自动挑中；放好后加了淡入淡出，再点导入认得出已放好',async()=>{
  const f=pr({name:'MX 1',transitions:[{start:29,end:31}]});
  const [one]=await premiere.tracks(f.ppro,f.sequence),free={...one,index:1,used:[]};
  const best=premiere.pickMusicTrack([one,free],[{start:30,end:60}]);assert.equal(best.choice.index,1);assert.equal(best.blocked.length,0);
  assert.equal(premiere.pickMusicTrack([one],[{start:40,end:60}]).blocked.length,0);
  const g=pr({clips:[{path:'D:/a/MX-Suno-k-1-song-1-99.wav',start:30,end:60}],transitions:[{start:30,end:31}]});
  assert.equal(await premiere.checkMusicSlot(g.ppro,g.sequence,0,slot()),true);
});
