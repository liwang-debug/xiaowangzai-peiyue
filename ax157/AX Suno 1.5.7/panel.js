// AX Suno 配乐：Premiere 原生 UXP 面板。不需要 Node、启动窗口或连接码。
const ppro = require('premierepro');
const { entrypoints, host, shell, storage } = require('uxp');
const { Suno } = require('./lib/suno.js');
const { hostOf } = require('./lib/util.js');
const { conformWav, cutWav, inspectWav } = require('./lib/wav.js');
const { waveImage } = require('./lib/waveImage.js');
const { Bridge } = require('./lib/bridge.js');
const bridge = new Bridge({ fetch });
const { Batch, MAX_BATCH, parseIds, fileName } = require('./lib/batch.js');
const { clock, makePrompt, piecePrompts, srtTimes } = require('./lib/score.js');
const { bridgeEstimate, bridgeEstimateText } = require('./lib/estimate.js');
const { analyzeEpisode, srtLines } = require('./lib/analyze.js');
const { fitSpeech } = require('./lib/speech.js');
const { writeSunoPrompts, writeUpmPlans } = require('./lib/sunoPrompt.js');
const { hasVoice } = require('./lib/musicSkill.js');
const { TERMS: UPM_TERMS, upmUrl, upmMoods } = require('./lib/upm.js');
const { splitSeason, episodeOfName, carryOver, sameShow } = require('./lib/season.js');
const { scriptRows, cueRows, placeCues, putCue, readTime, stamp, textLines } = require('./lib/tree.js');
const { timelineMark, timelineMusic, readSequence, readCut, tracks, playScore, importToEpisode, placeOnTrack, placeSegments, placeAtPlayhead, placeRange, clipsOnTimeline, pickMusicTrack, checkMusicSlot } = require('./lib/premiere.js');
const {
  MAX_TRACKS, MOODS, MOOD_BY_ID, isAudio, baseName, makeTrack, mergeTags,
  parseCues, cueFromPlan, matchCues, serialize, deserialize, libraryStats,
  tag: tagText, KIND_LABEL, scriptSegments, analyzeScript, musicCues, tagCounts, songFit, pickSongs, songKeys,
} = require('./lib/localLibrary.js');
const { LibraryClient, DEFAULT_BASE } = require('./lib/libraryClient.js');
const Hot = require('./lib/hot.js');

const fs = storage.localFileSystem;
const binary = storage.formats.binary;
const byId = (id) => document.getElementById(id);

// ---------- 按钮：PR 自带的 button 不接受底色和字体，画出来全是灰胶囊，所以用 div 自己画 ----------
function asButton(node) {
  node.setAttribute('role', 'button');
  node.setAttribute('tabindex', '0');
  // 要最先登记：停用时后面登记的点击都收不到
  node.addEventListener('click', (event) => {
    if (node.getAttribute('aria-disabled') === 'true') { event.stopImmediatePropagation(); event.preventDefault(); }
  });
  return node;
}
function turnOff(node, off) {
  node.disabled = !!off;
  node.setAttribute('aria-disabled', off ? 'true' : 'false');
  // 用类名换颜色：PR 里透明度不一定生效，停用的按钮看着还像能点
  if (off) node.classList.add('off'); else node.classList.remove('off');
}
for (const node of document.querySelectorAll('.btn')) {
  asButton(node);
  if (node.getAttribute('aria-disabled') === 'true') turnOff(node, true);
}
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  if (event.target?.getAttribute?.('role') !== 'button') return;
  event.preventDefault();
  event.target.click();
});
// Premiere 里空的文字框读出来是 null（浏览器里是空文字），读文字一律走这里
const textOf = (id) => byId(id).value ?? '';
const canDragToTimeline = Number.parseInt(host?.version, 10) >= 27;

const suno = new Suno({ fetch: (...args) => fetch(...args), backend: () => libraryServer });
// ---------- 状态 ----------
let episode;
let job;            // { key, sequence, duration, prompt, clips: [{id,title,duration,completed,failed}] }
let dialogue = [];
let srtText = '';   // 原始 SRT，给剧情分析用
let autoSrt = false; // srtText 是从 ScriptSync 来的，不是手动载入的
let speech;          // ScriptSync 的结果 { inner, extra }
let busy = false;
let view = 'score';
let lastView = view;
let confirmed = '';     // 上一次点「生成」时确认的内容
let confirmTimer;
let trackLabels = new Map();
let pollTimer;

function showView(next) {
  view = next;
  if (next !== 'settings') lastView = next;
  for (const name of ['score', 'results', 'batch', 'local', 'settings']) {
    byId('page-' + name).style.display = name === next ? 'block' : 'none';
    if (name !== 'settings') byId('view-' + name).className = name === next ? 'btn tab active' : 'btn tab';
  }
  // 设置页打开时按钮变成「完成」并高亮，再点回到上一个标签页
  byId('view-settings').textContent = next === 'settings' ? '完成' : '设置';
  byId('view-settings').className = next === 'settings' ? 'btn quiet active' : 'btn quiet';
  byId('season').style.display = ['score', 'local'].includes(next) ? 'block' : 'none';
  byId('workspace').scrollTop = 0;
}

function notice(message, error = false) {
  byId('notice').className = error ? 'notice error' : 'notice';
  byId('notice').textContent = message;
}

function setOptions(select, options, placeholder) {
  const selected = select.value;
  while (select.firstChild) select.removeChild(select.firstChild);
  if (!options.length) options = [{ value: '', label: placeholder }];
  for (const option of options) {
    const element = document.createElement('option');
    element.value = option.value;
    element.textContent = option.label;
    select.appendChild(element);
  }
  const value = options.some((option) => option.value === selected) ? selected : options[0].value;
  select.setAttribute('value', value);
  if (select.value !== value) select.value = value;
}

function friendly(error) {
  const message = error?.message ?? String(error);
  if (/no longer valid/i.test(message)) return 'Premiere 里的工程对象刚被改动过、已失效。请点右上「刷新」再试一次；已下载的文件不会丢。';
  return message;
}

// ---------- 滚动：UXP 自带的滚轮步子太小，在它的基础上再多走一段 ----------
let scrolledAt = 0;   // 滚动中先不量尺寸、不重画动画，免得卡
const scrollingNow = () => Date.now() - scrolledAt < 300;
const SCROLL_BOXES = /(^|\s)(workspace|tree|episodes|song-list|preset-text|batch-list)(\s|$)/;
const SCROLL_EXTRA = 1.6;
function speedScroll(event) {
  if (!event.deltaY || event.ctrlKey) return;
  const down = event.deltaY > 0;
  for (let node = event.target; node; node = node.parentNode) {
    // 正在改字的输入框、下拉框自己滚
    if (/^(textarea|select)$/i.test(node.tagName || '')) return;
    if (!SCROLL_BOXES.test(String(node.className || ''))) continue;
    const room = node.scrollHeight - node.clientHeight;
    // 里面的小列表到头了，接着滚外面的整页
    if (room <= 1 || (down ? node.scrollTop >= room - 1 : node.scrollTop <= 0)) continue;
    scrolledAt = Date.now();
    const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? node.clientHeight : 1;
    const step = Math.max(-600, Math.min(600, event.deltaY * unit * SCROLL_EXTRA));
    node.scrollTop = Math.max(0, Math.min(room, node.scrollTop + step));
    return;
  }
}
document.addEventListener('wheel', speedScroll);

function on(id, callback) {
  const button = byId(id);
  button.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    // 处理中：被点的按钮高亮，其它按钮整体变暗，避免以为没点上
    button.classList.add('working');
    document.body.className = 'busy';
    // 刷新也放进 try：界面哪里出错都不能让按钮从此点不动
    try { refresh(); await callback(); } catch (error) { notice(friendly(error), true); } finally {
      busy = false;
      button.classList.remove('working');
      document.body.className = '';
      keepEpisode();
      refresh();
    }
  });
}

// Suno 在曲库后台登录
let sunoOnline = false;
const connectHint = () => (sunoOnline ? '还没登录 Suno。点「去后台登录」，登录后面板会自动连上。'
  : '曲库后台没打开（或版本太旧）。先打开「AX曲库后台」，在「Suno 桥接」页登录 Suno。');
let connectedNow = false;

async function showConnection() {
  const { connected, online } = await suno.auth.status();
  sunoOnline = online;
  // 后台重新登录或换了账号，旧的会话不能接着用
  if (connected !== connectedNow) suno.mcp.reset();
  connectedNow = connected;
  byId('connection').textContent = `Suno ${connected ? '已连接' : '未连接'}`;
  byId('connection').className = connected ? 'connection connected' : 'connection';
  return connected;
}

// ---------- 热更新：不关 PR 换界面和脚本（外壳 boot.js 负责启动时挑版本，做法同小旺仔导出） ----------
const hotFolderKey = 'ax-hot-folder';
// 这一版面板配套的后台版本。发版时 release_ax.py 会核对它和后台源码一致
const NEED_BACKEND = '2.6.26';
// Mac 上后台是「应用程序」里的 App，PR 不准插件直接打开，只能提示
const ON_MAC = (() => { try { return /^darwin/.test(require('os').platform()); } catch { return false; } })();
let backendReady;   // 检查到的后台更新包：再点一次才换
let backendSeen = '';
const plainVersion = (v) => String(v || '').replace(/-rust$/, '');
const backendOld = () => Boolean(backendSeen) && Hot.compare(backendSeen, NEED_BACKEND) < 0;

function showBackendVersion() {
  const old = backendOld();
  byId('backend-version').className = old ? 'description note warn' : 'description note';
  const closed = !backendSeen && !swapping;
  byId('backend-version').textContent = !backendSeen ? `曲库后台没打开。这版面板配套后台 ${NEED_BACKEND}。`
    : old ? `曲库后台 ${backendSeen}，配套版本是 ${NEED_BACKEND}，需要更新。` : `曲库后台 ${backendSeen}，版本配套。`;
  byId('backend-update').style.display = old || closed ? 'block' : 'none';
  if (!old) backendReady = undefined;
  if (!backendReady) byId('backend-update').textContent = closed ? '打开曲库后台' : '更新曲库后台';
  // 热更新只换面板，后台没跟上时在每一页顶部都提醒
  byId('backend-banner').style.display = old || closed ? 'flex' : 'none';
  byId('backend-banner-text').textContent = old ? `正在运行的曲库后台还是 ${backendSeen}，这版要配 ${NEED_BACKEND}。不更新的话，试听可能一直连不上。` : closed ? '曲库后台没打开。试听、分析和下载都要用它。' : '';
  byId('backend-banner-go').textContent = closed ? '打开后台' : backendReady ? '确认更新后台' : '更新后台';
}

// 后台退出后从面板重新打开：写一个小脚本交给系统运行（PR 只准插件打开 .cmd）
const backendExeKey = 'ax-backend-exe';
let swapping = false;   // 正在换后台，它会自己重开
function backendLauncher(exe) {
  const known = /^[a-z]:\\[^"%\r\n]*\.exe$/i.test(exe || '') ? [`if exist "${exe}" (start "" "${exe}" & exit /b 0)`] : [];
  return ['@echo off', 'chcp 65001 >nul', ...known,
    'for %%f in ("%LOCALAPPDATA%\\AX-Suno-Premiere\\Backend\\AX*.exe") do (start "" "%%f" & exit /b 0)', 'exit /b 1', ''].join('\r\n');
}
async function openBackend() {
  if (await libraryServer.health()) { await checkBackend(); notice('曲库后台已经打开了。'); return; }
  if (ON_MAC) throw new Error('请在「应用程序」里打开「AX曲库后台」，打开后这里会自动连上。');
  let exe = '';
  try { exe = localStorage.getItem(backendExeKey) || ''; } catch { /* 用默认安装位置 */ }
  const file = await (await fs.getDataFolder()).createFile('open-backend.cmd', { overwrite: true });
  await file.write(backendLauncher(exe));
  notice('正在打开曲库后台…如果弹出确认框，请点允许。');
  const manual = '请双击桌面上的「AX曲库后台」。';
  let bad = '';
  try { bad = await shell.openPath(file.nativePath, '打开 AX 曲库后台') || ''; } catch (error) { bad = error?.message || String(error); }
  if (bad) throw new Error(`PR 没有让插件打开后台（${bad}）。${manual}`);
  for (let i = 0; i < 25; i++) {
    await new Promise((done) => setTimeout(done, 1000));
    if (!await libraryServer.health()) continue;
    await checkBackend();
    await showConnection().catch(() => {});
    notice('曲库后台已打开。');
    return;
  }
  throw new Error(`后台 25 秒还没有打开。${manual}`);
}
const backendAction = () => (backendSeen ? updateBackend() : openBackend());

// 更新文件夹里比正在运行的后台更新的那个包
async function newerBackend(folder) {
  if (ON_MAC) return null;
  const top = Hot.pickBackend((await folder.getEntries()).filter((entry) => entry.isFile).map((entry) => entry.name))[0];
  return top && backendSeen && Hot.compare(top.version, backendSeen) > 0 ? top : null;
}

async function updateBackend() {
  if (ON_MAC) throw new Error(`Mac 版后台不能在这里更新。请退出后台，用新的 Mac 安装包把「AX曲库后台」拖进「应用程序」覆盖。`);
  const folder = await hotSourceFolder(false);
  if (!folder) return;
  const top = Hot.pickBackend((await folder.getEntries()).filter((entry) => entry.isFile).map((entry) => entry.name))[0];
  if (!top || Hot.compare(top.version, backendSeen) <= 0) throw new Error(`「${folder.nativePath}」里没有比 ${backendSeen} 新的「AX曲库后台-版本-Windows.zip」。`);
  if (backendReady !== top.name) {
    backendReady = top.name;
    showBackendVersion();
    byId('backend-update').textContent = `确认更新到 ${top.version}`;
    notice(`找到后台 ${top.version}（当前 ${backendSeen}）。再点一次更新：后台会自动重开，正在下载或试听的歌会中断，曲库和登录都保留。`);
    return;
  }
  backendReady = undefined;
  await replaceBackend(folder, top);
}

async function replaceBackend(folder, top) {
  const { nativePath } = await folder.getEntry(top.name);
  notice(`正在校验并更换后台 ${top.version}，请稍等…`);
  stopSound();
  swapping = true;
  try { await swapBackend(nativePath, top); } finally { swapping = false; showBackendVersion(); }
}
async function swapBackend(nativePath, top) {
  await libraryServer.update(nativePath);
  // 没起来时后台会自己换回旧版，所以要等够它的检查时间
  const from = backendSeen;
  for (const end = Date.now() + 75_000; Date.now() < end;) {
    await new Promise((done) => setTimeout(done, 1000));
    const v = plainVersion((await libraryServer.health())?.version);
    if (v === top.version) { await checkBackend(); notice(`曲库后台已更新到 ${top.version}。`); return; }
    if (v === from && end - Date.now() < 35_000) break;
  }
  await checkBackend();
  throw new Error(backendSeen ? `新后台没有启动成功，已换回 ${backendSeen}。` : '后台还没有重新打开，请手动打开「AX曲库后台」。');
}
let hotReady;   // 检查到的新版本：再点一次才安装

function showBundle() {
  const b = globalThis.__bundle;
  if (!b) return;
  byId('app-ver').textContent = `v${b.version}`;
  byId('app-ver').title = `插件版本 ${b.version}（${b.source === 'hot' ? '热更新' : '安装包'}）`;
  byId('hot-status').textContent = `当前 ${b.version}（${b.source === 'hot' ? '热更新' : '安装包自带'}）。把 AX-Suno-Premiere-版本号-hot.zip 放进更新文件夹，点下面按钮就能升级，不用关 PR。`;
  if (b.note) notice(b.note, true);
}

async function hotSourceFolder(pickNew) {
  const token = localStorage.getItem(hotFolderKey);
  if (token && !pickNew) {
    try { const folder = await fs.getEntryForPersistentToken(token); if (folder && folder.isFolder) return folder; } catch { /* 文件夹被移动后重新选择即可 */ }
  }
  notice('选放热更新包（*-hot.zip）的文件夹，只用选一次。');
  const folder = await fs.getFolder();
  if (!folder) return null;
  try { localStorage.setItem(hotFolderKey, await fs.createPersistentToken(folder)); } catch { /* 本次仍可用 */ }
  return folder;
}

async function hotList(folder) {
  byId('hot-folder-name').textContent = `更新文件夹：${folder.nativePath}`;
  return Hot.pickLatest((await folder.getEntries()).filter((entry) => entry.isFile).map((entry) => entry.name));
}

async function removeTree(entry) {
  if (entry.isFolder) for (const child of await entry.getEntries()) await removeTree(child);
  await entry.delete();
}

async function installHot(files) {
  const data = await fs.getDataFolder();
  const entries = await data.getEntries();
  const old = entries.find((entry) => entry.name === 'hot');
  if (old) await removeTree(old);
  const broken = entries.find((entry) => entry.name === 'hot-broken.json');
  if (broken) await broken.delete();
  const hot = await data.createFolder('hot');
  const manifest = files.find((file) => file.name === 'bundle.json');
  const put = async (file) => {
    const out = await hot.createFile(Hot.flatName(file.name), { overwrite: true });
    await out.write(file.data.buffer, { format: storage.formats.binary });
  };
  for (const file of files) if (file !== manifest) await put(file);
  await put(manifest);   // 清单最后写：中途断掉的话启动时读不到清单，会自动用安装包自带的版本
}

async function checkHotUpdate(pickNew) {
  const b = globalThis.__bundle;
  if (!b || !b.shell) throw new Error('现在装的是旧安装包，不支持热更新。请关 PR，用 Install-Windows.cmd 装一次 1.5.7 及以后的安装包。');
  let folder = await hotSourceFolder(pickNew);
  if (!folder) return;
  let list = await hotList(folder);
  if (!list.length && !pickNew) {
    notice(`「${folder.nativePath}」里没有 *-hot.zip，换一个更新文件夹。`);
    folder = await hotSourceFolder(true);
    if (!folder) return;
    list = await hotList(folder);
  }
  if (!list.length) throw new Error(`「${folder.nativePath}」里没有 *-hot.zip。`);
  const top = list[0];
  if (Hot.compare(top.version, b.version) <= 0) {
    hotReady = undefined;
    byId('hot-check').textContent = '检查热更新';
    notice(backendOld() ? `面板已经是最新 ${b.version}，但曲库后台还是 ${backendSeen}。点上方「更新后台」。`
      : `已经是最新：当前 ${b.version}，更新文件夹里最高 ${top.version}。`);
    return;
  }
  const entry = await folder.getEntry(top.name);
  const pack = Hot.checkBundle(Hot.readZip(await entry.read({ format: storage.formats.binary })), b.shell);
  if (pack.manifest.version !== top.version) throw new Error(`${top.name} 里的版本是 ${pack.manifest.version}，和文件名对不上，请重新打包。`);
  if (pack.needsShell) throw new Error(`${top.version} 改了插件外壳，不能热更新。请关掉 PR，用 ${top.version} 的安装包${ON_MAC ? '' : '（Install-Windows.cmd）'}重装。`);
  await checkBackend();
  const server = await newerBackend(folder);
  if (!hotReady || hotReady.version !== top.version) {
    hotReady = { version: top.version, files: pack.files, name: top.name };
    byId('hot-check').textContent = `更新到 ${top.version} 并重新加载`;
    notice(`找到 ${top.version}（当前 ${b.version}）。再点一次「更新到 ${top.version}」安装，面板会重新加载，不用关 PR。${server ? `曲库后台也会一起更新到 ${server.version}，正在下载或试听的歌会中断。` : ''}`);
    return;
  }
  // 后台先换。换不成会自动退回旧版，面板照常更新，重新加载后顶部会继续提醒
  if (server) try { await replaceBackend(folder, server); } catch (error) { notice(friendly(error), true); }
  await installHot(hotReady.files);
  notice(`已更新到 ${top.version}，正在重新加载面板…`);
  setTimeout(() => {
    try { location.reload(); } catch { notice(`已装好 ${top.version}。面板没能自动重新加载：关掉面板再打开，或下次启动 PR 时生效。`); }
  }, 300);
}

// ---------- 文件 ----------
async function selectMusicFolder() {
  const folder = await fs.getFolder();
  if (!folder) return null;
  batchFolder = folder;
  try { localStorage.setItem(folderPreference, await fs.createPersistentToken(folder)); } catch { /* 本次仍可用 */ }
  showFolderName(folder);
  return folder;
}
// 歌曲库保存位置
function showFolderName(folder) {
  byId('batch-folder-name').textContent = folder ? `${musicFormat.toUpperCase()} · ${folder.nativePath}` : '还没选保存位置。点「在后台修改」去选。';
}
// 保存位置和格式都在后台设置里改。后台没开或太旧时，沿用面板以前选过的位置
let musicManaged = false;
async function refreshMusic() {
  let set = await libraryServer.music();
  if (!set) return;
  if (!set.folder && batchFolder && !batchFolder.remote) {
    try { set = await libraryServer.adoptMusic(batchFolder.nativePath, musicFormat); } catch { return; /* 旧位置不在了，先不动 */ }
  }
  const changed = !musicManaged || set.format !== musicFormat || set.folder !== (batchFolder?.nativePath ?? '');
  musicManaged = true;
  if (!changed) return;
  musicFormat = set.format;
  if (!set.folder) batchFolder = undefined;
  else if (!batchFolder?.remote || batchFolder.nativePath !== set.folder) batchFolder = libraryServer.musicDir(set.folder);
  showFolderName(batchFolder);
  renderSongs();
}
async function musicFolder() {
  await refreshMusic();
  if (batchFolder) return batchFolder;
  if (!musicManaged) return selectMusicFolder();
  await libraryServer.openSettings().catch(() => {});
  throw new Error('还没选保存位置。请在曲库后台「设置与日志」的「歌曲下载」里选好，再点一次。');
}
async function restoreCachedMusic(folder, name, cache, cacheName = name) {
  let bytes;
  try {
    const data = await fs.getDataFolder();
    bytes = await readBytes(await data.getEntry(cache), cacheName);
  } catch { return null; }
  return bytes.length ? writeBytes(folder, name, bytes) : null;
}
async function exists(folder, name) {
  try { await folder.getEntry(name); return true; } catch { return false; }
}
const ownFiles = new Set();   // 面板自己写的文件，等下载时不能当成刚下好的
async function writeBytes(folder, name, bytes) {
  const file = await folder.createFile(name, { overwrite: true });
  ownFiles.add(file.nativePath);
  await file.write(bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), { format: binary });
  return file.nativePath;
}
async function readBytes(folder, name) {
  const file = await folder.getEntry(name);
  return new Uint8Array(await file.read({ format: binary }));
}

// ---------- 大 WAV 交给后台处理，面板不卡；后台太旧、没用后台的保存位置或格式特殊时，仍在面板里算 ----------
const tooOld = (error) => /没有这个操作|没有这个接口|不是能处理的 WAV/.test(error.message);
// { frames, sampleRate, size, bytes? }
async function wavShape(folder, name, bytes) {
  if (!bytes && folder.remote) try { return await folder.wavInfo(name); } catch (error) { if (!tooOld(error)) throw error; }
  const data = bytes ?? await readBytes(folder, name), { frames, sampleRate } = inspectWav(data);
  return { frames, sampleRate, size: data.length, bytes: data };
}
// talk 有值：压音量、对白处再压、首尾渐变；没有：只切 [from, from+frames]。from / frames 是采样数
async function renderWav(folder, name, shape, to, { from = 0, frames, talk }) {
  if (folder.remote) try {
    const made = await folder.render(talk ? 'conform' : 'cut', name, { to, size: shape.size, from, frames, ...(talk ? { talk } : {}) });
    if (!made.fallback) { ownFiles.add(made.path); return made.path; }
  } catch (error) { if (!tooOld(error)) throw error; }
  const bytes = shape.bytes ?? await readBytes(folder, name), rate = shape.sampleRate;
  const { audio } = talk ? conformWav(bytes, frames / rate, talk) : cutWav(bytes, from / rate, (from + frames) / rate);
  return writeBytes(folder, to, audio);
}

// ---------- 序列与任务 ----------
const jobKey = (sequence) => `ax-suno-job:${sequence}`;
const saveJob = () => { persistDraft(); try { if (job) localStorage.setItem(jobKey(job.sequence), JSON.stringify(job)); } catch { /* 只影响恢复 */ } };

// 只收起明确选择过的分段。默认高亮的第一版不算用户选择。
function visibleResult(clip) {
  if (clip.lib) return true;   // 歌曲库的歌只在候选页出现，不能因为选了别的版本就看不到
  const n=clip.part ?? 0;
  const id=job?.picks?.[n];
  return !id || clip.id===id || !job.clips.some(c=>(c.part ?? 0)===n && c.completed && c.id===id);
}
function refresh() {
  const descriptions = { generating: `Suno 正在生成…`, ready: '候选音乐已完成', error: '任务出错', library: '用歌曲库的歌，还没有生成新的' };
  const ready = (job?.clips ?? []).filter((clip) => clip.completed);
  const picks = partPicks();
  byId('job-status').textContent = job ? `${descriptions[job.status] ?? job.status}${job.message ? ` · ${job.message}` : ''}` : '暂无生成任务';
  turnOff(byId('preview'), busy || !ready.length);
  followTrack();
  const selected=selectedTakes();
  turnOff(byId('import'), busy || !selected.length || !byId('track').value);
  byId('import').textContent = selected.length ? '按时间顺序导入已选 '+selected.length+' 首' : '请先选好要用的版本';
  byId('part-picks').textContent = picks.length ? picks.map(({part,clip,version})=>{
    const chosen=clip && job.picks?.[part.n]===clip.id;
    return '第 '+part.n+' 首 · '+clock(part.start)+' · '+(chosen ? takeName(clip,version) : '未选');
  }).join('　') : '';
  // 标签上直接看到候选进度，不用切过去
  byId('view-results').textContent = job?.status === 'generating' ? '候选落轨 …' : ready.length ? `候选落轨 · ${ready.filter(visibleResult).length}` : '候选落轨';
  showRemoved();
  renderTakes();
  renderPieces();
  renderShelf();
  renderTree();
}

let trackSequence, trackChoices = [], trackManual = false, trackKey = '';
// 要放歌的时间段：选好版本的看那几首，没选的看分段，都没有就按整集
function trackWants(clips = selectedTakes()) {
  const whole = { start: 0, end: episode?.duration ?? 0 };
  if (clips.length) return clips.map((clip) => {
    const span = job?.parts ? job.parts.find((part) => part.n === clip.part) ?? whole : whole;
    return { ...span, id: clip.id, ...(clip.duration > span.end - span.start ? { reach: span.start + clip.duration + .5 } : {}) };
  });
  const parts = job?.parts?.length ? job.parts : pieces;
  return parts.length ? parts : [whole];
}
// 自动挑音乐轨。用户手动选过就不动；返回现在用的轨
function aimTrack(clips) {
  const select = byId('track');
  if (trackManual) return select.value;
  const wants = trackWants(clips), found = pickMusicTrack(trackChoices, wants);
  if (found) select.value = String(found.choice.index);
  showTrackNote(found, wants);
  return select.value;
}
function showTrackNote(found, wants) {
  const music = trackChoices.filter((item) => item.music), skipped = trackChoices.filter((item) => item.role === 'aux');
  const note = [];
  if (!music.length) note.push('没认出本集的音乐轨，请手动选一条，或在 PR 里把轨道改名为 MX 1。');
  else {
    note.push('认出音乐轨：' + music.map((item) => item.name).join('、') + '。');
    if (trackManual) note.push('现在用你手动选的轨。');
    else if (found?.blocked.length) note.push(wants.length > 1
      ? '有 ' + found.blocked.length + ' 段的位置在这条轨上已有素材，导入时会逐首换空着的音乐轨。'
      : '要放的位置已有素材，请先移开或在 PR 加一条 MX 轨。');
    else if (found) note.push('已选 ' + found.choice.name + '，要放的位置是空的。');
  }
  if (skipped.length) note.push('混响和子混音轨不放音乐：' + skipped.map((item) => item.name).join('、') + '。');
  byId('track-note').textContent = note.join('');
}
// 界面刷新时，选的版本或时间线变了才重新挑；处理中不换轨
function followTrack() {
  if (busy || !trackChoices.length || trackSequence !== episode?.id) return;
  const key = JSON.stringify([trackManual, trackWants().map(({ start, end, id }) => [start, end, id])]);
  if (key === trackKey) return;
  trackKey = key;
  if (trackManual) showTrackNote(null, []); else aimTrack();
}
async function showTracks() {
  const current=await readSequence(ppro);
  const choices = await tracks(ppro,current.sequence,job?.sequence===current.id ? job.placedMusic : undefined); // 每次重新取，编辑后旧序列对象会失效
  trackChoices = choices;
  trackLabels = new Map(choices.map((track) => [String(track.index), track.name]));
  const options = choices.map((track) => ({ value: String(track.index), label: track.name
    + (track.role === 'aux' ? ' · 混响或子混音轨' : track.others ? ' · 已有素材' : '') }));
  const main = options.slice();
  if (main.length && !choices.some((track) => track.music)) main.unshift({value:'',label:'请选择目标音乐轨'});
  const before = byId('track').value;
  setOptions(byId('track'), main, '没有可用的音乐轨，请在 PR 加一条');
  const switched = trackSequence !== current.id;
  // 换了集，或手动选的轨已经不在了：回到自动识别
  if (switched || (trackManual && !trackLabels.has(before))) trackManual = false;
  if (switched) byId('track').value = main[0]?.value ?? '';
  trackSequence=current.id;
  trackKey = '';
  if (switched) aimTrack();
  if (byId('local-track')) setOptions(byId('local-track'), options.filter((_,i)=>!choices[i].occupied), '没有空音轨，请在 PR 加一条');
}

const SRT_HINT = '载入对白 SRT 后，时间更准，落轨时对白处自动压低配乐。';
const SEASON_HINT = '载入整部剧本（Word / PDF / Final Draft / 文本），自动拆成每一集。切换时间线时按名字跳到对应的集。';
// 画面长度变了：超出画面的那几首并到最后一首里，已生成的歌都还在候选
function fitJob(duration) {
  if (Math.abs(job.duration - duration) <= 0.005) return;
  job.duration = duration;
  if (!job.parts) return;
  const parts = job.parts.filter((part, i) => !i || part.start < duration - 1);
  const last = parts[parts.length - 1];
  for (const gone of job.parts.slice(parts.length)) {
    if (gone.ids) last.ids = [...(last.ids ?? []), ...gone.ids];
    for (const clip of [...job.clips, ...(job.removed ?? [])]) if (clip.part === gone.n) { clip.part = last.n; delete clip.v; }
    if (job.picks) delete job.picks[gone.n];
  }
  for (const part of parts) part.end = Math.min(part.end, duration);
  last.end = duration;
  job.parts = parts;
}
// 只修剪了几秒：最后一首跟着画面收，不用重写提示词
function fitPieces(duration) {
  const last = pieces[pieces.length - 1];
  if (!last || Math.abs(last.end - duration) > 10 || duration - last.start < 15) return;
  pieces = pieces.map((piece) => (piece === last ? { ...piece, end: duration,
    ...(piece.upm ? { upm: { ...piece.upm, in: Math.min(piece.upm.in, duration - 1), out: Math.min(piece.upm.out, duration) } } : {}) } : piece));
}
// 用 ScriptSync 听出来的台词时间。手动载入过 SRT 就以 SRT 为准，只取镜头内的画面切换点
async function loadSpeech() {
  const owner = episode;
  if (!owner?.path) return;
  const data = await libraryServer.speech(owner.path, owner.guid);
  const cut = data?.found ? await readCut(ppro).catch(() => undefined) : undefined;
  if (episode?.id !== owner.id) return;
  const found = fitSpeech(data, cut, owner.duration);
  speech = found.state === 'ready' ? found : undefined;
  if (srtText && !autoSrt) return;
  autoSrt = Boolean(speech);
  srtText = speech?.srt ?? '';
  try { dialogue = srtText ? srtTimes(srtText, owner.duration) : []; } catch { dialogue = []; }
  byId('subtitles').textContent = speech ? `已用 ScriptSync 听到的台词时间：${speech.count} 条，不用再载入 SRT。`
    : found.state === 'stale' ? 'ScriptSync 的记录和现在的剪辑对不上：在 ScriptSync 里点一次「同步」，再回来点「刷新」。' : SRT_HINT;
}

