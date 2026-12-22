# 从面板目录执行，只启动随包 EXE 的隔离测试实例。
from pathlib import Path
import subprocess,sys,os,json,time,socket,http.client,wave,re
dir=Path('../../dist/qa').resolve()/('test-'+str(time.time_ns()))
music=dir/'测试音乐'
music.mkdir(parents=True)
with wave.open(str(music/'温暖 warm.wav'),'wb') as w:
 w.setparams((1,2,8000,0,'NONE','NONE'))
 w.writeframes(bytes(16000))
with socket.socket() as s:
 s.bind(('127.0.0.1',0))
 port=s.getsockname()[1]
with socket.socket() as s:
 s.bind(('127.0.0.1',0))
 bridge=s.getsockname()[1]
env=dict(os.environ,APPDATA=str(dir),AX_LIBRARY_PORT=str(port),AX_BRIDGE_PORT=str(bridge))
proc=subprocess.Popen([str(Path('library/AX曲库后台.exe').resolve()),'--headless'],cwd=dir,env=env,creationflags=subprocess.CREATE_NO_WINDOW)
def api(path,data=None):
 c=http.client.HTTPConnection('127.0.0.1',port,timeout=4)
 c.request('GET' if data is None else 'POST',path,None if data is None else json.dumps(data).encode())
 r=c.getresponse()
 v=json.loads(r.read())
 assert r.status==200 and v['ok'],path
 return v
try:
 for _ in range(50):
  try:
   h=api('/health')
   break
  except OSError: time.sleep(.1)
 assert h['version']==re.search(r'^version = "(.+)"',Path('library/rust-src/Cargo.toml').read_text(encoding='utf-8'),re.M)[1]+'-rust' and h['tracks']==0 and proc.poll() is None
 assert api('/scan',dict(root=str(music)))['added']==1
 for name in ['温暖2.wav','反击英雄.wav']:
  (music/name).write_bytes((music/'温暖 warm.wav').read_bytes())
 assert api('/scan',{})['total']==3
 subprocess.run(['node','--test','tests/placement.test.mjs'],env=dict(os.environ,AX_TEST_LIBRARY_PORT=str(port)),check=True)
finally:
 if proc.poll() is None: proc.terminate()
 proc.wait(timeout=5)
