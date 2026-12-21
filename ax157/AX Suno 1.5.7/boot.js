/* 外壳：启动时在「安装包自带的代码」和「热更新下来的代码」里挑一份加载（做法同小旺仔导出）。
 * 热更新只换 bundle.json 里列的界面、样式和脚本；改了 manifest.json 或本文件时把 SHELL 加一，这种更新必须关 PR 重装。 */
(function (root) {
  'use strict';
  const SHELL = 20;
  function parseVer(v) { return String(v || '').split('.').map(n => parseInt(n, 10) || 0); }
  function newer(a, b) {
    const x = parseVer(a), y = parseVer(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
    return false;
  }
  if (typeof module === 'object' && module.exports && typeof document === 'undefined') { module.exports = { SHELL, newer }; return; }

  const nativeRequire = typeof require === 'function' ? require : null;
  const msg = t => { const n = document.getElementById('bootMsg'); if (n) n.textContent = t; };

  // 面板入口必须在启动时同步登记；真正的 show 逻辑由加载后的 panel.js 挂到 __axPanelShow
  root.__hotShell = SHELL; root.__hotNewer = newer;
  try {
    if (nativeRequire) nativeRequire('uxp').entrypoints.setup({ panels: { axSuno: { show() { if (typeof root.__axPanelShow === 'function') root.__axPanelShow(); } } } });
  } catch (e) { root.__hotNote = '面板入口登记失败：' + (e && e.message || e); }

  // 按「lib/x.js」这样的相对路径逐级取文件（插件目录里有子文件夹）
  async function entryAt(folder, path) {
    let cur = folder;
    for (const seg of path.split('/')) cur = await cur.getEntry(seg);
    return cur;
  }
  // folder 为空 = 浏览器预览，用 fetch 读；flat = 热更新目录，子路径存成「lib__x.js」
  async function sourceOf(folder, label, flat) {
    const read = !folder
      ? async name => { const r = await fetch(name, { cache: 'no-store' }); if (!r.ok) throw new Error(name + ' 读取失败 ' + r.status); return r.text(); }
      : flat
        ? async name => String(await (await folder.getEntry(name.replace(/\//g, '__'))).read())
        : async name => String(await (await entryAt(folder, name)).read());
    const manifest = JSON.parse(await read('bundle.json'));
    return { label, folder, read, manifest };
  }
  // 极简 CommonJS：bundle 里的模块互相 require 用包里的版本，其它（uxp、premierepro）交给宿主
  function makeRequire(files) {
    const cache = new Map();
    function resolve(dir, id) {
      const parts = dir ? dir.split('/') : [];
      for (const seg of id.split('/')) {
        if (seg === '.' || seg === '') continue;
        if (seg === '..') parts.pop(); else parts.push(seg);
      }
      return parts.join('/');
    }
    function load(path) {
      if (cache.has(path)) return cache.get(path).exports;
      if (!files.has(path)) throw new Error('热更新包里缺少模块 ' + path);
      const mod = { exports: {} }; cache.set(path, mod);
      const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
      const fn = (0, eval)('(function (module, exports, require) {' + files.get(path) + '\n})\n//# sourceURL=' + path);
      fn(mod, mod.exports, id => {
        if (/^\.\.?\//.test(id)) return load(resolve(dir, id));
        if (!nativeRequire) throw new Error('浏览器预览里没有 ' + id);
        return nativeRequire(id);
      });
      return mod.exports;
    }
    return load;
  }
  async function load(src) {
    const m = src.manifest, css = [], files = new Map();
    // 先把要用的文件全部读完，再动页面：读到一半出错不会留下半个界面
    for (const n of m.css || []) css.push(await src.read(n));
    const html = await src.read(m.html || 'app.html');
    for (const n of (m.modules || []).concat([m.main || 'panel.js'])) files.set(n, await src.read(n));
    const old = document.getElementById('appStyle'); if (old) old.parentNode.removeChild(old);
    const style = document.createElement('style'); style.id = 'appStyle'; style.textContent = css.join('\n');
    document.head.appendChild(style);
    document.body.innerHTML = html;
    root.__bundle = { version: m.version, shell: SHELL, source: src.label, note: root.__hotNote || '' };
    makeRequire(files)(m.main || 'panel.js');
  }
  async function start() {
    if (!nativeRequire) { await load(await sourceOf(null, 'bundled')); return; }   // 浏览器预览
    const lfs = nativeRequire('uxp').storage.localFileSystem;
    const plugin = await lfs.getPluginFolder();
    const bundled = await sourceOf(plugin, 'bundled');
    let pick = bundled, data = null;
    try {
      data = await lfs.getDataFolder();
      const entries = await data.getEntries(), hot = entries.find(e => e.name === 'hot' && e.isFolder);
      if (hot) {
        const cand = await sourceOf(hot, 'hot', true), v = cand.manifest.version;
        const brokenEntry = entries.find(e => e.name === 'hot-broken.json');
        const broken = brokenEntry ? JSON.parse(String(await brokenEntry.read())) : null;
        if (cand.manifest.shell !== SHELL) root.__hotNote = '热更新 ' + v + ' 需要新的安装包，已用安装包自带的 ' + bundled.manifest.version + '。';
        else if (broken && broken.version === v) root.__hotNote = '热更新 ' + v + ' 上次加载失败，已用安装包自带的 ' + bundled.manifest.version + '。';
        else if (newer(v, bundled.manifest.version)) pick = cand;
      }
    } catch (e) { root.__hotNote = '读取热更新失败（' + (e && e.message || e) + '），已用安装包自带的版本。'; }
    try { await load(pick); }
    catch (e) {
      if (pick === bundled) { msg('插件加载失败：' + (e && e.message || e)); return; }
      try { await (await data.createFile('hot-broken.json', { overwrite: true })).write(JSON.stringify({ version: pick.manifest.version, error: String(e && e.message || e), at: new Date().toISOString() })); } catch (_) {}
      // 坏包可能已经挂了一半监听：整页重载最干净，下次启动会跳过这个版本
      try { location.reload(); return; } catch (_) {}
      document.body.innerHTML = '<div id="bootMsg"></div>';
      root.__hotNote = '热更新 ' + pick.manifest.version + ' 加载失败（' + (e && e.message || e) + '），已用安装包自带的版本。';
      await load(bundled);
    }
  }
  start().catch(e => msg('插件启动失败：' + (e && e.message || e)));
}(typeof globalThis !== 'undefined' ? globalThis : this));