// 每个工程和序列各存一份。输入立即写本机缓存，停笔后按顺序写 UXP 数据目录。
let draftReady = false, draftTimer, draftQueue = Promise.resolve(), draftLast = '', syncing;
const draftKey = id => 'ax-score-30:' + id;
const draftFile = id => 'score-' + id.replace(/[^a-z0-9_-]/gi,'_') + '.json';
function draftNote(prefix, time) {
  if (byId('save-progress').style) byId('save-progress').style.display = /重试|失败/.test(prefix) ? 'block' : 'none';
  byId('save-info').textContent = prefix + (time ? ' · ' + new Date(time).toLocaleTimeString() : '');
}
function snapshot() {
  return { id: episode.id, duration: episode.duration, book: season?.file, chapter: chosen()?.key,
    synopsis: textOf('synopsis'), brief: textOf('brief'), cues: textOf('cues'), prompt: textOf('prompt'),
    marks: cueMarks, pieces, mode: byId('prompt-mode').value, track: byId('track').value, trackManual,
    srt: autoSrt ? '' : srtText, job: job?.sequence === episode.id ? job : null };
}
function persistDraft(manual = false) {
  if (!episode || !draftReady) return;
  const state = snapshot(), json = JSON.stringify(state);
  if (!manual && json === draftLast) return;
  draftLast = json;
  const time = Date.now(), payload = JSON.stringify({ time, state });
  let local = false;
  try { localStorage.setItem(draftKey(state.id), payload); local = true; } catch { /* 仍写文件 */ }
  draftNote('正在保存');
  clearTimeout(draftTimer);
  const flush = () => {
    draftTimer = null;
    draftQueue = draftQueue.then(async () => {
      try {
        const folder = await fs.getDataFolder();
        const file = await folder.createFile(draftFile(state.id), { overwrite: true });
        await file.write(payload, { format: storage.formats.utf8 });
        if (episode?.id === state.id && json === draftLast) draftNote('已自动保存', time);
      } catch {
        if (episode?.id !== state.id || json !== draftLast) return;
        draftLast = '';
        draftNote(local ? '仅存入本机缓存，请重试保存' : '保存失败，请检查磁盘空间');
      }
    });
    return draftQueue;
  };
  if (manual) return flush();
  draftTimer = setTimeout(flush, 450);
}
async function readDraft(id) {
  const list = [];
  try { list.push(JSON.parse(localStorage.getItem(draftKey(id)))); } catch { /* 从文件恢复 */ }
  try {
    await draftQueue;
    const folder = await fs.getDataFolder();
    list.push(JSON.parse(await (await folder.getEntry(draftFile(id))).read({ format: storage.formats.utf8 })));
  } catch { /* 没有本地文件 */ }
  return list.filter(r => r?.state?.id === id && Number.isFinite(r.time) && Array.isArray(r.state.pieces)
    && (!r.state.job || (r.state.job.sequence === id && Array.isArray(r.state.job.clips))))
    .sort((a,b) => b.time - a.time)[0];
}
function applyDraft(record, current) {
  const s = record.state;
  if (s.book && season && (s.book !== season.file || (s.chapter && s.chapter !== chosen()?.key))) {
    draftNote('剧本或集数不同，未覆盖当前方案');
    return false;
  }
  showScript(s.synopsis ?? '');
  for (const id of ['brief','cues','prompt']) byId(id).value = s[id] ?? '';
  cueMarks = s.marks ?? {};
  pieces = s.pieces;
  if (s.srt) {
    srtText = s.srt;
    autoSrt = false;
    dialogue = srtTimes(srtText, current.duration);
    byId('subtitles').textContent = `已恢复手动字幕 · ${dialogue.length} 段对白`;
  }
  job = s.job ?? undefined;
  setMode(s.mode, Boolean(s.prompt?.trim()));
  if (job) fitJob(current.duration);
  if (Math.abs(s.duration - current.duration) > 0.005) fitPieces(current.duration);
  draftNote('已恢复进度',record.time);
  return true;
}
on('save-progress', async () => {
  await currentEpisode();
  if (!draftReady) throw new Error('正在读取序列，请稍后保存。');
  keepEpisode();
  await persistDraft(true);
});
byId('track').addEventListener('change', () => { trackManual = Boolean(byId('track').value); persistDraft(); });
on('track-auto', async () => {
  await currentEpisode();
  trackManual = false;
  await showTracks();
  aimTrack();
  notice(byId('track-note').textContent);
});

function syncSequence() {
  if (!syncing) syncing = syncNow().finally(() => { syncing = null; });
  return syncing;
}
async function syncNow() {
  const current = await readSequence(ppro);
  const changed = current.id !== episode?.id || !draftReady;
  if (changed && episode && draftReady) {
    stopSound();
    keepEpisode();
    await persistDraft(true);
  }
  if (changed) {
    draftReady = false;
    draftLast = '';
    clearTimeout(pollTimer);
    if (episode && !season) { clearPlan(); showScript(''); }
    byId('analysis-progress').style.display = 'none';
    draftNote('正在查找本集进度');
  }
  if (!episode || current.id !== episode.id || Math.abs(current.duration - episode.duration) > 0.005) {
    if (episode) resetLocalAnalysis();
    if (current.id === episode?.id) {
      // 同一条时间线只是剪长剪短了：字幕留着，按新长度重算
      try { dialogue = srtText ? srtTimes(srtText, current.duration) : []; } catch { dialogue = []; }
    } else {
      dialogue = [];
      srtText = '';
      autoSrt = false;
      byId('subtitles').textContent = SRT_HINT;
    }
    try { job = JSON.parse(localStorage.getItem(jobKey(current.id)) || 'null') ?? undefined; } catch { job = undefined; }
    // 已去掉的平台留下的旧任务不接着用；剪辑长度变了，生成过的歌留着
    if (job?.provider) job = undefined;
    if (current.id !== episode?.id) setMode(wholeJob() ? 'whole' : 'three');
    if (job) fitJob(current.duration);
    if (current.id === episode?.id) fitPieces(current.duration);
  }
  episode = current;
  byId('sequence').textContent = `${episode.name} · ${clock(episode.duration)} / ${episode.duration.toFixed(2)} 秒${episode.whole - episode.duration > 1 ? `（按画面算，序列总长 ${clock(episode.whole)}）` : ''}`;
  await followSeason(current);
  const saved = changed ? await readDraft(current.id) : null;
  if (saved?.state.chapter && season?.file === saved.state.book && hasEpisode(saved.state.chapter)
      && !season.seqs[current.id] && !hasEpisode(episodeOfName(current.name))) pickEpisode(saved.state.chapter);
  const restored = saved && applyDraft(saved,current);
  if (changed && !saved) {
    draftNote('本集将在修改后自动保存');
    if (job && !pieces.length && !textOf('prompt')) {
      if (job.parts) pieces = job.parts.map(({start,end,prompt}) => ({start,end,prompt}));
      else byId('prompt').value = job.prompt ?? '';
    }
  }
  draftReady = true;
  await loadSpeech();
  await showTracks();
  // 只恢复手动选过的轨；以前自动选的（可能是混响轨）重新识别
  if (restored && saved.state.trackManual && trackLabels.has(saved.state.track)) { byId('track').value = saved.state.track; trackManual = true; }
  refresh();
  if (job?.status === 'generating') schedulePoll();
  if (changed && restored) draftLast = JSON.stringify(snapshot());
  return current;
}

async function currentEpisode() {
  if (!episode || syncing || !draftReady) return syncSequence();
  const current = await readSequence(ppro);
  if (current.id !== episode.id) throw new Error('当前序列已变化，请先点「刷新」。');
  if (Math.abs(current.duration - episode.duration) > 0.005) return syncSequence();   // 剪辑长度变了，自动跟上
  return current;
}

// 生成完自动进候选。中途断网、登录过期不停下，隔一会儿自己接着查（只查询，不扣积分）
function schedulePoll(failures = 0) {
  clearTimeout(pollTimer);
  if (!job || job.status !== 'generating') return;
  const active = job;
  pollTimer = setTimeout(async () => {
    try {
      // 按剧情分段时分开等，先好的先进候选
      const groups = active.parts ? active.parts.filter((part) => part.ids).map((part) => part.ids) : [active.clips.filter((clip) => !clip.lib).map((clip) => clip.id)];
      const open = groups.filter((ids) => active.clips.some((clip) => ids.includes(clip.id) && !clip.completed && !clip.failed));
      const waits = await Promise.allSettled(open.map(async (ids) => {
        const clips = await suno.wait(ids);
        if (job !== active) return;
        active.clips = active.clips.map((clip) => ({ ...clip, ...(clips.find((item) => item.id === clip.id) ?? {}) }));
        saveJob();
        refresh();
      }));
      if (job !== active) return;
      const broken = waits.find((item) => item.status === 'rejected');
      if (broken) throw broken.reason;
      if (active.clips.every((clip) => clip.completed || clip.failed)) {
        active.status = active.clips.some((clip) => clip.completed && !clip.lib) ? 'ready' : 'error';
        active.message = active.status === 'error' ? 'Suno 未生成可用版本。' : undefined;
        notice(active.status === 'ready' ? '候选音乐已生成，标有「可试听」的版本已可开始试听。' : 'Suno 未生成可用版本。', active.status !== 'ready');
      }
      saveJob();
      refresh();
      schedulePoll();
    } catch (error) {
      if (job !== active) return;
      if (!failures) notice(`${error.message} 会自动重试，恢复后歌曲照样进候选落轨。`, true);
      schedulePoll(failures + 1);
    }
  }, failures ? Math.min(30000, 3000 * failures) : 2000);
}

// ---------- 配乐方案 ----------
on('read-sequence', async () => { await syncSequence(); notice(byId('track').value ? '已读取序列和空音轨。' : '已读取序列，请在 PR 里加一条空的 MX 轨再刷新。'); });

// ---------- 全集剧本：拆成每集一段，切换时间线时按名字跳集，每集的方案分开存 ----------
let season;            // { project, file, current, seqs: { 序列 id: 集号 }, episodes: [{ key, title, text, brief, cues, prompt, marks, srt… }], books }
let followedSeq = '';  // 上次按时间线跳集时的序列
let seasonOpen = false;
const seasonTimers = new Map();
const chosen = () => season?.episodes.find((item) => item.key === season.current);
const hasEpisode = (key) => Boolean(key) && Boolean(season?.episodes.some((item) => item.key === key));
const seasonFile = (project) => `season-${project.replace(/[^\w-]/g, '')}.json`;
const projectOf = (id) => id.split('/')[0];
async function inProject(guid) {
  try { return (await ppro.Project.getActiveProject()).guid.toString() === guid; } catch { return false; }
}

function saveSeason() {
  const kept = season;
  if (!kept?.project) return;
  clearTimeout(seasonTimers.get(kept.project));
  seasonTimers.set(kept.project, setTimeout(async () => {
    try {
      const data = await fs.getDataFolder();
      const file = await data.createFile(seasonFile(kept.project), { overwrite: true });
      await file.write(JSON.stringify(kept), { format: storage.formats.utf8 });
    } catch (error) { notice(`这一集的方案没存上：${friendly(error)}`, true); }
  }, 600));
}

// 把界面上的内容记回当前这一集
function keepEpisode() {
  persistDraft();
  const item = chosen();
  if (!item) return;
  const text = textOf('synopsis');
  const next = { brief: textOf('brief'), cues: textOf('cues'), prompt: textOf('prompt'), marks: cueMarks, pieces };
  if (text !== item.text) Object.assign(next, { source: item.source ?? item.text, text, stale: Boolean(item.cues || item.prompt) });
  if (Object.keys(next).every((key) => item[key] === next[key])) return;
  Object.assign(item, next);
  saveSeason();
  renderSeason();
}

function clearPlan() {
  for (const id of ['brief', 'cues', 'prompt']) byId(id).value = '';
  cueMarks = {};
  usePieces([]);
}

function renderSeason() {
  const item = chosen();
  byId('season-title').textContent = item ? item.title : '全集剧本';
  byId('season-load').textContent = season ? '换剧本' : '载入剧本';
  byId('season-nav').style.display = season ? 'flex' : 'none';
  const list = byId('season-list');
  list.textContent = '';
  if (!season) {
    byId('season-info').textContent = SEASON_HINT;
    list.style.display = 'none';
    return;
  }
  const done = season.episodes.filter((entry) => entry.cues).length;
  const named = episode ? episodeOfName(episode.name) : '';
  byId('season-info').textContent = `${season.file} · ${season.episodes.length} 集，已分析 ${done} 集`
    + (item && named && named !== item.key ? `。注意：当前时间线是第 ${named} 集` : '')
    + (item?.stale ? '。这一集剧本改过，建议重新分析' : '');
  const open = seasonOpen || !item;
  byId('season-pick').textContent = open && item ? '收起' : '选择集数';
  list.style.display = open ? 'flex' : 'none';
  if (!open) return;
  for (const entry of season.episodes) {
    const button = part('button', '');
    button.className = `btn episode${entry.stale ? ' stale' : entry.cues ? ' done' : ''}${entry === item ? ' on' : ''}`;
    button.textContent = `第 ${entry.key} 集${entry.stale ? ' 改过' : entry.cues ? ' ✓' : ''}`;
    button.title = entry.title;
    button.addEventListener('click', () => {
      if (busy) return;
      seasonOpen = false;
      pickEpisode(entry.key);
    });
    list.append(button);
  }
}

function pickEpisode(key) {
  if (!hasEpisode(key)) return;
  const first = !season.current;
  keepEpisode();
  season.current = key;
  const item = chosen();
  // 剧本被清空过的集，切回来时用载入时的原文补上
  if (!item.text && item.source) Object.assign(item, { text: item.source, source: undefined, stale: false });
  // 第一次选集时，界面上已经写好的方案归到这一集，不清掉
  if (!first || item.cues || item.brief || item.prompt) {
    for (const id of ['brief', 'cues', 'prompt']) byId(id).value = item[id] ?? '';
    cueMarks = item.marks ?? {};
    usePieces(item.pieces);
  }
  pickedCue = null;
  pickedRow = null;
  editingScript = false;
  showScript(item.text);
  if (item.srt && episode?.id === item.srtOf) {
    srtText = item.srt;
    autoSrt = false;
    dialogue = srtTimes(item.srt, episode.duration);
    byId('subtitles').textContent = `已读 ${item.srtName}：${dialogue.length} 段对白`;
  } else if (!first) {
    srtText = '';
    autoSrt = false;
    dialogue = [];
    byId('subtitles').textContent = SRT_HINT;
    void loadSpeech();
  }
  saveSeason();
  renderSeason();
  refresh();
}

// 「配乐方案」和「本地库」两页用同一份本集剧本
function showScript(text) {
  byId('synopsis').value = text;
  if (textOf('local-script') === text) return;
  byId('local-script').value = text;
  resetLocalAnalysis();
}

// 时间线换了就跳到对应的集：以前分析过的认得，没分析过的看名字；都对不上就不动
async function followSeason(current) {
  const project = projectOf(current.id);
  if (season?.project !== project) {
    let stored;
    try {
      const data = await fs.getDataFolder();
      stored = JSON.parse(await (await data.getEntry(seasonFile(project))).read({ format: storage.formats.utf8 }));
    } catch { /* 这个工程还没载入过剧本 */ }
    if (!stored?.episodes) stored = undefined;
    followedSeq = '';
    if (season && !season.project) {
      // 没打开序列时先载入的剧本，归到第一个打开的工程
      season.project = project;
      if (stored) season.books = { ...stored.books, [stored.file]: { episodes: stored.episodes, seqs: stored.seqs }, ...season.books };
      saveSeason();
    } else {
      keepEpisode();
      if (chosen()) { clearPlan(); showScript(''); }
      season = stored;
      if (season) { const key = season.current; season.current = ''; pickEpisode(key); }
    }
  }
  if (season && followedSeq !== current.id) {
    followedSeq = current.id;
    const key = season.seqs[current.id] || episodeOfName(current.name);
    if (hasEpisode(key)) pickEpisode(key);
    else if (!draftReady && chosen()) {
      // 未匹配的序列不沿用上一集正在编辑的文字。
      season.current = '';
      clearPlan();
      showScript('');
    }
  }
  renderSeason();
}

// 文字里有两集以上就当整部剧本用，返回 true
function useSeason(text, file) {
  const fresh = splitSeason(text);
  if (fresh.length < 2) return false;
  const old = season;
  if (chosen()) { byId('synopsis').value = chosen().text; keepEpisode(); clearPlan(); }
  const books = { ...old?.books };
  // 同一部剧的新版本接着用原来的分析；别的剧另存，换回来还在
  const same = old && (old.file === file || sameShow(old.episodes, fresh));
  if (old && !same) books[old.file] = { episodes: old.episodes, seqs: old.seqs };
  const base = same ? old : books[file] && sameShow(books[file].episodes, fresh) ? books[file] : undefined;
  if (base) delete books[file];
  season = {
    project: episode ? projectOf(episode.id) : '', file, current: '',
    seqs: { ...base?.seqs }, episodes: carryOver(base?.episodes, fresh), books,
  };
  const target = [same && old.current, episode && season.seqs[episode.id], episode && episodeOfName(episode.name)].find(hasEpisode);
  if (target) pickEpisode(target); else { showScript(''); saveSeason(); renderSeason(); refresh(); }
  notice(`剧本拆成 ${season.episodes.length} 集。${target ? `已选「${chosen().title}」，点「分析本集」就行。` : '选一集开始。'}`);
  return true;
}

on('season-load', async () => {
  const file = await fs.getFileForOpening({ types: ['docx', 'pdf', 'fdx', 'txt', 'md'] });
  if (!file) return;
  notice('正在读剧本…');
  let reply;
  try { reply = await libraryServer.readScript(file.nativePath); } catch (error) {
    if (!(await libraryServer.health())) throw new Error('读剧本要用曲库后台，请先打开 AX曲库后台。');
    throw error;
  }
  if (useSeason(reply.text, file.name)) return;
  if (season) throw new Error('没找到分集标题（第1集、EP01、EPISODE 1），剧本没有换。');
  showScript(reply.text.trim());
  notice('没找到分集标题（第1集、EP01、EPISODE 1），已整篇当作本集剧本。');
});
on('season-pick', async () => { seasonOpen = !seasonOpen; renderSeason(); });
const stepEpisode = (step) => async () => {
  const at = season.episodes.findIndex((entry) => entry.key === season.current);
  const next = season.episodes[at < 0 ? 0 : at + step];
  if (next) pickEpisode(next.key); else notice(step > 0 ? '已经是最后一集。' : '已经是第一集。');
};
on('season-prev', stepEpisode(-1));
on('season-next', stepEpisode(1));

// 载入过剧本后，每 3 秒看一眼当前时间线；只有认得是哪一集才跟过去
setInterval(async () => {
  if (busy || syncing) return;
  if (!episode || !draftReady) { await syncSequence().catch(() => {}); return; }
  try {
    const current = await readSequence(ppro);
    if (busy || current.id === episode.id) return;
    await syncSequence();
    notice(`已切换到时间线「${current.name}」。`);
  } catch { /* 没有打开序列 */ }
}, 3000);

// ---------- 左右对照图：左边剧本，右边剧情点 ----------
let cueMarks = {};     // 剧情点文字 → { line, kind }
let pickedCue = null;  // 选中的剧情点（「剧情点」文字的行号）
let pickedRow = null;  // 选中的剧本行
let editingScript = false;
let treeSeen = '';

function treeRows() {
  const rows = scriptRows(textOf('synopsis'));
  if (rows.length || !srtText || !episode) return rows;
  return srtLines(srtText, episode.duration).map((line) => ({ type: 'talk', who: stamp(line.start), text: line.text, start: line.start }));
}

