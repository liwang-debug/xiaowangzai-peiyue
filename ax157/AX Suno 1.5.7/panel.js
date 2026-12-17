// AX Suno 配乐：Premiere 原生 UXP 面板。不需要 Node、启动窗口或连接码。
const ppro = require('premierepro');
const { entrypoints, host, shell, storage } = require('uxp');
const { Suno } = require('./lib/suno.js');
const { SunoCn, audioKind } = require('./lib/sunocn.js');
const { hostOf } = require('./lib/util.js');
const { conformWav, inspectWav } = require('./lib/wav.js');
const { PublicSong, publicSongUrls } = require('./lib/publicSong.js');
const publicSong = new PublicSong({ fetch });
const { Bridge } = require('./lib/bridge.js');
const bridge = new Bridge({ fetch });
const { Batch, MAX_BATCH, parseIds, fileName } = require('./lib/batch.js');
const { clock, makePrompt, srtTimes } = require('./lib/score.js');
const { bridgeEstimate, bridgeEstimateText } = require('./lib/estimate.js');
const { analyzeEpisode, writeLyrics, srtLines, PROVIDERS } = require('./lib/analyze.js');
const { readSequence, tracks, playScore, putScore, importToEpisode, placeOnTrack, placeSegments } = require('./lib/premiere.js');
const {
  MAX_TRACKS, MOODS, MOOD_BY_ID, isAudio, baseName, makeTrack, mergeTags,
  parseCues, cueFromPlan, matchCues, tagTracks, serialize, deserialize, libraryStats,
  tag: tagText, KIND_LABEL, scriptSegments, analyzeScript, musicCues, tagCounts,
} = require('./lib/localLibrary.js');
const { LibraryClient, DEFAULT_BASE } = require('./lib/libraryClient.js');
const Hot = require('./lib/hot.js');

const fs = storage.localFileSystem;
const binary = storage.formats.binary;
const byId = (id) => document.getElementById(id);
const canDragToTimeline = Number.parseInt(host?.version, 10) >= 27;

// ---------- 令牌存放：Premiere 加密存储（没有时退回 localStorage） ----------
const secure = storage.secureStorage;
const store = {
  async get(key) {
    try {
      if (secure) { const value = await secure.getItem(key); return value ? String.fromCharCode(...new Uint8Array(value)) : null; }
    } catch { /* 没有存过 */ }
    try { return localStorage.getItem(key); } catch { return null; }
  },
  async set(key, value) {
    if (secure) { await secure.setItem(key, value); return; }
    localStorage.setItem(key, value);
  },
  async remove(key) {
    try { if (secure) await secure.removeItem(key); } catch { /* 忽略 */ }
    try { localStorage.removeItem(key); } catch { /* 忽略 */ }
  },
};
const suno = new Suno({ fetch: (...args) => fetch(...args), store });
const cn = new SunoCn({ fetch: (...args) => fetch(...args), store });

// ---------- 平台：Suno 官方 / 苏诺之音（suno.cn，第三方） ----------
const providerPreference = 'ax-suno-provider';
let provider = (() => { try { return localStorage.getItem(providerPreference) === 'sunocn' ? 'sunocn' : 'suno'; } catch { return 'suno'; } })();
const client = () => (provider === 'sunocn' ? cn : suno);
const label = () => (provider === 'sunocn' ? '苏诺之音' : 'Suno');
const generateLabel = () => (provider === 'sunocn' ? '生成整集配乐（先报价，不扣费）' : '生成整集配乐（扣积分，出 2 版）');
let pendingQuote;   // 苏诺之音报价单 { id, points, sequence, prompt }
let cnWaiting;      // 正在等网页授权 { aborted }

// ---------- 状态 ----------
let episode;
let job;            // { key, sequence, duration, prompt, clips: [{id,title,duration,completed,failed}] }
let dialogue = [];
let srtText = '';   // 原始 SRT，给剧情分析用
let busy = false;
let view = 'score';
let lastView = view;
let confirmTimer;
let trackLabels = new Map();
let pollTimer;

function showView(next) {
  view = next;
  if (next !== 'settings') lastView = next;
  for (const name of ['score', 'song', 'results', 'batch', 'local', 'settings']) {
    byId('page-' + name).style.display = name === next ? 'block' : 'none';
    if (name !== 'settings') byId('view-' + name).className = name === next ? 'tab active' : 'tab';
  }
  // 设置页打开时按钮变成「完成」并高亮，再点回到上一个标签页
  byId('view-settings').textContent = next === 'settings' ? '完成' : '设置';
  byId('view-settings').className = next === 'settings' ? 'quiet active' : 'quiet';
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

function on(id, callback) {
  const button = byId(id);
  button.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    // 处理中：被点的按钮高亮，其它按钮整体变暗，避免以为没点上
    const before = button.className;
    button.className = `${before} working`;
    document.body.className = 'busy';
    refresh();
    try { await callback(); } catch (error) { notice(friendly(error), true); } finally {
      busy = false;
      if (button.className === `${before} working`) button.className = before;
      document.body.className = '';
      refresh();
    }
  });
}

async function showConnection() {
  const connected = await client().auth.connected();
  byId('connection').textContent = `${label()} ${connected ? '已连接' : '未连接'}`;
  byId('connection').className = connected ? 'connection connected' : 'connection';
  return connected;
}

// ---------- 热更新：不关 PR 换界面和脚本（外壳 boot.js 负责启动时挑版本，做法同小旺仔导出） ----------
const hotFolderKey = 'ax-hot-folder';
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
    notice(`已经是最新：当前 ${b.version}，更新文件夹里最高 ${top.version}。`);
    return;
  }
  const entry = await folder.getEntry(top.name);
  const pack = Hot.checkBundle(Hot.readZip(await entry.read({ format: storage.formats.binary })), b.shell);
  if (pack.manifest.version !== top.version) throw new Error(`${top.name} 里的版本是 ${pack.manifest.version}，和文件名对不上，请重新打包。`);
  if (pack.needsShell) throw new Error(`${top.version} 改了插件外壳，不能热更新。请关掉 PR，用 ${top.version} 的安装包（Install-Windows.cmd）重装。`);
  if (!hotReady || hotReady.version !== top.version) {
    hotReady = { version: top.version, files: pack.files, name: top.name };
    byId('hot-check').textContent = `更新到 ${top.version} 并重新加载`;
    notice(`找到 ${top.version}（当前 ${b.version}）。再点一次「更新到 ${top.version}」安装，面板会重新加载，不用关 PR。`);
    return;
  }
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
// 保存位置同时显示在歌曲库和 MusicBuddy 卡片上
function showFolderName(folder) {
  byId('batch-folder-name').textContent = folder.nativePath;
  byId('buddy-folder').textContent = `保存位置：${folder.nativePath}`;
}
async function musicFolder() {
  return batchFolder ?? await selectMusicFolder();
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
async function writeBytes(folder, name, bytes) {
  const file = await folder.createFile(name, { overwrite: true });
  await file.write(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), { format: binary });
  return file.nativePath;
}
async function readBytes(folder, name) {
  const file = await folder.getEntry(name);
  return new Uint8Array(await file.read({ format: binary }));
}

// ---------- 序列与任务 ----------
const jobKey = (sequence) => `ax-suno-job:${sequence}`;
const saveJob = () => { try { if (job) localStorage.setItem(jobKey(job.sequence), JSON.stringify(job)); } catch { /* 只影响恢复 */ } };

function refresh() {
  const descriptions = { generating: `${job?.provider === 'sunocn' ? '苏诺之音' : 'Suno'} 正在生成…`, ready: '候选音乐已完成', error: '任务出错' };
  const ready = (job?.clips ?? []).filter((clip) => clip.completed);
  byId('job-status').textContent = job ? `${descriptions[job.status] ?? job.status}${job.message ? ` · ${job.message}` : ''}` : '暂无生成任务';
  setOptions(byId('clip'), ready.map((clip, i) => ({ value: clip.id, label: `${i + 1}. ${clip.title || '纯音乐'}${Number.isFinite(clip.duration) ? ` · ${clock(clip.duration)}` : ''}` })), '暂无候选音乐');
  byId('preview').disabled = busy || !ready.length;
  byId('import').disabled = busy || !ready.length || !byId('track').value;
  byId('generate').disabled = busy || job?.status === 'generating';
  // 标签上直接看到候选进度，不用切过去
  byId('view-results').textContent = job?.status === 'generating' ? '候选落轨 …' : ready.length ? `候选落轨 · ${ready.length}` : '候选落轨';
}

