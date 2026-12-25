// Suno 官方 MCP：JSON-RPC + 常用工具。登录在曲库后台（ax-library-rs/src/suno.rs）做，请求经后台转发，面板不碰令牌。
'use strict';
const { hasVoice } = require('./musicSkill.js');
const { SunoError, hostOf, sleep } = require('./util.js');

const RESOURCE = 'https://api.suno.com/mcp';
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const DOWNLOAD_HOSTS = ['suno.com', 'suno.ai', 'amazonaws.com', 'cloudfront.net', 'storage.googleapis.com'];

// 登录状态由曲库后台说了算。backend() 返回当前的 LibraryClient（后台地址可能在设置里改）
class BackendAuth {
  constructor(backend) {
    this.backend = backend;
    this.where = '请到曲库后台的「Suno 桥接」页重新登录。';
  }

  // { online, connected }：旧版后台没有这个接口，按没打开处理
  async status() {
    const data = await this.backend().suno();
    return { online: Boolean(data), connected: Boolean(data?.connected) };
  }

  async connected() { return (await this.status()).connected; }

  // 后台凭这个头认出是面板在调，别的网页带不了
  async headers() { return { 'X-AX-Panel': '1' }; }

  endpoint() { return `${this.backend().base}/suno/mcp`; }
}

function lastMessage(text, id, label = 'Suno') {
  if (!text.includes('data:')) return JSON.parse(text);
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
    if (!data) continue;
    const message = JSON.parse(data);
    if (message.id === id) return message;
  }
  throw new SunoError(`${label} 没有返回本次操作的结果。`);
}

// resource / label 可换：苏诺之音（lib/sunocn.js）复用同一套 Streamable HTTP JSON-RPC
class SunoMcp {
  constructor({ fetch: fetcher, auth, resource = RESOURCE, label = 'Suno', handshake = true }) {
    this.fetch = fetcher;
    this.handshake = handshake;   // false：无状态网关，直接 tools/call
    this.auth = auth;
    this.resource = resource;
    this.label = label;
    this.nextId = 0;
  }

  reset() { this.session = null; this.version = null; this.starting = null; }