function part(tag, className, text) {
  const press = tag === 'button';
  const node = document.createElement(press ? 'div' : tag);
  if (press) asButton(node);
  if (press || className) node.className = press ? `btn ${className}`.trim() : className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// 文字框跟着内容变高，不把字藏在滚动条里。剧本太长，最高到 max
const GROWING = [['brief', 72], ['cues', 72], ['prompt', 116], ['piece-1', 100], ['piece-2', 100], ['piece-3', 100], ['piece-4', 100], ['piece-5', 100], ['synopsis', 130, 520], ['local-script', 130, 520]];
const fitted = new Map();
function fitText(node, min, max = Infinity) {
  const width = node.offsetWidth;
  if (!width) return;   // 所在的页没显示，量不到宽度
  const key = `${width}|${node.value}`;
  if (fitted.get(node.id) === key) return;
  if (node.id) fitted.set(node.id, key);
  // 40：左右边距加滚动条；多留一行，字体有出入时也不裁字
  node.style.height = `${Math.min(max, Math.max(min, (textLines(node.value, width - 40, 13) + 1) * 21 + 22))}px`;
}
// Premiere 里的多行输入框不跟着设的高度变，字会被截掉。所以平时用普通文字块显示全文，点一下才换成输入框
const FULL_TEXT = ['brief', 'cues', 'prompt', 'piece-1', 'piece-2', 'piece-3', 'piece-4', 'piece-5'];
let typing = '';   // 正在改的框
function showFull(id) {
  const node = byId(id);
  let full = byId(`${id}-full`);
  if (!full) {
    full = part('div', 'full-text');
    full.id = `${id}-full`;
    full.title = '点一下修改';
    full.addEventListener('click', () => {
      typing = id;
      showFull(id);
      fitTexts();
      try { node.focus(); } catch { /* 再点一下也能输入 */ }
    });
    node.parentNode.insertBefore(full, node);
  }
  const text = node.value ?? '';
  const open = typing === id || !text.trim();   // 空的直接给输入框，能看到提示
  if (!open && full.shown !== text) {
    full.shown = text;
    while (full.firstChild) full.removeChild(full.firstChild);
    for (const line of text.split('\n')) full.append(part('div', 'full-line', line || ' '));
  }
  const want = open ? 'none' : 'block';
  if (full.style.display !== want) full.style.display = want;
  if (node.style.display !== (open ? 'block' : 'none')) node.style.display = open ? 'block' : 'none';
}
for (const id of FULL_TEXT) {
  byId(id).addEventListener('focus', () => { typing = id; });
  byId(id).addEventListener('blur', () => { if (typing === id) { typing = ''; showFull(id); } });
}
// 有的版本不发 blur：点了别处也算改完
document.addEventListener('click', (event) => {
  if (!typing || event.target === byId(typing) || byId(`${typing}-full`)?.contains(event.target)) return;
  const id = typing;
  typing = '';
  showFull(id);
});
function fitTexts() {
  for (const [id, min, max] of GROWING) fitText(byId(id), min, max);
  for (const id of FULL_TEXT) showFull(id);
}
setInterval(() => { if (!scrollingNow()) fitTexts(); }, 800);   // 面板拉宽拉窄、程序写入文字都会跟上

function renderTree() {
  fitTexts();
  const seen = JSON.stringify([textOf('synopsis'), textOf('cues'), srtText, cueMarks, pickedCue, pickedRow, editingScript, episode?.id, episode?.duration]);
  if (seen === treeSeen) return;
  treeSeen = seen;
  const rows = treeRows();
  const show = rows.length > 0 && !editingScript;
  const box = byId('tree');
  byId('synopsis-field').style.display = show ? 'none' : 'block';
  byId('edit-script').textContent = show ? '编辑剧本' : '看对照图';
  byId('edit-script').style.display = rows.length ? 'block' : 'none';
  box.style.display = show ? 'block' : 'none';
  const cues = placeCues(cueRows(textOf('cues')), rows, cueMarks, episode?.duration);
  byId('tree-hint').textContent = !show ? '' : !cues.length ? '点「分析本集」，右边会出现剧情点；也可以点一行剧本自己加。'
    : `${cues.length} 个剧情点。点剧情点可以改；选中剧情点后再点剧本行，就挪到那一行。${cues.some((cue) => cue.guess) ? '有的位置是按时间估的。' : ''}`;
  if (!show) return;
  const top = box.scrollTop;
  box.textContent = '';
  // 一段戏一块：左边是这一段的剧本行，右边是挂在开头的剧情点，竖线贯穿整段
  let left;
  let list;
  rows.forEach((row, index) => {
    const here = cues.filter((cue) => cue.row === index);
    if (!left || here.length) {
      left = part('div', 'tree-lines');
      list = part('div', 'tree-cues');
      for (const cue of here) drawCue(list, cue);
      const side = part('div', 'tree-side');
      side.append(part('div', `tree-rail${here.length ? ` live ${here[here.length - 1].kind}` : ''}`), list);
      const block = part('div', 'tree-block');
      block.append(left, side);
      box.append(block);
    }
    const line = part('div', `tree-row${pickedRow === index ? ' picked' : ''}`);
    const text = part('div', `tree-text ${row.type}`);
    if (row.who) text.append(part('span', 'tree-who', `${row.who}  `));
    text.append(part('span', '', row.text));
    text.addEventListener('click', () => pickRow(index, cues));
    line.append(part('div', 'tree-no', String(index + 1)), text);
    left.append(line);
    if (pickedRow === index) {
      const add = part('button', '', `＋ 从第 ${index + 1} 行加剧情点`);
      add.addEventListener('click', () => addCue(index, cues));
      list.append(add);
    }
  });
  box.scrollTop = top;
}

function drawCue(list, cue) {
  const [what, music] = cue.text.split(' — ');
  const picked = pickedCue === cue.at;
  const node = part('div', `tree-cue${picked ? ' picked' : ''}`);
  const body = part('div', 'tree-body');
  body.append(part('div', 'tree-time', `${stamp(cue.time)}  ${KIND_LABEL[cue.kind] ?? ''}`), part('div', 'tree-what', what));
  for (const [name, value] of [['观众', cue.info.path?.replace(/^观众/, '')], ['变化', cue.info.change], ['退出', cue.info.exit]]) {
    if (value) body.append(part('div', 'tree-note', `${name}：${value}`));
  }
  if (music) body.append(part('div', 'tree-music', music));
  node.append(part('div', `tree-dot ${cue.kind}`), body);
  node.addEventListener('click', () => {
    if (busy) return;
    pickedCue = picked ? null : cue.at;
    pickedRow = null;
    renderTree();
  });
  list.append(node);
  if (!picked) return;
  const edit = part('div', 'tree-edit');
  const time = part('input');
  time.type = 'text';
  time.value = stamp(cue.time);
  const text = part('textarea');
  text.value = cue.text;
  const save = part('button', '', '保存');
  save.addEventListener('click', () => {
    const at = readTime(time.value);
    if (!Number.isFinite(at) || (episode && at >= episode.duration)) { notice('时间写成 00:31 或 31.5，不能超过序列长度。', true); return; }
    if (!(text.value ?? '').trim()) { notice('写一句这里发生什么、音乐怎么变。', true); return; }
    changeCue(cue, at, (text.value ?? '').replace(/\s+/g, ' ').trim());
  });
  const drop = part('button', '', '删除');
  drop.addEventListener('click', () => changeCue(cue, 0, ''));
  edit.append(time, text, save, drop);
  list.append(edit);
  setTimeout(() => fitText(text, 70), 0);
}

function changeCue(cue, time, text) {
  if (busy) return;
  if (text) cueMarks = { ...cueMarks, [text]: { ...cue.info, line: cue.row, kind: cue.kind } };
  byId('cues').value = putCue(textOf('cues'), cue.at, time, text);
  cuesChanged(text ? '剧情点已改。' : '剧情点已删。');
}

function addCue(index, cues) {
  if (busy) return;
  const before = cues.filter((cue) => cue.row <= index).pop()?.time ?? 0;
  const after = cues.find((cue) => cue.row > index)?.time ?? episode?.duration ?? before + 20;
  let count = cues.length + 1;
  while (cues.some((cue) => cue.text === `新剧情点 ${count}`)) count++;
  const text = `新剧情点 ${count}`;
  cueMarks = { ...cueMarks, [text]: { line: index, kind: '' } };
  byId('cues').value = putCue(textOf('cues'), undefined, cues.length ? Math.round((before + after) * 5) / 10 : 0, text);
  cuesChanged('加了一个剧情点，写上时间和音乐变化。', cueRows(textOf('cues')).find((cue) => cue.text === text)?.at);
}

function pickRow(index, cues) {
  if (busy) return;
  const cue = pickedCue !== null && cues.find((item) => item.at === pickedCue);
  if (!cue) {
    pickedRow = pickedRow === index ? null : index;
    renderTree();
    return;
  }
  if (treeRows()[0]?.start !== undefined) { notice('只有字幕时按时间排，改时间就会移动。'); return; }
  cueMarks = { ...cueMarks, [cue.text]: { ...cue.info, line: index } };
  cuesChanged(`剧情点已挪到第 ${index + 1} 行，时间没变。`);
}

function cuesChanged(message, next = null) {
  pickedCue = next;
  pickedRow = null;
  if (byId('local-source').value === 'cues') resetLocalAnalysis();
  keepEpisode();
  renderTree();
  rewriteOf = episode?.id ?? '';
  showRewrite();
  notice(`${message}改完点剧情点下面那行绿字，按新的剧情点重写提示词。`);
}

on('edit-script', async () => { editingScript = !editingScript; });
byId('synopsis').addEventListener('input', () => {
  editingScript = true;   // 打字时别切走输入框
  const text = textOf('synopsis');
  if (useSeason(text, '粘贴的剧本')) return;
  if (chosen()) showScript(text);
  keepEpisode();
  renderTree();
});
for (const id of ['brief', 'cues', 'prompt']) {
  byId(id).addEventListener('input', () => { pickedCue = null; if (id !== 'prompt') { rewriteOf = episode?.id ?? ''; showRewrite(); } keepEpisode(); renderTree(); });
}

// ---------- 按剧情分段：剧情点并成多段音乐，各写一份提示词，一次提交 ----------
const PIECES = [1, 2, 3, 4, 5];
let pieces = [];       // [{ start, end, prompt }]，时间是时间线时间
const sendKeys = new Map();   // 没确认成功的提交留着原来的标识，重试不会重复扣积分
const threeMode = () => byId('prompt-mode').value === 'three';
// 每集固定 3–5 首。「整集一首」只给以前这样做过的集看和补救，新方案不再提供
const wholeJob = () => Boolean(job && !job.parts && job.clips.some((clip) => !clip.lib));
function setMode(mode, hasPrompt) {
  const old = mode === 'whole' && (wholeJob() || hasPrompt);
  setOptions(byId('prompt-mode'), [{ value: 'three', label: '按剧情转折分段（3–5 首）' }, ...(old || wholeJob() ? [{ value: 'whole', label: '整集一首（旧方案）' }] : [])]);
  byId('prompt-mode').value = old ? 'whole' : 'three';
}
// 整套方案合不合格：3–5 首，从头到尾连着，不空不重叠。合格返回空
function planProblem(list, duration) {
  if (list.length < 3 || list.length > 5) return `每集固定 3–5 首，现在的方案是 ${list.length} 首。请重新点「分析本集」。`;
  const joined = list.every((piece, i) => piece.end > piece.start && Math.abs(piece.start - (i ? list[i - 1].end : 0)) <= .05);
  return joined && Math.abs(list[list.length - 1].end - duration) <= .5 ? '' : '分段时间不连续或没覆盖整集，请重新点「分析本集」。';
}
const pieceSpan = (piece) => `${clock(piece.start)}–${clock(piece.end)}`;

// 「分析本集」会自动写好提示词，平时不用管。手改过剧情点或没写成时才出现这一行，点它只重写提示词、不动剧情点
let rewriteOf;   // 哪条时间线的剧情点改过、提示词还没跟上
function showRewrite() {
  const row = byId('write-prompt');
  const ready = Boolean(episode) && cueRows(textOf('cues')).length > 0;
  const text = !ready ? '' : rewriteOf === episode.id ? '提示词还没按现在的剧情点写好，点这里重写'
    : threeMode() ? (pieces.length && pieces.every((piece) => piece.use) ? '' : '提示词还是草稿，点这里写成完整的提示词')
      : textOf('prompt').trim() ? '' : '还没有提示词，点这里写';
  if (row.textContent !== text) row.textContent = text;
  const show = text ? 'block' : 'none';
  if (row.style.display !== show) row.style.display = show;
}

// 有剧情点但没有提示词（以前分析的、手写的）：直接写好列出来
let autoTried = '';
let autoError = '';
function autoPieces() {
  const cues = textOf('cues');
  if (!threeMode() || pieces.length || !episode || !textOf('brief').trim() || !cueRows(cues).length) return;
  const key = JSON.stringify([episode.duration, textOf('brief'), cues]);
  if (key === autoTried) return;
  autoTried = key;
  autoError = '';
  try { pieces = piecePrompts(episode.duration, textOf('brief'), cuesInCut(episode.duration), cueMarks); } catch (error) { autoError = friendly(error); }
}

const partMaking = (n) => Boolean(job?.status === 'generating' && job.clips.some((clip) => clip.part === n && !clip.lib && !clip.completed && !clip.failed));

function renderPieces() {
  const three = threeMode();
  autoPieces();
  byId('whole-field').style.display = three ? 'none' : 'block';
  byId('pieces').style.display = three ? 'block' : 'none';
  byId('piece-hint').textContent = !pieces.length ? autoError || '还没有分段提示词。先点「分析本集」，或写好剧情点后点它下面那行绿字。'
    : episode && Math.abs(pieces[pieces.length - 1].end - episode.duration) > 0.5 ? `画面现在到 ${clock(episode.duration)}，这些提示词是按 ${clock(pieces[pieces.length - 1].end)} 写的。请重新点「分析本集」。`
    : pieces.some((piece) => !piece.use) ? `这一集分成 ${pieces.length} 首。现在是按剧情点直接拼的草稿，点上面剧情点下面的绿字可写成完整的提示词。`
      : `这一集分成 ${pieces.length} 首，提示词已写好。可以直接改，也可以每首单独生成。`;
  if (three && pieces.length && pieces.length<3) byId('piece-hint').textContent+=' 这是旧方案，重新点「分析本集」可按 3–5 首重分。';
  if (three && pieces.length>=3 && episode?.duration<45) byId('piece-hint').textContent+=' 短段按至少 15 秒生成，自动导入时裁短。';
  showRewrite();
  byId('upm-plan').style.display = three && pieces.length ? 'flex' : 'none';
  byId('upm-plan').textContent = pieces.every((piece) => piece.upm) ? '重写 UPM 找歌方案（不改提示词）' : '写 UPM 找歌方案（不改提示词）';
  for (const n of PIECES) {
    const piece = pieces[n - 1];
    byId(`piece-field-${n}`).style.display = piece ? 'block' : 'none';
    if (!piece) continue;
    byId(`piece-title-${n}`).textContent = `第 ${n} 首 · ${pieceSpan(piece)}（${Math.round(piece.end - piece.start)} 秒）`;
    byId(`piece-use-${n}`).textContent = piece.use ? `用途：${piece.use}` : '';
    if (textOf(`piece-${n}`) !== piece.prompt) byId(`piece-${n}`).value = piece.prompt;
    const making = partMaking(n) && job.sequence === episode?.id;
    turnOff(byId(`generate-${n}`), busy || making);
    if (single?.n !== n) byId(`generate-${n}`).textContent = making ? `第 ${n} 首正在生成…` : singleLabel(n);
  }
  byId('generate').style.display = three && !pieces.length ? 'none' : 'block';
  if (!confirmTimer) byId('generate').textContent = generateLabel();
}

function usePieces(next) {
  pieces = next ?? [];
  renderPieces();
  renderTakes();
}

// 剧情点 → 按剧情分组写提示词
function writePieces(duration) {
  usePieces(piecePrompts(duration, textOf('brief'), cuesInCut(duration), cueMarks));
}

// 按现在的分法已经生成过一部分：总按钮只管还没生成的那几首，不重复扣
function unsentParts(current) {
  if (!current || !pieces.length || !sameSplit(current)) return [];
  const missing = job.parts.filter((part) => !part.ids).map((part) => part.n);
  return missing.length < job.parts.length ? missing : [];
}

function generateLabel() {
  if (!threeMode()) return '生成整集配乐（扣积分，出 2 版）';
  const missing = unsentParts(episode);
  if (missing.length) return `生成剩下的${missing.map((n) => `第 ${n} 首`).join('、')}（扣 ${missing.length} 次积分）`;
  if (!pieces.length) return '分析后按分段生成';
  return `同时生成 ${pieces.length} 首（扣 ${pieces.length} 次积分，每首出 2 版）`;
}

const singleLabel = (n) => (job?.sequence === episode?.id && job?.parts?.[n - 1]?.ids && sameSplit(episode)
  ? `再生成一次第 ${n} 首（扣 1 次积分，再出 2 版）` : `单独生成第 ${n} 首（扣 1 次积分，出 2 版）`);

async function sendPart(current, part) {
  const id = `${current.id}|${part.n}|${part.start}|${part.end}|${part.prompt}`;
  if (!sendKeys.has(id)) sendKeys.set(id, `ax-${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${part.n}`);
  try {
    const ids = await suno.generate({ prompt: part.prompt, duration: part.end - part.start, key: sendKeys.get(id) });
    warmVersions(ids.map(id=>({id})));
    sendKeys.delete(id);
    return { ...part, ids, error: undefined, sent: Date.now() };
  } catch (error) {
    if (/拒绝/.test(error.message)) sendKeys.delete(id);   // 明确没收下，下次当新的提交
    return { ...part, error: error.message };
  }
}

// 检查能不能提交，返回这次要交的几首；only 是单独生成的那一首
function partsToSend(current, only) {
  if (!pieces.length) throw new Error('还没有分段提示词：先点「分析本集」。');
  if (Math.abs(pieces[pieces.length - 1].end - current.duration) > 0.5) throw new Error('序列长度和写提示词时不一样了，请重新点「分析本集」。');
  const missing = unsentParts(current);
  // 以前就按这个分法生成过的，照样能补没成功的、单独重做某一首；新方案必须 3–5 首
  const started = sameSplit(current) && job.parts?.some((part) => part.ids);
  const problem = started ? '' : planProblem(pieces, current.duration);
  if (problem) throw new Error(problem);
  const wanted = only ? [only] : missing.length ? missing : pieces.map((piece, i) => i + 1);
  return wanted.map((n) => {
    const piece = pieces[n - 1];
    const prompt = piece.prompt.trim();
    if (!prompt || prompt.length > 3000) throw new Error(`第 ${n} 首的提示词要在 1–3000 字符之间。`);
    if (piece.end - piece.start > 360) throw new Error(`第 ${n} 首超过 360 秒，请多加几个剧情点再分段。`);
    return { n, start: piece.start, end: piece.end, prompt, use:piece.use };
  });
}

async function generatePieces(current, sending, only) {
  notice(only ? `正在提交第 ${only} 首给 Suno…` : `正在同时提交 ${sending.length} 首给 Suno…`);
  sending.forEach((part) => submitting.add(part.n));
  renderTakes();
  let sent;
  try { sent = await Promise.all(sending.map((part) => sendPart(current, part))); } finally { submitting.clear(); renderTakes(); }
  const good = sent.filter((part) => part.ids);
  const bad = sent.filter((part) => !part.ids);
  if (!good.length) throw new Error(`没有提交成功：${bad[0].error}`);   // 原来的候选不动
  // 全部分段重来才换掉旧的；只生成其中几首时并进去，别的首不动
  const old = sending.length < pieces.length && sameSplit(current) ? job : undefined;
  const kept = old ? old.clips : keptSongs(current);
  const parts = pieces.map((piece, i) => {
    const before = old?.parts[i] ?? { n: i + 1, start: piece.start, end: piece.end, prompt: piece.prompt.trim() };
    const now = sent.find((part) => part.n === i + 1);
    if (!now) return before;
    return now.ids ? { ...now, ids: [...(before.ids ?? []), ...now.ids] } : { ...before, error: now.error };
  }).map((part) => (part.start < current.duration ? { ...part, end: Math.min(part.end, current.duration) } : part));
  job = {
    key: old?.key ?? `ax-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`, sequence: current.id, duration: current.duration,
    placedMusic:old?.placedMusic, removed:old?.removed, prompt: textOf('prompt'), parts, picks: old?.picks ?? keptPicks(kept), status: 'generating', created: Date.now(),
    clips: [...kept, ...good.flatMap((part) => part.ids.map((id) => ({ id, part: part.n })))].sort(byPart),
  };
  saveJob();
  schedulePoll();
  const lost = bad.map((part) => `第 ${part.n} 首没提交成功（${part.error}）`).join('；');
  notice(only ? `第 ${only} 首已提交，一般 1–3 分钟出 2 个版本，两版同时预加载。可以接着生成别的首。`
    : `已提交 ${good.length} 首，一般 1–3 分钟出齐，每首两版同时预加载，也会进「候选落轨」。${lost ? `${lost}。可以只生成剩下的，只扣这几首。` : ''}`, Boolean(lost));
}

// 单独生成一首：同样点两次才扣积分，中间改了提示词或换了集要重新确认
let single;   // 等第二次点击的 { n, asking, timer }
function endSingle() {
  if (single) clearTimeout(single.timer);
  single = undefined;
}
for (const n of PIECES) {
  on(`generate-${n}`, async () => {
    const current = await currentEpisode();
    if (current.duration < 15) throw new Error('序列要在 15 秒以上才能生成。');
    if (!await showConnection()) { showView('settings'); throw new Error(connectHint()); }
    const sending = partsToSend(current, n);
    const asking = JSON.stringify([current.id, sending]);
    if (single?.asking !== asking) {
      endSingle();
      single = { n, asking, timer: setTimeout(() => { single = undefined; renderPieces(); }, 5000) };
      byId(`generate-${n}`).textContent = `再点一次确认（只生成第 ${n} 首，扣 1 次积分）`;
      return;
    }
    endSingle();
    await generatePieces(current, sending, n);
  });
}

// 每首用哪个版本：选过的优先，没选过用第一个完成的
function partPicks() {
  return (job?.parts ?? []).filter((part) => part.ids || job.clips.some((clip) => clip.part === part.n)).map((part) => {
    const ready = job.clips.filter((clip) => clip.part === part.n && clip.completed);
    const clip = ready.find((item) => item.id === job.picks?.[part.n]) ?? ready[0];
    return { part, clip, version: clip ? job.clips.filter((item) => item.part === part.n).indexOf(clip) + 1 : 0 };
  });
}

// 写入成功后才定位，期间切换工程或序列则不移动播放头。
async function focusPlaced(current, seconds) {
  try {
    const latest = await readSequence(ppro);
    if (latest.id !== current.id || !Number.isFinite(seconds) || seconds < 0 || seconds >= latest.duration) return false;
    return await latest.sequence.setPlayerPosition(ppro.TickTime.createWithSeconds(seconds));
  } catch { return false; }
}
// 成功落轨后按音源归档，工程中裁剪和压低对白的副本仍由 PR 引用。
async function archivePlaced(records) {
  if (!records.length) return '';
  const owner = job;
  const pending = new Map((owner.pendingCopies || []).map(r => [r.placed,r]));
  for (const record of records) {
    pending.set(record.placed,record);
    filedPaths.add(record.placed);
  }
  owner.pendingCopies = [...pending.values()];
  saveJob();
  try {
    const result = await libraryServer.addTimeline(owner.pendingCopies);
    if (result.archived !== owner.pendingCopies.length) throw new Error('请检查原曲文件并确认后台已更新至 2.6.4。');
    owner.pendingCopies = [];
    if (owner === job) saveJob();
    return ' 原曲已存入后台「全部曲目」。';
  } catch (error) {
    return ' 已落轨，原曲副本待保存：' + friendly(error);
  }
}
function archiveItem(clip, path, placed, current) {
  const title = clip.title && clip.title !== clip.id ? clip.title : current.name + ' · 配乐 ' + (clip.part || 1);
  return { archive:true, id:clip.id, title, path, placed };
}
async function importPieces(current, trackValue) {
  const owner=job;
  const list=selectedTakes();
  if (!list.length) throw new Error('请先在配乐方案选择版本。');
  if (!trackValue) throw new Error('请选择目标音乐轨。');
  stopSound();
  if (!trackManual) await showTracks();
  let count=0, kept=0;
  for (const clip of list) {
    if (job!==owner || (trackManual && byId('track').value!==trackValue)) throw new Error('任务或音轨已变化，已停止后续导入。');
    // 自动识别时逐首挑：这一段在哪条音乐轨上空着就放哪条
    if (!trackManual) { if (count+kept) await showTracks(); trackValue=aimTrack([clip]); }
    try {
      if (await runPlacement(clip,count+kept ? await currentEpisode() : current,trackValue)==='edited') kept++; else count++;
    } catch(error) {
      throw new Error('已完成 '+count+' / '+list.length+' 首'+(kept?'（另有 '+kept+' 首在 PR 里改过，已保留）':'')+'，第 '+(clip.part||1)+' 首停止：'+friendly(error));
    }
  }
  if(count>1 || kept) notice('已按剧情起点核对并放好 '+count+' 首。'+(kept?'另有 '+kept+' 首和方案不同，可能在 PR 里改过，已原样保留。':'')+'未选的段落保留空位。');
}

setMode('three');
byId('prompt-mode').addEventListener('change', () => {
  if (threeMode() && !pieces.length && episode && cueRows(textOf('cues')).length) writePieces(episode.duration);
  keepEpisode();
  refresh();
});
for (const n of PIECES) {
  byId(`piece-${n}`).addEventListener('input', () => {
    pieces = pieces.map((piece, i) => (i === n - 1 ? { ...piece, prompt: textOf(`piece-${n}`) } : piece));
    keepEpisode();
    renderPieces();
  });
}

// ---------- 候选试听：每个版本一条波纹，点哪里从哪里放 ----------
const BARS = 200;   // 波形格数，和后台 online.rs 一致
const takeState = new Map();   // 歌曲 id → 'loading' 或加载失败的原因
const takePaths = new Map();   // 歌曲 id → 已下好的文件
let lastTake = '';             // 最近听过或选过的版本
let sound = null;              // 正在放的 { id, at, length, on }
let soundTimer;
let takesSeen = '';
let takeNodes = [];            // [{ id, bars, play, time }]，播放时只改这些；同一版会同时出现在两页
let makingNodes = [];          // 正在生成的 [{ n, bars, text }]，动画只改这些
const submitting = new Set();  // 正在提交的是第几首（整集一首记 0）

// 整集一首时没有 part，记在 0 上
function chosenClip() {
  const ready = (job?.clips ?? []).filter((clip) => clip.completed);
  return ready.find((clip) => clip.id === job.picks?.[clip.part ?? 0]) ?? ready[0];
}

// 点选只提交本段，批量按钮仍可补写剩余段落。
const placementStates=new Map();
function selectedTakes(){
  if (!job) return [];
  const selected=job.clips.filter(c=>c.completed && job.picks?.[c.part ?? 0]===c.id);
  const start=c=>job.parts?.find(p=>p.n===c.part)?.start ?? 0;
  return selected.sort((a,b)=>start(a)-start(b));
}
function placementState(clip) {
  const state=placementStates.get(clip.id);
  return state?.owner===job && (!trackManual || state.track===byId('track').value) ? state : null;
}
// 只上报分类编号，不带路径、歌名和原文。编号和后台设备页的说明对应
const placeReasons=[/已有|其他素材|MP3/,/转场/,/序列已变化|序列或候选|音乐轨已变化|目标轨已变化/,/素材箱|拒绝导入/,/持续失效|no longer valid/,/锁定|覆盖编辑|裁短/,/确认写入/,/下载|Suno|桥接|登录/];
const placeReason=text=>placeReasons.findIndex(r=>r.test(text||''))+1 || 9;
function placementStep(clip,track,phase,text) {
  if ((phase==='error'||phase==='done') && typeof reportPanel==='function') reportPanel(phase,phase==='error' ? placeReason(text) : 0);
  placementStates.set(clip.id,{owner:job,track,phase,text});
  renderTakes();
}
async function runPlacement(clip,current,value) {
  const owner=job;
  let stage='检查音乐轨';
  const progress=message=>{
    stage=message;
    if(owner===job) placementStep(clip,value,'pending',message);
  };
  placing=true;
  libraryServer.player('hold',{on:true}).catch(()=>{});   // 写时间线时后台先不开网页、不扫波形
  try{
    progress(stage);
    if (trackSequence!==current.id) throw new Error('当前序列已变化，请先刷新。');
    return await placeChosen(clip,current,value,progress);
  } catch(error) {
    const why=stage+' · '+friendly(error);
    if(owner===job && placementState(clip)?.phase!=='done') placementStep(clip,value,'error',why);
    throw new Error(why);
  } finally {
    placing=false;
    libraryServer.player('hold',{on:false}).catch(()=>{});
  }
}
let placing=false;
// 正在写时间线，或面板看不见：定时的预载、扫波形、查状态都先歇着
const resting=()=>placing || document.hidden===true || byId('workspace').getBoundingClientRect().width===0;
async function placeChosen(clip,current,value,progress) {
  const owner=job;
  if (!owner || owner.sequence!==current.id || Math.abs(owner.duration-current.duration)>.005 ||
      !owner.clips.some(c=>c.id===clip.id && c.completed)) throw new Error('序列或候选已变化，请刷新后重试。');
  if (!value || !trackLabels.has(value)) throw new Error('请在「候选落轨」选择目标音乐轨，再点「导入时间线」。');
  const part=owner.parts ? owner.parts.find(p=>p.n===clip.part) : {n:0,start:0,end:current.duration};
  if (!part || !(part.start>=0 && part.end>part.start && part.end<=current.duration+.005)) throw new Error('分段时间已变化，请刷新。');
  const auto=!trackManual, name=v=>trackLabels.get(v);
  const makeSlot=(v,more)=>({label:name(v),id:clip.id,start:part.start,end:part.end,records:owner.placedMusic?.[v] || [],progress,...more});
  // 自动识别时，这条轨放不下就看别的音乐轨；手动选的轨不换
  const order=()=>auto ? [...new Set([value,...trackChoices.filter(t=>t.music).map(t=>String(t.index))])].filter(v=>trackLabels.has(v)) : [value];
  // 找一条能放的轨：{ v, slot } 或 { v, state }（已经放过）。都放不了就抛第一条轨的原因
  async function findTrack(more) {
    let why, free;
    for (const v of order()) {
      const slot=makeSlot(v,more);
      try {
        const state=await checkMusicSlot(ppro,current.sequence,Number(v),slot,current);
        if (state) return {v,state};
        free??={v,slot};
      } catch (error) { why??=error; }
    }
    if (!free) throw why;
    return free;
  }
  const same=()=>{ if (job!==owner || byId('track').value!==value) throw new Error('任务或目标轨已变化，未写入。'); };
  const moveTo=v=>{ if (v===value) return; same(); value=v; byId('track').value=v; };
  const found=await findTrack();
  if (found.state) {
    moveTo(found.v);
    await focusPlaced(current,part.start);
    if (found.state==='edited') {
      placementStep(clip,value,'edited','已在 '+name(value)+'，长度或位置和这一段不同，可能在 PR 里改过。已原样保留');
      notice('第 '+(clip.part||1)+' 首已在 '+name(value)+'，但和方案的长度或位置不同，可能是你在 PR 里改过。已原样保留，没有重写。');
      return 'edited';
    }
    placementStep(clip,value,'done','已在 '+name(value)+' · '+clock(part.start));
    notice('这版已在 '+name(value)+'，未重复写入。');
    return 'done';
  }
  notice('正在为 '+name(value)+' 准备所选配乐…');
  progress('正在准备本地音频');
  let {folder,name:file,bytes,kind}=await finalAudio(clip.id);
  same();
  const source=(await folder.getEntry(file)).nativePath;
  // MP3 先转成 WAV，长度才准；转不了再按 MP3 小心放（后面必须全空）
  if (kind!=='wav' && folder.remote) try {
    progress('正在把 MP3 转成 WAV');
    const made=await folder.render('decode',file,{to:'AX-Decode-'+String(clip.id).replace(/[^\w-]/g,'')+'.wav'});
    ownFiles.add(made.path);
    file=made.name; kind='wav'; bytes=undefined;
  } catch (error) { console.warn('MP3 转 WAV 没成功', error.message); }
  progress('正在处理音频');
  const raw=kind!=='wav', room=part.end-part.start;
  let path=source, whole=false, shape, spot, more={raw};
  if (!raw) {
    shape=await wavShape(folder,file,bytes);
    const seconds=shape.frames/shape.sampleRate;
    // 整首歌放得下才放整首，结尾能在 PR 里拉长；每次都要后面真的空着，不靠以前的结果放行
    if (seconds>room+.05 && shape.size<=100*1024*1024) try {
      spot=await findTrack({reach:part.start+seconds+.5});
      whole=true;
    } catch (error) { if (!error.useCut) spot=undefined; }
  }
  // 处理过的文件：整首，或裁到本段长度并带结尾淡出
  const process=async()=>{
    if (raw) return;
    const frames=whole ? shape.frames : Math.min(shape.frames,Math.floor(room*shape.sampleRate));
    const talk=dialogue.map(([a,b])=>[Math.max(0,a-part.start),(whole?b:Math.min(part.end,b))-part.start]).filter(([a,b])=>b>a);
    path=await renderWav(folder,file,shape,`MX-Suno-${owner.key}-${part.n}-${clip.id}-${Date.now()}.wav`,{frames,talk});
  };
  const put=async()=>{
    await process();
    same();
    // 处理音频要几秒，写之前按最新的时间线再挑一次轨
    if (!spot || spot.state) spot=await findTrack(more);
    if (spot.state) throw new Error('时间线刚才变了，这首已经在 '+name(spot.v)+'。');
    moveTo(spot.v);
    progress('正在写入 '+name(value)+' · '+clock(part.start));
    const result=await placeSegments(ppro,Number(value),[{path,seconds:part.start,end:part.end}],current,spot.slot);
    if (!result.done.length) throw Object.assign(new Error(result.failed[0]?.message || 'PR 未确认写入。'),{useCut:result.failed[0]?.useCut});
    return result.done[0];
  };
  let done;
  try { done=await put(); } catch (error) {
    if (!whole || !error.useCut) throw error;
    whole=false; spot=undefined;   // 还没写进时间线，换成裁好的再放
    done=await put();
  }
  const slot=spot.slot;
  owner.placedMusic ??= {};
  owner.placedMusic[value]=[...slot.records.filter(r=>r.at!==part.start),{...done,at:part.start,until:part.end,id:clip.id}];
  if (job!==owner) {notice('已放到原序列，请检查时间线。');return 'done';}
  placementStep(clip,value,'done','已导入 '+slot.label+' · '+clock(part.start));
  saveJob();
  const moved=await focusPlaced(current,part.start);
  const archive=await archivePlaced([archiveItem(clip,source,path,current)]);
  await showTracks();
  const cutShort=!raw && !whole && shape.frames/shape.sampleRate>room+.05;
  notice('已放到 '+slot.label+' · '+clock(part.start)+(moved?'，已定位。':'，播放头未移动。')+(done.short?'音频较短，尾部留空。':whole?'结尾可以在 PR 里拉长，没有自动淡出。':cutShort?'后面离别的素材太近，这次放的是裁好的，结尾拉不长。':'')+(raw?'MP3 未压低对白。':'')+archive);
  return 'done';
}
async function useAndPlace(clip) {
  if (busy) {notice('正在处理上一个操作，请稍后再试。');return;}
  if (!job?.clips.some(c=>c.id===clip.id && c.completed)) {notice('这首还没有生成完成。',true);return;}
  let value=byId('track').value;
  const owner=job;
  busy=true;
  try {
    stopSound();
    if (job.picks?.[clip.part ?? 0]!==clip.id) useTake(clip);
    const current=await currentEpisode();
    if (owner!==job) throw new Error('任务已变化，请重新选择。');
    if (!trackManual) { await showTracks(); value=aimTrack([clip]); }   // 刚在 PR 里挪过素材也按最新的算
    await runPlacement(clip,current,value);
  } catch (error) {
    if (owner===job && placementState(clip)?.phase!=='done') placementStep(clip,value,'error',friendly(error));
    notice(friendly(error),true);
  } finally {busy=false;refresh();}
}

function useTake(clip) {
  lastTake = clip.id;
  job.focusTake = clip.id;
  job.picks = { ...job.picks, [clip.part ?? 0]: clip.id };
  saveJob();
  refresh();
  showTake(clip.id);
}
// 切到候选页并滚到这一首
function showTake(id) {
  if (job) job.focusTake = id;
  showView('results');
  setTimeout(() => {
    if (view !== 'results' || job?.focusTake !== id) return;
    const card = takeNodes.find(n => n.result && n.id === id)?.card;
    if (!card) return;
    try { card.scrollIntoView({block:'center'}); }
    catch { byId('workspace').scrollTop = Math.max(0, (card.offsetTop || 0) - 35); }
  }, 30);
}

// 试听和正式素材分开排队。点击正在准备的版本时等待同一次请求。
const previews = new Map();
const downloads = new Map();
let playRequest = 0;
function loadTake(clip) {
  if (!previews.has(clip.id)) {
    previews.set(clip.id, preparePreview(clip).finally(() => previews.delete(clip.id)));
  }
  return previews.get(clip.id);
}

async function previewFile(clip) {
  if (batchFolder) {
    for (const kind of ['wav', 'mp3']) {
      const name = `${job.key}-${clip.id}-source.${kind}`;
      if (await exists(batchFolder, name)) return { path: (await batchFolder.getEntry(name)).nativePath, kind, folder: batchFolder, name };
    }
  }
  const folder = await fs.getTemporaryFolder();
  const bytes = await suno.preview(clip.id);
  const kind = String.fromCharCode(...bytes.slice(4,8)) === 'ftyp' ? 'mp4' : 'mp3';
  const path = await writeBytes(folder, `ax-preview-${clip.id}.${kind}`, bytes);
  return { path, kind };
}

// 本机有文件的，直接从文件算出完整波形。后台没开或正在更新时不算失败，过几秒再来
const waveBad = new Set();
let wavesBusy = false;
async function loadWaves() {
  const owner = job;
  const need = (clip) => { const path = clip && clip.peaks?.length !== BARS && localPath(clip); return path && !waveBad.has(path) ? path : ''; };
  if (wavesBusy || !owner?.clips?.some(need)) return;
  wavesBusy = true;
  try {
    for (const { id } of owner.clips) {
      const path = need(owner.clips.find((item) => item.id === id));
      if (!path) continue;
      const health = await libraryServer.health();
      if (!health || Hot.compare(String(health.version).replace('-rust', ''), NEED_BACKEND) < 0) return;
      try {
        const { peaks } = await libraryServer.player('peaks', { path, count: BARS });
        if (peaks?.length !== BARS) throw new Error('波形不完整');
        const now = owner.clips.find((item) => item.id === id);
        if (now) now.peaks = peaks;
        if (job === owner) { saveJob(); showSound(); }
      } catch {
        // 后台还在却算不出来，才是文件的问题：这首改为在线扫
        if (await libraryServer.health()) waveBad.add(path); else return;
      }
    }
  } finally { wavesBusy = false; }
}
async function preparePreview(clip) {
  if (clip.peaks && takePaths.has(clip.id)) return takePaths.get(clip.id);
  const owner = job;
  takeState.set(clip.id, 'loading');
  renderTakes();
  try {
    const { path, kind, folder, name } = await previewFile(clip);
    if (!clip.peaks) {
      const peaks = (await libraryServer.player('peaks', { path, count: BARS })).peaks;
      // 等待期间列表可能刷新过，按 id 找回当前这一条
      const now = owner.clips.find((item) => item.id === clip.id);
      if (now) now.peaks = peaks;
      if (job === owner) saveJob();
    }
    takeState.delete(clip.id);
    takePaths.set(clip.id, path);
    return path;
  } catch (error) {
    takeState.set(clip.id, friendly(error));
    throw error;
  } finally { renderTakes(); }
}

// 试听只记录每段峰值和上次播放位置，不保存音频。两处卡片同步更新。
function rememberSound(active, peaks, force = false) {
  const clip = job?.clips.find(c => c.id === active.id);
  if (!clip) return;
  if (Array.isArray(peaks) && peaks.length === BARS && !clip.peaks) {
    if (clip.onlinePeaks?.length !== BARS) clip.onlinePeaks = Array(BARS).fill(0);
    const wave = clip.onlinePeaks;
    for (let i=0;i<BARS;i++) wave[i] = Math.max(wave[i], Math.min(100, Number(peaks[i]) || 0));
  }
  clip.listenAt = Math.max(0, active.at || 0);
  if (force || !active.on || Date.now() - (active.saved || 0) >= 3500) {
    active.saved = Date.now();
    saveJob();
  }
}

async function followSound() {
  clearTimeout(soundTimer);
  if (!sound?.on) return;
  const active = sound;
  try {
    let now;
    try { now = await libraryServer.player('status'); active.missed = 0; } catch (error) {
      // 后台偶尔慢一拍不算失败，连着几次没回应才停；播放器自己报的错马上显示
      if (!/超时|HTTP|fetch|network|connect/i.test(error.message) || (active.missed = (active.missed || 0) + 1) > 4) throw error;
      if (sound === active && active.on) soundTimer = setTimeout(followSound, 400);
      return;
    }
    if (sound !== active || !active.on) return;
    if (active.buffering && !now.buffering && now.playing) notice('正在在线试听，点击进度条可跳转。');
    // 还没出声播放器就停了：说清楚没连上，不能一直挂着「正在连接」
    if (active.online && active.buffering && !now.buffering && !now.playing && !now.position)
      throw new Error(`这首没有连上，播放器已停止。${typeof backendOld==='function' && backendOld() ? `曲库后台还是旧版 ${backendSeen}，请先点上方「更新后台」。` : '再点一次试听重试。'}`);
    sound.buffering = now.buffering;
    sound.loadStage = now.buffering && now.stage
      ? (now.reconnected ? '自动重连 · ' : '') + now.stage + (now.clicks > 1 ? ' · 已重试播放' : '')
      : '';
    sound.length = now.length || sound.length;
    if (active.end && now.playing && now.position >= active.end) {
      now.playing=false;
      libraryServer.player('pause').catch(()=>{});
    }
    sound.on = now.playing;
    if (!now.playing && active.end) { active.ended=true; notice('选区试听结束，点 ▶ 重听，单击波形取消选区。'); }
    sound.at = now.playing ? now.position : (now.position >= now.length - 0.3 ? 0 : now.position);
    if (!now.buffering) {
      rememberSound(sound,now.peaks);
      if (sound.shelfId==='lib-list') noteLibWave(sound.id,now.peaks,!sound.online);
    }
  } catch (error) {
    if (sound === active && active.on) {
      sound.on = false;
      if (active.online && active.request === playRequest) offerPreviewRetry(active.clip, active.length ? active.at / active.length : 0, active.end && active.length ? active.end / active.length : undefined);
      takeState.set(active.id, friendly(error));
      renderTakes();
      notice(friendly(error),true);
    }
  }
  showSound();
  if (sound?.on) soundTimer = setTimeout(followSound, sound.buffering ? 180 : 250);
}

// 仅用于本机试听对照。切换时重建该曲的网页播放器，正常模式仍为原速播放。
let plainMode=false;
byId('listen-mode').addEventListener('click',async()=>{
  const old=sound;
  try {
    if (!plainMode && !(await libraryServer.player('warm-status',{})).supportsPlain)
      throw new Error(`原速直听需要 AX 曲库后台 ${NEED_BACKEND}，请到「设置 → 插件更新」更新。`);
    plainMode=!plainMode;
    byId('listen-mode').textContent=plainMode?'试听 · 原速直听':'试听 · 波形模式';
    if (sound===old && old?.on && old.online && old.length) {
      await playTake(old.clip,old.at/old.length,old.end ? old.end/old.length : undefined);
    } else notice(plainMode?'下次在线播放将用独立播放器，不扫波形。':'已恢复波形试听。');
  } catch(e){notice(friendly(e),true);}
});
byId('listen-login-go').addEventListener('click',async()=>{
  try {
    await libraryServer.player('login',{});
    notice('登录窗口已打开。登录好后关掉那个窗口，再点一次试听。');
  } catch(e){notice(friendly(e),true);}
});
async function playTake(clip, at, end) {
  clearPreviewRetry();
  let online = false;
  const owner = job;
  const request = ++playRequest;
  if (!clip.browse) lastTake = clip.id;
  try {
    // 卡片直接控制官方网页播放器。已落地的文件仍优先离线播放。
    let path = clip.local || takePaths.get(clip.id);
    if (!path && owner && !clip.browse && batchFolder && sound?.id !== clip.id && warmStates.get(clip.id)?.state !== 'ready') {
      for (const ext of ['wav','mp3']) {
        const name = `${owner.key}-${clip.id}-source.${ext}`;
        if (await exists(batchFolder,name)) { path = (await batchFolder.getEntry(name)).nativePath; break; }
      }
    }
    if (request !== playRequest || owner !== job) return;
    const length = sound?.id === clip.id ? sound.length : (warmStates.get(clip.id)?.duration || clip.duration);
    const offset = typeof at === 'number' ? at * (length || 0) : 0;
    takeState.delete(clip.id);
    if (!clip.browse) renderTakes();
    const range = end && length ? {end:end*length} : {};
    online = !path;
    const now = path ? await libraryServer.player('play', { path, at:offset, ...range })
      : await libraryServer.player('stream', { id:clip.id, at:offset, length, ...(plainMode ? {plain:true} : {}), ...range });
    if (job !== owner || request !== playRequest) {
      if (job !== owner && !sound) libraryServer.player('stop').catch(() => {});
      return;
    }
    sound = { id: clip.id, browse:clip.browse, shelfId:clip.shelfId, at: now.position ?? offset, length: now.length || length, on: now.playing };
    sound.buffering = now.buffering;
    sound.clip=clip;
    sound.online=!path;
    sound.request=request;
    sound.end = range.end;
    sound.started = Date.now();
    notice(now.buffering ? (now.reused ? '正在缓冲试听…' : '正在连接 Suno 在线播放器…') : '正在试听。点击进度条可跳转。');
    showSound();
    followSound();
  } catch (error) {
    if (request !== playRequest || job !== owner) return;
    if (online) offerPreviewRetry(clip, at, end);
    takePaths.delete(clip.id);   // 文件可能被删或移走，下次重新找
    const reason = /没有这个操作/.test(error.message) ? `在线试听需要 AX 曲库后台 ${NEED_BACKEND}，请到「设置 → 插件更新」更新。` : friendly(error);
    if (!clip.browse) { takeState.set(clip.id, reason); renderTakes(); }
    notice(reason, true);
  }
}

async function toggleTake(clip) {
  if (failedPreview?.clip.id === clip.id) return retryPreview(true);
  if (sound?.id === clip.id && sound.on) {
    playRequest++;
    const paused = sound;
    sound.on = false;
    clearTimeout(soundTimer);
    showSound();
    try { paused.at = (await libraryServer.player('pause')).position; } catch { /* 保留上次位置 */ }
    if (sound === paused) rememberSound(paused, null, true);
    showSound();
    return;
  }
  const back = sound?.id === clip.id && sound.length ? sound.at / sound.length : (clip.listenAt || 0) / (clip.duration || 1);
  const region=clip.browse && clip.shelfId!=='lib-list' ? null : regions.get(clip.id);
  const resume=sound?.id===clip.id && !sound.ended && region && back>=region.start && back<region.end;
  await playTake(clip, region && !resume ? region.start : back,region?.end);
}

function stopSound() {
  clearPreviewRetry();
  playRequest++;
  if (!sound) return;
  sound = null;
  showListenButtons();
  clearTimeout(soundTimer);
  libraryServer.player('stop').catch(() => {});
}

let failedPreview = null;
function clearPreviewRetry() {
  failedPreview = null;
  byId('preview-retry').style.display = 'none';
}
function offerPreviewRetry(clip, at, end) {
  failedPreview = { clip, at, end, owner:job, request:playRequest };
  byId('preview-retry').style.display = 'block';
  byId('retry-title').textContent = '暂时无法播放';
  byId('retry-info').textContent = '重新连接将检查后台登录并重试当前歌曲。';
  turnOff(byId('retry-check'), false);
  byId('retry-check').textContent = '重新连接';
  byId('retry-play').style.display = 'none';
}
function validRetry(item) {
  if (!item || item !== failedPreview) return false;
  if (item.owner === job && item.request === playRequest) return true;
  clearPreviewRetry();
  return false;
}
async function retryPreview(check) {
  const item = failedPreview;
  if (!validRetry(item) || item.busy) return;
  if (check) {
    item.busy = true;
    const button = byId('retry-check');
    turnOff(button, true);
    button.textContent = '检查中…';
    let b;
    try { b = await libraryServer._get('/bridge', 2500); } catch { b = null; }
    if (!validRetry(item)) return;
    item.busy = false;
    turnOff(button, false);
    button.textContent = '重新检查';
    const expired = b?.state === 'running' && b.loggedIn && typeof b.loginLeft === 'number' && b.loginLeft <= 0;
    if (expired || !b) {
      byId('retry-title').textContent = expired ? '后台登录已到期' : '无法检查后台登录';
      byId('retry-info').textContent = expired
        ? '请在曲库后台的「Suno 桥接」打开登录窗口，登录后点「重新保存下载登录」。下载登录与在线试听相互独立。'
        : '请确认 AX 曲库后台已启动并能响应。也可以直接重试试听。';
      byId('retry-play').style.display = 'block';
      return;
    }
  }
  await playTake(item.clip, item.at, item.end);
}
byId('retry-check').addEventListener('click', () => retryPreview(true));
byId('retry-play').addEventListener('click', () => retryPreview(false));
byId('retry-close').addEventListener('click', clearPreviewRetry);

// 波形颜色从左到右：黄 → 橙 → 红。没有数据的地方是灰线
const WAVE_COLORS = Array.from({ length: BARS }, (_, i) => {
  const stops = [[214, 226, 40], [250, 176, 24], [255, 112, 24], [240, 52, 32]];
  const x = i / (BARS - 1) * (stops.length - 1), k = Math.min(stops.length - 2, Math.floor(x));
  return `rgb(${stops[k].map((v, c) => Math.round(v + (stops[k + 1][c] - v) * (x - k))).join(',')})`;
});
// 每根的高度 0–1，没有数据的是 0。在线扫到的响度压缩过，先还原再比
function waveShape(clip) {
  const local = clip?.peaks, raw = local || clip?.onlinePeaks;
  if (!raw?.length) return Array(BARS).fill(0);
  const values = raw.map((v) => local ? v / 100 : (v / 100) ** 2);
  const top = Math.max(...values) || 1;
  // 旧任务存的格数少，按比例铺开
  return Array.from({ length: BARS }, (_, i) => (values[Math.floor(i * values.length / BARS)] / top) ** 1.1);
}
function paintWave(node, clip) {
  const seen = (clip?.peaks || clip?.onlinePeaks || []).join();
  if (node.waveSeen === seen) return;   // 没变就不动，滚动和播放时省事
  node.waveSeen = seen;
  waveShape(clip).forEach((v, i) => {
    const style = node.bars[i].style;
    style.height = Math.max(2, Math.round(v * 48)) + 'px';
    style.backgroundColor = v > 0 ? WAVE_COLORS[i] : '#3a3f4a';
  });
}

function showSound() {
  showListenButtons();
  showWarmNotes();
  for (const node of takeNodes) {
    const id = node.id;
    const mine = sound?.id === id ? sound : null;
    const clip = job?.clips.find(c => c.id === id);
    const region=regions.get(id);
    node.length=mine?.length || warmStates.get(id)?.duration || clip?.duration || node.length;
    if (!takeState.has(id)) node.note.textContent += region
      ? ' · 选区 '+(region.start*node.length).toFixed(1)+'–'+(region.end*node.length).toFixed(1)+' 秒 · ▶ 重听 / 单击取消'
      : ' · 单击定位 / 拖选试听';
    paintWave(node, clip);
    const at = mine?.at ?? clip?.listenAt ?? 0;
    node.head.style.display = at > 0 ? 'block' : 'none';
    node.head.style.left = Math.min(99.8, at / (mine?.length || node.length || 1) * 100).toFixed(2) + '%';
    node.range.style.display = region ? 'block' : 'none';
    if (region) {
      node.range.style.left = (region.start * 100).toFixed(2) + '%';
      node.range.style.width = ((region.end - region.start) * 100).toFixed(2) + '%';
    }
    node.play.textContent = mine?.on ? '❚❚' : takeState.get(id) === 'loading' ? '…' : '▶';
    node.time.textContent = mine?.on && mine.buffering ? `连接中 ${Math.floor((Date.now()-mine.started)/1000)} 秒` : `${mine ? `${clock(mine.at)} / ` : ''}${node.length ? clock(node.length) : ''}`;
  }
}

// 选区只用于试听，独立于落轨范围。两个页面按歌曲编号共享。
const regions = new Map();
let dragging;
function bindWave(wave,source) {
  const down = e => {
    if (dragging || e.button>0) return;
    const clip = typeof source==='function' ? source() : source;
    const {left,width}=wave.getBoundingClientRect();
    if (!width || !Number.isFinite(e.clientX)) return;
    dragging={clip,left,width,x:e.clientX,owner:job,previous:regions.get(clip.id)};
    e.preventDefault?.();
  };
  wave.addEventListener('pointerdown',down);
  wave.addEventListener('mousedown',down);
}
function selectWave(e,finish) {
  const d=dragging;
  if (!d || !Number.isFinite(e.clientX)) return;
  if (finish) dragging=null;
  if (job!==d.owner) {dragging=null;return;}
  const clip=d.clip;
  const pos=x=>Math.max(0,Math.min(1,(x-d.left)/d.width));
  const a=pos(d.x), b=pos(e.clientX);
  const start=Math.min(a,b), end=Math.max(a,b);
  const length=warmStates.get(clip.id)?.duration || clip.duration;
  const range=Math.abs(e.clientX-d.x)>=4 && (end-start)*length>=.2;
  // 歌曲库里单击只跳转，打好的 I/O 点留着；候选卡片单击取消选区
  const keep = clip.shelfId==='lib-list' ? d.previous : null;
  if (range) regions.set(clip.id,{start,end});
  else if (keep) regions.set(clip.id,keep);
  else regions.delete(clip.id);
  showSound();
  if (!finish) return;
  if (clip.shelfId==='lib-list') { libFocus=clip.id; if (range) queueCut(clip.id); }
  playTake(clip,range ? start : b,range ? end : keep && b<keep.end ? keep.end : undefined);
}
for (const type of ['pointermove','mousemove']) document.addEventListener(type,e=>selectWave(e,false));
for (const type of ['pointerup','mouseup']) document.addEventListener(type,e=>selectWave(e,true));
function cancelWave(){
  if(!dragging)return;
  const {clip,previous}=dragging;
  dragging=null;
  if(previous)regions.set(clip.id,previous);else regions.delete(clip.id);
  showSound();
}
document.addEventListener('pointercancel',cancelWave);
globalThis.addEventListener?.('blur',cancelWave);

// 这一首移除过几版：剩下的版本号不跟着变
const goneFrom = (n) => (job?.removed ?? []).filter((clip) => (clip.part ?? 0) === n).length;
function takeName(clip,version) {
  const title=String(clip.title || '').trim();
  const part=job?.parts?.find(p=>p.n===clip.part);
  const use=part?.use || (episode && job?.sequence===episode.id && clip.part ? pieces[clip.part-1]?.use : '');
  const fallback=String(use || '').split(/[，。；、：]/)[0].trim().slice(0,16) || ((episode?.name || '本集')+' · '+(clip.part?'第 '+clip.part+' 首':'整集配乐'));
  const name=title && title!==clip.id && !/^(?:untitled|无标题)(?: [0-9]+)?$/i.test(title) ? title : fallback;
  return (clip.completed?'':'生成中 · ')+(clip.lib?'歌曲库 · '+name:name+' · 版本 '+(clip.v || version+goneFrom(clip.part ?? 0)));
}
// 只拖已有本地原曲。独立手柄不占用波形事件，拖动也不会触发自动落轨。
const localPath = (clip) => takePaths.get(clip.id) || clip.local || (clip.lib && songs.find(s=>s.id===clip.id)?.local) || '';
function takeDragPath(clip) {
  const path=localPath(clip);
  if (!path || !/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(path) || /[\\/]ax-preview-/i.test(path)) return '';
  return dragPayload([path]) ? path : '';
}
// 27 之前的 PR 不能从面板拖歌：给一个「放到播放头」，效果相当于拖到播放头那里
async function toPlayhead(path, duration, title) {
  const value = byId('track').value;
  if (!value || !trackLabels.has(value)) throw new Error('请先在「候选落轨」选好音乐轨。');
  notice(`正在把「${title}」放到播放头…`);
  // 自动识别时，这条轨的播放头后面放不下，就试下一条音乐轨
  const order = trackManual ? [value] : [...new Set([value, ...trackChoices.filter((item) => item.music).map((item) => String(item.index))])];
  let placed, used;
  for (used of order) {
    try { placed = await placeAtPlayhead(ppro, Number(used), path, Number(duration), trackLabels.get(used)); break; }
    catch (error) { if (used === order.at(-1) || !error.full) throw error; }
  }
  await showTracks();
  notice(`已把「${title}」放到 ${stamp(placed.at)}，${trackLabels.get(used) ?? '所选轨'}。可在 PR 里撤销。`);
}
// 选段用整首素材放，前后才能拉长。PR 是否按出点、按入点放分开记，每个 PR 版本各一份：没试过 / 支持 / 不支持。
// 只用来省掉注定失败的尝试；「支持」也不代表可以盖到别的素材上，每次写入前都另外检查位置。
const rangeKind = (from) => (from < .05 ? 'out' : 'in');
const rangeKey = (kind) => `ax-range-${kind}-${host?.version || ''}`;
function rangeState(kind) {
  try {
    const now = localStorage.getItem(rangeKey(kind));
    if (now) return now === 'yes' ? 'supported' : now === 'no' ? 'unsupported' : 'unknown';
    // 1.5.74 以前不分入点出点：记过「不支持」的先不用入点，记过「支持」的重新核对
    return kind === 'in' && localStorage.getItem('ax-range-' + (host?.version || '')) === 'no' ? 'unsupported' : 'unknown';
  } catch { return 'unknown'; }
}
async function putRange(options) {
  const kind = rangeKind(options.from);
  const keep = (value) => { try { localStorage.setItem(rangeKey(kind), value); } catch { /* 下次再核对 */ } };
  if (rangeState(kind) === 'unsupported') throw Object.assign(new Error('这个版本的 PR 不支持。'), { useCut: true });
  try {
    const placed = await placeRange(ppro, options);
    if (placed.verified) keep('yes');
    return placed;
  } catch (error) {
    if (error.ignored) keep('no');
    throw error;
  }
}
// 整首的真实长度：WAV 看文件，别的用 Suno 给的
async function songLength(item) {
  if (!/\.wav$/i.test(item.local || '')) return Number(item.duration);
  const { frames, sampleRate } = await wavShape(await musicFolder(), item.local.split(/[\\/]/).pop());
  return frames / sampleRate;
}
// 返回 false 表示要改用切好的选段
async function rangeToPlayhead(item, region) {
  const value = byId('track').value;
  if (!value || !trackLabels.has(value)) throw new Error('请先在「候选落轨」选好音乐轨。');
  const total = await songLength(item);
  if (!(total > 0)) return false;
  const order = trackManual ? [value] : [...new Set([value, ...trackChoices.filter((one) => one.music).map((one) => String(one.index))])];
  let cut = false, full;
  for (const used of order) {
    try {
      const placed = await putRange({ index: Number(used), label: trackLabels.get(used), path: item.local, from: region.start * total, to: region.end * total, total });
      await showTracks();
      notice(`已把「${item.title}」的选段放到 ${stamp(placed.at)}，${trackLabels.get(used) ?? '所选轨'}。${placed.verified ? '前后可以在 PR 里拉长。' : 'PR 没给出素材入点，请听一下是不是你选的那段。'}`);
      return true;
    } catch (error) {
      // 这条轨后面放不下整首，看看别的音乐轨；都不行再用切好的
      if (error.useCut) cut = true; else if (error.full) full ??= error; else throw error;
    }
  }
  if (!cut && full) throw full;
  return false;
}

// ---------- 拖上去的选段换成整首 ----------
// 拖的只能是切好的文件。每拖一次单独盯一次：先记下时间线上已有的同一文件，只认之后新出现的那一个。
// 分不清是哪个、换了序列、动过，都不替换，切好的那段原样留着；项目面板里的素材不删。
const drops = new Set();
const dropMark = (clip) => `${clip.index}|${clip.at.toFixed(3)}|${clip.end.toFixed(3)}`;
function settleDrop(op, clips) {
  if (op.found || op.over) return;
  const left = clips.map(dropMark);
  let gone = 0;
  for (const mark of op.base) { const at = left.indexOf(mark); if (at < 0) gone++; else left.splice(at, 1); }
  if (!left.length) return;
  if (left.length > 1 || gone) op.over = true; else op.found = left[0];
}
function watchDrop(event, item, cut) {
  const op = { item, path: cut.path, length: cut.duration, from: cut.from, until: Date.now() + 45_000 };
  drops.add(op);
  // 松手后不会再等太久；拖到一半取消的，之后也不会误换
  const target = event.target, ended = () => { op.until = Math.min(op.until, Date.now() + 10_000); target.removeEventListener?.('dragend', ended); };
  target?.addEventListener?.('dragend', ended);
  return followDrop(op).finally(() => drops.delete(op));
}
async function followDrop(op) {
  const same = (other) => other !== op && other.path === op.path;
  try {
    const now = await clipsOnTimeline(ppro, op.path);
    // 上一次拖同一段的：现在还没出现，就是取消了，不能把这次的算给它
    for (const old of drops) if (same(old)) { if (old.base && old.seq === now.id) settleDrop(old, now.clips); if (!old.found) old.over = true; }
    op.seq = now.id;
    op.base = now.clips.map(dropMark);
  } catch { return; }
  while (!op.over && Date.now() < op.until) {
    await new Promise((done) => setTimeout(done, 1500));
    if (busy) { op.until = Math.max(op.until, Date.now() + 5000); continue; }
    if (op.over) return;
    let now;
    try { now = await clipsOnTimeline(ppro, op.path); } catch { continue; }
    if (now.id !== op.seq || busy) continue;   // 切到别的序列了，等切回来
    settleDrop(op, now.clips);
    if (op.over) return;
    if (!op.found) continue;
    const hits = now.clips.filter((clip) => dropMark(clip) === op.found), hit = hits[0];
    // 落下后挪过、剪过、改过速度的不动
    if (hits.length !== 1 || hit.altered || Math.abs(hit.end - hit.at - op.length) > .1 || hit.from > .05) return;
    busy = true;
    try {
      const total = await songLength(op.item), to = Math.min(total, op.from + hit.end - hit.at);
      const placed = await putRange({ index: hit.index, label: hit.label, path: op.item.local, from: op.from, to, total, swap: hit });
      for (const other of drops) if (same(other) && other.base) other.base = other.base.filter((mark) => mark !== op.found);
      notice(`「${op.item.title}」的选段已放好，${placed.verified ? '前后可以在 PR 里拉长。' : 'PR 没给出素材入点，请听一下是不是你选的那段。'}`);
    } catch (error) {
      if (error.moved) return;
      const safe = !error.written && !error.halt;
      notice(safe ? `「${op.item.title}」的选段已放好，但这次前后不能拉长：后面离别的素材太近，或这个 PR 版本不支持。` : friendly(error), !safe);
      if (error.halt) for (const other of drops) other.over = true;
    } finally { busy = false; refresh(); }
    return;
  }
}
async function playheadClick(button, work) {
  if (busy || button.disabled) { notice('正在处理上一个操作，请稍后再试。'); return; }
  turnOff(button, true);
  try { await work(); } catch (error) { notice(friendly(error), true); } finally { turnOff(button, false); }
}
function playheadButton(clip) {
  const node = part('button', 'take-head-place', '');
  const paint = () => { node.textContent = takeDragPath(clip) ? '放到播放头 · 原曲' : '下载后可放到播放头'; };
  node.addEventListener('click', () => playheadClick(node, async () => {
    const path = takeDragPath(clip);
    if (!path) throw new Error('请先下载这首音频。');
    await toPlayhead(path, clip.duration, clip.title || 'Suno');
  }));
  paint();
  return { node, paint };
}
function takeDragHandle(clip, result) {
  if (!clip.completed) return null;
  if (!canDragToTimeline) return result ? playheadButton(clip) : null;
  const owner=job, folder=batchFolder;
  const node=part('div','take-drag');
  let lastEnabled;
  function paint() {
    const enabled=!!takeDragPath(clip);
    if (enabled===lastEnabled) return;
    lastEnabled=enabled;
    node.setAttribute('draggable',enabled?'true':'false');
    node.className=enabled?'take-drag ready':'take-drag';
    node.textContent=enabled?'⠿  拖到时间线  ·  原曲，手动定位':result?'下载后可将原曲拖到时间线':'选版并下载后可拖动原曲';
  }
  node.addEventListener('dragstart',event=>{
    const local=takeDragPath(clip);
    if (!local || busy || job!==owner || !event.dataTransfer) {
      event.preventDefault?.();
      notice(!local?'请先下载这首音频。':'任务已变化或正在处理，请稍后再拖。',true);
      return;
    }
    dragSong(event,{local});
  });
  paint();
  // 重开面板时只查已授权文件夹，拖动手势必须同步提供本地路径。
  if (!takeDragPath(clip) && folder && owner?.key) {
    (async()=>{
      for (const ext of ['wav','mp3']) {
        const name=clip.lib ? fileName({...clip,title:clip.title || 'Suno'},ext) : owner.key+'-'+clip.id+'-source.'+ext;
        try {
          const entry=await folder.getEntry(name);
          if (job!==owner || batchFolder!==folder || takeDragPath(clip)) return;
          if (entry?.nativePath && !entry.isFolder) {
            takePaths.set(clip.id,entry.nativePath);
            paint();
            return;
          }
        } catch { /* 尚未下载或文件夹不可用 */ }
      }
    })();
  }
  return {node,paint};
}

function drawTake(box, clip, title, picked) {
  const result=box===byId('takes');
  const status=placementState(clip);
  const selected=job?.picks?.[clip.part ?? 0]===clip.id;
  const card = part('div', `take${selected ? ' picked' : ''}`);
  const head = part('div', 'take-head');
  const play = part('button', 'take-play', '▶');
  const time = part('span', 'take-time');
  const action=status?.phase==='pending' ? '导入中…' : status?.phase==='error' ? '重试导入' : status?.phase==='done' ? '已导入 · 定位' : status?.phase==='edited' ? '改过 · 定位' : '导入时间线';
  const use = part('button','take-use',result ? action : selected ? '已选 · 查看候选' : '用这版');
  turnOff(use, status?.phase==='pending');
  play.addEventListener('click', () => toggleTake(clip));
  if(result) use.addEventListener('click', () => useAndPlace(clip));
  else use.addEventListener('click',()=>{
    if (busy) {notice('正在处理上一个操作，请稍后再试。');return;}
    useTake(clip);
    notice('已选第 '+(clip.part||1)+' 首。点「导入时间线」放到目标音乐轨。');
  });
  const old = earlierTake(clip);
  head.append(play, part('span', 'take-title', title + (old ? ` · ${old} 生成` : '')), time);
  if (clip.completed) head.append(use);
  if (result && (picked || selected || clip.completed)) {
    const download = part('button', 'take-use', downloads.has(clip.id) ? '下载中…' : '下载');
    turnOff(download, downloads.has(clip.id));
    download.addEventListener('click', async () => {
      try {
        const file = await finalAudio(clip.id);
        notice(`已保存 ${file.name}，放到时间线时会复用。`);
      } catch (error) { notice(friendly(error), true); }
    });
    head.append(download);
  }
  if (result && clip.lib && !selected) {
    const pick = part('button', 'take-use', '选用');
    pick.addEventListener('click', () => {
      if (busy) {notice('正在处理上一个操作，请稍后再试。');return;}
      useTake(clip);
      notice('已选第 '+(clip.part||1)+' 首，批量导入时会用这首。');
    });
    head.append(pick);
  }
  if (clip.completed) {
    const drop = part('button', 'take-drop', '移除');
    drop.addEventListener('click', () => dropFromResults(clip));
    head.append(drop);
  }
  const wave = part('div', 'wave');
  const bars = [];
  for (let i = 0; i < BARS; i++) {
    const bar = part('div', 'tick');
    bars.push(bar);
    wave.append(bar);
  }
  const range = part('div', 'wave-range'), needle = part('div', 'wave-head');
  wave.append(range, needle);
  bindWave(wave,clip);
  card.append(head, wave);
  const drag=takeDragHandle(clip,result);
  if (drag) card.append(drag.node);
  const state = takeState.get(clip.id);
  const note = part('p','take-note',state === 'loading' ? '正在准备试听…' : state || (takePaths.has(clip.id) ? '点 ▶ 本地试听' : '点 ▶ 在线试听'));
  card.append(note);
  if (result && status) card.append(part('p','take-note placement-'+status.phase,status.text));
  box.append(card);
  takeNodes.push({ id: clip.id, card, note, drag, result: box === byId('takes'), bars, range, head: needle, play, time, length: clip.duration });
}

// ---------- 生成过程：提交 → Suno 写歌 → 出波形。Suno 不给百分比，只显示真实的步骤和已用时间 ----------
const makingStage = (n) => (submitting.has(n) ? 'send' : (n ? partMaking(n) : job?.status === 'generating' && !job.parts) ? 'wait' : '');
function drawMaking(box, n) {
  const stage = makingStage(n);
  const card = part('div', 'making');
  const steps = part('div', 'making-steps');
  ['提交', 'Suno 写歌', '预加载试听'].forEach((name, i) => {
    const at = stage === 'send' ? 0 : 1;
    steps.append(part('span', `making-step${i < at ? ' done' : i === at ? ' now' : ''}`, `${i < at ? '✓' : i + 1} ${name}`));
  });
  const text = part('p', 'making-text');
  card.append(steps, text);
  box.append(card);
  makingNodes.push({ n, stage, text });
}

function moveMaking() {
  const t = Date.now() / 1000;
  for (const node of makingNodes) {

    const used = Math.max(0, Math.floor(t - (job?.parts?.[node.n - 1]?.sent ?? job?.created ?? Date.now()) / 1000));
    const pair = latestPair(job?.clips || [],node.n);
    const count = pair.filter(c=>warmStates.get(c.id)?.state==='ready').length;
    const text = node.stage === 'send' ? '正在提交给 Suno…'
      : `Suno 正在写${node.n ? `第 ${node.n} 首` : '整集配乐'} · 已用 ${clock(used)} · ${pair.length ? '已预加载 '+count+'/'+pair.length+' 版 · ' : ''}${used > 300 ? '比平时久，还在等，不用重新点' : '一般 1–3 分钟'}`;
    if (node.text.textContent !== text) node.text.textContent = text;
  }
}
setInterval(() => { try { if (!scrollingNow() && (makingNodes.length || takeNodes.some((node) => node.waiting))) moveMaking(); } catch { /* 下一帧再画 */ } }, 140);

// 「配乐方案」页每首下面：正在生成就放动画，好了就地换成波纹
// 这一首里不是最近这次生成的版本：返回生成时间，是最近这次的返回空
const BATCH = 10 * 60000;
const madeAt = (clip) => Date.parse(clip.created_at ?? clip.created ?? '') || 0;
function earlierTake(clip) {
  const at = madeAt(clip), n = clip.part ?? 0;
  if (clip.lib || !at) return '';
  const now = makingStage(n) ? Date.now() : Math.max(...job.clips.filter((item) => !item.lib && (item.part ?? 0) === n).map(madeAt));
  if (!clip.regrouped && now - at <= BATCH) return '';
  const day = new Date(at), two = (v) => String(v).padStart(2, '0');
  return `${two(day.getMonth() + 1)}-${two(day.getDate())} ${two(day.getHours())}:${two(day.getMinutes())}`;
}
function renderMade() {
  const matching = job && episode && job.sequence===episode.id && sameSplit(episode);
  for (const n of [0,...PIECES]) {
    const mine=matching && Boolean(n)===Boolean(job.parts);
    const box = byId(`made-${n}`);
    while (box.firstChild) box.removeChild(box.firstChild);
    if (makingStage(n) === 'send' || (mine && makingStage(n))) drawMaking(box, n);
    if (!mine) continue;
    const all = job.clips.filter((clip) => (clip.part ?? 0) === n);
    const picked = n ? partPicks().find((pick) => pick.part.n === n)?.clip : chosenClip();
    const made = all.filter((clip) => !clip.lib);
    if (made.length && made.every((clip) => clip.failed)) box.append(part('p', 'take-note', 'Suno 没生成出来，可以改改提示词再试一次。'));
    const shown = all.map((clip, i) => ({ clip, name: takeName(clip,i+1), old: earlierTake(clip) }))
      .filter(({ clip }) => !clip.lib && (clip.completed || warmStates.get(clip.id)?.state==='ready'));
    // 这次生成的在前，以前生成的单独放在下面
    for (const { clip, name, old } of shown) if (!old) drawTake(box, clip, name, clip.id === picked?.id);
    const before = shown.filter(({ old }) => old);
    if (before.length) box.append(part('p', 'take-note', '本集以前生成过的（不是这次的，没有再扣积分，不要可以移除）'));
    for (const { clip, name } of before) drawTake(box, clip, name, clip.id === picked?.id);
  }
}

// 新任务每段只预载最新两版，歌曲库的曲目按需播放。先发编号，不等生成轮询结束。
const warmStates = new Map();
let checkingWarm = false;
function latestPair(clips,n) {
  return clips.filter(c => (c.part || 0) === n && c.id && !c.lib && !c.failed).slice(-2);
}
function warmVersions(clips, shelf=false) {
  for (const clip of clips) {
    if (!clip.id || (clip.lib && !clip.waveOnly) || clip.failed || takePaths.has(clip.id)) continue;
    const pending = !clip.completed, prev = warmStates.get(clip.id);
    // 推荐时只预载、没扫波形的，进了候选要重新申请扫
    if (prev && !(prev.shelf && !shelf) && prev.pending === pending && Date.now()-prev.sent < (prev.state === 'offline' || prev.state==='idle' ? 15000 : 240000)) continue;
    const record = { ...prev, shelf, pending, sent:Date.now(), state:prev?.state === 'ready' ? 'ready' : 'loading' };
    warmStates.set(clip.id,record);
    libraryServer.player('warm',{id:clip.id,length:clip.duration,pending,...(prev?.complete || (clip.scanned && clip.onlinePeaks?.length===BARS) ? {scanned:true} : {}),...(shelf ? {quick:true} : {}),...(typeof plainMode!=='undefined' && plainMode ? {plain:true} : {})}).then(result => {
      record.state = result.ready ? 'ready' : 'loading';
    }).catch(() => {record.state='offline';});
  }
}
function warmPairs() {
  if (!job?.clips) return;
  const pairs = [0,...PIECES].flatMap(n => latestPair(job.clips,n));
  const current = new Set(pairs.map(c=>c.id));
  for (const [id,r] of warmStates) if (!r.shelf && !current.has(id) && Date.now()-r.sent > 60000) warmStates.delete(id);
  warmVersions(pairs);
  warmLibrary();
}
// 从歌曲库加进候选、本机又没有文件的，也在后台扫出完整波形
function warmLibrary() {
  if (typeof localPath !== 'function') return;
  const waiting = job.clips.filter((c) => c.lib && c.completed && (!localPath(c) || waveBad.has(localPath(c))) && c.peaks?.length !== BARS && !(c.scanned && c.onlinePeaks?.length === BARS)).slice(0,3);
  warmVersions(waiting.map((c) => ({ id: c.id, duration: c.duration, completed: true, lib: true, waveOnly: true })));
}
// 推荐不要求先生成任务。只为当前可见的推荐申请空闲播放器，避免驱逐候选。
function shelfTargets() {
  if (typeof view==='undefined' || view!=='score' || typeof byId!=='function') return [];
  const bounds=byId('workspace').getBoundingClientRect();
  const visible=new Map();
  for (const n of [0,...PIECES]) {
    for (const {id,button,song} of byId('shelf-'+n)?.listenButtons || []) {
      if (!id || song.local || takePaths.has(id) || songs.some(s=>s.id===id && s.local)) continue;
      const rect=button.getBoundingClientRect();
      if (rect.width>0 && rect.bottom>bounds.top && rect.top<bounds.bottom && !visible.has(id))
        visible.set(id,{id,duration:song.duration,completed:true});
    }
  }
  return [...visible.values()].slice(0,3);
}
function warmShelf(items,targets) {
  const used=new Set(items.map(i=>i.id));
  for (const [id,r] of warmStates) {
    if (r.state==='loading' && Date.now()-r.sent<4000) used.add(id);
    if (r.shelf && Date.now()-r.sent>300000 && !used.has(id)) warmStates.delete(id);
  }
  for (const c of targets) {
    const prior=warmStates.get(c.id);
    if (prior && !prior.shelf && prior.state!=='idle') continue;
    const item=items.find(i=>i.id===c.id);
    if (item) {
      if (!prior) warmStates.set(c.id,{shelf:true,pending:false,sent:Date.now(),state:item.failed?'failed':item.ready?'ready':'loading'});
      continue;
    }
    if (used.size>=10 || sound?.id===c.id || (prior && Date.now()-prior.sent<15000)) continue;
    warmVersions([c],true);
    const r=warmStates.get(c.id);
    if (r) r.shelf=true;
    used.add(c.id);
  }
}
async function checkWarm() {
  if (checkingWarm) return;
  const targets=shelfTargets();
  if (!targets.length && !(typeof libAsked!=='undefined' && libAsked.size) && (!job || !warmStates.size)) return;
  checkingWarm=true;
  try {
    const owner = job;
    const result = await libraryServer.player('warm-status',{});
    if (job !== owner || !Array.isArray(result.items)) return;
    for (const [id,r] of warmStates) {
      const item=result.items.find(i=>i.id===id);
      if (item) {
        r.state=item.failed ? 'failed' : item.ready ? 'ready' : item.parked ? 'parked' : item.queued ? 'queued' : 'loading';
        r.stage=item.stage;
        r.buffer=item.buffer;
        r.duration=item.duration;
        r.scan=item.complete ? 100 : item.duration ? Math.min(99,Math.floor(100*item.scan/item.duration)) : 0;
        if (typeof libAsked!=='undefined' && libAsked.has(id)) noteLibWave(id,item.peaks,false,item.complete);
        const clip=job?.clips.find(c=>c.id===id);
        if (clip && item.peaks?.length===BARS && item.peaks.some(Boolean)) {
          clip.onlinePeaks=item.peaks.map((v,i)=>Math.max(v,clip.onlinePeaks?.length===BARS ? clip.onlinePeaks[i] : 0));
          if (!clip.duration && item.duration) clip.duration=item.duration;
          if (item.complete && !r.complete) {r.complete=clip.scanned=true;saveJob();}
        }
      }
      else if (r.state==='offline') continue;
      else if (Date.now()-r.sent>3000) r.state='idle';
    }
    if (targets.length) warmShelf(result.items,shelfTargets());
    if (job?.status === 'generating' || [...warmStates.values()].some(r=>r.state==='offline')) warmPairs();
    if (typeof showSound==='function') {
      if (plainMode && !result.supportsPlain) {plainMode=false;byId('listen-mode').textContent='试听 · 波形模式';}
      warnBackend(!result.scheduled);
      byId('listen-login').style.display=result.guest?'flex':'none';
      if (job?.status==='generating') renderTakes();
      showSound();
    } else showWarmNotes();
  } catch {
    if (typeof byId==='function') {
      const h=await libraryServer.health();
      warnBackend(Boolean(h && /^2\.6\.[0-5]\b/.test(h.version)));
    }
    for (const r of warmStates.values()) r.state='offline';
    if (typeof showListenButtons==='function') showListenButtons();
    showWarmNotes();
  } finally { checkingWarm=false; }
}
function warnBackend(old) {
  const p=byId('warm-warning');
  p.textContent=old ? `曲库后台版本较旧，试听可能不稳定。请到「设置 → 插件更新」更新到 ${NEED_BACKEND}。` : '';
  p.style.display=old?'block':'none';
}
function showWarmNotes() {
  for (const node of takeNodes) {
    node.drag?.paint();
    if (!node.note || takeState.has(node.id)) continue;
    if (takePaths.has(node.id)) {node.note.textContent='本地试听';continue;}
    const r=warmStates.get(node.id);
    const state=r?.state;
    const playing=sound?.id === node.id && sound.on;
    const label = playing ? (sound.buffering ? (sound.loadStage || '缓冲中…') : '正在试听')
      : state==='ready' ? '可试听' : state==='parked' ? '波形已就绪，点 ▶ 连接试听' : state==='queued' ? '等待预载，点播放优先连接' : state==='loading' ? '预加载中，可直接点播放'
      : state==='failed' ? '预加载未完成，点 ▶ 重试' : '点 ▶ 在线试听';
    const phase = !playing && (state==='failed' || state==='loading') && r?.stage ? ' · '+r.stage : '';
    const message = label + phase + (plainMode ? ' · 原速直听，不扫描波形' : state==='ready' && r.buffer!=null ? ' · 音频缓冲 '+r.buffer+'% · 波形 '+(r.scan||0)+'%' : '');
    if (node.note.textContent !== message) node.note.textContent=message;
  }
}
setInterval(()=>{if(!resting())void checkWarm();},1200);
setInterval(()=>{if(resting())return;void loadWaves();if(job?.clips)warmLibrary();},4000);
function renderTakes() {
  warmPairs();
  if (sound && !sound.browse && !job?.clips.some((clip) => clip.id === sound.id)) stopSound();
  const ready = (job?.clips ?? []).filter((clip) => clip.completed);
  const seen = JSON.stringify([job?.key, job?.status, job?.picks, byId('track').value,ready.map(c=>placementState(c)?.text), ready.map((clip) => [clip.id, clip.title,clip.duration, Boolean(clip.peaks), takeState.get(clip.id), downloads.has(clip.id)]), chosenClip()?.id,
    [0, ...PIECES].map(makingStage), job?.clips.map(clip=>[clip.id,Boolean(clip.failed),warmStates.get(clip.id)?.state==='ready']), Boolean(job && episode && sameSplit(episode))]);
  if (seen === takesSeen) return;
  takesSeen = seen;
  takeNodes = [];
  makingNodes = [];
  const box = byId('takes');
  while (box.firstChild) box.removeChild(box.firstChild);
  const picks = partPicks();
  for (const { part: piece, clip: picked } of picks) {
    box.append(part('p', 'piece-title', `第 ${piece.n} 首 · ${clock(piece.start)}–${clock(piece.end)}`));
    const all = job.clips.filter((clip) => clip.part === piece.n);
    const made = all.filter((clip) => !clip.lib);
    if (makingStage(piece.n)) drawMaking(box, piece.n);
    else if (made.length && made.every((clip) => clip.failed)) box.append(part('p', 'take-note', 'Suno 没生成出来'));
    all.forEach((clip, i) => { if (visibleResult(clip) && (clip.completed || warmStates.get(clip.id)?.state==='ready')) drawTake(box, clip, takeName(clip,i+1), clip.id === picked?.id); });
  }
  if (makingStage(0)) drawMaking(box, 0);
  if (!job?.parts) (job?.clips || []).filter(c=>c.completed || warmStates.get(c.id)?.state==='ready').forEach((clip, i) => visibleResult(clip) && drawTake(box, clip, takeName(clip,i+1), clip.id === chosenClip()?.id));
  renderMade();
  showWarmNotes();
  moveMaking();
  showSound();
  void loadWaves();

}

// 先按剧情点拼一份草稿，再让模型按音乐 skill 重写；模型没写成就留着草稿，返回原因
async function writeWithSkill(current) {
  const whole = !threeMode();
  if (whole) byId('prompt').value = makePrompt(current.duration, textOf('brief'), textOf('cues'));
  else writePieces(current.duration);
  try {
    const model = await requireLlm();
    notice(`正在用 ${model} 按音乐 skill 写提示词（约 20–60 秒）…`);
    const made = await writeSunoPrompts({
      ask: askModel, duration: current.duration, name: current.name, brief: textOf('brief'), cues: cuesInCut(current.duration),
      marks: cueMarks, synopsis: textOf('synopsis'), whole, cut: await cutNow(),
    });
    rewriteOf = undefined;
    if (whole) byId('prompt').value = made[0].prompt; else usePieces(made);
    showRewrite();
    return '';
  } catch (error) { rewriteOf = current.id; showRewrite(); return friendly(error); }
}

on('write-prompt', async () => {
  const current = await currentEpisode();
  const failed = await writeWithSkill(current);
  const count = threeMode() ? `${pieces.length} 份` : '';
  notice(failed ? `没能按音乐 skill 写：${failed} 先放了按剧情点拼的草稿，可以再点一次。` : `${count}提示词已写好，可修改后再生成。`, Boolean(failed));
});

// 以前分析的集没有 UPM 方案：单独补，不动提示词
on('upm-plan', async () => {
  const current = await currentEpisode();
  if (!threeMode() || !pieces.length) throw new Error('还没有分段：先点「分析本集」。');
  const split = () => JSON.stringify(pieces.map((piece) => [piece.start, piece.end]));
  const before = split();
  const model = await requireLlm();
  notice(`正在用 ${model} 写 UPM 找歌方案（约 20–60 秒）…`);
  const plans = await writeUpmPlans({ ask: askModel, duration: current.duration, name: current.name, brief: textOf('brief'),
    cues: cuesInCut(current.duration), marks: cueMarks, synopsis: textOf('synopsis'), pieces, cut: await cutNow() });
  if (episode?.id !== current.id || split() !== before) throw new Error('分段刚才变了，请再点一次。');
  usePieces(pieces.map((piece, i) => ({ ...piece, upm: plans[i] ?? piece.upm })));
  keepEpisode();
  const missing = plans.filter((plan) => !plan).length;
  notice(missing ? `UPM 方案写好了，还有 ${missing} 首没写出来，可以再点一次。` : 'UPM 方案写好了，在每首下面。', Boolean(missing));
});

on('srt', async () => {
  const current = await currentEpisode();
  const file = await fs.getFileForOpening({ types: ['srt'] });
  if (!file) return;
  const text = await file.read({ format: storage.formats.utf8 });
  dialogue = srtTimes(text, current.duration);
  srtText = text;
  autoSrt = false;
  if (chosen()) { Object.assign(chosen(), { srt: text, srtName: file.name, srtOf: current.id }); saveSeason(); }
  if (['srt', 'auto'].includes(byId('local-source').value)) resetLocalAnalysis();
  byId('subtitles').textContent = `已读 ${file.name}：${dialogue.length} 段对白`;
});

on('generate', async () => {
  const current = await currentEpisode();
  const three = threeMode();
  if (current.duration < 15 || (!three && current.duration > 360)) throw new Error('Suno 整集配乐支持 15–360 秒的序列。');
  if (!await showConnection()) { showView('settings'); throw new Error(connectHint()); }
  const prompt = textOf('prompt').trim();
  if (!three && !wholeJob()) throw new Error('每集固定 3–5 首，不再新生成整集一首。请把「怎么生成」改成按剧情转折分段。');
  if (!three && (!prompt || prompt.length > 3000)) throw new Error('请先写 1–3000 字符的提示词。');
  const sending = three ? partsToSend(current) : [];
  // 扣积分：第一次点只提示，5 秒内再点才真的提交
  // 确认之后换了序列、方式、首数或提示词，要重新确认，不按旧的确认扣
  const asking = JSON.stringify([current.id, three ? sending : prompt]);
  if (!confirmTimer || confirmed !== asking) {
    clearTimeout(confirmTimer);
    confirmed = asking;
    byId('generate').textContent = three ? `再点一次确认（提交 ${sending.length} 首，扣 ${sending.length} 次积分）` : '再点一次确认（会扣 Suno 积分）';
    confirmTimer = setTimeout(() => { confirmTimer = undefined; byId('generate').textContent = generateLabel(); }, 5000);
    return;
  }
  clearTimeout(confirmTimer);
  confirmTimer = undefined;
  byId('generate').textContent = generateLabel();
  if (three) { await generatePieces(current, sending); return; }
  notice('正在提交给 Suno…');
  const key = `ax-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const ids = await suno.generate({ prompt, duration: current.duration, key });
  warmVersions(ids.map(id=>({id})));
  const kept = keptSongs(current);
  job = { key, sequence: current.id, duration: current.duration, prompt, status: 'generating', picks: keptPicks(kept), clips: [...ids.map((id) => ({ id })), ...kept], created: Date.now() };
  saveJob();
  showView('results');
  schedulePoll();
  notice('已提交，Suno 一般 1–3 分钟出 2 个版本。');
});

// ---------- 剧情分析：模型在曲库后台设置，没填 Key 就用本机已登录的 GPT ----------
async function showLlm() {
  const status = await libraryServer.llm();
  byId('llm-status').textContent = status ? `剧情分析：${status.message}` : '剧情分析：打开曲库后台后可用。';
  byId('analyze').textContent = `分析本集${status?.ready ? `（${status.label}）` : ''}`;
  return status;
}

// 能用就返回模型名；不能用时按 hint 报错
async function requireLlm(hint = '') {
  const status = await showLlm();
  if (!status) throw new Error(`剧情分析要用曲库后台（2.4 以上）。先打开「AX曲库后台」。${hint}`);
  if (!status.ready) throw new Error(status.message + hint);
  return status.label;
}
// 当前时间线的真实剪辑；读不到就只按剧本和字幕
async function cutNow() {
  await loadSpeech();   // 剪辑刚改过的话，用最新的同步结果
  const cut = await readCut(ppro).catch(() => undefined);
  return cut && { ...cut, inner: speech?.inner, extra: speech?.extra };
}
// 画面以内的剧情点。以前按撑长的序列分析的，超出的不用
const cuesInCut = (duration) => cueRows(textOf('cues')).filter((cue) => cue.time < duration - 1);
const askModel = (messages, temperature) => libraryServer.ask(messages, temperature);

// 按实际步骤推进，模型等待时只更新用时，不猜测生成百分比。
let analysisTimer;
function analysisStage(step, title, done = false) {
  clearInterval(analysisTimer);
  const start = Date.now();
  const draw = () => {
    byId('analysis-label').textContent = `第 ${step}/4 步 · ${title}` + (done ? '' : ` · 已用 ${Math.floor((Date.now()-start)/1000)} 秒`);
  };
  byId('analysis-progress').style.display = 'block';
  byId('analysis-fill').style.width = ((done && step === 4 && title.indexOf('未完成') < 0 ? 4 : step - 1) * 25) + '%';
  draw();
  if (!done) analysisTimer = setInterval(draw,1000);
}
on('analyze', async () => {
  let step = 1;
  analysisStage(step,'读取时间线和台词');
  try {
  const current = await currentEpisode();
  analysisStage(1,'读取时间线和台词');
  const model = await requireLlm();
  notice(`正在用 ${model} 分析本集（约 10–60 秒）…`);
  const cut = await cutNow();
  analysisStage(step = 2, `${model} 分析剧情转折点`);
  const result = await analyzeEpisode({
    ask: askModel,
    cut, duration: current.duration, name: current.name, srt: srtText, synopsis: textOf('synopsis'),
  });
  analysisStage(step = 3, '保存剧情点');
  byId('brief').value = result.brief;
  byId('cues').value = result.cues;
  byId('prompt').value = result.prompt;
  cueMarks = result.marks;
  pickedCue = null;
  pickedRow = null;
  editingScript = false;
  if (chosen()) { chosen().stale = false; season.seqs[current.id] = season.current; }
  keepEpisode();   // 剧情点先存下，写提示词时出错也不用重新分析
  await persistDraft(true);
  analysisStage(step = 4, `${model} 编写配乐提示词`);
  const failed = await writeWithSkill(current);
  analysisStage(4, failed ? '已保留草稿，提示词可重试' : '分析完成', true);
  const review = result.plan.cues.filter((cue) => cue.confidence === 'review').length;
  notice(`分析完成：${result.plan.cues.length} 个剧情点（时间线时间）${review ? `，${review} 个待确认` : ''}。${threeMode() ? `${pieces.length} 份` : ''}提示词${failed ? `没能按音乐 skill 写（${failed}），先放了草稿，可以点「按音乐 skill 写提示词」再试` : '已按音乐 skill 写好，看一眼再点生成'}。`, Boolean(failed));
  } catch (error) {
    analysisStage(step, '此步未完成，请查看下方提示', true);
    throw error;
  }
});

on('restore', async () => {
  await syncSequence();
  if (job) {
    if (job.parts && !pieces.length) usePieces(job.parts.map(({ start, end, prompt }) => ({ start, end, prompt })));
    else if (!job.parts && !textOf('prompt')) byId('prompt').value = job.prompt ?? '';
    if (job.status === 'generating') schedulePoll();
  }
  notice(job ? '已恢复本集最近一次任务。' : '本集还没有生成任务。');
});

// 返回 { folder, name, bytes, kind }。Suno 给的是 wav；旧任务可能存过 mp3（kind='mp3'，不能自动处理）
function finalAudio(id) {
  if (!downloads.has(id)) {
    downloads.set(id, sourceWav(id).then(async file => {
      takePaths.set(id, (await file.folder.getEntry(file.name)).nativePath);
      takeState.delete(id);
      return file;
    }).finally(() => { downloads.delete(id); renderTakes(); }));
    renderTakes();
  }
  return downloads.get(id);
}

async function sourceWav(clipId, quiet) {
  const { key } = job;
  const shelf = job.clips.find((clip) => clip.id === clipId && clip.lib);
  if (shelf) return shelfFile(shelf);
  const folder = await musicFolder();
  if (!folder) throw new Error('请选择保存位置后再下载。');
  for (const kind of ['wav', 'mp3']) {
    const name = `${key}-${clipId}-source.${kind}`;
    if (await exists(folder, name) || await restoreCachedMusic(folder, name, 'audio')) {
      return { folder, name, kind, ...(folder.remote ? {} : { bytes: await readBytes(folder, name) }) };
    }
  }
  const name = `${key}-${clipId}-source.wav`;
  let bytes;
  try {
    if (!quiet) notice('正在从 Suno 下载 WAV…');
    bytes = await suno.download(clipId, 'wav');
  } catch (error) {
    // 需额度 / 还没备好的歌，Suno 的 MCP 不给直链。回退本地桥接：用你自己的 Chrome+cookie 从播放器录，不花额度。
    const diag = await bridgeReady();
    if (!diag.ready) throw error;   // 桥接没就绪，保留原来的「需要网页下载」提示
    notice('本地桥接正在录这首歌（不花额度），录完自动出波形，请稍候…');
    const result = await bridge.download({ url: `https://suno.com/song/${clipId}`, outDir: folder.nativePath, format: 'wav' });
    if (!result.ok || !result.files.length) {
      const after = await bridge.diagnose();
      throw new Error(`本地桥接没录成功：${result.message}。${after.ready ? '登录没问题，稍后重试即可' : after.hint}`);
    }
    // 桥接按歌名存，搬成插件认识的文件名再读回来
    const saved = result.files[0].path.split(/[\\/]/).pop();
    if (saved !== name) {
      try { await (await folder.getEntry(saved)).moveTo(folder, { newName: name, overwrite: true }); } catch { /* 同名或已被搬走 */ }
    }
    bytes = await readBytes(folder, name);
  }
  inspectWav(bytes);
  await writeBytes(folder, name, bytes);
  return { folder, name, kind: 'wav', bytes };
}

on('preview', async () => {
  await currentEpisode();
  const clipId = job?.clips.find((clip) => clip.id === lastTake && clip.completed)?.id ?? chosenClip()?.id;
  if (!job || !clipId) throw new Error('请先选一个已完成的版本。');
  const owner = job;
  stopSound();
  const path = takePaths.get(clipId) || await loadTake(job.clips.find(item => item.id === clipId));
  if (owner !== job) return;
  await playScore(ppro, path);
  notice('已在源监视器播放。');
});

on('import', async () => {
  const current=await currentEpisode();
  await importPieces(current,byId('track').value);
});

// ---------- 歌曲库：列表、勾选、试听、下载并导入本集、网页下载自动导入 ----------
const folderPreference = 'ax-suno-batch-folder';
let batchFolder;
let batch;
let songs = [];          // [{id,title,duration,created,style,page,checked,free}]

function showBatchSource() {
  const source = byId('batch-source').value;
  byId('batch-query-field').style.display = source === 'search' ? 'block' : 'none';
  byId('batch-ids-field').style.display = source === 'ids' ? 'block' : 'none';
  byId('batch-limit-field').style.display = source === 'ids' ? 'none' : 'block';
}

// 下载格式：默认 WAV，手动改过就记住
const formatKey = 'ax-download-format-suno';
let musicFormat = 'wav';
const downloadFormat = () => musicFormat;
function showFormat() {
  let saved = '';
  try { saved = localStorage.getItem(formatKey) || ''; } catch { /* 用默认 */ }
  musicFormat = ['mp3', 'wav'].includes(saved) ? saved : 'wav';
}
const isFormat = (path, format) => String(path ?? '').toLowerCase().endsWith(`.${format}`);

// 桥接下载前体检；下载登录到期就先让后台续好，不拦下载
async function bridgeReady() {
  const diag = await bridge.diagnose();
  if (!['login-expired', 'login-not-session'].includes(diag.reason)) return diag;
  notice('下载登录到期了，正在自动续期…');
  try { await libraryServer.renewLogin(); } catch (error) {
    return { ...diag, hint: `下载登录自动续期没成功：${friendly(error).replace(/。$/, '')}` };
  }
  return bridge.diagnose();
}

// 桥接按「歌手 - 歌名」存，同名的两版会互相覆盖；改成带歌曲编号的名字，刷新后也认得出
async function keepBridgeFile(folder, item, path, format) {
  const target = fileName(item, format);
  try {
    const entry = await folder.getEntry(path.split(/[\\/]/).pop());
    if (entry.name === target) return entry.nativePath;
    await entry.moveTo(folder, { newName: target, overwrite: true });
    return (await folder.getEntry(target)).nativePath;
  } catch { return path; }
}

// ---------- 歌曲类型和提示词：勾选就自动分类，并把风格描述存进后台 ----------
let songNotes = new Map();   // id → { id, title, prompt, tags, custom }
let noteQueue = Promise.resolve();
const typeText = (note) => (note.tags.length ? note.tags.map((tag) => moodLabel(tag)).join('、') : '没认出来，请在右边选一个');

async function loadSongNotes() {
  const list = await libraryServer.songs();
  if (list) songNotes = new Map(list.map((note) => [note.id, note]));
  renderPresets();
  return Boolean(list);
}

function songChips(item) {
  const note = songNotes.get(item.id);
  const tags = note?.tags?.length ? note.tags : shelfTrack({ ...item, tags: [], prompt: item.prompt || item.style || '' }).tags ?? [];
  return tags.map((id) => MOOD_BY_ID.get?.(id)?.label ?? MOOD_BY_ID[id]?.label).filter(Boolean).slice(0, 3);
}
function renderSongTags(item) {
  const line = item.tagLine;
  if (!line) return;
  while (line.firstChild) line.removeChild(line.firstChild);
  const note = songNotes.get(item.id);
  for (const label of songChips(item)) line.appendChild(part('span', 'chip-tag', label));
  if (note?.prompt) line.appendChild(part('span', 'types', '提示词已存'));
  line.style.display = line.firstChild ? 'flex' : 'none';
  if (!note || !item.checked) return;
  const select = document.createElement('select');
  select.className = 'type-pick';
  setOptions(select, [...(note.tags.length ? [] : [{ value: '', label: '选类型' }]), ...MOODS.map((mood) => ({ value: mood.id, label: mood.label }))], '选类型');
  if (note.tags[0]) { select.value = note.tags[0]; select.setAttribute('value', note.tags[0]); }
  select.addEventListener('change', () => { if (select.value) void rememberSongs([item], select.value); });
  line.appendChild(select);
}

// 排队存，连着勾选不会乱序；type 是手选的主类型
function rememberSongs(items, type) {
  noteQueue = noteQueue.then(async () => {
    const batchItems = [];
    for (const item of items) {
      let prompt = item.prompt || songNotes.get(item.id)?.prompt || '';
      // 列表没给风格描述时再问一次单曲详情（只读，不扣积分）
      if (!prompt && !item.asked) {
        item.asked = true;
        try { prompt = (await suno.songById(item.id)).prompt || ''; item.prompt = prompt; } catch { /* 只按歌名分类 */ }
      }
      batchItems.push({ id: item.id, title: item.title, prompt, type });
    }
    const saved = await libraryServer.saveSongs(batchItems);
    for (const note of saved) songNotes.set(note.id, note);
    for (const item of songs) if (saved.some((note) => note.id === item.id)) renderSongTags(item);
    renderPresets();
    const stored = saved.filter((note) => note.prompt).length;
    if (saved.length === 1) {
      notice(`「${saved[0].title}」类型：${typeText(saved[0])}。${stored ? '提示词已存，可在「配乐方案」页按类型套用。' : 'Suno 没给这首歌的风格描述，没有可存的提示词。'}`);
    } else if (saved.length) notice(`已给 ${saved.length} 首分好类型，存了 ${stored} 条提示词。`);
  }).catch(async (error) => {
    const online = Boolean(await libraryServer.health());
    notice(online ? `标签没存上：${friendly(error)}` : '曲库后台没打开，这次没打标签、没存提示词。打开后重新勾选即可。', true);
  });
  return noteQueue;
}

// 下好的歌若在曲库文件夹里，带着类型直接入库
async function fileSongs(paths) {
  await noteQueue;
  for (const path of paths) { try { await libraryServer.addSongFile(path); } catch { /* 后台没开，下次扫描再补 */ } }
}

// ---------- 时间线上的音乐自动进后台「全部曲目」并分类 ----------
let retryingCopy = false, copyNext = 0;
const filedPaths = new Set();   // 已交给后台的，不重复送
let timelineSeen = '';
let filing = false;
let recentSongs = [];           // 最近生成的歌，用来认时间线上的文件
let recentAt = 0;

// 按文件名里的编号或歌名找对应的 Suno 歌曲
function songOfFile(path, list) {
  const stem = path.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
  const id = (stem.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0] ?? stem.match(/\(([0-9a-z_-]{8})\)$/i)?.[1] ?? '').toLowerCase();
  if (id) return list.find((item) => item.id.toLowerCase().startsWith(id));
  // 旧版桥接存成「歌手 - 歌名」，网页下载的就是歌名
  const names = [stem, stem.split(' - ').slice(1).join(' - ')].map((name) => name.trim().toLowerCase()).filter((name) => name.length > 1);
  return list.find((item) => names.includes(String(item.title).trim().toLowerCase()));
}