async function showTracks() {
  const choices = await tracks(ppro, (await readSequence(ppro)).sequence); // 每次重新取，编辑后旧序列对象会失效
  trackLabels = new Map(choices.map((track) => [String(track.index), track.name]));
  const options = choices.map((track) => ({ value: String(track.index), label: track.name }));
  setOptions(byId('track'), options, '没有空音轨，请在 PR 加一条');
  if (byId('local-track')) setOptions(byId('local-track'), options, '没有空音轨，请在 PR 加一条');
}

async function syncSequence() {
  const current = await readSequence(ppro);
  if (!episode || current.id !== episode.id || Math.abs(current.duration - episode.duration) > 0.005) {
    if (episode) resetLocalAnalysis();
    dialogue = [];
    srtText = '';
    byId('subtitles').textContent = '载入对白 SRT 后，落轨时对白处自动压低配乐。';
    try { job = JSON.parse(localStorage.getItem(jobKey(current.id)) || 'null') ?? undefined; } catch { job = undefined; }
    if (job && Math.abs(job.duration - current.duration) > 0.005) job = undefined;
  }
  episode = current;
  byId('sequence').textContent = `${episode.name} · ${clock(episode.duration)} / ${episode.duration.toFixed(2)} 秒`;
  await showTracks();
  refresh();
  if (job?.status === 'generating') schedulePoll();
  return current;
}

async function currentEpisode() {
  if (!episode) return syncSequence();
  const current = await readSequence(ppro);
  if (current.id !== episode.id || Math.abs(current.duration - episode.duration) > 0.005) throw new Error('当前序列已变化，请先点「刷新」。');
  return current;
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (!job || job.status !== 'generating') return;
  const active = job;
  pollTimer = setTimeout(async () => {
    try {
      if (active.provider === 'sunocn') {
        const result = await cn.task(active.taskId);
        if (job !== active) return;
        active.clips = result.clips;
        if (result.status !== 'generating') {
          active.status = result.status;
          active.message = result.message;
          notice(result.status === 'ready' ? '候选音乐已完成，可以试听。' : (result.message ?? '苏诺之音未生成可用版本。'), result.status !== 'ready');
        }
        saveJob();
        refresh();
        schedulePoll();
        return;
      }
      const clips = await suno.wait(active.clips.map((clip) => clip.id));
      if (job !== active) return;
      active.clips = active.clips.map((clip) => ({ ...clip, ...(clips.find((item) => item.id === clip.id) ?? {}) }));
      if (active.clips.every((clip) => clip.completed || clip.failed)) {
        active.status = active.clips.some((clip) => clip.completed) ? 'ready' : 'error';
        active.message = active.status === 'error' ? 'Suno 未生成可用版本。' : undefined;
        notice(active.status === 'ready' ? '候选音乐已完成，可以试听。' : 'Suno 未生成可用版本。', active.status !== 'ready');
      }
      saveJob();
      refresh();
      schedulePoll();
    } catch (error) {
      notice(`${error.message} 可点「查找本集任务」继续。`, true);
    }
  }, job.provider === 'sunocn' ? 4000 : 2000);
}

// ---------- 配乐方案 ----------
on('read-sequence', async () => { await syncSequence(); notice(byId('track').value ? '已读取序列和空音轨。' : '已读取序列，请在 PR 里加一条空的 MX 轨再刷新。'); });

on('write-prompt', async () => {
  const current = await currentEpisode();
  byId('prompt').value = makePrompt(current.duration, byId('brief').value, byId('cues').value);
  notice('提示词已写好，可修改后再生成。');
});

on('srt', async () => {
  const current = await currentEpisode();
  const file = await fs.getFileForOpening({ types: ['srt'] });
  if (!file) return;
  const text = await file.read({ format: storage.formats.utf8 });
  dialogue = srtTimes(text, current.duration);
  srtText = text;
  if (['srt', 'auto'].includes(byId('local-source').value)) resetLocalAnalysis();
  byId('subtitles').textContent = `已读 ${file.name}：${dialogue.length} 段对白`;
});

