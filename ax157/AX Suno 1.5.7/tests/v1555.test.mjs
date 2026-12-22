import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const panel=readFileSync(new URL('../panel.js',import.meta.url),'utf8'), page=readFileSync(new URL('../app.html',import.meta.url),'utf8');
const body=panel.slice(panel.indexOf('function warmVersions('),panel.indexOf('function warmPairs('));
function run(plainMode,shelf){
  const sent=[];
  new Function('BARS','warmStates','takePaths','libraryServer','plainMode',body+`;warmVersions([{id:'a',duration:9,completed:true}],${shelf});`)(200,new Map(),new Map(),{player:async(a,b)=>{sent.push([a,b]);return {ready:false};}},plainMode);
  return sent;
}
test('原速直听时预载也用直听，点播放不用重连；推荐歌不扫波形',()=>{
  assert.deepEqual(run(true,true),[['warm',{id:'a',length:9,pending:false,quick:true,plain:true}]]);
  assert.deepEqual(run(false,false),[['warm',{id:'a',length:9,pending:false}]]);
});
test('没登录试听时有提示和登录按钮，默认隐藏',()=>{
  assert.match(page,/id="listen-login"[^>]*display:none/);
  assert.match(page,/id="listen-login-go"/);
  assert.match(panel,/player\('login',\{\}\)/);
  assert.match(panel,/result\.guest\?'flex':'none'/);
});
