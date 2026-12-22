# AX Suno 配乐发版（做法同小旺仔导出的 repack.py）：
#   python release_ax.py 1.5.7
# 1. 同步版本号：manifest.json / package.json / bundle.json / app.html 顶部 v 标签
# 2. 跑 node 测试
# 3. 出 AX-Suno-Premiere-X.ccx（+ .sha256）
# 4. 出热更新包 AX-Suno-Premiere-X-hot.zip（仅存储，插件里不解压缩）
# 5. 组装 Windows 安装包目录：ccx + Install-Windows.cmd/ps1 + 安装说明 + 曲库后台 + Suno 桥接，压成「…-Windows（安装包）.zip」
# 6. hot.zip 和安装包复制到 S 盘测试目录
import hashlib
import html
import json
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
NAME = "AX-Suno-Premiere"
BASE_NAME = "AX-Suno-Premiere-1.5.4_安装与启动器.zip"
LOCAL_BASE = HERE / "base" / BASE_NAME
# 交接包自带 base/ 底包，换电脑没有 S 盘也能打包
BASE_ZIP = LOCAL_BASE if LOCAL_BASE.is_file() else Path("S:/Editor_Materials/LW/测试") / BASE_NAME   # bridge 和对接说明从这里取（中文名是 GBK）
SHARE = Path("S:/Editor_Materials/LW/APP/小旺仔配乐")
FIXED = (2026, 1, 1, 0, 0, 0)


def fail(msg):
    raise SystemExit("[FAIL] " + msg)


def real_name(info):
    """原包里的中文名：UTF-8 标记的直接用，否则 cp437 还原字节后按 GBK 解。"""
    if info.flag_bits & 0x800:
        return info.filename
    try:
        return info.filename.encode("cp437").decode("gbk")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return info.filename


def sub_once(path, pattern, repl):
    text = path.read_text(encoding="utf-8")
    new, n = re.subn(pattern, repl, text, count=1)
    if n != 1:
        fail(f"{path.name} 里找不到版本号")
    if new != text:
        path.write_text(new, encoding="utf-8", newline="")


def sync_version(tree, version):
    sub_once(tree / "manifest.json", r'"version": "[^"]+"', f'"version": "{version}"')
    sub_once(tree / "package.json", r'"version": "[^"]+"', f'"version": "{version}"')
    sub_once(tree / "bundle.json", r'"version": "[^"]+"', f'"version": "{version}"')
    sub_once(tree / "app.html", r'(id="app-ver"[^>]*>)v[0-9.]+(</span>)', rf"\g<1>v{version}\g<2>")


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_zip(path, entries, stored=False):
    """entries: [(zip 里的名字, bytes)]，固定时间戳让构建可复现。"""
    method = zipfile.ZIP_STORED if stored else zipfile.ZIP_DEFLATED
    with zipfile.ZipFile(path, "w", method) as z:
        for name, data in entries:
            info = zipfile.ZipInfo(name, date_time=FIXED)
            info.compress_type = method
            info.external_attr = 0o644 << 16
            z.writestr(info, data)


def bundle_files(tree):
    m = json.loads((tree / "bundle.json").read_text(encoding="utf-8"))
    names = [m.get("html") or "app.html"] + list(m.get("css") or []) + list(m.get("modules") or []) + [m.get("main") or "panel.js"]
    for n in names:
        if not (tree / n).is_file():
            fail(f"bundle.json 里的文件不存在：{n}")
    return m, names


