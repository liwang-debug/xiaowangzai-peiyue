// 批量下载：一次最多 100 首，几首并行，已存在的跳过。保存方式由调用方注入（UXP 文件夹或 Node fs）。
'use strict';
const { SunoError } = require('./util.js');

const MAX_BATCH = 100;

function fileName(item, format) {
  const title = item.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').replace(/[. ]+$/, '').slice(0, 90) || 'Suno';
  return `${title} (${item.id.slice(0, 8)}).${format}`;
}

function parseIds(text) {
  const ids = String(text ?? '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [];
  return [...new Set(ids.map((id) => id.toLowerCase()))];
}

// files: { exists(name) → bool, write(name, Uint8Array) → 路径 }
class Batch {
  constructor({ suno, files, format = 'mp3', concurrency = 4, onChange = () => {} }) {
    if (!['mp3', 'wav'].includes(format)) throw new SunoError('格式只能是 mp3 或 wav。');
    Object.assign(this, { suno, files, format, concurrency, onChange, status: 'idle', items: [] });
  }

  async prepare({ source = 'recent', query, text, id, limit = 20 }) {
    if (source === 'ids') {
      const ids = parseIds(text);
      if (!ids.length) throw new SunoError('没有找到 Suno 歌曲链接或 ID。');
      if (ids.length > MAX_BATCH) throw new SunoError(`一次最多 ${MAX_BATCH} 首，粘贴了 ${ids.length} 首。`);
      this.items = ids.map((songId) => ({ id: songId, title: songId, pending: true, state: 'queued' }));
    } else {
      if (source === 'search' && !String(query ?? '').trim()) throw new SunoError('请输入搜索词。');
      const songs = await this.suno.listSongs({ source, query: query?.trim(), id, limit });
      if (!songs.length) throw new SunoError('Suno 里没有符合条件的已完成歌曲。');
      this.items = songs.map((item) => ({ ...item, state: 'queued' }));
    }
    return this.items.length;
  }

  // 直接用列表里勾选的歌（已有标题等信息）
  useItems(list) {
    if (!list.length) throw new SunoError('没有要下载的歌。');
    if (list.length > MAX_BATCH) throw new SunoError(`一次最多 ${MAX_BATCH} 首。`);
    this.items = list.map((item) => ({ id: item.id, title: item.title, state: 'queued' }));
    return this.items.length;
  }

  async run() {
    this.status = 'working';
    this.onChange(this);
    let next = 0;
    const worker = async () => {
      while (next < this.items.length && this.status === 'working') await this.one(this.items[next++]);
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, this.items.length) }, worker));
    if (this.status === 'working') this.status = 'done';
    this.onChange(this);
    return this.summary();
  }

  async one(item) {
    item.state = 'downloading';
    this.onChange(this);
    try {
      if (item.pending) { Object.assign(item, await this.suno.songById(item.id)); delete item.pending; }
      const name = fileName(item, this.format);
      if (await this.files.exists(name)) { Object.assign(item, { state: 'skipped', file: name, message: '已存在' }); return; }
      // suno.download 内部已做过重试；这里不再套外层重试，避免等待时间相乘。
      const bytes = await this.suno.download(item.id, this.format);
      item.file = await this.files.write(name, bytes);
      item.state = 'done';
    } catch (error) {
      item.state = error.code === 'download_credit' || error.code === 'processing' ? 'needs_credit' : 'error';
      item.message = error instanceof SunoError ? error.message : '下载失败';
    } finally {
      this.onChange(this);
    }
  }

  cancel() {
    if (this.status !== 'working') return;
    this.status = 'cancelled';
    for (const item of this.items) if (item.state === 'queued') item.state = 'cancelled';
    this.onChange(this);
  }

  summary() {
    const count = (state) => this.items.filter((item) => item.state === state).length;
    return { status: this.status, total: this.items.length, done: count('done'), skipped: count('skipped'), failed: count('error'),
      needsCredit: count('needs_credit'), downloading: count('downloading'), queued: count('queued') };
  }
}

module.exports = { Batch, fileName, parseIds, MAX_BATCH };
