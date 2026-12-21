// 本地桥接服务客户端：Premiere 面板（UXP 沙箱）通过它调用本机 bridge_server.py（曲库后台 2.1 起内置并自动启动），
// 让 suno_dl.py 用 Chrome + 用户 cookie 把私有歌从播放器录下来（不花下载额度）。
// UXP 沙箱不能启动 Chrome、拿不到播放器音频缓冲，所以这部分必须交给本机服务。
// 纯逻辑 + 注入 fetch：Node 测试与 UXP 面板都能跑；服务离线时优雅失败，由调用方回退开网页。
'use strict';

const DEFAULT_BASE = 'http://127.0.0.1:17832';

class Bridge {
  constructor({ fetch: fetcher, base, timeoutMs } = {}) {
    this.fetch = fetcher || ((...args) => fetch(...args));
    this.base = (base || DEFAULT_BASE).replace(/\/+$/, '');
    this.timeoutMs = timeoutMs ?? 15 * 60_000; // 私有歌录制最长 15 分钟
  }

  async _get(path) {
    const r = await this.fetch(this.base + path);
    if (!r || !r.ok) return null;
    return JSON.parse(await r.text());
  }

  async _post(path, body) {
    const r = await this.fetch(this.base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r || !r.ok) return null;
    return JSON.parse(await r.text());
  }

  // 服务是否在线且 suno-dl 就绪。离线返回 null（不抛错）。
  async health() {
    try {
      const h = await this._get('/health');
      return h && h.ok && h.sunoDl ? h : null;
    } catch { return null; }
  }

  // 提交下载任务，返回 taskId；失败返回 null。
  async submit({ url, outDir, format = 'wav' }) {
    try {
      const r = await this._post('/download', { url, outDir, format });
      return r && r.ok && r.taskId ? r.taskId : null;
    } catch { return null; }
  }

  // 轮询任务直到完成。返回 { ok, files, message }；失败/超时返回 { ok:false, message }。
  async wait(taskId, { sleep } = {}) {
    const nap = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const deadline = Date.now() + this.timeoutMs;
    let last = '';
    while (Date.now() < deadline) {
      try {
        const s = await this._get(`/status?id=${encodeURIComponent(taskId)}`);
        if (!s) return { ok: false, message: '桥接服务没有响应。' };
        last = s.message || last;
        if (s.state === 'done') return { ok: true, files: s.files || [], message: s.message || '' };
        if (s.state === 'error') return { ok: false, message: s.message || '下载失败。' };
      } catch (e) {
        return { ok: false, message: `查询任务状态失败：${e.message ?? e}` };
      }
      await nap(1000);
    }
    return { ok: false, message: '下载超时（超过 15 分钟），可能这首歌曲源有问题。' };
  }

  // 诊断：返回 { ready, reason, hint }，供面板给出可操作的提示。
  // ready=true 表示可以直接桥接下载；否则 reason 说明卡在哪一步。
  async diagnose() {
    const h = await this.health();
    if (!h) {
      return {
        ready: false,
        reason: 'offline',
        hint: 'Suno 桥接没启动。打开「AX曲库后台」，桥接会自动启动；没启动就到「Suno 桥接」页点「启动」。',
      };
    }
    // 旧版服务的 health 没有这些字段：缺失时不擅自拦截，交给下载结果判断
    if (Object.prototype.hasOwnProperty.call(h, 'ffmpeg') && !h.ffmpeg) {
      return {
        ready: false,
        reason: 'no-ffmpeg',
        hint: '桥接服务缺少 ffmpeg，无法转 WAV / MP3。运行 winget install Gyan.FFmpeg 安装，再重开曲库后台。',
      };
    }
    if (Object.prototype.hasOwnProperty.call(h, 'chrome') && !h.chrome) {
      return {
        ready: false,
        reason: 'no-chrome',
        hint: '没找到 Chrome/Edge，无法录私有歌。装一个 Chrome 或设置 SUNO_DL_BROWSER。',
      };
    }
    if (Object.prototype.hasOwnProperty.call(h, 'cookieConfigured') && !h.cookieConfigured) {
      return {
        ready: false,
        reason: 'no-cookie',
        hint: '还没登录 Suno。打开「AX曲库后台」的「Suno 桥接」页，点「登录 Suno」。',
      };
    }
    // 登录态体检（新版服务才有 loginLeft 字段）：提前拦下，别等录制时 401 再退回网页下载。
    if (Object.prototype.hasOwnProperty.call(h, 'loginLeft')) {
      if (h.loginLeft === null && h.cookieConfigured) {
        return {
          ready: false,
          reason: 'login-not-session',
          hint: '桥接里存的不是 __session（多半是 __client，跨机器或过期就会失效）。'
            + '到「AX曲库后台」的「Suno 桥接」页点「重新登录」即可。',
        };
      }
      if (typeof h.loginLeft === 'number' && h.loginLeft <= 0) {
        const mins = Math.max(1, Math.round(-h.loginLeft / 60));
        return {
          ready: false,
          reason: 'login-expired',
          hint: `桥接登录已过期（约 ${mins} 分钟前失效）。`
            + '到「AX曲库后台」的「Suno 桥接」页点「打开登录窗口」，登录后点「重新保存下载登录」。',
        };
      }
    }
    return { ready: true, reason: 'ok', hint: '' };
  }

  // 一步到位：提交 + 等待。返回 { ok, files, message }。
  async download({ url, outDir, format = 'wav' }, waitOpts) {
    const taskId = await this.submit({ url, outDir, format });
    if (!taskId) return { ok: false, message: '桥接服务没接受任务（服务离线或参数错误）。' };
    return this.wait(taskId, waitOpts);
  }
}

module.exports = { Bridge, DEFAULT_BASE };