async function fileTimeline() {
  const mark = await timelineMark(ppro);
  if (mark === timelineSeen) return;
  const fresh = (await timelineMusic(ppro)).filter((path) => !filedPaths.has(path) && !CUT_NAME.test(path));   // 选段不是整首，不入库
  if (fresh.length) {
    const known = () => [...songNotes.values(), ...songs, ...recentSongs];
    // 有认不出的就读一次最近 100 首（只读，不扣积分），10 分钟内不重复读
    if (connectedNow && Date.now() - recentAt > 600000 && fresh.some((path) => !songOfFile(path, known()))) {
      recentAt = Date.now();
      try { recentSongs = await suno.listSongs({ source: 'recent', limit: 100 }); } catch { /* 只按文件名分类 */ }
    }
    const items = fresh.map((path) => ({ path, song: songOfFile(path, known()) }));
    const unsaved = [...new Map(items.filter(({ song }) => song && !songNotes.has(song.id)).map(({ song }) => [song.id, song])).values()];
    if (unsaved.length) {
      const saved = await libraryServer.saveSongs(unsaved.map((song) => ({ id: song.id, title: song.title, prompt: song.prompt || '' })));
      for (const note of saved) songNotes.set(note.id, note);
      renderPresets();
    }
    const result = await libraryServer.addTimeline(items.map(({ path, song }) => ({ path, id: song?.id })));
    for (const path of fresh) filedPaths.add(path);
    const added = result.added ?? [];
    if (added.length && !busy) {
      const loose = added.filter((track) => !track.tags.length).length;
      notice(added.length === 1
        ? `时间线上的「${added[0].name}」已收进后台「全部曲目」，类型：${added[0].tags.map(moodLabel).join('、') || '没认出来，在后台「未归类」里'}。`
        : `已把时间线上的 ${added.length} 首音乐收进后台「全部曲目」并分类${loose ? `，${loose} 首没认出类型，在后台「未归类」里` : ''}。`);
    }
  }
  timelineSeen = mark;   // 后台没开会在上面抛错，下一轮重试
}

