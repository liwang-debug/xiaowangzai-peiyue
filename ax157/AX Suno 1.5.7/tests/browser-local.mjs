import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';

// 用面板实际 HTML 和局部事件代码，在独立浏览器配置中模拟 UXP 以外的交互。
const src = readFileSync('panel.js','utf8');
function part(a,b) {
  const start = src.indexOf(a), end = src.indexOf(b,start);
  if (start < 0 || end < 0) throw Error(a);
  return src.slice(start,end);
}
const html = readFileSync('app.html','utf8') + '<script>' + [
  "const byId=id=>document.getElementById(id), textOf=id=>byId(id).value ?? '', on=(id,fn)=>byId(id).onclick=fn, clock=String, notice=()=>{}, useSeason=()=>false, chosen=()=>undefined, backend={online:false};",
  part('function asButton(','// ---------- 滚动') .split('\nlet ')[0].split('\nconst ')[0],
  part('function part(tag','// 文字框跟着'),
  part('const placeText =','const readBackendUrl'),
  part('function syncLocalButtons()', '// 递归扫描'),
  part('function renderSegments()', 'async function libraryTracksForFilter'),
  part('function renderFilter()', 'async function analyzeForLocal'),
  part('function renderMatches()', "on('local-match'"),
  part("on('local-place'", '// ---------- 导航'),
  `
  const check=(ok,name)=>{if(!ok) throw Error(name)};
  const button=byId('local-place'), track=byId('local-track');
  track.add(new Option('A1','0'));track.add(new Option('A2','1'));track.value='0';
  const match={stem:'test',seconds:0,labels:[],reasons:[],score:8};
  clearLocalMatches(); check(button.disabled,'初始禁用');let hits=0;const probe=()=>hits++;button.addEventListener('click',probe);button.click();check(!hits,'停用时点不动');turnOff(button,false);button.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));check(hits===1,'回车能按');button.removeEventListener('click',probe);clearLocalMatches();
  localMatches=[match]; renderMatches();check(!button.disabled,'匹配启用');
  button.click();check(localConfirm,'第一次确认');
  track.value='1';track.dispatchEvent(new Event('change'));check(!localConfirm,'换轨撤销');
  button.click();localMatches=[match];renderMatches();check(!localConfirm,'换曲撤销');
  localCues=[{}];localSegments=[{}];button.click();
  byId('local-script').dispatchEvent(new Event('input'));
  check(button.disabled && !localConfirm && !localCues.length && !localSegments.length && !byId('local-list').children.length,'改剧本清空');
  document.title='AX_BROWSER_OK';
  `
].join('\n') + '</script>';
const dir = resolve('../../dist/qa');
mkdirSync(dir,{recursive:true});
const file=resolve(dir,'local.html');
writeFileSync(file,html);
const run=spawnSync(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ['--headless','--disable-gpu','--no-first-run','--disable-background-networking','--disable-extensions','--user-data-dir='+resolve(dir,'profile'), '--dump-dom',pathToFileURL(file).href],
  {encoding:'utf8',timeout:25000,windowsHide:true});
if (!run.stdout?.includes('<title>AX_BROWSER_OK</title>')) throw run.error || Error(run.stderr.slice(-1200));
console.log('AX_BROWSER_OK');
