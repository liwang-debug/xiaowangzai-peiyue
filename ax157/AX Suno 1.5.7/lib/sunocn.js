// 苏诺之音（suno.cn，第三方平台，非 Suno 官方）远程 MCP：设备码网页授权 + 报价/确认两段式生成 + 作品库。
// 网关 https://agent.suno.cn/mcp/v1，无状态 JSON-RPC（不做 initialize 握手，和官方 CLI 一致），设备码授权。纯 fetch，UXP 和 Node 都能跑。
// 扣积分只发生在 suno_confirm_action，且只在用户点了「确认扣费」后调用；SUBMISSION_UNKNOWN 绝不自动重试。
'use strict';
const { SunoError, hostOf, sleep } = require('./util.js');
const { SunoMcp } = require('./suno.js');

const ORIGIN = 'https://agent.suno.cn';
const RESOURCE = `${ORIGIN}/mcp/v1`;
const RECHARGE = 'https://www.suno.cn/home/#/account?tab=member';
const LABEL = '苏诺之音';
const isCn = (address) => { const host = hostOf(address); return Boolean(host && (host === 'suno.cn' || host.endsWith('.suno.cn'))); };

async function readJson(response) {
  const text = await response.text();
  try { return JSON.parse(text); } catch { return null; }
}


// 授权接口与官方 CLI（https://www.suno.cn/home/mcp/suno-mv-cli.mjs）一致，均为 JSON：
//   POST /oauth/device/start  { client_name }            → { device_code, authorize_url, expires_in }
//   POST /oauth/device/token  { device_code }            → { access_token, refresh_token, expires_in } 或 { error: 'authorization_pending' }
//   POST /oauth/token         { grant_type: 'refresh_token', refresh_token } → 新令牌（409 = 并发刷新冲突，稍后重试）
// 不需要注册客户端。store: { get, set, remove }，和官方 Suno 共用加密存储，键名独立
const CLIENT_NAME = 'AX Suno for Premiere';
const post = (fetcher, path, body) => fetcher(`${ORIGIN}${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body),
});
const reason = (data, status) => data?.error_description || data?.message || data?.error || `HTTP ${status}`;

class SunoCnAuth {
  constructor({ fetch: fetcher, store }) {
    this.fetch = fetcher;
    this.store = store;
    this.device = null;
  }

  async load() {
    if (this.tokens !== undefined) return;
    try { this.tokens = JSON.parse((await this.store.get('sunocn-tokens')) || 'null'); } catch { this.tokens = null; }
  }

  // 第一步：申请一次性授权网址，交给浏览器打开；返回 { url }
  async begin() {
    const response = await post(this.fetch, '/oauth/device/start', { client_name: CLIENT_NAME });
    const data = await readJson(response);
    if (!response.ok || !data?.device_code) throw new SunoError(`无法创建${LABEL}授权链接：${reason(data, response.status)}`, { status: response.status });
    const url = data.authorize_url ?? data.verification_uri_complete ?? data.action?.url;
    if (!url || !/^https:\/\//i.test(url) || !isCn(url)) throw new SunoError(`${LABEL}没有返回有效的授权网址。`);
    this.device = {
      code: data.device_code, userCode: data.user_code,
      interval: Math.max(2, Number(data.interval) || 3) * 1000,
      expires: Date.now() + Math.max(60, Number(data.expires_in) || 600) * 1000,
    };
    return { url, userCode: data.user_code };
  }

  // 第二步：问一次授权结果。返回 'authorized' | 'pending' | 'slow_down'；拒绝/过期抛错
  async poll() {
    const device = this.device;
    if (!device) throw new SunoError(`请先点「连接${LABEL}」。`);
    if (device.expires < Date.now()) { this.device = null; throw new SunoError('授权链接已过期，请重新连接。'); }
    const response = await post(this.fetch, '/oauth/device/token', { device_code: device.code });
    const data = await readJson(response) ?? {};
    if (response.ok && data.access_token) { this.device = null; await this.save(data); return 'authorized'; }
    if (data.error === 'authorization_pending') return 'pending';
    if (data.error === 'slow_down') { device.interval += 5000; return 'slow_down'; }
    this.device = null;
    if (data.error === 'access_denied') throw new SunoError('你在网页上拒绝了授权。');
    if (data.error === 'expired_token') throw new SunoError('授权链接已过期，请重新连接。');
    throw new SunoError(`${LABEL}授权失败：${reason(data, response.status)}`);
  }

  // 一直等到授权完成（或取消/超时）。onTick 可显示进度
  async wait({ signal, onTick } = {}) {
    while (this.device) {
      if (signal?.aborted) { this.device = null; throw new SunoError('已取消连接。'); }
      await sleep(this.device.interval);
      if (signal?.aborted) { this.device = null; throw new SunoError('已取消连接。'); }
      const state = await this.poll();
      if (state === 'authorized') return true;
      onTick?.(state);
    }
    throw new SunoError(`请先点「连接${LABEL}」。`);
  }

  async save(result) {
    this.tokens = {
      access: result.access_token, refresh: result.refresh_token ?? this.tokens?.refresh,
      expires: result.expires_in > 0 ? Date.now() + result.expires_in * 1000 : Date.now() + 3600_000,
    };
    await this.store.set('sunocn-tokens', JSON.stringify(this.tokens));
  }

  async connected() {
    await this.load();
    return Boolean(this.tokens && (this.tokens.refresh || this.tokens.expires > Date.now()));
  }

  async accessToken() {
    await this.load();
    if (!this.tokens) throw new SunoError(`请先在「设置」里连接${LABEL}。`, { status: 401 });
    if (this.tokens.expires > Date.now() + 30_000) return this.tokens.access;
    if (!this.tokens.refresh) { await this.logout(); throw new SunoError(`${LABEL}登录已过期，请重新连接。`, { status: 401 }); }
    this.refreshing = this.refreshing || (async () => {
      let response = await post(this.fetch, '/oauth/token', { grant_type: 'refresh_token', refresh_token: this.tokens.refresh });
      if (response.status === 409) { await sleep(300); response = await post(this.fetch, '/oauth/token', { grant_type: 'refresh_token', refresh_token: this.tokens.refresh }); }
      const result = await readJson(response);
      if (!response.ok || !result?.access_token) throw new SunoError(`${LABEL}登录续期失败：${reason(result, response.status)}`, { status: response.status });
      await this.save(result);
    })().catch(async (error) => { if (error.status === 400 || error.status === 401) await this.logout(); throw error; })
      .finally(() => { this.refreshing = null; });
    await this.refreshing;
    return this.tokens.access;
  }

  async logout() {
    this.tokens = null;
    this.device = null;
    await this.store.remove('sunocn-tokens');
  }
}

// ---------- 字段兼容：服务端字段名以 camelCase 为主，兼容 snake_case ----------
const pick = (obj, ...keys) => { for (const key of keys) if (obj?.[key] !== undefined && obj[key] !== null) return obj[key]; return undefined; };
const text = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : '');
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(id);
const DONE = ['succeeded', 'success', 'complete', 'completed', 'done', 'finished'];
const FAILED = ['failed', 'failure', 'error', 'cancelled', 'canceled', 'timeout'];

// 音频地址：先认文档里的 audioUrl 等字段，找不到就在整条记录里找（最多 4 层）像音频的 https 链接
const AUDIO_RE = /^https?:\/\/[^\s"']+\.(mp3|wav|m4a|aac|flac|ogg)(\?[^\s"']*)?$/i;
function deepAudio(value, depth = 0, found = { audio: undefined, wav: undefined }) {
  if (depth > 4 || value === null || value === undefined) return found;
  if (typeof value === 'string') {
    if (AUDIO_RE.test(value)) {
      if (/\.wav(\?|$)/i.test(value)) found.wav = found.wav ?? value; else found.audio = found.audio ?? value;
    }
    return found;
  }
  if (Array.isArray(value)) { for (const entry of value) deepAudio(entry, depth + 1, found); return found; }
  if (typeof value === 'object') for (const key of Object.keys(value)) deepAudio(value[key], depth + 1, found);
  return found;
}
const httpsOnly = (url) => (typeof url === 'string' && /^https?:\/\//i.test(url) ? url.replace(/^http:\/\//i, 'https://') : undefined);

function work(item) {
  const id = String(pick(item, 'songId', 'song_id', 'id') ?? '');
  const tags = pick(item, 'styleTags', 'style_tags', 'style', 'tags');
  const ms = Number(pick(item, 'durationMs', 'duration_ms'));
  const duration = Number.isFinite(ms) && ms > 0 ? ms / 1000 : Number(pick(item, 'duration', 'durationSeconds', 'duration_seconds'));
  return {
    id, provider: 'sunocn',
    title: text(pick(item, 'title', 'name'), 120) || id,
    style: text(Array.isArray(tags) ? tags.join(', ') : tags, 160),
    duration: Number.isFinite(duration) && duration > 0 ? duration : undefined,
    created: pick(item, 'createdAt', 'created_at', 'createTime', 'create_time'),
    status: String(pick(item, 'status', 'state') ?? '').toLowerCase(),
    ...(() => {
      const named = { audio: httpsOnly(pick(item, 'audioUrl', 'audio_url', 'mp3Url', 'mp3_url', 'streamUrl', 'stream_url', 'url')), wav: httpsOnly(pick(item, 'wavUrl', 'wav_url')) };
      if (named.audio || named.wav) return named;
      const scanned = deepAudio(item);
      return { audio: httpsOnly(scanned.audio), wav: httpsOnly(scanned.wav) };
    })(),
    fields: Object.keys(item ?? {}).slice(0, 20).join(','),
    page: pick(item, 'shareUrl', 'share_url', 'pageUrl', 'page_url'),
  };
}

function listOf(data, ...keys) {
  for (const key of keys) if (Array.isArray(data?.[key])) return data[key];
  if (Array.isArray(data?.data)) return data.data;
  for (const key of keys) if (Array.isArray(data?.data?.[key])) return data.data[key];
  return [];
}

function failure(data, fallback) {
  const upper = typeof data?.status === 'string' && /^[A-Z_]{4,}$/.test(data.status) ? data.status : undefined;
  const code = String(pick(data, 'code', 'errorCode', 'error_code', 'reason') ?? (typeof data?.error === 'string' ? data.error : data?.error?.code) ?? upper ?? '');
  const message = text(pick(data, 'message', 'msg') ?? data?.error?.message, 160);
  if (code === 'INSUFFICIENT_POINTS') return new SunoError(`${LABEL}积分不足，请到 ${RECHARGE} 充值后再试。`, { code });
  if (code === 'PRICE_CHANGED') return new SunoError(`价格变了（没有扣费）${message ? `：${message}` : ''}。请重新点生成看新报价。`, { code });
  if (code === 'SUBMISSION_UNKNOWN') return new SunoError('提交结果不确定，为避免重复扣费插件不会重试。请过一会儿在「歌曲库」切到苏诺之音刷新，看歌是否已生成。', { code });
  if (code === 'AUTHORIZATION_REQUIRED' || data?.status === 'authorization_required') return new SunoError(`${LABEL}授权失效，请在设置里重新连接。`, { code, status: 401 });
  return new SunoError(`${fallback}${message ? `：${message}` : code ? `（${code}）` : ''}`, { code });
}

class SunoCn {
  constructor({ fetch: fetcher, store }) {
    this.fetch = fetcher;
    this.label = LABEL;
    this.auth = new SunoCnAuth({ fetch: fetcher, store });
    this.mcp = new SunoMcp({ fetch: fetcher, auth: this.auth, resource: RESOURCE, label: LABEL, handshake: false });
    this.known = new Map(); // songId → work（下载需要 audioUrl）
  }

  async call(name, args) {
    let data;
    try { data = await this.mcp.call(name, args); } catch (error) {
      // 令牌被服务端提前作废：用刷新令牌换一次再试（和官方 CLI 一样只补一次）
      if (error.status !== 401 || !this.auth.tokens?.refresh) throw error;
      this.auth.tokens.expires = 0;
      data = await this.mcp.call(name, args);
    }
    if (data.status === 'authorization_required') { await this.auth.logout(); this.mcp.reset(); throw failure(data, ''); }
    return data;
  }

  remember(items) { for (const item of items) if (validId(item.id)) this.known.set(item.id, { ...(this.known.get(item.id) ?? {}), ...item }); return items; }

  // 只读，不扣费：拿 1 首作品验证授权可用
  async usage() {
    const data = await this.call('music_list_works', { limit: 1 });
    if (data.isError) throw failure(data, `${LABEL}拒绝读取作品库`);
    const points = pick(data, 'points', 'balance', 'remainingPoints', 'remaining_points');
    return { plan: LABEL, credits: points, total: pick(data, 'total', 'count') };
  }

  // 免费写词：返回 { title, lyrics, styleTags }
  async lyrics({ prompt, genre, mood, language }) {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 1000) throw new SunoError('灵感需要 1–1000 字。');
    const args = { prompt: prompt.trim() };
    if (genre) args.genre = genre;
    if (mood) args.mood = mood;
    if (language) args.language = language;
    const data = await this.call('music_generate_lyrics', args);
    const lyrics = text(pick(data, 'lyrics', 'text', 'content'), 5000);
    if (data.isError || !lyrics) throw failure(data, `${LABEL}没有写出歌词`);
    const tags = pick(data, 'styleTags', 'style_tags', 'style', 'tags');
    return { title: text(pick(data, 'title', 'name'), 80), lyrics, styleTags: text(Array.isArray(tags) ? tags.join(', ') : tags, 300) };
  }

  // 报价（不扣费）。纯音乐：inspiration + instrumental；有歌词：custom
  async quote({ prompt, title, lyrics, styleTags, instrumental = true, model }) {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 3000) throw new SunoError('提示词需要 1–3000 字符。');
    const args = lyrics
      ? { mode: 'custom', title: text(title, 80) || 'AX Score', lyrics, styleTags: text(styleTags, 300) || prompt.trim().slice(0, 300), instrumental: false }
      : { mode: 'inspiration', prompt: prompt.trim(), instrumental: Boolean(instrumental) };
    if (model) args.model = model;
    const data = await this.call('music_prepare_song', args);
    const confirmationId = pick(data, 'confirmationId', 'confirmation_id') ?? pick(data.confirmation ?? {}, 'id', 'confirmationId');
    if (data.isError || !confirmationId) throw failure(data, `${LABEL}没有给出报价`);
    const points = Number(pick(data, 'quotePoints', 'quote_points', 'points', 'cost'));
    return {
      confirmationId: String(confirmationId), points: Number.isFinite(points) ? points : undefined,
      tracks: Number(pick(data, 'trackCount', 'track_count')) || undefined, summary: text(pick(data, 'summary', 'description'), 300),
    };
  }

  // 唯一扣费动作。只调一次，不重试
  async confirm(confirmationId) {
    if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(String(confirmationId ?? ''))) throw new SunoError('报价单无效，请重新报价。');
    const data = await this.call('suno_confirm_action', { confirmationId });
    const taskId = pick(data, 'taskId', 'task_id') ?? pick(data.task ?? {}, 'id', 'taskId');
    if (data.isError || !taskId) throw failure(data, `${LABEL}没有接受生成任务`);
    return String(taskId);
  }

  async cancel(confirmationId) {
    try { await this.call('suno_cancel_action', { confirmationId }); } catch { /* 报价单本来就会过期 */ }
  }

  // 查询任务：{ status: 'generating'|'ready'|'error', clips: [...] }
  async task(taskId) {
    const data = await this.call('music_get_task_status', { taskId });
    if (data.isError) throw failure(data, `${LABEL}查询任务失败`);
    const status = String(pick(data, 'status', 'state') ?? '').toLowerCase();
    const clips = this.remember(listOf(data, 'songs', 'works', 'items', 'clips').map(work).filter((item) => validId(item.id)))
      .map((item) => ({ ...item, completed: Boolean(item.audio || item.wav), failed: false }));
    if (FAILED.includes(status)) return { status: 'error', clips, message: text(pick(data, 'message', 'error', 'reason'), 160) || `${LABEL}生成失败。` };
    if (DONE.includes(status)) return { status: clips.some((clip) => clip.completed) ? 'ready' : 'error', clips, message: clips.length ? undefined : `${LABEL}没有返回歌曲。` };
    return { status: 'generating', clips };
  }

  async listSongs({ source = 'recent', query, limit = 20 }) {
    if (source === 'playlist') throw new SunoError(`${LABEL}不支持按播放列表读取。`);
    const wanted = Math.max(1, Math.min(100, Math.floor(limit)));
    const songs = [];
    for (let page = 1; page <= 10 && songs.length < wanted; page++) {
      const args = { page, limit: Math.min(50, wanted - songs.length) };
      if (source === 'search' && text(query, 200)) args.keyword = text(query, 200);
      const data = await this.call('music_list_works', args);
      if (data.isError) throw failure(data, `${LABEL}读取作品库失败`);
      const items = listOf(data, 'works', 'items', 'songs', 'list').map(work).filter((item) => validId(item.id));
      songs.push(...items);
      const more = pick(data, 'hasMore', 'has_more');
      if (!items.length || more === false || items.length < args.limit) break;
    }
    return this.remember(songs.slice(0, wanted));
  }

  async songById(id) {
    const hit = this.known.get(id);
    if (hit) return hit;
    throw new SunoError(`${LABEL}不支持按 ID 读取，请用「最近生成」或搜索。`);
  }

  // 作品库里的歌有直链，就算可直接下载；没有时说清楚原因（还在生成 / 服务端没给地址）
  async probe(id) {
    const hit = this.known.get(id);
    if (hit?.audio || hit?.wav) return { free: true };
    const pending = hit?.status && !DONE.includes(hit.status);
    return { free: false, pending, reason: pending ? `苏诺之音还在生成这首（${hit.status}），过一会儿点「刷新列表」再试。`
      : `苏诺之音没给这首的音频地址，过一会儿点「刷新列表」再试。若一直这样，把这句截图发给开发者（返回字段：${hit?.fields || '无'}）。` };
  }

  // 返回 Uint8Array。format：'mp3' | 'wav'（只有 mp3 时报错，免得存成假 .wav）| 'best'（有 wav 用 wav，否则 mp3，调用方看文件头）
  async download(id, format = 'mp3') {
    const hit = this.known.get(id);
    if (!hit?.audio && !hit?.wav) throw new SunoError(`${LABEL}没有给这首歌的下载地址（可能还在生成），请过一会儿刷新列表再试。`);
    if (format === 'wav' && !hit.wav) throw new SunoError(`${LABEL}这首只有 MP3，请把格式改成 MP3。`);
    const address = format === 'mp3' ? (hit.audio || hit.wav) : (hit.wav || hit.audio);
    const bytes = await this.bytes(address);
    if (format === 'mp3' && audioKind(bytes) === 'wav') throw new SunoError(`${LABEL}这首给的是 WAV，请把格式改成 WAV。`);
    return bytes;
  }

  async bytes(address) {
    if (!/^https:\/\//i.test(String(address)) || !hostOf(address)) throw new SunoError(`${LABEL}返回了无效的下载地址。`);
    const response = await this.fetch(address);
    if (!response.ok) throw new SunoError(`下载失败（HTTP ${response.status}）。`);
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.length > 150 * 1024 * 1024) throw new SunoError('文件超过 150 MB。');
    if (data.length < 1024) throw new SunoError('下载到的文件太小，可能不是音频。');
    return data;
  }
}

// 看文件头：RIFF…WAVE 是 wav；ID3 或 MPEG 帧同步是 mp3
function audioKind(bytes) {
  if (bytes.length > 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WAVE') return 'wav';
  if (bytes.length > 3 && String.fromCharCode(...bytes.subarray(0, 3)) === 'ID3') return 'mp3';
  if (bytes.length > 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'mp3';
  return 'unknown';
}

module.exports = { SunoCn, SunoCnAuth, RESOURCE, RECHARGE, audioKind };
