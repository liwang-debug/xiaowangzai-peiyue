// 配套更新：面板把更新文件夹里的「AX曲库后台-版本-Windows….zip」交过来，核对后替换自己。
// 步骤：校验 → 试运行新程序 → 旧程序改名留底 → 换上 → 由旧程序盯着新程序起来，没起来就换回去。
use crate::store::{bad, ApiError, ApiResult};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::Read;
#[cfg(not(windows))]
use crate::mac::CommandExt;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const LIMIT: u64 = 400 << 20;
static WORKING: Mutex<()> = Mutex::new(());

pub fn version(text: &str) -> Option<[u32; 3]> {
    let mut parts = text.trim().trim_end_matches("-rust").split('.');
    let mut next = || parts.next().and_then(|p| p.parse().ok());
    let v = [next()?, next()?, next()?];
    parts.next().is_none().then_some(v)
}
pub fn own() -> [u32; 3] { version(env!("CARGO_PKG_VERSION")).unwrap_or_default() }

/// 文件名里的版本号；不是后台包返回 None
fn package_version(path: &Path) -> Option<&str> {
    let name = path.file_name()?.to_str()?;
    let v = name.strip_prefix("AX曲库后台-")?.strip_suffix(".zip")?.split("-Windows").next()?;
    version(v).map(|_| v)
}
fn fail(what: &str, e: impl std::fmt::Display) -> ApiError { ApiError::Bad(format!("{what}：{e}")) }

fn unpack(path: &Path) -> ApiResult<std::collections::HashMap<String, Vec<u8>>> {
    let file = std::fs::File::open(path).map_err(|e| fail("打不开后台更新包", e))?;
    let mut zip = zip::ZipArchive::new(file).map_err(|_| ApiError::Bad("后台更新包不完整，可能还没复制完。".into()))?;
    let mut found = std::collections::HashMap::new();
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|_| ApiError::Bad("后台更新包已损坏。".into()))?;
        let name = entry.name().replace('\\', "/").rsplit('/').next().unwrap_or("").to_string();
        if !matches!(name.as_str(), "AX曲库后台.exe" | "AX曲库后台.exe.sha256" | "ffmpeg.exe" | "ffmpeg.exe.sha256") || entry.size() > LIMIT { continue; }
        let mut data = Vec::with_capacity(entry.size() as usize);
        entry.read_to_end(&mut data).map_err(|_| ApiError::Bad("后台更新包校验失败，请重新复制。".into()))?;
        found.insert(name, data);
    }
    Ok(found)
}
fn hash(data: &[u8]) -> String { Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect() }
fn checked(files: &std::collections::HashMap<String, Vec<u8>>, name: &str) -> bool {
    let want = files.get(&format!("{name}.sha256")).and_then(|t| std::str::from_utf8(t).ok()).and_then(|t| t.split_whitespace().next()).map(str::to_lowercase);
    matches!((files.get(name), want), (Some(d), Some(w)) if hash(d) == w)
}
fn beside(exe: &Path, tail: &str) -> PathBuf {
    exe.with_file_name(format!("{}.{tail}.exe", exe.file_stem().and_then(|s| s.to_str()).unwrap_or("AX")))
}
/// 正在运行的程序不能覆盖，但可以改名
fn swap(current: &Path, fresh: &Path, old: &Path) -> std::io::Result<()> {
    if old.exists() { std::fs::remove_file(old)?; }
    if current.exists() { std::fs::rename(current, old)?; }
    std::fs::rename(fresh, current).inspect_err(|_| { let _ = std::fs::rename(old, current); })
}
/// 新程序能不能在这台电脑上跑起来
fn trial(exe: &Path, want: &str) -> ApiResult<()> {
    let mut child = Command::new(exe).arg("--self-check").stdout(Stdio::piped()).stdin(Stdio::null()).creation_flags(CREATE_NO_WINDOW)
        .spawn().map_err(|e| fail("新后台打不开，可能被杀毒软件拦了", e))?;
    let until = Instant::now() + Duration::from_secs(20);
    while child.try_wait().ok().flatten().is_none() {
        if Instant::now() > until { let _ = child.kill(); return bad("新后台试运行没有反应，已保留现在的版本。"); }
        std::thread::sleep(Duration::from_millis(50));
    }
    let mut said = String::new();
    if let Some(mut out) = child.stdout.take() { let _ = out.read_to_string(&mut said); }
    if said.trim() == want { Ok(()) } else { bad("新后台试运行失败，已保留现在的版本。") }
}

