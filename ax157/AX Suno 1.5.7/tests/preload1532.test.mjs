import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const src=readFileSync(new URL('../panel.js',import.meta.url),'utf8');
function sim(clips) {
 const job={clips,status:'generating'},calls=[],items=[],takeNodes=clips.map(c=>({id:c.id,note:{}}));
 const deps={BARS:200,plainMode:false,job,PIECES:[1,2,3],takePaths:new Map(),takeState:new Map(),sound:null,takeNodes,setInterval(){},
 libraryServer:{player:async(action,opt)=>{if(action==='warm-status')return {items};calls.push({action,...opt});return {ready:false}}}};
 const code=src.slice(src.indexOf('const warmStates ='),src.indexOf('function renderTakes()'));
 return {...new Function(...Object.keys(deps),code+';return {warmVersions,warmPairs,checkWarm,warmStates}')( ...Object.values(deps)),calls,job,items,takeNodes};
}
test('生成刚返回两个编号就并发预加载，完成时确认，不随重绘重复发送',async()=>{
 const s=sim([{id:'A'},{id:'B'}]);
 s.warmVersions(s.job.clips);s.warmPairs();s.warmPairs();
 assert.deepEqual(s.calls.map(c=>[c.action,c.id,c.pending]),[['warm','A',true],['warm','B',true]]);
 s.job.clips[0].completed=true;s.warmPairs();
 assert.equal(s.calls.length,3);assert.equal(s.calls[2].pending,false);
 assert.match(src,/await suno\.generate\([^;]+;\s*warmVersions/g);
});
test('每一段只预载最新两版，排除曲库、失败与旧候选',()=>{
 const s=sim([{part:1,id:'old'},{part:1,id:'A'},{part:1,id:'B'},{part:1,id:'bad',failed:true},{part:2,id:'lib',lib:true},{part:2,id:'C'},{part:2,id:'D'}]);
 s.warmPairs();assert.deepEqual(s.calls.map(c=>c.id),['A','B','C','D']);
});
test('两版状态独立，切换未就绪与就绪提示',async()=>{
 const s=sim([{id:'A'},{id:'B'}]);s.warmPairs();
 s.items.push({id:'A',ready:true},{id:'B',ready:false});
 await s.checkWarm();assert.match(s.takeNodes[0].note.textContent,/可试听/);assert.match(s.takeNodes[1].note.textContent,/预加载中/);
 s.items[1].ready=true;await s.checkWarm();assert.match(s.takeNodes[1].note.textContent,/可试听/);
});
