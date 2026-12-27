import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const src=readFileSync(new URL('../panel.js',import.meta.url),'utf8').replaceAll('\r','');
const part=(a,b)=>{const i=src.indexOf(a),j=src.indexOf(b,i);assert.ok(i>=0&&j>i);return src.slice(i,j)};
function run(code,deps){return new Function(...Object.keys(deps),code)(...Object.values(deps))}
function fixture(){
  const fields={},local=new Map(),disk=new Map();
  const byId=id=>fields[id]??={style:{},value:''};
  const episode={id:'P/A',duration:65};
  const deps={episode,byId,textOf:id=>byId(id).value,chosen:()=>undefined,season:null,
    cueMarks:{},pieces:[{start:0,end:65,prompt:'draft'}],srtText:'',autoSrt:false,trackManual:false,
    job:{sequence:'P/A',clips:[{id:'take2'}],picks:{1:'take2'}},fitJob:()=>{},
    setOptions(){},showScript:v=>byId('synopsis').value=v,
    localStorage:{setItem:(k,v)=>local.set(k,v),getItem:k=>local.get(k)},
    fs:{getDataFolder:async()=>({createFile:async k=>({write:v=>disk.set(k,v)}),getEntry:async k=>({read:()=>disk.get(k)})})},
    storage:{formats:{utf8:'utf8'}}};
  const start=()=>run(part('const wholeJob =','// 整套方案合不合格')+';'+part('let draftReady =',"on('save-progress'")+';draftReady=true;return {persistDraft,readDraft,applyDraft,snapshot};',deps);
  return {byId,episode,local,disk,deps,start};
}
test('手动保存后重开从文件恢复分段、选择和未生成的文字',async()=>{
 const {start,byId,episode,local,deps}=fixture();
 byId('prompt').value='unsent';byId('prompt-mode').value='whole';
 await start().persistDraft(true);
 local.clear();byId('prompt').value='';deps.job=undefined;deps.pieces=[];
 const reopened=start();
 assert.equal(reopened.applyDraft(await reopened.readDraft(episode.id),episode),true);
 assert.equal(reopened.snapshot().job.picks[1],'take2');
 assert.equal(reopened.snapshot().pieces[0].prompt,'draft');
 assert.equal(byId('prompt').value,'unsent');
 assert.equal(byId('prompt-mode').value,'whole');
});
test('改动立即缓存，自动写文件，不跨工程或序列',async()=>{
 const {start,local,disk,byId}=fixture();const p=start();
 byId('brief').value='one';p.persistDraft();
 byId('brief').value='two';p.persistDraft();
 assert.equal((await p.readDraft('P/A')).state.brief,'two');
 assert.equal(await p.readDraft('P/B'),undefined);
 assert.equal(await p.readDraft('Q/A'),undefined);
 await new Promise(r=>setTimeout(r,550));
 assert.equal(disk.size,1);local.clear();
 assert.equal((await p.readDraft('P/A')).state.brief,'two');
});
test('写文件失败不显示保存成功',async()=>{
 const {start,byId,deps}=fixture();
 deps.fs.getDataFolder=async()=>{throw Error()};
 await start().persistDraft(true);
 assert.match(byId('save-info').textContent,/仅存入本机缓存/);
});
test('热更新上报实际加载版本',()=>{
 let route;
 run(part('function reportPanel()', 'setInterval(reportPanel'),{globalThis:{__bundle:{version:'1.5.30'}},libraryServer:{_get:async path=>{route=path}}});
 assert.equal(route,'/health?panelVersion=1.5.30');
});
test('分析按步骤显示，异常停止计时且不报完成',()=>{
 const {byId}=fixture();let timer=false;
 const stage=run(part('let analysisTimer;', "on('analyze'")+'return analysisStage',{byId,setInterval:()=>timer=true,clearInterval:()=>timer=false});
 stage(2,'分析剧情');assert.equal(timer,true);assert.match(byId('analysis-label').textContent,/第 2\/4 步/);
 stage(4,'此步未完成',true);assert.equal(timer,false);assert.equal(byId('analysis-fill').style.width,'75%');
 stage(4,'分析完成',true);assert.equal(byId('analysis-fill').style.width,'100%');
});
test('点击卡片直接发在线播放指令，不需要文件也不调用下载',async()=>{
 const calls=[];
 const play=run(part('async function playTake(', 'async function toggleTake(')+'return playTake',{
  clearPreviewRetry(){},plainMode:false,warmStates:new Map(),playRequest:0,lastTake:null,job:{},takePaths:new Map(),batchFolder:null,sound:null,takeState:new Map(),
  renderTakes(){},showSound(){},notice(){},followSound(){},friendly:String,
  libraryServer:{player:async (action,opt)=>{calls.push([action,opt]);return {playing:true,buffering:true}}}});
 await play({id:'test',duration:64},.5);
 assert.deepEqual(calls,[['stream',{id:'test',at:32,length:64}]]);
 assert.ok(!src.includes('setTimeout(prepareTakes'));
});
