// Suno 官方 MCP：OAuth（注册 + PKCE + 刷新令牌）+ JSON-RPC + 常用工具。纯 fetch，Premiere UXP 和 Node 都能跑。
'use strict';
const { SunoError, randomBytes, base64url, sha256, formEncode, queryOf, hostOf, sleep } = require('./util.js');

const RESOURCE = 'https://api.suno.com/mcp';
const SCOPES = ['api:v0', 'credits:spend', 'download', 'library:read', 'library:search', 'library:write', 'offline_access', 'profile:read'];
// 浏览器授权后会跳到这个地址；本机没有服务在听，页面打不开是正常的，用户把地址栏整段复制回面板即可。
const REDIRECT = 'http://127.0.0.1:47399/suno-callback';
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const DOWNLOAD_HOSTS = ['suno.com', 'suno.ai', 'amazonaws.com', 'cloudfront.net', 'storage.googleapis.com'];
const isSuno = (address) => { const host = hostOf(address); return Boolean(host && (host === 'suno.com' || host.endsWith('.suno.com'))); };

async function getJson(fetcher, url, options) {
  const response = await fetcher(url, options);
  const text = await response.text();
  if (!response.ok) throw new SunoError(`Suno 授权服务返回 HTTP ${response.status}。`, { status: response.status });
  try { return JSON.parse(text); } catch { throw new SunoError('Suno 授权服务返回了无法识别的内容。'); }
}

// store: { get(key) → string|null, set(key, string), remove(key) }（UXP 里用 secureStorage）
class SunoAuth {
  constructor({ fetch: fetcher, store }) {
    this.fetch = fetcher;
    this.store = store;
    this.pending = null;
  }

  async load() {
    if (this.tokens !== undefined) return;
    try { this.tokens = JSON.parse((await this.store.get('suno-tokens')) || 'null'); } catch { this.tokens = null; }
  }

  async metadata() {
    if (this.meta) return this.meta;
    const resource = await getJson(this.fetch, 'https://api.suno.com/.well-known/oauth-protected-resource/mcp');
    const issuer = resource.authorization_servers?.[0];
    if (!issuer || !isSuno(issuer)) throw new SunoError('Suno 没有返回有效的授权服务地址。');
    const path = issuer.replace(/^https:\/\/[^/]+/, '');
    const origin = issuer.slice(0, issuer.length - path.length);
    const meta = await getJson(this.fetch, `${origin}/.well-known/oauth-authorization-server${path}`);
    for (const key of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) {
      if (!isSuno(meta[key] ?? '')) throw new SunoError('Suno 授权服务地址校验失败。');
    }
    this.meta = meta;
    return meta;
  }

