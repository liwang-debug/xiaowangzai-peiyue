# 从面板目录执行：python tests/timeline-flow.py [后台 exe]
# 隔离数据目录里验证：时间线歌曲入库分类、只认面板；模型设置与本机登录的 GPT（用假的 Codex）。
from pathlib import Path
import http.client, json, os, socket, subprocess, sys, tempfile, time

EXE = str(Path(sys.argv[1] if len(sys.argv) > 1 else 'library/AX曲库后台.exe').resolve())


def free():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


home = Path(tempfile.mkdtemp(prefix='ax-timeline-'))
data = home / 'AX-Suno-Bridge'; data.mkdir()
(data / 'library_config.json').write_text('{"bridgeAuto": false}')
lib, job = home / '曲库', home / '战争大片' / '素材'
lib.mkdir(); job.mkdir(parents=True)
# 假 Codex：login status 看标记文件；exec 把收到的提问写下来并给出回复
(home / 'fake.py').write_text('''import sys, os, json
h = os.path.dirname(os.path.abspath(__file__)); a = sys.argv[1:]
if a[:2] == ["login", "status"]: sys.exit(0 if os.path.exists(h + "/in") else 1)
q = sys.stdin.buffer.read().decode("utf-8")
json.dump({"args": a, "q": q}, open(h + "/seen.json", "w", encoding="utf-8"))
if "FAIL" in q: sys.stderr.write("ERROR: usage limit reached\\n"); sys.exit(1)
open(a[a.index("-o") + 1], "w", encoding="utf-8").write('{"items":[{"i":0,"tags":["hero"],"energy":0.9}]}')
''', encoding='utf-8')
(home / 'codex.cmd').write_text(f'@"{sys.executable}" "%~dp0fake.py" %*\r\n')
# 假 Claude：auth status / auth login 看标记文件；-p 回一段带代码框的 JSON
(home / 'fakeclaude.py').write_text('''import sys, os, json
h = os.path.dirname(os.path.abspath(__file__)); a = sys.argv[1:]
if a[:2] == ["auth", "status"]: sys.exit(0 if os.path.exists(h + "/cin") else 1)
if a[:2] == ["auth", "login"]: open(h + "/cin", "w").close(); sys.exit(0)
q = sys.stdin.buffer.read().decode("utf-8")
json.dump({"args": a, "q": q, "env": [k for k in os.environ if k.upper().startswith(("CLAUDE", "ANTHROPIC"))]}, open(h + "/cseen.json", "w", encoding="utf-8"))
bad = "usage limit" if "FAIL" in q else "Not logged in · Please run /login" if "OUT" in q else ""
sys.stdout.reconfigure(encoding="utf-8")
print(json.dumps({"type": "result", "is_error": bool(bad), "result": bad or '```json\\n{"items":[{"i":0,"tags":["love"],"说明":"好"}]}\\n```'}, ensure_ascii=False))
sys.exit(1 if bad else 0)
''', encoding='utf-8')
(home / 'claude.cmd').write_text(f'@"{sys.executable}" "%~dp0fakeclaude.py" %*\r\n')
port = free()
env = dict(os.environ, AX_CLAUDE=str(home / 'claude.cmd'), ANTHROPIC_API_KEY='sk-test-no', CLAUDECODE='1', APPDATA=str(home), AX_LIBRARY_PORT=str(port), AX_BRIDGE_PORT=str(free()), AX_CODEX=str(home / 'codex.cmd'))
proc = subprocess.Popen([EXE, '--headless'], env=env, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
PANEL, PAGE = {'X-AX-Panel': '1'}, {'X-AX-Page': '1'}


def api(path, body=None, head=PANEL):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=20)
    c.request('GET' if body is None else 'POST', path, None if body is None else json.dumps(body), head)
    r = c.getresponse()
    return r.status, json.loads(r.read())


def check(ok, name):
    assert ok, name
    print('ok', name)


def track(name): return next((t for t in api('/tracks')[1]['tracks'] if t['name'] == name), None)


def ask(text):
    s, r = api('/llm/ask', {'messages': [{'role': 'user', 'content': text}]})
    job_id = r.get('id')
    while s == 200 and not r.get('done'):
        time.sleep(.1)
        s, r = api('/llm/result', {'id': job_id})
    return s, r


