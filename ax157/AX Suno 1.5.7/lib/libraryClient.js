// 本地音乐库后台客户端：Premiere 面板通过它读 library_server.py 的分类结果和剧情匹配。
// 纯逻辑 + 注入 fetch；后台没启动时返回 null，由面板回退到本机扫描。
'use strict';

const DEFAULT_BASE = 'http://127.0.0.1:17881';
// 探测后台的超时：端口没被拒绝却一直不回（防火墙、代理）时，不让面板卡住
const HEALTH_TIMEOUT_MS = 1500;
// 每个请求都有上限，而且算到正文读完为止：只等到响应头的话，正文卡住面板会一直转
const READ_MS = 30_000, POST_MS = 60_000, FILE_MS = 5 * 60_000, SCAN_MS = 30 * 60_000;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('后台响应超时')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

class LibraryClient {
  constructor({ fetch: fetcher, base } = {}) {
    this.fetch = fetcher || ((...args) => fetch(...args));
    this.base = (base || DEFAULT_BASE).replace(/\/+$/, '');
  }

  // 发请求并读完正文。超时就取消（UXP 没有 AbortController 时只是不再等），迟到的结果不再理会
  async _send(path, options, timeoutMs, read) {
    const stop = typeof AbortController === 'function' ? new AbortController() : null;
    const work = (async () => {
      const response = await this.fetch(this.base + path, stop ? { ...options, signal: stop.signal } : options);
      return read(response);
    })();
    try { return await withTimeout(work, timeoutMs); } catch (error) {
      work.catch(() => {});
      if (error.message === '后台响应超时') { try { stop?.abort(); } catch { /* 已经结束 */ } }
      throw error;
    }
  }

  async _get(path, timeoutMs = READ_MS) {
    return this._send(path, { headers: { 'X-AX-Panel': '1' } }, timeoutMs, async (response) => {
      if (!response || !response.ok) return null;
      const text = await response.text();
      try { return JSON.parse(text); } catch { return null; }
    });
  }

