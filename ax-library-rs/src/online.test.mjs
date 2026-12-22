// 在独立的模拟页面运行实际注入脚本，无网络、登录、文件或音频输出。
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {existsSync,readFileSync} from 'node:fs';
const src = readFileSync(new URL('./online.js', import.meta.url),'utf8');

function page() {
  const reports = [], listeners = {};
  let time=1000;
  const win = {ipc:{postMessage:v=>reports.push(JSON.parse(v))}};
  win.top=win;
  const audio = {
    tagName:'AUDIO', currentSrc:'blob:untrusted', paused:true, readyState:0,
    duration:NaN, currentTime:0, buffered:{length:0},
    addEventListener(name,fn){ listeners[name]=fn; },
    pause(){this.paused=true;}, play(){this.paused=false;return Promise.resolve();}
  };
  const p = {reports, audio, clicks:0, button:true, pauseIcon:false, players:[audio],
    tick(revision=1,paused=false,priming=false){
      if(!audio.paused && audio.readyState>=2) audio.currentTime+=0.08;
      win.__axTick(revision,0,paused,priming,priming,0,true);
      time+=80;
    },
    run(ms){for(let i=0;i<ms;i+=80)this.tick();},
    fail(code,target=audio){target.error={code,message:'private-detail'};listeners.capture({target});},
    ready(){Object.assign(audio,{paused:false,readyState:4,duration:20});}
  };
  const play={textContent:'Play',click(){p.clicks++;p.onClick?.();}};
  const document={readyState:'complete',
    addEventListener(name,fn,capture){if(name==='error' && capture)listeners.capture=fn;},
    querySelectorAll(q){return q==='audio'?p.players:p.button?[play]:[];},
    querySelector(){return p.pauseIcon?{}:null;}
  };
  const context={window:win,document,Date:{now:()=>time},clearTimeout};
  p.setNavigation=()=>{context.performance={getEntriesByType:()=>[{domInteractive:1000}],now:()=>time};};
  vm.runInNewContext(src,context);
  return p;
}

test('临时地址没有数据时补点一次，绝不循环点击',()=>{
  const p=page();p.run(3900);assert.equal(p.clicks,1);
  p.run(42000);assert.equal(p.clicks,2);
  assert.equal(p.reports.at(-1).stage,'no_data');
  assert.ok(!p.reports.some(r=>'position' in r));
  assert.ok(!JSON.stringify(p.reports).includes('untrusted'));
});
test('第一次点击时同步出现的媒体错误使用当前命令，丢弃错误原文',()=>{
  for(const [code,stage] of [[2,'network'],[3,'decode'],[4,'unsupported']]){
    const p=page();p.players=[];
    p.onClick=()=>p.fail(code);
    for(let i=0;i<8;i++)p.tick(7);
    const error=p.reports.find(r=>r.error);
    assert.equal(error.stage,stage);assert.equal(error.revision,7);
    assert.ok(!JSON.stringify(p.reports).includes('private-detail'));
  }
});
test('区分无播放按钮、无音源、无数据。暂停按钮不会被误点',()=>{
  const p=page();p.button=false;p.run(500);
  assert.equal(p.reports.at(-1).stage,'button');
  p.button=true;p.audio.currentSrc='';p.run(1000);
  assert.equal(p.reports.at(-1).stage,'source');
  p.pauseIcon=true;p.audio.currentSrc='blob:untrusted';p.run(9000);
  assert.equal(p.reports.at(-1).stage,'no_data');assert.equal(p.clicks,1);
});
test('正常播放持续上报，不重复点击，忽略其他媒体错误',()=>{
  const p=page();p.onClick=()=>p.ready();p.run(5500);
  assert.equal(p.clicks,1);assert.ok(p.reports.at(-1).position>4);
  p.fail(3,{tagName:'AUDIO'});p.fail(1);
  assert.ok(!p.reports.some(r=>r.error));
  p.tick(2,true);p.fail(2);assert.ok(!p.reports.some(r=>r.error));
});
test('补点后恢复播放，不再重试',()=>{
  const p=page();p.onClick=()=>{if(p.clicks===2)p.ready();};p.run(12000);
  assert.equal(p.clicks,2);assert.ok(p.reports.at(-1).position>5);
});
test('预载开始即捕获失败，未就绪时不上报成功',()=>{
  const p=page();p.onClick=()=>p.fail(2);
  for(let i=0;i<8;i++)p.tick(0,true,true);
  assert.ok(p.reports.some(r=>r.error&&r.revision===0));
  assert.ok(!p.reports.some(r=>r.primed));
});

test('面板显示重连阶段，兼容旧后台，正常起播后清除提示',async()=>{
  const panel=[ '../../ax157/AX Suno 1.5.7/panel.js','../../../panel.js'].map(p=>new URL(p,import.meta.url)).filter(existsSync).map(p=>readFileSync(p,'utf8'))[0];
  const follow=panel.slice(panel.indexOf('async function followSound()'),panel.indexOf('let plainMode='));
  const notes=panel.slice(panel.indexOf('function showWarmNotes()'),panel.indexOf('setInterval(checkWarm,'));
  const note={}, sound={id:'A',online:true,on:true,buffering:true};
  const status={playing:true,buffering:true,position:0,length:20};
  const env={sound,takeNodes:[{id:'A',note}],warmStates:new Map(),takeState:new Map(),takePaths:new Map(),
    plainMode:false,soundTimer:0,clearTimeout(){},setTimeout(){},rememberSound(){},notice(){},
    libraryServer:{player:async()=>status}};
  const poll=vm.runInNewContext(follow+notes+';const showSound=showWarmNotes;followSound',env);
  await poll();assert.equal(note.textContent,'缓冲中…');
  Object.assign(status,{stage:'已有音源但没有音频数据',reconnected:true,clicks:2});
  await poll();assert.match(note.textContent,/自动重连.*没有音频数据/);
  status.buffering=false;status.position=1;await poll();
  assert.equal(note.textContent,'正在试听');
  sound.on=false;
  env.warmStates.set('A',{state:'failed',stage:'音频解码失败'});
  vm.runInNewContext('showWarmNotes()',env);
  assert.match(note.textContent,/音频解码失败/);
});
test('忽略辅助音频，等待主播放器初始化',()=>{
  const p=page();
  p.players.push({duration:0.1,paused:true,readyState:4,currentSrc:'data:sample',tagName:'AUDIO'});
  p.setNavigation();
  p.run(6000);assert.equal(p.clicks,0);
  p.run(1200);assert.equal(p.clicks,1);
  assert.equal(p.reports.at(-1).stage,'no_data');
  p.fail(4,p.players[1]);assert.ok(!p.reports.some(r=>r.error));
});
test('网页切换音源后继续播放，持续不可用时明确报错',()=>{
  for(const recovered of [true,false]){
    const p=page();p.audio.currentSrc='https://example.invalid/public';
    p.onClick=()=>p.fail(4);
    p.run(700);assert.equal(p.reports.at(-1).stage,'switching');
    if(recovered){p.audio.error=null;p.ready();p.pauseIcon=true;p.button=false;}
    p.run(1800);
    assert.equal(p.reports.some(r=>r.error),!recovered);
    if(recovered)assert.ok(p.reports.at(-1).position>0);
    else assert.ok(p.reports.some(r=>r.error&&r.stage==='unsupported'));
  }
});
test('补点时按钮消失仍能接管迟到的歌曲',()=>{
  const p=page();p.run(4350);p.button=false;p.run(400);p.ready();p.run(900);
  assert.ok(p.reports.at(-1).position>0);
});
