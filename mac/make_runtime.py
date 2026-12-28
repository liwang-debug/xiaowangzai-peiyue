# 准备 Mac 版要带的两样东西，只在编译机上跑：
#   python3 mac/make_runtime.py arm64|x64
# 1. ax-library-rs/assets/bridge-runtime-mac.zip：独立 Python + 和 Windows 版同一份的桥接脚本
# 2. mac/build/ffmpeg
# 下载地址和校验值都写死，对不上就停
import gzip
import hashlib
import io
import sys
import tarfile
import urllib.request
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ASSETS = HERE.parent / "ax-library-rs" / "assets"
FIXED = (2026, 1, 1, 0, 0, 0)
PY = "https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.12.16%2B20261215-{}-apple-darwin-install_only_stripped.tar.gz"
FF = "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/"
ARCH = {
    "arm64": dict(python=(PY.format("aarch64"), "608715a9847420a9928bdf8d2fb8138b85fdd688880a5f957c25513160597255"),
                  ffmpeg=(FF + "ffmpeg-darwin-arm64.gz", "8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa"),
                  license=(FF + "darwin-arm64.LICENSE", "cb48bf09a11f5fb576cddb0431c8f5ed0a60157a9ec942adffc13907cbe083f2")),
    "x64": dict(python=(PY.format("x86_64"), "c6383b7e07bfda82bde259e716b1a66b57e794601bc883c4a60a14d5685fa995"),
                ffmpeg=(FF + "ffmpeg-darwin-x64.gz", "929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106"),
                license=(FF + "darwin-x64.LICENSE", "2e1d16c72fd74e12063776371da757322f8b77589386532f4fd8634bde7de1af")),
}
# 桥接只用标准库，这些用不到
SKIP = ("/test/", "/tests/", "/idlelib/", "/tkinter/", "/turtledemo/", "/ensurepip/", "/site-packages/", "/lib2to3/", "/__pycache__/", "/config-3.12-", "/_tkinter")


def fetch(item):
    url, want = item
    with urllib.request.urlopen(url, timeout=120) as r:
        data = r.read()
    got = hashlib.sha256(data).hexdigest()
    if got != want:
        raise SystemExit(f"[FAIL] 校验值对不上：{url}\n  应为 {want}\n  实际 {got}")
    return data


def python_files(data):
    """返回 [(包里的名字, 内容, 能否执行)]。只留运行要用的，快捷方式换成真文件。"""
    out = []
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        for m in tar.getmembers():
            name = m.name
            if name == "python/bin/python3.12" and m.isfile():
                out.append(("python/bin/python3", tar.extractfile(m).read(), True))
            elif m.isfile() and any(s in "/" + name for s in SKIP):
                continue
            elif m.isfile() and name.startswith("python/lib/") and not name.startswith(("python/lib/tcl", "python/lib/tk", "python/lib/itcl", "python/lib/thread", "python/lib/pkgconfig", "python/lib/libtcl", "python/lib/libtk")):
                out.append((name, tar.extractfile(m).read(), bool(m.mode & 0o111)))
    if not any(n == "python/bin/python3" for n, _, _ in out):
        raise SystemExit("[FAIL] Python 包里没有 python3.12")
    return out


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in ARCH:
        raise SystemExit("用法：python3 mac/make_runtime.py arm64|x64")
    src = ARCH[sys.argv[1]]
    files = python_files(fetch(src["python"]))
    with zipfile.ZipFile(ASSETS / "bridge-runtime.zip") as win:
        files += [(n, win.read(n), False) for n in win.namelist() if n.startswith("bridge/") and not n.endswith("/")]
    target = ASSETS / "bridge-runtime-mac.zip"
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for name, data, run in sorted(files):
            info = zipfile.ZipInfo(name, date_time=FIXED)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3   # 按 Mac 的权限记，解压后才能执行
            info.external_attr = (0o100755 if run else 0o100644) << 16
            z.writestr(info, data)
    print(f"[OK] {target.name}  {len(files)} 个文件  {target.stat().st_size >> 20} MB")
    build = HERE / "build"
    build.mkdir(exist_ok=True)
    tool = build / "ffmpeg"
    tool.write_bytes(gzip.decompress(fetch(src["ffmpeg"])))
    tool.chmod(0o755)
    (build / "FFmpeg-LICENSE.txt").write_bytes(fetch(src["license"]))
    print(f"[OK] ffmpeg  {tool.stat().st_size >> 20} MB")


if __name__ == "__main__":
    main()
