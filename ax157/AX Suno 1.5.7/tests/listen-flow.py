# 从面板目录执行：python tests/listen-flow.py 后台.exe
# 真实联网。只预载和测「沿用」，不真正出声；登录窗口保持隐藏，不登录任何账号。隔离端口和目录。
from pathlib import Path
import concurrent.futures as cf, http.client, json, os, re, shutil, socket, subprocess, sys, tempfile, time, urllib.request
exe = str(Path(sys.argv[1]).resolve())
def get(u):
    try:
        with urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent': 'Mozilla/5.0'}), timeout=20) as r: return r.read().decode('utf-8', 'replace')
    except OSError: return ''
found = sorted(set(re.findall(r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}', get('https://suno.com/explore'))))
with cf.ThreadPoolExecutor(10) as pool: ids = [i for i, page in zip(found, pool.map(lambda i: get('https://suno.com/song/' + i), found)) if page][:5]
assert len(ids) >= 4, '公开歌曲不够'
home = Path(tempfile.mkdtemp(prefix='ax-lis-')); (home / 'AX-Suno-Bridge').mkdir(); (home / 'AX-Suno-Bridge' / 'library_config.json').write_text('{"bridgeAuto": false}')
def free():
    with socket.socket() as s: s.bind(('127.0.0.1', 0)); return s.getsockname()[1]
port = free()
p = subprocess.Popen([exe, '--headless'], env=dict(os.environ, APPDATA=str(home), LOCALAPPDATA=str(home), AX_LIBRARY_PORT=str(port), AX_BRIDGE_PORT=str(free()), AX_TEST_HIDDEN='1'), stderr=subprocess.DEVNULL, creationflags=0x08000000)
def call(**b):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=10); c.request('POST', '/player', json.dumps(b), {'X-AX-Panel': '1'}); return json.loads(c.getresponse().read())
def wait(n, limit):
    t = time.time(); seen = {}
    while time.time() - t < limit:
        r = call(action='warm-status')
        for x in r['items']:
            if (x['ready'] or x['parked']) and x['id'] not in seen: seen[x['id']] = round(time.time() - t, 1)
        if len(seen) >= n: break
        time.sleep(.1)
    return seen, r
ok = False
try:
    time.sleep(1.5)
    call(action='warm', id=ids[0], quick=True); first, _ = wait(1, 40); print('第一首', first)
    for i in ids[1:]: call(action='warm', id=i, quick=True)
    rest, r = wait(len(ids), 50); print('后面几首', rest, '未登录', r['guest'])
    assert len(rest) == len(ids) and r['guest'] is True
    assert not any(x['complete'] or x['scan'] for x in r['items']), '推荐不扫波形'
    assert call(action='login')['ok']; time.sleep(4)
    assert call(action='warm-status')['ok'], '开登录窗口时播放器照常回应'
    # 选区极短的原速直听：沿用预载的网页，不重连
    ready = [x['id'] for x in call(action='warm-status')['items'] if x['ready']]
    s = call(action='stream', id=ready[0], plain=True, at=0, end=.01); call(action='stop'); print('沿用', s['reused']); assert s['reused'] is True
    ok = True
finally:
    subprocess.run(['taskkill', '/PID', str(p.pid), '/T', '/F'], capture_output=True); time.sleep(.7); shutil.rmtree(home, ignore_errors=True)
print('LISTEN_FLOW_OK' if ok else 'LISTEN_FLOW_FAIL'); sys.exit(not ok)
