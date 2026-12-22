import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Suno} from '../lib/suno.js';

const id = '12345678-1234-1234-1234-123456789abc';
const url = 'https://cdn1.suno.ai/test.mp3';
const mp3 = new Uint8Array(512);
mp3.set([73,68,51]);
function setup(item, data = mp3) {
  const calls = [], urls = [];
  const suno = new Suno({fetch: async u => {
    urls.push(u);
    return {ok:true,arrayBuffer:async()=>data.buffer};
  }});
  suno.mcp.call = async method => {
    calls.push(method);
    return method === 'audio-wait' ? {clips:[item]} : item;
  };
  return {suno,calls,urls};
}
test('生成结果的播放地址仅在内存，试听不调用下载', async()=>{
  const {suno,calls,urls}=setup({id,status:'complete',audio_url:url});
  const clips=await suno.wait([id]);
  assert.ok(!JSON.stringify(clips).includes(url));
  assert.deepEqual(await suno.preview(id),mp3);
  assert.deepEqual(calls,['audio-wait']);
  assert.deepEqual(urls,[url]);
});
test('查回同一首后尝试播放器地址，拒绝外部地址', async()=>{
  const {suno,calls,urls}=setup({id,audio_url:'https://suno.ai.example.org/a.mp3'});
  await suno.preview(id);
  assert.deepEqual(calls,['audio-retrieve']);
  assert.deepEqual(urls,['https://cdn1.suno.ai/'+id+'.mp3']);
});
test('歌曲不匹配或编号非法不加载媒体',async()=>{
  const {suno,urls}=setup({id:'other',audio_url:url});
  await assert.rejects(suno.preview(id));
  await assert.rejects(suno.preview('../a'));
  assert.equal(urls.length,0);
});
test('无效音频不触发正式下载',async()=>{
  const {suno,calls}=setup({id,audio_url:url},new Uint8Array(512));
  await assert.rejects(suno.preview(id));
  assert.deepEqual(calls,['audio-retrieve']);
});
const src=readFileSync(new URL('../panel.js',import.meta.url),'utf8');
function panel(dep) {
  const functions=src.slice(src.indexOf('const previews ='),src.indexOf('async function followSound('))+
    src.slice(src.indexOf('function finalAudio('),src.indexOf('async function sourceWav('));
  return new Function(...Object.keys(dep),functions+';return {loadTake,finalAudio}')( ...Object.values(dep));
}
function fixture(){
  const clip={id,completed:true}, calls=[];
  const dep={job:{key:'EP',clips:[clip]},batchFolder:null,takeState:new Map(),takePaths:new Map(),
    renderTakes(){},saveJob(){},friendly:String,BARS:3,
    fs:{getTemporaryFolder:async()=>({})},suno:{preview:async()=>{calls.push('preview');return mp3}},
    writeBytes:async(_,name)=>name,libraryServer:{player:async()=>({peaks:[1,2,3]})},
    sourceWav:async()=>{calls.push('final');return {folder:{getEntry:async()=>({nativePath:'final.wav'})}}}};
  return {dep,clip,calls};
}
test('无保存目录也能试听，两次点击共用缓存，下载与落轨复用正式请求',async()=>{
  const {dep,clip,calls}=fixture();
  const p=panel(dep);
  const paths=await Promise.all([p.loadTake(clip),p.loadTake(clip)]);
  assert.deepEqual(paths,['ax-preview-'+id+'.mp3','ax-preview-'+id+'.mp3']);
  assert.deepEqual(clip.peaks,[1,2,3]);
  assert.deepEqual(calls,['preview']);
  await Promise.all([p.finalAudio(id),p.finalAudio(id)]);
  assert.equal(await p.loadTake(clip),'final.wav');
  assert.deepEqual(calls,['preview','final']);
});
test('已保存的正式文件可离线试听',async()=>{
  const {dep,clip,calls}=fixture();
  clip.peaks=[1];
  dep.batchFolder={getEntry:async()=>({nativePath:'existing.wav'})};
  dep.exists=async()=>true;
  assert.equal(await panel(dep).loadTake(clip),'existing.wav');
  assert.deepEqual(calls,[]);
});
test('试听失败可重试，不会回退到桥接录制',async()=>{
  const {dep,clip,calls}=fixture();
  const p=panel(dep), read=dep.suno.preview;
  dep.suno.preview=async()=>{throw new Error('offline')};
  await assert.rejects(p.loadTake(clip));
  assert.deepEqual(calls,[]);
  dep.suno.preview=read;
  await p.loadTake(clip);
  assert.deepEqual(calls,['preview']);
});