pub fn install(app: &Arc<crate::api::App>, body: &Value) -> ApiResult<Value> {
    if !cfg!(windows) { return bad("Mac 版还不能自动更新。请下载新的安装包，把「AX曲库后台」拖进「应用程序」替换。"); }
    let Ok(_one) = WORKING.try_lock() else { return bad("正在更新，请稍等。") };
    let path = PathBuf::from(body["path"].as_str().unwrap_or(""));
    let Some(want) = package_version(&path).map(str::to_string) else { return bad("这不是曲库后台的更新包。") };
    if version(&want) <= Some(own()) { return bad(format!("后台已经是 {}，不用更新。", env!("CARGO_PKG_VERSION"))); }
    let files = unpack(&path)?;
    if !checked(&files, "AX曲库后台.exe") { return bad("后台更新包校验失败，请重新复制。"); }
    let exe = std::env::current_exe().map_err(|e| fail("找不到后台程序", e))?;
    let fresh = beside(&exe, "new");
    std::fs::write(&fresh, &files["AX曲库后台.exe"]).map_err(|e| fail("后台所在文件夹写不进去", e))?;
    if let Err(e) = trial(&fresh, &want) { let _ = std::fs::remove_file(&fresh); return Err(e); }
    // FFmpeg 一样就不动
    if checked(&files, "ffmpeg.exe") {
        let media = exe.with_file_name("ffmpeg.exe");
        if std::fs::read(&media).map_or(true, |d| hash(&d) != hash(&files["ffmpeg.exe"])) {
            let next = beside(&media, "new");
            std::fs::write(&next, &files["ffmpeg.exe"]).and_then(|_| swap(&media, &next, &beside(&media, "old"))).map_err(|e| fail("FFmpeg 换不上", e))?;
            let _ = std::fs::write(exe.with_file_name("ffmpeg.exe.sha256"), &files["ffmpeg.exe.sha256"]);
        }
    }
    let old = beside(&exe, "old");
    swap(&exe, &fresh, &old).map_err(|e| fail("后台程序换不上，已保留现在的版本", e))?;
    let mut guard = Command::new(&old);
    guard.args(["--guard-update", &std::process::id().to_string(), &want]).arg(&exe).creation_flags(CREATE_NO_WINDOW);
    if crate::headless() { guard.arg("--headless"); }
    if let Err(e) = guard.spawn() {
        let _ = std::fs::rename(&exe, &fresh).and_then(|_| std::fs::rename(&old, &exe));
        return Err(fail("更新没能开始，已保留现在的版本", e));
    }
    app.store.log(format!("正在更新到后台 {want}，马上自动重开。"));
    crate::quit_soon(app.clone());
    Ok(json!({"ok": true, "version": want}))
}

#[cfg(not(windows))]
fn gone(_: u32, _: Duration) -> bool { true }
#[cfg(windows)]
fn gone(pid: u32, wait: Duration) -> bool {
    use windows_sys::Win32::{Foundation::CloseHandle, System::Threading::*};
    unsafe {
        let h = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if h.is_null() { return true; }
        let done = WaitForSingleObject(h, wait.as_millis() as u32) == 0;
        CloseHandle(h);
        done
    }
}
/// 旧程序以这个身份再跑一次：等自己的前身退出，打开新后台，没起来就换回来。args: pid 版本 程序路径 [--headless]
pub fn guard(args: &[String], port: u16) {
    let (Some(pid), Some(want), Some(exe)) = (args.first().and_then(|p| p.parse().ok()), args.get(1), args.get(2).map(PathBuf::from)) else { return };
    let log = |text: &str| { let _ = std::fs::write(crate::store::data_dir().join("update.log"), format!("{} {want} {text}\n", crate::store::now())); };
    if !gone(pid, Duration::from_secs(15)) { log("旧后台没有退出"); return; }
    let start = || { let mut c = Command::new(&exe); c.args(args.get(3)).creation_flags(CREATE_NO_WINDOW); c.spawn() };
    let mut child = start();
    let until = Instant::now() + Duration::from_secs(30);
    while child.is_ok() && Instant::now() < until {
        if crate::running_version(port).as_deref().and_then(version) == version(want) { log("已更新"); return; }
        if child.as_mut().is_ok_and(|c| c.try_wait().ok().flatten().is_some()) { break; }
        std::thread::sleep(Duration::from_millis(300));
    }
    if let Ok(c) = child.as_mut() { let _ = c.kill(); let _ = c.wait(); }
    let failed = beside(&exe, "bad");
    let _ = std::fs::remove_file(&failed);
    let back = std::fs::rename(&exe, &failed).and_then(|_| std::env::current_exe()).and_then(|me| std::fs::rename(me, &exe));
    log(if back.is_ok() { "新后台没起来，已换回旧版" } else { "新后台没起来，换回旧版也失败" });
    let _ = start();
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn names_and_versions() {
        let v = |n: &str| package_version(Path::new(n)).map(str::to_string);
        assert_eq!(v("S:/x/AX曲库后台-2.6.11-Windows（含FFmpeg）.zip").as_deref(), Some("2.6.11"));
        for n in ["AX曲库后台-2.6-Windows.zip", "AX-Suno-Premiere-1.5.48-hot.zip", "AX曲库后台-2.6.11-Windows.zip.partial", ""] { assert!(v(n).is_none(), "{n}"); }
        assert!(version("2.6.11") > version("2.6.9-rust") && version("2.6.10") > version("2.6.9"));
    }
    #[test]
    fn swap_keeps_old_and_recovers() {
        let d = std::env::temp_dir().join(format!("ax-swap-{}-{}", std::process::id(), crate::store::now()));
        std::fs::create_dir_all(&d).unwrap();
        let (a, n, o) = (d.join("a.exe"), d.join("a.new.exe"), d.join("a.old.exe"));
        std::fs::write(&a, "1").unwrap(); std::fs::write(&n, "2").unwrap();
        swap(&a, &n, &o).unwrap();
        assert_eq!((std::fs::read_to_string(&a).unwrap(), std::fs::read_to_string(&o).unwrap()), ("2".into(), "1".into()));
        assert!(swap(&a, &n, &o).is_err());
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "2", "换不上时原程序还在");
        std::fs::remove_dir_all(d).unwrap();
    }
}
