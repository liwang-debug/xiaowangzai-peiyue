import test from 'node:test';
import assert from 'node:assert/strict';
import premiere from '../lib/premiere.js';

const plan = [{path:'b.wav', seconds:10}, {path:'a.wav', seconds:0}];
function fixture(occupied = '', afterImport = false, length = 90) {
  const writes = [], files = [];
  const bin = {name:'EP', getItems:()=>files};
  const root = {getItems:()=>[{name:'04 音乐', getItems:()=>[bin]}]};
  const clips = [];
  const track = {getTrackItems:type=>type === occupied && (!afterImport || files.length) ? [{}] : type === 'clip' ? clips : []};
  const sequence = {guid:'s', name:'EP', getEndTime:()=>({seconds:Math.max(30,...clips.map(c=>c.end))}), getAudioTrackCount:()=>1, getAudioTrack:()=>track};
  const project = {
    guid:'p', getActiveSequence:()=>sequence, getRootItem:()=>root,
    importFiles(paths) {
      for (const name of paths) files.push({name, getMediaFilePath:()=>name});
      return true;
    },
    executeTransaction(cb) {
      cb({addAction:a=>{
        if (typeof a === 'function') return a();
        writes.push(a);
        const [name,start] = a;
        clips.push({
          end:start+length, getProjectItem:()=>files.find(f=>f.name===name),
          getStartTime:()=>({seconds:start}), getEndTime(){return {seconds:this.end};},
          createSetEndAction(end){return ()=>{this.end=end;};},
        });
      }});
      return true;
    },
  };
  const ppro = {
    Project:{getActiveProject:()=>project}, Constants:{TrackItemType:{CLIP:'clip',TRANSITION:'transition'}},
    ClipProjectItem:{cast:item=>item}, TickTime:{createWithSeconds:t=>t},
    SequenceEditor:{getEditor:()=>({createOverwriteItemAction:(item,t,v,a)=>[item.name,t,a]})},
  };
  return {ppro, writes, files, clips};
}
for (const type of ['clip','transition']) test('已有素材或转场时不导入、不铺轨 '+type, async()=>{
  const {ppro, files, writes} = fixture(type);
  await assert.rejects(premiere.placeSegments(ppro,0,plan), /空轨/);
  assert.equal(files.length + writes.length,0);
});
test('导入中音轨被占用时停止铺轨', async()=>{
  const {ppro, files, writes} = fixture('clip',true);
  await assert.rejects(premiere.placeSegments(ppro,0,plan), /空轨/);
  assert.equal(files.length,2);
  assert.deepEqual(writes,[]);
});
test('切换同长度序列时阻止铺轨', async()=>{
  const {ppro, files} = fixture();
  await assert.rejects(premiere.placeSegments(ppro,0,plan,{id:'p/other',duration:30}), /序列已变化/);
  assert.equal(files.length,0);
});
test('空轨按拐点升序写入', async()=>{
  const {ppro, writes} = fixture();
  const result = await premiere.placeSegments(ppro,0,plan,{id:'p/s',duration:30});
  assert.equal(result.placed,2);
  assert.deepEqual(result.done.map(item=>item.end),[10,30]);
  assert.deepEqual(writes,[['a.wav',0,0],['b.wav',10,0]]);
});

import local from '../lib/localLibrary.js';
import client from '../lib/libraryClient.js';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

test('模型时间码保留实际开场，忽略无效、重复和超界段落',()=>{
  const segments = local.parseScriptResponse(JSON.stringify({segments:[
    {time:'00:05',summary:'开场'},{time:'5.6'},{time:16.2},{time:'无效'},{time:31},{time:null},
  ]}),30);
  assert.deepEqual(segments.map(s=>s.time),[5,16.2]);
});

test('短音乐不拉伸，超界计划不写入',async()=>{
  const {ppro,clips} = fixture('',false,4);
  await assert.rejects(premiere.placeSegments(ppro,0,[...plan,{path:'bad.wav',seconds:30}]),/超出/);
  assert.equal(clips.length,0);
  const result = await premiere.placeSegments(ppro,0,plan);
  assert.deepEqual(result.done.map(x=>x.short),[true,true]);
  assert.deepEqual(clips.map(x=>x.end),[4,14]);
});