  async _post(path, body, extra, timeoutMs = POST_MS) {
    const options = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AX-Panel': '1', ...extra },
      body: JSON.stringify(body ?? {}),
    };
    return this._send(path, options, timeoutMs, async (response) => {
      let data = null;
      try { data = JSON.parse(await response.text()); } catch { data = null; }
      if (!response || !response.ok || (data && data.ok === false)) {
        throw new Error(data?.error ? String(data.error) : `后台返回 HTTP ${response?.status ?? '无响应'}`);
      }
      return data ?? {};
    });
  }

  // 在线返回 { tracks, root, port }，离线返回 null（不抛错）
  // 几处同时来问时合成一次请求
  health() {
    this.checking ??= this._get('/health', HEALTH_TIMEOUT_MS).then((data) => (data && data.ok ? data : null), () => null)
      .finally(() => { this.checking = undefined; });
    return this.checking;
  }

  // Suno 登录状态 { connected, waiting }；后台没开或版本太旧返回 null
  async suno() {
    try { return await this._get('/suno', HEALTH_TIMEOUT_MS); } catch { return null; }
  }

  // 剧情分析用的模型状态 { ready, label, message }；后台没开或版本太旧返回 null
  async llm() {
    try { const status = await this._get('/llm', 5000); return status?.message ? status : null; } catch { return null; }
  }

  // 让后台去问模型，返回正文
  async ask(messages, temperature, { wait = 1000 } = {}) {
    const panel = { 'X-AX-Panel': '1' };
    const { id } = await this._post('/llm/ask', { messages, temperature }, panel);
    for (const end = Date.now() + 8 * 60_000; Date.now() < end;) {
      const reply = await this._post('/llm/result', { id }, panel);
      if (reply.done) return reply.content;
      await new Promise((done) => setTimeout(done, wait));
    }
    throw new Error('模型太久没有回复，请再试一次。');
  }

  // 下载登录到期时让后台换新；登录窗口没开会自动打开
  async renewLogin() { return this._post('/bridge/renew', { open: true }, { 'X-AX-Panel': '1' }, 3 * 60_000); }

  // Suno 歌曲的类型和提示词；后台没开返回 null
  async songs() {
    try { return (await this._get('/songs', HEALTH_TIMEOUT_MS))?.songs ?? null; } catch { return null; }
  }

  // songs: [{ id, title, prompt, type? }] → 分好类型的同一批歌
  async saveSongs(songs) { return (await this._post('/songs', { songs })).songs ?? []; }

  async dropPrompt(id) { return this._post('/songs/drop-prompt', { id }); }

  // 下好的文件如果在曲库文件夹里，直接带标签入库
  async addSongFile(path) { return Boolean((await this._post('/songs/file', { path })).added); }

  // 时间线上的音乐入库并分类。items: [{ path, id? }] → { added:[{name,tags}], updated }
  async addTimeline(items) { return this._post('/timeline', { items }, { 'X-AX-Panel': '1' }, FILE_MS); }

  // 让后台读剧本文件的正文 { name, text }（Word / PDF / Final Draft / 文本）
  // ScriptSync 对好的台词时间；没有记录、后台太旧或没开都返回 null
  async speech(project, sequence) {
    try { return await this._post('/speech', { project, sequence }, { 'X-AX-Panel': '1' }); } catch { return null; }
  }

  async readScript(path) {
    try { return await this._post('/script', { path }, { 'X-AX-Panel': '1' }, 2 * 60_000); } catch (error) {
      if (/没有这个接口/.test(error.message)) throw new Error('后台版本太旧，请换成新包里的 AX曲库后台.exe。');
      throw error;
    }
  }

  // 后台放声音：action 是 play / pause / stop / status / peaks
  async player(action, more) {
    try { return await this._post('/player', { action, ...more }, { 'X-AX-Panel': '1' }, action === 'peaks' ? 60_000 : 12_000); } catch (error) {
      if (/没有这个接口/.test(error.message)) throw new Error('后台版本太旧，放不了声音，请换成新包里的 AX曲库后台.exe。');
      throw error;
    }
  }

  // 换成更新文件夹里的配套后台。后台自己校验、试运行、替换，失败会换回旧版
  async update(path) {
    try { return await this._post('/update', { path }, { 'X-AX-Panel': '1' }, 120000); } catch (error) {
      if (/没有这个接口/.test(error.message)) throw new Error('现在的后台太旧，不能自动更新。请用安装包（Install-Windows.cmd）装一次，以后就能在这里更新。');
      throw error;
    }
  }

  // 歌曲下载的保存位置和格式，在后台「设置与日志」里改。后台没开或太旧返回 null
  async music() {
    try { const set = await this._get('/music', HEALTH_TIMEOUT_MS); return set?.ok ? set : null; } catch { return null; }
  }

  // 把面板里以前选过的位置交给后台；后台已经设过就不动
  async adoptMusic(folder, format) { return this._post('/music', { action: 'adopt', folder, format }); }

  // 让后台窗口打开到设置页
  // 面板没有剪贴板权限，由后台写入
  async copy(text) { return this._post('/copy', { text }, null, 5000); }
  async openSettings() { return this._post('/show', { view: 'settings' }, null, 5000); }

  // 后台读写的保存位置，用法和 Premiere 自己的文件夹对象一样（只含面板用到的几样）
  musicDir(dir) {
    const client = this;
    const url = (name) => `/music/file?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}`;
    const ask = (body) => client._post('/music', { dir, ...body }, null, 15000);
    const entry = ({ name, path, size, modified }) => ({
      name, nativePath: path, isFile: true, isFolder: false,
      async getMetadata() { const now = await ask({ action: 'stat', name }); return { size: now.size ?? size, dateModified: now.modified ?? modified }; },
      async read() {
        return client._send(url(name), { headers: { 'X-AX-Panel': '1' } }, FILE_MS, async (response) => {
          if (!response.ok) throw new Error(`读不到「${name}」，请检查后台里的保存位置。`);
          return response.arrayBuffer();
        });
      },
      async write(bytes) {
        const options = { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-AX-Panel': '1' }, body: bytes };
        return client._send(url(name), options, FILE_MS, async (response) => {
          let data = null;
          try { data = JSON.parse(await response.text()); } catch { /* 按失败处理 */ }
          if (!response.ok || !data?.ok || data.size !== bytes.byteLength) throw new Error(data?.error || `「${name}」没有存完整，请再试一次。`);
        });
      },
      async moveTo(_folder, { newName }) { await ask({ action: 'rename', name, to: newName }); },
    });
    return {
      remote: true, nativePath: dir, isFolder: true,
      async getEntry(name) { return entry(await ask({ action: 'stat', name })); },
      async getEntries() { return (await ask({ action: 'list' })).files.map(entry); },
      // 大 WAV 由后台处理，面板不用把整首读进来。kind：conform 配乐 / cut 选段 / decode MP3 转 WAV
      async wavInfo(name) { return ask({ action: 'wav-info', name }); },
      async render(kind, name, more) { return client._post('/music', { dir, action: kind, name, ...more }, null, 3 * 60_000); },
      async createFile(name) { return entry({ name, path: (await ask({ action: 'path', name })).path }); },
    };
  }

  async stats() {
    try { return await this._get('/stats'); } catch { return null; }
  }

  async scan(root, { llm = false } = {}) {
    return this._post('/scan', { root, llm }, null, SCAN_MS);
  }

  async tracks({ q = '', tag = '', limit = 2000 } = {}) {
    const query = new URLSearchParams({ q, tag, limit: String(limit) });
    const data = await this._get(`/tracks?${query.toString()}`);
    return data?.tracks ?? [];
  }

  async setTags(path, tags) {
    return this._post('/track', { path, tags });
  }

  async tagAll() {
    return this._post('/tag', {}, null, SCAN_MS);
  }

  // cues: [{ time, text, kind }] → [{ time, path, name, stem, labels, score, reasons, weak }]
  // exclude: 已被「换一首」排除的曲目路径
  // tags: 只在带这些标签的曲目里挑，空数组 = 不限
  async match({ cues, duration, reuse = false, exclude = [], tags = [] }) {
    return this._post('/match', { cues, duration, reuse, exclude, tags }, null, 2 * 60_000);
  }

  async exportAll() {
    try { return await this._get('/export'); } catch { return null; }
  }
}

module.exports = { LibraryClient, DEFAULT_BASE, HEALTH_TIMEOUT_MS };
