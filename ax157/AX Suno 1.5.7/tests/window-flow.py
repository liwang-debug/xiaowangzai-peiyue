# 从面板目录执行：python tests/window-flow.py
# 关窗口、双开、跨站拦截。隔离端口和目录，不碰正在用的后台；会短暂弹出后台窗口。
from pathlib import Path
import http.client, json, os, shutil, socket, subprocess, tempfile, threading, time

NAME = 'AXWIN' + str(os.getpid())
home = Path(tempfile.mkdtemp(prefix='ax-win-'))
(home / 'AX-Suno-Bridge').mkdir()
(home / 'AX-Suno-Bridge' / 'library_config.json').write_text('{"bridgeAuto": false}')
exe = home / f'{NAME}.exe'; shutil.copy('library/AX曲库后台.exe', exe)
def free():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); return s
a = free(); port = a.getsockname()[1]; a.close(); b = free(); bridge = b.getsockname()[1]; b.close()
# 一个只收不回的代理：让 Suno 网页一直卡在连接
hole = free(); hole.listen(50); kept = []
threading.Thread(target=lambda: [kept.append(hole.accept()) for _ in iter(int, 1)], daemon=True).start()
env = dict(os.environ, APPDATA=str(home), LOCALAPPDATA=str(home), AX_LIBRARY_PORT=str(port), AX_BRIDGE_PORT=str(bridge))
stuck = dict(env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f'--proxy-server=http://127.0.0.1:{hole.getsockname()[1]} --proxy-bypass-list=127.0.0.1')
def call(method, path, body=None, head={'X-AX-Panel': '1'}):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=6); c.request(method, path, body, head); r = c.getresponse(); return r.status, r.read()
def up():
    for _ in range(80):
        try: return call('GET', '/health')[0] == 200
        except OSError: time.sleep(.1)
    return False
def close(p):
    t = time.time()
    subprocess.run(['powershell.exe', '-NoProfile', '-Command', f'$null=(Get-Process -Id {p.pid}).CloseMainWindow()'], creationflags=0x08000000)
    p.wait(timeout=12); return time.time() - t
def check(ok, name):
    assert ok, name
    print('ok', name)
runs = []
def start(e, *more):
    p = subprocess.Popen([exe, *more], env=e); runs.append(p); return p
try:
    one = start(stuck); assert up(); time.sleep(2.5)
    call('POST', '/player', json.dumps({'action': 'stream', 'id': '00000000-0000-0000-0000-000000000000'})); time.sleep(3)
    stage = json.loads(call('POST', '/player', '{"action":"status"}')[1])['stage']
    check('连接 Suno' in stage, '网络卡住时显示：' + stage)
    two = start(env); check(two.wait(timeout=8) == 0 and one.poll() is None, '再次双击只叫出已开的窗口')
    took = close(one); check(one.returncode == 0 and took < 8, f'试听卡住时也能关掉窗口（{took:.1f} 秒）')
    one = start(env, '--headless'); assert up()
    evil = {'Origin': 'https://other.example', 'Content-Type': 'text/plain'}
    for m, p, body in (('POST', '/config', '{"apiModel":"x"}'), ('GET', '/logs', None), ('GET', '/tracks', None), ('POST', '/quit', '{}'), ('POST', '/update', '{}')):
        check(call(m, p, body, evil)[0] == 403, '别的网页不能用 ' + p)
    check(call('GET', '/health', None, {'Host': 'other.example'})[0] == 403, '冒充域名不行')
    check(call('GET', '/logs', None, {})[0] == 200 and call('GET', '/tracks', None, {'Origin': f'http://127.0.0.1:{port}'})[0] == 200, '旧版面板和后台页面照常')
    check(b'"ok":true' in call('POST', '/quit', '{}', {'X-AX-Page': '1'})[1] and one.wait(timeout=9) == 0, '收到退出请求后正常退出')
    print('WINDOW_FLOW_OK')
finally:
    for p in runs:
        if p.poll() is None: p.kill(); p.wait()
    time.sleep(.5); shutil.rmtree(home, ignore_errors=True)
