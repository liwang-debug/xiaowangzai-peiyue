import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const html=readFileSync('library/rust-src/src/ui.html','utf8'), panel=readFileSync('panel.js','utf8');
const nodes={}, $=k=>nodes[k]??={style:{},dataset:{},value:'',append(x){this.has=x}};
const ctx=vm.createContext({$,esc:String});
vm.runInContext(html.slice(html.indexOf('const FLEET_FIELDS='),html.indexOf('async function refreshFleet')),ctx);
const r={id:'abcd123456789',at:99999,bridge:true,chrome:true,ffmpeg:true,pr:'26.5.3',panel:'1.5.47',backend:'2.6.10',active:true};
const d={now:100000,read:99999,sent:99999,enabled:true,admin:true,id:r.id,rows:[r]};
test('管理员分开显示兼容提示和故障',()=>{
 ctx.renderFleet(d);
 assert.equal($('nav-fleet-item').style.display,'');assert.equal($('view-settings').has,undefined);
 assert.match($('fleet-list').innerHTML,/素材箱/);assert.match($('fleet-count').textContent,/异常 0/);
 ctx.renderFleet({...d,admin:false,rows:[]});assert.equal($('fleet-admin').hidden,true);
 // 其他电脑没有设备监控入口，上报开关挪到设置页
 assert.equal($('nav-fleet-item').style.display,'none');assert.equal($('view-settings').has,$('fleet-card'));
});
test('失联、恢复和异常过滤',()=>{
 const err={...r,preview:2,preview_at:99988,import_at:99999};
 ctx.renderFleet({...d,rows:[r,err,{...r,at:99800}]});
 assert.match($('fleet-count').textContent,/在线 2 · 异常 1 · 失联 1/);
 assert.match($('fleet-list').innerHTML,/音源无数据.*导入时间线失败/);
 const ok={...err,played:true,imported:true};
 assert.equal(ctx.fleetRow(ok,d.now).rank,0);
 vm.runInContext("fleetPick='todo'",ctx);ctx.renderFleet({...d,rows:[ok]});
 assert.match($('fleet-list').innerHTML,/无设备/);
 vm.runInContext("fleetPick=''",ctx);
});
test('共享读写异常和暂停',()=>{
 ctx.renderFleet({...d,error:true,readError:true});assert.match($('fleet-msg').textContent,/写入权限/);assert.match($('fleet-read').textContent,/上次快照/);
 ctx.renderFleet({...d,enabled:false});assert.match($('fleet-msg').textContent,/暂停/);
});
test('面板只传版本与预定义导入结果',()=>{
 const paths=[],c=vm.createContext({host:{version:'26.5.3'},__bundle:{version:'1.5.47'},libraryServer:{_get:async path=>paths.push(path)}});
 vm.runInContext(panel.slice(panel.indexOf('function reportPanel()'),panel.indexOf('setInterval(reportPanel')),c);
 c.reportPanel('error');c.reportPanel('done');c.reportPanel('private');
 assert.deepEqual(paths.map(p=>p.split('26.5.3')[1]),['','&placement=error','&placement=done','']);
});
const tags=(x,newest)=>[...ctx.fleetRow({...r,...x},d.now,newest).tags];
test('桥接没开不算异常，没响应才算；旧版后台照旧判断',()=>{
 const row=x=>ctx.fleetRow({...r,...x},d.now);
 assert.equal(row({bridge:false,bridge_state:2}).rank,0);assert.match(row({bridge:false,bridge_state:2}).notes[0],/没开/);
 assert.equal(row({bridge:false,bridge_state:3}).rank,0);
 assert.equal(row({bridge:false,bridge_state:4}).rank,2);assert.equal(row({bridge:false}).rank,2);
});
test('每个问题都能单独筛出来',()=>{
 assert.deepEqual(tags({preview:2,preview_at:99990}),['plugin']);assert.deepEqual(tags({ffmpeg:false}),['server']);
 assert.deepEqual(tags({bridge:false,bridge_state:4}),['link']);assert.deepEqual(tags({expired:true}),['login']);
 assert.deepEqual(tags({suno:2}),['login']);assert.deepEqual(tags({pr:'25.5.0'}),['pr']);assert.deepEqual(tags({pr:'25.6.0'}),[]);
 assert.deepEqual(tags({}, {panel:'1.5.76',backend:'2.6.10'}),['old']);
});
test('服务器上已发布的版本更高时，全部电脑都没更新也看得出来',()=>{
 ctx.renderFleet({...d,released:{panel:'1.5.76',backend:'2.6.23'}});
 assert.match($('fleet-chips').innerHTML,/需要更新 1/);assert.match($('fleet-list').innerHTML,/插件不是最新（1\.5\.76）/);
});
test('正常退出不算失联，也不进提醒数',()=>{
 ctx.renderFleet({...d,rows:[{...r,at:90000,closed:true}]});
 assert.match($('fleet-count').textContent,/在线 0 · 异常 0 · 失联 0 · 已退出 1/);assert.equal($('nav-fleet').textContent,'正常');
});
test('展开后有身份、时间和故障记录',()=>{
 vm.runInContext("fleetOpen='"+r.id+"'",ctx);
 ctx.renderFleet({...d,rows:[{...r,name:'剪辑一号',user:'小王',host:'PC-01',os:'Windows 11 Pro',build:'24H2 · 26100.1',first:90000,ok_at:99000,bridge_state:1,bridge_ver:'1.0.0',log:[[98000,3,0],[99000,2,1]]}]});
 const h=$('fleet-list').innerHTML;
 for(const t of ['剪辑一号','本机','小王','PC-01','Windows 11 Pro','首次注册','最近正常运行','正常 · 1.0.0','桥接没有响应'])assert.ok(h.includes(t),t);
 assert.ok(h.indexOf('目标时间已有素材')<h.indexOf('桥接没有响应'),'新的排前面');
 vm.runInContext("fleetOpen=''",ctx);
});
