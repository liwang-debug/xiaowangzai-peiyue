import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const html=readFileSync('library/rust-src/src/ui.html','utf8'), panel=readFileSync('panel.js','utf8');
const nodes={}, $=k=>nodes[k]??={style:{},append(x){this.has=x}};
const ctx=vm.createContext({$,esc:String});
vm.runInContext(html.slice(html.indexOf('function fleetRow('),html.indexOf('async function refreshFleet')),ctx);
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
 $('fleet-filter').checked=true;ctx.renderFleet({...d,rows:[ok]});
 assert.match($('fleet-list').innerHTML,/无设备/);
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
