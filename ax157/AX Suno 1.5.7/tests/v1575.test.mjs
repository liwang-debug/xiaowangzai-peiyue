// 1.5.75：时间线安全、素材入出点还原、工程身份、3–5 首、超时、后台处理音频
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import premiere from '../lib/premiere.js';
import client from '../lib/libraryClient.js';
import wav from '../lib/wav.js';
const panel=readFileSync(new URL('../panel.js',import.meta.url),'utf8').replaceAll('\r\n','\n');
const slice=(a,b)=>{const i=panel.indexOf(a),j=panel.indexOf(b,i);assert.ok(i>=0&&j>i,a);return panel.slice(i,j);};
const S=seconds=>({seconds});
// 可以指定：放完后连带改了什么（hurt）、入出点读写怎么坏（points）、换工程的时机
function pr({clips=[],transitions=[],hurt,mark,range=[0,120],read,onImport,lose=false}={}) {
  const files=[],log=[],state={project:'p'};
  const file=(n)=>{const f={name:n,range:[...range],getMediaFilePath:()=>n,getInPoint:async()=>read?read(f,0):S(f.range[0]),getOutPoint:async()=>read?read(f,1):S(f.range[1]),
    createSetInOutPointsAction:(a,b)=>()=>{log.push(['设',a.seconds,b.seconds]);if(mark?.(log)===false)return;f.range=[a.seconds,b.seconds];},createClearInOutPointsAction:()=>()=>{log.push(['清']);if(mark?.(log)===false)return;f.range=[0,120];}};return f;};
  const wrap=c=>({getProjectItem:()=>c.f||{getMediaFilePath:()=>c.path},getStartTime:()=>S(c.start),getEndTime:()=>S(c.end),getInPoint:async()=>S(c.from||0),createSetEndAction:t=>()=>{c.end=t.seconds;}});
  const folder=(name,items)=>({name,getItems:()=>items,createBinAction:n=>()=>items.push(folder(n,[]))}),root=folder('root',[]);
  const seq={guid:'s',name:'EP1',getEndTime:()=>S(300),getVideoTrackCount:()=>0,getAudioTrackCount:()=>1,getPlayerPosition:async()=>S(12),getAudioTrack:()=>({name:'MX 1',getTrackItems:t=>(t==='c'?clips:transitions).map(wrap)})};
  const project={get guid(){return state.project;},path:'x',getActiveSequence:()=>seq,getRootItem:()=>root,importFiles(ps,_,bin){log.push(['导入',state.project]);if(!lose)for(const n of ps){const f=file(n);files.push(f);bin.getItems().push(f);}onImport?.(state);return true;},executeTransaction(cb){cb({addAction:a=>a()});return true;}};
  const ppro={Project:{getActiveProject:async()=>project},Constants:{TrackItemType:{CLIP:'c',TRANSITION:'t'},MediaType:{AUDIO:1}},ClipProjectItem:{cast:i=>i},TickTime:{createWithSeconds:S},
    SequenceEditor:{getEditor:()=>({createOverwriteItemAction:(f,at)=>()=>{log.push(['写']);clips.push({f,path:f.name,start:at.seconds,end:at.seconds+f.range[1]-f.range[0],from:f.range[0]});hurt?.(clips,transitions);}})}};
  return {ppro,seq,clips,transitions,files,log,state,root,writes:()=>log.filter(x=>x[0]==='写').length};
}
const slot=more=>({label:'MX 1（A1）',id:'song',start:10,end:30,records:[],...more});
const put=async(f,more)=>premiere.placeSegments(f.ppro,0,[{path:'full.wav',seconds:10,end:30}],await premiere.readSequence(f.ppro),slot({reach:130.5,...more}));
const part={index:0,label:'MX 1（A1）',path:'full.wav',from:30,to:50,total:120};

