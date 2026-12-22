# 从面板目录执行：python tests/switch-flow.py
# 安装程序换后台：用改了名的后台副本和隔离端口，不会碰到正在用的后台。会短暂弹出一个后台窗口。
from pathlib import Path
import http.client, json, os, shutil, socket, subprocess, tempfile, time

NAME = 'AXQA' + str(os.getpid())
home = Path(tempfile.mkdtemp(prefix='ax-switch-'))
(home / 'AX-Suno-Bridge').mkdir()
(home / 'AX-Suno-Bridge' / 'library_config.json').write_text('{"bridgeAuto": false}')


def free():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


port = free()
env = dict(os.environ, APPDATA=str(home), AX_LIBRARY_PORT=str(port), AX_BRIDGE_PORT=str(free()))
quiet = dict(env, AX_LIBRARY_HEADLESS='1')
old, other, new = (home / d / 'library' / f'{NAME}.exe' for d in ('旧 版', '旧版2', '新 版'))
for exe in (old, other, new):
    exe.parent.mkdir(parents=True)
    shutil.copy('library/AX曲库后台.exe', exe)
script = new.parent.parent / 'Install-Windows.ps1'
box = home / '固定 位置'
fixed = box / f'{NAME}.exe'
for extra in ('ffmpeg.exe', 'ffmpeg.exe.sha256'):
    os.link(Path('library', extra).resolve(), new.parent / extra) if home.drive == Path('library').resolve().drive else shutil.copy(Path('library', extra), new.parent / extra)
script.write_bytes(b'\xef\xbb\xbf' + Path('dist-win/Install-Windows.ps1').read_bytes().removeprefix(b'\xef\xbb\xbf'))


def ps(command):
    return subprocess.run(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8;' + command], capture_output=True, env=quiet, timeout=60).stdout.decode('utf-8', 'replace')


def running(): return sorted(x.strip() for x in ps(f"Get-Process -Name {NAME} -ErrorAction SilentlyContinue | ForEach-Object Path").splitlines() if x.strip())
def switch(): return ps(f"& '{script}' -BackendOnly -BackendName {NAME} -BackendHome '{box}'")


def up():
    for _ in range(80):
        try:
            c = http.client.HTTPConnection('127.0.0.1', port, timeout=3); c.request('GET', '/health')
            return json.loads(c.getresponse().read())['ok']
        except OSError: time.sleep(.1)
    return False


def check(ok, name):
    assert ok, name
    print('ok', name)


try:
    a = subprocess.Popen([old], env=env); assert up(); time.sleep(2)            # 有窗口的
    b = subprocess.Popen([other, '--headless'], env=dict(quiet, AX_LIBRARY_PORT=str(free())))   # 没窗口的
    time.sleep(1)
    out = switch(); print(out.strip())
    check(a.poll() == 0, '有窗口的旧后台正常退出')
    check(b.poll() is not None, '没窗口的旧后台也关掉')
    check(up() and running() == [str(fixed)], '只剩固定位置的新后台，端口已接上')
    check((box / 'ffmpeg.exe').is_file(), 'FFmpeg 也装到固定位置')
    check('已经开着' in switch() and running() == [str(fixed)], '再装一次同一个包不重复打开')
    ps(f"Stop-Process -Name {NAME} -Force"); time.sleep(.5)
    check('已打开新后台' in switch() and up(), '原来没开后台时直接打开新的')
    new2 = new.with_suffix('.bak'); ps(f"Stop-Process -Name {NAME} -Force"); time.sleep(.5); new.rename(new2)
    c = subprocess.Popen([old, '--headless'], env=quiet); assert up()
    check('BACKEND_SKIP' in switch() and c.poll() is None, '包里没有新后台时不关旧的')
finally:
    ps(f"Stop-Process -Name {NAME} -Force -ErrorAction SilentlyContinue")
print('SWITCH_FLOW_OK')