def main():
    share = "--no-share" not in sys.argv   # 加 --no-share 只出包，不复制到 S 盘
    sys.argv = [a for a in sys.argv if a != "--no-share"]
    if len(sys.argv) < 2 or not re.match(r"^\d+\.\d+\.\d+$", sys.argv[1]):
        fail("用法：python release_ax.py 1.5.7 [源码目录] [输出目录] [--no-share]")
    version = sys.argv[1]
    tree = Path(sys.argv[2]) if len(sys.argv) > 2 else HERE / "ax157" / "AX Suno 1.5.7"
    out = Path(sys.argv[3]) if len(sys.argv) > 3 else HERE / "dist"
    if not (tree / "boot.js").is_file():
        fail(f"源码目录不对：{tree}")
    out.mkdir(parents=True, exist_ok=True)

    print(f"== 发版 {NAME} {version} ==")
    sync_version(tree, version)
    manifest, names = bundle_files(tree)
    if manifest["version"] != version:
        fail("bundle.json 版本没同步上")

    # 面板写明的配套后台、后台源码、包里带的源码和程序必须是同一版
    cargo = (HERE / "ax-library-rs" / "Cargo.toml").read_text(encoding="utf-8")
    backend = re.search(r'^version = "([^"]+)"', cargo, re.M).group(1)
    need = re.search(r"NEED_BACKEND = '([^']+)'", (tree / "panel.js").read_text(encoding="utf-8")).group(1)
    if need != backend:
        fail(f"面板配套后台是 {need}，后台源码是 {backend}")
    for src in (HERE / "ax-library-rs" / "src").iterdir():
        if src.is_file() and src.read_bytes() != (tree / "library" / "rust-src" / "src" / src.name).read_bytes():
            fail(f"library/rust-src 里的 {src.name} 和 ax-library-rs 不一致")
    if b"api-ms-win-crt-" in (tree / "library" / "AX曲库后台.exe").read_bytes():
        fail("后台没有把运行库编进去（要在 ax-library-rs 目录里编译），别的电脑可能打不开")
    said = subprocess.run([str(tree / "library" / "AX曲库后台.exe"), "--self-check"], capture_output=True, text=True, timeout=30).stdout.strip()
    if said != backend:
        fail(f"包里的后台程序是 {said or '旧版'}，应为 {backend}")

    tests = sorted(str(p) for p in (tree / "tests").glob("*.test.mjs"))
    result = subprocess.run(["node", "--test", *tests], cwd=tree, capture_output=True, text=True, encoding="utf-8")
    summary = [line for line in result.stdout.splitlines() if line.startswith(("# pass", "# fail"))]
    print("  测试：" + "，".join(summary))
    if result.returncode != 0:
        print(result.stdout[-3000:])
        fail("测试没通过，不出包")

    # ---------- ccx：外壳 + 界面 + 脚本 ----------
    ccx_names = ["manifest.json", "index.html", "boot.js", "bundle.json"] + names
    ccx = out / f"{NAME}-{version}.ccx"
    write_zip(ccx, [(n, (tree / n).read_bytes()) for n in ccx_names])
    ccx_hash = sha256(ccx)
    (out / (ccx.name + ".sha256")).write_text(f"{ccx_hash}  {ccx.name}\n", encoding="utf-8", newline="\n")
    print(f"[OK] {ccx.name}  {len(ccx_names)} 个文件  sha256 {ccx_hash}")

    # ---------- 热更新包：仅存储 ----------
    hot = out / f"{NAME}-{version}-hot.zip"
    write_zip(hot, [(n, (tree / n).read_bytes()) for n in ["bundle.json"] + names], stored=True)
    print(f"[OK] {hot.name}  {len(names) + 1} 个文件  sha256 {sha256(hot)}")

    # ---------- Windows 安装包目录 ----------
    dist = out / f"{NAME}-{version}-Windows"
    if dist.exists():
        fail("拒绝覆盖已有安装目录")
    dist.mkdir()
    shutil.copy2(ccx, dist / ccx.name)
    shutil.copy2(out / (ccx.name + ".sha256"), dist / (ccx.name + ".sha256"))
    win = tree / "dist-win"
    (dist / "Install-Windows.cmd").write_bytes((win / "Install-Windows.cmd").read_bytes())
    # PowerShell 5.1 要 BOM 才按 UTF-8 读中文；统一 CRLF
    ps1 = (win / "Install-Windows.ps1").read_text(encoding="utf-8-sig").replace("\r\n", "\n").replace("\n", "\r\n")
    (dist / "Install-Windows.ps1").write_bytes(b"\xef\xbb\xbf" + ps1.encode("utf-8"))
    guide = (win / "安装说明.md").read_text(encoding="utf-8").replace("{VERSION}", version)
    (dist / "安装说明.md").write_text(guide, encoding="utf-8", newline="\r\n")
    page = (
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
        f"<title>AX Suno 配乐 {version} 安装 · Windows</title>"
        '<style>body{font:16px/1.8 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;max-width:850px;margin:40px auto;padding:0 24px;color:#233047}pre{white-space:pre-wrap;font:inherit}a{color:#185dc7}</style></head>'
        f"<body><h1>AX Suno 配乐 {version} · Windows</h1><p>请解压整个 ZIP，完全退出 Premiere，然后双击同目录中的 <strong>Install-Windows.cmd</strong>。</p>"
        f'<p>Adobe 文件关联正常时，也可<a href="{ccx.name}">打开 CCX 安装文件</a>。</p>'
        f"<pre>{html.escape(guide)}</pre></body></html>\n"
    )
    (dist / "开始安装.html").write_text(page, encoding="utf-8", newline="\n")

    # 曲库后台：exe、Python 备用、说明、Rust 源码（不带 WebView2 缓存和编译产物）
    lib_src = tree / "library"
    for path in sorted(lib_src.rglob("*")):
        rel = path.relative_to(lib_src).as_posix()
        if not path.is_file() or ".WebView2/" in rel + "/" or "__pycache__" in rel or rel.endswith(".pyc") or "/target/" in rel:
            continue
        dest = dist / "library" / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, dest)

    # 对接说明：从 1.5.4 原包取，中文名按原样还原（源码目录里那批乱码文件不用）
    if not BASE_ZIP.is_file():
        fail(f"找不到底包：{BASE_ZIP}")
    with zipfile.ZipFile(BASE_ZIP) as base:
        for info in base.infolist():
            name = real_name(info)
            if not name.startswith("AX Suno 1.5.4/") or name.endswith("/"):
                continue
            rel = name[len("AX Suno 1.5.4/"):]
            # 桥接已内嵌在曲库后台 exe 里（make_bridge_runtime.py），安装包不再单独带 bridge/，免得两份抢端口
            if rel == "对接说明.md":
                dest = dist / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(base.read(info))

    # 单独的曲库后台包：exe + 使用说明
    back_name = "AX曲库后台-" + backend + "-Windows"
    back_name += "（含FFmpeg）"
    extra = ['ffmpeg.exe', 'ffmpeg.exe.sha256', 'FFmpeg-LICENSE.txt', 'FFmpeg-README.txt']
    ff_hash = (lib_src / "ffmpeg.exe.sha256").read_text(encoding="ascii").split()[0]
    if sha256(lib_src / "ffmpeg.exe") != ff_hash:
        fail("FFmpeg 校验失败")
    back_zip = out / (back_name + ".zip")
    note = (tree / "dist-win" / "后台使用说明.txt").read_text(encoding="utf-8").replace("\r\n", "\n").replace("\n", "\r\n")
    if back_zip.exists():
        with zipfile.ZipFile(back_zip) as previous:
            if any(previous.read(f"{back_name}/{n}") != (lib_src/n).read_bytes() for n in extra) or previous.testzip() or previous.read(f"{back_name}/AX曲库后台.exe") != (lib_src / "AX曲库后台.exe").read_bytes():
                raise RuntimeError("同版本后台包与当前程序不一致，请检查版本")
    else:
        # 面板「更新曲库后台」会先核对这个校验值
        write_zip(back_zip, [(f"{back_name}/AX曲库后台.exe", (lib_src / "AX曲库后台.exe").read_bytes()),
                         (f"{back_name}/AX曲库后台.exe.sha256", f"{sha256(lib_src / 'AX曲库后台.exe')}  AX曲库后台.exe\n".encode("utf-8")),
                         (f"{back_name}/使用说明.txt", b"\xef\xbb\xbf" + note.encode("utf-8"))] + [(f"{back_name}/{n}",(lib_src/n).read_bytes()) for n in extra])
    print(f"[OK] {back_zip.name}  sha256 {sha256(back_zip)}")

    package = out / f"{NAME}-{version}-Windows（安装包）.zip"
    entries = []
    for path in sorted(dist.rglob("*")):
        if path.is_file():
            entries.append((f"{dist.name}/{path.relative_to(dist).as_posix()}", path.read_bytes()))
    write_zip(package, entries)
    print(f"[OK] {package.name}  {len(entries)} 个文件  sha256 {sha256(package)}")

    if hot.resolve().is_relative_to((HERE / 'dist').resolve()):
        from ax_hot_sync import sync_hot, sync_backend
        sync_backend(back_zip)
        sync_hot(hot)
    if not share:
        print("[OK] --no-share：没有复制到共享目录")
    elif SHARE.is_dir():
        for item in (hot, package, back_zip):
            shutil.copy2(item, SHARE / item.name)
        print(f"[OK] 已复制到 {SHARE}")
    else:
        print(f"[WARN] 找不到 {SHARE}，没有复制")


if __name__ == "__main__":
    main()
