// 把波形画成一张小 PNG（1 位色，透明底）。长列表用几百个小条会让面板变卡，一张图就不会。
const TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
    out += CHARS[n >> 18] + CHARS[(n >> 12) & 63] + (i + 1 < bytes.length ? CHARS[(n >> 6) & 63] : '=') + (i + 2 < bytes.length ? CHARS[n & 63] : '=');
  }
  return out;
}
const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
function chunk(type, data) {
  const body = [...type].map((c) => c.charCodeAt(0)).concat(Array.from(data));
  let crc = 0xffffffff;
  for (const byte of body) crc = TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
  return [...u32(data.length), ...body, ...u32((crc ^ 0xffffffff) >>> 0)];
}

// shape：每格高度 0–1。条宽 2 像素、间隔 1 像素，上下对称；没有数据的地方是一条细线
function waveImage(shape, width, height, color) {
  const stride = Math.ceil(width / 8) + 1, raw = new Uint8Array(stride * height), count = Math.floor((width + 1) / 3);
  for (let i = 0; i < count; i++) {
    const from = Math.floor(i * shape.length / count), to = Math.max(from + 1, Math.floor((i + 1) * shape.length / count));
    let top = 0;
    for (let k = from; k < to; k++) top = Math.max(top, shape[k] || 0);
    const tall = Math.max(2, Math.min(height, Math.round(top * height))), y0 = Math.floor((height - tall) / 2);
    for (let y = y0; y < y0 + tall; y++) for (let x = i * 3; x < Math.min(width, i * 3 + 2); x++) raw[y * stride + 1 + (x >> 3)] |= 128 >> (x & 7);
  }
  const zip = [0x78, 0x01];
  for (let at = 0; at < raw.length; at += 65535) {
    const part = raw.subarray(at, at + 65535), n = part.length;
    zip.push(at + n >= raw.length ? 1 : 0, n & 255, n >> 8, ~n & 255, (~n >> 8) & 255);
    for (const byte of part) zip.push(byte);
  }
  let a = 1, b = 0;
  for (const byte of raw) { a = (a + byte) % 65521; b = (b + a) % 65521; }
  zip.push(...u32(((b << 16) | a) >>> 0));
  return 'data:image/png;base64,' + base64([137, 80, 78, 71, 13, 10, 26, 10,
    ...chunk('IHDR', [...u32(width), ...u32(height), 1, 3, 0, 0, 0]), ...chunk('PLTE', [0, 0, 0, ...color]), ...chunk('tRNS', [0, 255]), ...chunk('IDAT', zip), ...chunk('IEND', [])]);
}

module.exports = { waveImage };
