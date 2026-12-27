const mediaPath = (path) => path.replaceAll('\\', '/').toLowerCase();

const seconds = async (item, name) => (await item[name]())?.seconds;

// 画面剪到哪里。占位的彩条、音乐会把序列撑长，配乐只做到画面结束；没有视频时返回 0
async function pictureEnd(ppro, sequence) {
  let end = 0;
  try {
    for (let index = 0; index < await sequence.getVideoTrackCount(); index++) {
      for (const item of await (await sequence.getVideoTrack(index)).getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) {
        const at = await seconds(item, 'getEndTime');
        if (at > end) end = at;
      }
    }
  } catch { return 0; }
  return end;
}

// 真实剪辑：每个镜头的起止和素材名、没有同期声的空当、序列标记。读不到的部分留空，不影响分析
async function readCut(ppro) {
  const { sequence, duration } = await readSequence(ppro);
  const CLIP = ppro.Constants.TrackItemType.CLIP;
  const shots = [];
  const sound = [];
  const read = async (count, get, add) => {
    try { for (let index = 0; index < await sequence[count](); index++) await add(await sequence[get](index), index); } catch { /* 这类轨道读不到就不提供 */ }
  };
  const clipsOf = async (track, each) => {
    for (const item of await track.getTrackItems(CLIP, false)) {
      const start = await seconds(item, 'getStartTime');
      const end = Math.min(duration, await seconds(item, 'getEndTime'));
      if (!(end - start > 0)) continue;
      let name = '';
      try { name = String((typeof item.getName === 'function' ? await item.getName() : (await item.getProjectItem())?.name) ?? ''); } catch { /* 没有名字 */ }
      let from;   // 从素材的第几秒开始用
      try { from = await seconds(item, 'getInPoint'); } catch { /* 读不到就不算镜头内的切换点 */ }
      each({ start, end, name, from });
    }
  };
  await read('getVideoTrackCount', 'getVideoTrack', (track, index) => clipsOf(track, (clip) => shots.push({ ...clip, track: index + 1 })));
  await read('getAudioTrackCount', 'getAudioTrack', async (track) => {
    if (musicTrack.test(await trackName(track))) return;
    await clipsOf(track, (clip) => { if (!/bars and tone|彩条/i.test(clip.name)) sound.push(clip); });
  });
  shots.sort((a, b) => a.start - b.start || a.track - b.track);
  const quiet = [];
  let last = 0;
  if (sound.length) {
    for (const clip of [...sound.sort((a, b) => a.start - b.start), { start: duration, end: duration }]) {
      if (clip.start - last >= 1.5) quiet.push([last, clip.start]);
      last = Math.max(last, clip.end);
    }
  }
  const markers = [];
  try {
    for (const marker of await (await ppro.Markers.getMarkers(sequence)).getMarkers()) {
      const time = await seconds(marker, 'getStart');
      const text = [await marker.getName(), await marker.getComments()].filter(Boolean).join(' ').trim();
      if (text && time < duration) markers.push({ time, text });
    }
  } catch { /* 没有标记 */ }
  return { shots, quiet, markers };
}

async function readSequence(ppro) {
  const project = await ppro.Project.getActiveProject();
  const sequence = project && await project.getActiveSequence();
  if (!sequence) throw new Error('请先打开需要配乐的 Premiere 序列。');
  const whole = (await sequence.getEndTime()).seconds;
  const picture = await pictureEnd(ppro, sequence);
  const duration = picture > 0 ? Math.min(whole, picture) : whole;
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('当前序列没有可配乐的时长。');
  return { project, sequence, duration, id: `${project.guid.toString()}/${sequence.guid.toString()}`, name: sequence.name, whole, path: String(await project.path ?? ''), guid: sequence.guid.toString() };
}

async function exportPreview(ppro, sequence, outputFile, presetFile) {
  const manager = await ppro.EncoderManager.getManager();
  if (!manager) throw new Error('当前 Premiere 未提供导出接口。可以选择已导出的 MP4。');
  const extension = await ppro.EncoderManager.getExportFileExtension(sequence, presetFile);
  if (!/^\.?mp4$/i.test(extension)) throw new Error('请选择输出 MP4 的 H.264 导出预设。');
  const result = await manager.exportSequence(sequence, ppro.Constants.ExportType.IMMEDIATELY, outputFile, presetFile, true);
  if (!result) throw new Error('Premiere 未能导出预览。可以选择已导出的 MP4。');
}

async function playScore(ppro, path) {
  if (typeof path !== 'string' || !/\.(wav|mp3|mp4|m4a)$/i.test(path)) throw new Error('未找到可以试听的音频文件。');
  if (!await ppro.SourceMonitor.openFilePath(path)) {
    throw new Error('Premiere 没有打开候选音乐，请检查源监视器。');
  }
  if (!await ppro.SourceMonitor.play(1)) {
    throw new Error('音乐已打开，请在 Premiere 源监视器中点播放。');
  }
}

async function trackItems(ppro, track) {
  const { CLIP, TRANSITION } = ppro.Constants.TrackItemType;
  const clips = await track.getTrackItems(CLIP, false);
  const transitions = await track.getTrackItems(TRANSITION, false);
  return { clips, transitions, occupied: Boolean(clips.length || transitions.length) };
}

// PR 修改工程后旧 UXP 句柄可能失效。只对这种异常重取对象，其他错误原样交给用户。
const invalidObject = error => /no longer valid|object (?:is )?invalid|对象已失效/i.test(error?.message ?? String(error));
async function recoverObject(label, operation, progress) {
  for (let attempt=0; ; attempt++) {
    try { return await operation(attempt); }
    catch (error) {
      if (!invalidObject(error)) throw error;
      if (attempt >= 2) throw new Error(label+'时 PR 对象持续失效。已停止，请核对目标轨后刷新。');
      progress?.(label+' · 正在重新获取 PR 对象（'+(attempt+1)+'/2）');
      await new Promise(resolve=>setTimeout(resolve, 120*(attempt+1)));
    }
  }
}

// 所有写入都走这里。26.3 起 PR 要求在 lockedAccess 里创建操作，更早的版本也支持这种写法；没有这个接口就直接提交。
// 锁里抛出的错误先记下来，出来后再抛，免得被 PR 吞掉。
async function transact(project, build, label) {
  let ok, failure;
  const run = () => { try { ok = project.executeTransaction(build, label); } catch (error) { failure = error; } };
  if (typeof project.lockedAccess === 'function') await project.lockedAccess(run); else run();
  if (failure) throw failure;
  return await ok;
}

async function matchingSequence(ppro, expected, allowExtension=false) {
  const fresh=await readSequence(ppro);
  if (expected && (fresh.id!==expected.id ||
      (expected.path && fresh.path!==expected.path) ||
      (!allowExtension && Math.abs(fresh.duration-expected.duration)>.005))) {
    throw new Error('当前序列已变化，请核对工程和时间线。');
  }
  return fresh;
}

