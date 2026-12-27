import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,mkdirSync,writeFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {inflateSync} from 'node:zlib';
import {spawnSync} from 'node:child_process';
import wav from '../lib/wav.js';
import image from '../lib/waveImage.js';
const read=f=>readFileSync(new URL('../'+f,import.meta.url),'utf8').replaceAll('\r\n','\n');
const panel=read('panel.js');
const slice=(a,b)=>{const i=panel.indexOf(a),j=panel.indexOf(b,i);assert.ok(i>=0&&j>i,a);return panel.slice(i,j);};
function tone(seconds,rate=8000){
  const n=seconds*rate,out=new Uint8Array(44+n*4),v=new DataView(out.buffer),put=(at,t)=>[...t].forEach((c,i)=>out[at+i]=c.charCodeAt(0));
  put(0,'RIFF');v.setUint32(4,36+n*4,true);put(8,'WAVEfmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,2,true);v.setUint32(24,rate,true);
  v.setUint32(28,rate*4,true);v.setUint16(32,4,true);v.setUint16(34,16,true);put(36,'data');v.setUint32(40,n*4,true);
  for(let i=0;i<n;i++)for(const c of [0,2])v.setInt16(44+i*4+c,1000+Math.floor(i/rate)*1000,true);   // 第几秒就是几千
  return out;
}
test('选段：时间准、音量不变、两头渐变、原文件不动',()=>{
  const src=tone(10),copy=src.slice(),{audio,duration}=wav.cutWav(src,2,5.5);
  assert.equal(duration,3.5);assert.deepEqual(src,copy);
  const info=wav.inspectWav(audio),v=new DataView(audio.buffer);
  assert.equal(info.frames,28000);
  const at=s=>v.getInt16(info.data.start+Math.round(s*8000)*4,true);
  assert.equal(at(0),0);assert.equal(at(.5),3000);assert.equal(at(1.5),4000);assert.equal(at(3.2),6000);assert.ok(Math.abs(v.getInt16(info.data.start+27999*4,true))<200);
  assert.throws(()=>wav.cutWav(src,3,3.05),/太短/);assert.equal(wav.cutWav(src,8,99).duration,2);
});
test('波形图是有效 PNG，高低和数据一致',()=>{
  const w=300,h=40,bytes=Buffer.from(image.waveImage(Array.from({length:200},(_,i)=>i<100?0:1),w,h,[1,2,3]).split(',')[1],'base64');
  const at=bytes.indexOf('IDAT'),raw=inflateSync(bytes.subarray(at+4,at+4+bytes.readUInt32BE(at-4))),stride=Math.ceil(w/8)+1;
  assert.equal(raw.length,stride*h);
  const tall=x=>{let n=0;for(let y=0;y<h;y++)if(raw[y*stride+1+(x>>3)]&(128>>(x&7)))n++;return n;};
  assert.equal(tall(30),2);assert.equal(tall(270),40);assert.equal(tall(272),0);
});
function region(){
  const notes=[],env={sound:{id:'a',at:12,length:60,end:50},regions:new Map(),queued:[]};
  const mark=new Function('env','notice','showSound','queueCut',`const {regions}=env;let sound=env.sound;${slice('function markRegion','document.addEventListener(')};return markRegion`)(env,(m)=>notes.push(m),()=>{},id=>env.queued.push(id));
  return {env,notes,mark};
}
test('I/O 打点：先入后出、反着打、没播放时提示',()=>{
  const {env,notes,mark}=region(),item={id:'a'};
  mark(item,'i');assert.deepEqual(env.regions.get('a'),{start:.2,end:1});assert.equal(env.sound.end,undefined);
  env.sound.at=30;mark(item,'o');assert.deepEqual(env.regions.get('a'),{start:.2,end:.5});
  env.sound.at=6;mark(item,'o');assert.deepEqual(env.regions.get('a'),{start:0,end:.1});
  env.sound.at=0;mark(item,'o');assert.match(notes.at(-1),/太短/);
  mark({id:'b'},'i');assert.match(notes.at(-1),/先播放/);assert.equal(env.regions.has('b'),false);
});
test('选段文件：没用过就覆盖，用过的不动，MP3 说明原因',async()=>{
  const files=new Map([['歌 (12345678).wav',tone(10)]]);
  const env={regions:new Map(),files};
  const api=new Function('env','musicFolder','readBytes','writeBytes','exists','inspectWav','cutWav','fileName','paintLibrary',
    `const {regions}=env,ownFiles=new Set();${slice('const tooOld =','// ---------- 序列与任务 ----------')};${slice('const cuts = new Map();','let cutTimer;')};return {makeCut,cutReady}`)(env,async()=>({}),async(_,n)=>files.get(n),async(_,n,b)=>{files.set(n,b);return 'D:\\x\\'+n;},
    async(_,n)=>files.has(n),wav.inspectWav,wav.cutWav,(s,k)=>`歌 (12345678).${k}`,()=>{});
  const item={id:'a',local:'D:\\x\\歌 (12345678).wav'};
  env.regions.set('a',{start:.1,end:.5});
  const one=await api.makeCut(item);assert.equal(one.name,'歌 选段1 (12345678).wav');assert.equal(one.duration,4);assert.equal(api.cutReady('a'),one);
  env.regions.set('a',{start:.2,end:.5});assert.equal(api.cutReady('a'),null);
  const two=await api.makeCut(item);assert.equal(two.name,one.name);assert.equal(two.duration,3);
  two.used=true;env.regions.set('a',{start:.3,end:.5});
  assert.equal((await api.makeCut(item)).name,'歌 选段2 (12345678).wav');assert.equal(files.size,3);
  await assert.rejects(api.makeCut({id:'a',local:'D:\\x\\歌 (12345678).mp3'}).then(()=>{env.regions.set('a',{start:0,end:.5});return api.makeCut({id:'a',local:'D:\\x\\歌 (12345678).mp3'});}),/WAV/);
  const name=new Function(slice('const CUT_NAME','const LIB_TALL')+';return CUT_NAME')();
  assert.ok(name.test(one.name));assert.ok(!name.test('歌 (12345678).wav'));
});
test('歌曲库波形：边扫边补，扫完存下来，重开还在',()=>{
  const disk={},make=()=>new Function('localStorage','BARS','two','job','warmStates',`const libAsked=new Set(['a']);let libVersion=0;${slice('const WAVE_STORE','function visibleRows')};return {noteLibWave,libWave,libAsked}`)(
    {getItem:k=>disk[k]??null,setItem:(k,v)=>{disk[k]=v;}},4,n=>String(n).padStart(2,'0'),{clips:[{id:'c',peaks:[1,2,3,4]}]},new Map());
  let u=make();
  u.noteLibWave('a',[5,0,0,0]);u.noteLibWave('a',[0,9,0,0]);assert.deepEqual(u.libWave('a').peaks,[5,9,0,0]);assert.ok(u.libAsked.has('a'));assert.equal(disk['ax-lib-waves'],undefined);
  u.noteLibWave('a',[5,9,7,100],false,true);assert.ok(!u.libAsked.has('a'));
  assert.deepEqual(u.libWave('c').peaks,[1,2,3,4]);
  u=make();assert.deepEqual(u.libWave('a').peaks,[5,9,7,99]);assert.equal(u.libWave('a').local,false);assert.equal(u.libWave('c').local,true);
});
test('改了插件权限，外壳版本一起加',()=>{
  const m=JSON.parse(read('manifest.json')),b=JSON.parse(read('bundle.json'));
  assert.deepEqual(m.requiredPermissions.launchProcess.extensions,['.cmd']);
  assert.equal(b.shell,22);assert.match(read('boot.js'),/const SHELL = 22;/);assert.ok(b.modules.includes('lib/waveImage.js'));
});
const launcher=new Function(slice('function backendLauncher','async function openBackend')+';return backendLauncher')();
test('启动脚本：记住的位置优先，没有就用安装位置，怪路径不写进去',()=>{
  assert.doesNotMatch(launcher('C:\\a" & del x & ".exe'),/del x/);assert.doesNotMatch(launcher('%TEMP%\\a.exe'),/TEMP/);
  const probe=process.env.AX_PROBE_EXE;if(!probe)return;
  const dir=mkdtempSync(join(tmpdir(),'ax64-')),home=join(dir,'AX-Suno-Premiere','Backend'),known=join(dir,'程序 (旧)','后台');
  mkdirSync(home,{recursive:true});mkdirSync(known,{recursive:true});
  for(const d of [home,known])writeFileSync(join(d,'AX测试后台.exe'),readFileSync(probe));
  const go=(exe)=>{const f=join(dir,'open-backend.cmd');writeFileSync(f,launcher(exe));spawnSync('cmd.exe',['/c',f],{env:{...process.env,LOCALAPPDATA:dir},timeout:15000});};
  const seen=(d)=>{for(let i=0;i<40;i++){if(existsSync(join(d,'ran.txt')))return true;Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);}return false;};
  try{
    go(join(known,'AX测试后台.exe'));assert.ok(seen(known));assert.ok(!existsSync(join(home,'ran.txt')));
    go('Z:\\没有\\AX.exe');assert.ok(seen(home));
  }finally{try{rmSync(dir,{recursive:true,force:true});}catch{}}
});
test('后台没开时按钮是「打开」，打开后自动连上；PR 拒绝时说清楚',async()=>{
  for(const refuse of [false,true]){
    let up=false,wrote='',opened='';const notes=[],nodes={},store={'ax-backend-exe':'D:\\后台\\AX曲库后台.exe'};
    const deps={Hot:{compare:()=>0},byId:id=>nodes[id]??={style:{}},localStorage:{getItem:k=>store[k]},notice:m=>notes.push(m),showConnection:async()=>{},setTimeout:f=>f(),
      libraryServer:{health:async()=>up?{version:'2.6.19-rust'}:null},checkBackend:async()=>{notes.push('连上');},updateBackend:()=>{},
      fs:{getDataFolder:async()=>({createFile:async n=>({nativePath:'C:\\d\\'+n,write:async t=>{wrote=t;}})})},shell:{openPath:async p=>{opened=p;if(refuse)return 'denied';up=true;return '';}}};
    const api=new Function(...Object.keys(deps),slice("const NEED_BACKEND",'// 更新文件夹里比正在运行的后台')+';return {show:showBackendVersion,go:backendAction}')(...Object.values(deps));
    api.show();assert.equal(nodes['backend-banner-go'].textContent,'打开后台');assert.equal(nodes['backend-banner'].style.display,'flex');
    if(refuse)await assert.rejects(api.go(),/denied.*双击桌面/);else{await api.go();assert.deepEqual(notes.slice(-2),['连上','曲库后台已打开。']);}
    assert.match(wrote,/D:\\后台\\AX曲库后台\.exe/);assert.equal(opened,'C:\\d\\open-backend.cmd');
  }
});
