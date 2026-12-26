// 1.5.73：选段用整首素材放到时间线，前后能拉长
import test from 'node:test';
import assert from 'node:assert/strict';
import premiere from '../lib/premiere.js';
// honour=false 仿「覆盖编辑不看入出点」的 PR
function pr({honour=true,api=true,existing=[],playhead=12,points=[0,120]}={}) {
  const media={'full.wav':120,'cut.wav':20},files=[],clips=[];let marks=0;
  const file=(n,range)=>{const f={name:n,range,getMediaFilePath:()=>n,getInPoint:async()=>({seconds:f.range[0]}),getOutPoint:async()=>({seconds:f.range[1]})};
    if(api)Object.assign(f,{createSetInOutPointsAction:(a,b)=>()=>{marks++;f.range=[a,b];},createClearInOutPointsAction:()=>()=>{f.range=[0,media[n]];}});return f;};
  const clip=(f,start,end,from=0)=>({f,start,end,from,getProjectItem:()=>f,getStartTime:()=>({seconds:start}),getEndTime:()=>({seconds:end}),getInPoint:async()=>({seconds:from})});
  for(const [n,s,e] of existing)clips.push(clip(file(n,[0,media[n]??e-s]),s,e));
  const folder=(name,items)=>({name,getItems:()=>items,createBinAction:n=>()=>items.push(folder(n,[]))});const root=folder('root',[]);
  const seq={guid:'s',name:'EP1',getEndTime:()=>({seconds:300}),getVideoTrackCount:()=>0,getAudioTrackCount:()=>1,getPlayerPosition:async()=>({seconds:playhead}),getAudioTrack:()=>({name:'MX 1',getTrackItems:t=>t==='clip'?clips:[]})};
  const project={guid:'p',path:'x',getActiveSequence:()=>seq,getRootItem:()=>root,importFiles(ps,_,bin){for(const n of ps){const f=file(n,[...points]);files.push(f);bin.getItems().push(f);}return true;},executeTransaction(cb){cb({addAction:a=>a()});return true;}};
  const ppro={Project:{getActiveProject:async()=>project},Constants:{TrackItemType:{CLIP:'clip',TRANSITION:'t'},MediaType:{AUDIO:1}},ClipProjectItem:{cast:i=>i},TickTime:{createWithSeconds:t=>t},
    SequenceEditor:{getEditor:()=>({createOverwriteItemAction:(f,at)=>()=>{const [a,b]=honour?f.range:[0,media[f.name]],end=at+b-a;
      for(let i=clips.length-1;i>=0;i--)if(clips[i].start<end-.001&&clips[i].end>at+.001)clips.splice(i,1);clips.push(clip(f,at,end,a));}})}};
  return {ppro,clips,files,marks:()=>marks};
}
const part={index:0,label:'MX 1（A1）',path:'full.wav',from:30,to:50,total:120};
const list=f=>f.clips.map(c=>[c.f.name,c.start,c.end,c.from]);
test('放到播放头的是整首素材的那一段，素材入出点用完还原',async()=>{
  const f=pr();const r=await premiere.placeRange(f.ppro,part);
  assert.equal(r.at,12);assert.deepEqual(list(f),[['full.wav',12,32,30]]);assert.deepEqual(f.files[0].range,[0,120]);
  const g=pr({points:[5,60]});await premiere.placeRange(g.ppro,part);assert.deepEqual(g.files[0].range,[5,60]);
});
test('还没确认 PR 遵守入出点时，后面放不下整首就不冒险；确认过就能放',async()=>{
  const near=[['y.wav',40,80]];
  const f=pr({existing:near});await assert.rejects(premiere.placeRange(f.ppro,part),e=>e.useCut===true);assert.equal(f.clips.length,1);assert.equal(f.marks(),0);
  const g=pr({existing:near});await premiere.placeRange(g.ppro,{...part,trusted:true});assert.deepEqual(list(g),[['y.wav',40,80,0],['full.wav',12,32,30]]);
  const h=pr({existing:[['y.wav',25,80]]});await assert.rejects(premiere.placeRange(h.ppro,{...part,trusted:true}),/已有素材/);assert.equal(h.clips.length,1);
});
test('PR 不遵守入出点会报出来并还原；没有接口改用切好的文件',async()=>{
  const f=pr({honour:false});await assert.rejects(premiere.placeRange(f.ppro,part),e=>e.ignored===true&&/撤销/.test(e.message));assert.deepEqual(f.files[0].range,[0,120]);
  await assert.rejects(premiere.placeRange(pr({api:false}).ppro,part),e=>e.useCut===true);
});
test('拖上去的切段原位换成整首的同一段；动过就不换',async()=>{
  const f=pr({existing:[['x.wav',0,60],['cut.wav',60,80]]});
  const hit=await premiere.findOnTimeline(f.ppro,'cut.wav');assert.deepEqual([hit.index,hit.at,hit.end,hit.label],[0,60,80,'MX 1（A1）']);
  await premiere.placeRange(f.ppro,{...part,index:hit.index,label:hit.label,swap:hit});assert.deepEqual(list(f),[['x.wav',0,60,0],['full.wav',60,80,30]]);
  const g=pr({existing:[['cut.wav',61,81]]});await assert.rejects(premiere.placeRange(g.ppro,{...part,swap:hit,trusted:true}),/已有素材|动过/);assert.equal(list(g)[0][0],'cut.wav');
  assert.equal(await premiere.findOnTimeline(pr().ppro,'cut.wav'),null);
});
import {readFileSync} from 'node:fs';
const src=readFileSync(new URL('../panel.js',import.meta.url),'utf8');
function panel({placeRange,found}) {
  const log=[],calls=[],store={};
  const env={host:{version:'27.0.1'},localStorage:{getItem:k=>store[k],setItem:(k,v)=>{store[k]=v;}},ppro:{},byId:()=>({value:'0'}),trackLabels:new Map([['0','MX 1'],['1','MX 2']]),trackManual:false,
    trackChoices:[{music:true,index:0},{music:true,index:1}],showTracks:async()=>{},notice:m=>log.push(m),stamp:String,friendly:e=>e.message,refresh(){},setTimeout:f=>setImmediate(f),
    placeRange:async(_,o)=>{calls.push(o);return placeRange(o);},findOnTimeline:async()=>found,inspectWav:()=>({frames:120,sampleRate:1}),readBytes:async()=>0,musicFolder:async()=>0};
  const i=src.indexOf('const rangeKey'),code=src.slice(i,src.indexOf('async function playheadClick(',i));
  return {log,calls,store,...Function(...Object.keys(env),'let busy=false;'+code+';return {rangeToPlayhead,swapDropped}')(...Object.values(env))};
}
const song={title:'歌',local:'D:\\m\\歌.wav'};
test('面板：选段按秒换算；第一条轨放不下试下一条；成功后记住',async()=>{
  const p=panel({placeRange:o=>{if(o.index===0)throw new Error('播放头后面这段已有素材');return {at:12};}});
  assert.equal(await p.rangeToPlayhead(song,{start:.25,end:.5}),true);
  assert.deepEqual(p.calls.map(o=>[o.index,o.from,o.to,o.total,o.trusted]),[[0,30,60,120,false],[1,30,60,120,false]]);
  assert.match(p.log[0],/拉长/);assert.equal(p.store['ax-range-27.0.1'],'yes');
});
test('面板：PR 不支持时退回切段，之后不再试',async()=>{
  const p=panel({placeRange:()=>{throw Object.assign(new Error('整首'),{ignored:true});}});
  await assert.rejects(p.rangeToPlayhead(song,{start:0,end:.5}),/整首/);assert.equal(await p.rangeToPlayhead(song,{start:0,end:.5}),false);assert.equal(p.calls.length,1);
});
test('面板：拖上去后原位换成整首；落下后剪过的不动',async()=>{
  const hit={index:1,label:'MX 2',at:60,end:80,path:'c'};
  const p=panel({placeRange:()=>({at:60}),found:hit});await p.swapDropped(song,{path:'c',duration:20,from:30});
  assert.deepEqual([p.calls[0].from,p.calls[0].to,p.calls[0].swap],[30,50,hit]);
  const q=panel({placeRange:()=>({}),found:{...hit,end:70}});await q.swapDropped(song,{path:'c',duration:20,from:30});assert.equal(q.calls.length,0);
});
