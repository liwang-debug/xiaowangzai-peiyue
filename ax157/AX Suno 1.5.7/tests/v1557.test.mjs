import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const src=readFileSync(new URL('../panel.js',import.meta.url),'utf8');
const cut=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));
function sim(job){
  const handlers={},notes=[],nodes={};
  const dep={job,busy:false,sound:null,stopSound(){},saveJob(){},refresh(){},notice:t=>notes.push(t),jobKey:String,localStorage:{removeItem(){}},
    byId:id=>nodes[id]??={style:{}},on:(id,f)=>handlers[id]=f,episode:{name:'E'},pieces:[]};
  const api=new Function(...Object.keys(dep),cut('const goneFrom','// 只拖已有本地')+cut('const byPart','// 现在的分段')+cut('function dropFromResults','// 歌曲库的歌走')+cut('function visibleResult','function refresh(')+
    ';return {dropFromResults,showRemoved,takeName,visibleResult}')(...Object.values(dep));
  const names=()=>job.clips.filter(c=>!c.lib).map((c,i)=>takeName(c,i+1)), takeName=api.takeName;
  return {...api,handlers,notes,nodes,names};
}
const clip=(id,part,more)=>({id,part,title:'T',completed:true,...more});
test('移除生成的版本：剩下的编号不变，再生成的接着往后排，恢复后回到原位',async()=>{
  const job={status:'ready',picks:{1:'a'},clips:[clip('a',1),clip('b',1),clip('c',2)]},s=sim(job);
  s.dropFromResults(job.clips[0]);
  assert.deepEqual(job.clips.map(c=>c.id),['b','c']);assert.deepEqual(job.picks,{});
  assert.deepEqual(s.names().slice(0,1),['T · 版本 2']);
  s.showRemoved();assert.equal(s.nodes['removed-takes'].style.display,'flex');assert.match(s.nodes['removed-text'].textContent,/已移除 1 首.*版本 1/);
  job.clips.splice(1,0,clip('n',1));assert.equal(s.takeName(job.clips[1],2),'T · 版本 3');
  await s.handlers['removed-restore']();
  assert.deepEqual(job.clips.map(c=>c.id+(c.v||'')),['a1','b2','n3','c']);assert.equal(job.removed.length,0);
});
test('歌曲库的歌移除后不进恢复列表；选了别的版本时仍看得到',()=>{
  const job={status:'ready',picks:{1:'a'},clips:[clip('a',1),clip('x',1),clip('l',1,{lib:true})]},s=sim(job);
  assert.deepEqual(job.clips.map(s.visibleResult),[true,false,true]);
  s.dropFromResults(job.clips[2]);assert.equal(job.removed,undefined);assert.equal(job.clips.length,2);
});
test('加入候选不在配乐方案里插卡片，已加入的点了跳到候选页',()=>{
  assert.match(cut('function renderMade()','// 新任务每段'),/if \(!clip\.lib && \(/);
  assert.match(cut('function renderShelf()','let regrouped'),/if \(added\) \{ showTake\(song\.id\)/);
});
test('推荐时只预载的歌，进候选后重新申请扫波形，之后不重复',()=>{
  const sent=[],states=new Map();
  const warm=new Function('BARS','warmStates','takePaths','libraryServer',cut('function warmVersions(','function warmPairs(')+';return warmVersions')(200,states,new Map(),{player:async(a,b)=>{sent.push(Boolean(b.quick));return {};}});
  const c={id:'q',completed:true,lib:true,waveOnly:true};
  warm([{id:'q',completed:true}],true);warm([c]);warm([c]);assert.deepEqual(sent,[true,false]);
});
