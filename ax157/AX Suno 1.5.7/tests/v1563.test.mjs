import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import premiere from '../lib/premiere.js';
const panel=readFileSync(new URL('../panel.js',import.meta.url),'utf8').replaceAll('\r\n','\n');
// tracks: [[轨道名, [[文件, 起, 止], …]], …]
function pr(list) {
  const ppro={Constants:{TrackItemType:{CLIP:'c',TRANSITION:'t'}},ClipProjectItem:{cast:i=>i}};
  const made=list.map(([name,clips=[]])=>({name,getTrackItems:k=>k==='c'?clips.map(([path,a,b])=>({
    getProjectItem:()=>({getMediaFilePath:()=>path}),getStartTime:()=>({seconds:a}),getEndTime:()=>({seconds:b})})):[]}));
  return [ppro,{getAudioTrackCount:()=>made.length,getAudioTrack:i=>made[i]}];
}
const read=(list,kept)=>premiere.tracks(...pr(list),kept);
const pick=(c,w)=>{const r=premiere.pickMusicTrack(c,w);return r && [r.choice.name,r.blocked.length];};
// 用户截图里的布局：MX 1–3 都有素材，只有混响轨是空的
const real=[['DX 1',[['d.wav',0,90]]],['SFX REVERB',[['s.wav',18,22]]],['MX 1',[['a.wav',0,17],['b.wav',85,99]]],['MX 2',[['c.wav',17,39],['d.wav',70,87]]],['MX 3',[['e.wav',37,72]]],['MX REVERB']];
test('空的混响轨不会被当成音乐轨，音乐轨按 1、2、3 排',async()=>{
  const c=await read(real);
  assert.deepEqual(c.filter(x=>x.music).map(x=>x.name),['MX 1（A3）','MX 2（A4）','MX 3（A5）']);
  assert.equal(c.at(-1).name,'MX REVERB（A6）');assert.equal(c.at(-1).role,'aux');
  assert.ok(!c.some(x=>/DX|SFX/.test(x.name)));
});
test('按要放的时间段挑空着的音乐轨，都占了也不选混响轨',async()=>{
  const c=await read(real);
  assert.deepEqual(pick(c,[{start:40,end:60}]),['MX 1（A3）',0]);
  assert.deepEqual(pick(c,[{start:0,end:16}]),['MX 2（A4）',0]);
  assert.deepEqual(pick(c,[{start:10,end:30}]),['MX 3（A5）',0]);
  assert.equal(pick(c,[{start:0,end:100}])[1],1);
});
test('轨道没起名时看素材名；全认不出就不乱选',async()=>{
  const c=await read([['音频 1',[['说话.wav',0,9]]],['音频 2',[['D:/x/歌名 (1a2b3c4d).wav',0,9]]],['音频 3']]);
  assert.deepEqual(c.map(x=>[x.name,x.role]),[['音频 2（A2）','mx'],['音频 3（A3）','empty']]);
  assert.equal(pick(await read([['音频 1'],['MX SUB']]),[{start:0,end:9}]),null);
});
test('已经放过的同一首认得出来，继续用那条轨',async()=>{
  const kept={1:[{path:'D:\\x\\Song.mp3',seconds:0,end:20,id:'one'}]};
  const c=await read([['MX 1'],['MX 2',[['D:\\x\\Song.mp3',0,20]]]],kept);
  assert.deepEqual(pick(c,[{start:0,end:20,id:'one'}]),['MX 2（A2）',0]);
  assert.deepEqual(pick(c,[{start:0,end:20,id:'two'}]),['MX 1（A1）',0]);
  const other=await read([['MX 1'],['MX 2',[['D:/x/MX-Suno-k-1-one-99.wav',0,20]]]]);
  assert.deepEqual(pick(other,[{start:0,end:20,id:'one'}]),['MX 2（A2）',0]);
});
test('读不到时间的素材按占满算，不冒险',async()=>{
  assert.deepEqual(pick(await read([['MX 1',[['a.wav',NaN,NaN]]],['MX 2']]),[{start:50,end:60}]),['MX 2（A2）',0]);
});
// 真实运行面板里的选轨代码
function ui(list) {
  const nodes={},env={busy:false,sequence:'ep',list,job:{sequence:'ep',parts:[{n:1,start:0,end:16},{n:2,start:40,end:60}],clips:[]},picked:[]};
  const byId=id=>nodes[id]??={value:'',textContent:''};
  const code=panel.slice(panel.indexOf('let trackSequence,'),panel.indexOf('const SRT_HINT = '));
  const api=new Function('env','byId','setOptions','readSequence','tracks','pickMusicTrack',`
    let trackLabels=new Map(),pieces=[],ppro={};const episode={get id(){return env.sequence;},duration:100},job=env.job,selectedTakes=()=>env.picked;
    ${code.replaceAll(/\bbusy\b/g,'env.busy')}
    return {showTracks,aimTrack,followTrack,manual:v=>{trackManual=v;}};`)(env,byId,
    (select,options,empty)=>{const o=options.length?options:[{value:''}];select.options=o;if(!o.some(x=>x.value===select.value))select.value=o[0].value;},
    async()=>({id:env.sequence,sequence:null}),async()=>read(env.list),premiere.pickMusicTrack);
  return {env,nodes,...api};
}
test('面板：自动选轨、逐首换轨、手动选择不被改、换集重新识别',async()=>{
  const u=ui(real);
  await u.showTracks();
  assert.equal(u.nodes.track.value,'3');                       // 两段都空的只有 MX 2
  assert.match(u.nodes['track-note'].textContent,/MX 1（A3）、MX 2（A4）、MX 3（A5）.*已选 MX 2.*不放音乐：MX REVERB/);
  assert.equal(u.aimTrack([{id:'x',part:2}]),'2');
  u.nodes.track.value='4';u.manual(true);await u.showTracks();u.followTrack();
  assert.equal(u.nodes.track.value,'4');assert.equal(u.aimTrack([{id:'x',part:1}]),'4');
  assert.match(u.nodes['track-note'].textContent,/手动/);
  u.env.sequence='ep2';u.env.list=[['BGM'],['MX REVERB']];await u.showTracks();
  assert.equal(u.nodes.track.value,'0');
  u.env.sequence='ep3';u.env.list=[['音频 1']];await u.showTracks();
  assert.equal(u.nodes.track.value,'');assert.match(u.nodes['track-note'].textContent,/没认出/);
});
test('处理中刷新界面不换轨',async()=>{
  const u=ui(real);await u.showTracks();u.nodes.track.value='2';u.env.busy=true;u.followTrack();
  assert.equal(u.nodes.track.value,'2');u.env.busy=false;u.followTrack();assert.equal(u.nodes.track.value,'3');
});
test('旧进度里自动记下的混响轨不恢复，只恢复手动选的',()=>{
  assert.match(panel,/restored && saved\.state\.trackManual && trackLabels\.has/);
});
