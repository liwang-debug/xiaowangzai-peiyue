// 本地桥接录制耗时估算。
// suno-dl 以 16 倍速播放录制（可通过 SUNO_DL_SPEED 调，面板这里按默认 16 估算），
// 再加浏览器启动 + 页面加载约 6 秒固定开销。只是给用户一个量级提示，不精确。
const BRIDGE_PLAY_RATE = 16;
const BRIDGE_FIXED_OVERHEAD = 6;

function bridgeEstimate(item) {
  const sec = Number.isFinite(item?.duration) && item.duration > 0
    ? Math.ceil(item.duration / BRIDGE_PLAY_RATE) + BRIDGE_FIXED_OVERHEAD
    : 20;
  return Math.max(8, Math.min(90, sec));
}

function bridgeEstimateText(items) {
  const secs = items.map(bridgeEstimate);
  const total = secs.reduce((a, b) => a + b, 0);
  return secs.length === 1
    ? `约 ${secs[0]} 秒`
    : `每首约 ${Math.round(total / secs.length)} 秒，共约 ${total} 秒`;
}

module.exports = { BRIDGE_PLAY_RATE, BRIDGE_FIXED_OVERHEAD, bridgeEstimate, bridgeEstimateText };
