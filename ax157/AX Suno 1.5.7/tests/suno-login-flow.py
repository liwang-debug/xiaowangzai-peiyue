# 从面板目录执行：python tests/suno-login-flow.py [后台 exe]
# 用本机模拟的 Suno 服务，验证后台登录、转发、续期、断开，以及面板 lib/suno.js 经后台调用。不连真实 Suno，不碰真实登录。
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
import base64, hashlib, http.client, json, os, socket, subprocess, sys, tempfile, threading, time

EXE = str(Path(sys.argv[1] if len(sys.argv) > 1 else 'library/AX曲库后台.exe').resolve())
seen = {'token': [], 'mcp': [], 'challenge': '', 'reject': set(), 'refuse_refresh': False}
serial = 0


def free():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def reply(self, status, data, extra=None, kind='application/json'):
        raw = data if isinstance(data, bytes) else json.dumps(data).encode()
        self.send_response(status)
        for k, v in {'Content-Type': kind, 'Content-Length': str(len(raw)), **(extra or {})}.items(): self.send_header(k, v)
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path.endswith('oauth-protected-resource/mcp'): return self.reply(200, {'authorization_servers': [ORIGIN + '/api/oauth']})
        if self.path.endswith('oauth-authorization-server/api/oauth'):
            return self.reply(200, {'authorization_endpoint': ORIGIN + '/authorize', 'token_endpoint': ORIGIN + '/token', 'registration_endpoint': ORIGIN + '/register', 'scopes_supported': ['library:read', 'offline_access']})
        self.reply(404, {})

    def do_POST(self):
        global serial
        raw = self.rfile.read(int(self.headers.get('Content-Length', 0))).decode()
        if self.path == '/register': return self.reply(201, {'client_id': 'client-1'})
        if self.path == '/token':
            q = {k: v[0] for k, v in parse_qs(raw).items()}
            seen['token'].append(q)
            if q['grant_type'] == 'authorization_code':
                proof = base64.urlsafe_b64encode(hashlib.sha256(q['code_verifier'].encode()).digest()).rstrip(b'=').decode()
                if q['code'] != 'good' or proof != seen['challenge']: return self.reply(400, {})
            elif seen['refuse_refresh'] or q['refresh_token'] != f'refresh-{serial}': return self.reply(400, {})
            serial += 1
            return self.reply(200, {'access_token': f'access-{serial}', 'refresh_token': f'refresh-{serial}', 'expires_in': 3600})
        token = self.headers.get('Authorization', '')
        body = json.loads(raw)
        seen['mcp'].append((body['method'], token, self.headers.get('MCP-Session-Id')))
        if token in seen['reject'] or token != f'Bearer access-{serial}': return self.reply(401, {})
        if body['method'] == 'initialize': return self.reply(200, {'jsonrpc': '2.0', 'id': body['id'], 'result': {'protocolVersion': '2025-11-25'}}, {'Mcp-Session-Id': 'session-1'})
        if 'id' not in body: return self.reply(202, b'')
        name = body['params']['name']
        result = {'account-usage': {'suno_account': {'plan': {'name': 'Pro'}, 'credits_remaining': 321}},
                  'library-list': {'items': [{'id': 'abc', 'status': 'complete', 'title': '测试歌'}]}}[name]
        event = 'event: message\ndata: ' + json.dumps({'jsonrpc': '2.0', 'id': body['id'], 'result': {'structuredContent': result}}, ensure_ascii=False) + '\n\n'
        self.reply(200, event.encode(), kind='text/event-stream')


fake = ThreadingHTTPServer(('127.0.0.1', 0), Fake)
ORIGIN = f'http://127.0.0.1:{fake.server_port}'
threading.Thread(target=fake.serve_forever, daemon=True).start()
port, callback, bridge = free(), free(), free()
folder = tempfile.mkdtemp(prefix='ax-suno-login-')
env = dict(os.environ, APPDATA=folder, AX_LIBRARY_PORT=str(port), AX_BRIDGE_PORT=str(bridge), AX_SUNO_CALLBACK_PORT=str(callback), AX_SUNO_TEST_ORIGIN=ORIGIN)
(Path(folder) / 'AX-Suno-Bridge').mkdir()
(Path(folder) / 'AX-Suno-Bridge' / 'library_config.json').write_text('{"bridgeAuto": false}')


def call(p, path, data=None, headers=None, host=None):
    c = http.client.HTTPConnection('127.0.0.1', p, timeout=15)
    h = dict(headers or {})
    if host: h['Host'] = host
    c.request('GET' if data is None else 'POST', path, None if data is None else json.dumps(data), h)
    r = c.getresponse()
    raw = r.read().decode()
    try: return r.status, json.loads(raw)
    except ValueError: return r.status, raw