  async clientId() {
    const saved = await this.store.get('suno-client');
    if (saved) return saved;
    const meta = await this.metadata();
    const registered = await getJson(this.fetch, meta.registration_endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'AX Suno for Premiere', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'], token_endpoint_auth_method: 'none', scope: SCOPES.join(' ') }),
    });
    if (!registered.client_id) throw new SunoError('Suno 未返回客户端 ID。');
    await this.store.set('suno-client', registered.client_id);
    return registered.client_id;
  }

  // 第一步：返回授权网址，交给浏览器打开
  async begin() {
    const meta = await this.metadata();
    const clientId = await this.clientId();
    const verifier = base64url(randomBytes(32));
    const state = base64url(randomBytes(24));
    this.pending = { verifier, state, clientId, expires: Date.now() + 15 * 60_000 };
    const supported = meta.scopes_supported ?? SCOPES;
    return `${meta.authorization_endpoint}?${formEncode({
      response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, resource: RESOURCE, state,
      code_challenge: base64url(sha256(verifier)), code_challenge_method: 'S256',
      scope: SCOPES.filter((scope) => supported.includes(scope)).join(' '), prompt: 'consent',
    })}`;
  }

  // 第二步：用户粘贴浏览器跳转后的整段地址
  async complete(pasted) {
    const query = queryOf(String(pasted ?? '').trim());
    const pending = this.pending;
    if (query.error) throw new SunoError('Suno 授权被取消或拒绝。');
    if (!query.code) throw new SunoError('粘贴的地址里没有授权码，请复制浏览器地址栏的完整地址（127.0.0.1 开头）。');
    if (!pending || pending.expires < Date.now() || query.state !== pending.state) {
      throw new SunoError('这条地址不属于本次授权或已过期，请重新点「打开 Suno 授权」。');
    }
    this.pending = null;
    await this.exchange({ grant_type: 'authorization_code', code: query.code, code_verifier: pending.verifier, redirect_uri: REDIRECT, client_id: pending.clientId });
  }

  async exchange(params) {
    const meta = await this.metadata();
    const result = await getJson(this.fetch, meta.token_endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formEncode({ ...params, resource: RESOURCE }),
    });
    if (!result.access_token) throw new SunoError('Suno 未返回访问令牌。');
    this.tokens = {
      access: result.access_token, refresh: result.refresh_token ?? this.tokens?.refresh,
      expires: result.expires_in > 0 ? Date.now() + result.expires_in * 1000 : Date.now() + 3600_000,
      client: params.client_id,
    };
    await this.store.set('suno-tokens', JSON.stringify(this.tokens));
  }

  async connected() {
    await this.load();
    return Boolean(this.tokens && (this.tokens.refresh || this.tokens.expires > Date.now()));
  }

  async accessToken() {
    await this.load();
    if (!this.tokens) throw new SunoError('请先在「设置」里连接 Suno。', { status: 401 });
    if (this.tokens.expires > Date.now() + 30_000) return this.tokens.access;
    if (!this.tokens.refresh) { await this.logout(); throw new SunoError('Suno 登录已过期，请重新连接。', { status: 401 }); }
    this.refreshing = this.refreshing || this.exchange({ grant_type: 'refresh_token', refresh_token: this.tokens.refresh, client_id: this.tokens.client })
      .catch(async (error) => { if (error.status === 400 || error.status === 401) await this.logout(); throw error; })
      .finally(() => { this.refreshing = null; });
    await this.refreshing;
    return this.tokens.access;
  }

  async logout() {
    this.tokens = null;
    await this.store.remove('suno-tokens');
  }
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
    const headers = { Authorization: `Bearer ${await this.auth.accessToken()}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
    if (this.session) headers['MCP-Session-Id'] = this.session;
    if (this.version) headers['MCP-Protocol-Version'] = this.version;
    const id = notify ? undefined : ++this.nextId;
    const response = await this.fetch(this.resource, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method, params, id }) });
    if (!response.ok) {
      if (response.status === 401 || response.status === 404) this.reset();
      throw new SunoError(response.status === 401 ? `${this.label} 授权失效，请在设置里重新连接。` : `${this.label} 返回 HTTP ${response.status}。`, { status: response.status });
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
  title: typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 120) : item.id,
  duration: typeof item.duration === 'number' ? item.duration : item.metadata?.duration,
});

class Suno {
  constructor({ fetch: fetcher, store }) {
    this.fetch = fetcher;
    this.auth = new SunoAuth({ fetch: fetcher, store });
    this.mcp = new SunoMcp({ fetch: fetcher, auth: this.auth });
    this.retryDelay = 1200;
  }

  async usage() {
    const data = await this.mcp.call('account-usage', {});
    const account = data.suno_account ?? {};
    return { plan: account.plan?.name, credits: account.credits_remaining, monthly: account.monthly_limit };
  }

  // 整集纯音乐，一次 2 个版本，扣积分
  async generate({ prompt, duration, key }) {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 3000) throw new SunoError('提示词需要 1–3000 字符。');
    const result = await this.mcp.call('audio-create', {
      description: prompt.trim(), instrumental: true, duration: Math.min(360, Math.max(15, Math.ceil(duration) + 3)),
      duration_strict: false, idempotency_key: key,
    });
    if (result.reason || result.error) throw new SunoError('Suno 拒绝生成，请检查账户积分和提示词。');
    const ids = (Array.isArray(result.clip_ids) ? result.clip_ids : [result.clip_id ?? result.id]).filter(validId);
    if (!ids.length) throw new SunoError('Suno 未返回版本 ID。');
    return [...new Set(ids)];
  }

  // 工具清单缓存一次：写歌时按 audio-create 实际支持的参数填歌名 / 歌词 / 风格，不支持的就并进 description
  async tools() {
    if (!this.toolCache) this.toolCache = this.mcp.listTools().catch((error) => { this.toolCache = null; throw error; });
    return this.toolCache;
  }

  async tool(name) { return (await this.tools()).find((tool) => tool.name === name); }

  // 写歌：可带人声和歌词，一次 2 个版本，扣积分
  async createSong({ idea, title, lyrics, instrumental, key }) {
    const tool = await this.tool('audio-create').catch(() => undefined);
    const params = tool?.params ?? [];
    const has = (...names) => names.find((name) => params.includes(name));
    const args = { instrumental: Boolean(instrumental), idempotency_key: key };
    let description = String(idea ?? '').trim();
    const lyricKey = has('lyrics', 'prompt_lyrics');
    if (lyrics && lyricKey) args[lyricKey] = lyrics;
    else if (lyrics) description = `${description}${description ? '\n\n' : ''}Lyrics:\n${lyrics}`;
    const titleKey = has('title');
    if (title && titleKey) args.title = title;
    else if (title) description = `Title: ${title}\n${description}`;
    const styleKey = has('style', 'tags', 'style_tags');
    if (styleKey && idea && lyrics) args[styleKey] = String(idea).slice(0, 300);
    description = description.trim();
    if (!description && !args[lyricKey]) throw new SunoError('先写一句灵感或歌词。');
    if (description.length > 3000) throw new SunoError('灵感加歌词超过 3000 字，请删减。');
    if (description) args.description = description;
    const result = await this.mcp.call('audio-create', args);
    if (result.reason || result.error) throw new SunoError(`Suno 拒绝生成${result.reason ? `（${result.reason}）` : ''}，请检查积分和内容。`);
    const ids = (Array.isArray(result.clip_ids) ? result.clip_ids : [result.clip_id ?? result.id]).filter(validId);
    if (!ids.length) throw new SunoError('Suno 未返回版本 ID。');
    return [...new Set(ids)];
  }

  // Suno 有写词工具就用（不确定名字，按清单里带 lyric 的找）；没有返回 null，由调用方换别的办法
  async writeLyrics(idea) {
    const tool = (await this.tools().catch(() => [])).find((item) => /lyric/i.test(item.name) && !/align|timestamp/i.test(item.name));
    if (!tool) return null;
    const field = ['prompt', 'description', 'topic', 'idea', 'text'].find((name) => tool.params.includes(name)) ?? tool.params[0] ?? 'prompt';
    const data = await this.mcp.call(tool.name, { [field]: idea });
    const lyrics = [data.lyrics, data.text, data.content, data.result?.lyrics].find((value) => typeof value === 'string' && value.trim());
    if (!lyrics) return null;
    return { title: typeof data.title === 'string' ? data.title.trim().slice(0, 80) : '', lyrics: lyrics.trim().slice(0, 5000) };
  }

  async wait(ids) {
    const data = await this.mcp.call('audio-wait', { ids, until: 'complete' });
    const clips = Array.isArray(data.clips) ? data.clips : [data];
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

module.exports = { Suno, SunoAuth, SunoMcp, REDIRECT, SCOPES, PROTOCOLS };