// ---------- 时间比较统一用这几条：自动选轨和写入前的检查必须一致 ----------
// 对不齐 5 毫秒以上就算重叠；读不到的时间（NaN）一律算重叠，不冒险覆盖
const EDGE = .005;
const clashes = (start, end, from, to) => !(end <= from + EDGE || start >= to - EDGE);
// 本任务自己放的上一首、下一首：PR 会把边界对到帧上，差一点不算冲突
const adjoins = (record, from, to) => Boolean(record) && (Math.abs(record.at - to) <= EDGE || Math.abs(record.until - from) <= EDGE);
const near = (a, b, gap = .05) => Math.abs(a - b) < gap;
const flagged = (message, flags) => Object.assign(new Error(message), flags);
const guidOf = (current) => String(current?.id ?? '').split('/')[0];

async function trackName(track) {
  try {
    const name = typeof track.getName === 'function' ? await track.getName() : await track.name;
    return typeof name === 'string' ? name.trim() : '';
  } catch (error) {
    if (invalidObject(error)) throw error;
    return '';
  }
}

// ---------- 识别音乐轨（规则照小旺仔导出）：先看轨道名，再看轨上素材的名字 ----------
// 混响、子混音、参考轨名字里常带 MX，要最先排除
const ROLE_RULES = [
  ['aux', /混响|子混音|总线|(^|[^a-z])(reverb|verb|delay|sub(mix)?|bus|aux|send|return)([^a-z]|$)/i],
  ['ignore', /参考|废弃|不用|备用|临时|(^|[^a-z])(ref(erence)?|guide|temp|scratch)([^a-z]|$)/i],
  ['amb', /环境|氛围|底噪|空气声|(^|[^a-z])(amb|ambien(ce|t)|room ?tone|bg ?noise|atmos?)([^a-z]|$)/i],
  ['mx', /音乐|配乐|背景乐|歌曲|主题曲|(^|[^a-z])(mx|bgm|music|score|song)([^a-z]|$)/i],
  ['sfx', /音效|效果声|拟音|(^|[^a-z])(sfx|fx|foley|effects?)([^a-z]|$)/i],
  ['dx', /对白|台词|对话|人声|旁白|配音|同期|(^|[^a-z])(dx|dia(log(ue)?)?|vo|voice|vox)([^a-z]|$)/i],
];
const roleOf = (text) => ROLE_RULES.find(([, rule]) => rule.test(String(text || '')))?.[0];
function trackRole(name, files) {
  const named = roleOf(name);
  if (named) return named;
  if (!files.length) return 'empty';
  // 轨道没起名：一半以上的素材像音乐才算
  const music = files.filter((file) => sunoFile.test(file) || roleOf(file) === 'mx').length;
  return music * 2 >= files.length ? 'mx' : 'other';
}

// AX 模板：配乐放 MX 1 → MX 2 → MX 3 → MX，然后是其他音乐轨、空轨，混响这类轨垫底
const mxRank = (name) => ['MX 1', 'MX 2', 'MX 3', 'MX'].indexOf(name.toUpperCase());

async function clipFile(ppro, clip) {
  let item, path = '', name = '';
  try { item = await clip.getProjectItem(); path = await clipPath(ppro, item); } catch (error) { if (invalidObject(error)) throw error; }
  if (path) return path;
  try { name = typeof clip.getName === 'function' ? await clip.getName() : item?.name; } catch { /* 没有名字 */ }
  return String(name || '');
}

async function tracks(ppro, sequence, retained = {}) {
  const result = [];
  const count = await sequence.getAudioTrackCount();
  for (let index = 0; index < count; index++) {
    const track = await sequence.getAudioTrack(index);
    const items = await trackItems(ppro, track);
    const name = await trackName(track);
    const files = [];
    if (!roleOf(name)) for (const clip of items.clips.slice(0, 12)) files.push((await clipFile(ppro, clip)).split('/').pop());
    const role = trackRole(name, files);
    const music = role === 'mx';
    // 有素材的音乐轨也列出来：落轨时只看要写入的那一段是不是空的
    const others = items.occupied && !retained[index]?.length;
    if (others && !music) continue;
    const used = [];
    if (music) {
      for (const clip of items.clips) {
        const [start, end] = await span(clip);
        const path = await clipFile(ppro, clip);
        const kept = (retained[index] ?? []).find((r) => mediaPath(r.path) === path && near(r.seconds, start)), id = kept?.id;
        // 起止都没动过的才算「自己放的」，挨着它放不算冲突
        const own = kept && near(kept.seconds, start, EDGE) && near(kept.end, end, EDGE) ? { at: kept.at, until: kept.until } : undefined;
        // 读不到时间的按整条占满算
        used.push(Number.isFinite(start) && Number.isFinite(end) ? { start, end, path, id, ...(own ? { own } : {}) } : { start: 0, end: Infinity, path, id });
      }
      // 转场也算占用，和写入前的检查一致；否则会挑中一条写不进去的轨
      for (const item of items.transitions) {
        const [start, end] = await span(item);
        used.push(Number.isFinite(start) && Number.isFinite(end) ? { start, end, path: '' } : { start: 0, end: Infinity, path: '' });
      }
    }
    const order = mxRank(name);
    const rank = music ? (order >= 0 ? order : 10 + index) : role === 'aux' || role === 'ignore' ? 3000 + index : 1000 + index;
    result.push({ index, occupied: items.occupied, ...(others ? { others } : {}), name: name ? `${name}（A${index + 1}）` : `A${index + 1}`, role, music, used, rank });
  }
  return result.sort((a, b) => a.rank - b.rank);
}

// 从认出的音乐轨里挑一条：wants = [{ start, end, id? }] 是要放歌的时间段。
// want.reach 是整首歌会到哪一秒：后面空得下整首的轨优先，结尾才能拉长。
// 冲突最少的优先，其次是已经放着这些歌的轨、放得下整首的轨，再按 MX 1、2、3 的顺序。没认出音乐轨返回 null
function pickMusicTrack(choices, wants) {
  let best = null;
  for (const choice of choices.filter((item) => item.music)) {
    let mine = 0, tight = 0;
    const blocked = wants.filter((want) => {
      const own = (clip) => want.id && Math.abs(clip.start - want.start) < .05
        && (clip.id === want.id || clip.path.split('/').pop().includes('-' + String(want.id).toLowerCase() + '-'));
      if (choice.used.some(own)) { mine++; return false; }
      if (choice.used.some((clip) => clashes(clip.start, clip.end, want.start, want.end) && !adjoins(clip.own, want.start, want.end))) return true;
      if (want.reach > want.end && choice.used.some((clip) => clashes(clip.start, clip.end, want.end, want.reach))) tight++;
      return false;
    });
    if (!best || blocked.length < best.blocked.length || (blocked.length === best.blocked.length && (mine > best.mine || (mine === best.mine && tight < best.tight)))) best = { choice, blocked, mine, tight };
  }
  return best;
}