setInterval(async () => {
  if (busy || filing || !sunoOnline || syncing) return;
  if (job?.pendingCopies?.length && !retryingCopy && Date.now() > copyNext) {
    retryingCopy = true;
    copyNext = Date.now()+60000;
    const owner = job;
    try {
      const pending = owner.pendingCopies;
      const result = await libraryServer.addTimeline(pending);
      if (result.archived === pending.length && owner === job && pending === owner.pendingCopies) {
        owner.pendingCopies = [];
        saveJob();
        if (!busy) notice('上次落轨的原曲已补存到「全部曲目」。');
      }
    } catch { /* 离线时保留待补存任务 */ } finally { retryingCopy=false; }
    return;
  }
  filing = true;
  try { await fileTimeline(); } catch { /* 没开序列或后台没开，下一轮再看 */ } finally { filing = false; }
}, 8000);

// ---------- 按类型套用提示词（配乐方案页） ----------
let presetBlock = '';   // 上次套用时加进去的那段，再套用就替换它
function renderPresets() {
  const ready = [...songNotes.values()].filter((note) => note.prompt);
  const count = (id) => ready.filter((note) => note.tags.includes(id)).length;
  const types = MOODS.filter((mood) => count(mood.id)).map((mood) => ({ value: mood.id, label: `${mood.label}（${count(mood.id)}）` }));
  const loose = ready.filter((note) => !note.tags.length).length;
  if (loose) types.push({ value: '_none', label: `未分类（${loose}）` });
  setOptions(byId('preset-type'), types, '还没有存过');
  renderPresetSongs();
}

function renderPresetSongs() {
  const type = byId('preset-type').value;
  const list = [...songNotes.values()].filter((note) => note.prompt && (type === '_none' ? !note.tags.length : note.tags.includes(type)));
  setOptions(byId('preset-song'), list.map((note) => ({ value: note.id, label: note.title })), '—');
  showPreset();
}

function showPreset() {
  const note = songNotes.get(byId('preset-song').value);
  byId('preset-text').textContent = note?.prompt || '在「歌曲库」勾选喜欢的歌，会自动分好类型，把它的风格描述存到这里。';
  turnOff(byId('preset-use'), !note?.prompt);
  turnOff(byId('preset-drop'), !note?.prompt);
}

byId('preset-type').addEventListener('change', renderPresetSongs);
byId('preset-song').addEventListener('change', showPreset);

on('preset-use', async () => {
  const note = songNotes.get(byId('preset-song').value);
  if (!note?.prompt) throw new Error('先选一条提示词。');
  if (threeMode() && !pieces.length) throw new Error('还没有分段提示词：先点「分析本集」，再套用风格。');
  // 已有本集方案就放在最前面当风格要求，不覆盖剧情点
  const add = (text) => {
    const rest = (presetBlock && text.startsWith(presetBlock) ? text.slice(presetBlock.length) : text).trim();
    const block = rest ? `Style reference: ${note.prompt}\n\n` : note.prompt;
    if ((block + rest).length > 3000) throw new Error('加上这条会超过 3000 字符，请先压缩下面的提示词。');
    return { block, text: block + rest };
  };
  const made = (threeMode() ? pieces.map((piece) => piece.prompt) : [textOf('prompt')]).map(add);
  presetBlock = made[0].block;
  if (threeMode()) usePieces(pieces.map((piece, i) => ({ ...piece, prompt: made[i].text })));
  else byId('prompt').value = made[0].text;
  notice(`已套用「${note.title}」的风格，看一眼再点生成。`);
});

// ---------- 歌曲库 → 配乐方案、候选落轨：现成的歌按类型推荐，和生成的版本一起选 ----------
let suggestSeen = '';
let suggested = [];            // 每一首（整集一首时只有一项）对应的推荐 [{ song, reasons }]
const songTracks = new Map();  // 歌曲 id → 打过标签的曲目，歌没变就不重算

// 歌曲库里看得到的歌：最近生成的、列表里的、存过类型的，合成一份
function shelfSongs() {
  const all = new Map();
  for (const song of [...songNotes.values(), ...recentSongs, ...songs]) all.set(song.id, { ...all.get(song.id), ...song });
  const own = new Set([...(job?.clips ?? []), ...(job?.removed ?? [])].filter((clip) => !clip.lib).map((clip) => clip.id));
  return [...all.values()].filter((song) => !own.has(song.id)).map((song) => ({ ...song, tags: songNotes.get(song.id)?.tags ?? [], prompt: song.prompt || songNotes.get(song.id)?.prompt || '' }));
}

function shelfTrack(song) {
  const key = JSON.stringify([song.title, song.prompt, song.tags]);
  const known = songTracks.get(song.id);
  if (known?.key === key) return known.track;
  const track = makeTrack({ path: 'song.wav', title: song.title, genre: song.prompt, llmTags: song.tags });
  songTracks.set(song.id, { key, track });
  return track;
}

// 每 10 分钟最多读一次最近 100 首（只读，不扣积分）
let shelving = false;
async function readShelf() {
  if (shelving || busy || !connectedNow || !episode || Date.now() - recentAt < 600000 || !cueRows(textOf('cues')).length) return;
  shelving = true;
  recentAt = Date.now();
  try { recentSongs = await suno.listSongs({ source: 'recent', limit: 100 }); renderShelf(); } catch { /* 先用存过类型的歌推荐 */ } finally { shelving = false; }
}
setInterval(readShelf, 3000);

const spansNow = () => (threeMode() ? pieces.map((piece, i) => ({ n: i + 1, start: piece.start, end: piece.end })) : episode ? [{ start: 0, end: episode.duration }] : []);

const withMark = (cue) => ({ ...cue, kind: cueMarks[cue.text]?.kind, moods: cueMarks[cue.text]?.moods });

function findSuggested() {
  const cues = cueRows(textOf('cues'));
  const shelf = shelfSongs();
  const spans = cues.length ? spansNow() : [];
  const seen = JSON.stringify([spans, cues, cues.map((cue) => [cueMarks[cue.text]?.kind, cueMarks[cue.text]?.moods]), shelf.map((song) => [song.id, song.tags, song.duration, song.prompt.length])]);
  if (seen === suggestSeen) return;
  suggestSeen = seen;
  const list = shelf.map((song) => ({ song, track: shelfTrack(song) }));
  suggested = spans.map((span) => pickSongs(list, cues.filter((cue) => cue.time >= span.start && cue.time < span.end)
    .map(withMark), span.end - span.start, threeMode() ? undefined : span.end - 0.7));   // 整集一首不能比序列短
}

let shelfWarmTimer;
function queueShelfWarm() {
  clearTimeout(shelfWarmTimer);
  if (view==='score') shelfWarmTimer=setTimeout(()=>{if(shelfTargets().length) void checkWarm();},220);
}
byId('workspace').addEventListener('scroll',()=>{scrolledAt=Date.now();queueShelfWarm();});
async function copyText(text, what) {
  try { await libraryServer.copy(text); } catch (error) {
    if (!backendSeen) throw new Error('复制要用曲库后台，请先点「打开后台」。');
    throw backendOld() ? new Error(`复制需要曲库后台 ${NEED_BACKEND}，请到「设置 → 插件更新」更新。`) : error;
  }
  notice(`已复制${what}。`);
}
function copyButton(label, className, text, what) {
  const node = part('button', className, label);
  node.addEventListener('click', () => { copyText(text, what).catch((error) => notice(friendly(error), true)); });
  return node;
}

