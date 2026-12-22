// 热更新：从共享文件夹里挑版本最高的「*-hot.zip」，校验后写进插件数据目录的 hot/，面板重载后就用它。
// zip 必须是「仅存储」（release_ax.py 会这样打包），这里只做读取和 CRC 校验，不解压缩。做法同小旺仔导出。
const HOT_RE = /(\d+(?:\.\d+)+)-hot\.zip$/i;

function parseVer(v) { return String(v || '').split('.').map((n) => parseInt(n, 10) || 0); }
function compare(a, b) {
  const x = parseVer(a);
  const y = parseVer(b);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}

let table = null;
function crc32(u8) {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  }
  let c = 0xFFFFFFFF;
  for (let i = 0; i < u8.length; i += 1) c = table[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function utf8(u8) {
  let s = '';
  for (let i = 0; i < u8.length;) {
    const a = u8[i++];
    if (a < 0x80) s += String.fromCharCode(a);
    else if (a < 0xE0) s += String.fromCharCode(((a & 31) << 6) | (u8[i++] & 63));
    else if (a < 0xF0) s += String.fromCharCode(((a & 15) << 12) | ((u8[i++] & 63) << 6) | (u8[i++] & 63));
    else {
      const cp = ((a & 7) << 18) | ((u8[i++] & 63) << 12) | ((u8[i++] & 63) << 6) | (u8[i++] & 63);
      const v = cp - 0x10000;
      s += String.fromCharCode(0xD800 + (v >> 10), 0xDC00 + (v & 1023));
    }
  }
  return s;
}

// ArrayBuffer → [{ name, data: Uint8Array }]
function readZip(buffer) {
  const u8 = new Uint8Array(buffer);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i -= 1) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('不是有效的 zip 文件。');
  const count = dv.getUint16(eocd + 10, true);
  const out = [];
  let p = dv.getUint32(eocd + 16, true);
  for (let k = 0; k < count; k += 1) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('zip 目录损坏。');
    const method = dv.getUint16(p + 10, true);
    const crc = dv.getUint32(p + 16, true);
    const size = dv.getUint32(p + 24, true);
    const nlen = dv.getUint16(p + 28, true);
    const xlen = dv.getUint16(p + 30, true);
    const clen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = utf8(u8.subarray(p + 46, p + 46 + nlen)).replace(/\\/g, '/');
    p += 46 + nlen + xlen + clen;
    if (name.endsWith('/')) continue;
    if (method !== 0) throw new Error(`${name} 在 zip 里是压缩存储的；热更新包要用 release_ax.py 打（仅存储）。`);
    if (dv.getUint32(local, true) !== 0x04034b50) throw new Error(`${name} 的文件头损坏。`);
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const data = u8.slice(start, start + size);
    if (data.length !== size || crc32(data) !== crc) throw new Error(`${name} 校验失败，zip 可能没拷完整。`);
    out.push({ name, data });
  }
  return out;
}

// 校验热更新包：要有 bundle.json，列出的文件都在包里，外壳版本对得上
function checkBundle(files, shell) {
  const map = new Map(files.map((f) => [f.name, f]));
  const mf = map.get('bundle.json');
  if (!mf) throw new Error('热更新包里没有 bundle.json。');
  const m = JSON.parse(utf8(mf.data));
  if (!m.version) throw new Error('bundle.json 没写版本号。');
  const need = bundleFiles(m);
  const miss = need.filter((n) => !map.has(n));
  if (miss.length) throw new Error(`热更新包缺文件：${miss.join('、')}`);
  return { manifest: m, needsShell: m.shell !== shell, files: need.map((n) => map.get(n)).concat([mf]) };
}

// bundle.json 列出的全部文件（不含 bundle.json 自己）
function bundleFiles(m) {
  return [m.html || 'app.html'].concat(m.css || [], m.modules || [], [m.main || 'panel.js']);
}

// 共享文件夹里的 *-hot.zip，按版本从高到低
function pickLatest(names) {
  return names.map((name) => ({ name, version: (String(name).match(HOT_RE) || [])[1] })).filter((x) => x.version)
    .sort((a, b) => compare(b.version, a.version));
}

// 同一个文件夹里的曲库后台包「AX曲库后台-版本-Windows….zip」，按版本从高到低
function pickBackend(names) {
  return names.map((name) => ({ name, version: (String(name).match(/^AX曲库后台-(\d+\.\d+\.\d+)-Windows[^/\\]*\.zip$/) || [])[1] })).filter((x) => x.version)
    .sort((a, b) => compare(b.version, a.version));
}

// 热更新目录里不建子文件夹：lib/x.js 存成 lib__x.js（外壳 boot.js 按同样规则读）
function flatName(name) { return String(name).replace(/\//g, '__'); }

module.exports = { compare, crc32, readZip, checkBundle, bundleFiles, pickLatest, pickBackend, flatName, utf8 };