const musicBin = '04 音乐';

async function folderNamed(ppro, parent, name) {
  for (const item of await parent.getItems()) {
    if (item.name !== name) continue;
    const folder = ppro.FolderItem?.cast ? ppro.FolderItem.cast(item) : item;
    if (folder && typeof folder.getItems === 'function') return folder;
  }
  return null;
}

// Premiere 的规矩：任何 executeTransaction / importFiles 之后，之前拿到的工程、素材箱、序列、轨道对象都可能失效
// （报 "The script object is no longer valid"）。所以素材箱一律按名字从当前工程的根重新找，改动后不复用旧对象。
// home 是开始时的工程编号。中途切到别的工程就停下，不能建到、导到别人的工程里
async function activeProject(ppro, home) {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error('请先打开 Premiere 工程。');
  if (home && project.guid.toString() !== home) throw flagged('已经切到别的工程，先不导入。请切回原来的工程再试。', { away: true });
  return project;
}
async function resolveBin(ppro, names, home) {
  const project = await activeProject(ppro, home);
  let folder = await project.getRootItem();
  for (const name of names) {
    folder = await folderNamed(ppro, folder, name);
    if (!folder) return null;
  }
  return folder;
}

// 逐级确保素材箱存在，返回实际建好的那一段路径（建不了就停在上一级，最差是根目录 []）
async function ensureBins(ppro, names, home) {
  const made = [];
  for (const name of names) {
    // 每次都重新取对象再试。仍建不了就用上一级素材箱，绝不因为少一个子素材箱而放弃导入。
    let ready = Boolean(await resolveBin(ppro, [...made, name], home));
    for (let attempt = 0; !ready && attempt < 3; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 120 * attempt));
      const parent = await resolveBin(ppro, made, home);
      if (!parent) break;
      let failure;
      try {
        const project = await activeProject(ppro, home);
        await transact(project, (transaction) => {
          transaction.addAction(parent.createBinAction(name, true));
        }, `新建素材箱 ${name}`);
      } catch (error) { failure = error; }
      ready = Boolean(await resolveBin(ppro, [...made, name], home));   // 报错也先看一眼，免得建出两个
      if (failure?.away) throw failure;
      if (failure && !invalidObject(failure)) break;              // 旧版 PR 没有 createBinAction
    }
    if (!ready) break;
    made.push(name);
  }
  return made;
}

async function clipPath(ppro, item) {
  try {
    const clip = ppro.ClipProjectItem.cast(item);
    const path = clip && await clip.getMediaFilePath();
    return path ? mediaPath(path) : '';
  } catch (error) {
    if (invalidObject(error)) throw error;
    return '';
  }
}

async function findInBin(ppro, folder, target) {
  const items = await folder.getItems();
  const basename = target.split('/').at(-1);
  // 优先查同名素材，扩展名长度可变。素材被改名时以媒体路径为准。
  const stem = basename.replace(/\.[^.]+$/, '');
  const preferred = (item) => !item.name || [basename, stem].includes(item.name.toLowerCase());
  for (const sameName of [true, false]) {
    for (const item of items) {
      if (preferred(item) !== sameName) continue;
      try { if (await clipPath(ppro, item) === target) return item; }
      // 名字都不同的旧素材读不出来时跳过，不能让它挡住这次导入
      catch (error) { if (sameName) throw error; }
    }
  }
  return null;
}

async function placedClip(ppro, clips, target) {
  for (const item of clips) {
    if (await clipPath(ppro, await item.getProjectItem()) === target) return item;
  }
  return null;
}

async function putScore(ppro, expected, index, path, fittedDuration) {
  const current = await readSequence(ppro);
  const { project, sequence } = current;
  if (current.id !== expected.id || Math.abs(current.duration - expected.duration) > 0.005) {
    throw new Error('当前序列或时长已变，请切回本次生成使用的序列。');
  }
  if (!Number.isInteger(index) || index < 0 || index >= await sequence.getAudioTrackCount()) {
    throw new Error('请选择一条存在的空音轨。');
  }
  if (!/\.wav$/i.test(path) || !Number.isFinite(fittedDuration) ||
      Math.abs(fittedDuration - current.duration) > 0.005) throw new Error('配乐文件或时长无法验证。');

  const target = mediaPath(path);
  const track = await sequence.getAudioTrack(index);
  const prior = await trackItems(ppro, track);
  if (await placedClip(ppro, prior.clips, target)) return { alreadyPlaced: true };
  if (prior.occupied) throw new Error('目标音轨已有素材，请读取序列后选另一条空轨。');

  const names = await ensureBins(ppro, [musicBin]);
  let item = await findInBin(ppro, await resolveBin(ppro, names), target) ?? (names.length ? await findInBin(ppro, await resolveBin(ppro, []), target) : null);
  if (!item) {
    const fresh = await ppro.Project.getActiveProject();
    if (!await fresh.importFiles([path], true, await resolveBin(ppro, names), false)) throw new Error('Premiere 拒绝导入 WAV。');
    item = await findInBin(ppro, await resolveBin(ppro, names), target);
    if (!item) throw new Error('WAV 可能已进入项目，请检查项目素材箱。');
  }
  const latest = await readSequence(ppro);
  if (latest.id !== current.id || Math.abs(latest.duration - current.duration) > 0.005) {
    throw new Error('下载期间当前序列已变化。WAV 已保存在项目素材中。');
  }
  const editor = await ppro.SequenceEditor.getEditor(latest.sequence);
  const latestTrack = await latest.sequence.getAudioTrack(index);
  const beforeWrite = await trackItems(ppro, latestTrack);
  if (await placedClip(ppro, beforeWrite.clips, target)) return { alreadyPlaced: true };
  if (beforeWrite.occupied) throw new Error('目标音轨已经有素材。WAV 已进入项目素材中。');
  const time = ppro.TickTime.createWithSeconds(0);
  // The source is audio-only. Use the existing empty track and an overwrite edit to avoid ripple edits.
  const success = await transact(latest.project, (transaction) => {
    transaction.addAction(editor.createOverwriteItemAction(item, time, -1, index));
  }, '添加 Suno 剧集配乐');
  if (!success) throw new Error('Premiere 没有把 WAV 放入目标轨。请检查音轨是否锁定。');
  const after = await readSequence(ppro);
  const inserted = await placedClip(ppro, (await trackItems(ppro, await after.sequence.getAudioTrack(index))).clips, target);
  if (!inserted) throw new Error('Premiere 没有回报目标音轨上的配乐，请检查时间线。');
  if (Math.abs((await inserted.getStartTime()).seconds) > 0.005 ||
      Math.abs((await inserted.getEndTime()).seconds - fittedDuration) > 0.05) {
    throw new Error('配乐已落轨，但起止时间与本集范围有差异，请检查时间线。');
  }
  return { alreadyPlaced: false };
}

