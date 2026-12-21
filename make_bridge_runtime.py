# 生成内嵌进曲库后台的 Suno 桥接运行包：ax-library-rs/assets/bridge-runtime.zip
#   python make_bridge_runtime.py python-3.12.10-embed-amd64.zip [新的 suno_dl.py]
# Python 用官网 embeddable package（https://www.python.org/downloads/release/python-31210/），桥接脚本从 base/ 底包原样取。
# 只有 Python 版本或桥接脚本变了才需要重跑，平时直接用已生成的包。
import hashlib
import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
BASE_ZIP = HERE / "base" / "AX-Suno-Premiere-1.5.4_安装与启动器.zip"
OUT = HERE / "ax-library-rs" / "assets" / "bridge-runtime.zip"
PYTHON_MD5 = "fe8ef205f2e9c3ba44d0cf9954e1abd3"   # 官网公布的 3.12.10 64 位 embeddable
SCRIPTS = ("bridge_server.py", "suno_dl.py", "cdp_cookie.py", "autocookie.py", "README.md")
FIXED = (2026, 1, 1, 0, 0, 0)


def main():
    if len(sys.argv) < 2:
        raise SystemExit(__doc__ or "用法：python make_bridge_runtime.py <python embed zip> [新的 suno_dl.py]")
    raw = Path(sys.argv[1]).read_bytes()
    if hashlib.md5(raw).hexdigest() != PYTHON_MD5:
        raise SystemExit("[FAIL] Python 包和官网校验值对不上")
    entries = []
    with zipfile.ZipFile(sys.argv[1]) as z:
        for info in z.infolist():
            # ._pth 会让子进程忽略 PYTHONUTF8；后台改用 PYTHONHOME 隔离系统里装的 Python
            if not info.is_dir() and not info.filename.endswith("._pth"):
                entries.append(("python/" + info.filename, z.read(info)))
    with zipfile.ZipFile(BASE_ZIP) as z:
        for name in SCRIPTS:
            entries.append(("bridge/" + name, z.read("AX Suno 1.5.4/bridge/" + name)))
    if len(sys.argv) > 2:
        data = Path(sys.argv[2]).read_bytes()
        entries = [(n, data if n == "bridge/suno_dl.py" else d) for n, d in entries]
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for name, data in entries:
            info = zipfile.ZipInfo(name, date_time=FIXED)
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, data)
    print(f"[OK] {OUT.name} {len(entries)} 个文件 {OUT.stat().st_size} 字节 sha256 {hashlib.sha256(OUT.read_bytes()).hexdigest()}")


if __name__ == "__main__":
    main()
