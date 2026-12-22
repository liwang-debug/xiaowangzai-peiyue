# 从面板目录执行：python tests/update-flow.py 更高版本的后台.exe 版本 [起不来的.exe 版本]
# 后台自更新：真实替换、FFmpeg 更新、坏包拦截、起不来时换回旧版。隔离端口和目录。
from pathlib import Path
import hashlib, http.client, json, os, shutil, socket, subprocess, sys, tempfile, time, zipfile
home = Path(tempfile.mkdtemp(prefix='ax-up-')); (home / 'AX-Suno-Bridge').mkdir()
(home / 'AX-Suno-Bridge' / 'library_config.json').write_text('{"bridgeAuto": false, "apiModel": "keep-me"}')
exe = home / '安装 位置' / f'AXUP{os.getpid()}.exe'; exe.parent.mkdir(); shutil.copy('library/AX曲库后台.exe', exe); (exe.parent / 'ffmpeg.exe').write_bytes(b'old')
def free():
    with socket.socket() as s: s.bind(('127.0.0.1', 0)); return s.getsockname()[1]
port = free(); env = dict(os.environ, APPDATA=str(home), LOCALAPPDATA=str(home), AX_LIBRARY_PORT=str(port), AX_BRIDGE_PORT=str(free()))
def call(path, body=None):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=60); c.request('POST' if body else 'GET', path, json.dumps(body) if body else None, {'X-AX-Panel': '1'}); return json.loads(c.getresponse().read())
def version():
    try: return call('/health')['version'].replace('-rust', '')
    except (OSError, ValueError): return None
def wait(v, s=40):
    end = time.time() + s
    while time.time() < end:
        if version() == v: return True
        time.sleep(.3)
    return False
def pack(v, data, good=True):
    p = home / f'AX曲库后台-{v}-Windows（含FFmpeg）.zip'
    with zipfile.ZipFile(p, 'w', zipfile.ZIP_DEFLATED, compresslevel=1) as z:
        for n, d in (('AX曲库后台.exe', data), ('ffmpeg.exe', b'new')):
            z.writestr('x/' + n, d); z.writestr(f'x/{n}.sha256', (hashlib.sha256(d).hexdigest() if good else '0' * 64) + '  ' + n)
    return str(p)
def check(ok, name):
    assert ok, name
    print('ok', name)
def cleanup():
    subprocess.run(['powershell.exe', '-NoProfile', '-Command', "Get-Process | Where-Object { $_.Path -like '" + str(exe.parent) + "\\*' } | Stop-Process -Force"], creationflags=0x08000000)
first = subprocess.Popen([exe, '--headless'], env=env, creationflags=0x08000000)
try:
    assert wait(subprocess.run([exe, '--self-check'], capture_output=True, text=True).stdout.strip(), 10); base = version()
    new = Path(sys.argv[1]).read_bytes()
    check('校验失败' in call('/update', {'path': pack(sys.argv[2], new, False)})['error'], '校验值不对的包不装')
    check('试运行' in call('/update', {'path': pack('9.9.9', new)})['error'], '文件名和程序版本不符不装')
    check('不用更新' in call('/update', {'path': pack('1.0.0', new)})['error'] and version() == base, '旧版本不装，后台照常')
    check(call('/update', {'path': pack(sys.argv[2], new)})['ok'] and wait(sys.argv[2]), f'从 {base} 更新到 {sys.argv[2]}')
    check(first.wait(timeout=5) == 0 and (exe.parent / 'ffmpeg.exe').read_bytes() == b'new', '旧程序已退出，FFmpeg 一起更新')
    check(call('/config')['apiModel'] == 'keep-me', '设置保留')
    if len(sys.argv) > 4:
        time.sleep(1.5)
        r = call('/update', {'path': pack(sys.argv[4], Path(sys.argv[3]).read_bytes())}); assert r['ok'], r
        time.sleep(1); check(wait(sys.argv[2]), '新程序起不来时自动换回上一版')
        print('  ', (home / 'AX-Suno-Bridge' / 'update.log').read_text(encoding='utf-8').strip())
    print('UPDATE_FLOW_OK')
finally:
    cleanup(); time.sleep(.7); shutil.rmtree(home, ignore_errors=True)