// 「04 音乐 / <集名>」素材箱：没有就建，建不了就退回上一级
const binName = (name) => String(name).replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 80) || '未命名集';

// 导入到本集素材箱，返回 [{path, item}]；已导入过的不重复导入。导入后可以从素材箱手动拖到时间线。
// home：要导进哪个工程（编号）。不给就认开始这一刻的工程，途中换了工程就停。
async function importToEpisode(ppro, paths, episodeName, knownBins, expected, home) {
  home = home || guidOf(expected) || (await activeProject(ppro)).guid?.toString();
  const names = knownBins || await ensureBins(ppro, [musicBin, binName(episodeName)], home);
  let bin = await resolveBin(ppro, names, home);
  if (!bin) throw new Error('本集素材箱已变化。');
  const fresh = [];
  for (const path of new Set(paths)) if (!await findInBin(ppro, bin, mediaPath(path))) fresh.push(path);
  if (fresh.length) {
    if (expected) await matchingSequence(ppro, expected);
    bin = await resolveBin(ppro, names, home);
    if (!bin) throw new Error('本集素材箱已变化。');
    const project = await activeProject(ppro, home);
    if (!await project.importFiles(fresh, true, bin, false)) throw new Error('Premiere 拒绝导入音频。');
  }
  // 导入后旧素材箱对象可能失效，重新找；真的在这个工程的素材箱里才算成功
  let result = [];
  for (const ms of [0, 150, 350]) {
    if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
    bin = await resolveBin(ppro, names, home);
    result = [];
    for (const path of paths) result.push({ path, item: bin && await findInBin(ppro, bin, mediaPath(path)) });
    if (result.every((entry) => entry.item)) break;
  }
  const lost = result.find((entry) => !entry.item);
  if (lost) throw new Error(`素材没进「04 音乐」素材箱：${lost.path.split(/[\\/]/).pop()}。请检查项目面板，再试一次。`);
  return { bin: names.length ? names.join(' / ').replace(`${musicBin} / `, '') : '根目录', items: result, imported: fresh.length };
}

// 把已导入的音频从 seconds 秒放到一条空音轨（覆盖编辑，不推移其他素材）
function placeOnTrack(ppro, index, path, seconds = 0) {
  return withSource(path, () => putOnTrack(ppro, index, path, seconds));
}
async function putOnTrack(ppro, index, path, seconds) {
  const current = await readSequence(ppro);
  const { sequence } = current;
  if (!Number.isInteger(index) || index < 0 || index >= await sequence.getAudioTrackCount()) throw new Error('请选择一条存在的音轨。');
  const track = await sequence.getAudioTrack(index);
  const target = mediaPath(path);
  const prior = await trackItems(ppro, track);
  if (await placedClip(ppro, prior.clips, target)) return { alreadyPlaced: true };
  if (prior.occupied) throw new Error('目标音轨已有素材，请选另一条空轨，或从素材箱手动拖。');
  const { items } = await importToEpisode(ppro, [path], current.name, undefined, undefined, guidOf(current));
  const item = items[0]?.item;
  if (!item) throw new Error('音频已导入但没找到，请在「04 音乐」素材箱里手动拖。');
  const latest = await readSequence(ppro); // 导入后重新取序列和工程，旧对象可能失效
  if (latest.id !== current.id) throw new Error('当前序列已变化，音频已在「04 音乐」素材箱，可手动拖到时间线。');
  const editor = await ppro.SequenceEditor.getEditor(latest.sequence);
  const ok = await transact(latest.project, (transaction) => {
    transaction.addAction(editor.createOverwriteItemAction(item, ppro.TickTime.createWithSeconds(seconds), -1, index));
  }, '放置 Suno 音乐');
  if (!ok) throw new Error('Premiere 没有把音频放入目标轨，请检查音轨是否锁定。');
  return { alreadyPlaced: false };
}

// 按拐点铺多段本地配乐：placements = [{ path, seconds }]。
// 同一条音轨上顺序做覆盖编辑，后一段进来时前一段会被裁到后一段的起点——这是配乐铺法的正常结果。
// 单首续写只认可本任务记录的素材、轨名和实测首尾。PR 撤销后空位可以重放。
const stamp = s => Math.floor(s/60)+':'+String(Math.floor(s%60)).padStart(2,'0');
// 读不到时间的（NaN）在比较时一律算作有冲突，不冒险覆盖
async function span(item) {
  try { return [await seconds(item,'getStartTime') ?? NaN, await seconds(item,'getEndTime') ?? NaN]; }
  catch (error) { if (invalidObject(error)) throw error; return [NaN, NaN]; }
}
// 返回 false：没放过，可以写；true：已经完整放好；'edited'：放过，但在 PR 里改过，要原样保留。
// slot.reach = 整首歌放下去会到哪一秒。本段之后、这之内有任何素材或转场，都抛 useCut，改放裁好的：
// PR 不保证覆盖编辑遵守素材入出点，万一放成整首，被盖住的素材裁尾也救不回来。
async function checkMusicSlot(ppro, sequence, index, slot, expected) {
  if (expected) return recoverObject('检查音乐轨',async()=>{
    const current=await matchingSequence(ppro,expected);
    return checkMusicSlot(ppro,current.sequence,index,slot);
  },slot.progress);
  if (!Number.isInteger(index) || index<0 || index>=await sequence.getAudioTrackCount()) throw new Error('请重新选择音乐轨。');
  const track=await sequence.getAudioTrack(index);
  const name=await trackName(track);
  if ((name ? name+'（A'+(index+1)+'）' : 'A'+(index+1))!==slot.label) throw new Error('音乐轨已变化，请刷新后重新选择。');
  const {clips,transitions}=await trackItems(ppro,track);
  const range=stamp(slot.start)+'–'+stamp(slot.end);
  // MP3 不知道准确长度，后面必须全空
  const far=slot.reach || (slot.raw ? Infinity : slot.end);
  let state=false, problem, crowded=false;
  const look=(start,end,message)=>{
    if (message && clashes(start,end,slot.start,slot.end)) problem??=message;
    else if (far>slot.end && clashes(start,end,slot.end,far)) crowded=true;
  };
  for (const clip of clips) {
    const path=await clipPath(ppro,await clip.getProjectItem());
    const [start,end]=await span(clip);
    const kept=slot.records.filter(r=>path===mediaPath(r.path));
    const known=kept.find(r=>near(start,r.seconds,EDGE) && near(end,r.end,EDGE));
    // 换了电脑或重新载入后没有记录，但文件名里带着歌曲编号，仍认得出是同一版
    const mine=slot.id && (kept.some(r=>r.id===slot.id) || path.split('/').pop().includes('-'+String(slot.id).toLowerCase()+'-'));
    if (mine && Math.min(end,slot.end)-Math.max(start,slot.start)>.05) {
      const same=near(start,slot.start) && (known?.id===slot.id && near(known.at,slot.start,EDGE) || near(end,slot.end));
      state=state===false && same ? true : 'edited';
      continue;
    }
    // 只看要写入的这一段。别处的片段、手动挪过的片段、别的电脑放的片段都不动它们。
    look(start,end,known ? (adjoins(known,slot.start,slot.end) ? '' : '这段已有配乐。请先在 PR 撤销原版，或选择其他空轨。')
      : '这段时间（'+range+'）已有其他素材，请先移开，或选其他音乐轨。');
  }
  // 已经放好、又加了淡入淡出的，不用再写，也就不算冲突
  if (state) return state;
  for (const item of transitions) look(...await span(item),'这段时间（'+range+'）里有转场，请先移开，或选其他音乐轨。');
  if (problem) throw new Error(problem);
  if (crowded) throw slot.raw ? new Error('后面已有素材，无法安全裁短 MP3。请换用 WAV 或空轨。') : flagged('后面离得太近，先放裁好的。',{useCut:true});
  return false;
}

