# 从面板目录执行：python tests/preload-flow.py 后台.exe [组号]
# 真实联网、全程静音：八首公开歌反复换页，检查播放线程不会卡死。隔离端口和目录。
from pathlib import Path
import concurrent.futures as cf, http.client, json, os, re, shutil, socket, subprocess, sys, tempfile, time, urllib.request
exe = str(Path(sys.argv[1]).resolve()); part = int(sys.argv[2]) if len(sys.argv) > 2 else 0
def get(u):
    try:
        with urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent': 'Mozilla/5.0'}), timeout=20) as r: return r.read().decode('utf-8', 'replace')
    except OSError: return ''
found = sorted(set(re.findall(r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}', get('https://suno.com/explore'))))[part * 20:part * 20 + 20]
with cf.ThreadPoolExecutor(8) as pool: ids = [i for i, page in zip(found, pool.map(lambda i: get('https://suno.com/song/' + i), found)) if page][:8]
assert len(ids) >= 5, '公开歌曲不够'
home = Path(tempfile.mkdtemp(prefix='ax-pre-')); (home / 'AX-Suno-Bridge').mkdir(); (home / 'AX-Suno-Bridge' / 'library_config.json').write_text('{"bridgeAuto": false}')
def free():
    with socket.socket() as s: s.bind(('127.0.0.1', 0)); return s.getsockname()[1]
port = free()
p = subprocess.Popen([exe, '--headless'], env=dict(os.environ, APPDATA=str(home), LOCALAPPDATA=str(home), AX_LIBRARY_PORT=str(port), AX_BRIDGE_PORT=str(free())), stderr=subprocess.DEVNULL, creationflags=0x08000000)
def call(b):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=10); c.request('POST', '/player', json.dumps(b), {'X-AX-Panel': '1'}); return json.loads(c.getresponse().read())
ok = False
try:
    time.sleep(1.5); t = time.time(); last = None
    # scanned：当作波形已扫完，网页一就绪就让位，逼出最多的换页
    for i in ids: call(dict(action='warm', id=i, length=200, scanned=True))
    while time.time() - t < 70:
        items = call(dict(action='warm-status'))['items']
        now = ['让位' if x['parked'] else '就绪' if x['ready'] else '失败' if x['failed'] else '排队' if x['queued'] else x['stage'][:8] for x in items]
        if now != last: print(f'{time.time() - t:5.1f}', ' '.join(now), flush=True); last = now
        if all(x in ('让位', '就绪') for x in now): ok = True; break
        time.sleep(.3)
finally:
    subprocess.run(['taskkill', '/PID', str(p.pid), '/T', '/F'], capture_output=True); time.sleep(.7); shutil.rmtree(home, ignore_errors=True)
print('PRELOAD_FLOW_OK' if ok else 'PRELOAD_FLOW_FAIL'); sys.exit(not ok)