test('禁用的标签不再额外注入打分词',()=>{
  const cue=local.segmentCue({tags:['hope','hero'],text:'开场'},new Set(['hero']));
  assert.deepEqual(cue.tags,['hero']);
  assert.ok(!cue.text.includes('温暖'));
});

// 从 panel.js 提取本地库事件，真实运行拆段、匹配、换曲、二次确认和铺轨。
async function workflow(server, tracks) {
  const src=readFileSync(new URL('../panel.js',import.meta.url),'utf8');
  const part=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));
  const {ppro,clips,writes}=fixture();
  const nodes={}, handlers={};
  const node=()=>({style:{},addEventListener(){},appendChild(){}});
  const turnOff=(n,off)=>{n.disabled=!!off;};
  const byId=id=>nodes[id]??=node();
  byId('local-source').value='script';
  byId('local-track').value='0';
  byId('local-script').value='00:00 温暖\n00:08 留白\n00:13 反击英雄\n00:37 悲伤';
  const ctx={...local, ...premiere, ppro, byId, textOf:id=>byId(id).value ?? '', document:{createElement:node}, setTimeout,clearTimeout,
    on:(id,fn)=>{handlers[id]=fn;}, turnOff, part:node, currentEpisode:()=>premiere.readSequence(ppro),
    showLlm:async()=>null, store:{get:async()=>null}, notice(){}, clock:String, trackLabels:new Map(),
    backend:{online:Boolean(server),tracks:tracks.length}, backendDuration:0, libraryServer:server,
    showTracks:async()=>{}, checkBackend:async()=>ctx.backend, initial:tracks,
  };
  runInNewContext([
    part('const placeText =','const readBackendUrl'),
    part('function syncLocalButtons()', '// 递归扫描'),
    part('async function buildSegments(', '// ---------- 导航'),
    'library.tracks=initial; globalThis.results=()=>localMatches;',
  ].join('\n'),ctx);
  await handlers['local-analyze']();
  await handlers['local-match']();
  assert.deepEqual(Array.from(ctx.results(),m=>m.seconds),[0,13]);
  const [first,second]=ctx.results();
  assert.ok(first.tags.includes('hope'));
  assert.ok(second.tags.includes('hero'));
  await ctx.swapMusic(first);
  assert.notEqual(ctx.results()[0].path,first.path);
  assert.equal(ctx.results()[1],second);
  await assert.rejects(ctx.swapMusic(ctx.results()[0]),/保留原曲/);
  await handlers['local-place']();
  assert.equal(writes.length,0);
  await handlers['local-place']();
  assert.deepEqual(clips.map(c=>c.end),[8,30]);
  assert.deepEqual(writes.map(w=>w[1]),[0,13]);
}
test('面板离线全流程，长音乐裁短、留白、换曲和二次确认',async()=>{
  await workflow(null,['温暖.wav','反击英雄.wav','温暖2.wav'].map(path=>local.makeTrack({path,root:''})));
});
if (process.env.AX_TEST_LIBRARY_PORT) test('面板与隔离 Rust 后台全流程',async()=>{
  const server=new client.LibraryClient({base:'http://127.0.0.1:'+Number(process.env.AX_TEST_LIBRARY_PORT)});
  const health=await server.health();
  assert.equal(health.tracks,3);
  await workflow(server,[]);
});