// 一条轨上全部片段和转场的位置。写入前后各记一次，确认别的素材没被碰到
async function trackMarks(ppro, track) {
  const {clips,transitions}=await trackItems(ppro,track);
  const list=[];
  for (const clip of clips) { const [start,end]=await span(clip); list.push({path:await clipPath(ppro,await clip.getProjectItem()),start,end}); }
  for (const item of transitions) { const [start,end]=await span(item); list.push({path:'',start,end}); }
  return list;
}
// before 里有几个在 after 里找不到了。allow：自己放的相邻两首，边界差一帧以内是 PR 对帧，不算
const changedMarks=(before,after,allow=()=>false)=>before.filter(a=>{
  const gap=allow(a) ? .05 : EDGE;
  return !after.some(b=>b.path===a.path && !(Math.abs(b.start-a.start)>=gap) && !(Math.abs(b.end-a.end)>=gap));
}).length;
const damageText=n=>`同轨有 ${n} 处别的素材或转场跟着变了，已停止后面的导入。请马上在 PR 按 Ctrl+Z 撤销，再检查时间线。`;

// 同一个文件一次只做一件事：正在用它的入出点时，别的写入要等
const sourceTurns = new Map();
function withSource(path, work) {
  const key = mediaPath(path);
  const turn = (sourceTurns.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
  sourceTurns.set(key, turn);
  turn.catch(() => {}).then(() => { if (sourceTurns.get(key) === turn) sourceTurns.delete(key); });
  return turn;
}
// 没能还原入出点的素材：下次用之前先补还原，还不行就不再用它写时间线
const stuckSources = new Map();

// 素材自己的入出点：读、设、还原。每次都重新找素材，避免拿着失效的对象
function sourcePoints(ppro, names, target, home) {
  const noPoints = (message) => flagged(message, { useCut: true });
  async function source() {
    const bin = await resolveBin(ppro, names, home), item = bin && await findInBin(ppro, bin, target);
    if (!item) throw new Error('音频已导入但没找到，请在「04 音乐」素材箱里手动拖。');
    const clip = ppro.ClipProjectItem?.cast(item);
    if (['createSetInOutPointsAction', 'createClearInOutPointsAction', 'getInPoint', 'getOutPoint'].some((name) => typeof clip?.[name] !== 'function')) throw noPoints('这个版本的 PR 不能设素材入出点。');
    return { item, clip };
  }
  const points = async () => {
    const { clip } = await source(), kind = ppro.Constants.MediaType?.AUDIO;
    return [(await clip.getInPoint(kind))?.seconds, (await clip.getOutPoint(kind))?.seconds];
  };
  const same = (a, b, gap = .02) => near(a[0], b[0], gap) && near(a[1], b[1], gap);
  const mark = async (range) => {
    const { clip } = await source();
    const project = await activeProject(ppro, home);
    return transact(project, (transaction) => transaction.addAction(range
      ? clip.createSetInOutPointsAction(...range.map((value) => ppro.TickTime.createWithSeconds(value))) : clip.createClearInOutPointsAction()), range ? '设素材入出点' : '还原素材入出点');
  };
  // 还原后读回来对，对不上换一种办法再试；都不行就明说，并记下来
  async function restore({ before, whole }) {
    let why;
    for (const range of whole ? [null, before] : [before, before]) {
      try {
        await recoverObject('还原素材入出点', () => mark(range));
        if (same(await recoverObject('核对素材入出点', points), before)) { stuckSources.delete(target); return; }
      } catch (error) { why = error; }
    }
    stuckSources.set(target, { before, whole });
    throw flagged(`素材「${target.split('/').pop()}」的入出点没能还原${why?.away ? '（中途切到了别的工程）' : ''}，已停止后面的导入。请在项目面板双击它，清除入点和出点。`, { halt: true });
  }
  // 设好并读回核对，返回还原用的函数
  async function use(from, to, total) {
    if (stuckSources.has(target)) await restore(stuckSources.get(target));
    const before = await recoverObject('读素材入出点', points);
    // 原来的入出点读不准就不碰，改用切好的文件
    if (!(before[0] >= 0 && before[1] > before[0] && before[1] <= total + .1)) throw noPoints('读不到素材原来的入出点。');
    const kept = { before, whole: before[0] < EDGE && near(before[1], total) };
    try {
      await recoverObject('设素材入出点', () => mark([from, to]));
      if (!same(await recoverObject('核对入出点', points), [from, to], .05)) throw noPoints('PR 没有接受入出点。');
    } catch (error) { await restore(kept); throw error; }
    return () => restore(kept);
  }
  return { source, use };
}

async function placeSegments(ppro, index, placements, expected, slot) {
  if (!Array.isArray(placements) || !placements.length) throw new Error('没有要放到时间线的音乐。');
  const sorted = [...placements]
    .filter((item) => item && typeof item.path === 'string' && Number.isFinite(item.seconds) && item.seconds >= 0)
    .sort((a, b) => a.seconds - b.seconds);
  if (!sorted.length) throw new Error('匹配结果里没有可用的曲目。');
  if (sorted.length !== placements.length) throw new Error('匹配结果含无效路径或时间，请重新匹配。');
  // 每个阶段单独恢复。先核对素材箱，绝不因时间线回读失败而从准备音频重新开始。
  const progress=slot?.progress;
  const current=await recoverObject('核对序列',()=>matchingSequence(ppro,expected),progress);
  const home=guidOf(current);
  const plan = sorted.map((item, i) => {
    const end = Math.min(item.end ?? current.duration, sorted[i + 1]?.seconds ?? current.duration, current.duration);
    if (!item.path.trim() || !Number.isFinite(end) || end <= item.seconds) throw new Error('配乐时间超出序列或重复，请重新匹配。');
    return { ...item, end };
  });
  if (slot && (plan.length!==1 || plan[0].seconds!==slot.start || Math.abs(plan[0].end-slot.end)>.005))
    throw new Error('单首写入范围不符。');
  const done = [], failed = [];
  let trackLabel=slot?.label;
  async function targetTrack(sequence) {
    if (!Number.isInteger(index) || index<0 || index>=await sequence.getAudioTrackCount()) throw new Error('请选择一条存在的音轨。');
    const track=await sequence.getAudioTrack(index);
    const name=await trackName(track);
    const label=(name ? name+'（A'+(index+1)+'）' : 'A'+(index+1));
    if (trackLabel && trackLabel!==label) throw new Error('音乐轨已变化，已停止写入。');
    trackLabel=label;
    return track;
  }
  async function requireSafe(sequence) {
    const track=await targetTrack(sequence);
    if (slot) {
      if (await checkMusicSlot(ppro,sequence,index,slot)) throw new Error('该版本已在时间线上。');
      return;
    }
    // 本地多段导入仅允许保留这次已经核实过的片段。
    const {clips,transitions}=await trackItems(ppro,track);
    if (transitions.length || clips.length!==done.length) throw new Error('目标音轨已有素材或转场，请刷新后选择空轨。');
    for (const clip of clips) {
      const path=await clipPath(ppro,await clip.getProjectItem());
      const at=(await clip.getStartTime()).seconds, end=(await clip.getEndTime()).seconds;
      if (!done.some(r=>mediaPath(r.path)===path && Math.abs(r.seconds-at)<.005 && Math.abs(r.end-end)<.005))
        throw new Error('目标轨已变化，已停止写入。');
    }
  }
  let names;
  progress?.('正在导入本集素材箱');
  const imported=await recoverObject('导入素材箱',async()=>{
    await requireSafe((await matchingSequence(ppro,current)).sequence);
    names=await ensureBins(ppro,[musicBin,binName(current.name)],home);
    return importToEpisode(ppro,sorted.map(item=>item.path),current.name,names,current);
  },progress);
  await recoverObject('复核目标轨',async()=>requireSafe((await matchingSequence(ppro,current)).sequence),progress);

  for (const item of plan) {
    let stage='写入 '+trackLabel;
    const marks=async()=>trackMarks(ppro,await targetTrack((await matchingSequence(ppro,current,true)).sequence));
    const beside=a=>Boolean(slot?.records.some(r=>mediaPath(r.path)===a.path && near(r.seconds,a.start) && adjoins(r,slot.start,slot.end)));
    const target=mediaPath(item.path);
    // 不依赖失效的 ProjectItem。重复使用同一个文件时也必须同时匹配本段起点。
    async function readPlaced() {
      const fresh=await matchingSequence(ppro,current,true);
      const track=await targetTrack(fresh.sequence);
      const {clips,transitions}=await trackItems(ppro,track);
      if (transitions.length && !slot) throw new Error('目标轨出现转场，请检查时间线。');
      let hit;
      for (const clip of clips) {
        const start=(await clip.getStartTime()).seconds;
        if (Math.abs(start-item.seconds)>.05) continue;
        if (await clipPath(ppro,await clip.getProjectItem())!==target) continue;
        if (hit) throw new Error('同一位置有多个匹配片段，已停止。');
        hit={project:fresh.project,clip,start,end:(await clip.getEndTime()).seconds};
      }
      return hit;
    }
    async function confirmPlaced() {
      for (const ms of [0,150,350]) {
        if (ms) await new Promise(resolve=>setTimeout(resolve,ms));
        const placed=await readPlaced();
        if (placed) return placed;
      }
      throw new Error('PR 尚未确认写入，已停止自动重写。请检查目标轨后刷新。');
    }
    let submitted=false;
    try {
      const before=await recoverObject('核对其他片段',marks,progress);
      await recoverObject(stage,async()=>{
        if (submitted) return; // 事务可能已提交，只能回读，不能再次覆盖。
        const bin=await resolveBin(ppro,names,home);
        const projectItem=bin && await findInBin(ppro,bin,target);
        if (!projectItem) throw new Error('素材没进「04 音乐」素材箱');
        const latest=await matchingSequence(ppro,current);
        await requireSafe(latest.sequence);
        const editor=await ppro.SequenceEditor.getEditor(latest.sequence);
        const ok=await transact(latest.project,transaction=>{
          const action=editor.createOverwriteItemAction(projectItem,ppro.TickTime.createWithSeconds(item.seconds),-1,index);
          submitted=true;
          transaction.addAction(action);
        },'放置本地配乐 '+item.seconds.toFixed(1)+'s');
        if (!ok) throw new Error('Premiere 没完成覆盖编辑（音轨可能被锁定）');
      },progress);

      stage='核对落轨及裁短';
      const placed=await recoverObject(stage,async()=>{
        const hit=await confirmPlaced();
        if (hit.end<=item.end+.005) return hit;
        const trimmed=await transact(hit.project,transaction=>{
          transaction.addAction(hit.clip.createSetEndAction(ppro.TickTime.createWithSeconds(item.end)));
        },'裁短本段本地配乐');
        if (!trimmed) throw new Error('音乐已写入但裁短失败，请检查时间线。');
        return confirmPlaced();
      },progress);
      if (!Number.isFinite(placed.end) || placed.end <= item.seconds || placed.end > item.end + 0.05)
        throw new Error('音乐已写入但结束时间异常，请检查时间线。');
      const after=await recoverObject('复核其他片段',marks,progress);
      const changed=changedMarks(before,after,beside);
      if (changed) throw new Error(damageText(changed));
      done.push({path:item.path,seconds:placed.start,end:placed.end,short:placed.end<item.end-.05});
    } catch (error) {
      failed.push({path:item.path,seconds:item.seconds,message:stage+' · '+error.message,...(error.useCut && !submitted?{useCut:true}:{}),...(submitted?{written:true}:{})});
      break;
    }
  }
  return { bin: imported.bin, placed: done.length, done, failed, items: imported.items };
}

// 老版本 PR 不能从面板拖歌，用这个代替：把原曲放到播放头。只在目标时间段是空的时候写入，不覆盖任何素材。
function placeAtPlayhead(ppro, index, path, length, label) {
  return withSource(path, () => putAtPlayhead(ppro, index, path, length, label));
}
async function putAtPlayhead(ppro, index, path, length, label) {
  const target = mediaPath(path);
  const span_ = Number.isFinite(length) && length > 0 ? length + .5 : Infinity; // 不知道多长就要求后面全空
  async function look(expected) {
    const now = await matchingSequence(ppro, expected, true);
    if (!Number.isInteger(index) || index < 0 || index >= await now.sequence.getAudioTrackCount()) throw new Error('请重新选择音乐轨。');
    const track = await now.sequence.getAudioTrack(index);
    const name = await trackName(track);
    if (label && (name ? `${name}（A${index + 1}）` : `A${index + 1}`) !== label) throw new Error('音乐轨已变化，请刷新后重新选择。');
    return { ...now, items: await trackItems(ppro, track) };
  }
  async function requireFree(items, at) {
    for (const item of [...items.clips, ...items.transitions]) {
      const [start, end] = await span(item);
      if (!(end <= at + .005 || start >= at + span_)) throw flagged('播放头后面这段已有素材，放不下整首。请移动播放头或换一条轨。', { full: true });
    }
  }
  const first = await recoverObject('检查音乐轨', () => look());
  if (typeof first.sequence.getPlayerPosition !== 'function') throw new Error('这个版本的 PR 读不到播放头，请从「04 音乐」素材箱拖到时间线。');
  const at = (await first.sequence.getPlayerPosition()).seconds;
  if (!Number.isFinite(at) || at < 0) throw new Error('没有读到播放头位置，请点一下时间线再试。');
  await requireFree(first.items, at);
  const home = guidOf(first);
  if (stuckSources.has(target)) throw new Error('这首素材的入出点上次没能还原，请先在项目面板双击它，清除入点和出点。');
  const names = await ensureBins(ppro, [musicBin, binName(first.name)], home);
  await recoverObject('导入素材箱', () => importToEpisode(ppro, [path], first.name, names, first));
  const before = await recoverObject('核对其他片段', async () => trackMarks(ppro, await (await matchingSequence(ppro, first, true)).sequence.getAudioTrack(index)));
  let submitted = false;
  await recoverObject('写入时间线', async () => {
    if (submitted) return;
    const bin = await resolveBin(ppro, names, home);
    const item = bin && await findInBin(ppro, bin, target);
    if (!item) throw new Error('音频已导入但没找到，请在「04 音乐」素材箱里手动拖。');
    const now = await look(first);
    await requireFree(now.items, at);
    const editor = await ppro.SequenceEditor.getEditor(now.sequence);
    const ok = await transact(now.project, (transaction) => {
      const action = editor.createOverwriteItemAction(item, ppro.TickTime.createWithSeconds(at), -1, index);
      submitted = true;
      transaction.addAction(action);
    }, '放到播放头');
    if (!ok) throw new Error('Premiere 没有把音频放入目标轨，请检查音轨是否锁定。');
  });
  for (const ms of [0, 150, 350]) {
    if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
    const { items } = await recoverObject('核对落轨', () => look(first));
    for (const clip of items.clips) {
      if (Math.abs((await span(clip))[0] - at) < .05 && await clipPath(ppro, await clip.getProjectItem()) === target) {
        const changed = changedMarks(before, await recoverObject('复核其他片段', async () => trackMarks(ppro, await (await matchingSequence(ppro, first, true)).sequence.getAudioTrack(index))));
        if (changed) throw flagged(damageText(changed), { halt: true, written: true });
        return { at, bin: names.at(-1) ?? '根目录' };
      }
    }
  }
  throw new Error('PR 还没确认写入，请检查目标轨，不要重复点。');
}

// 放整首歌里的一段 [from, to]：素材仍是整首，前后都能拉长。
// opt = { index, label, path, from, to, total, swap }。swap = { at, end, path }：换掉刚拖上去的那段切好的文件，不给就放到播放头。
// 官方没写「覆盖编辑」是否遵守素材入出点，所以每次都要求后面空得下整首；放完读回核对，不靠以前的结果放行。
// 还没写就放不了抛 useCut；PR 没按入出点放抛 ignored。返回的 verified 为假表示 PR 没给出素材入点，没法确认是不是这一段。
function placeRange(ppro, options) {
  return withSource(options.path, () => putRangeOnTrack(ppro, options));
}
async function putRangeOnTrack(ppro, { index, label, path, from, to, total, swap }) {
  const target = mediaPath(path), length = to - from;
  if (!(from >= 0 && length > 0 && total >= to - .05)) throw new Error('选段时间不对，请重新打 I/O 点。');
  async function look(expected) {
    const now = await matchingSequence(ppro, expected, true);
    if (!Number.isInteger(index) || index < 0 || index >= await now.sequence.getAudioTrackCount()) throw new Error('请重新选择音乐轨。');
    const track = await now.sequence.getAudioTrack(index), name = await trackName(track);
    if (label && (name ? `${name}（A${index + 1}）` : `A${index + 1}`) !== label) throw new Error('音乐轨已变化，请刷新后重新选择。');
    return { ...now, track, items: await trackItems(ppro, track) };
  }
  const isSwap = (path, start, end) => Boolean(swap) && path === mediaPath(swap.path) && near(start, swap.at, EDGE) && near(end, swap.end, EDGE);
  async function requireFree(items, at) {
    let old = 0, full, tight;
    for (const item of items.clips) {
      const [start, end] = await span(item);
      if (swap && isSwap(await clipPath(ppro, await item.getProjectItem()), start, end)) { old++; continue; }
      if (clashes(start, end, at, at + length)) full = true; else if (clashes(start, end, at, at + total + .5)) tight = true;
    }
    for (const item of items.transitions) {
      const [start, end] = await span(item);
      if (clashes(start, end, at, at + length)) full = true; else if (clashes(start, end, at, at + total + .5)) tight = true;
    }
    if (swap && old !== 1) throw flagged('刚拖上去的选段已经动过，没有替换。', { moved: true });
    if (full) throw flagged('播放头后面这段已有素材，放不下选段。请移动播放头或换一条轨。', { full: true });
    if (tight) throw flagged('后面离得太近，先用切好的选段。', { useCut: true });
  }
  const first = await recoverObject('检查音乐轨', () => look()), home = guidOf(first);
  if (swap?.id && swap.id !== first.id) throw flagged('当前序列已变化，没有替换。', { moved: true });
  if (!swap && typeof first.sequence.getPlayerPosition !== 'function') throw new Error('这个版本的 PR 读不到播放头，请从「04 音乐」素材箱拖到时间线。');
  const at = swap ? swap.at : (await first.sequence.getPlayerPosition()).seconds;
  if (!Number.isFinite(at) || at < 0) throw new Error('没有读到播放头位置，请点一下时间线再试。');
  await requireFree(first.items, at);
  const names = await ensureBins(ppro, [musicBin, binName(first.name)], home);
  await recoverObject('导入素材箱', () => importToEpisode(ppro, [path], first.name, names, undefined, home));
  const { source, use } = sourcePoints(ppro, names, target, home);
  const marks = () => recoverObject('核对其他片段', async () => trackMarks(ppro, (await look(first)).track));
  const before = (await marks()).filter((item) => !isSwap(item.path, item.start, item.end));
  const restore = await use(from, to, total);
  let submitted = false, failure, stuck;
  try {
    await recoverObject('写入时间线', async () => {
      if (submitted) return;
      const { item } = await source();
      const fresh = await look(first);
      await requireFree(fresh.items, at);
      const editor = await ppro.SequenceEditor.getEditor(fresh.sequence);
      const ok = await transact(fresh.project, (transaction) => {
        const action = editor.createOverwriteItemAction(item, ppro.TickTime.createWithSeconds(at), -1, index);
        submitted = true;
        transaction.addAction(action);
      }, '放入选段');
      if (!ok) throw new Error('Premiere 没有把音频放入目标轨，请检查音轨是否锁定。');
    });
  } catch (error) { failure = error; } finally {
    try { await restore(); } catch (error) { stuck = error; }
  }
  if (failure) throw stuck ? flagged(`${failure.message} ${stuck.message}`, { halt: true, written: submitted }) : submitted ? flagged(failure.message, { written: true }) : failure;
  let placed;
  for (const ms of [0, 150, 350]) {
    if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
    placed = await recoverObject('核对落轨', async () => {
      for (const clip of (await look(first)).items.clips) {
        const [start, end] = await span(clip);
        if (!near(start, at) || await clipPath(ppro, await clip.getProjectItem()) !== target) continue;
        return { at, end, head: typeof clip.getInPoint === 'function' ? (await clip.getInPoint())?.seconds : undefined };
      }
    });
    if (placed) break;
  }
  if (!placed) throw flagged('PR 还没确认写入，请检查目标轨，不要重复点。' + (stuck ? ' ' + stuck.message : ''), { written: true, halt: true });
  const changed = changedMarks(before, await marks());
  if (changed) throw flagged(damageText(changed), { written: true, halt: true });
  const verified = Number.isFinite(placed.head);
  if (!near(placed.end - at, length, .1) || (verified && !near(placed.head, from, .1)))
    throw flagged('PR 没有按选段放，放进去的是整首。请在 PR 里撤销，再点一次会改用切好的选段。' + (stuck ? ' ' + stuck.message : ''), { ignored: true, written: true, halt: Boolean(stuck) });
  if (stuck) throw flagged('选段已放好，但' + stuck.message, { written: true, halt: true });
  return { at, end: placed.end, verified };
}

// 时间线上用到这个文件的全部片段：{ id, clips: [{ index, label, at, end, from, altered }] }。id 是序列编号
async function clipsOnTimeline(ppro, path) {
  const { sequence, id } = await readSequence(ppro);
  const target = mediaPath(path), file = target.split('/').pop(), stem = file.replace(/\.[^.]+$/, ''), clips = [];
  const ask = async (clip, name) => { try { return typeof clip[name] === 'function' ? await clip[name]() : undefined; } catch { return undefined; } };
  for (let index = 0; index < await sequence.getAudioTrackCount(); index++) {
    const track = await sequence.getAudioTrack(index);
    for (const clip of await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) {
      // 先比名字，对不上的不再读路径
      const item = await clip.getProjectItem();
      if (item?.name && ![file, stem].includes(String(item.name).toLowerCase().split(/[\\/]/).pop())) continue;
      if (await clipPath(ppro, item) !== target) continue;
      const [at, end] = await span(clip), name = await trackName(track), speed = await ask(clip, 'getSpeed');
      if (!Number.isFinite(at) || !Number.isFinite(end)) throw new Error('读不到片段的时间。');
      clips.push({ index, at, end, path, id, from: (await ask(clip, 'getInPoint'))?.seconds,
        altered: (typeof speed === 'number' && !near(Math.abs(speed), 1, .001) && !near(Math.abs(speed), 100, .1)) || await ask(clip, 'isDisabled') === true || await ask(clip, 'isSpeedReversed') === true,
        label: name ? `${name}（A${index + 1}）` : `A${index + 1}` });
    }
  }
  return { id, clips };
}

// 音效、对白等轨道不看；其余轨道里挑音乐
const musicTrack = /^(mx|bgm|music)([^a-z]|$)|音乐|配乐/i;
const otherTrack = /^(dx|dia|sfx|fx|vo|amb)([^a-z]|$)|对白|旁白|音效|环境/i;
// 面板下载或处理过的 Suno 文件：「歌名 (编号).wav」「MX-Suno-….wav」
const sunoFile = /\([0-9a-z_-]{8}\)\.[a-z0-9]+$|^MX-Suno-/i;

async function binPaths(ppro, folder, found = new Set(), depth = 0) {
  for (const item of folder ? await folder.getItems() : []) {
    const sub = ppro.FolderItem?.cast ? ppro.FolderItem.cast(item) : item;
    if (sub && typeof sub.getItems === 'function') { if (depth < 4) await binPaths(ppro, sub, found, depth + 1); continue; }
    const path = await clipPath(ppro, item);
    if (path) found.add(path);
  }
  return found;
}

// 当前序列各音轨的片段数，用来便宜地判断时间线有没有变
async function timelineMark(ppro) {
  const { sequence, id } = await readSequence(ppro);
  const counts = [];
  for (let index = 0; index < await sequence.getAudioTrackCount(); index++) {
    counts.push((await (await sequence.getAudioTrack(index)).getTrackItems(ppro.Constants.TrackItemType.CLIP, false)).length);
  }
  return `${id}:${counts.join(',')}`;
}

// 当前序列里的音乐文件：音乐轨（MX / BGM / 音乐 / 配乐）上的音频全算；
// 其他轨只认「04 音乐」素材箱里的和 Suno 文件，免得把对白、音效收进来。返回原始路径，去重
async function timelineMusic(ppro) {
  const { sequence } = await readSequence(ppro);
  const found = new Map();
  let bin;
  for (let index = 0; index < await sequence.getAudioTrackCount(); index++) {
    const track = await sequence.getAudioTrack(index);
    const name = await trackName(track);
    if (otherTrack.test(name)) continue;
    const isMusic = musicTrack.test(name);
    for (const item of await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) {
      let path = '';
      try { path = await ppro.ClipProjectItem.cast(await item.getProjectItem())?.getMediaFilePath() || ''; } catch { /* 合成等没有文件的片段 */ }
      const key = mediaPath(path);
      if (!/\.(mp3|wav|m4a|aac|aiff?|flac|ogg|wma)$/.test(key) || found.has(key)) continue;
      if (!isMusic && !sunoFile.test(path.split(/[\\/]/).pop())) {
        bin ??= await binPaths(ppro, await resolveBin(ppro, [musicBin]));
        if (!bin.has(key)) continue;
      }
      found.set(key, path);
    }
  }
  return [...found.values()];
}

module.exports = { checkMusicSlot, readCut, timelineMark, timelineMusic, readSequence, tracks, pickMusicTrack, putScore, exportPreview, playScore, importToEpisode, placeOnTrack, placeSegments, placeAtPlayhead, placeRange, clipsOnTimeline, binName };