try:
    for _ in range(80):
        try: api('/health'); break
        except OSError: time.sleep(.1)
    api('/scan', {'root': str(lib)})
    ID = 'aaaaaaaa-0000-4000-8000-000000000001'
    api('/songs', {'songs': [{'id': ID, 'title': 'Hesitant', 'prompt': 'psychological suspense underscore'}]})
    names = ['歌手 - Hesitant.mp3', 'qqq.wav', '紧张 追逐.wav']
    for n in names: (job / n).write_bytes(b'RIFF')
    (lib / '温暖.wav').write_bytes(b'RIFF')
    items = [{'path': str(job / n)} for n in names] + [{'path': str(lib / '温暖.wav')}, {'path': str(job / '没有.wav')}, {'path': str(home / 'fake.py')}]
    items[0]['id'] = ID
    check(api('/timeline', {'items': items}, {})[0] == 403 and api('/timeline', {'items': items}, PAGE)[0] == 403, '不带面板标记不收')
    before = api('/status')[1]['revision']
    r = api('/timeline', {'items': items})[1]
    check(len(r['added']) == 4 and r['missing'] == 1, '曲库外的时间线歌曲收进来，缺失和非音频跳过')
    check(track(names[0])['tags'] == ['suspense'] or 'suspense' in track(names[0])['tags'], '按对应的 Suno 歌曲分类')
    check('tension' in track(names[2])['tags'] and track(names[1])['tags'] == [], '其余按文件名，认不出留空，不受工程目录名影响')
    check(api('/status')[1]['revision'] != before, '后台页面能发现有新歌')
    up = [{'path': str(job / names[2]).replace('\\', '/').lower()}]
    check(not api('/timeline', {'items': up})[1]['added'] and api('/tracks')[1]['total'] == 4, '同一首不重复收')
    p = track(names[1])['path']; api('/track', {'path': p, 'tags': ['love']})
    api('/timeline', {'items': [{'path': p, 'id': ID}]}); check(track(names[1])['tags'] == ['love'], '手动标签不被改')
    api('/scan', {'root': str(lib)}); check(api('/tracks')[1]['total'] == 4 and track(names[1])['tags'] == ['love'], '重扫曲库后时间线歌曲还在')

    check(api('/llm')[1]['ready'] is False and ask('x')[0] == 400, '没登录也没 Key 时提示不可用')
    (home / 'in').write_text('')
    s = api('/llm/check', {}, PAGE)[1]; check(s['ready'] and s['provider'] == 'codex', '自动识别本机已登录的 GPT')
    check(api('/llm/ask', {'messages': [{'content': 'x'}]}, {})[0] == 403, '别的网页不能用它提问')
    s, r = ask('剧本：主角反击'); seen = json.loads((home / 'seen.json').read_text(encoding='utf-8'))
    check(s == 200 and 'hero' in r['content'] and '主角反击' in seen['q'] and 'read-only' in seen['args'], '中文剧本送到 GPT 并取回结果')
    s, r = ask('FAIL'); check(s == 400 and 'usage limit' in r['error'], '额度用完时说明原因')
    check(not list((data / 'codex-work').glob('*')), '剧本和回答不留在硬盘')
    api('/llm/check', {}, PAGE); api('/tag', {}); check('hero' in track(names[0])['tags'] or api('/stats')[1]['llm'] > 0, 'AI 补标签也走本机 GPT')
    api('/config', {'apiProvider': 'deepseek', 'apiKey': 'sk-test-0000'}); s = api('/llm')[1]
    check(s['provider'] == 'api' and s['label'] == 'DeepSeek', '填了 Key 就用所选平台')
    api('/config', {'apiProvider': 'codex'}); check(api('/llm')[1]['provider'] == 'codex', '可以切回本机 GPT')

    api('/config', {'apiProvider': 'claude', 'apiModel': ''}); s = api('/llm')[1]
    check(not s['ready'] and '登录 Claude' in s['message'], '选了 Claude 但没登录时说明怎么登录，不偷偷换别的')
    check(api('/llm/login', {}, {})[0] == 403 and api('/llm/login', {}, PANEL)[0] == 403, '只有后台页面能打开登录窗口')
    check(api('/llm/login', {}, PAGE)[0] == 200, '打开 Claude 自己的登录窗口')
    for _ in range(50):
        if api('/llm/check', {}, PAGE)[1]['ready']: break
        time.sleep(.1)
    s = api('/llm')[1]; check(s['ready'] and s['label'] == 'Claude', '登录后自动识别')
    st, r = ask('剧本：主角反击'); seen = json.loads((home / 'cseen.json').read_text(encoding='utf-8')); a = seen['args']
    check(st == 200 and json.loads(r['content'])['items'][0]['说明'] == '好' and '主角反击' in seen['q'], '中文剧本送到 Claude，代码框去掉')
    check(a[a.index('--tools') + 1] == '' and a[a.index('--model') + 1] == 'sonnet' and not seen['env'], '不给工具、默认 sonnet，不受环境变量里的 Key 影响')
    st, r = ask('FAIL'); check(st == 400 and 'usage limit' in r['error'], 'Claude 额度用完时说明原因')
    st, r = ask('OUT'); check(st == 400 and '登录 Claude' in r['error'], 'Claude 登录失效时说明怎么办')
    check(not list((data / 'claude-work').glob('*')), 'Claude 的剧本和回答不留在硬盘')
    api('/config', {'apiProvider': 'claude', 'apiModel': 'opus'}); ask('x'); a = json.loads((home / 'cseen.json').read_text(encoding='utf-8'))['args']
    check(a[a.index('--model') + 1] == 'opus', '可以指定模型')
    cfg = data / 'library_config.json'; raw = json.loads(cfg.read_text(encoding='utf-8')); raw.update(apiProvider='', apiKey='', apiModel=''); cfg.write_text(json.dumps(raw), encoding='utf-8')
    (home / 'in').unlink(); check(api('/llm/check', {}, PAGE)[1]['provider'] == 'claude', '没指定时，GPT 没登录就自动用 Claude')
finally:
    proc.kill(); proc.wait()
print('TIMELINE_FLOW_OK')
