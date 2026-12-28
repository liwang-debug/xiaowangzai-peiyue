// Mac 版：面板不去启动或更换后台，只告诉人怎么打开；Windows 走原来的路
import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';
const panel=readFileSync('panel.js','utf8');
const cut=(a,b)=>{const i=panel.indexOf(a),j=panel.indexOf(b,i);assert.ok(i>=0&&j>i,a);return panel.slice(i,j);};
const line=panel.match(/const ON_MAC = .*;/)[0];
const onMac=req=>new Function('require',line+'return ON_MAC')(req);
test('认得出 Mac，认不出时当 Windows',()=>{
  assert.equal(onMac(()=>({platform:()=>'darwin'})),true);
  assert.equal(onMac(()=>({platform:()=>'win32'})),false);assert.equal(onMac(()=>({platform:()=>'win10'})),false);
  assert.equal(onMac(()=>{throw Error('没有')}),false);
});
test('Mac 上不写启动脚本，也不换后台',async()=>{
  let touched=0;const fs={getDataFolder:async()=>{touched++;}};
  const open=new Function('ON_MAC','libraryServer','fs',cut('async function openBackend','const backendAction')+';return openBackend')(true,{health:async()=>null},fs);
  await assert.rejects(open(),/应用程序/);assert.equal(touched,0);
  const swap=new Function('ON_MAC','hotSourceFolder',cut('async function newerBackend','async function replaceBackend')+';return {newerBackend,updateBackend}')(true,async()=>{touched++;});
  assert.equal(await swap.newerBackend({}),null);await assert.rejects(swap.updateBackend(),/Mac 安装包/);assert.equal(touched,0);
});
