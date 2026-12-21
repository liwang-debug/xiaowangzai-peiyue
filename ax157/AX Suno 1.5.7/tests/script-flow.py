# 从面板目录执行：python tests/script-flow.py [后台 exe]
# 隔离数据目录里验证读剧本：Word、文本（GB18030）、Final Draft、PDF（本机有 Chrome 时），以及只认面板。
from pathlib import Path
import http.client, json, os, socket, subprocess, sys, tempfile, time, zipfile

EXE = str(Path(sys.argv[1] if len(sys.argv) > 1 else 'library/AX曲库后台.exe').resolve())


def free():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


home = Path(tempfile.mkdtemp(prefix='ax-script-'))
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


lines = ['第1集', '1-1 家 夜', '林晚：你来了 & 坐', '第2集', 'WAYNE', 'Come on, Zhao.']
try:
    for _ in range(80):
        try: api('/health'); break
        except OSError: time.sleep(.1)
    esc = [x.replace('&', '&amp;') for x in lines]
    with zipfile.ZipFile(home / '剧本.docx', 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="w"><w:body>' + ''.join(f'<w:p><w:r><w:t xml:space="preserve">{x[:1]}</w:t></w:r><w:r><w:t>{x[1:]}</w:t></w:r></w:p>' for x in esc) + '</w:body></w:document>')
    (home / '剧本.txt').write_bytes('\r\n'.join(lines).encode('gb18030'))
    (home / '剧本.fdx').write_text('<?xml version="1.0" encoding="UTF-8"?><FinalDraft><Content>' + ''.join(f'<Paragraph Type="Action"><Text>{x}</Text></Paragraph>' for x in esc) + '</Content></FinalDraft>', encoding='utf-8')
    for ext in ('docx', 'txt', 'fdx'):
        s, r = api('/script', {'path': str(home / f'剧本.{ext}')})
        check(s == 200 and r['text'].split() == ' '.join(lines).split() and r['name'] == f'剧本.{ext}', f'读 {ext}')
    chrome = next((c for c in (r'C:\Program Files\Google\Chrome\Application\chrome.exe', r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe') if os.path.exists(c)), None)
    if chrome:
        (home / 'p.html').write_text('<meta charset=utf-8><body style="font-family:Microsoft YaHei">' + ''.join(f'<p>{x}</p>' for x in esc), encoding='utf-8')
        subprocess.run([chrome, '--headless', '--disable-gpu', '--no-first-run', f'--user-data-dir={home / "c"}', '--no-pdf-header-footer', f'--print-to-pdf={home / "剧本.pdf"}', (home / 'p.html').as_uri()], timeout=40, capture_output=True)
        s, r = api('/script', {'path': str(home / '剧本.pdf')})
        print('PDF:', repr(r.get('text', r)))
        check(s == 200 and [x.strip() for x in r['text'].splitlines() if x.strip()] == lines, '读 PDF')
    (home / '坏.pdf').write_bytes(b'%PDF-1.4 broken'); (home / '坏.docx').write_bytes(b'PK broken'); (home / '旧.doc').write_bytes(b'x')
    check(all(api('/script', {'path': str(home / n)})[0] == 400 for n in ('坏.pdf', '坏.docx', '旧.doc', '没有.docx')) and api('/health')[0] == 200, '坏文件给出提示，后台不倒')
    secret = home / 'AX-Suno-Bridge' / 'library_config.json'
    check(api('/script', {'path': str(home / '剧本.txt')}, {})[0] == 403 and api('/script', {'path': str(secret)})[0] == 400, '别的网页不能读，非剧本文件不读')
finally:
    proc.kill(); proc.wait()
print('SCRIPT_FLOW_OK')
