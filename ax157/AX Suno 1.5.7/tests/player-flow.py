# 从面板目录执行：python tests/player-flow.py [后台 exe]
# 隔离数据目录里验证试听接口：真的用系统播放器放（静音文件，不出声），从中间开始、暂停、没人问就停、只认面板。
from pathlib import Path
import http.client, json, os, shutil, socket, subprocess, sys, tempfile, time, wave

EXE = str(Path(sys.argv[1] if len(sys.argv) > 1 else 'library/AX曲库后台.exe').resolve())


def free():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


home = Path(tempfile.mkdtemp(prefix='ax-player-'))
(home / 'AX-Suno-Bridge').mkdir()
(home / 'AX-Suno-Bridge' / 'library_config.json').write_text('{"bridgeAuto": false}')
port = free()
env = dict(os.environ, APPDATA=str(home), AX_LIBRARY_PORT=str(port), AX_BRIDGE_PORT=str(free()))
proc = subprocess.Popen([EXE, '--headless'], env=env, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)


def api(path, body=None, head={'X-AX-Panel': '1'}):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
    c.request('GET' if body is None else 'POST', path, None if body is None else json.dumps(body), head)
    r = c.getresponse()
    return r.status, json.loads(r.read())


def check(ok, name):
    assert ok, name
    print('ok', name)


try:
    for _ in range(80):
        try: api('/health'); break
        except OSError: time.sleep(.1)
    deep = home / ('很长的文件夹名' * 8) / ('再来一层' * 8)
    deep.mkdir(parents=True)
    song = deep / 'ax-试听 source.wav'
    with wave.open(str(song), 'wb') as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(48000); w.writeframes(bytes(48000 * 4 * 20))
    files = [song]
    ffmpeg = shutil.which('ffmpeg')
    if ffmpeg:
        subprocess.run([ffmpeg, '-v', 'error', '-i', str(song), str(deep / 'a.mp3')], check=True, timeout=30)
        files.append(deep / 'a.mp3')
        subprocess.run([ffmpeg, '-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=10', '-af', "volume='if(lt(t,5),0.1,1)':eval=frame", str(deep / 'b.mp3')], check=True, timeout=30)
        bars = api('/player', {'action': 'peaks', 'path': str(deep / 'b.mp3'), 'count': 10})[1]['peaks']
        check(len(bars) == 10 and max(bars[:4]) < 15 and min(bars[6:]) > 85, f'MP3 波纹前轻后响 {bars}')
    else:
        print('没有 ffmpeg，MP3 未执行')
    for f in files:
        s, r = api('/player', {'action': 'play', 'path': str(f), 'at': 7})
        check(s == 200 and r['playing'] and abs(r['length'] - 20) < .2 and 6.8 <= r['position'] < 8, f'{f.suffix} 从 7 秒开始放')
        time.sleep(1); now = api('/player', {'action': 'status'})[1]
        check(now['playing'] and 7.5 < now['position'] < 9.5, f'{f.suffix} 进度在走')
        s, r = api('/player', {'action': 'pause'}); time.sleep(.4)
        check(not r['playing'] and abs(api('/player', {'action': 'status'})[1]['position'] - r['position']) < .1, f'{f.suffix} 暂停')
    api('/player', {'action': 'play', 'path': str(song), 'at': 0}); time.sleep(6.5)
    check(not api('/player', {'action': 'status'})[1]['playing'] and not list((home / 'AX-Suno-Bridge').glob('preview.*')), '面板关了就停，临时文件清掉')
    s, r = api('/player', {'action': 'play', 'path': str(song), 'at': 19.6}); time.sleep(1.2)
    check(not api('/player', {'action': 'status'})[1]['playing'], '放完自动停')
    check(api('/player', {'action': 'play', 'path': str(song)}, {})[0] == 403, '别的网页不能用')
    check(api('/player', {'action': 'play', 'path': str(home / '没有.wav')})[0] == 400 and api('/player', {'action': 'play', 'path': str(home / 'AX-Suno-Bridge' / 'library_config.json')})[0] == 400, '没有的文件和别的类型不放')
finally:
    proc.kill(); proc.wait(); time.sleep(.3)
    shutil.rmtree(home, ignore_errors=True)
