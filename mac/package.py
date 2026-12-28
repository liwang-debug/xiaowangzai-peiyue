# 组装 Mac 安装包，只在 Mac 上跑（先 make_runtime.py，再 cargo build）：
#   python3 mac/package.py arm64|x64 <编译好的 ax-library>
# 出 mac/out/dramabox-peiyue-<版本>-Mac-<芯片>.dmg：曲库后台 App + 面板 ccx + 安装说明
import base64
import plistlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT))
from release_ax import bundle_files, write_zip  # noqa: E402

TREE = ROOT / "ax157" / "AX Suno 1.5.7"
APP = "AX曲库后台"
CHIP = {"arm64": "Apple芯片", "x64": "Intel芯片"}


def sh(*args):
    subprocess.run([str(a) for a in args], check=True)


def icon(dest, work):
    """用后台页面里的头像做图标；做不出来就用系统默认的，不影响使用。"""
    page = (ROOT / "ax-library-rs" / "src" / "ui.html").read_text(encoding="utf-8")
    m = re.search(r"data:image/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)", page)
    if not m:
        return False
    try:
        raw = work / f"avatar.{m.group(1)}"
        raw.write_bytes(base64.b64decode(m.group(2)))
        folder = work / "app.iconset"
        folder.mkdir()
        for size in (16, 32, 128, 256, 512):
            sh("sips", "-s", "format", "png", "-z", size, size, raw, "--out", folder / f"icon_{size}x{size}.png")
            sh("sips", "-s", "format", "png", "-z", size * 2, size * 2, raw, "--out", folder / f"icon_{size}x{size}@2x.png")
        sh("iconutil", "-c", "icns", folder, "-o", dest)
        return True
    except (subprocess.CalledProcessError, ValueError) as e:
        print(f"[WARN] 图标没做成：{e}")
        return False


def main():
    if len(sys.argv) != 3 or sys.argv[1] not in CHIP:
        raise SystemExit("用法：python3 mac/package.py arm64|x64 <ax-library>")
    arch, exe = sys.argv[1], Path(sys.argv[2])
    manifest, names = bundle_files(TREE)
    version = manifest["version"]
    backend = re.search(r'^version = "([^"]+)"', (ROOT / "ax-library-rs" / "Cargo.toml").read_text(encoding="utf-8"), re.M).group(1)
    need = re.search(r"NEED_BACKEND = '([^']+)'", (TREE / "panel.js").read_text(encoding="utf-8")).group(1)
    if need != backend:
        raise SystemExit(f"[FAIL] 面板配套后台是 {need}，后台源码是 {backend}")

    work = HERE / "build" / "pack"
    shutil.rmtree(work, ignore_errors=True)   # 只是这个脚本自己的临时目录
    disk = work / "disk"
    disk.mkdir(parents=True)
    inside = disk / f"{APP}.app" / "Contents"
    (inside / "MacOS").mkdir(parents=True)
    (inside / "Resources").mkdir()
    shutil.copy2(exe, inside / "MacOS" / "ax-library")
    shutil.copy2(HERE / "build" / "ffmpeg", inside / "MacOS" / "ffmpeg")
    shutil.copy2(HERE / "build" / "FFmpeg-LICENSE.txt", inside / "Resources" / "FFmpeg-LICENSE.txt")
    info = {
        "CFBundleIdentifier": "com.ax.suno-library", "CFBundleName": APP, "CFBundleDisplayName": APP,
        "CFBundleExecutable": "ax-library", "CFBundlePackageType": "APPL", "CFBundleDevelopmentRegion": "zh_CN",
        "CFBundleShortVersionString": backend, "CFBundleVersion": backend, "LSMinimumSystemVersion": "12.0",
        "NSHighResolutionCapable": True,
        # 界面就是本机 127.0.0.1 上的网页
        "NSAppTransportSecurity": {"NSAllowsLocalNetworking": True, "NSAllowsArbitraryLoadsInWebContent": True},
    }
    if icon(inside / "Resources" / "app.icns", work):
        info["CFBundleIconFile"] = "app.icns"
    (inside / "Info.plist").write_bytes(plistlib.dumps(info))
    # 没有苹果开发者证书，只做本机签名；Apple 芯片不签名的程序打不开
    sh("codesign", "--force", "--sign", "-", inside / "MacOS" / "ffmpeg")
    sh("codesign", "--force", "--sign", "-", inside.parent)
    sh("codesign", "--verify", "--strict", inside.parent)

    write_zip(disk / f"AX-Suno-Premiere-{version}.ccx",
              [(n, (TREE / n).read_bytes()) for n in ["manifest.json", "index.html", "boot.js", "bundle.json"] + names])
    guide = (HERE / "安装说明-Mac.txt").read_text(encoding="utf-8").replace("{VERSION}", version).replace("{BACKEND}", backend).replace("{CHIP}", CHIP[arch])
    (disk / "安装说明.txt").write_text(guide, encoding="utf-8")
    (disk / "应用程序").symlink_to("/Applications")
    out = HERE / "out"
    out.mkdir(exist_ok=True)
    dmg = out / f"dramabox-peiyue-{version}-Mac-{arch}.dmg"
    sh("hdiutil", "create", "-ov", "-volname", f"DramaBox 配乐 {version}", "-srcfolder", disk, "-format", "UDZO", dmg)
    print(f"[OK] {dmg.name}  {dmg.stat().st_size >> 20} MB")


if __name__ == "__main__":
    main()