on('generate', async () => {
  const current = await currentEpisode();
  if (current.duration < 15 || current.duration > 360) throw new Error('Suno 整集配乐支持 15–360 秒的序列。');
  if (!await showConnection()) { showView('settings'); throw new Error(`请先连接 ${label()}。`); }
  const prompt = byId('prompt').value.trim();
  if (!prompt || prompt.length > 3000) throw new Error('请先写 1–3000 字符的提示词。');
  if (provider === 'sunocn') { await generateCn(current, prompt); return; }
  // 扣积分：第一次点只提示，5 秒内再点才真的提交
  if (!confirmTimer) {
    byId('generate').textContent = '再点一次确认（会扣 Suno 积分）';
    confirmTimer = setTimeout(() => { confirmTimer = undefined; byId('generate').textContent = '生成整集配乐（扣积分，出 2 版）'; }, 5000);
    return;
  }
  clearTimeout(confirmTimer);
  confirmTimer = undefined;
  byId('generate').textContent = '生成整集配乐（扣积分，出 2 版）';
  notice('正在提交给 Suno…');
  const key = `ax-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const ids = await suno.generate({ prompt, duration: current.duration, key });
  job = { key, sequence: current.id, duration: current.duration, prompt, status: 'generating', clips: ids.map((id) => ({ id })), created: Date.now() };
  saveJob();
  showView('results');
  schedulePoll();
  notice('已提交，Suno 一般 1–3 分钟出 2 个版本。');
});

// 苏诺之音：第一次点只报价（不扣费），按钮变成「确认扣 N 积分」，60 秒内再点才扣费；提示词或序列变了要重新报价
function clearQuote(cancel = true) {
  clearTimeout(confirmTimer);
  confirmTimer = undefined;
  if (pendingQuote && cancel) void cn.cancel(pendingQuote.id);
  pendingQuote = undefined;
  byId('generate').textContent = generateLabel();
}

async function generateCn(current, prompt) {
  const quote = pendingQuote;
  if (!quote || quote.sequence !== current.id || quote.prompt !== prompt) {
    if (quote) clearQuote();
    notice('正在向苏诺之音要报价（不扣费）…');
    const offer = await cn.quote({ prompt, instrumental: true });
    pendingQuote = { id: offer.confirmationId, points: offer.points, sequence: current.id, prompt };
    byId('generate').textContent = `确认扣 ${offer.points ?? '?'} 积分生成`;
    confirmTimer = setTimeout(() => { notice('报价已作废（60 秒内没确认），需要时重新点生成。'); clearQuote(); }, 60_000);
    notice(`报价：${offer.points ?? '?'} 积分${offer.tracks ? `，出 ${offer.tracks} 首` : ''}${offer.summary ? `。${offer.summary}` : ''}。确认就再点一次按钮（60 秒内）。`);
    return;
  }
  clearQuote(false);
  notice('正在提交给苏诺之音（扣费）…');
  const taskId = await cn.confirm(quote.id);
  const key = `cn-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  job = { key, provider: 'sunocn', taskId, sequence: current.id, duration: current.duration, prompt, status: 'generating', clips: [], created: Date.now() };
  saveJob();
  showView('results');
  schedulePoll();
  notice('已提交苏诺之音，出好后会出现在候选里。');
}

// ---------- 剧情分析：SRT + 梗概 → DeepSeek / GPT → 方案、拐点、提示词 ----------
const llmProviderKey = 'ax-llm-provider';
const llmModelKey = (name) => `ax-llm-model-${name}`;
const llmProvider = () => { try { return PROVIDERS[localStorage.getItem(llmProviderKey)] ? localStorage.getItem(llmProviderKey) : 'deepseek'; } catch { return 'deepseek'; } };
const llmModel = (name) => { try { return localStorage.getItem(llmModelKey(name)) || ''; } catch { return ''; } };

async function showLlm() {
  const name = byId('llm-provider').value || llmProvider();
  byId('llm-model').value = llmModel(name);
  byId('llm-key').value = '';
  const saved = await store.get(`llm-key-${name}`);
  byId('llm-status').textContent = saved ? `${PROVIDERS[name].label} Key 已保存（…${saved.slice(-4)}）。要换就填新的再点保存。` : `还没填 ${PROVIDERS[name].label} 的 API Key。`;
  byId('analyze').textContent = `分析本集，自动写方案（${PROVIDERS[llmProvider()].label}）`;
}

byId('llm-provider').addEventListener('change', () => void showLlm());

on('llm-save', async () => {
  const name = byId('llm-provider').value;
  const key = byId('llm-key').value.trim();
  try { localStorage.setItem(llmProviderKey, name); localStorage.setItem(llmModelKey(name), byId('llm-model').value.trim()); } catch { /* 只影响默认 */ }
  if (key) await store.set(`llm-key-${name}`, key);
  await showLlm();
  notice(`剧情分析改用 ${PROVIDERS[name].label}${key ? '，Key 已保存' : ''}。`);
});

on('analyze', async () => {
  const current = await currentEpisode();
  const name = llmProvider();
  notice(`正在用 ${PROVIDERS[name].label} 分析本集（约 10–40 秒）…`);
  const result = await analyzeEpisode({
    fetch: (...args) => fetch(...args), provider: name, key: await store.get(`llm-key-${name}`), model: llmModel(name),
    duration: current.duration, name: current.name, srt: srtText, synopsis: byId('synopsis').value,
  });
  byId('brief').value = result.brief;
  byId('cues').value = result.cues;
  byId('prompt').value = result.prompt;
  const review = result.plan.cues.filter((cue) => cue.confidence === 'review').length;
  notice(`分析完成：${result.plan.cues.length} 个拐点（时间线时间）${review ? `，${review} 个待确认` : ''}。提示词已写好，看一眼再点生成。`);
});

// ---------- 候选与落轨 ----------
on('restore', async () => {
  await syncSequence();
  if (job) { byId('prompt').value = job.prompt; if (job.status === 'generating') schedulePoll(); }
  notice(job ? '已恢复本集最近一次任务。' : '本集还没有生成任务。');
});

// 返回 { folder, name, bytes, kind }。官方 Suno 一定是 wav；苏诺之音可能只有 mp3（kind='mp3'，不能自动处理）
async function sourceWav(clipId) {
  const folder = await musicFolder();
  if (!folder) throw new Error('请选择保存位置后再下载。');
  for (const kind of ['wav', 'mp3']) {
    const name = `${job.key}-${clipId}-source.${kind}`;
    if (await exists(folder, name) || await restoreCachedMusic(folder, name, 'audio')) {
      return { folder, name, kind, bytes: await readBytes(folder, name) };
    }
  }
  if (job.provider === 'sunocn') {
    const clip = job.clips.find((item) => item.id === clipId);
    if (clip) cn.remember([clip]);
    notice('正在从苏诺之音下载…');
    const bytes = await cn.download(clipId, 'best');
    const kind = audioKind(bytes);
    if (kind === 'unknown') throw new Error('苏诺之音返回的不是 WAV 或 MP3。');
    if (kind === 'wav') inspectWav(bytes);
    const name = `${job.key}-${clipId}-source.${kind}`;
    await writeBytes(folder, name, bytes);
    return { folder, name, kind, bytes };
  }
  const name = `${job.key}-${clipId}-source.wav`;
  notice('正在从 Suno 下载 WAV…');
  const bytes = await suno.download(clipId, 'wav');
  inspectWav(bytes);
  await writeBytes(folder, name, bytes);
  return { folder, name, kind: 'wav', bytes };
}

on('preview', async () => {
  await currentEpisode();
  const clipId = byId('clip').value;
  if (!job || !clipId) throw new Error('请先选一个已完成的版本。');
  const { folder, name } = await sourceWav(clipId);
  await playScore(ppro, (await folder.getEntry(name)).nativePath);
  notice('已在源监视器播放。');
});

on('import', async () => {
  const current = await currentEpisode();
  const clipId = byId('clip').value;
  const trackValue = byId('track').value;
  if (!job || !clipId || !trackValue) throw new Error('请选择候选音乐和一条空音轨。');
  if (job.sequence !== current.id || Math.abs(job.duration - current.duration) > 0.005) throw new Error('请切回本次任务的序列。');
  const label = trackLabels.get(trackValue) ?? '所选轨';
  const { folder, name, bytes, kind } = await sourceWav(clipId);
  if (kind === 'mp3') {
    const placedMp3 = await placeOnTrack(ppro, Number(trackValue), (await folder.getEntry(name)).nativePath, 0);
    await showTracks();
    notice(placedMp3.alreadyPlaced ? '这版配乐已在所选轨上。' : `这版是 MP3，插件没法裁长度和压低对白，已原样从 0 秒放到 ${label}，请在时间线上手动处理。`);
    return;
  }
  notice('正在处理时长和对白压低…');
  const { audio, duration } = conformWav(bytes, current.duration, dialogue);
  const path = await writeBytes(folder, `MX-Suno-${job.key}-${clipId}-${dialogue.length}.wav`, audio);
  const placed = await putScore(ppro, current, Number(trackValue), path, duration);
  await showTracks();
  notice(placed.alreadyPlaced ? '这版配乐已在所选轨上。' : `已放到 ${label}，导入在「04 音乐」。`);
});

// ---------- 歌曲库：列表、勾选、试听、下载并导入本集、网页下载自动导入 ----------
const folderPreference = 'ax-suno-batch-folder';
let batchFolder;
let batch;
let songs = [];          // [{id,title,duration,created,style,page,checked,free}]
let watcher;             // { stop }

function showBatchSource() {
  const source = byId('batch-source').value;
  byId('batch-query-field').style.display = source === 'search' ? 'block' : 'none';
  byId('batch-ids-field').style.display = source === 'ids' ? 'block' : 'none';
  byId('batch-limit-field').style.display = source === 'ids' ? 'none' : 'block';
}

const two = (n) => String(n).padStart(2, '0');
function when(iso) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

function renderSongs() {
  const list = byId('lib-list');
  while (list.firstChild) list.removeChild(list.firstChild);
  for (const item of songs) {
    const row = document.createElement('div');
    row.className = 'song';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'pick';
    box.checked = Boolean(item.checked);
    box.addEventListener('change', () => { item.checked = box.checked; showCount(); });
    const info = document.createElement('div');
    info.className = 'info';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = `${item.title}${Number.isFinite(item.duration) ? ` · ${clock(item.duration)}` : ''}${item.created ? ` · ${when(item.created)}` : ''}`;
    if (item.free !== undefined) {
      const badge = document.createElement('span');
      badge.className = item.free ? 'badge free' : 'badge credit';
      badge.textContent = item.free ? '可直接下载' : item.provider === 'sunocn' ? (item.pending ? '生成中' : '暂无音频') : '需额度·网页下载';
      title.appendChild(badge);
    }
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = item.style || '';
    info.appendChild(title);
    info.appendChild(meta);
    const play = document.createElement('button');
    play.className = 'quiet';
    play.textContent = '试听';
    play.addEventListener('click', () => void listen(item));
    const dl = document.createElement('button');
    dl.className = 'quiet download';
    dl.textContent = item.local ? '导入素材箱' : '仅下载';
    dl.title = item.local ? '导入「04 音乐 / 当前序列名」' : '保存到所选文件夹';
    dl.addEventListener('click', async () => {
      try {
        if (item.local) await importLocalMusic([item.local]);
        else await downloadOnly(item);
      } catch (error) { notice(friendly(error), true); }
    });
    row.appendChild(box);
    row.appendChild(info);
    row.appendChild(play);
    row.appendChild(dl);
    // 已下到本机的歌可以整行拖到 Premiere 时间线或项目面板（需 Premiere 27.0+；拖拽只能带本机已有的文件）
    if (item.local && canDragToTimeline) {
      row.className = 'song draggable';
      const hint = document.createElement('span');
      hint.className = 'badge drag';
      hint.textContent = '可拖到时间线';
      title.appendChild(hint);
    }
    row.setAttribute('draggable', item.local && canDragToTimeline ? 'true' : 'false');
    row.addEventListener('dragstart', (event) => dragSong(event, item));
    list.appendChild(row);
  }
  showCount();
}

const AUDIO_TYPES = { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/m4a', aac: 'audio/aac', aif: 'audio/aif', aiff: 'audio/x-aiff' };

// Adobe 官方拖拽格式：text/plain 里放 { version: '1.0.0', items: [{ name, content_type, uri: file:///… }] }
function dragPayload(paths) {
  const items = [];
  for (const path of paths) {
    const name = String(path).split(/[\\/]/).pop();
    const type = AUDIO_TYPES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()];
    if (!type) continue;
    let local = String(path);
    if (/^[A-Za-z]:\\/.test(local) || /^[A-Za-z]:\//.test(local)) local = `/${local.replace(/\\/g, '/')}`;
    items.push({ name, display_name: name.replace(/\.[^.]+$/, ''), content_type: type, uri: `file://${encodeURI(local)}` });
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
  const payload = item.local ? dragPayload(group.map((entry) => entry.local)) : '';
  if (!payload) {
    event.preventDefault?.();
    notice('这首还没下到本机。先点「试听」或「下载并导入本集素材箱」，下好后就能直接拖到时间线。', true);
    return;
  }
  event.dataTransfer.setData('text/plain', payload);
  event.dataTransfer.effectAllowed = 'copyMove';
  event.dataTransfer.dropEffect = 'copy';
}

function showCount() {
  const checked = songs.filter((item) => item.checked).length;
  byId('lib-count').textContent = songs.length ? `共 ${songs.length} 首，已勾选 ${checked} 首` : `点「刷新列表」读取 ${label()} 上的歌。`;
}

async function ensureConnected() {
  if (!await showConnection()) { showView('settings'); throw new Error(`请先在设置里连接 ${label()}。`); }
}

on('lib-refresh', async () => {
  await ensureConnected();
  const source = byId('batch-source').value;
  const limit = Number(byId('batch-limit').value);
  if (source !== 'ids' && (!Number.isInteger(limit) || limit < 1 || limit > MAX_BATCH)) throw new Error(`数量要在 1 到 ${MAX_BATCH} 之间。`);
  notice(`正在读取 ${label()} 歌曲…`);
  if (source === 'ids') {
    const ids = parseIds(byId('batch-ids').value);
    if (!ids.length) throw new Error('没有找到 Suno 歌曲链接或 ID。');
    if (ids.length > MAX_BATCH) throw new Error(`一次最多 ${MAX_BATCH} 首。`);
    songs = [];
    for (const id of ids) songs.push(await client().songById(id));
  } else {
    if (source === 'search' && !byId('batch-query').value.trim()) throw new Error('请输入搜索词。');
    songs = await client().listSongs({ source, limit, query: byId('batch-query').value });
  }
  if (batchFolder) {
    const files = await batchFolder.getEntries();
    const paths = new Map(files.map((file) => [file.name, file.nativePath]));
    for (const song of songs) {
      song.local = paths.get(fileName(song, 'mp3')) ?? paths.get(fileName(song, 'wav'));
    }
  }
  renderSongs();
  notice(`读到 ${songs.length} 首。勾选后可下载导入本集，点「试听」先听。`);
});

on('lib-all', async () => { songs.forEach((item) => { item.checked = true; }); renderSongs(); });
on('lib-none', async () => { songs.forEach((item) => { item.checked = false; }); renderSongs(); });

// 把一首歌保存到用户选定的目录，返回 { local, via }；
// via='local' 已存在 / 'download' 直接下载 / 'bridge' 桥接录制 / null 需网页下载。
// 试听和「仅下载」都走这里，区别只是下载后要不要播放。
async function fetchLocal(item) {
  const folder = await musicFolder();
  if (!folder) return null;
  const name = fileName(item, 'mp3');
  const knownName = item.local?.split(/[\\/]/).pop();
  for (const savedName of [knownName, name, fileName(item, 'wav')]) {
    if (!savedName || !await exists(folder, savedName)) continue;
    const local = (await folder.getEntry(savedName)).nativePath;
    if (item.local !== local) { item.local = local; renderSongs(); }
    return { local, via: 'local' };
  }
  const migrated = await restoreCachedMusic(folder, name, 'preview', `${item.id}.mp3`);
  if (migrated) {
    item.local = migrated;
    renderSongs();
    return { local: migrated, via: 'local' };
  }
  await ensureConnected();
  notice(`正在准备：${item.title}`);
  const check = await client().probe(item.id, 'mp3');
  item.free = check.free;
  item.pending = check.pending;
  if (!check.free && item.provider === 'sunocn') { renderSongs(); notice(check.reason, true); return null; }
  if (!check.free) {
    // 需额度：先试本地桥接服务（用你自己的 Chrome+cookie 从播放器录，不花额度）
    let bridgeHint = '';
    let bridgeTried = false;
    if (item.provider !== 'sunocn') {
      const diag = await bridge.diagnose();
      bridgeHint = diag.ready ? '' : diag.hint;
      if (diag.ready) {
        bridgeTried = true;
        notice(`正在用本地桥接下载：${item.title}（${bridgeEstimate(item)}，不花额度）…`);
        const outDir = folder.nativePath;
        const page = item.page || `https://suno.com/song/${item.id}`;
        const result = await bridge.download({ url: page, outDir, format: 'mp3' });
        if (result.ok && result.files.length) {
          const local = result.files[0].path;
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
    }
    renderSongs();
    await openPage(item);
    const bridgeTail = bridgeHint
      ? '不花额度：' + bridgeHint
      : (bridgeTried ? '本地桥接这次没录成功，可到配置页 http://127.0.0.1:17832/ 看日志。'
        : '启用本地桥接可不花额度自动下');
    notice(`「${item.title}」需要额度，已在浏览器打开 Suno 页面。下载到保存位置后会自动导入，${bridgeTail}。`, true);
    return null;
  }
  await writeBytes(folder, name, await client().download(item.id, 'mp3'));
  const local = (await folder.getEntry(name)).nativePath;
  if (item.local !== local) { item.local = local; renderSongs(); }
  return { local, via: 'download' };
}

// 试听：下载到本机 + 在源监视器播放
async function listen(item) {
  try {
    const got = await fetchLocal(item);
    if (!got) return;
    await playScore(ppro, got.local);
    notice(`源监视器正在播放${got.via === 'bridge' ? '（桥接下载，未花额度）' : ''}：${item.title}`);
  } catch (error) {
    notice(error.message ?? String(error), true);
  }
}

// 仅下载：弄到本机但不播放，下好即可拖到时间线
async function downloadOnly(item) {
  try {
    const got = await fetchLocal(item);
    if (!got) return; // 需网页下载的已经打开页面，等自动导入
    const via = got.via === 'bridge' ? '（桥接下载，未花额度）' : '';
    notice(`「${item.title}」已下到本机${via}：${got.local}。点「导入素材箱」后可从项目面板拖到时间线。`);
  } catch (error) {
    notice(error.message ?? String(error), true);
  }
}

async function openPage(item) {
  const page = item.page || (item.provider === 'sunocn' ? 'https://www.suno.cn/home/' : `https://suno.com/song/${item.id}`);
  await shell.openExternal(page, `在 ${item.provider === 'sunocn' ? '苏诺之音' : 'Suno'} 网页打开这首歌`);
}

function showBatch(current) {
  const s = current.summary();
  const marks = { done: '✓', skipped: '＝', error: '✗', needs_credit: '¥', downloading: '…', queued: '·', cancelled: '－' };
  const head = { working: '下载中', done: '已完成', cancelled: '已取消' }[s.status] ?? s.status;
  byId('batch-status').textContent = `${head}：${s.done + s.skipped + s.failed + s.needsCredit}/${s.total}（下载 ${s.done}，已存在 ${s.skipped}，失败 ${s.failed}${s.needsCredit ? `，需网页下载 ${s.needsCredit}` : ''}）`;
  byId('batch-list').textContent = current.items.map((item) => `${marks[item.state] ?? item.state} ${item.title}${item.message && item.state !== 'needs_credit' ? ` — ${item.message}` : ''}`).join('\n');
  byId('batch-cancel').style.display = s.status === 'working' ? 'block' : 'none';
  byId('batch-start').disabled = s.status === 'working';
}

on('batch-folder', selectMusicFolder);

async function importPaths(paths) {
  if (!paths.length) return null;
  const current = await currentEpisode();
  const result = await importToEpisode(ppro, paths, current.name);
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
    initialLocation: folder, allowMultiple: true, types: Object.keys(AUDIO_TYPES),
  });
  const selected = Array.isArray(files) ? files : (files ? [files] : []);
  await importLocalMusic(selected.map((file) => file.nativePath));
});

on('batch-start', async () => {
  if (!batchFolder) throw new Error('请先选择保存位置。');
  await ensureConnected();
  const current = await currentEpisode();
  const picked = songs.filter((item) => item.checked);
  if (!picked.length) throw new Error('请先在列表里勾选要下载的歌。');
  const folder = batchFolder;
  batch = new Batch({
    suno: client(), format: byId('batch-format').value, onChange: showBatch,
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
  let imported = await importPaths(paths);
  // 需要额度的：先试本地桥接服务（Chrome+cookie 录播放器，不花额度），失败再回退开网页+startWatch
  const web = batch.items.filter((item) => item.state === 'needs_credit');
  let bridged = 0;
  let bridgePaths = [];
  let bridgeTried = false;
  let bridgeHint = '';
  const bridgeDiag = web.length ? await bridge.diagnose() : { ready: false };
  bridgeHint = bridgeDiag.ready ? '' : bridgeDiag.hint;
  if (web.length && bridgeDiag.ready) {
    bridgeTried = true;
    notice(`本地桥接已就绪，正在用你自己的 Chrome 下载 ${web.length} 首需额度的歌（${bridgeEstimateText(web)}，不花额度）…`);
    for (const item of web) {
      const song = songs.find((entry) => entry.id === item.id) ?? item;
      const page = song.page || `https://suno.com/song/${item.id}`;
      const result = await bridge.download({ url: page, outDir: folder.nativePath, format: 'mp3' });
      if (result.ok && result.files.length) {
        bridgePaths.push(...result.files.map((f) => f.path));
        bridged++;
        item._bridgeDone = true;
        if (song) song.local = result.files[0].path;
      }
    }
    if (bridgePaths.length) {
      const r = await importToEpisode(ppro, bridgePaths, current.name);
      if (r) imported = imported || r;
    }
  }
  // 桥接没下成的（或没启用桥接）：打开 Suno 页面 + 监视保存位置自动导入
  const fallback = web.filter((item) => !item._bridgeDone);
  for (const item of fallback.slice(0, 10)) await openPage(songs.find((entry) => entry.id === item.id) ?? item);
  if (fallback.length) await startWatch(folder, current.name);
  const parts = [];
  if (imported) parts.push(`已导入 ${paths.length + bridgePaths.length} 首到「04 音乐 / ${imported.bin}」`);
  if (bridged) parts.push(`其中 ${bridged} 首用本地桥接下载（未花额度）`);
  if (fallback.length) parts.push(`${fallback.length} 首需网页下载，已打开${fallback.length > 10 ? '前 10 首的' : ''} Suno 页面；下载到保存位置后自动导入`);
  if (!bridgeTried && web.length) parts.push(bridgeHint ? `不花额度：${bridgeHint}` : '启用本地桥接后这些歌可不花额度自动下');
  notice(parts.join('；') || `下载结束：${s.done} 首。`, s.failed > 0 || fallback.length > 0);
});

byId('batch-cancel').addEventListener('click', () => { if (batch) { batch.cancel(); notice('已取消排队中的歌，正在下的几首会下完。'); } });

// 监视保存位置：出现新的 mp3/wav（大小两次不变，说明浏览器下完了）就导入本集；30 分钟后自动停
async function startWatch(folder, episodeName, statusId = 'watch-status', source = '网页') {
  if (watcher) watcher.stop();
  let stopped = false;
  const seen = new Set();
  const sizes = new Map();
  const deadline = Date.now() + 30 * 60_000;
  const status = byId(statusId);
  watcher = { stop: () => { stopped = true; status.textContent = ''; } };
  const sizeOf = async (entry) => { try { return (await entry.getMetadata()).size; } catch { return -1; } };
  // 基线必须在返回前建立好：否则调用方刚写下的文件会被当成「早就存在」而永远不导入。
  for (const entry of await folder.getEntries()) seen.add(entry.name);
  status.textContent = `正在等待${source}下载的文件出现在 ${folder.nativePath}（30 分钟内）…`;
  void (async () => {
    while (!stopped && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 3000));
      for (const entry of await folder.getEntries()) {
        if (seen.has(entry.name) || !/\.(mp3|wav|m4a)$/i.test(entry.name)) continue;
        const size = await sizeOf(entry);
        if (size > 0 && sizes.get(entry.name) === size) {
          seen.add(entry.name);
          try {
            const result = await importToEpisode(ppro, [entry.nativePath], episodeName);
            notice(`已自动导入${source}下载的「${entry.name}」到「04 音乐 / ${result.bin}」。`);
            status.textContent = `已导入「${entry.name}」，继续等待下一首…`;
          } catch (error) {
            notice(`自动导入失败：${error.message}`, true);
          }
        } else {
          sizes.set(entry.name, size);
        }
      }
    }
    if (!stopped) status.textContent = `已停止等待${source}下载（超过 30 分钟）。`;
  })().catch((error) => notice(`监视下载文件夹出错：${error.message}`, true));
}

on('lib-place', async () => {
  const current = await currentEpisode();
  const first = songs.find((item) => item.checked);
  if (!first) throw new Error('请先勾选一首。');
  const trackValue = byId('track').value;
  if (!trackValue) throw new Error('没有空音轨。请在 PR 加一条空轨后点「刷新」。');
  if (!batchFolder) throw new Error('请先选择保存位置。');
  const format = byId('batch-format').value;
  const name = fileName(first, format);
  let entryPath = first.local;
  if (!entryPath && await exists(batchFolder, name)) entryPath = (await batchFolder.getEntry(name)).nativePath;
  if (!entryPath) {
    const check = await client().probe(first.id, format);
    if (!check.free && first.provider === 'sunocn') { first.free = false; first.pending = check.pending; renderSongs(); throw new Error(check.reason); }
    if (!check.free) { first.free = false; renderSongs(); await openPage(first); throw new Error('这首需要在 Suno 网页下载，已打开页面。下载后会出现在本集素材箱，可手动拖到时间线。'); }
    entryPath = await writeBytes(batchFolder, name, await client().download(first.id, format));
  }
  if (!first.local) { first.local = entryPath; renderSongs(); }
  const label = trackLabels.get(trackValue) ?? '所选轨';
  const placed = await placeOnTrack(ppro, Number(trackValue), entryPath, 0);
  await showTracks();
  notice(placed.alreadyPlaced ? '这首已在所选轨上。' : `已把「${first.title}」从 0 秒放到 ${label}，素材在「04 音乐 / ${current.name}」。`);
});

// 公开歌自动下载：Suno 公开页 HTML 直接带 mp4 直链，插件自己抓页面、下音频、导入素材箱。
// 不用打开网页、不用手动点下载、不碰官方下载额度。域名白名单挡伪造链接。
on('public-open', async () => {
  if (!batchFolder) throw new Error('请先选择保存位置。');
  const urls = publicSongUrls(byId('public-links').value);
  if (!urls.length) throw new Error('请粘贴 suno.com 的公开歌曲链接（suno.com/song/…、/s/… 或 /hook/…）。');
  const current = await currentEpisode();
  const done = [];
  const failed = [];
  for (const url of urls) {
    try {
      byId('watch-status').textContent = `正在下载公开歌：${url}`;
      const song = await publicSong.download(url);
      const path = await writeBytes(batchFolder, song.name, song.bytes);
      await importToEpisode(ppro, [path], current.name);
      done.push(song.title);
    } catch (error) {
      failed.push(`${url}（${error.message}）`);
    }
  }
  byId('watch-status').textContent = '';
  byId('public-links').value = '';
  const okText = done.length ? `已自动下载并导入 ${done.length} 首到「04 音乐 / ${current.name}」：${done.join('、')}。` : '';
  const failText = failed.length ? `失败 ${failed.length} 首：${failed.join('；')}` : '';
  if (!done.length && failed.length) throw new Error(failText);
  notice(okText + failText, failed.length > 0);
});

byId('batch-source').addEventListener('change', showBatchSource);

// ---------- 写歌：Suno 官方 / 苏诺之音 都能用。灵感 / 风格标签 / 写词 → 生成（官方二次确认；苏诺之音先报价）→ 出歌进歌曲库 ----------
// 灵感标签：照公司曲库的分类来（短剧常用情绪），v = true 表示要人声
const IDEAS = [
  { label: '反击爽·英雄出场', text: '短剧反击爽点、英雄出场：摇滚动作风，失真吉他和重鼓，坏人出场时压低，主角亮相瞬间爆发，燃、帅、解气' },
  { label: '反击爽·史诗振作', text: '短剧反击爽点、伤感后振作：史诗管弦，先低沉伤感，中段鼓点推起，副歌宏大昂扬，咬牙站起来的感觉' },
  { label: '反击爽·帅气', text: '短剧帅气反击：酷感电子节拍加低音贝斯，慢动作走位，克制又有张力，性感帅气' },
  { label: '高贵典雅爵士', text: '高贵典雅的老派爵士：钢琴、低音提琴和刷鼓，豪门宴会、上流社会氛围，从容优雅' },
  { label: '生活有希望', text: '温暖有希望的配乐：钢琴和原声吉他，节奏轻快上扬，雨过天晴、重新开始的感觉' },
  { label: '魔法梦幻', text: '梦幻魔法世界：钟琴、竖琴和弦乐拨奏，闪闪发光、奇妙探索，像爱丽丝仙境' },
  { label: '夜店蹦迪', text: '夜店派对：House / EDM 四四拍，强劲低音和合成器，灯光闪烁、蹦迪狂欢' },
  { label: '流行伤感', text: '流行伤感：钢琴和柔和合成器铺底，节奏缓慢，失恋离别、独自难过' },
  { label: '校园轻浪漫', text: '韩剧校园风的轻浪漫：清新吉他和轻快鼓点，青涩心动、轻松甜美' },
  { label: '可爱喜剧', text: '浪漫可爱喜剧：拨弦、木琴和口哨，俏皮诙谐，误会搞笑、萌萌的小甜蜜' },
  { label: '坠入爱河', text: '坠入爱河的那一刻世界停止：慢速氛围，延音钢琴和弦乐长音，时间凝固、四目相对' },
  { label: '沉重伤心', text: '沉重伤心又带点苦甜：大提琴与钢琴，平稳低沉，压抑的悲伤和回不去的遗憾' },
  { label: '交响紧张', text: '交响乐紧张感：密集弦乐断奏和低音铜管，危机逼近、步步紧逼' },
  { label: '悬疑推高', text: '悬疑动作推高：脉冲低频和紧张弦乐，节奏不断加速，音乐持续向上直到爆点' },
  { label: '悬疑怀疑', text: '悬疑怀疑：小调，平稳但不安，稀疏的钢琴和低沉氛围，有人即将行动、暗中算计' },
  { label: '奇怪黑帮', text: '奇奇怪怪的独特配乐：古怪的拨弦、低音单簧管和停顿，黑帮小人物、荒诞幽默' },
  { label: '安静史诗', text: '安静庄重的史诗环境乐：长音弦乐和合唱铺底，宏大但克制，命运感' },
  { label: '悲鸣抒情', text: '悲鸣抒情：庄重的弦乐和独奏小提琴，痛彻心扉的哀伤，葬礼、诀别' },
  { label: '悲伤渐起', text: '悲伤配乐：开头平淡克制，中段节奏慢慢上升，情绪逐渐推高' },
  { label: '空灵轻快', text: '空灵轻快：氛围合成器和轻柔钢琴，平静干净，清晨、放空' },
  { label: '民族战争', text: '民族战争：大鼓、民族打击乐和号角，紧张狂野、节奏强烈，千军万马' },
  { label: '圣诞节', text: '圣诞节氛围：雪橇铃、钟琴和温暖弦乐，节日欢乐、温馨团聚' },
  { label: '舒缓恬静', text: '舒缓恬静：原声吉他和柔和钢琴，温和放松，日常生活片段' },
  { label: '雨天回忆', text: '雨天回忆：孤寂的钢琴和雨声质感，沉静思考，回忆往事' },
  { label: '人声·欢快激昂', v: true, text: '欢快激昂的流行人声歌曲：强节奏、明亮合成器，副歌大合唱，热血上头' },
  { label: '人声·空灵平缓', v: true, text: '平缓轻快的空灵人声：女声气声轻唱，氛围电子，干净治愈' },
  { label: '人声·缓变激昂', v: true, text: '情感人声歌曲：主歌平缓叙述，副歌逐步变激昂上升，情绪爆发' },
  { label: '人声·遗憾悲情', v: true, text: '抒情人声：遗憾悲情，钢琴伴奏，女声深情演唱，错过与离别' },
];

const songJobKey = 'ax-suno-song-job';
let songQuote;     // 苏诺之音报价单 { id, points, signature }；Suno 官方的二次确认 { official: true, signature }
let songTimer;
let songJob;       // { provider, taskId | ids, title, created }
let songPoll;

const songStatus = (message, error = false) => { byId('song-status').textContent = message; if (error) notice(message, true); };
const makeLabel = () => (provider === 'sunocn' ? '让灵感成歌（先报价，不扣费）' : '让灵感成歌（扣 Suno 积分，出 2 首）');
const songHint = () => (provider === 'sunocn'
  ? '现在用苏诺之音：先报价，确认后才扣它的积分。出歌后可在「歌曲库」试听、下载或导入素材箱。'
  : '现在用 Suno 官方：点两次才提交（会扣 Suno 积分）。出歌后可在「歌曲库」试听、下载或导入素材箱。');

// UXP 的 textarea 偶尔不刷新显示：值、属性都写一遍
function setText(element, value) {
  element.value = value;
  try { if (element.value !== value) element.setAttribute('value', value); } catch { /* 模拟环境 */ }
}

function clearSongQuote(cancel = true) {
  clearTimeout(songTimer);
  songTimer = undefined;
  if (songQuote && !songQuote.official && cancel) void cn.cancel(songQuote.id);
  songQuote = undefined;
  byId('song-make').textContent = makeLabel();
}

function showSongProvider() {
  clearSongQuote();
  byId('song-status').textContent = songHint();
}

const ideaButtons = IDEAS.map((idea) => {
  const button = document.createElement('button');
  button.className = 'chip';
  button.textContent = idea.label;
  button.addEventListener('click', () => {
    setText(byId('song-idea'), idea.text);
    byId('song-instrumental').checked = !idea.v;
    for (const other of ideaButtons) other.className = other === button ? 'chip active' : 'chip';
    songStatus(`已填入灵感（${idea.v ? '要人声' : '纯音乐'}）：${idea.text}`);
  });
  byId('idea-chips').appendChild(button);
  return button;
});

async function needSongProvider() {
  if (!await client().auth.connected()) { showView('settings'); throw new Error(`请先在设置里连接 ${label()}。`); }
}

on('song-lyrics-btn', async () => {
  await needSongProvider();
  const idea = byId('song-idea').value.trim();
  if (!idea) throw new Error('先写一句灵感，或点一个灵感标签。');
  let result;
  if (provider === 'sunocn') {
    songStatus('苏诺之音正在写词（免费）…');
    result = await cn.lyrics({ prompt: idea });
  } else {
    songStatus('正在写词…');
    result = await suno.writeLyrics(idea);   // Suno 有写词工具就用它
    if (!result) {
      const name = llmProvider();
      const key = await store.get(`llm-key-${name}`);
      if (!key) throw new Error('Suno 官方没有单独的写词工具。请在「设置 → 剧情分析模型」填 DeepSeek 或 GPT 的 Key 来写词，或直接自己写歌词。');
      songStatus(`Suno 没有写词工具，改用 ${PROVIDERS[name].label} 写词…`);
      result = await writeLyrics({ fetch: (...args) => fetch(...args), provider: name, key, model: llmModel(name), idea });
    }
  }
  if (result.title) setText(byId('song-title'), result.title);
  setText(byId('song-lyrics'), result.lyrics);
  byId('song-instrumental').checked = false;
  songStatus('歌词写好了，可以改。满意就点「让灵感成歌」。');
  notice('歌词写好了。');
});

on('song-make', async () => {
  await needSongProvider();
  const idea = byId('song-idea').value.trim();
  const lyrics = byId('song-lyrics').value.trim();
  const title = byId('song-title').value.trim();
  const instrumental = Boolean(byId('song-instrumental').checked);
  if (!idea && !lyrics) throw new Error('先写一句灵感，或点一个灵感标签。');
  const signature = JSON.stringify([provider, idea, lyrics, title, instrumental]);

  if (provider !== 'sunocn') {
    // Suno 官方没有报价：第一次点只提示，5 秒内再点才提交
    if (!songQuote || songQuote.signature !== signature) {
      clearSongQuote();
      songQuote = { official: true, signature };
      byId('song-make').textContent = '再点一次确认（会扣 Suno 积分，出 2 首）';
      songTimer = setTimeout(() => clearSongQuote(), 5000);
      songStatus('Suno 官方会直接扣积分（一次出 2 首）。确认就在 5 秒内再点一次。');
      return;
    }
    clearSongQuote(false);
    songStatus('正在提交给 Suno…');
    const key = `song-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const ids = await suno.createSong({ idea, title, lyrics: instrumental ? '' : lyrics, instrumental, key });
    startSongJob({ provider: 'suno', ids, title: title || idea.slice(0, 20), created: Date.now() });
    return;
  }

  if (!songQuote || songQuote.signature !== signature) {
    if (songQuote) clearSongQuote();
    songStatus('正在要报价（不扣费）…');
    const offer = lyrics && !instrumental
      ? await cn.quote({ prompt: idea || title || 'song', lyrics, title, styleTags: idea })
      : await cn.quote({ prompt: idea || title, instrumental });
    songQuote = { id: offer.confirmationId, points: offer.points, signature };
    byId('song-make').textContent = `确认扣 ${offer.points ?? '?'} 积分成歌`;
    songTimer = setTimeout(() => { songStatus('报价已作废（60 秒内没确认），需要时重新点。'); clearSongQuote(); }, 60_000);
    songStatus(`报价：${offer.points ?? '?'} 积分${offer.tracks ? `，出 ${offer.tracks} 首` : ''}${offer.summary ? `。${offer.summary}` : ''}。确认就再点一次按钮（60 秒内）。`);
    notice(`写歌报价 ${offer.points ?? '?'} 积分，再点一次确认。`);
    return;
  }
  const quote = songQuote;
  clearSongQuote(false);
  songStatus('正在提交（扣费）…');
  const taskId = await cn.confirm(quote.id);
  startSongJob({ provider: 'sunocn', taskId, title: title || idea.slice(0, 20), created: Date.now() });
});

function startSongJob(next) {
  songJob = next;
  try { localStorage.setItem(songJobKey, JSON.stringify(songJob)); } catch { /* 只影响恢复 */ }
  songStatus(`已提交，${next.provider === 'sunocn' ? '苏诺之音' : 'Suno'} 一般 1–3 分钟出歌，好了会出现在「歌曲库」最上面。`);
  notice('写歌已提交。');
  pollSong();
}

async function songProgress(active) {
  if (active.provider === 'sunocn') return cn.task(active.taskId);
  const clips = await suno.wait(active.ids);
  const done = clips.length && clips.every((clip) => clip.completed || clip.failed);
  if (!done) return { status: 'generating', clips: [] };
  const ready = clips.filter((clip) => clip.completed).map((clip) => ({ ...clip, provider: 'suno' }));
  return { status: ready.length ? 'ready' : 'error', clips: ready.map((clip) => ({ ...clip, completed: true })), message: ready.length ? undefined : 'Suno 没有生成可用的歌。' };
}

function pollSong() {
  clearTimeout(songPoll);
  if (!songJob) return;
  const active = songJob;
  songPoll = setTimeout(async () => {
    try {
      const result = await songProgress(active);
      if (songJob !== active) return;
      if (result.status === 'generating') { pollSong(); return; }
      songJob = undefined;
      try { localStorage.removeItem(songJobKey); } catch { /* 忽略 */ }
      if (result.status !== 'ready') { songStatus(result.message ?? '没有生成可用的歌。', true); return; }
      const fresh = result.clips.filter((clip) => clip.completed).map((clip) => ({ ...clip, checked: true }));
      if ((active.provider === 'sunocn') === (provider === 'sunocn')) {
        songs = [...fresh, ...songs.filter((item) => !fresh.some((clip) => clip.id === item.id))];
        renderSongs();
      }
      songStatus(`出好了 ${fresh.length} 首，已放到「歌曲库」最上面并勾选。`);
      notice(`写歌完成：${fresh.map((clip) => clip.title).join('、')}。去「歌曲库」试听或下载导入。`);
    } catch (error) {
      songStatus(`查询出歌进度失败：${friendly(error)}。稍后会继续查。`, true);
      songPoll = setTimeout(pollSong, 15_000);
    }
  }, active.provider === 'sunocn' ? 4000 : 3000);
}

// ---------- 设置：Suno 连接 ----------
async function showAccount() {
  byId('provider').value = provider;
  const connected = await showConnection();
  const official = await suno.auth.connected();
  const domestic = await cn.auth.connected();
  byId('account').textContent = official ? '' : '尚未连接。';
  byId('cn-account').textContent = domestic ? '' : (cnWaiting ? '正在等你在网页上同意授权…' : '尚未连接。');
  if (!connected) return;
  try {
    const usage = await client().usage();
    const text = provider === 'sunocn'
      ? `已连接 · 苏诺之音${usage.credits !== undefined ? ` · 剩余积分 ${usage.credits}` : ''}`
      : `已连接 · ${usage.plan ?? '套餐未知'} · 剩余积分 ${usage.credits ?? '?'}`;
    byId(provider === 'sunocn' ? 'cn-account' : 'account').textContent = text;
  } catch (error) {
    byId(provider === 'sunocn' ? 'cn-account' : 'account').textContent = error.message;
    await showConnection();
  }
}

function useProvider(next) {
  if (next === provider) return;
  provider = next === 'sunocn' ? 'sunocn' : 'suno';
  try { localStorage.setItem(providerPreference, provider); } catch { /* 只影响下次默认 */ }
  if (pendingQuote) clearQuote();
  clearTimeout(confirmTimer);
  confirmTimer = undefined;
  byId('generate').textContent = generateLabel();
  songs = [];
  renderSongs();
  showSongProvider();
}

byId('provider').addEventListener('change', async () => {
  useProvider(byId('provider').value);
  await showAccount().catch(() => {});
  notice(`生成和歌曲库现在用 ${label()}。`);
});

// 苏诺之音：设备码授权。点一下打开网页，用户点同意后面板自己轮询拿到令牌，不用粘贴地址
on('cn-login', async () => {
  if (cnWaiting) cnWaiting.aborted = true;
  notice('正在向苏诺之音申请授权链接…');
  const { url, userCode } = await cn.auth.begin();
  const failure = await shell.openExternal(url, '在浏览器登录苏诺之音并同意授权给 Premiere 面板');
  if (failure) throw new Error(`未能打开浏览器，请手动打开：${url}`);
  const waiting = { aborted: false };
  cnWaiting = waiting;
  byId('cn-account').textContent = `正在等你在网页上同意授权${userCode ? `（核对码 ${userCode}）` : ''}…`;
  notice('在浏览器登录苏诺之音并点「同意授权」，面板会自动完成连接。');
  void cn.auth.wait({ signal: waiting })
    .then(async () => {
      cn.mcp.reset();
      useProvider('sunocn');
      await showAccount();
      notice('苏诺之音已连接，生成和歌曲库已切到苏诺之音。');
    })
    .catch((error) => { if (!waiting.aborted) notice(error.message ?? String(error), true); byId('cn-account').textContent = '尚未连接。'; })
    .finally(() => { if (cnWaiting === waiting) cnWaiting = undefined; });
});

on('cn-logout', async () => {
  if (cnWaiting) cnWaiting.aborted = true;
  await cn.auth.logout();
  cn.mcp.reset();
  await showAccount();
  notice('已断开苏诺之音。');
});

on('login', async () => {
  notice('正在向 Suno 请求授权地址…');
  const url = await suno.auth.begin();
  const failure = await shell.openExternal(url, '在浏览器登录 Suno 并同意授权给 Premiere 面板');
  if (failure) throw new Error('未能打开浏览器。');
  notice('在浏览器同意后，把跳转后的整段地址粘贴到下面，点「完成连接」。');
});

on('finish-login', async () => {
  await suno.auth.complete(byId('callback').value);
  suno.mcp.reset();
  byId('callback').value = '';
  useProvider('suno');
  await showAccount();
  notice('Suno 已连接，以后会自动续期。');
});

on('suno-tools', async () => {
  if (!await suno.auth.connected()) throw new Error('请先连接 Suno 官方。');
  notice('正在读取 Suno 工具清单…');
  const tools = await suno.mcp.listTools();
  const used = ['account-usage', 'audio-create', 'audio-wait', 'audio-retrieve', 'audio-download', 'library-list', 'library-search', 'playlists-list-clips'];
  byId('suno-tools-list').textContent = tools.map((tool) => `${used.includes(tool.name) ? '✓' : '○'} ${tool.name}${tool.params.length ? `（${tool.params.map((p) => (tool.required.includes(p) ? `${p}*` : p)).join(', ')}）` : ''}\n   ${tool.description}`).join('\n');
  notice(`Suno 一共 ${tools.length} 个工具，✓ 是插件已在用的。截图发给开发者就能挑着加。`);
});

on('logout', async () => {
  await suno.auth.logout();
  suno.mcp.reset();
  await showAccount();
  notice('已断开 Suno。');
});

// ---------- MusicBuddy（腾讯音乐人）：没有开放接口，在浏览器里创作，下载后自动导入 ----------
const BUDDY_URL = 'https://www.musicbuddy.cn/app';
on('buddy-open', async () => {
  const current = await currentEpisode();
  const folder = await musicFolder();
  if (!folder) throw new Error('请先选择保存位置，建议选浏览器的下载文件夹。');
  await startWatch(folder, current.name, 'buddy-status', ' MusicBuddy ');
  const failure = await shell.openExternal(BUDDY_URL, '在浏览器打开 MusicBuddy 创作音乐');
  if (failure) throw new Error(`未能打开浏览器，请手动打开：${BUDDY_URL}`);
  notice('在 MusicBuddy 写好歌后点下载，存进保存位置就会自动导入本集素材箱。');
});
on('buddy-folder-pick', async () => { if (await selectMusicFolder()) notice('已更换保存位置，再点「打开 MusicBuddy」开始等待下载。'); });

// ---------- 本地音乐库：扫描 → 标签分类 → 按剧情拐点匹配 → 按时间铺轨 ----------
const localTokenKey = 'ax-local-library-token';
const localCacheKey = 'ax-local-library';
const localIndexFile = 'local-library.json';
const backendUrlKey = 'ax-library-backend';
const placeText = '按拐点时间全部铺到所选轨';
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
  backend = health
    ? { online: true, tracks: health.tracks ?? 0, root: health.root ?? '' }
    : { online: false, tracks: 0, root: '' };
  renderBackend();
  syncLocalButtons();
  return backend;
}

on('hot-check', () => checkHotUpdate(false));
on('hot-folder', () => checkHotUpdate(true));

on('local-backend-connect', async () => {
  const url = (byId('local-backend-url').value || DEFAULT_BASE).trim().replace(/\/+$/, '');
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
  throw new Error('连不上后台。先双击插件目录 library\\start-library-server.bat，看到「已启动」再点连接。');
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
  byId('local-tag').disabled = !total;
  byId('local-match').disabled = !total;
  byId('local-place').disabled = !localMatches.length;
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
  const name = llmProvider();
  const conf = PROVIDERS[name];
  const key = await store.get(`llm-key-${name}`);
  if (!key) { showView('settings'); throw new Error(`请先在「设置 → 剧情分析模型」里填 ${conf.label} 的 API Key。`); }
  const todo = library.tracks.filter((track) => !(track.llmTags ?? []).length);
  if (!todo.length) { notice('所有曲目都打过标签了。新增了歌就点「重新扫描」，会只给新的打。'); return; }
  byId('local-tag-status').textContent = `正在用 ${conf.label} 给 ${todo.length} 个文件名打标签（只发文件名，不发音频）…`;
  let done = 0;
  await tagTracks({
    fetch: (...args) => fetch(...args), provider: name, key, model: llmModel(name), url: conf.url, tracks: todo,
    onBatch: (track, value) => {
      done++;
      const at = library.tracks.findIndex((item) => item.path === track.path);
      if (at >= 0) {
        const merged = mergeTags(library.tracks[at], value.tags);
        merged.llmTags = [...new Set([...(merged.llmTags ?? []), ...value.tags])];
        library.tracks[at] = merged;
      }
      if (done % 20 === 0) byId('local-tag-status').textContent = `已打 ${done}/${todo.length} 首…`;
    },
  });
  await saveLibrary();
  renderLibrary();
  byId('local-tag-status').textContent = `打标完成：${done} 首，标签已缓存在本机，重新扫描不会丢。`;
  notice(`本地库标签已更新（${conf.label}）。现在可以「匹配本地音乐库」。`);
});

// 没有剧情拐点时按每段时长均分，并用落在该段内的对白文本参与匹配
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
    const cues = parseCues(byId('cues').value);
    if (!cues.length) throw new Error('「配乐拐点」框里没有可识别的时间行（例如 00:31 真相揭露，音乐抬起）。');
    return cues;
  }
  if (source === 'auto') {
    const name = llmProvider();
    const key = await store.get(`llm-key-${name}`);
    if (!key) {
      showView('settings');
      throw new Error(`自动分析需要 ${PROVIDERS[name].label} 的 API Key。也可以在「剧情来源」里改选「用配乐拐点框」或「按对白密度分段」。`);
    }
    notice(`正在用 ${PROVIDERS[name].label} 分析本集剧情（约 10–40 秒）…`);
    const result = await analyzeEpisode({
      fetch: (...args) => fetch(...args), provider: name, key, model: llmModel(name),
      duration: current.duration, name: current.name, srt: srtText, synopsis: byId('synopsis').value,
    });
    byId('brief').value = result.brief;
    byId('cues').value = result.cues;
    byId('prompt').value = result.prompt;
    return result.plan.cues.map(cueFromPlan);
  }
  const span = Math.min(120, Math.max(8, Number(byId('local-span').value) || 25));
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
  const script = byId('local-script').value.trim();
  if (!script) throw new Error('先在「① 粘贴剧本」里贴上本集剧本；没有剧本可以把「剧情来源」改成自动分析。');
  const name = llmProvider();
  const key = await store.get(`llm-key-${name}`);
  if (!key) return { segments: scriptSegments(script, current.duration), how: '关键词粗分，填了模型 Key 会更准' };
  notice(`正在用 ${PROVIDERS[name].label} 分析剧本（约 10–30 秒）…`);
  const segments = await analyzeScript({
    fetch: (...args) => fetch(...args), url: PROVIDERS[name].url, key,
    model: llmModel(name) || PROVIDERS[name].model, script, duration: current.duration,
  });
  return { segments, how: PROVIDERS[name].label };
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
    const chip = document.createElement('button');
    chip.className = `chip${pickedTags.has(id) ? ' on' : ''}${count ? '' : ' none'}`;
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
byId('local-script').addEventListener('input', resetLocalAnalysis);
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
  byId('local-match-status').textContent = `${localMatches.length} 段：按拐点时间顺序铺到所选轨${weak ? `；其中 ${weak} 段和剧情不太贴，建议这几段用 Suno 现生成` : ''}。`;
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
    const edit = document.createElement('button');
    edit.className = 'quiet';
    edit.textContent = '改标签';
    edit.addEventListener('click', () => {
      if (busy || !localMatches.includes(match)) return;
      localEditPath = match.path;
      byId('local-edit-name').textContent = match.stem;
      byId('local-tags-value').value = (match.tags ?? []).join(', ');
      byId('local-edit-hint').textContent = `可用标签：${MOODS.map((mood) => mood.id).join(' / ')}`;
    });
    const swap = document.createElement('button');
    swap.className = 'quiet download';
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
  const ids = [...new Set(byId('local-tags-value').value.split(/[\s,，、]+/).map((id) => id.trim().toLowerCase()).filter(Boolean))];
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
    notice('确认后按拐点时间铺到所选空轨。6 秒内再点一次。');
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
for (const name of ['score', 'song', 'results', 'batch', 'local']) byId('view-' + name).addEventListener('click', () => showView(name));
byId('view-settings').addEventListener('click', () => { showView(view === 'settings' ? lastView : 'settings'); if (view === 'settings') void showAccount(); });
byId('connection').addEventListener('click', () => { showView('settings'); void showAccount(); });
byId('clip').addEventListener('change', refresh);
byId('track').addEventListener('change', refresh);
showBatchSource();
byId('generate').textContent = generateLabel();
byId('provider').value = provider;
byId('llm-provider').value = llmProvider();
byId('song-make').textContent = makeLabel();
byId('song-status').textContent = songHint();
byId('local-backend-url').value = readBackendUrl();
byId('local-edit-hint').textContent = `可用标签：${MOODS.map((mood) => mood.id).join(' / ')}`;
void showLlm().catch(() => {});
refresh();

// 面板入口：装了热更新外壳时 boot.js 已经登记，这里只挂 show 回调；没有外壳（直接加载）时自己登记
const panelShow = () => { if (!episode && !busy) void syncSequence().catch(() => {}); };
if (globalThis.__hotShell) globalThis.__axPanelShow = panelShow;
else entrypoints.setup({ panels: { axSuno: { show: panelShow } } });
showBundle();

void (async () => {
  await showConnection().catch(() => {});
  try { songJob = JSON.parse(localStorage.getItem(songJobKey) || 'null') ?? undefined; if (songJob) pollSong(); } catch { songJob = undefined; }
  try {
    const token = localStorage.getItem(folderPreference);
    if (token) { batchFolder = await fs.getEntryForPersistentToken(token); showFolderName(batchFolder); }
  } catch { /* 文件夹被移动后重新选择即可 */ }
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
