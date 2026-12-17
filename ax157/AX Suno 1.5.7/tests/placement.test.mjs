import test from 'node:test';
import assert from 'node:assert/strict';
import premiere from '../lib/premiere.js';

const plan = [{path:'b.wav', seconds:10}, {path:'a.wav', seconds:0}];
function fixture(occupied = '', afterImport = false) {
  const writes = [], files = [];
  const bin = {name:'EP', getItems:()=>files};
  const root = {getItems:()=>[{name:'04 音乐', getItems:()=>[bin]}]};
  const track = {getTrackItems:type=>type === occupied && (!afterImport || files.length) ? [{}] : []};
  const sequence = {guid:'s', name:'EP', getEndTime:()=>({seconds:30}), getAudioTrackCount:()=>1, getAudioTrack:()=>track};
  const project = {
    guid:'p', getActiveSequence:()=>sequence, getRootItem:()=>root,
    importFiles(paths) {
      for (const name of paths) files.push({name, getMediaFilePath:()=>name});
      return true;
    },
    executeTransaction(cb) { cb({addAction:a=>writes.push(a)}); return true; },
  };
  const ppro = {
    Project:{getActiveProject:()=>project}, Constants:{TrackItemType:{CLIP:'clip',TRANSITION:'transition'}},
    ClipProjectItem:{cast:item=>item}, TickTime:{createWithSeconds:t=>t},
    SequenceEditor:{getEditor:()=>({createOverwriteItemAction:(item,t,v,a)=>[item.name,t,a]})},
  };
  return {ppro, writes, files};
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
  assert.deepEqual(writes,[['a.wav',0,0],['b.wav',10,0]]);
});
