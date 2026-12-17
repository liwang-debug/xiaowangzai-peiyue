// 公开歌自动下载：Suno 公开页 HTML 里直接带 mp4 媒体直链（cdn1.suno.ai/<clip-id>.mp4），
// 无需登录、无需授权、不占下载额度。这里解析公开页拿到标题+直链，再把 mp4 字节下下来。
// 与 usesuno 那套（自有后端授权 + AES-CTR 解密 + 浏览器转码 mp3/wav）不同：
// 我们要的是把音频弄进 Premiere，mp4 原生就能导入，直接用官方公开直链最省事、最稳。
// 纯逻辑 + 注入 fetch，Node 测试与 UXP 面板都能跑。
'use strict';
const { SunoError, hostOf } = require('./util.js');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const PUBLIC_HOSTS = ['suno.com', 'www.suno.com'];
const MEDIA_HOSTS = ['cdn1.suno.ai', 'cdn2.suno.ai', 'suno.ai'];
const MAX_BYTES = 150 * 1024 * 1024;

function isPublicSongUrl(line) {
  if (!/^https:\/\//i.test(line) || !PUBLIC_HOSTS.includes(hostOf(line))) return false;
  return /^https:\/\/[^/]+\/(song|s|hook)\/[A-Za-z0-9_-]+/i.test(line);
}

// 按空白切分，只留公开的 Suno 歌曲链接；去重，最多 10 个。
function publicSongUrls(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\s+/)) {
    if (!isPublicSongUrl(line) || out.includes(line)) continue;
    out.push(line);
  }
  return out.slice(0, 10);
}

function cleanTitle(raw) {
  let t = String(raw ?? '').trim();
  t = t.replace(/\s+by\s+.*$/i, '').replace(/\s*\|\s*Suno\s*$/i, '');
  t = t.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').replace(/[. ]+$/, '');
  return t.slice(0, 80) || 'Suno';
}

// 从公开页 HTML 解析标题与 mp4 直链。返回 { title, mediaUrl }；拿不到 mediaUrl 返回 null。
function parsePublicPage(html) {
  const text = String(html ?? '');
  const titleRaw = (text.match(/<meta[^>]*property="og:title"[^>]*content="([^"]*)"/i)
    || text.match(/<meta[^>]*content="([^"]*)"[^>]*property="og:title"/i)
    || text.match(/<title>([^<]*)<\/title>/i) || [])[1] || 'Suno';
  const mediaUrl = (text.match(/https:\/\/cdn\d?\.suno\.ai\/[a-f0-9-]{36}\.mp4/i) || [])[0] || null;
  return { title: cleanTitle(titleRaw), mediaUrl };
}

function fileName(title, mediaUrl) {
  const id = (mediaUrl.match(/([a-f0-9-]{36})\.mp4$/i) || [])[1] || '';
  return `${title} (${id.slice(0, 8) || 'public'}).mp4`;
}

class PublicSong {
  constructor({ fetch: fetcher }) {
    this.fetch = fetcher || ((...args) => fetch(...args));
  }

  // 抓公开页，解析出 { title, mediaUrl, name }。
  async info(url) {
    if (!isPublicSongUrl(url)) throw new SunoError('这不是 suno.com 的公开歌曲链接。');
    const response = await this.fetch(url, { headers: { 'User-Agent': UA } });
    if (!response.ok) throw new SunoError(`打开公开页失败（HTTP ${response.status}）。`);
    const html = await response.text();
    const parsed = parsePublicPage(html);
    if (!parsed.mediaUrl) throw new SunoError('公开页里没有找到可下载的音频，可能是私有歌或已被删除。', { code: 'no_media' });
    return { ...parsed, name: fileName(parsed.title, parsed.mediaUrl) };
  }

  // 直接下载 mp4 字节。校验直链域名，防止被页面里的恶意地址带偏。
  async download(url) {
    const info = await this.info(url);
    const host = hostOf(info.mediaUrl);
    if (!host || !MEDIA_HOSTS.includes(host)) throw new SunoError('音频地址不在 Suno 允许的域名内。');
    const response = await this.fetch(info.mediaUrl, { headers: { 'User-Agent': UA } });
    if (!response.ok) throw new SunoError(`下载音频失败（HTTP ${response.status}）。`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_BYTES) throw new SunoError('音频文件超过 150 MB。');
    return { ...info, bytes };
  }
}

module.exports = { PublicSong, publicSongUrls, isPublicSongUrl, parsePublicPage, cleanTitle, fileName };