// 每首的 UPM 找歌方案：看走向和交接，点整句或关键词去网站搜
function drawUpmPlan(box, plan, n, voice) {
  const card = part('div', 'upm-card');
  const filters = [voice ? '' : '纯音乐', plan.bpm ? '速度' : ''].filter(Boolean);
  const go = (text, look) => () => { openUpm(text, look).catch((error) => notice(friendly(error), true)); };
  const name = `UPM 方案 · M${n}${plan.label ? ` ${plan.label}` : ''}`;
  const lines = [['入出', `${stamp(plan.in)} → ${stamp(plan.out)}`], ['走向', plan.flow], ['风格', plan.style], ['交接', plan.handoff],
    ['筛选', [voice ? '可带无词吟唱' : 'Instrumental', plan.bpm ? `${plan.bpm[0]}–${plan.bpm[1]} BPM` : '', plan.mood].filter(Boolean).join(' · ')],
    ['排除', (plan.avoid ?? []).join('、')], ['试听', plan.listen]].filter(([, text]) => text);
  const head = part('div', 'upm-head');
  head.append(part('span', 'upm-name', name), copyButton('复制整张', 'take-use', [name, ...lines.map(([label, text]) => `${label}：${text}`),
    plan.search && `整句：${plan.search}`, plan.keywords.length && `关键词：\n${plan.keywords.join('\n')}`].filter(Boolean).join('\n'), '整张方案'));
  card.append(head);
  for (const [label, text] of lines) {
    const row = part('div', 'upm-line');
    row.append(part('span', 'upm-label', label), part('span', 'upm-text', text));
    card.append(row);
  }
  if (plan.search) {
    card.append(part('p', 'upm-search', plan.search));
    const whole = part('button', 'upm-go', '用整句搜（要先登录 UPM）');
    whole.addEventListener('click', go(plan.search, { sentence: true }));
    const pair = part('div', 'upm-pair');
    pair.append(whole, copyButton('复制整句', '', plan.search, '整句'));
    card.append(pair);
  }
  if (plan.keywords.length) {
    card.append(part('p', 'take-note', `或者用关键词，一次搜一个${filters.length ? `（已带${filters.join('和')}筛选）` : ''}`));
    const words = part('div', 'upm-words');
    for (const word of plan.keywords) {
      const one = part('button', 'take-use', word);
      one.addEventListener('click', go(word, { instrumental: !voice, bpm: plan.bpm }));
      const pair = part('div', 'upm-word');
      pair.append(one, copyButton('复制', 'take-use upm-copy', word, `「${word}」`));
      words.append(pair);
    }
    card.append(words);
  }
  box.append(card);
}

function renderShelf() {
  findSuggested();
  const spans = spansNow();
  const upmCues = cueRows(textOf('cues')).map(withMark);
  for (const n of [0, ...PIECES]) {
    const box = byId(`shelf-${n}`);
    const at = threeMode() ? n - 1 : n === 0 ? 0 : -1;
    const list = at >= 0 && spans[at] ? suggested[at] ?? [] : [];
    const rows = list.map(({ song, reasons }) => [song, `${song.title}${Number.isFinite(song.duration) ? ` · ${clock(song.duration)}` : ''} · ${reasons.join('、')}`, Boolean(job?.clips.some((clip) => clip.id === song.id))]);
    const span = at >= 0 ? spans[at] : undefined;
    const plan = threeMode() && span ? pieces[at]?.upm : undefined;
    const voice = Boolean(plan) && hasVoice(pieces[at].prompt);
    const moods = span && !plan ? upmMoods(upmCues.filter((cue) => cue.time >= span.start && cue.time < span.end)) : [];
    const seen = JSON.stringify([rows.map(([song, text, added]) => [song.id, text, added]), moods, plan, voice]);
    if (box.shelfSeen === seen) continue;
    box.shelfSeen = seen;
    box.listenButtons=[];
    while (box.firstChild) box.removeChild(box.firstChild);
    if (rows.length) box.append(part('p', 'take-note', '歌曲库里合适的（不用花积分生成）'));
    for (const [song, text, added] of rows) {
      const row = part('div', 'shelf-row');
      const add = part('button', 'take-use', added ? '✓ 已加入' : '加入候选');
      add.addEventListener('click', async () => {
        if (added) { showTake(song.id); return; }
        if (busy) return;
        try { shelfNotice(addToResults(await currentEpisode(), [{ song, n: spansNow()[at]?.n }])); } catch (error) { notice(friendly(error), true); }
      });
      row.append(part('span', 'take-title', text), songListenButton(box,song,'take-use shelf-listen'), add);
      box.append(row,makeShelfSeek(box.listenButtons[box.listenButtons.length-1]));
    }
    if (plan) drawUpmPlan(box, plan, n, voice);
    if (moods.length) {
      const row = part('div', 'shelf-row upm-row');
      row.append(part('span', 'take-title', '去 UPM 找'));
      for (const id of moods) {
        const go = part('button', 'take-use', MOOD_BY_ID.get(id).label);
        go.title = UPM_TERMS[id];
        go.addEventListener('click', () => { openUpm(UPM_TERMS[id]).catch((error) => notice(friendly(error), true)); });
        row.append(go);
      }
      box.append(row);
    }
  }
  showListenButtons();
  queueShelfWarm();
  byId('shelf-all').style.display = suggested.some((list) => list.length) ? 'block' : 'none';
}

let regrouped = false;   // 刚加歌时按新的分法重新归过组
function shelfNotice(count) {
  const extra = regrouped ? '之前生成的歌已按时间归到最接近的一首。' : '';
  regrouped = false;
  notice((count ? `已把歌曲库的 ${count} 首放进「候选落轨」，点 ▶ 试听，点「导入时间线」写入音乐轨。` : '这些歌已经在「候选落轨」里了。') + extra);
}

const byPart = (a, b) => (a.part ?? 0) - (b.part ?? 0) || Number(Boolean(a.lib)) - Number(Boolean(b.lib)) || (a.v ?? 999) - (b.v ?? 999);

// 现在的分段放进当前画面长度里（和 fitJob 同样的收法）：画面剪短几秒不算换了分法
function splitNow(duration) {
  const parts = pieces.map((piece, i) => ({ n: i + 1, start: piece.start, end: Math.min(piece.end, duration), prompt: piece.prompt.trim() }))
    .filter((part, i) => !i || part.start < duration - 1);
  if (parts.length) parts[parts.length - 1].end = duration;
  return parts;
}

// 分法变了：已有的歌按时间归到重叠最多的那一首，一首都不丢
function adoptSplit(duration) {
  const before = job.parts ?? [{ n: 0, start: 0, end: job.duration, ids: job.clips.filter((clip) => !clip.lib).map((clip) => clip.id) }];
  const parts = threeMode() ? splitNow(duration) : undefined;
  const moved = new Map(before.map((old) => {
    if (!parts) return [old.n, undefined];
    const shared = parts.map((part) => Math.min(part.end, old.end) - Math.max(part.start, old.start));
    const to = parts[shared.indexOf(Math.max(...shared))];
    if (old.ids?.length) to.ids = [...(to.ids ?? []), ...old.ids];
    return [old.n, to.n];
  }));
  for (const clip of [...job.clips, ...(job.removed ?? [])]) { clip.part = moved.get(clip.part ?? 0); delete clip.v; if (!clip.lib) clip.regrouped = true; }
  const picks = {};
  for (const [n, id] of Object.entries(job.picks ?? {})) picks[moved.get(Number(n)) ?? 0] ??= id;
  Object.assign(job, { parts, picks, duration });
}

// 当前候选是不是按现在的分法来的
function sameSplit(current) {
  if (!job || job.sequence !== current.id || Math.abs(job.duration - current.duration) > 0.005) return false;
  if (!threeMode()) return !job.parts;
  const now = splitNow(current.duration);
  return job.parts?.length === now.length && job.parts.every((item, i) => item.start === now[i].start && Math.abs(Math.min(item.end, current.duration) - now[i].end) <= 0.005);
}

// 重新生成时，已经放进来的歌曲库歌曲留着
const keptSongs = (current) => (sameSplit(current) ? job.clips.filter((clip) => clip.lib) : []);
const keptPicks = (kept) => Object.fromEntries(Object.entries(job?.picks ?? {}).filter(([, id]) => kept.some((clip) => clip.id === id)));

// entries: [{ song, n }]，n 是第几首，整集一首时没有
function addToResults(current, entries) {
  if (threeMode() && !pieces.length) throw new Error('这一集还没按剧情分段：先在「配乐方案」点「分析本集」。');
  if (!sameSplit(current)) {
    if (job?.sequence === current.id && job.clips.some((clip) => !clip.lib)) { adoptSplit(current.duration); regrouped = true; }
    else job = {
      key: `ax-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`, sequence: current.id, duration: current.duration, prompt: textOf('prompt'),
      parts: threeMode() ? splitNow(current.duration) : undefined,
      picks: {}, status: 'library', created: Date.now(), clips: [],
    };
  }
  const fresh = entries.filter(({ song }, i) => !job.clips.some((clip) => clip.id === song.id) && entries.findIndex((item) => item.song.id === song.id) === i);
  // 画面剪短后，已经在画面外的那一首并到最后一首
  const place = (n) => (job.parts && !job.parts.some((part) => part.n === n) ? job.parts[job.parts.length - 1].n : n);
  job.clips = [...job.clips, ...fresh.map(({ song, n }) => ({ id: song.id, part: place(n), title: song.title, duration: song.duration, page: song.page, completed: true, lib: true }))].sort(byPart);
  saveJob();
  refresh();
  return fresh.length;
}

function dropFromResults(clip) {
  if (busy) {notice('正在处理上一个操作，请稍后再试。');return;}
  if (sound?.id === clip.id) stopSound();
  if (!clip.lib) {
    numberVersions(clip.part ?? 0);
    job.removed = [...(job.removed ?? []), job.clips.find((item) => item.id === clip.id)];
  }
  job.clips = job.clips.filter((item) => item.id !== clip.id);
  if (job.picks?.[clip.part ?? 0] === clip.id) delete job.picks[clip.part ?? 0];
  if (!job.clips.length && job.status === 'library') { try { localStorage.removeItem(jobKey(job.sequence)); } catch { /* 只影响恢复 */ } job = undefined; } else saveJob();
  refresh();
  notice(clip.lib ? '已从候选移除，歌曲库里还在。' : '已从候选移除，可在「候选落轨」恢复。Suno 账号、已下载的文件和时间线都没动。');
}
function numberVersions(n) {
  const gone = goneFrom(n);
  job.clips.filter((clip) => !clip.lib && (clip.part ?? 0) === n).forEach((clip, i) => { clip.v ??= i + 1 + gone; });
}
function showRemoved() {
  const last = job?.removed?.[job.removed.length - 1];
  byId('removed-takes').style.display = last ? 'flex' : 'none';
  if (last) byId('removed-text').textContent = `已移除 ${job.removed.length} 首，最近一首：${takeName(last, 1)}`;
}
on('removed-restore', async () => {
  const clip = job?.removed?.[job.removed.length - 1];
  if (!clip) return;
  const n = clip.part ?? 0;
  numberVersions(n);
  job.removed = job.removed.slice(0, -1);
  if (!job.clips.some((item) => item.id === clip.id)) {
    const used = job.clips.filter((item) => !item.lib && (item.part ?? 0) === n).map((item) => item.v);
    if (!clip.v || used.includes(clip.v)) clip.v = Math.max(0, ...used) + 1;
    job.clips = [...job.clips, clip].sort(byPart);
  }
  saveJob();
  refresh();
  notice(`已恢复「${takeName(clip, clip.v)}」。`);
});

// 歌曲库的歌走歌曲库自己的下载：本机有就用，要额度时走桥接
async function shelfFile(clip) {
  const got = await fetchLocal(songs.find((song) => song.id === clip.id) ?? clip, { anyFormat: true });
  if (!got) throw new Error('这首要到 Suno 网页下载，已打开页面。下到保存位置后再点 ▶。');
  const folder = await musicFolder();
  const name = got.local.split(/[\\/]/).pop();
  return { folder, name, kind: /\.wav$/i.test(name) ? 'wav' : 'mp3', ...(folder.remote ? {} : { bytes: await readBytes(folder, name) }) };
}

// 每一首各放一首最合适的，同一首歌不重复用
on('shelf-all', async () => {
  const current = await currentEpisode();
  findSuggested();
  const used = new Set();
  const entries = [];
  spansNow().forEach((span, i) => {
    const best = (suggested[i] ?? []).find(({ song }) => ![song.id, ...songKeys(song)].some((key) => used.has(key)));
    if (best) { for (const key of [best.song.id, ...songKeys(best.song)]) used.add(key); entries.push({ song: best.song, n: span.n }); }
  });
  const count = addToResults(current, entries);
  showView('results');
  shelfNotice(count);
});

// 歌曲库页：勾选的歌各自放到最合适的那一首下面
on('lib-results', async () => {
  const current = await currentEpisode();
  const picked = songs.filter((song) => song.checked);
  if (!picked.length) throw new Error('请先在列表里勾选歌曲。');
  if (threeMode() && !pieces.length) throw new Error('这一集还没按剧情分段：先在「配乐方案」点「分析本集」。');
  await noteQueue;
  const cues = cueRows(textOf('cues'));
  const spans = spansNow();
  const shelf = new Map(shelfSongs().map((song) => [song.id, song]));
  const entries = picked.filter((song) => shelf.has(song.id)).map((song) => {
    const item = { song, track: shelfTrack(shelf.get(song.id)) };
    const fits = spans.map((span) => songFit(item, cues.filter((cue) => cue.time >= span.start && cue.time < span.end).map(withMark), span.end - span.start).score);
    return { song, n: spans[fits.indexOf(Math.max(...fits))]?.n };
  });
  const count = addToResults(current, entries);
  showView('results');
  shelfNotice(count);
});

let dropping = '';
on('preset-drop', async () => {
  const note = songNotes.get(byId('preset-song').value);
  if (!note) return;
  if (dropping !== note.id) {
    dropping = note.id;
    setTimeout(() => { dropping = ''; }, 5000);
    notice(`再点一次「删除这条」，删掉「${note.title}」存下的提示词。`);
    return;
  }
  dropping = '';
  await libraryServer.dropPrompt(note.id);
  await loadSongNotes();
  songs.forEach(renderSongTags);
  notice('已删除这条提示词。');
});

const two = (n) => String(n).padStart(2, '0');
function when(iso) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

// ---------- 歌曲库的波形列表 ----------
const CUT_NAME = / 选段\d+ \([0-9a-z_-]{8}\)\.wav$/i;
const LIB_TALL = 40;
let songRows = [], libFocus = '', libVersion = 0;
const libAsked = new Set(), libBad = new Set();   // 正在请后台扫波形的 / 这次扫不出来的
const songById = (id) => songs.find((song) => song.id === id);

// 扫过一次就存下来，下次打开直接有。每格存成两位数，最多留 400 首
const WAVE_STORE = 'ax-lib-waves';
let libWaves = new Map();   // id → { peaks, local, done }
try {
  for (const [id, local, text] of JSON.parse(localStorage.getItem(WAVE_STORE) || '[]'))
    if (text?.length === BARS * 2) libWaves.set(id, { local: Boolean(local), done: true, peaks: text.match(/../g).map(Number) });
} catch { libWaves = new Map(); }
function saveLibWaves() {
  const rows = [...libWaves].filter(([, wave]) => wave.done).slice(-400)
    .map(([id, wave]) => [id, wave.local ? 1 : 0, wave.peaks.map((v) => two(Math.max(0, Math.min(99, Math.round(v) || 0)))).join('')]);
  try { localStorage.setItem(WAVE_STORE, JSON.stringify(rows)); } catch { /* 存不下就下次重扫 */ }
}
function noteLibWave(id, peaks, local = false, done = local) {
  if (!Array.isArray(peaks) || peaks.length !== BARS || !peaks.some(Boolean)) return;
  const old = libWaves.get(id);
  if (old?.done) { if (done) libAsked.delete(id); return; }
  const merged = old && old.local === local ? peaks.map((v, i) => Math.max(Number(v) || 0, old.peaks[i])) : peaks.map((v) => Number(v) || 0);
  if (old && !done && merged.every((v, i) => v === old.peaks[i])) return;
  libWaves.set(id, { peaks: merged, local, done: Boolean(done) });
  libVersion++;
  if (done) { libAsked.delete(id); saveLibWaves(); }
}
// 候选里已经有的波形直接拿来用
function libWave(id) {
  const kept = libWaves.get(id);
  if (kept?.done) return kept;
  const clip = job?.clips?.find((item) => item.id === id);
  if (clip?.peaks?.length === BARS) noteLibWave(id, clip.peaks, true);
  else if (clip?.scanned && clip.onlinePeaks?.length === BARS) noteLibWave(id, clip.onlinePeaks, false, true);
  return libWaves.get(id);
}
function visibleRows() {
  if (view !== 'batch' || !songRows.length) return [];
  const list = byId('lib-list').getBoundingClientRect(), page = byId('workspace').getBoundingClientRect();
  const top = Math.max(list.top, page.top), bottom = Math.min(list.bottom, page.bottom);
  return songRows.filter((row) => { const box = row.wave.getBoundingClientRect(); return box.width > 0 && box.bottom > top && box.top < bottom; });
}
// 只画看得见的几行；按实际宽度画，不靠图片拉伸
let libSeen = '';
function drawLibWaves() {
  if (view !== 'batch' || !songRows.length || scrollingNow()) return;
  const seen = [byId('lib-list').scrollTop, byId('workspace').scrollTop, byId('lib-list').clientWidth, libVersion].join();
  if (seen === libSeen) return;
  libSeen = seen;
  for (const row of visibleRows()) {
    const width = Math.floor(row.wave.getBoundingClientRect().width), wave = libWave(row.item.id);
    const key = width + ':' + (wave ? wave.peaks.join() : '');
    if (width < 30 || row.drawn === key) continue;
    row.drawn = key;
    const shape = waveShape(wave ? { [wave.local ? 'peaks' : 'onlinePeaks']: wave.peaks } : null);
    for (const [img, color] of [[row.base, [92, 106, 128]], [row.tint, [63, 211, 174]]]) {
      img.setAttribute('src', waveImage(shape, width, LIB_TALL, color));
      img.style.width = width + 'px';
    }
    row.empty.style.display = wave ? 'none' : 'block';
  }
}
// 看得见又没有波形的：本机有文件就直接算，没有的请后台扫。一次最多两首，不和试听抢
let libBusy = false;
async function fillLibWaves() {
  if (libBusy || view !== 'batch' || sound?.buffering || plainMode) return;
  for (const id of libAsked) {
    const state = warmStates.get(id);
    if (!state || state.state === 'failed' || Date.now() - state.libAt > 120000) { libAsked.delete(id); libBad.add(id); }
  }
  const need = visibleRows().map((row) => row.item).filter((item) => !libWave(item.id)?.done && !libBad.has(item.id));
  const file = need.find((item) => item.local);
  if (file) {
    libBusy = true;
    try { noteLibWave(file.id, (await libraryServer.player('peaks', { path: file.local, count: BARS })).peaks, true); if (!libWaves.get(file.id)?.done) libBad.add(file.id); }
    catch { if (await libraryServer.health()) libBad.add(file.id); }
    finally { libBusy = false; }
    return;
  }
  for (const item of need) {
    if (libAsked.size >= 2) break;
    if (libAsked.has(item.id)) continue;
    if (warmStates.get(item.id)?.lib !== true) warmStates.delete(item.id);
    warmVersions([{ id: item.id, duration: item.duration, completed: true, lib: true, waveOnly: true }]);
    const state = warmStates.get(item.id);
    if (!state) { libBad.add(item.id); continue; }
    state.lib = true; state.libAt = Date.now();
    libAsked.add(item.id);
  }
}
setInterval(() => { if (!resting()) drawLibWaves(); }, 300);
setInterval(() => { if (!resting()) void fillLibWaves(); }, 1500);