test('单首直接落轨，同一音乐轨续写、重复检测、冲突保护',async()=>{
 const {ppro,writes,clips}=fixture('',false,10);
 const current=await premiere.readSequence(ppro);
 const slot={label:'A1',records:[],id:'B',start:10,end:20};
 const add=async(path)=>premiere.placeSegments(ppro,0,[{path,seconds:slot.start,end:slot.end}],current,slot);
 const b=await add('b.wav');
 slot.records.push({...b.done[0],at:10,until:20,id:'B'});
 assert.equal(await premiere.checkMusicSlot(ppro,current.sequence,0,slot),true);
 assert.equal((await premiere.tracks(ppro,current.sequence,{0:slot.records})).length,1);
 assert.equal((await premiere.tracks(ppro,current.sequence)).length,0);
 await assert.rejects(add('b.wav'),/已在/);
 slot.id='C';
 await assert.rejects(add('c.wav'),/已有配乐/);
 slot.start=0;slot.end=10;slot.raw=true;
 await assert.rejects(add('c.mp3'),/MP3/);
 slot.raw=false;
 assert.equal((await add('c.wav')).done.length,1);
 assert.deepEqual(writes,[['b.wav',10,0],['c.wav',0,0]]);
 clips[0].end=19;
 await assert.rejects(add('d.wav'),/其他素材/);
});
test('候选导入只取所点版本，沿剧情段定位并归档，防双击',async()=>{
 const src=readFileSync(new URL('../panel.js',import.meta.url),'utf8');
 const fn=src.slice(src.indexOf('const placementStates='),src.indexOf('function useTake('));
 for (const segmented of [true,false]){
 const clips=[{id:'A',part:1,completed:true},{id:'B',part:2,completed:true}];
 const job={sequence:'ep',duration:60,clips,parts:segmented?[{n:1,start:0,end:24},{n:2,start:24,end:60}]:undefined};
 const calls=[],at=segmented?24:0;
 const dep={trackManual:false,trackChoices:[],libraryServer:{player:async()=>({})},aimTrack:()=>'0',renderTakes(){},trackSequence:'ep',clock:String,busy:false,job,byId:()=>({value:'0'}),stopSound(){},useTake:c=>calls.push(c.id),currentEpisode:async()=>({id:'ep',duration:60}),
   trackLabels:new Map([['0','MX 1']]),checkMusicSlot:async()=>false,ppro:{},notice(){},refresh(){},friendly:e=>{throw e;},
   finalAudio:async id=>{calls.push('get '+id);return {folder:{getEntry:async()=>({nativePath:id+'.mp3'})},name:id,kind:'mp3'}},
   placeSegments:async(_,idx,list)=>{calls.push(idx,...list);return {done:list,failed:[]}},
   saveJob(){},focusPlaced:async(_,t)=>calls.push(t),archiveItem:c=>c.id,archivePlaced:async ids=>calls.push(...ids),showTracks(){}};
 const click=new Function(...Object.keys(dep),fn+';return useAndPlace')(...Object.values(dep));
 await Promise.all([click(clips[1]),click(clips[0])]);
 assert.deepEqual(calls,['B','get B',0,{path:'B.mp3',seconds:at,end:60},at,'B']);
 assert.equal(job.placedMusic[0][0].id,'B');
 }
 assert.match(src,/use\.addEventListener\('click', \(\) => useAndPlace\(clip\)/);
});
test('歌曲库精简后仍有列表下载和本地导入',()=>{
 const read=f=>readFileSync(new URL('../'+f,import.meta.url),'utf8');
 for(const f of ['panel.js','app.html','bundle.json'])assert.doesNotMatch(read(f),/buddy-open|public-open|publicSong\.js|buddy-folder/);
 assert.match(read('app.html'),/batch-start/);assert.match(read('app.html'),/lib-import-local/);
});

// 1.5.43：分别模拟提交前、提交后及回读时 UXP 句柄失效。
const stale=()=>new Error('The script object is no longer valid');
function recoveryFixture() {
  const f=fixture();
  const project=f.ppro.Project.getActiveProject(), sequence=project.getActiveSequence();
  const slot={label:'A1',id:'A',start:0,end:10,records:[]};
  const place=()=>premiere.placeSegments(f.ppro,0,[{path:'a.wav',seconds:0,end:10}],{id:'p/s',duration:30},slot);
  return {...f,project,sequence,place,slot};
}
test('导入素材已成功但旧素材箱失效，重找后只导入一次',async()=>{
  const {project,place,writes,files}=recoveryFixture();
  const original=project.importFiles;let imports=0;
  project.importFiles=paths=>{imports++;original(paths);throw stale();};
  assert.equal((await place()).placed,1);
  assert.equal(imports,1);assert.equal(files.length,1);assert.equal(writes.length,1);
});
test('编辑器失效时重新获取，尚未提交的动作可安全重试',async()=>{
  const {ppro,place,writes}=recoveryFixture();
  const get=ppro.SequenceEditor.getEditor;let calls=0;
  ppro.SequenceEditor.getEditor=()=>++calls===1?{createOverwriteItemAction(){throw stale();}}:get();
  const result=await place();
  assert.equal(result.placed,1);assert.equal(calls,2);assert.equal(writes.length,1);
});
for (const phase of ['写入后','裁短后','回读时']) test(phase+'句柄失效，不重复写入',async()=>{
  const {project,place,writes,clips}=recoveryFixture();
  const tx=project.executeTransaction;let calls=0;
  project.executeTransaction=cb=>{
    tx(cb);calls++;
    if ((phase==='写入后' && calls===1) || (phase==='裁短后' && calls===2)) throw stale();
    if (phase==='回读时' && calls===1) {
      const original=clips[0].getProjectItem;
      clips[0].getProjectItem=()=>{clips[0].getProjectItem=original;throw stale();};
    }
    return true;
  };
  const result=await place();
  assert.equal(result.placed,1);assert.equal(calls,2);assert.equal(clips[0].end,10);
  assert.equal(writes.length,1);
});
test('提交结果不明确并且回读为空，禁止盲目重复写入',async()=>{
  const {project,place}=recoveryFixture();let submits=0;
  project.executeTransaction=cb=>{cb({addAction(){submits++;}});throw stale();};
  const result=await place();
  assert.equal(submits,1);assert.equal(result.placed,0);
  assert.match(result.failed[0].message,/停止自动重写/);
});
for (const change of ['切换序列','轨道占用','轨道改名']) test('重试期间'+change+'立即停止',async()=>{
  const {ppro,sequence,place,writes}=recoveryFixture();
  const track=sequence.getAudioTrack();
  ppro.SequenceEditor.getEditor=()=>{
    if(change==='切换序列')sequence.guid='other';
    if(change==='轨道占用')track.getTrackItems=type=>type==='transition'?[{}]:[];
    if(change==='轨道改名')track.name='DX';
    throw stale();
  };
  const result=await place();
  assert.equal(result.placed,0);assert.equal(writes.length,0);
  assert.match(result.failed[0].message,/序列已变化|转场|音乐轨已变化/);
});
test('持续失效限制重试次数，锁轨错误不重试',async()=>{
  for (const invalid of [true,false]){
    const {project,place,writes}=recoveryFixture();let calls=0;
    project.executeTransaction=()=>{calls++;if(invalid)throw stale();return false;};
    const result=await place();
    assert.equal(result.placed,0);assert.equal(writes.length,0);
    assert.equal(calls,invalid?3:1);
  }
});
test('同一音源不同起点分别定位裁短',async()=>{
  const {ppro,clips}=fixture();
  const result=await premiere.placeSegments(ppro,0,[{path:'a.wav',seconds:0},{path:'a.wav',seconds:10}]);
  assert.equal(result.placed,2);
  assert.deepEqual(clips.map(c=>c.end),[10,30]);
});

test('按钮都是自绘的：PR 会把自带 button 画成灰胶囊',()=>{
  const read=n=>readFileSync(new URL('../'+n,import.meta.url),'utf8');
  assert.ok(!/<button/.test(read('app.html')));
  assert.ok(!/createElement\('button'\)|\.disabled = [^!]/.test(read('panel.js')));
  assert.ok(!/(^|[ ,])button[.:, {]/m.test(read('style.css').replace(/\/\*[\s\S]*?\*\//g,'')));
  for(const m of read('app.html').matchAll(/role="button"[^>]*>/g)) assert.match(m[0],/class="btn/);
});

test('带圆角的规则里没有渐变：PR 的渐变不跟圆角走',()=>{
  const css=readFileSync(new URL('../style.css',import.meta.url),'utf8');
  const bad=[...css.matchAll(/[^{}]+\{[^}]*\}/g)].map(m=>m[0]).filter(r=>/gradient\(/.test(r)&&(/border-radius/.test(r)||/\.btn/.test(r)));
  assert.deepEqual(bad,[]);
});
