# 从面板目录执行：python tests/music-flow.py [后台 exe]
# 隔离环境验证「歌曲下载」设置和存取，文件夹对象用面板真实的 libraryClient.js 去调。
from pathlib import Path
import http.client, json, os, socket, subprocess, sys, tempfile, time
EXE = str(Path(sys.argv[1] if len(sys.argv) > 1 else 'library/AX曲库后台.exe').resolve())
def free():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0)); return s.getsockname()[1]
home = Path(tempfile.mkdtemp(prefix='ax-music-')); (home / 'AX-Suno-Bridge').mkdir()
cfg = home / 'AX-Suno-Bridge' / 'library_config.json'; cfg.write_text('{"bridgeAuto": false, "root": "D:/keep"}')
a, b = home / '第33集 & 音乐', home / 'EP34'; a.mkdir(); b.mkdir()
port = free(); env = dict(os.environ, APPDATA=str(home), LOCALAPPDATA=str(home / 'l'), AX_LIBRARY_PORT=str(port), AX_BRIDGE_PORT=str(free()))
proc = subprocess.Popen([EXE, '--headless'], env=env, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
def api(path, body=None, head={'X-AX-Panel': '1'}, raw=None):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
    c.request('GET' if body is None and raw is None else 'POST', path, raw if raw is not None else None if body is None else json.dumps(body), head)
    r = c.getresponse(); d = r.read()
    try: return r.status, json.loads(d)
    except ValueError: return r.status, d
def check(ok, name):
    assert ok, name
    print('ok', name)
page = {'X-AX-Page': '1'}
try:
    for _ in range(80):
        try: api('/health'); break
        except OSError: time.sleep(.1)
    s, r = api('/music'); check(s == 200 and r['folder'] == '' and r['format'] == 'wav', '默认 WAV、没有位置')
    check(api('/music', {'action': 'adopt', 'folder': str(a), 'format': 'mp3'})[1]['format'] == 'mp3', '接收面板以前的位置')
    check(api('/music', {'action': 'adopt', 'folder': str(b), 'format': 'wav'})[1]['folder'] == str(a), '已经设过就不会被面板改掉')
    check(api('/music', {'action': 'set', 'folder': str(b)})[0] == 400, '面板不能改设置，只能在后台改')
    js = home / 'c.cjs'
    js.write_text("""const {LibraryClient}=require(process.argv[2]);const assert=require('assert');(async()=>{
const lib=new LibraryClient({base:process.argv[3]});const dir=lib.musicDir(process.argv[4]);
const big=new Uint8Array(40e6);for(let i=0;i<big.length;i+=997)big[i]=i%251;const name='歌 & #1 100% (ab12).wav';
const f=await dir.createFile(name);await f.write(big.buffer);const e=await dir.getEntry(name);
assert.equal((await e.getMetadata()).size,big.length);assert.ok(Buffer.from(await e.read()).equals(Buffer.from(big)));
await e.moveTo(dir,{newName:'新名.wav'});const l=await dir.getEntries();assert.deepEqual(l.map(x=>x.name),['新名.wav']);assert.equal(l[0].nativePath,process.argv[4]+'\\\\\\\\新名.wav'.replace('\\\\\\\\','\\\\'));
await assert.rejects(dir.getEntry('没有.wav'));console.log('ok 40MB 中文名文件：存、读、改名、列出都一致');})().catch(e=>{console.error(e);process.exit(1)})""", encoding='utf-8')
    n = subprocess.run(['node', str(js), str(Path('lib/libraryClient.js').resolve()), f'http://127.0.0.1:{port}', str(a)], capture_output=True, text=True, encoding='utf-8', timeout=60)
    print(n.stdout, n.stderr); check(n.returncode == 0, '面板真实代码存取')
    check(api('/music', {'action': 'set', 'folder': str(b), 'format': 'wav'}, page)[1]['folder'] == str(b), '后台页面能改')
    from urllib.parse import quote
    u = lambda d, n: f'/music/file?dir={quote(str(d))}&name={quote(n)}'
    check(api(u(a, '尾.wav'), raw=b'abc')[1]['size'] == 3, '换位置时正在下的歌仍写回原位置')
    bad = [u(home, 'x.wav'), u(b, '..\\x.wav'), u(b, 'x.exe'), u(b, 'x.wav:s.wav'), u(home / 'AX-Suno-Bridge', 'library_config.json')]
    check(all(api(x, raw=b'x')[0] == 400 for x in bad) and all(api(x)[0] == 404 for x in bad), '别的文件夹、越级路径、非音频都拒绝')
    check(api(u(b, 'y.wav'), raw=b'x', head={})[0] == 403 and api(u(a, '尾.wav'), head=page)[0] == 403, '不带面板标记不能存取')
    evil = {'Origin': 'https://evil.test'}
    check(api('/music', head=evil)[0] == 403 and api('/music', {'action': 'set', 'folder': str(a)}, evil)[0] == 403, '别的网页读不到、改不了')
    k = socket.create_connection(('127.0.0.1', port)); k.sendall(f'POST {u(b, "断.wav")} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-AX-Panel: 1\r\nContent-Length: 9999\r\n\r\nabc'.encode()); k.close(); time.sleep(1)
    check(not list(b.iterdir()), '下载断了不留半首')
    api('/show', {'view': 'settings'}); check(api('/status', head=page)[1]['view'] == 'settings' and api('/status', head=page)[1]['view'] is None, '面板点修改后停在设置页，只跳一次')
    saved = json.loads(cfg.read_text('utf-8')); check(saved['root'] == 'D:/keep' and saved['musicFolder'] == str(b), '原有设置保留')
finally:
    proc.kill(); proc.wait()
