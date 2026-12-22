import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// 从实际面板源码里抠出 sourceWav，注入假依赖跑：保证测的是线上那段，不是复刻品
const src = readFileSync(new URL('../panel.js', import.meta.url), 'utf8');
const start = src.indexOf('async function sourceWav(');
assert.ok(start >= 0, 'panel.js 里找不到 sourceWav');
const end = src.indexOf('\n}\n', start) + 3;
const fnSrc = src.slice(start, end);

function make(opts = {}) {
  const calls = { notice: [], bridge: 0, move: [], write: [] };
  const wav = Uint8Array.from([82, 73, 70, 70]); // 内容不重要，inspectWav 是假的了
  const folder = {
    nativePath: 'C:\\music',
    getEntry: async (name) => ({
      name,
      moveTo: async (dest, o) => { calls.move.push({ name, dest: dest.nativePath, ...o }); },
    }),
  };
  const dep = {
    job: { key: 'ax-t', clips: [] },
    shelfFile: async () => { throw new Error('不该走歌曲库分支'); },
    musicFolder: async () => folder,
    exists: async () => false,
    restoreCachedMusic: async () => null,
    readBytes: async () => wav,
    writeBytes: async (f, name) => { calls.write.push(name); return name; },
    inspectWav: () => {},
    notice: (m) => calls.notice.push(m),
    binary: 'binary',
    suno: { download: opts.download ?? (async () => wav) },
    bridgeReady: opts.bridgeReady ?? (async () => ({ ready: true })),
    bridge: {
      download: opts.bridgeDownload ?? (async () => ({ ok: true, files: [{ path: 'C:\\music\\Suno - The Song.wav' }] })),
      diagnose: opts.diagnose ?? (async () => ({ ready: true })),
    },
  };
  const names = Object.keys(dep);
  const sourceWav = new Function(...names, `${fnSrc}\nreturn sourceWav;`)(...names.map((n) => dep[n]));
  return { sourceWav, calls, folder, wav };
}

test('Suno 直链拿到字节时不走桥接', async () => {
  const { sourceWav, calls } = make();
  const r = await sourceWav('clip1', true);
  assert.equal(r.name, 'ax-t-clip1-source.wav');
  assert.equal(calls.bridge, 0);
  assert.equal(calls.notice.length, 0); // quiet 下不打扰
});

test('直链失败且桥接就绪时用桥接录制并改名落地', async () => {
  const calls = { bridge: 0 };
  const { sourceWav, calls: c, wav } = make({
    download: async () => { const e = new Error('这首需要到 Suno 网页下载，插件会自动导入。'); e.code = 'download_credit'; throw e; },
    bridgeDownload: async () => { calls.bridge++; return { ok: true, files: [{ path: 'C:\\music\\Suno - The Song.wav' }] }; },
  });
  const r = await sourceWav('clip1', false);
  assert.equal(calls.bridge, 1);
  assert.equal(r.name, 'ax-t-clip1-source.wav');
  assert.ok(c.move.some((m) => m.name === 'Suno - The Song.wav' && m.newName === 'ax-t-clip1-source.wav'), '桥接文件应改名成插件认识的名字');
  assert.deepEqual(r.bytes, wav);
  assert.ok(c.notice.some((m) => m.includes('本地桥接')));
});

test('桥接未就绪时保留原始错误', async () => {
  const { sourceWav } = make({
    download: async () => { throw new Error('这首需要到 Suno 网页下载，插件会自动导入。'); },
    bridgeReady: async () => ({ ready: false, hint: 'Suno 桥接没启动。' }),
  });
  await assert.rejects(sourceWav('clip1', true), /需要到 Suno 网页下载/);
});

test('桥接也录制失败时给出可读原因', async () => {
  const { sourceWav } = make({
    download: async () => { throw new Error('这首需要到 Suno 网页下载，插件会自动导入。'); },
    bridgeDownload: async () => ({ ok: false, message: '录制超时' }),
    diagnose: async () => ({ ready: true }),
  });
  await assert.rejects(sourceWav('clip1', true), /本地桥接没录成功：录制超时/);
});