// ---------- I/O 选段 ----------
function markRegion(item, side) {
  const mine = sound?.id === item.id ? sound : null;
  if (!mine || !(mine.length > 0)) { notice('先播放这首，听到想要的位置再打 I/O 点。也可以直接在波形上拖一段。', true); return; }
  const at = Math.max(0, Math.min(1, mine.at / mine.length)), old = regions.get(item.id), least = .2 / mine.length;
  const region = side === 'i' ? { start: at, end: old && old.end > at + least ? old.end : 1 } : { start: old && old.start < at - least ? old.start : 0, end: at };
  if (region.end - region.start < least) { notice('这段太短，请往后播放一点再打点。', true); return; }
  regions.set(item.id, region);
  mine.end = undefined;   // 打点时接着放，不在旧的出点停
  showSound();
  queueCut(item.id);
}
document.addEventListener('keydown', (event) => {
  const key = String(event.key || '').toLowerCase();
  if (view !== 'batch' || (key !== 'i' && key !== 'o') || event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target;
  if (/^(input|textarea|select)$/i.test(target?.tagName || '') && target.type !== 'checkbox') return;
  const item = songById(libFocus);
  if (!item) return;
  event.preventDefault();
  markRegion(item, key);
});

// 选段切成单独的 WAV 才能拖。没用过的选段会被下一次覆盖，已经拖出去或导入的不动
const cuts = new Map();   // id → { key, name, path, duration, used }
const cutting = new Map();
const regionKey = (region) => region ? region.start.toFixed(5) + '-' + region.end.toFixed(5) : '';
const cutReady = (id) => { const cut = cuts.get(id); return cut?.path && cut.key === regionKey(regions.get(id)) ? cut : null; };
async function makeCut(item) {
  const region = regions.get(item.id), key = regionKey(region);
  if (!region) return null;
  if (cutReady(item.id)) return cutReady(item.id);
  if (!/\.wav$/i.test(item.local || '')) throw new Error('选段要用 WAV 切。请在后台把下载格式改成 WAV，重新下载这首。');
  while (cutting.has(item.id)) await cutting.get(item.id).catch(() => {});
  const work = (async () => {
    const folder = await musicFolder();
    const source = item.local.split(/[\\/]/).pop(), shape = await wavShape(folder, source);
    const length = shape.frames / shape.sampleRate;
    const from = Math.round(region.start * shape.frames), frames = Math.min(shape.frames, Math.round(region.end * shape.frames)) - from;
    if (frames < shape.sampleRate * .1) throw new Error('选的这段太短，请重新打 I/O 点。');
    const last = cuts.get(item.id);
    let name = last && !last.used ? last.name : '';
    for (let n = 1; !name; n++) {
      const next = fileName(item, 'wav').replace(/ (\([^()]*\)\.wav)$/, ` 选段${n} $1`);
      if (!await exists(folder, next)) name = next;
    }
    // 写的时候先作废旧的，免得拖出写了一半的文件
    cuts.set(item.id, { name, key: '', path: '', used: false });
    const path = await renderWav(folder, source, shape, name, { from, frames });
    const cut = { key, name, path, duration: frames / shape.sampleRate, from: region.start * length, used: false };
    cuts.set(item.id, cut);
    return cut;
  })();
  cutting.set(item.id, work);
  try { return await work; } finally { cutting.delete(item.id); paintLibrary(); }
}
let cutTimer;
function queueCut(id) {
  clearTimeout(cutTimer);
  const item = songById(id);
  if (!item || !canDragToTimeline || !/\.wav$/i.test(item.local || '')) return;
  cutTimer = setTimeout(() => { makeCut(item).catch((error) => notice(friendly(error), true)); }, 700);
}
// 一键导入：放到播放头，自动挑空着的音乐轨。没下载的先下载；打了 I/O 点只放那一段
async function libToTimeline(item) {
  await syncSequence();
  if (!trackManual) await showTracks();
  const region = regions.get(item.id);
  const got = await fetchLocal(item, { anyFormat: true });
  if (!got) return;
  item.local = got.local;
  if (!region) { await toPlayhead(item.local, item.duration, item.title); return; }
  notice(`正在放「${item.title}」的选段…`);
  if (await rangeToPlayhead(item, region)) return;
  const cut = await makeCut(item);
  cut.used = true;
  await toPlayhead(cut.path, cut.duration, item.title + ' 选段');
  notice(`「${item.title}」的选段已放好，但这次前后不能拉长：后面离别的素材太近，或这个 PR 版本不支持。`);
}

// 只改有变化的行
function paintLibrary() {
  for (const row of songRows) {
    const { item } = row, mine = sound?.id === item.id ? sound : null, region = regions.get(item.id);
    const length = mine?.length || item.duration || 0, at = mine?.at || 0;
    const cut = region && cutReady(item.id), wav = /\.wav$/i.test(item.local || '');
    const key = [mine?.on, mine?.buffering, at.toFixed(1), length, regionKey(region), cut?.path, cutting.has(item.id), item.local, libFocus === item.id].join('|');
    if (row.painted === key) continue;
    row.painted = key;
    const share = length ? Math.min(1, at / length) : 0;
    row.play.textContent = mine?.on ? (mine.buffering ? '…' : '❚❚') : '▶';
    row.time.textContent = mine?.on && mine.buffering ? '连接中' : at > 0 ? `${clock(at)} / ${clock(length)}` : length ? clock(length) : '';
    row.done.style.width = (share * 100).toFixed(2) + '%';
    row.head.style.display = at > 0 ? 'block' : 'none';
    row.head.style.left = Math.min(99.7, share * 100).toFixed(2) + '%';
    row.range.style.display = region ? 'block' : 'none';
    if (region) {
      row.range.style.left = (region.start * 100).toFixed(2) + '%';
      row.range.style.width = ((region.end - region.start) * 100).toFixed(2) + '%';
    }
    row.node.className = libFocus === item.id ? 'song focus' : 'song';
    row.io.style.display = region || mine || libFocus === item.id ? 'flex' : 'none';
    row.clear.style.display = region ? 'block' : 'none';
    row.span.textContent = region && length ? `${(region.start * length).toFixed(1)}–${(region.end * length).toFixed(1)} 秒 · 共 ${((region.end - region.start) * length).toFixed(1)} 秒` : '未选段，默认用整首';
    row.put.textContent = region ? '导入选段' : '导入时间线';
    const ready = canDragToTimeline && item.local && (!region || cut);
    row.drag.setAttribute('draggable', ready ? 'true' : 'false');
    row.drag.className = ready ? 'take-drag song-drag ready' : 'take-drag song-drag';
    row.drag.textContent = !canDragToTimeline ? '' : ready ? (region ? '⠿ 拖选段到时间线' : '⠿ 拖整首到时间线')
      : !item.local ? '下载后可以拖' : !wav ? '选段要用 WAV' : cutting.has(item.id) ? '正在准备选段…' : '稍等，准备选段';
    row.drag.style.display = canDragToTimeline ? 'block' : 'none';
  }
}

function renderSongs() {
  const list = byId('lib-list'), scroll = list.scrollTop;
  list.listenButtons = [];
  songRows = [];
  libSeen = '';
  while (list.firstChild) list.removeChild(list.firstChild);
  for (const item of songs) {
    const node = part('div', 'song');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'pick';
    box.checked = Boolean(item.checked);
    box.addEventListener('change', () => {
      item.checked = box.checked;
      showCount();
      renderSongTags(item);
      if (item.checked) void rememberSongs([item]);
    });
    const clipNow = () => shelfClip(item, 'lib-list');
    const play = part('button', 'song-play', '▶');
    play.title = '试听';
    play.addEventListener('click', () => {
      libFocus = item.id;
      if (sound?.id === item.id) sound.shelfId = 'lib-list';
      void toggleTake(clipNow());
      paintLibrary();
    });
    const info = part('div', 'info'), title = part('div', 'title', item.title);
    if (item.free !== undefined) title.appendChild(part('span', item.free ? 'badge free' : 'badge credit', item.free ? '可直接下载' : '需额度·网页下载'));
    if (item.local) title.appendChild(part('span', 'badge drag', '已下载'));
    const words = item.prompt || item.style || '', bpm = words.match(/(\d{2,3})\s*BPM/i)?.[1];
    info.append(title, part('div', 'meta', [item.created && when(item.created), bpm && bpm + ' BPM'].filter(Boolean).join(' · ')));

    const wave = part('div', 'song-wave'), base = document.createElement('img'), done = part('div', 'song-done'), tint = document.createElement('img');
    const empty = part('span', 'song-empty', '波形准备中'), range = part('div', 'song-range'), head = part('div', 'song-head');
    base.className = tint.className = 'song-img';
    for (const img of [base, tint]) img.setAttribute('draggable', 'false');
    done.append(tint);
    wave.append(base, done, range, head, empty);
    bindWave(wave, clipNow);

    const time = part('span', 'song-time'), acts = part('div', 'song-acts');
    const put = part('button', 'song-put', '导入时间线');
    put.title = '放到播放头，自动选空着的音乐轨';
    put.addEventListener('click', () => playheadClick(put, () => libToTimeline(item)));
    const ready = item.local && isFormat(item.local, downloadFormat());
    const dl = part('button', 'quiet download', ready ? '导入素材箱' : `下载 ${downloadFormat().toUpperCase()}`);
    dl.title = ready ? '导入「04 音乐 / 当前序列名」' : '保存到所选文件夹';
    dl.addEventListener('click', async () => {
      try {
        if (item.local && isFormat(item.local, downloadFormat())) await importLocalMusic([item.local]);
        else await downloadOnly(item);
      } catch (error) { notice(friendly(error), true); }
    });
    acts.append(put, dl);
    const line = part('div', 'song-line');
    line.append(box, play, info, wave, time, acts);

    const io = part('div', 'song-io'), markIn = part('button', 'song-mark', 'I 入点'), markOut = part('button', 'song-mark', 'O 出点');
    const span = part('span', 'song-span'), clear = part('button', 'song-mark', '清除'), drag = part('div', 'take-drag song-drag');
    markIn.addEventListener('click', () => { libFocus = item.id; markRegion(item, 'i'); });
    markOut.addEventListener('click', () => { libFocus = item.id; markRegion(item, 'o'); });
    clear.addEventListener('click', () => { regions.delete(item.id); if (sound?.id === item.id) sound.end = undefined; showSound(); });
    drag.addEventListener('dragstart', (event) => dragSong(event, item));
    io.append(markIn, markOut, clear, span, drag);

    item.tagLine = part('div', 'song-tags');
    renderSongTags(item);
    node.append(line, io, part('div', 'meta song-words', item.style || ''), item.tagLine);
    list.appendChild(node);
    songRows.push({ item, node, wave, base, tint, done, empty, range, head, play, time, put, io, span, clear, drag });
  }
  if (scroll) list.scrollTop = scroll;
  showCount();
  showListenButtons();
}

const AUDIO_TYPES = { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/m4a', aac: 'audio/aac', aif: 'audio/aif', aiff: 'audio/x-aiff' };

// Adobe 官方拖拽格式：text/plain 里放 { version: '1.0.0', items: [{ name, content_type, uri: file:///… }] }
function dragPayload(paths) {
  const items = [];
  for (const path of paths) {
    const name = String(path).split(/[\\/]/).pop();
    const type = AUDIO_TYPES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()];
    if (!type) continue;
    let local = String(path).replaceAll('\\','/');
    if (/^[A-Za-z]:\\/.test(local) || /^[A-Za-z]:\//.test(local)) local = `/${local.replace(/\\/g, '/')}`;
    items.push({ name, display_name: name.replace(/\.[^.]+$/, ''), content_type: type, uri: 'file:'+(local.startsWith('//')?'':'//')+encodeURI(local).replaceAll('#','%23').replaceAll('?','%3F') });
  }
  return items.length ? JSON.stringify({ version: '1.0.0', items }) : '';
}

function dragSong(event, item) {
  if (!canDragToTimeline) {
    event.preventDefault?.();
    notice('请先点「导入素材箱」，再从 Premiere 项目面板拖到时间线。', true);
    return;
  }
  // 拖的这首在勾选里，就把勾选的、已下载的一起带上；否则只带这一首
  const group = item.checked ? songs.filter((entry) => entry.checked && entry.local) : [item];
  // 打了 I/O 点的拖切好的那一段
  const chosen = group.map((entry) => regions.has(entry.id) ? cutReady(entry.id) : { path: entry.local });
  if (item.local && chosen.includes(null)) {
    event.preventDefault?.();
    notice('选段还没准备好，稍等一下再拖。', true);
    return;
  }
  const payload = item.local ? dragPayload(chosen.map((entry) => entry.path)) : '';
  if (!payload) {
    event.preventDefault?.();
    notice('这首还没下到本机。先点「试听」或「下载并导入本集素材箱」，下好后就能直接拖到时间线。', true);
    return;
  }
  for (const entry of chosen) entry.used = true;
  event.dataTransfer.setData('text/plain', payload);
  event.dataTransfer.effectAllowed = 'copyMove';
  event.dataTransfer.dropEffect = 'copy';
  chosen.forEach((entry, i) => { if (entry.from !== undefined) void watchDrop(event, group[i], entry); });
}

function showCount() {
  const checked = songs.filter((item) => item.checked).length;
  byId('lib-count').textContent = songs.length ? `共 ${songs.length} 首，已勾选 ${checked} 首` : `点「刷新列表」读取 Suno 上的歌。`;
}

async function ensureConnected() {
  if (!await showConnection()) { showView('settings'); throw new Error(connectHint()); }
}

on('lib-refresh', async () => {
  await ensureConnected();
  const source = byId('batch-source').value;
  const limit = Number(textOf('batch-limit'));
  if (source !== 'ids' && (!Number.isInteger(limit) || limit < 1 || limit > MAX_BATCH)) throw new Error(`数量要在 1 到 ${MAX_BATCH} 之间。`);
  notice(`正在读取 Suno 歌曲…`);
  if (source === 'ids') {
    const ids = parseIds(textOf('batch-ids'));
    if (!ids.length) throw new Error('没有找到 Suno 歌曲链接或 ID。');
    if (ids.length > MAX_BATCH) throw new Error(`一次最多 ${MAX_BATCH} 首。`);
    songs = [];
    for (const id of ids) songs.push(await suno.songById(id));
  } else {
    if (source === 'search' && !textOf('batch-query').trim()) throw new Error('请输入搜索词。');
    songs = await suno.listSongs({ source, limit, query: textOf('batch-query') });
  }
  if (batchFolder) {
    const files = await batchFolder.getEntries();
    const paths = new Map(files.map((file) => [file.name, file.nativePath]));
    for (const song of songs) {
      const [first, second] = downloadFormat() === 'wav' ? ['wav', 'mp3'] : ['mp3', 'wav'];
      song.local = paths.get(fileName(song, first)) ?? paths.get(fileName(song, second));
    }
  }
  await loadSongNotes();
  renderSongs();
  notice(`读到 ${songs.length} 首。点波形试听，拖一段或按 I / O 选段，再导入时间线。`);
});

on('lib-all', async () => {
  songs.forEach((item) => { item.checked = true; });
  renderSongs();
  if (songs.length) await rememberSongs([...songs]);
});
on('lib-none', async () => { songs.forEach((item) => { item.checked = false; }); renderSongs(); });

// 把一首歌保存到用户选定的目录，返回 { local, via }；
// via='local' 已存在 / 'download' 直接下载 / 'bridge' 桥接录制 / null 需网页下载。
// 试听和「仅下载」都走这里，区别只是下载后要不要播放。
// anyFormat：试听时本机有哪种格式就放哪种，不重复下载
async function fetchLocal(item, { anyFormat = false } = {}) {
  const format = downloadFormat();
  const folder = await musicFolder();
  if (!folder) return null;
  const name = fileName(item, format);
  const knownName = item.local?.split(/[\\/]/).pop();
  for (const savedName of [knownName, name, fileName(item, format === 'wav' ? 'mp3' : 'wav')]) {
    if (!savedName || (!anyFormat && !isFormat(savedName, format)) || !await exists(folder, savedName)) continue;
    const local = (await folder.getEntry(savedName)).nativePath;
    if (item.local !== local) { item.local = local; renderSongs(); }
    return { local, via: 'local' };
  }
  // 旧版缓存只有 MP3
  const migrated = (anyFormat || format === 'mp3') && await restoreCachedMusic(folder, fileName(item, 'mp3'), 'preview', `${item.id}.mp3`);
  if (migrated) {
    item.local = migrated;
    renderSongs();
    return { local: migrated, via: 'local' };
  }
  await ensureConnected();
  notice(`正在准备：${item.title}`);
  const check = await suno.probe(item.id, format);
  item.free = check.free;
  item.pending = check.pending;
  if (!check.free) {
    // 需额度：先试本地桥接服务（用你自己的 Chrome+cookie 从播放器录，不花额度）
    let bridgeHint = '';
    let bridgeTried = false;
    const diag = await bridgeReady();
    bridgeHint = diag.ready ? '' : diag.hint;
    if (diag.ready) {
      bridgeTried = true;
      notice(`正在用本地桥接下载：${item.title}（${bridgeEstimate(item)}，不花额度）…`);
      const outDir = folder.nativePath;
      const page = item.page || `https://suno.com/song/${item.id}`;
      const result = await bridge.download({ url: page, outDir, format });
      if (result.ok && result.files.length) {
        const local = await keepBridgeFile(folder, item, result.files[0].path, format);
        if (item.local !== local) { item.local = local; renderSongs(); }
        return { local, via: 'bridge' };
      }
      notice(`桥接下载失败：${result.message}。已改用网页打开。`, true);
      // 失败后再体检一次：把「登录过期 / 存的不是 __session」这类原因说出来，而不是含糊退回网页
      const after = await bridge.diagnose();
      bridgeHint = after.ready
        ? `这次是录制本身失败（${result.message}），登录没问题，稍后重试即可`
        : after.hint;
    }
    renderSongs();
    await openPage(item);
    const bridgeTail = bridgeHint
      ? '不花额度：' + bridgeHint.replace(/。$/, '')
      : (bridgeTried ? '本地桥接这次没录成功，可到曲库后台的「设置与日志」看原因。'
        : '启用本地桥接可不花额度自动下');
    notice(`「${item.title}」需要额度，已在浏览器打开 Suno 页面。下载到保存位置后会自动导入，${bridgeTail}。`, true);
    return null;
  }
  await writeBytes(folder, name, await suno.download(item.id, format));
  const local = (await folder.getEntry(name)).nativePath;
  if (item.local !== local) { item.local = local; renderSongs(); }
  return { local, via: 'download' };
}

// 推荐曲只在点击的那一行展开。拖动预览时间，松手只提交一次。
let shelfDrag=null;
function makeShelfSeek(entry) {
  const line=part('div','shelf-seek');
  const rail=part('div','shelf-rail');
  const track=part('div','shelf-track');
  const fill=part('div','shelf-fill');
  const thumb=part('div','shelf-thumb');
  const time=part('span','shelf-clock');
  track.append(fill,thumb);rail.append(track);line.append(rail,time);
  line.style.display='none';
  entry.seek={line,rail,fill,time};
  const begin=e=>{
    if(shelfDrag || e.button>0 || !Number.isFinite(e.clientX) || sound?.id!==entry.id || !(sound.length>0))return;
    const {left,width}=track.getBoundingClientRect();
    if(!width)return;
    shelfDrag={entry,left,width,owner:sound};
    e.preventDefault?.();
    moveShelfSeek(e,false);
  };
  for(const type of ['pointerdown','mousedown'])rail.addEventListener(type,begin);
  return line;
}
function moveShelfSeek(e,finish){
  const drag=shelfDrag;
  if(!drag)return;
  if(sound!==drag.owner || !Number.isFinite(e.clientX)){shelfDrag=null;return;}
  const fraction=Math.max(0,Math.min(1,(e.clientX-drag.left)/drag.width));
  drag.at=Math.min(fraction*sound.length,Math.max(0,sound.length-.1));
  if(finish){
    shelfDrag=null;
    sound.at=drag.at;
    sound.ended=false;
    if(sound.on) void playTake(shelfClip(drag.entry.song,sound.shelfId),drag.at/sound.length);
  }
  showListenButtons();
}
function cancelShelfSeek(){if(shelfDrag){shelfDrag=null;showListenButtons();}}
for(const type of ['pointermove','mousemove'])document.addEventListener(type,e=>moveShelfSeek(e,false));
for(const type of ['pointerup','mouseup'])document.addEventListener(type,e=>moveShelfSeek(e,true));
document.addEventListener('pointercancel',cancelShelfSeek);
globalThis.addEventListener?.('blur',cancelShelfSeek);
function shelfClip(song,shelfId){
  const local=songs.find(s=>s.id===song.id)?.local || song.local;
  return {id:song.id,duration:song.duration,local,browse:true,shelfId};
}
function paintShelfSeek(entry,active){
  const seek=entry.seek;
  if(!seek)return;
  const show=active?'flex':'none';
  if (seek.line.style.display!==show) seek.line.style.display=show;
  if(!active)return;
  const at=shelfDrag?.owner===active ? shelfDrag.at : active.at || 0;
  const length=active.length || entry.song.duration;
  const fraction=length>0 ? Math.max(0,Math.min(1,at/length)) : 0;
  seek.fill.style.width=(fraction*100).toFixed(2)+'%';
  seek.time.textContent=clock(at)+' / '+(length>0?clock(length):'--:--');
}

// 推荐和歌曲库共用候选播放器，试听不加入候选，也不进入下载流程。
function songListenButton(box, song, style) {
  const button=part('button',style,'试听');
  (box.listenButtons ??= []).push({id:song.id,button,song});
  button.addEventListener('click',()=>{
    if (sound?.id===song.id) sound.shelfId=box.id;
    void toggleTake(shelfClip(song,box.id));
  });
  return button;
}
function showListenButtons() {
  if (typeof paintLibrary==='function') paintLibrary();
  for (const box of [byId('lib-list'), ...[0,...PIECES].map(n=>byId('shelf-'+n))]) {
    for (const entry of box?.listenButtons || []) {
      const {id,button}=entry;
      const active=sound?.id===id ? sound : null;
      paintShelfSeek(entry,active?.shelfId===box.id ? active : null);
      const state=box===byId('lib-list') ? '' : warmStates.get(id)?.state;
      const label=active?.on ? (active.buffering?'连接中 · 暂停':'暂停') :
        active?.at>0 && !active.ended ? '继续试听' : state==='ready' ? '可试听' : state==='loading' ? '预加载中' : state==='queued' ? '优先试听' : '试听';
      if (button.textContent!==label) button.textContent=label;
    }
  }
}

// 仅下载：弄到本机但不播放，下好即可拖到时间线
async function downloadOnly(item) {
  try {
    const got = await fetchLocal(item);
    if (!got) return; // 需网页下载的已经打开页面，等自动导入
    await rememberSongs([item]);
    await fileSongs([got.local]);
    const via = got.via === 'bridge' ? '（桥接下载，未花额度）' : '';
    notice(`「${item.title}」已下到本机${via}：${got.local}。点「导入素材箱」后可从项目面板拖到时间线。`);
  } catch (error) {
    notice(error.message ?? String(error), true);
  }
}

async function openPage(item) {
  const page = item.page || `https://suno.com/song/${item.id}`;
  await shell.openExternal(page, `在 Suno 网页打开这首歌`);
}

function showBatch(current) {
  const s = current.summary();
  const marks = { done: '✓', skipped: '＝', error: '✗', needs_credit: '¥', downloading: '…', queued: '·', cancelled: '－' };
  const head = { working: '下载中', done: '已完成', cancelled: '已取消' }[s.status] ?? s.status;
  byId('batch-status').textContent = `${head}：${s.done + s.skipped + s.failed + s.needsCredit}/${s.total}（下载 ${s.done}，已存在 ${s.skipped}，失败 ${s.failed}${s.needsCredit ? `，需网页下载 ${s.needsCredit}` : ''}）`;
  byId('batch-list').textContent = current.items.map((item) => `${marks[item.state] ?? item.state} ${item.title}${item.message && item.state !== 'needs_credit' ? ` — ${item.message}` : ''}`).join('\n');
  byId('batch-cancel').style.display = s.status === 'working' ? 'block' : 'none';
  turnOff(byId('batch-start'), s.status === 'working');
}

on('batch-folder', async () => {
  await refreshMusic();
  if (!musicManaged) {
    if ((await checkBackend()).online) throw new Error('现在的后台还没有这项设置，请先更新后台。');
    throw new Error('曲库后台没有打开。请先打开「AX曲库后台」再改。');
  }
  await libraryServer.openSettings();
  notice('已打开曲库后台。在「设置与日志」的「歌曲下载」里改，改完这里会自动更新。');
});

async function importPaths(paths, current) {
  if (!paths.length) return null;
  current ??= await currentEpisode();
  const result = await importToEpisode(ppro, paths, current.name, undefined, undefined, projectOf(current.id));
  return result;
}

async function importLocalMusic(paths) {
  const result = await importPaths(paths);
  if (result) notice(`已导入「04 音乐 / ${result.bin}」。可在 Premiere 的项目面板拖到音轨。`);
}

on('lib-import-local', async () => {
  const folder = await musicFolder();
  if (!folder) return;
  const files = await fs.getFileForOpening({
    ...(folder.remote ? {} : { initialLocation: folder }), allowMultiple: true, types: Object.keys(AUDIO_TYPES),
  });
  const selected = Array.isArray(files) ? files : (files ? [files] : []);
  await importLocalMusic(selected.map((file) => file.nativePath));
});

on('batch-start', async () => {
  if (!await musicFolder()) throw new Error('请先选择保存位置。');
  await ensureConnected();
  const current = await currentEpisode();
  const picked = songs.filter((item) => item.checked);
  if (!picked.length) throw new Error('请先在列表里勾选要下载的歌。');
  const folder = batchFolder;
  const format = downloadFormat();
  batch = new Batch({
    suno: suno, format, onChange: showBatch,
    files: { exists: (name) => exists(folder, name), write: (name, bytes) => writeBytes(folder, name, bytes) },
  });
  batch.useItems(picked);
  notice(`开始下载 ${picked.length} 首…`);
  const s = await batch.run();
  for (const item of batch.items) {
    const song = songs.find((entry) => entry.id === item.id);
    if (song && ['done', 'skipped'].includes(item.state)) song.free = true;
    if (song && item.state === 'needs_credit') song.free = false;
  }
  renderSongs();
  // 下好的（含已存在的）导入本集素材箱
  const paths = [];
  for (const item of batch.items) {
    if (!['done', 'skipped'].includes(item.state)) continue;
    try {
      const path = (await folder.getEntry(item.file.split(/[\\/]/).pop())).nativePath;
      paths.push(path);
      const song = songs.find((entry) => entry.id === item.id);
      if (song) song.local = path;
    } catch { /* 文件被移走 */ }
  }
  renderSongs(); // 下好的行变成可拖
  let imported = await importPaths(paths, current);
  // 需要额度的：先试本地桥接服务（Chrome+cookie 录播放器，不花额度），失败再回退开网页+startWatch
  const web = batch.items.filter((item) => item.state === 'needs_credit');
  let bridged = 0;
  let bridgePaths = [];
  let bridgeTried = false;
  let bridgeHint = '';
  const bridgeDiag = web.length ? await bridgeReady() : { ready: false };
  bridgeHint = bridgeDiag.ready ? '' : bridgeDiag.hint;
  if (web.length && bridgeDiag.ready) {
    bridgeTried = true;
    notice(`本地桥接已就绪，正在用你自己的 Chrome 下载 ${web.length} 首需额度的歌（${bridgeEstimateText(web)}，不花额度）…`);
    for (const item of web) {
      const song = songs.find((entry) => entry.id === item.id) ?? item;
      const page = song.page || `https://suno.com/song/${item.id}`;
      const result = await bridge.download({ url: page, outDir: folder.nativePath, format });
      if (result.ok && result.files.length) {
        const saved = await keepBridgeFile(folder, song, result.files[0].path, format);
        bridgePaths.push(saved);
        bridged++;
        item._bridgeDone = true;
        song.local = saved;
      }
    }
    if (bridgePaths.length) {
      const r = await importToEpisode(ppro, bridgePaths, current.name, undefined, undefined, projectOf(current.id));
      if (r) imported = imported || r;
    }
  }
  await fileSongs([...paths, ...bridgePaths]);
  renderSongs();
  // 桥接没下成的（或没启用桥接）：打开 Suno 页面 + 监视保存位置自动导入
  const fallback = web.filter((item) => !item._bridgeDone);
  for (const item of fallback.slice(0, 10)) await openPage(songs.find((entry) => entry.id === item.id) ?? item);
  if (fallback.length) await startWatch(folder, current);
  const parts = [];
  if (imported) parts.push(`已导入 ${paths.length + bridgePaths.length} 首到「04 音乐 / ${imported.bin}」`);
  if (bridged) parts.push(`其中 ${bridged} 首用本地桥接下载（未花额度）`);
  if (fallback.length) parts.push(`${fallback.length} 首需网页下载，已打开${fallback.length > 10 ? '前 10 首的' : ''} Suno 页面；下载到保存位置后自动导入`);
  if (!bridgeTried && web.length) parts.push(bridgeHint ? `不花额度：${bridgeHint}` : '启用本地桥接后这些歌可不花额度自动下');
  notice(parts.join('；') || `下载结束：${s.done} 首。`, s.failed > 0 || fallback.length > 0);
});

byId('batch-cancel').addEventListener('click', () => { if (batch) { batch.cancel(); notice('已取消排队中的歌，正在下的几首会下完。'); } });

// ---------- UPM：打开网站搜索，等浏览器下好后导入 ----------
const upmFolderKey = 'ax-upm-folder';
let upmFolder, upmPicking;
// 连点两下只弹一次选择框
function pickUpmFolder(fresh) {
  upmPicking ??= findUpmFolder(fresh).finally(() => { upmPicking = undefined; });
  return upmPicking;
}
async function findUpmFolder(fresh) {
  if (!fresh && upmFolder) return upmFolder;
  let token = '';
  try { token = localStorage.getItem(upmFolderKey) || ''; } catch { /* 重新选 */ }
  if (!fresh && token) {
    try { upmFolder = await fs.getEntryForPersistentToken(token); await upmFolder.getEntries(); return upmFolder; } catch { upmFolder = undefined; }
  }
  notice('最好选一个只放 UPM 下载的文件夹（下载时在浏览器里存到这里），下好会自动导入。选「下载」这种公用文件夹也行，但每首会先问你。');
  const picked = await fs.getFolder();
  if (!picked) return null;
  upmFolder = picked;
  try { localStorage.setItem(upmFolderKey, await fs.createPersistentToken(picked)); } catch { /* 下次再选 */ }
  return picked;
}
// 公用文件夹里什么都有，不能见到音频就导
const sharedFolder = (path) => /(^|[\\/])(下载|downloads?|桌面|desktop|文档|documents|我的文档|temp|tmp)$/i.test(String(path).replace(/[\\/]+$/, ''));
const sameBytes = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);
// 下载文件夹常被清空：先复制到后台设的保存位置再导入，免得以后素材离线。同名同大小也要内容一样才算同一首
async function keepUpmFile(entry, bytes) {
  await refreshMusic().catch(() => {});
  if (!batchFolder || batchFolder.nativePath === entry.folderPath) return entry.nativePath;
  const [, stem, kind] = entry.name.match(/^(.*)\.([^.]+)$/);
  for (let n = 1; n < 50; n++) {
    const name = n === 1 ? entry.name : `${stem} (${n}).${kind}`;
    if (!await exists(batchFolder, name)) return writeBytes(batchFolder, name, bytes);
    const old = await batchFolder.getEntry(name);
    if ((await old.getMetadata()).size === bytes.length && sameBytes(await readBytes(batchFolder, name), bytes)) return old.nativePath;
  }
  return entry.nativePath;
}
// 文件头和长度对不对：'ok' / 'partial'（没下完） / 'bad'（不是这种音频）
function audioState(bytes, name) {
  const kind = name.split('.').pop().toLowerCase(), text = (at) => String.fromCharCode(...bytes.slice(at, at + 4));
  if (bytes.length < 16) return 'partial';
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (kind === 'wav' || kind.startsWith('aif')) {
    const wav = kind === 'wav', size = view.getUint32(4, wav) + 8;
    if (wav ? !['RIFF', 'RF64'].includes(text(0)) || text(8) !== 'WAVE' : text(0) !== 'FORM') return 'bad';
    return size > bytes.length + 1 && size < 0xffffff00 ? 'partial' : 'ok';   // 边录边写的文件长度填满，不算没下完
  }
  if (kind === 'm4a') {
    if (text(4) !== 'ftyp') return 'bad';
    for (let at = 0; at + 8 <= bytes.length;) { const size = view.getUint32(at); if (size < 8) break; at += size; if (at > bytes.length) return 'partial'; }
    return 'ok';
  }
  return text(0).startsWith('ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) ? 'ok' : 'bad';
}
async function openUpm(text, look) {
  const words = String(text ?? '').trim();
  if (!words) throw new Error('先写搜索词，例如 tense drama。');
  if (/[\u3400-\u9fff]/.test(words)) throw new Error('UPM 只认英文，请写英文搜索词，例如 tense drama。');
  const current = await currentEpisode();
  const folder = await pickUpmFolder(false);
  if (!folder) return;
  const watch = await startWatch(folder, current, 'upm-status', 'UPM ', keepUpmFile, sharedFolder(folder.nativePath));
  const failure = await shell.openExternal(upmUrl(words, look), '在 UPM 网站搜索音乐');
  if (failure) { if (watch.fresh) watch.stop(); throw new Error('没能打开浏览器，请再点一次。'); }
  notice(`已在浏览器打开 UPM 搜索「${words}」。${sharedFolder(folder.nativePath) ? '登录后点下载，下好后在这页确认是不是这首，再导入本集素材箱。' : `登录后存到 ${folder.nativePath}，下好会自动导入本集素材箱。`}`);
}
on('upm-open', () => openUpm(textOf('upm-query')));
on('upm-folder', async () => {
  const folder = await pickUpmFolder(true);
  if (!folder) return;
  byId('upm-status').textContent = `下载文件夹：${folder.nativePath}${sharedFolder(folder.nativePath) ? '。这是公用文件夹，每首会先问你；换成只放 UPM 的文件夹就能自动导入。' : ''}`;
  notice('已记住下载文件夹。');
});

// 监视文件夹：出现新的音频（大小和时间两次不变、没有下载中的临时文件、文件头完整）就导入本集；30 分钟后自动停。
// 每次等待记着自己的工程、集和文件夹，互不取消；同一个文件夹有几次等待时，新文件归最近开始的那次。
const watchers = new Map();   // 「状态栏|文件夹|集」→ 正在等的那一次
const UNFINISHED = /\.(crdownload|part|partial|download|opdownload|aria2|tmp)$/i;
const audioFile = (name) => /\.(mp3|wav|m4a|aiff?)$/i.test(name);
const ownFile = (entry) => ownFiles.has(entry.nativePath) || CUT_NAME.test(entry.name) || /^(MX-Suno|AX-Decode)-|-source\.(wav|mp3)$/i.test(entry.name);
async function fileMark(entry) {
  try { const { size, dateModified } = await entry.getMetadata(); return { size, mark: `${size}|${dateModified === undefined ? '' : Number(new Date(dateModified))}` }; } catch { return { size: -1, mark: '' }; }
}
function paintFound() {
  const box = byId('upm-found');
  while (box.firstChild) box.removeChild(box.firstChild);
  for (const me of watchers.values()) for (const [name, file] of me.files) {
    if (!file.ask || file.done) continue;
    const row = part('div', 'upm-line'), yes = part('button', 'upm-go', '导入这首'), no = part('button', 'upm-copy', '不是');
    yes.addEventListener('click', () => { file.ask = false; file.yes = true; paintFound(); });
    no.addEventListener('click', () => { file.ask = false; file.done = true; paintFound(); });
    row.append(part('span', 'upm-text', `${name} → ${me.current.name}`), yes, no);
    box.append(row);
  }
}
async function startWatch(folder, current, statusId = 'watch-status', source = '网页', keep = (entry) => entry.nativePath, ask = false) {
  const minutes = 30, status = byId(statusId), key = [statusId, folder.nativePath, current.id].join('|'), old = watchers.get(key);
  // 连着点几个关键词：接着等同一次，否则刚下好还没导入的会被当成旧文件漏掉。挪到最后，表示最近在用
  if (old && source !== '网页') { old.deadline = Date.now() + minutes * 60_000; old.fresh = false; watchers.delete(key); watchers.set(key, old); return old; }
  const beside = () => [...watchers.values()].filter((other) => !other.stopped && other.folder === folder.nativePath);
  const files = new Map(), start = await folder.getEntries();
  // 别的等待还没来得及看到的文件先归它，再记自己的起点
  for (const entry of start) {
    if (entry.isFolder || (!audioFile(entry.name) && !/\.zip$/i.test(entry.name))) continue;
    const { mark } = await fileMark(entry), last = beside().at(-1);
    if (last && !beside().some((other) => other.files.has(entry.name))) last.files.set(entry.name, { mark });
    files.set(entry.name, old?.files.get(entry.name)?.done === undefined && old?.files.has(entry.name) ? { ...old.files.get(entry.name) } : { mark, done: true });
  }
  // 起点必须在返回前建好：否则调用方刚写下的文件会被当成「早就存在」而永远不导入。
  old?.stop();
  const me = { folder: folder.nativePath, current, files, deadline: Date.now() + minutes * 60_000, stopped: false, fresh: true,
    stop() {
      me.stopped = true;
      if (watchers.get(key) === me) watchers.delete(key);
      if (![...watchers.keys()].some((other) => other.startsWith(statusId + '|'))) status.textContent = '';
      paintFound();
    } };
  watchers.set(key, me);
  const say = (text) => { if (!me.stopped) status.textContent = text; };
  say(`正在等待${source}下载的文件出现在 ${folder.nativePath}（${minutes} 分钟内）…`);
  const home = projectOf(current.id);
  async function look() {
    const entries = await folder.getEntries(), names = new Set(entries.map((entry) => entry.name));
    const loading = (name) => [...names].some((other) => UNFINISHED.test(other) && other.replace(UNFINISHED, '') === name);
    for (const entry of entries) {
      if (me.stopped) return;
      const zip = /\.zip$/i.test(entry.name);
      if (entry.isFolder || (zip ? source === '网页' : !audioFile(entry.name)) || ownFile(entry)) continue;
      const { size, mark } = await fileMark(entry), file = files.get(entry.name);
      if (size < 0) continue;   // 这次没读到大小，下一轮再看，不能当成换过内容
      if (file?.done && !file.mark) file.mark = mark;
      if (file?.done && file.mark === mark) continue;
      if (!file || file.done) {
        // 新文件，或同名但内容换过的
        const others = beside().filter((other) => other !== me);
        if (others.some((other) => other.files.has(entry.name) && !other.files.get(entry.name).done) || beside().at(-1) !== me) continue;
        files.set(entry.name, { mark });
        continue;
      }
      if (!(size > 0) || file.mark !== mark) { Object.assign(file, { mark, waits: 0, partial: false, ask: false, yes: false }); paintFound(); continue; }
      if (zip) {
        file.done = true;
        notice(`「${entry.name}」是压缩包，请解压到同一个文件夹（直接放在里面），会自动导入。`, true);
        continue;
      }
      if (loading(entry.name) || file.partial) {
        file.waits = (file.waits ?? 0) + 1;
        say(`「${entry.name}」还没下完整，继续等…`);
        if (file.waits === 20) notice(`「${entry.name}」一直没下完整。如果下载已经断了，请在浏览器里继续或重新下载。`, true);
        continue;
      }
      // 换到别的工程了：先不导，免得进错工程，切回来再导
      if (!await inProject(home)) { say(`「${entry.name}」已下载好，切回原来的工程后会自动导入。`); continue; }
      if (ask && !file.yes) {
        if (!file.ask) { file.ask = true; paintFound(); notice(`在公用下载文件夹里发现「${entry.name}」。是这一集的 UPM 音乐就点「导入这首」。`); say('发现新音频，请确认是不是要导入的。'); }
        continue;
      }
      try {
        const bytes = new Uint8Array(await entry.read({ format: binary })), state = bytes.length === size ? audioState(bytes, entry.name) : 'partial';
        if (state === 'partial') { file.partial = true; continue; }
        if (state === 'bad') { file.done = true; notice(`「${entry.name}」不是完整的音频文件，没有导入。请重新下载。`, true); continue; }
        if (me.stopped) return;
        const path = await keep({ name: entry.name, nativePath: entry.nativePath, folderPath: folder.nativePath }, bytes);
        const result = await importToEpisode(ppro, [path], current.name, undefined, undefined, home);
        file.done = true;
        notice(`已自动导入${source}下载的「${entry.name}」到「04 音乐 / ${result.bin}」。`);
        say(`已导入「${entry.name}」，继续等待下一首…`);
      } catch (error) {
        if (error.away) { say(`「${entry.name}」已下载好，切回原来的工程后会自动导入。`); continue; }
        // PR 正忙时会失败，隔几秒再试；三次都不行才放弃
        file.tries = (file.tries ?? 0) + 1;
        if (file.tries >= 3) { file.done = true; notice(`「${entry.name}」自动导入失败：${friendly(error)} 文件在 ${folder.nativePath}，可以手动拖进素材箱。`, true); }
      }
    }
  }
  void (async () => {
    let bad = 0;
    while (!me.stopped && Date.now() < me.deadline) {
      await new Promise((done) => setTimeout(done, 3000));
      if (me.stopped) return;
      // 下载中的临时文件会突然消失，偶尔读不到不算完；连续一分钟读不到才停
      try { await look(); bad = 0; } catch (error) {
        if (++bad < 20) continue;
        me.stop();
        notice(`读不到下载文件夹，已停止等待：${friendly(error)}`, true);
        return;
      }
    }
    if (!me.stopped) { me.stop(); if (!status.textContent) status.textContent = `已停止等待${source}下载（超过 ${minutes} 分钟）。`; }
  })();
  return me;
}

on('lib-place', async () => {
  const current = await currentEpisode();
  const first = songs.find((item) => item.checked);
  if (!first) throw new Error('请先勾选一首。');
  // 整首从 0 秒放要一条空轨
  const empty = trackManual ? null : trackChoices.find((item) => item.music && !item.occupied) ?? trackChoices.find((item) => item.role === 'empty');
  const trackValue = empty ? String(empty.index) : byId('track').value;
  if (!trackValue) throw new Error('没有空音轨。请在 PR 加一条空轨后点「刷新」。');
  if (!await musicFolder()) throw new Error('请先选择保存位置。');
  const format = downloadFormat();
  const name = fileName(first, format);
  let entryPath = first.local;
  if (!entryPath && await exists(batchFolder, name)) entryPath = (await batchFolder.getEntry(name)).nativePath;
  if (!entryPath) {
    const check = await suno.probe(first.id, format);
    if (!check.free) { first.free = false; renderSongs(); await openPage(first); throw new Error('这首需要在 Suno 网页下载，已打开页面。下载后会出现在本集素材箱，可手动拖到时间线。'); }
    entryPath = await writeBytes(batchFolder, name, await suno.download(first.id, format));
  }
  if (!first.local) { first.local = entryPath; renderSongs(); }
  const label = trackLabels.get(trackValue) ?? '所选轨';
  const placed = await placeOnTrack(ppro, Number(trackValue), entryPath, 0);
  await showTracks();
  notice(placed.alreadyPlaced ? '这首已在所选轨上。' : `已把「${first.title}」从 0 秒放到 ${label}，素材在「04 音乐 / ${current.name}」。`);
});

byId('batch-source').addEventListener('change', showBatchSource);

// ---------- 设置：账号 ----------
async function showAccount() {
  const connected = await showConnection();
  byId('account').textContent = connected ? '正在读取 Suno 账号…' : connectHint();
  byId('suno-login').style.display = connected ? 'none' : 'block';
  if (!connected) return;
  try {
    const usage = await suno.usage();
    byId('account').textContent = `Suno 已连接 · ${usage.plan ?? '套餐未知'} · 剩余积分 ${usage.credits ?? '?'}`;
  } catch (error) {
    byId('account').textContent = error.message;
    await showConnection();
  }
}

on('suno-login', async () => {
  const { online } = await suno.auth.status();
  sunoOnline = online;
  if (!online) throw new Error(connectHint());
  const failure = await shell.openExternal(`${libraryServer.base}/#bridge`, '打开曲库后台登录 Suno');
  if (failure) throw new Error('没能打开浏览器。直接切到「AX曲库后台」窗口，在「Suno 桥接」页登录也一样。');
  notice('在后台页面点「登录 Suno」，登录并同意授权后，面板会自动连上。');
});

// 后台登录、断开或关闭时，面板几秒内自己跟上，不用手动刷新
let watchingSuno = false;
setInterval(async () => {
  if (busy || watchingSuno) return;
  watchingSuno = true;
  try {
    const before = connectedNow;
    const wasOnline = sunoOnline;
    const connected = await showConnection();
    if (sunoOnline !== wasOnline) { await checkBackend(); await loadSongNotes(); await showLlm(); }
    if (connected !== before || sunoOnline !== wasOnline) await showAccount();
    if (connected && !before) notice('已用曲库后台的 Suno 登录。');
  } catch { /* 下一轮再看 */ } finally { watchingSuno = false; }
}, 5000);

// ---------- 本地音乐库：扫描 → 标签分类 → 按剧情点匹配 → 按时间铺轨 ----------
const localTokenKey = 'ax-local-library-token';
const localCacheKey = 'ax-local-library';
const localIndexFile = 'local-library.json';
const backendUrlKey = 'ax-library-backend';
const placeText = '按剧情点时间全部铺到所选轨';
let library = { folder: '', token: '', scannedAt: 0, tracks: [] };
let localCues = [];
let localSegments = [];    // 剧本分出来的段落：{ time, text, kind, tags }
const pickedTags = new Set();      // 「按标签筛选」里亮着的标签，空 = 不限
let filterCounts = new Map();      // 每个标签在库里有几首
let localMatches = [];     // 统一形状：{ seconds, text, path, stem, labels, tags, score, reasons, weak }
const localExclude = new Set();   // 「换一首」排除的曲目路径
let localEditPath;
let localConfirm;

const readBackendUrl = () => { try { return localStorage.getItem(backendUrlKey) || DEFAULT_BASE; } catch { return DEFAULT_BASE; } };
let libraryServer = new LibraryClient({ fetch: (...args) => fetch(...args), base: readBackendUrl() });
let backend = { online: false, tracks: 0, root: '' };
let backendDuration = 0;

function renderBackend() {
  const element = byId('local-backend');
  if (!element) return;
  element.className = backend.online ? 'description note ok' : 'description note warn';
  element.textContent = backend.online
    ? `后台已连接 · ${backend.tracks} 首${backend.root ? ` · ${backend.root}` : '（还没扫描）'}。扫描、打标签、匹配都走后台。`
    : ON_MAC ? '后台没启动。在「应用程序」里打开「AX曲库后台」，再点「连接后台」；不开后台也能用下面的本机扫描。'
    : '后台没启动。双击插件目录里的 library\\AX曲库后台.exe（或 start-library-server.bat），再点「连接后台」；不开后台也能用下面的本机扫描。';
  const mini = byId('local-backend-mini');
  if (mini) {
    mini.className = backend.online ? 'description note ok' : 'description note';
    mini.textContent = backend.online
      ? `分类后台已连接 · ${backend.tracks} 首，标签以后台为准。`
      : '分类后台没连接（在「设置 → 本地音乐库后台」连接），现在用面板自己的扫描。';
  }
}

async function checkBackend() {
  const health = await libraryServer.health();
  backendSeen = plainVersion(health?.version);
  if (health?.exe) try { localStorage.setItem(backendExeKey, health.exe); } catch { /* 用默认安装位置 */ }
  showBackendVersion();
  backend = health
    ? { online: true, tracks: health.tracks ?? 0, root: health.root ?? '' }
    : { online: false, tracks: 0, root: '' };
  renderBackend();
  syncLocalButtons();
  return backend;
}

if (ON_MAC) byId('backend-how').textContent = '在「应用程序」里打开「AX曲库后台」。Suno 登录和剧情分析模型都在后台设置。后台负责扫描、分类、改标签；「本地库」页优先用后台的标签。后台没开时本地库用面板自己的扫描。';
on('hot-check', () => checkHotUpdate(false));
on('hot-folder', () => checkHotUpdate(true));
on('backend-update', backendAction);
on('backend-banner-go', backendAction);
// 用安装包换好后台后，顶部的提醒自己消失
// 后台中途退出也要看得出来：正常时 15 秒看一次，连着两次没回应才算退出
let backendTick = 0, backendMissed = 0;
setInterval(async () => {
  if (swapping || (backendSeen && !backendOld() && ++backendTick % 3 && !backendMissed)) return;
  try {
    if (!await libraryServer.health() && backendSeen && ++backendMissed < 2) return;
    backendMissed = 0;
    await checkBackend();
  } catch { /* 下一轮再看 */ }
}, 5000);

on('local-backend-connect', async () => {
  const url = (textOf('local-backend-url') || DEFAULT_BASE).trim().replace(/\/+$/, '');
  if (!/^http:\/\/127\.0\.0\.1(:\d+)?$/.test(url) && !/^http:\/\/localhost(:\d+)?$/.test(url)) {
    throw new Error('后台只在本机运行，地址应形如 http://127.0.0.1:17881。');
  }
  try { localStorage.setItem(backendUrlKey, url); } catch { /* 只影响下次默认 */ }
  if (url !== libraryServer.base) resetLocalAnalysis();
  libraryServer = new LibraryClient({ fetch: (...args) => fetch(...args), base: url });
  byId('local-backend-url').value = url;
  if ((await checkBackend()).online) {
    const stats = await libraryServer.stats();
    if (stats) {
      byId('local-path').textContent = stats.root ? `音乐库（后台）：${stats.root}` : '后台已连接，但还没扫描音乐文件夹。';
      byId('local-stats').textContent = stats.total
        ? `${stats.total} 首 · 已归类 ${stats.tagged} 首${stats.top.length ? ` · ${stats.top.map((item) => `${item.label} ${item.count}`).join('、')}` : ''}`
        : '后台还没有曲目：点「选择音乐库文件夹」让后台扫描。';
    }
    notice('后台已连接，扫描 / 打标签 / 匹配都走后台。');
    return;
  }
  renderBackend();
  throw new Error(ON_MAC ? '连不上后台。先在「应用程序」里打开「AX曲库后台」，看到窗口再点连接。' : '连不上后台。先双击插件目录里的 library\\AX曲库后台.exe，看到窗口打开再点连接。');
});

on('local-backend-open', async () => {
  const failure = await shell.openExternal(libraryServer.base + '/', '打开本地音乐库后台');
  if (failure) throw new Error(`没能打开浏览器，手动访问 ${libraryServer.base}/`);
  notice(`已在浏览器打开 ${libraryServer.base}/（后台没启动时打不开）。`);
});

const localFrame = () => new Promise((done) => setTimeout(done, 0));
const isFolderEntry = (entry) => { try { return entry.isFolder === true; } catch { return false; } };

async function saveLibrary() {
  const text = serialize({ folder: library.folder, token: library.token, tracks: library.tracks });
  try {
    const dir = await fs.getDataFolder();
    const file = await dir.createFile(localIndexFile, { overwrite: true });
    await file.write(text, { format: storage.formats.utf8 });
    return true;
  } catch {
    try { localStorage.setItem(localCacheKey, text); return true; } catch { return false; }
  }
}

async function loadLibrary() {
  let text = '';
  try {
    const dir = await fs.getDataFolder();
    text = await (await dir.getEntry(localIndexFile)).read({ format: storage.formats.utf8 });
  } catch {
    try { text = localStorage.getItem(localCacheKey) ?? ''; } catch { text = ''; }
  }
  if (!text) return null;
  try { return deserialize(text); } catch { return null; }
}

function renderLibrary() {
  const stats = libraryStats(library.tracks);
  byId('local-path').textContent = library.folder
    ? (library.tracks.length ? `音乐库：${library.folder}` : `${library.folder}（没找到音频文件）`)
    : '还没选音乐库。';
  byId('local-stats').textContent = stats.total
    ? `${stats.total} 首 · 已归类 ${stats.tagged} 首${stats.top.length ? ` · ${stats.top.join('、')}` : ''}`
    : '扫描后显示曲目数、已归类数量和主要分类。';
  syncLocalButtons();
  return stats;
}

// 后台在线时曲目在后台库里，按钮不能只看本机索引
function syncLocalButtons() {
  const total = backend.online ? backend.tracks : library.tracks.length;
  turnOff(byId('local-tag'), !total);
  turnOff(byId('local-match'), !total);
  turnOff(byId('local-place'), !localMatches.length);
}

// 递归扫描：只读目录名和文件名，不改动任何文件
async function scanLibrary(folder) {
  const root = folder.nativePath;
  const found = [];
  let folders = 0;
  const queue = [{ entry: folder, depth: 0 }];
  while (queue.length && found.length < MAX_TRACKS) {
    const { entry, depth } = queue.shift();
    let entries = [];
    try { entries = await entry.getEntries(); } catch { continue; }
    folders++;
    for (const child of entries) {
      if (isFolderEntry(child)) { if (depth < 8) queue.push({ entry: child, depth: depth + 1 }); continue; }
      if (isAudio(child.name)) found.push(child.nativePath);
      if (found.length >= MAX_TRACKS) break;
    }
    if (folders % 5 === 0) {
      byId('local-stats').textContent = `正在扫描：${folders} 个文件夹，${found.length} 首…`;
      await localFrame();
    }
  }
  return { root, found };
}

async function rescan(folder) {
  notice('正在扫描本地音乐库（只读文件名和目录，不改任何文件）…');
  const { root, found } = await scanLibrary(folder);
  const previous = new Map(library.tracks.map((track) => [track.path.toLowerCase(), track]));
  const tracks = [];
  for (const path of found) {
    const old = previous.get(path.toLowerCase());
    const built = makeTrack({
      path, root, title: old?.title, artist: old?.artist, genre: old?.genre,
      llmTags: old?.llmTags, custom: old?.custom,
    });
    if (built) tracks.push(built);
  }
  library.tracks = tracks;
  library.folder = root;
  library.scannedAt = Date.now();
  resetLocalAnalysis();
  const stats = renderLibrary();
  const saved = await saveLibrary();
  const judged = stats.total >= MAX_TRACKS ? `（已到 ${MAX_TRACKS} 首上限，子文件夹更深的部分没扫）` : '';
  notice(`本地库：${tracks.length} 首，已归类 ${stats.tagged} 首${saved ? '，索引已缓存' : '，索引没能缓存，重启后要重扫'}${judged}。`);
}

// 后台在线时：扫描交给后台（后台存 SQLite，面板只读结果）
async function scanWithBackend(root) {
  byId('local-stats').textContent = '后台正在扫描并分类（大库要几十秒）…';
  const result = await libraryServer.scan(root, { llm: false });
  resetLocalAnalysis();
  const warning = [result.scanWarning, result.warning].filter(Boolean).join('；');
  library.tracks = [];
  library.folder = result.root;
  renderLibrary();
  byId('local-path').textContent = `音乐库（后台）：${result.root}`;
  byId('local-stats').textContent = `${result.total} 首 · 本次新增 ${result.added} · 更新 ${result.updated}${warning ? ` · ${warning}` : ''}`;
  await checkBackend();
  const hint = warning ? `；${warning}` : '';
  notice(`后台分类完成：${result.total} 首（新增 ${result.added}）${hint}。要更准就点「用 DeepSeek / GPT 给文件名打标签」。`, Boolean(warning));
  return result;
}

on('local-folder', async () => {
  const folder = await fs.getFolder();
  if (!folder) return;
  library.token = '';
  try {
    library.token = await fs.createPersistentToken(folder);
    localStorage.setItem(localTokenKey, library.token);
  } catch { /* 本次仍可用，只是下次要重选 */ }
  library.folder = folder.nativePath;
  if ((await checkBackend()).online) { await scanWithBackend(library.folder); return; }
  await rescan(folder);
});

on('local-rescan', async () => {
  if ((await checkBackend()).online) {
    const root = backend.root || library.folder;
    if (!root) throw new Error('后台还没扫描过。请先点「选择音乐库文件夹」。');
    await scanWithBackend(root);
    return;
  }
  let folder = null;
  // 索引里没存住授权时，退回选文件夹时另存在 localStorage 的那份
  const token = library.token || localStorage.getItem(localTokenKey) || '';
  try { if (token) folder = await fs.getEntryForPersistentToken(token); } catch { folder = null; }
  if (!folder) folder = await fs.getFolder();
  if (!folder) throw new Error('请先选择音乐库文件夹。');
  await rescan(folder);
});

on('local-tag', async () => {
  if ((await checkBackend()).online) {
    byId('local-tag-status').textContent = '后台正在给曲目打标签（只发文件名）…';
    const result = await libraryServer.tagAll();
    await checkBackend();
    const stats = await libraryServer.stats();
    if (stats) byId('local-stats').textContent = `${stats.total} 首 · 已归类 ${stats.tagged} 首${stats.top.length ? ` · ${stats.top.map((item) => `${item.label} ${item.count}`).join('、')}` : ''}`;
    byId('local-tag-status').textContent = `后台打标完成：${result.tagged ?? 0} 首。标签存在后台库里，面板直接读。`;
    notice(`后台标签已更新（${result.tagged ?? 0} 首）。`);
    return;
  }
  if (!library.tracks.length) throw new Error('请先选择并扫描本地音乐库。');
  throw new Error('AI 打标签要用曲库后台。先打开「AX曲库后台」，再点一次。');
});

// 没有剧情点时按每段时长均分，并用落在该段内的对白文本参与匹配
function spanCues(duration, lines, span) {
  const cues = [];
  for (let time = 0; time < duration - 0.5; time += span) {
    const text = lines.filter((line) => line.start < time + span && line.end > time).map((line) => line.text).join(' ').slice(0, 200);
    cues.push({ time: Math.round(time * 10) / 10, text, kind: 'underlay' });
  }
  return cues;
}

async function cuesForLocal(source, current) {
  if (source === 'cues') {
    const cues = parseCues(textOf('cues'));
    if (!cues.length) throw new Error('「剧情点」框里没有可识别的时间行（例如 00:31 真相揭露，音乐抬起）。');
    return cues;
  }
  if (source === 'auto') {
    const model = await requireLlm('也可以在「剧情来源」里改选「用剧情点框」或「按对白密度分段」。');
    notice(`正在用 ${model} 分析本集剧情（约 10–60 秒）…`);
    const result = await analyzeEpisode({
      ask: askModel,
      cut: await cutNow(), duration: current.duration, name: current.name, srt: srtText, synopsis: textOf('synopsis'),
    });
    byId('brief').value = result.brief;
    byId('cues').value = result.cues;
    byId('prompt').value = result.prompt;
    cueMarks = result.marks;
    writePieces(current.duration);
    return result.plan.cues.map(cueFromPlan);
  }
  const span = Math.min(120, Math.max(8, Number(textOf('local-span')) || 25));
  const lines = srtText ? srtLines(srtText, current.duration) : [];
  return spanCues(current.duration, lines, span);
}

// ---------- ① 剧本 → 段落 ----------
async function buildSegments(current) {
  const source = byId('local-source').value;
  if (source !== 'script') {
    const cues = await cuesForLocal(source, current);
    return { segments: cues.map((cue) => ({ time: cue.time, text: cue.text, kind: cue.kind || 'underlay', tags: tagText(cue.text).tags })), how: '关键词' };
  }
  const script = textOf('local-script').trim();
  if (!script) throw new Error('先在「① 粘贴剧本」里贴上本集剧本；没有剧本可以把「剧情来源」改成自动分析。');
  const status = await showLlm();
  if (!status?.ready) return { segments: scriptSegments(script, current.duration), how: `关键词粗分，${status ? '在后台设好模型' : '打开曲库后台'}会更准` };
  notice(`正在用 ${status.label} 分析剧本（约 10–60 秒）…`);
  return { segments: await analyzeScript({ ask: askModel, script, duration: current.duration }), how: status.label };
}

function moodLabel(id) { return MOOD_BY_ID.get(id)?.label ?? id; }

function renderSegments() {
  const list = byId('local-segments');
  while (list.firstChild) list.removeChild(list.firstChild);
  for (const segment of localSegments) {
    const row = document.createElement('div');
    row.className = 'song';
    const info = document.createElement('div');
    info.className = 'info';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = `${clock(segment.time)} · ${KIND_LABEL[segment.kind] ?? '铺底'}`;
    const tags = document.createElement('span');
    tags.className = 'seg-tags';
    tags.textContent = segment.tags.length ? `　${segment.tags.map(moodLabel).join('、')}` : '　（没认出情绪）';
    title.appendChild(tags);
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = segment.text || '—';
    info.appendChild(title);
    info.appendChild(meta);
    row.appendChild(info);
    list.appendChild(row);
  }
}

// ---------- ② 按标签筛选 ----------
async function libraryTracksForFilter() {
  if ((await checkBackend()).online) {
    const data = await libraryServer.exportAll();
    if (!Array.isArray(data?.tracks)) throw new Error('无法读取后台曲库标签，请检查连接后重新分析。');
    return data.tracks;
  }
  return library.tracks;
}

function renderFilter() {
  const box = byId('local-filter');
  while (box.firstChild) box.removeChild(box.firstChild);
  const used = [...new Set(localSegments.flatMap((segment) => segment.tags))];
  for (const id of used) {
    const count = filterCounts.get(id) ?? 0;
    const chip = part('button', '');
    chip.className = `btn chip${pickedTags.has(id) ? ' on' : ''}${count ? '' : ' none'}`;
    chip.textContent = `${moodLabel(id)} · ${count} 首`;
    chip.title = count ? '点一下切换：亮着的标签才参与匹配' : '曲库里没有这类歌，这段建议用 Suno 现生成';
    chip.addEventListener('click', () => {
      if (pickedTags.has(id)) pickedTags.delete(id); else pickedTags.add(id);
      clearLocalMatches();
      renderFilter();
    });
    box.appendChild(chip);
  }
  if (!used.length) {
    byId('local-pool').textContent = localSegments.length ? '剧本里没认出情绪标签，匹配时会在整个曲库里挑。' : '先在上一步分析剧本。';
    return;
  }
  const missing = used.filter((id) => !filterCounts.get(id)).map(moodLabel);
  byId('local-pool').textContent = [
    pickedTags.size ? `每段只在自己亮着的标签里挑歌（共 ${pickedTags.size} 个标签）` : '没点亮标签：每段在整个曲库里挑',
    missing.length ? `曲库里没有：${missing.join('、')}（这几段建议用 Suno 生成，或去后台给歌补标签）` : '',
  ].filter(Boolean).join('。') + '。';
}

// 剧本、序列或筛选条件变化后，旧结果不能继续铺轨。
let analysisRevision = 0;
let confirmedTrack;
function cancelLocalConfirm() {
  clearTimeout(localConfirm);
  localConfirm = undefined;
  confirmedTrack = undefined;
  byId('local-place').textContent = placeText;
}

function clearLocalMatches() {
  localCues = [];
  localMatches = [];
  localExclude.clear();
  localEditPath = undefined;
  byId('local-edit-name').textContent = '未选择曲目';
  byId('local-tags-value').value = '';
  renderMatches();
  byId('local-match-status').textContent = '请重新匹配歌曲。';
}

function resetLocalAnalysis() {
  analysisRevision++;
  localSegments = [];
  pickedTags.clear();
  clearLocalMatches();
  renderSegments();
  renderFilter();
  byId('local-script-status').textContent = '请重新分析当前序列的剧本。';
}

byId('local-track').addEventListener('change', cancelLocalConfirm);
byId('local-script').addEventListener('input', () => {
  const text = textOf('local-script');
  if (useSeason(text, '粘贴的剧本')) return;
  if (chosen()) { byId('synopsis').value = text; keepEpisode(); renderTree(); }
  resetLocalAnalysis();
});
byId('cues').addEventListener('input', () => {
  if (byId('local-source').value === 'cues') resetLocalAnalysis();
});
byId('local-span').addEventListener('input', resetLocalAnalysis);
byId('local-source').addEventListener('change', () => {
  resetLocalAnalysis();
  byId('local-span-field').style.display = byId('local-source').value === 'srt' ? 'block' : 'none';
});

async function analyzeForLocal() {
  const current = await currentEpisode();
  const revision = analysisRevision;
  const { segments, how } = await buildSegments(current);
  if (!segments.length) throw new Error('没分出段落：剧本太短，或时间格式认不出来。');
  const counts = tagCounts(await libraryTracksForFilter());
  if (revision !== analysisRevision) throw new Error('分析内容已变化，请重新分析。');
  clearLocalMatches();
  localSegments = segments;
  filterCounts = counts;
  pickedTags.clear();
  // 默认只亮曲库里有歌的标签
  for (const id of new Set(segments.flatMap((segment) => segment.tags))) if (filterCounts.get(id)) pickedTags.add(id);
  renderSegments();
  renderFilter();
  const tagged = segments.filter((segment) => segment.tags.length).length;
  byId('local-script-status').textContent = `分成 ${segments.length} 段（${how}），${tagged} 段认出了情绪。不对可以改剧本再分析。`;
  backendDuration = current.duration;
  return current;
}

on('local-analyze', async () => {
  await analyzeForLocal();
  notice(`剧本分析完成：${localSegments.length} 段。看一下「② 按标签筛选」，然后点「按剧本匹配歌曲」。`);
});

// 后台和本机两种来源统一成同一形状，界面和落轨只认这个
function toMatch({ seconds, text, path, stem, labels, tags, score, reasons, weak }) {
  return {
    seconds, text: text ?? '', path, stem: stem || baseName(path),
    labels: labels ?? [], tags: tags ?? [], score: score ?? 0, reasons: reasons ?? [], weak: Boolean(weak),
  };
}

// 一次匹配固定曲库来源，避免后台断线后把手改标签写进另一套索引。
let matchServer = null;
async function pickMusic(cues, exclude) {
  const active = localCues;
  if (!matchServer) {
    return matchCues(cues, library.tracks, {
      minScore: 7, ban: (cue, track) => exclude.has(track.path),
    }).map(({ cue, track, score, reasons, weak }) => toMatch({
      ...track, seconds: cue.time, text: cue.text, score, reasons, weak,
    }));
  }
  const data = await matchServer.match({ cues, duration: backendDuration, reuse: false, exclude: [...exclude] });
  if (active !== localCues) throw new Error('匹配条件已变化，请重新匹配。');
  if (!Array.isArray(data.picks)) throw new Error('后台未返回有效的匹配列表。');
  return data.picks.map((pick) => {
    const cue = cues.find((item) => Math.abs(item.time - pick.time) < 0.001);
    if (!cue || !pick.path || exclude.has(pick.path)) throw new Error('后台匹配结果与当前段落不一致。');
    return toMatch({ ...pick, seconds: cue.time });
  });
}

async function rematch() {
  if (!localCues.length) return;
  const active = localCues;
  localMatches = [];
  renderMatches();
  byId('local-match-status').textContent = '正在匹配歌曲…';
  try {
    const matches = await pickMusic(active, localExclude);
    if (active !== localCues) throw new Error('匹配条件已变化，请重新匹配。');
    localMatches = matches;
    renderMatches();
  } catch (error) {
    if (active === localCues) byId('local-match-status').textContent = '匹配失败，请检查曲库后重试。';
    throw error;
  }
}

async function swapMusic(match) {
  const previous = localMatches;
  const cue = localCues.find((item) => item.time === match.seconds);
  if (!cue) throw new Error('段落已变化，请重新匹配。');
  const exclude = new Set([...localExclude, ...previous.map((item) => item.path)]);
  const [replacement] = await pickMusic([cue], exclude);
  if (previous !== localMatches) throw new Error('段落已变化，请重新匹配。');
  if (!replacement) throw new Error('没有其他可用歌曲，已保留原曲。');
  localExclude.add(match.path);
  if (localEditPath === match.path) {
    localEditPath = undefined;
    byId('local-edit-name').textContent = '未选择曲目';
    byId('local-tags-value').value = '';
  }
  localMatches = previous.map((item) => item === match ? replacement : item);
  renderMatches();
}

function renderMatches() {
  cancelLocalConfirm();
  syncLocalButtons();
  const list = byId('local-list');
  while (list.firstChild) list.removeChild(list.firstChild);
  if (!localMatches.length) {
    byId('local-match-status').textContent = '没有匹配到曲目：库里的音频可能都还没标签，先点上面的「打标签」，或换一批文件。';
    return;
  }
  const weak = localMatches.filter((match) => match.weak).length;
  byId('local-match-status').textContent = `${localMatches.length} 段：按剧情点时间顺序铺到所选轨${weak ? `；其中 ${weak} 段和剧情不太贴，建议这几段用 Suno 现生成` : ''}。`;
  for (const match of localMatches) {
    const row = document.createElement('div');
    row.className = 'song';
    const info = document.createElement('div');
    info.className = 'info';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = `${clock(match.seconds)} · ${match.stem}`;
    const badge = document.createElement('span');
    badge.className = match.weak ? 'badge credit' : 'badge free';
    badge.textContent = match.weak ? '不太贴' : `${Math.round(match.score)} 分`;
    title.appendChild(badge);
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = [
      match.labels.join('、') || '无标签',
      match.reasons.length ? `命中 ${match.reasons.join('、')}` : '',
      String(match.text ?? '').slice(0, 36),
    ].filter(Boolean).join(' · ');
    info.appendChild(title);
    info.appendChild(meta);
    const edit = part('button', 'quiet');
    edit.textContent = '改标签';
    edit.addEventListener('click', () => {
      if (busy || !localMatches.includes(match)) return;
      localEditPath = match.path;
      byId('local-edit-name').textContent = match.stem;
      byId('local-tags-value').value = (match.tags ?? []).join(', ');
      byId('local-edit-hint').textContent = `可用标签：${MOODS.map((mood) => mood.id).join(' / ')}`;
    });
    const swap = part('button', 'quiet download');
    swap.textContent = '换一首';
    swap.addEventListener('click', async () => {
      if (busy || !localMatches.includes(match)) return;
      busy = true;
      cancelLocalConfirm();
      try {
        await swapMusic(match);
        notice(`已排除「${match.stem}」，${clock(match.seconds)} 这段重新匹配。`);
      } catch (error) {
        notice(friendly(error), true);
      } finally { busy = false; }
    });
    row.appendChild(info);
    row.appendChild(edit);
    row.appendChild(swap);
    list.appendChild(row);
  }
}

on('local-match', async () => {
  cancelLocalConfirm();
  const online = (await checkBackend()).online;
  if (!online && !library.tracks.length) throw new Error('请先在「音乐库」选择并扫描文件夹，或在「设置」连接分类后台。');
  // 还没分析剧本就先分析一次
  const current = localSegments.length ? await currentEpisode() : await analyzeForLocal();
  if (backend.online !== online) throw new Error('曲库连接已变化，请重新匹配。');
  clearLocalMatches();
  localCues = musicCues(localSegments, pickedTags, current.duration);
  if (!localCues.length) throw new Error('没有可配乐的段落，请检查留白和序列时长范围内的时间码。');
  backendDuration = current.duration;
  matchServer = online ? libraryServer : null;
  await rematch();
  if (!localMatches.length) {
    throw new Error(online ? '后台库里没有可匹配的曲目：先让后台扫描音乐文件夹并打标签。' : '本机库里没有可匹配的曲目：先扫描，或点「打标签」。');
  }
  const weak = localMatches.filter((match) => match.weak).length;
  const short = localCues.length - localMatches.length;
  notice(`${online ? '后台' : '本机'}匹配完成：${localMatches.length} 段配乐${weak ? `，${weak} 段不太贴` : ''}${short > 0 ? `；曲库歌不够，少配了 ${short} 段` : ''}。确认后可一键铺到所选轨。`, short > 0);
});

on('local-tags-save', async () => {
  if (!localEditPath) throw new Error('先在匹配结果里点一首的「改标签」。');
  const ids = [...new Set(textOf('local-tags-value').split(/[\s,，、]+/).map((id) => id.trim().toLowerCase()).filter(Boolean))];
  const unknown = ids.filter((id) => !MOOD_BY_ID.has(id));
  if (unknown.length) throw new Error(`不认识的标签：${unknown.join('、')}。可用：${MOODS.map((mood) => mood.id).join(', ')}`);
  const path = localEditPath;
  cancelLocalConfirm();
  if (matchServer) {
    const saved = await matchServer.setTags(path, ids);
    if (path !== localEditPath) return;
    byId('local-edit-hint').textContent = '已写回后台库（SQLite），面板以后直接读这里的标签。';
    localExclude.clear();
    if (localCues.length) await rematch();
    notice(`后台标签已保存：${baseName(path)} → ${(saved.tags ?? ids).join('、') || '（空）'}${localCues.length ? '，匹配已重算' : ''}。`);
    return;
  }
  const at = library.tracks.findIndex((track) => track.path === localEditPath);
  if (at < 0) throw new Error('这首不在当前索引里，请重新扫描。');
  library.tracks[at] = {
    ...library.tracks[at], tags: ids,
    labels: ids.map((id) => MOOD_BY_ID.get(id).label), custom: ids.join(','),
  };
  await saveLibrary();
  renderLibrary();
  localExclude.clear();
  if (localCues.length) await rematch();
  notice(`标签已保存：${library.tracks[at].stem} → ${ids.join('、') || '（空）'}${localCues.length ? '，匹配已重算' : ''}。`);
});

on('local-place', async () => {
  if (!localMatches.length) throw new Error('请先点「匹配本地音乐库」。');
  const value = byId('local-track').value;
  if (!value) throw new Error('没有空音轨。请在 PR 加一条空音轨后点右上「刷新」。');
  if (!localConfirm || confirmedTrack !== value) {
    cancelLocalConfirm();
    confirmedTrack = value;
    localConfirm = setTimeout(cancelLocalConfirm, 6000);
    byId('local-place').textContent = '再点一次确认铺到所选空轨';
    notice('确认后按剧情点时间铺到所选空轨。6 秒内再点一次。');
    return;
  }
  cancelLocalConfirm();
  const confirmed = localMatches;
  const current = await currentEpisode();
  if (confirmed !== localMatches || byId('local-track').value !== value) throw new Error('曲目或音轨已变化，请重新确认。');
  const label = trackLabels.get(value) ?? '所选轨';
  const placements = localMatches
    .map((match) => {
      const cue = localCues.find((item) => Math.abs(item.time - match.seconds) < 0.001);
      if (!cue) throw new Error('匹配时间与剧本不一致，请重新匹配。');
      return { path: match.path, seconds: cue.time, end: cue.end };
    });
  notice(`正在把 ${placements.length} 段本地音乐铺到 ${label}…`);
  const result = await placeSegments(ppro, Number(value), placements, current);
  await showTracks().catch(() => {});
  const failed = result.failed.length ? `；${result.failed.length} 段未确认完成（${result.failed[0].message}）` : '';
  const short = result.done.filter((item) => item.short).length;
  notice(`已核实 ${result.placed} 段到 ${label}，素材在「04 音乐 / ${result.bin}」${short ? `；${short} 段音乐短于段落，尾部留空` : ''}${failed}。`, result.failed.length > 0 || short > 0);
});

// ---------- 导航与启动 ----------
for (const name of ['score', 'results', 'batch', 'local']) byId('view-' + name).addEventListener('click', () => showView(name));
byId('view-settings').addEventListener('click', () => { showView(view === 'settings' ? lastView : 'settings'); if (view === 'settings') void showAccount(); });
byId('connection').addEventListener('click', () => { showView('settings'); void showAccount(); });
byId('track').addEventListener('change', refresh);
showBatchSource();
showFormat();
renderPresets();
byId('local-backend-url').value = readBackendUrl();
byId('local-edit-hint').textContent = `可用标签：${MOODS.map((mood) => mood.id).join(' / ')}`;
void showLlm().catch(() => {});
try { refresh(); } catch (error) { notice(friendly(error), true); }

// 面板入口：装了热更新外壳时 boot.js 已经登记，这里只挂 show 回调；没有外壳（直接加载）时自己登记
const panelShow = () => { if (!episode && !busy) void syncSequence().catch(() => {}); };
if (globalThis.__hotShell) globalThis.__axPanelShow = panelShow;
else entrypoints.setup({ panels: { axSuno: { show: panelShow } } });
showBundle();
// 以实际加载的热更新版本为准。面板启动时可能错过宿主的首次 show。
function reportPanel() {
  const phase=arguments[0];
  const pr=typeof host!=='undefined' && host?.version;
  const extra=(pr && /^\d+(?:\.\d+){1,3}$/.test(pr)?'&pr='+pr:'')+
    (phase==='error'||phase==='done'?'&placement='+phase:'')+(phase==='error' && Number.isInteger(arguments[1])?'&reason='+arguments[1]:'');
  const v = globalThis.__bundle?.version || byId('app-ver').textContent.replace(/^v/,'');
  if (/^\d+\.\d+\.\d+$/.test(v)) void libraryServer._get('/health?panelVersion=' + v + extra, 3000).catch(() => {});
}
reportPanel();
setInterval(reportPanel, 30000);
panelShow();

void (async () => {
  await showConnection().catch(() => {});
  await loadSongNotes().catch(() => {});
  try {
    const token = localStorage.getItem(folderPreference);
    if (token) { batchFolder = await fs.getEntryForPersistentToken(token); showFolderName(batchFolder); }
  } catch { /* 文件夹被移动后重新选择即可 */ }
  await refreshMusic().catch(() => {});
  // 在后台改了设置，回到面板几秒内就跟上
  setInterval(() => { if (!scrollingNow() && !resting()) refreshMusic().catch(() => {}); }, 5000);
  // 本地库：先加载本机缓存的索引（不等后台，后台离线也能马上用），再看后台在不在
  try {
    const restored = await loadLibrary();
    if (restored) library = restored;
    if (!library.token) library.token = localStorage.getItem(localTokenKey) || '';
    if (library.token) {
      try { const folder = await fs.getEntryForPersistentToken(library.token); if (folder) library.folder = folder.nativePath; } catch { /* 重选即可 */ }
    }
    if (library.tracks?.length || library.folder) renderLibrary();
  } catch { /* 索引坏了就重扫 */ }
  try {
    if ((await checkBackend()).online) {
      const stats = await libraryServer.stats();
      if (stats) {
        byId('local-path').textContent = stats.root ? `音乐库（后台）：${stats.root}` : '后台已连接，但还没扫描音乐文件夹。';
        byId('local-stats').textContent = stats.total
          ? `${stats.total} 首 · 已归类 ${stats.tagged} 首${stats.top.length ? ` · ${stats.top.map((item) => `${item.label} ${item.count}`).join('、')}` : ''}`
          : '后台还没有曲目：点「选择音乐库文件夹」让后台扫描。';
      }
    }
  } catch { renderBackend(); }
})();
