# 从面板目录执行：python tests/takeover-flow.py [后台 exe]
# 后台开了两次：先开的提供服务，后开的只有窗口。先开的退出后，后开的要接手。会短暂弹出一个后台窗口。
from pathlib import Path
import json, os, shutil, socket, subprocess, sys, tempfile, time, urllib.request

EXE = str(Path(sys.argv[1] if len(sys.argv) > 1 else 'library/AX曲库后台.exe').resolve())


def free():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


home = Path(tempfile.mkdtemp(prefix='ax-take-'))
(home / 'AX-Suno-Bridge').mkdir()
(home / 'AX-Suno-Bridge' / 'library_config.json').write_text('{"bridgeAuto": false}')
port = free()
env = dict(os.environ, APPDATA=str(home), AX_LIBRARY_PORT=str(port), AX_BRIDGE_PORT=str(free()))
hidden = subprocess.CREATE_NO_WINDOW


def alive(seconds):
    end = time.time() + seconds
    while time.time() < end:
        try: return json.loads(urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=2).read())['ok']
        except OSError: time.sleep(.2)
    return False


first = second = None
try:
    first = subprocess.Popen([EXE, '--headless'], env=env, creationflags=hidden)
    assert alive(8), '第一个没起来'
    second = subprocess.Popen([EXE], env=env, creationflags=hidden)
    time.sleep(3)
    assert second.poll() is None, '第二个窗口没开'
    first.kill(); first.wait()
    assert alive(6), '第一个退出后没人接手'
    print('ok 先开的退出后，后开的窗口接手')
finally:
    for p in (first, second):
        if p: p.kill(); p.wait()
    time.sleep(.5)
    shutil.rmtree(home, ignore_errors=True)