  async rpc(method, params, notify = false) {
    const login = this.auth.headers ? await this.auth.headers() : { Authorization: `Bearer ${await this.auth.accessToken()}` };
    const headers = { ...login, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
    if (this.session) headers['MCP-Session-Id'] = this.session;
    if (this.version) headers['MCP-Protocol-Version'] = this.version;
    const id = notify ? undefined : ++this.nextId;
    const response = await this.fetch(this.auth.endpoint ? this.auth.endpoint() : this.resource, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method, params, id }) });
    if (!response.ok) {
      if (response.status === 401 || response.status === 404) this.reset();
      // 后台自己的报错（没登录、连不上 Suno）带有具体原因
      let reason = '';
      if (this.auth.endpoint) { try { const data = JSON.parse(await response.text()); if (data.ok === false && typeof data.error === 'string') reason = data.error; } catch { /* 用下面的通用说法 */ } }
      if (reason) throw new SunoError(reason, { status: response.status });
      throw new SunoError(response.status === 401 ? `${this.label} 授权失效，${this.auth.where ?? '请在设置里重新连接。'}` : `${this.label} 返回 HTTP ${response.status}。`, { status: response.status });
    }
    if (method === 'initialize') this.session = response.headers.get('mcp-session-id');
    const text = await response.text();
    if (notify) return null;
    const message = lastMessage(text, id, this.label);
    if (message.error) throw new SunoError(`${this.label} 拒绝请求：${message.error.message ?? message.error.code}`);
    return message.result;
  }

  ready() {
    if (!this.handshake) return Promise.resolve();
    this.starting = this.starting || (async () => {
      const hello = await this.rpc('initialize', { protocolVersion: PROTOCOLS[0], capabilities: {}, clientInfo: { name: 'ax-suno-premiere', version: '1.0.0' } });
      if (!PROTOCOLS.includes(hello.protocolVersion)) throw new SunoError(`${this.label} 协议版本已更新，插件需要升级。`);
      this.version = hello.protocolVersion;
      await this.rpc('notifications/initialized', undefined, true);
    })().catch((error) => { this.reset(); throw error; });
    return this.starting;
  }

  // 只读：列出服务端提供的全部工具（名字、说明、参数名），不扣积分
  async listTools() {
    await this.ready();
    const tools = [];
    let cursor;
    for (let page = 0; page < 10; page++) {
      const result = await this.rpc('tools/list', cursor ? { cursor } : {});
      for (const tool of Array.isArray(result?.tools) ? result.tools : []) {
        tools.push({ name: String(tool.name ?? ''), description: String(tool.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
          params: Object.keys(tool.inputSchema?.properties ?? {}), required: tool.inputSchema?.required ?? [] });
      }
      cursor = result?.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  async call(name, args) {
    await this.ready();
    const result = await this.rpc('tools/call', { name, arguments: args });
    let data = result.structuredContent;
    if (!data || typeof data !== 'object' || !Object.keys(data).length) {
      data = {};
      for (const part of result.content ?? []) {
        if (part.type !== 'text') continue;
        try { const parsed = JSON.parse(part.text); if (parsed && typeof parsed === 'object') { data = parsed; break; } } catch { /* 给人看的说明文字 */ }
      }
    }
    if (result.isError && !data.reason && !data.status && !data.code && !data.error) {
      const note = (result.content ?? []).find((part) => part.type === 'text')?.text ?? '';
      throw new SunoError(`${this.label} 拒绝了本次操作。${note.slice(0, 160)}`);
    }
    if (result.isError) data.isError = true;
    return data;
  }
}

const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(id);
const song = (item) => ({
  id: item.id, status: item.status, created: item.created_at, page: item.song_url,
  style: typeof item.metadata?.style === 'string' ? item.metadata.style.slice(0, 160) : '',
  prompt: typeof item.metadata?.style === 'string' ? item.metadata.style.trim().slice(0, 3000) : '',
  title: typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 120) : item.id,
  duration: typeof item.duration === 'number' ? item.duration : item.metadata?.duration,
});

class Suno {
  constructor({ fetch: fetcher, backend }) {
    this.fetch = fetcher;
    this.auth = new BackendAuth(backend);
    this.mcp = new SunoMcp({ fetch: fetcher, auth: this.auth });
    this.previewUrls = new Map();
    this.retryDelay = 1200;
  }

  async usage() {
    const data = await this.mcp.call('account-usage', {});
    const account = data.suno_account ?? {};
    return { plan: account.plan?.name, credits: account.credits_remaining, monthly: account.monthly_limit };
  }

  // 默认纯音乐，提示词明确要无词吟唱时才放开；一次 2 个版本，扣积分
  async generate({ prompt, duration, key }) {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 3000) throw new SunoError('提示词需要 1–3000 字符。');
    const result = await this.mcp.call('audio-create', {
      description: prompt.trim(), instrumental: !hasVoice(prompt), duration: Math.min(360, Math.max(15, Math.ceil(duration) + 3)),
      duration_strict: false, idempotency_key: key,
    });
    if (result.reason || result.error) throw new SunoError('Suno 拒绝生成，请检查账户积分和提示词。');
    const ids = (Array.isArray(result.clip_ids) ? result.clip_ids : [result.clip_id ?? result.id]).filter(validId);
    if (!ids.length) throw new SunoError('Suno 未返回版本 ID。');
    return [...new Set(ids)];
  }

  async wait(ids) {
    const data = await this.mcp.call('audio-wait', { ids, until: 'complete' });
    const clips = Array.isArray(data.clips) ? data.clips : [data];
    for (const clip of clips) if (ids.includes(clip.id)) this.rememberPreview(clip);
    return clips.filter((clip) => ids.includes(clip.id)).map((clip) => ({
      ...song(clip),
      completed: clip.status === 'complete' || clip.status === 'completed',
      failed: clip.status === 'error' || clip.status === 'failed' || Boolean(clip.error),
    }));
  }

  async listSongs({ source = 'recent', query, id, limit = 20 }) {
    const wanted = Math.max(1, Math.min(100, Math.floor(limit)));
    const songs = [];
    let cursor;
    for (let page = 0; page < 10 && songs.length < wanted; page++) {
      const paging = { limit: Math.min(50, wanted - songs.length), ...(cursor ? { cursor } : {}) };
      const [tool, args] = {
        recent: ['library-list', paging],
        search: ['library-search', { ...paging, query }],
        playlist: ['playlists-list-clips', { ...paging, id }],
      }[source] ?? [];
      if (!tool) throw new SunoError('不认识的来源。');
      const result = await this.mcp.call(tool, args);
      for (const item of Array.isArray(result.items) ? result.items : []) if (validId(item?.id) && item.status === 'complete') songs.push(song(item));
      cursor = result.next_cursor;
      if (!cursor) break;
    }
    return songs.slice(0, wanted);
  }

  // 临时播放地址只留在内存，不能写到剧集记录。
  rememberPreview(item) {
    const url = [item.preview_url, item.audio_url, item.stream_url, item.media?.audio_url, item.metadata?.audio_url, item.audio?.url, ...(Array.isArray(item.media) ? item.media.map(m => m?.audio_url || m?.url) : [])].find(value =>
      typeof value === 'string' && /^(?:[a-z0-9-]+\.)*suno\.(ai|com)$/i.test(hostOf(value) || ''));
    if (url) this.previewUrls.set(item.id, url);
  }

  async preview(id) {
    if (!validId(id)) throw new SunoError('歌曲编号无效。');
    const failures = [];
    const read = async url => {
      try {
      const data = await this.bytes(url);
      const tag = String.fromCharCode(...data.slice(0, 3));
      if (data.length < 128 || !(String.fromCharCode(...data.slice(4,8)) === 'ftyp' || tag === 'ID3' || (data[0] === 255 && (data[1] & 224) === 224))) {
        throw new SunoError('试听音频格式不可用。');
      }
      return data;
      } catch (error) {
        failures.push(String(error.message).match(/HTTP \d{3}/)?.[0] || (error instanceof SunoError ? '媒体格式不支持' : '媒体请求失败'));
        throw error;
      }
    };
    const cached = this.previewUrls.get(id);
    if (cached) {
      try { return await read(cached); } catch { this.previewUrls.delete(id); }
    }
    try {
      const item = await this.mcp.call('audio-retrieve', { id });
      if (item?.id !== id) throw new Error();
      this.rememberPreview(item);
    } catch { throw new SunoError('暂时无法获取试听信息，请检查 Suno 连接后点 ▶ 重试。'); }
    const url = this.previewUrls.get(id);
    if (url && url !== cached) {
      try { return await read(url); } catch { this.previewUrls.delete(id); }
    }
    // 只为已经由当前账户查询到的歌曲尝试普通播放器 MP3，不请求正式下载。
    if (/^[a-f0-9-]{36}$/i.test(id)) {
      try { return await read(`https://cdn1.suno.ai/${id}.mp3`); } catch { /* 等待音频就绪 */ }
    }
    const reason = [...new Set(failures)].join('、') || '歌曲没有返回播放地址';
    throw new SunoError(`试听未就绪（${reason}），点 ▶ 重试，无需重新生成。`);
  }

  async songById(id) {
    const item = await this.mcp.call('audio-retrieve', { id });
    if (!validId(item?.id)) throw new SunoError(`Suno 里找不到 ${id}。`);
    return song(item);
  }

  // 只问一次 Suno 这首能否直接下载（confirm:false，不会扣任何额度）
  async probe(id, format = 'mp3') {
    const result = await this.mcp.call('audio-download', { id, format, confirm: false });
    if (result.status === 'requires_credit' || result.reason === 'requires_credit') return { free: false };
    return { free: Boolean(result.url), url: result.url, processing: !result.url };
  }

  // 下载一首：mp3 或 wav，返回 Uint8Array。confirm:false 不扣额度。
  // Suno 对「要额度的歌」和「还没备好的歌」都可能只回 processing，不会给 url。
  // 与其傻等（旧版内部 5 次 × 2s，批量外层再 3 轮 ≈ 30s），这里最多试 2 次，
  // 仍拿不到就当「需要网页下载」处理，交给调用方开网页 + startWatch 自动导入。
  async download(id, format = 'wav') {
    let result = await this.mcp.call('audio-download', { id, format, confirm: false });
    for (let retry = 0; !result.url && retry < 2 && result.status !== 'requires_credit' && result.reason !== 'requires_credit'; retry++) {
      await sleep(this.retryDelay);
      result = await this.mcp.call('audio-download', { id, format, confirm: false });
    }
    // requires_credit、processing、以及任何拿不到 url 的情况，统一转网页下载兜底。
    if (!result.url) throw new SunoError('这首需要到 Suno 网页下载，插件会自动导入。', { code: 'download_credit' });
    return this.bytes(result.url);
  }

  async bytes(address) {
    const host = hostOf(address);
    if (!host || !DOWNLOAD_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
      throw new SunoError('Suno 返回了未能验证的下载地址。');
    }
    const response = await this.fetch(address);
    if (!response.ok) throw new SunoError(`下载失败（HTTP ${response.status}）。`);
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.length > 150 * 1024 * 1024) throw new SunoError('文件超过 150 MB。');
    return data;
  }
}

module.exports = { Suno, SunoMcp, PROTOCOLS };