def start():
    p = subprocess.Popen([EXE, '--headless'], env=env, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
    for _ in range(80):
        try:
            if call(port, '/health')[0] == 200: return p
        except OSError: time.sleep(.1)
    raise SystemExit('后台没起来')


def status(want):
    for _ in range(40):
        s = call(port, '/suno')[1]
        if s['connected'] == want and not s['waiting']: return s
        time.sleep(.1)
    raise AssertionError(s)


def check(ok, name):
    assert ok, name
    print('ok', name)


def login():
    s, r = call(port, '/suno/login', {}, PAGE)
    assert s == 200, r
    q = {k: v[0] for k, v in parse_qs(urlsplit(r['url']).query).items()}
    seen['challenge'] = q['code_challenge']
    return q


NODE = '''
const { Suno } = require('./lib/suno.js'); const { LibraryClient } = require('./lib/libraryClient.js');
const s = new Suno({ fetch, backend: () => new LibraryClient({ fetch, base: process.argv[1] }) });
(async () => { const out = { status: await s.auth.status() };
  try { out.usage = await s.usage(); out.songs = await s.listSongs({ limit: 5 }); } catch (e) { out.error = e.message; }
  console.log(JSON.stringify(out)); })();
'''


def panel(base=None):
    return json.loads(subprocess.run(['node', '-e', NODE, base or f'http://127.0.0.1:{port}'], capture_output=True, text=True, encoding='utf-8', check=True).stdout)


PAGE, PANEL = {'X-AX-Page': '1'}, {'X-AX-Panel': '1'}
RPC = {'jsonrpc': '2.0', 'id': 9, 'method': 'tools/call', 'params': {'name': 'account-usage', 'arguments': {}}}
proc = start()
try:
    out = panel()
    check(out['status'] == {'online': True, 'connected': False} and '还没登录' in out['error'], '未登录时面板得到明确提示')
    check(call(port, '/suno/mcp', RPC)[0] == 403 and call(port, '/suno/login', {}, PANEL)[0] == 403, '别的网页不能转发，面板不能发起登录')
    check(call(port, '/suno/mcp', RPC, PAGE, 'evil.test')[0] == 403, '冒充的域名被拒绝')
    q = login()
    check(q['redirect_uri'] == f'http://127.0.0.1:{callback}/suno-callback' and q['scope'] == 'library:read offline_access', '授权地址参数')
    check(call(port, '/suno')[1]['waiting'], '登录中状态')
    check(call(callback, '/suno-callback?code=good&state=wrong')[0] == 404 and not call(port, '/suno')[1]['connected'], '不属于本次的回调不认')
    s, page = call(callback, '/suno-callback?code=good&state=' + q['state'])
    check(s == 200 and '登录成功' in page, '浏览器回调自动收下授权')
    status(True)
    out = panel()
    check(out['usage'] == {'plan': 'Pro', 'credits': 321} and out['songs'][0]['title'] == '测试歌', '面板经后台读到账号和歌曲库')
    check(seen['mcp'][-1][2] == 'session-1', '会话号来回传递')
    sealed = (Path(folder) / 'AX-Suno-Bridge' / 'suno_auth.bin').read_bytes()
    check(b'access-' not in sealed and b'refresh-' not in sealed, '令牌加密保存')
    check('access-' not in json.dumps(call(port, '/logs')[1]) + json.dumps(call(port, '/suno')[1]), '日志和状态不含令牌')
    proc.kill(); proc.wait(); proc = start()
    check(status(True) and panel()['usage']['credits'] == 321, '重启后台后仍是登录状态')
    seen['reject'].add('Bearer access-1')
    n = len(seen['token'])
    done = []
    jobs = [threading.Thread(target=lambda: done.append(call(port, '/suno/mcp', RPC, PANEL)[0])) for _ in range(5)]
    [j.start() for j in jobs]; [j.join() for j in jobs]
    check(done == [200] * 5 and len(seen['token']) == n + 1, '令牌被拒时只续期一次，并发请求都成功')
    q = login(); q2 = login()
    check(call(callback, '/suno-callback?code=good&state=' + q['state'])[0] == 404, '重新点登录后旧的一轮作废')
    call(callback, '/suno-callback?error=access_denied&state=' + q2['state'])
    s = status(True)
    check('取消' in s['message'], '取消授权有提示，原登录保留')
    seen['reject'].add('Bearer access-2'); seen['refuse_refresh'] = True
    s, r = call(port, '/suno/mcp', RPC, PANEL)
    check(s == 401 and '重新登录' in r['error'] and not status(False)['connected'], '授权失效后要求重新登录')
    seen['refuse_refresh'] = False
    q = login(); call(callback, '/suno-callback?code=good&state=' + q['state']); status(True)
    call(port, '/suno/logout', {}, PAGE)
    check(not status(False)['connected'] and not (Path(folder) / 'AX-Suno-Bridge' / 'suno_auth.bin').exists(), '断开后本机不留令牌')
finally:
    proc.kill(); proc.wait()
check(panel()['status'] == {'online': False, 'connected': False}, '后台没开时面板显示未连接')
fake.shutdown()
print('SUNO_LOGIN_FLOW_OK')
