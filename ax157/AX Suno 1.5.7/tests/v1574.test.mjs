// 1.5.74：候选落轨放整首歌，结尾能拉长
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import premiere from '../lib/premiere.js';
import wav from '../lib/wav.js';
function pr({honour=true,api=true,existing=[]}={}) {
  const media={'full.wav':120},files=[],clips=[];let sets=0;
  const file=n=>{const f={name:n,range:[0,media[n]??10],getMediaFilePath:()=>n,getInPoint:async()=>({seconds:f.range[0]}),getOutPoint:async()=>({seconds:f.range[1]})};
    if(api)Object.assign(f,{createSetInOutPointsAction:(a,b)=>()=>{sets++;f.range=[a.seconds,b.seconds];},createClearInOutPointsAction:()=>()=>{f.range=[0,media[n]];}});return f;};
  const clip=(f,start,end)=>{const c={f,start,end,getProjectItem:()=>f,getStartTime:()=>({seconds:c.start}),getEndTime:()=>({seconds:c.end}),createSetEndAction:t=>()=>{c.end=t.seconds;}};return c;};
  for(const [n,s,e] of existing)clips.push(clip(file(n),s,e));
  const folder=(name,items)=>({name,getItems:()=>items,createBinAction:n=>()=>items.push(folder(n,[]))});const root=folder('root',[]);
  const seq={guid:'s',name:'EP1',getEndTime:()=>({seconds:Math.max(100,...clips.map(c=>c.end))}),getVideoTrackCount:()=>0,getAudioTrackCount:()=>1,getAudioTrack:()=>({name:'MX 1',getTrackItems:t=>t==='clip'?[...clips]:[]})};
  const project={guid:'p',path:'x',getActiveSequence:()=>seq,getRootItem:()=>root,importFiles(ps,_,bin){for(const n of ps){const f=file(n);files.push(f);bin.getItems().push(f);}return true;},executeTransaction(fn){fn({addAction:a=>a()});return true;}};
  const ppro={Project:{getActiveProject:async()=>project},Constants:{TrackItemType:{CLIP:'clip',TRANSITION:'t'},MediaType:{AUDIO:1}},ClipProjectItem:{cast:i=>i},TickTime:{createWithSeconds:seconds=>({seconds})},
    SequenceEditor:{getEditor:()=>({createOverwriteItemAction:(f,at)=>()=>{const len=honour?f.range[1]-f.range[0]:media[f.name],end=at.seconds+len;
      for(let i=clips.length-1;i>=0;i--)if(clips[i].start<end-.001&&clips[i].end>at.seconds+.001)clips.splice(i,1);clips.push(clip(f,at.seconds,end));}})}};
  const put=async(more={})=>{const slot={label:'MX 1（A1）',id:'id',start:10,end:30,records:[],reach:130.5,...more};
    return premiere.placeSegments(ppro,0,[{path:'full.wav',seconds:10,end:30}],await premiere.readSequence(ppro),slot);};
  return {put,files,sets:()=>sets,list:()=>clips.map(c=>[c.f.name,c.start,c.end])};
}
test('放整首素材、只占本段长度；不管 PR 看不看入出点结果都一样，也不碰素材入出点',async()=>{
  for(const more of [{},{honour:false},{api:false}]){
    const f=pr(more),r=await f.put();assert.deepEqual(r.failed,[]);assert.deepEqual(f.list(),[['full.wav',10,30]]);assert.deepEqual(f.files[0].range,[0,120]);assert.equal(f.sets(),0);
  }
});
test('整首放得下的范围内有素材就不写，信任标记也不放行',async()=>{
  const near={existing:[['y.wav',30,60]]};
  for(const more of [{},{trusted:true}]){const f=pr(near);await assert.rejects(f.put(more),e=>e.useCut===true);assert.deepEqual(f.list(),[['y.wav',30,60]]);}
  const k=pr({existing:[['y.wav',140,160]]});assert.deepEqual((await k.put()).failed,[]);assert.equal(k.list().length,2);
});
test('整首处理：本段结尾不淡出，后面的对白也压低',()=>{
  const rate=8000,n=rate*20,b=new Uint8Array(44+n*2),v=new DataView(b.buffer),s=(a,t)=>[...t].forEach((c,i)=>{b[a+i]=c.charCodeAt(0);});
  s(0,'RIFF');v.setUint32(4,b.length-8,true);s(8,'WAVEfmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,rate,true);v.setUint32(28,rate*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);s(36,'data');v.setUint32(40,n*2,true);
  for(let i=0;i<n;i++)v.setInt16(44+i*2,10000,true);
  const at=(d,t)=>new DataView(d.buffer).getInt16(44+Math.round(t*rate)*2,true);
  const all=wav.conformWav(b,20,[[14,16]]).audio;assert.equal(all.length,b.length);assert.equal(at(all,9.99),at(all,5));assert.ok(at(all,15)<at(all,5)*.5);
  const cut=wav.conformWav(b,10,[]).audio;assert.ok(at(cut,9.99)<at(cut,5)*.1);
});
const src=readFileSync(new URL('../panel.js',import.meta.url),'utf8');
function panel({crowded=[],place,seconds=120,manual=false,states={}}) {
  const log=[],sent=[],made=[],steps=[],select={value:'0'};
  const clip={id:'A',part:1,completed:true},job={key:'k',sequence:'s',duration:100,clips:[clip],parts:[{n:1,start:10,end:30}]};
  const env={job,trackManual:manual,trackChoices:[{music:true,index:0},{music:true,index:1},{music:false,index:2}],trackLabels:new Map([['0','MX 1'],['1','MX 2'],['2','DX']]),ppro:{},notice:m=>log.push(m),clock:String,byId:()=>select,
    checkMusicSlot:async(a,b,n,slot)=>{if(slot.reach&&crowded.includes(n))throw Object.assign(Error('近'),{useCut:true});return states[n]||false;},placementStep:(...a)=>steps.push(a[2]),focusPlaced:async()=>true,
    finalAudio:async()=>({folder:{getEntry:async()=>({nativePath:'a.wav'})},name:'a',kind:'wav'}),wavShape:async()=>({frames:seconds,sampleRate:1,size:9}),dialogue:[[25,40]],
    renderWav:async(_,n,shape,to,o)=>{made.push([o.frames,o.talk]);return to;},placeSegments:async(...a)=>{sent.push({n:a[1],...a[4]});return place(a[4],a[2]);},saveJob(){},archivePlaced:async()=>'',archiveItem(){},showTracks(){}};
  const code=src.slice(src.indexOf('async function placeChosen('),src.indexOf('async function useAndPlace('));
  const go=Function(...Object.keys(env),code+';return placeChosen')(...Object.values(env));
  return {log,sent,made,steps,go:()=>go(clip,{id:'s',duration:100,sequence:{}},'0',()=>{})};
}
const ok=extra=>(_,p)=>({done:[{...p[0],...extra}],failed:[]});
test('面板：放得下就放整首；自动选轨会换到另一条音乐轨，不会换到对白轨',async()=>{
  const a=panel({place:ok()});await a.go();assert.deepEqual(a.made,[[120,[[15,30]]]]);assert.equal(a.sent[0].reach,130.5);assert.match(a.log.at(-1),/拉长/);
  const b=panel({crowded:[0],place:ok()});await b.go();assert.deepEqual([b.sent[0].n,b.sent[0].reach],[1,130.5]);assert.match(b.log.at(-1),/MX 2/);
  const c=panel({crowded:[0,1],place:ok()});await c.go();assert.deepEqual(c.made,[[20,[[15,20]]]]);assert.deepEqual([c.sent[0].n,c.sent[0].reach],[0,undefined]);assert.match(c.log.at(-1),/拉不长/);
});
test('面板：手动选的轨不换；写入前情况变了改放裁好的；已写入的失败不重放',async()=>{
  const a=panel({manual:true,crowded:[0],place:ok()});await a.go();assert.equal(a.sent[0].n,0);assert.equal(a.sent[0].reach,undefined);
  const b=panel({place:s=>s.reach?{done:[],failed:[{message:'x',useCut:true}]}:ok()(s,[{}])});await b.go();assert.deepEqual(b.made.map(m=>m[0]),[120,20]);
  const c=panel({place:()=>({done:[],failed:[{message:'同轨有 1 处变了',written:true}]})});await assert.rejects(c.go(),/同轨/);assert.equal(c.sent.length,1);
  const d=panel({seconds:15,place:ok({short:true})});await d.go();assert.equal(d.made[0][0],15);assert.doesNotMatch(d.log.at(-1),/拉/);
});
test('面板：在 PR 里改过的原样保留，不写、也不说成已放好',async()=>{
  const a=panel({states:{0:'edited'},place:ok()});assert.equal(await a.go(),'edited');assert.equal(a.sent.length,0);assert.deepEqual(a.steps,['edited']);assert.match(a.log.at(-1),/原样保留/);
  const b=panel({states:{1:true},place:ok()});assert.equal(await b.go(),'done');assert.equal(b.sent.length,0);
});
