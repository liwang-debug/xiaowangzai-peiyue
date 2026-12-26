import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const src=readFileSync(new URL('../panel.js',import.meta.url),'utf8').replaceAll('\r','');
function f(a,b,dep){
 const first=src.indexOf(a),last=src.indexOf(b,first);assert.ok(first>=0&&last>first);
 const code=src.slice(first,last),name=code.match(/function (\w+)/)[1];
 return new Function(...Object.keys(dep),code+';return '+name)(...Object.values(dep));
}
test('用这版自动切页并定位，保留其它分段选择',()=>{
 let page,scrolled=false;
 const job={picks:{1:'A'}};
 const click=f('function useTake(', '// 试听和正式素材',{job,lastTake:'',saveJob(){},refresh(){},showView:v=>page=v,
  setTimeout:cb=>cb(),view:'results',takeNodes:[{id:'B',result:true,card:{scrollIntoView(){scrolled=true}}}]});
 click({id:'B',part:2});assert.equal(page,'results');assert.ok(scrolled);
 assert.deepEqual(job.picks,{1:'A',2:'B'});assert.equal(job.focusTake,'B');
});
test('播放头只定位同一序列的有效时间',async()=>{
 let at;
 const move=f('async function focusPlaced(', '// 成功落轨后',{ppro:{TickTime:{createWithSeconds:v=>v}},
  readSequence:async()=>({id:'P/A',duration:55,sequence:{setPlayerPosition:t=>{at=t;return true}}})});
 assert.equal(await move({id:'P/A'},22),true);
 assert.equal(await move({id:'P/B'},10),false);
 assert.equal(await move({id:'P/A'},99),false);assert.equal(at,22);
});
test('保留前面听过的波形和暂停位置，不填充未播放的部分',()=>{
 let saves=0;const clip={id:'A'};
 const update=f('function rememberSound(', 'async function followSound(',{job:{clips:[clip]},BARS:4,saveJob:()=>saves++});
 update({id:'A',at:2,on:true},[70,0,0,0]);
 update({id:'A',at:12,on:false},[0,0,80,0],true);
 assert.deepEqual(clip.onlinePeaks,[70,0,80,0]);assert.equal(clip.listenAt,12);assert.ok(saves);
});
test('后台不可用仍保留原曲备份任务，不把落轨当失败',async()=>{
 const job={},filedPaths=new Set(),libraryServer={addTimeline:async()=>{throw Error('offline')}};
 const archive=f('async function archivePlaced(', 'function archiveItem(',{job,filedPaths,saveJob(){},friendly:String,libraryServer});
 const item={placed:'placed.wav',path:'original.wav',archive:true};
 assert.match(await archive([item]),/待保存/);
 assert.equal(job.pendingCopies[0].path,'original.wav');
 libraryServer.addTimeline=async items=>({archived:items.length});
 assert.match(await archive([item]),/全部曲目/);assert.equal(job.pendingCopies.length,0);
});
for(const partial of [false,true])test('按起点只写已选版本，逐首归档与定位，部分失败='+partial,async()=>{
 const moves=[],saved=[];
 const current={id:'ep',duration:60};
 const job={key:'x',sequence:'ep',duration:60,picks:{1:'A',3:'B'},clips:['B','C','A'].map((id,i)=>({id,part:3-i,completed:true})),parts:[0,20,40].map((start,i)=>({start,end:start+20,n:i+1}))};
 const dep={trackManual:false,aimTrack:()=>'1',job,trackSequence:'ep',renderTakes(){},stopSound(){},saveJob(){},byId:()=>({value:'1'}),currentEpisode:async()=>current,checkMusicSlot:async()=>false,friendly:e=>e.message,
  finalAudio:async id=>({folder:{getEntry:async()=>({nativePath:id+'.wav'})},name:id,kind:'wav'}),
  notice(){},rangeState:()=>'',rangeKey:'k',localStorage:{setItem(){}},inspectWav:()=>({frames:100,sampleRate:5}),dialogue:[],conformWav:()=>({audio:[]}),writeBytes:async(_,name)=>name,
  ppro:{},placeSegments:async(_,n,p)=>partial && p[0].seconds===40?{done:[],failed:[{message:'skip'}]}:{done:p,failed:[]},
  focusPlaced:async(_,t)=>moves.push(t),archivePlaced:items=>saved.push(...items),showTracks(){},clock:String,trackLabels:new Map([['1','MX 1']])};
 const code=src.slice(src.indexOf('function archiveItem('),src.indexOf("try { byId('prompt-mode')"))+src.slice(src.indexOf('const placementStates='),src.indexOf('function useTake('));
 const insert=new Function(...Object.keys(dep),code+';return importPieces')(...Object.values(dep));
 if(partial)await assert.rejects(insert(current,'1'),/skip/);else await insert(current,'1');
 assert.deepEqual(moves,partial?[0]:[0,40]);assert.deepEqual(saved.map(r=>r.path),partial?['A.wav']:['A.wav','B.wav']);
 assert.ok(saved.every(r=>r.placed.startsWith('MX-Suno-')));
});
