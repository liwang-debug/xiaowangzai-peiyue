// 热更新：zip 读取/校验、版本挑选、外壳模块加载（node --test tests/hot.test.mjs）
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const Hot = require('../lib/hot.js');
const Boot = require('../boot.js');

// 写一个「仅存储」zip（和 release_ax.py 打出来的格式一样）
function storedZip(entries) {
  const enc = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const nameBytes = enc.encode(name);
    const data = typeof text === 'string' ? enc.encode(text) : text;
    const crc = Hot.crc32(data);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x800, true);
    lv.setUint32(14, crc, true); lv.setUint32(18, data.length, true); lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30); local.set(data, 30 + nameBytes.length);
    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x800, true);
    cv.setUint32(16, crc, true); cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true); cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    locals.push(local); centrals.push(central); offset += local.length;
  }
  const cdSize = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true); ev.setUint32(16, offset, true);
  const all = new Uint8Array(offset + cdSize + 22);
  let p = 0;
  for (const part of [...locals, ...centrals, end]) { all.set(part, p); p += part.length; }
  return all.buffer;
}

const manifest = { version: '1.5.8', shell: 1, html: 'app.html', css: ['style.css'], modules: ['lib/util.js'], main: 'panel.js' };

test('读出仅存储 zip，带子目录的文件名保持原样', () => {
  const files = Hot.readZip(storedZip([['bundle.json', JSON.stringify(manifest)], ['lib/util.js', '//中文注释'], ['app.html', '<p>好</p>']]));
  assert.deepEqual(files.map((f) => f.name), ['bundle.json', 'lib/util.js', 'app.html']);
  assert.equal(Hot.utf8(files[1].data), '//中文注释');
});

test('CRC 对不上时拒绝安装', () => {
  const buf = new Uint8Array(storedZip([['bundle.json', '{"version":"1"}']]));
  buf[30 + 'bundle.json'.length] ^= 0xff;   // 改坏一个字节
  assert.throws(() => Hot.readZip(buf.buffer), /校验失败/);
});

test('缺文件、外壳版本不同都能查出来', () => {
  const full = [['bundle.json', JSON.stringify(manifest)], ['app.html', 'a'], ['style.css', 'b'], ['lib/util.js', 'c'], ['panel.js', 'd']];
  const ok = Hot.checkBundle(Hot.readZip(storedZip(full)), 1);
  assert.equal(ok.needsShell, false);
  assert.equal(ok.files.length, 5);
  assert.equal(Hot.checkBundle(Hot.readZip(storedZip(full)), 2).needsShell, true);
  assert.throws(() => Hot.checkBundle(Hot.readZip(storedZip(full.filter(([n]) => n !== 'lib/util.js'))), 1), /缺文件：lib\/util\.js/);
});

test('挑版本最高的 hot 包，1.5.10 比 1.5.9 新', () => {
  const list = Hot.pickLatest(['AX-Suno-Premiere-1.5.9-hot.zip', 'AX-Suno-Premiere-1.5.10-hot.zip', '说明.txt', 'AX-Suno-Premiere-1.5.7.ccx']);
  assert.deepEqual(list.map((x) => x.version), ['1.5.10', '1.5.9']);
  assert.ok(Boot.newer('1.5.10', '1.5.9'));
  assert.ok(!Boot.newer('1.5.7', '1.5.7'));
});

test('热更新目录里子路径压平成 lib__x.js', () => {
  assert.equal(Hot.flatName('lib/localLibrary.js'), 'lib__localLibrary.js');
  assert.equal(Hot.flatName('panel.js'), 'panel.js');
});

test('bundle.json 列全了 panel.js 用到的 lib 模块', () => {
  const bundle = JSON.parse(readFileSync(new URL('../bundle.json', import.meta.url), 'utf8'));
  const panel = readFileSync(new URL('../panel.js', import.meta.url), 'utf8');
  const used = new Set([...panel.matchAll(/require\('\.\/(lib\/[^']+)'\)/g)].map((m) => m[1]));
  for (const mod of bundle.modules) {
    const src = readFileSync(new URL(`../${mod}`, import.meta.url), 'utf8');
    for (const m of src.matchAll(/require\('\.\/([^']+)'\)/g)) used.add(`lib/${m[1]}`);
  }
  const missing = [...used].filter((m) => !bundle.modules.includes(m));
  assert.deepEqual(missing, []);
  const manifestJson = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(bundle.version, manifestJson.version);
});