test('放完发现别的素材或转场变了：不算成功，说清楚怎么撤销',async()=>{
  for(const hurt of [c=>{c[0].end=4;},c=>{c.shift();},(c,t)=>{t.length=0;}]){
    const f=pr({clips:[{path:'y.wav',start:0,end:5}],transitions:[{start:4,end:5}],hurt});
    const r=await put(f);assert.equal(r.done.length,0);assert.match(r.failed[0].message,/Ctrl\+Z/);assert.equal(r.failed[0].written,true);
    const g=pr({clips:[{path:'y.wav',start:0,end:5}],transitions:[{start:4,end:5}],hurt});
    await assert.rejects(premiere.placeRange(g.ppro,part),e=>e.halt===true&&/Ctrl\+Z/.test(e.message));
  }
});
test('整首范围内有转场也不写，MP3 同样',async()=>{
  const near=()=>pr({transitions:[{start:60,end:61}]});
  let f=near();await assert.rejects(put(f),e=>e.useCut===true);assert.equal(f.writes(),0);
  f=near();await assert.rejects(put(f,{reach:undefined,raw:true}),/MP3/);assert.equal(f.writes(),0);
  f=near();await assert.rejects(premiere.placeRange(f.ppro,part),e=>e.useCut===true);assert.equal(f.writes(),0);
});
test('还原素材入出点：读回核对，没还原就报错并停下，下次先补还原',async()=>{
  let broken=true;
  const f=pr({range:[5,60],mark:log=>!(broken&&log.some(x=>x[0]==='写'))});
  await assert.rejects(premiere.placeRange(f.ppro,part),e=>e.halt===true&&/入出点没能还原/.test(e.message));
  const writes=f.writes();f.clips.length=0;
  await assert.rejects(premiere.placeRange(f.ppro,part),/入出点没能还原/);assert.equal(f.writes(),writes,'没还原之前不再写');
  broken=false;await premiere.placeRange(f.ppro,part);assert.deepEqual(f.files[0].range,[5,60]);
});
test('原来的入出点读不到就不碰素材',async()=>{
  const f=pr({read:()=>undefined});await assert.rejects(premiere.placeRange(f.ppro,{...part,path:'other.wav'}),e=>e.useCut===true);
  assert.ok(!f.log.some(x=>['设','清','写'].includes(x[0])));
});
test('同一首素材同时放两次会排队，入出点不串',async()=>{
  const f=pr({range:[5,60]}),r=await Promise.allSettled([premiere.placeRange(f.ppro,{...part,path:'q.wav'}),premiere.placeRange(f.ppro,{...part,path:'q.wav',from:60,to:70})]);
  assert.deepEqual(r.map(x=>x.status),['fulfilled','rejected']);assert.deepEqual(f.files[0].range,[5,60]);assert.equal(f.clips[0].from,30);
});
test('PR 没给出素材入点时不当成已核对',async()=>{
  const f=pr(),get=f.seq.getAudioTrack;f.seq.getAudioTrack=()=>{const t=get();return {...t,getTrackItems:k=>t.getTrackItems(k).map(c=>({...c,getInPoint:undefined}))};};
  assert.equal((await premiere.placeRange(f.ppro,{...part,path:'n.wav'})).verified,false);
});
test('自动选轨和写入前检查用同一条线：差 20 毫秒两边都算重叠',async()=>{
  for(const [end,ok] of [[10.02,false],[10.004,true]]){
    const f=pr({clips:[{path:'y.wav',start:0,end}]});
    const best=premiere.pickMusicTrack(await premiere.tracks(f.ppro,f.seq),[{start:10,end:30}]);
    assert.equal(best.blocked.length===0,ok);
    if(ok)assert.equal(await premiere.checkMusicSlot(f.ppro,f.seq,0,slot()),false);else await assert.rejects(premiere.checkMusicSlot(f.ppro,f.seq,0,slot()),/已有其他素材/);
  }
});
test('后面空得下整首的音乐轨优先',()=>{
  const t=(index,used)=>({index,music:true,role:'music',used,rank:index});
  const pick=want=>premiere.pickMusicTrack([t(0,[{start:40,end:50,path:'y'}]),t(1,[])],[want]).choice.index;
  assert.equal(pick({start:10,end:30}),0);assert.equal(pick({start:10,end:30,reach:130}),1);
});
test('认已放的歌要看起止：剪短、挪动过的算改过，不算已放好',async()=>{
  const name='D:/a/MX-Suno-k-1-song-9.wav',look=clip=>{const f=pr({clips:[{path:name,...clip}]});return premiere.checkMusicSlot(f.ppro,f.seq,0,slot());};
  assert.equal(await look({start:10,end:30}),true);assert.equal(await look({start:10,end:22}),'edited');assert.equal(await look({start:12,end:30}),'edited');
  assert.equal(await look({start:10,end:48}),'edited');assert.equal(await look({start:200,end:220}),false);
});
test('导入途中切了工程：不建素材箱、不导进别的工程；找不到素材不算成功',async()=>{
  const f=pr();f.state.project='别的';await assert.rejects(premiere.importToEpisode(f.ppro,['a.wav'],'EP1',undefined,undefined,'p'),e=>e.away===true);
  assert.equal(f.root.getItems().length,0);assert.equal(f.log.length,0);
  const g=pr({onImport:s=>{s.project='别的';}});await assert.rejects(premiere.importToEpisode(g.ppro,['a.wav'],'EP1',undefined,undefined,'p'),e=>e.away===true);
  await assert.rejects(premiere.importToEpisode(pr({lose:true}).ppro,['a.wav'],'EP1'),/没进「04 音乐」/);
  const h=pr();assert.equal((await premiere.importToEpisode(h.ppro,['a.wav'],'EP1',undefined,undefined,'p')).imported,1);
});
test('批量落轨：改过的保留并说明，出错立刻停，不说全部成功',async()=>{
  const run=async results=>{
    const notes=[],placed=[],job={};
    const env={job,selectedTakes:()=>results.map((r,i)=>({id:i,part:i+1})),stopSound(){},trackManual:false,showTracks:async()=>{},aimTrack:()=>'0',currentEpisode:async()=>({}),byId:()=>({value:'0'}),friendly:e=>e.message,notice:m=>notes.push(m),
      runPlacement:async c=>{placed.push(c.id);if(results[c.id] instanceof Error)throw results[c.id];return results[c.id];}};
    const go=new Function(...Object.keys(env),slice('async function importPieces(',"setMode('three');\n")+';return importPieces')(...Object.values(env));
    try{await go({},'0');}catch(e){notes.push(e.message);}
    return {notes,placed};
  };
  assert.match((await run(['done','edited','done'])).notes[0],/放好 2 首.*另有 1 首.*原样保留/);
  const bad=await run(['done',new Error('同轨有 1 处变了'),'done']);assert.deepEqual(bad.placed,[0,1]);assert.match(bad.notes[0],/已完成 1 \/ 3 首.*第 2 首停止/);
});
test('新方案必须 3–5 首且连着；以前按别的首数做过的照样能补',()=>{
  const plan=(...cuts)=>cuts.slice(1).map((end,i)=>({start:cuts[i],end,prompt:'p'}));
  const make=(pieces,started=false)=>{const job=started?{parts:pieces.map((p,i)=>({ids:i?undefined:['a']}))}:undefined;
    return new Function('pieces','job','unsentParts','sameSplit',slice('function planProblem','\nconst ')+slice('function partsToSend','async function generatePieces')+';return partsToSend')(pieces,job,()=>started?[2]:[],()=>started);};
  const now={duration:90};
  assert.equal(make(plan(0,30,60,90))(now).length,3);assert.equal(make(plan(0,18,36,54,72,90))(now).length,5);
  assert.throws(()=>make(plan(0,45,90))(now),/3–5 首/);assert.throws(()=>make(plan(0,15,30,45,60,75,90))(now),/3–5 首/);
  assert.throws(()=>make([{start:0,end:30,prompt:'p'},{start:40,end:60,prompt:'p'},{start:60,end:90,prompt:'p'}])(now),/不连续/);
  assert.deepEqual(make(plan(0,45,90),true)(now).map(p=>p.n),[2]);assert.equal(make(plan(0,45,90),true)(now,1)[0].n,1);
});
test('只收到响应头、正文卡住也会超时，并取消请求；迟到的结果不影响',async()=>{
  let signal,late;
  const stuck={ok:true,text:()=>new Promise(r=>{late=r;}),arrayBuffer:()=>new Promise(()=>{})};
  const c=new client.LibraryClient({fetch:async(_,o)=>{signal=o.signal;return stuck;}});
  await assert.rejects(c._post('/x',{},null,30),/超时/);assert.equal(signal.aborted,true);late('{}');
  await assert.rejects(c._get('/x',30),/超时/);assert.equal(await c.health(),null);
  const have=globalThis.AbortController;globalThis.AbortController=undefined;
  try{await assert.rejects(c._post('/x',{},null,30),/超时/);}finally{globalThis.AbortController=have;}
});
test('同时来问后台在不在，只发一次请求；下一次照常再问',async()=>{
  let n=0;const c=new client.LibraryClient({fetch:async()=>{n++;return {ok:true,text:async()=>'{"ok":true}'};}});
  await Promise.all([c.health(),c.health(),c.health()]);assert.equal(n,1);await c.health();assert.equal(n,2);
});
test('大 WAV 交给后台，不读进面板；后台不认得时回到面板处理',async()=>{
  const code=slice('const tooOld =','// ---------- 序列与任务 ----------'),reads=[],wrote=[];
  const make=()=>new Function('ownFiles','readBytes','writeBytes','inspectWav','conformWav','cutWav',code+';return {wavShape,renderWav}')(new Set(),async()=>{reads.push(1);return {length:9};},async(_,n)=>{wrote.push(n);return 'JS/'+n;},()=>({frames:100,sampleRate:10}),()=>({audio:1}),()=>({audio:1}));
  const {wavShape,renderWav}=make(),far=(more={})=>({remote:true,wavInfo:async()=>({frames:100,sampleRate:10,size:9}),render:async(k,n,o)=>({path:'后台/'+o.to}),...more});
  const shape=await wavShape(far(),'a.wav');assert.equal(await renderWav(far(),'a.wav',shape,'o.wav',{frames:50,talk:[]}),'后台/o.wav');assert.equal(reads.length,0);
  assert.equal(await renderWav(far({render:async()=>({fallback:true})}),'a.wav',shape,'o.wav',{frames:50,talk:[]}),'JS/o.wav');
  assert.equal(await renderWav(far({render:async()=>{throw new Error('没有这个操作。');}}),'a.wav',shape,'o.wav',{frames:50}),'JS/o.wav');
  await assert.rejects(renderWav(far({render:async()=>{throw new Error('处理配乐失败，请检查磁盘空间');}}),'a.wav',shape,'o.wav',{frames:50}),/磁盘/);
  assert.equal((await wavShape({},'a.wav')).frames,100);
});
