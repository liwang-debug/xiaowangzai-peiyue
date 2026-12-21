# 从面板目录执行：python tests/songs-flow.py [后台 exe]
# 隔离数据目录里验证歌曲类型和提示词：自动分类、手选保留、删除、下好的文件带标签入库、重扫不丢。
from pathlib import Path
import http.client, json, os, socket, subprocess, sys, tempfile, time

EXE = str(Path(sys.argv[1] if len(sys.argv) > 1 else 'library/AX曲库后台.exe').resolve())


def free():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


home = Path(tempfile.mkdtemp(prefix='ax-songs-'))
music, outside = home / '曲库' / 'Suno 下载', home / '别处'
music.mkdir(parents=True); outside.mkdir()
port = free()
(home / 'AX-Suno-Bridge').mkdir()
(home / 'AX-Suno-Bridge' / 'library_config.json').write_text('{"bridgeAuto": false}')
env = dict(os.environ, APPDATA=str(home), AX_LIBRARY_PORT=str(port), AX_BRIDGE_PORT=str(free()))
proc = subprocess.Popen([EXE, '--headless'], env=env, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)


def api(path, data=None):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
    c.request('GET' if data is None else 'POST', path, None if data is None else json.dumps(data))
    r = c.getresponse()
    return r.status, json.loads(r.read())


def check(ok, name):
    assert ok, name
    print('ok', name)


def track(name): return next((t for t in api('/tracks')[1]['tracks'] if t['name'] == name), None)


A, B, C = ('aaaaaaaa-0000-4000-8000-000000000001', 'bbbbbbbb-0000-4000-8000-000000000002', 'cccccccc-0000-4000-8000-000000000003')
try:
    for _ in range(80):
        try: api('/health'); break
        except OSError: time.sleep(.1)
    one = lambda **k: api('/songs', {'songs': [k]})[1]['songs'][0]
    s = one(id=A, title='夜行', prompt='tense thriller chase, cinematic, pressure')
    check(s['tags'][0] == 'tension' and not s['custom'], '按风格描述自动分类')
    check(one(id=A, title='夜行', prompt='tense')['prompt'].startswith('tense thriller chase'), '更短的描述不会盖掉完整的')
    s = one(id=A, title='夜行', prompt='', type='epic')
    check(s['tags'][0] == 'epic' and 'tension' in s['tags'], '手选类型排第一')
    check(one(id=A, title='夜行', prompt='')['tags'][0] == 'epic', '手选后再勾选不会被改回')
    check(one(id=B, title='qqq', prompt='')['tags'] == [], '认不出就留空')
    check(api('/songs', {'songs': [{'id': B, 'title': 'x', 'type': 'nope'}]})[0] == 400, '不认识的类型拒绝')
    api('/scan', {'root': str(home / '曲库')})
    a = music / f'夜行 ({A[:8]}).wav'; a.write_bytes(b'RIFF')
    check(api('/songs/file', {'path': str(a)})[1]['added'] and track(a.name)['tags'][0] == 'epic', '下好的歌带类型直接入库')
    out = outside / a.name; out.write_bytes(b'RIFF')
    check(not api('/songs/file', {'path': str(out)})[1]['added'] and not api('/songs/file', {'path': str(home / '曲库' / '..' / '别处' / a.name)})[1]['added'], '曲库外的文件不入库')
    api('/scan', {'root': str(home / '曲库')})
    check(track(a.name)['tags'][0] == 'epic' and api('/tracks')[1]['total'] == 1, '重扫后类型还在，没有重复')
    one(id=C, title='无名', prompt='gentle calm acoustic, peaceful')
    (music / f'无名 ({C[:8]}).wav').write_bytes(b'RIFF'); (music / '紧张 追逐.mp3').write_bytes(b'x')
    api('/scan', {'root': str(home / '曲库')})
    check('calm' in track(f'无名 ({C[:8]}).wav')['tags'] and 'tension' in track('紧张 追逐.mp3')['tags'], '扫描时按歌曲编号认出类型，普通文件照旧')
    path = track(a.name)['path']
    api('/track', {'path': path, 'tags': ['love']}); api('/songs/file', {'path': path})
    check(track(a.name)['tags'] == ['love'], '曲库里手动改过的标签不被覆盖')
    api('/track', {'path': path, 'tags': []})
    check(track(a.name)['tags'][0] == 'epic', '恢复自动后回到歌曲类型')
    api('/songs/drop-prompt', {'id': A})
    s = next(x for x in api('/songs')[1]['songs'] if x['id'] == A)
    check(s['prompt'] == '' and s['tags'][0] == 'epic', '删提示词保留类型')
finally:
    proc.kill(); proc.wait()
print('SONGS_FLOW_OK')
