// 内嵌的 Suno 桥接：把精简版 Python 和原版桥接脚本释放到用户目录，由后台启动、看护、一起退出。
// 桥接脚本一行不改，端口仍是 17832，Premiere 面板的下载代码不用动。
use crate::store::{bad, data_dir, ApiError, ApiResult, Store};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read};
#[cfg(not(windows))]
use crate::mac::{listening_pid, CommandExt};
#[cfg(windows)]
use std::os::windows::{io::AsRawHandle, process::CommandExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

#[cfg(windows)]
const RUNTIME: &[u8] = include_bytes!("../assets/bridge-runtime.zip");
/// Mac 的运行包在编译时现做（mac/make_runtime.py），不进源码库
#[cfg(not(windows))]
const RUNTIME: &[u8] = include_bytes!("../assets/bridge-runtime-mac.zip");
const PYTHON: &str = if cfg!(windows) { "python/python.exe" } else { "python/bin/python3" };
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const MAX_RESTARTS: u32 = 3;
const WAKE: &str = include_str!("../assets/wake_login.py");
/// 下载凭证只有约 1 小时；剩不到 5 分钟就提前换
const RENEW_BEFORE: i64 = 300;

struct Running {
    child: Child,
    since: Instant,
    /// 关掉这个句柄（包括后台崩溃、被结束），系统会把桥接和它正在录制的浏览器一起收掉
    _job: Job,
}

#[derive(Default)]
struct Inner {
    running: Option<Running>,
    message: String,
    restarts: u32,
}

pub struct Bridge {
    pub port: u16,
    store: Arc<Store>,
    inner: Mutex<Inner>,
    /// 释放文件只允许一个线程做
    unpack: Mutex<()>,
    /// 续期同一时间只做一次
    renewing: Mutex<()>,
}

// ---------- Windows 作业对象 ----------
#[cfg(not(windows))]
pub use crate::mac::Job;
#[cfg(windows)]
pub struct Job(windows_sys::Win32::Foundation::HANDLE);
#[cfg(windows)]
unsafe impl Send for Job {}
#[cfg(windows)]
impl Job {
    pub fn holding(child: &Child) -> Result<Job, String> {
        use windows_sys::Win32::System::JobObjects::*;
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() { return Err(std::io::Error::last_os_error().to_string()); }
            let job = Job(handle);
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let size = std::mem::size_of_val(&info) as u32;
            if SetInformationJobObject(handle, JobObjectExtendedLimitInformation, &info as *const _ as *const _, size) == 0
                || AssignProcessToJobObject(handle, child.as_raw_handle() as _) == 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
            Ok(job)
        }
    }
}
#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) { unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0); } }
}

// ---------- 释放运行包 ----------
fn fingerprint(bytes: &[u8]) -> String {
    let hash = bytes.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ *b as u64).wrapping_mul(0x0000_0100_0000_01b3));
    format!("{hash:016x}")
}

fn unpack_to(root: &Path, bytes: &[u8]) -> Result<PathBuf, String> {
    let name = fingerprint(bytes);
    let target = root.join(&name);
    if target.join(".ok").is_file() { return Ok(target); }
    let temp = root.join(format!("{name}.tmp-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&temp);
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| e.to_string())?;
    archive.extract(&temp).map_err(|e| format!("释放桥接文件失败：{e}"))?;
    std::fs::write(temp.join(".ok"), b"ok").map_err(|e| e.to_string())?;
    // 上次释放到一半的残留没有 .ok，可以直接换掉
    let _ = std::fs::remove_dir_all(&target);
    std::fs::rename(&temp, &target).map_err(|e| format!("释放桥接文件失败：{e}"))?;
    // 清理旧版本；还在被占用的删不掉就算了
    for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
        if entry.path() != target { let _ = std::fs::remove_dir_all(entry.path()); }
    }
    Ok(target)
}

impl Bridge {
    pub fn new(store: Arc<Store>) -> Self {
        let port = std::env::var("AX_BRIDGE_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(17832);
        Bridge { port, store, inner: Mutex::new(Inner::default()), unpack: Mutex::new(()), renewing: Mutex::new(()) }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> { self.inner.lock().unwrap_or_else(|e| e.into_inner()) }

    pub fn auto_start(&self) -> bool {
        self.store.load_config().get("bridgeAuto").and_then(Value::as_bool).unwrap_or(true)
    }

    fn runtime(&self) -> Result<PathBuf, String> {
        let _guard = self.unpack.lock().unwrap_or_else(|e| e.into_inner());
        unpack_to(&data_dir().join("bridge-runtime"), RUNTIME)
    }

    /// 桥接脚本目录：exe 旁边的 bridge-override 里有同名脚本就优先用（Suno 改版时临时换 suno_dl.py）
    fn scripts(runtime: &Path) -> PathBuf {
        let custom = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join("bridge-override")));
        match custom {
            Some(dir) if ["bridge_server.py", "suno_dl.py", "cdp_cookie.py"].iter().all(|f| dir.join(f).is_file()) => dir,
            _ => runtime.join("bridge"),
        }
    }

    fn python(runtime: &Path, script: &Path) -> Command {
        let home = runtime.join("python");
        let mut cmd = Command::new(runtime.join(PYTHON));
        // 后台目录和 winget 的快捷目录也算进 PATH，方便找到 ffmpeg
        let mut paths: Vec<PathBuf> = Vec::new();
        if let Some(dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)) { paths.push(dir); }
        if let Ok(local) = std::env::var("LOCALAPPDATA") { paths.push(Path::new(&local).join("Microsoft/WinGet/Links")); }
        #[cfg(not(windows))]
        {
            paths.extend(crate::mac::paths());
            // 桥接脚本认这两个变量：用哪个浏览器、系统的根证书在哪
            if let Some(exe) = crate::mac::browser() { cmd.env("SUNO_DL_BROWSER", exe); }
            cmd.env("SSL_CERT_FILE", "/etc/ssl/cert.pem");
        }
        paths.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()));
        if let Ok(joined) = std::env::join_paths(paths) { cmd.env("PATH", joined); }
        cmd.arg("-u").arg(script)
            .current_dir(script.parent().unwrap_or(runtime))
            .env("PYTHONHOME", &home).env_remove("PYTHONPATH").env_remove("PYTHONSTARTUP")
            .env("PYTHONUTF8", "1").env("PYTHONNOUSERSITE", "1").env("PYTHONDONTWRITEBYTECODE", "1")
            .env_remove("AX_BRIDGE_OPEN_BROWSER")
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null());
        cmd
    }

    fn call(&self, path: &str, seconds: u64) -> Option<Value> {
        let agent = ureq::Agent::new_with_config(ureq::Agent::config_builder().proxy(None).timeout_global(Some(Duration::from_secs(seconds))).build());
        let mut reply = agent.get(&format!("http://127.0.0.1:{}{path}", self.port)).call().ok()?;
        serde_json::from_str(&reply.body_mut().read_to_string().ok()?).ok()
    }

    fn health(&self) -> Option<Value> {
        self.call("/health", 4).filter(|h| h["service"].as_str() == Some("ax-suno-bridge"))
    }

    fn forward<R: Read + Send + 'static>(&self, stream: Option<R>) {
        let Some(stream) = stream else { return };
        let store = self.store.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stream).lines().map_while(Result::ok) {
                let line = line.trim();
                // 登录信息哪怕打了码也不进日志
                if line.is_empty() || line.contains("====") || line.to_lowercase().contains("cookie") { continue; }
                store.log(format!("桥接 {line}"));
            }
        });
    }

    fn spawn(&self) -> Result<Running, String> {
        let runtime = self.runtime()?;
        let mut child = Self::python(&runtime, &Self::scripts(&runtime).join("bridge_server.py"))
            .env("AX_BRIDGE_PORT", self.port.to_string())
            .stdout(Stdio::piped()).stderr(Stdio::piped())
            .spawn().map_err(|e| format!("桥接启动失败：{e}"))?;
        let job = match Job::holding(&child) {
            Ok(job) => job,
            Err(e) => { let _ = child.kill(); return Err(format!("桥接启动失败：{e}")); }
        };
        self.forward(child.stdout.take());
        self.forward(child.stderr.take());
        Ok(Running { child, since: Instant::now(), _job: job })
    }

    /// 启动；已经有桥接在跑（包括旧版 bat 启动的）就直接用
    pub fn start(&self) -> ApiResult<()> {
        if self.lock().running.is_some() { return Ok(()); }
        if self.health().is_some() {
            self.store.log(format!("端口 {} 已有 Suno 桥接在运行，直接使用。", self.port));
            self.lock().message.clear();
            return Ok(());
        }
        if std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], self.port).into(), Duration::from_millis(500)).is_ok() {
            let message = format!("端口 {} 被别的程序占用，桥接起不来。", self.port);
            self.lock().message = message.clone();
            return bad(message);
        }
        // 先准备好文件再拿锁，首次释放时界面不会卡住
        if let Err(e) = self.runtime() { self.lock().message = e.clone(); return Err(ApiError::Internal(e)); }
        let mut inner = self.lock();
        if inner.running.is_some() { return Ok(()); }
        match self.spawn() {
            Ok(running) => { inner.running = Some(running); inner.message.clear(); inner.restarts = 0; Ok(()) }
            Err(e) => { inner.message = e.clone(); Err(ApiError::Internal(e)) }
        }
    }

    pub fn stop(&self) -> ApiResult<()> {
        let running = self.lock().running.take();
        match running {
            Some(mut r) => {
                drop(r._job);
                let _ = r.child.wait();
                self.store.log("Suno 桥接已停止。");
                Ok(())
            }
            None if self.health().is_some() => bad("现在用的是单独启动的旧桥接，后台不能替你关。"),
            None => Ok(()),
        }
    }

    /// 后台退出时收掉内置桥接
    #[cfg(not(windows))]
    pub fn end(&self) { drop(self.lock().running.take()); }

    /// 结束单独启动的旧桥接，换成内置的（界面上确认过才会调）
    fn takeover(&self) -> ApiResult<()> {
        if self.lock().running.is_some() { return Ok(()); }
        // 只有应答自己是 AX 桥接的才结束，端口上是别的程序就不动
        if let Some(h) = self.health() {
            let Some(pid) = listening_pid(self.port) else { return bad("找不到旧桥接的进程，请重启电脑后再试。"); };
            #[cfg(not(windows))]
            crate::mac::end_tree(pid);
            #[cfg(windows)]
            run_quiet("taskkill.exe", &["/PID", &pid.to_string(), "/T", "/F"]).map_err(ApiError::Internal)?;
            self.store.log("已结束旧版 Suno 桥接。");
            // 旧版开机自启固定用默认端口；撤掉它，免得下次开机又抢端口
            #[cfg(not(windows))]
            let _ = h;
            #[cfg(windows)]
            if self.port == 17832 && h["autostart"].as_bool() == Some(true) {
                match run_quiet("reg.exe", &["delete", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/v", "AXSunoBridge", "/f"]) {
                    Ok(_) => self.store.log("已撤掉旧版桥接的开机自启。"),
                    Err(e) => self.store.log(format!("旧版桥接的开机自启没撤掉：{e}")),
                }
            }
            for _ in 0..20 {
                if listening_pid(self.port).is_none() { break; }
                std::thread::sleep(Duration::from_millis(200));
            }
        }
        self.start()
    }

    /// 看护线程：桥接意外退出时自动拉起，连续失败 3 次就停下来报错
    pub fn watch(self: Arc<Self>) {
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(2));
            let mut inner = self.lock();
            let Some(r) = inner.running.as_mut() else { continue };
            let Ok(Some(status)) = r.child.try_wait() else { continue };
            if r.since.elapsed() > Duration::from_secs(60) { inner.restarts = 0; }
            inner.running = None;
            inner.restarts += 1;
            self.store.log(format!("Suno 桥接意外退出（{status}）。"));
            if inner.restarts > MAX_RESTARTS {
                inner.message = "桥接连续退出，已停止重试。看运行日志，或点「启动」再试。".into();
                continue;
            }
            match self.spawn() {
                Ok(running) => inner.running = Some(running),
                Err(e) => inner.message = e,
            }
        });
    }

    /// 看护线程：登录窗口开着时，凭证快到期就提前换好，下载时不用等
    pub fn keep_login(self: Arc<Self>) {
        std::thread::spawn(move || {
            let mut failed = false;
            loop {
                // 失败后隔 10 分钟再试，免得一直刷新登录页
                std::thread::sleep(Duration::from_secs(if failed { 600 } else { 20 }));
                let Some(h) = self.health() else { failed = false; continue };
                let due = h["cookieConfigured"].as_bool() == Some(true) && h["renewable"].as_bool() == Some(true)
                    && h["loginLeft"].as_i64().map_or(true, |left| left < RENEW_BEFORE);
                if !due { failed = false; continue; }
                match self.renew(false) {
                    Ok(_) => { failed = false; self.store.log("下载登录已自动续期。"); }
                    Err(ApiError::Bad(e) | ApiError::Internal(e)) => { failed = true; self.store.log(format!("下载登录没续上：{e}")); }
                }
            }
        });
    }

    /// 换一份新的下载凭证并存进桥接。open：登录窗口没开就先打开它
    fn renew(&self, open: bool) -> ApiResult<Value> {
        let _guard = self.renewing.lock().unwrap_or_else(|e| e.into_inner());
        let Some(h) = self.health() else { return bad("桥接没有响应，先启动桥接。") };
        if h["renewable"].as_bool() == Some(false) {
            if !open { return bad("登录窗口没有打开。先点「登录 Suno」或「打开登录窗口」。"); }
            self.login()?;
        }
        // 先让登录页拿到新凭证；拿不到就不去读，免得把别的凭证存进去
        let runtime = self.runtime().map_err(ApiError::Internal)?;
        let script = runtime.join("wake_login.py");
        std::fs::write(&script, WAKE).map_err(|e| ApiError::Internal(format!("续期脚本写不进去：{e}")))?;
        let out = Self::python(&runtime, &script).arg(Self::scripts(&runtime)).arg(RENEW_BEFORE.to_string()).output()
            .map_err(|e| ApiError::Internal(format!("续期没有运行起来：{e}")))?;
        let reply: Value = serde_json::from_slice(&out.stdout).unwrap_or(json!({}));
        if reply["ok"].as_bool() != Some(true) {
            return match reply["reason"].as_str() {
                Some("signed-out") => bad("登录窗口里的 Suno 没有登录，或网络连不上。请在登录窗口里登录 suno.com 后重试。"),
                other => bad(format!("登录窗口没有响应（{}）。关掉它，再点「打开登录窗口」。", other.unwrap_or("没有返回结果"))),
            };
        }
        match self.call("/renew", 40) {
            Some(r) if r["ok"].as_bool() == Some(true) => Ok(json!({"ok": true, "loginLeft": r["loginLeft"]})),
            Some(r) => bad(r["message"].as_str().unwrap_or("没读到登录信息。").to_string()),
            None => bad("桥接没有响应，先启动桥接。"),
        }
    }

    pub fn status(&self) -> Value {
        let health = self.health();
        let auto = self.auto_start();
        let inner = self.lock();
        let (state, mode) = match (&inner.running, &health) {
            (Some(_), Some(_)) => ("running", "embedded"),
            (Some(r), None) if r.since.elapsed() < Duration::from_secs(20) => ("starting", "embedded"),
            (Some(_), None) => ("error", "embedded"),
            (None, Some(_)) => ("running", "external"),
            (None, None) if inner.message.is_empty() => ("stopped", ""),
            (None, None) => ("error", ""),
        };
        let message = if state == "error" && inner.message.is_empty() { "桥接没有响应，点「重启」试试。".to_string() } else { inner.message.clone() };
        let h = health.unwrap_or(json!({}));
        // 只挑界面要用的字段，登录信息（打码的也算）不往外给
        json!({"ok": true, "state": state, "mode": mode, "port": self.port, "auto": auto, "message": message, "version": h["version"],
               "ffmpeg": h["ffmpeg"], "chrome": h["chrome"], "loggedIn": h["cookieConfigured"], "loginLeft": h["loginLeft"],
               "renewable": h["renewable"], "legacyAutostart": h["autostart"]})
    }

    /// 打开独立的登录浏览器。不放进作业对象：关掉后台后登录窗口留着
    fn login(&self) -> ApiResult<Value> {
        let runtime = self.runtime().map_err(ApiError::Internal)?;
        let out = Self::python(&runtime, &Self::scripts(&runtime).join("cdp_cookie.py")).arg("open").output()
            .map_err(|e| ApiError::Internal(format!("打不开登录浏览器：{e}")))?;
        let reply: Value = serde_json::from_slice(&out.stdout).unwrap_or(json!({}));
        if reply["ok"].as_bool() != Some(true) {
            return bad(format!("打不开登录浏览器：{}", reply["error"].as_str().unwrap_or("没有返回结果")));
        }
        Ok(json!({"ok": true, "browser": reply["browser"]}))
    }

    pub fn post(&self, action: &str, body: &Value) -> ApiResult<Value> {
        match action {
            "start" => { self.start()?; Ok(self.status()) }
            "stop" => { self.stop()?; Ok(self.status()) }
            "restart" => { self.stop()?; self.start()?; Ok(self.status()) }
            "takeover" => { self.takeover()?; Ok(self.status()) }
            "auto" => {
                let mut cfg = self.store.load_config();
                cfg.insert("bridgeAuto".into(), json!(body["enabled"].as_bool() == Some(true)));
                self.store.save_config(&cfg);
                Ok(self.status())
            }
            "login" => self.login(),
            "renew" => self.renew(body["open"].as_bool() == Some(true)),
            // 先看登录状态，免得白等脚本超时
            "check" if self.health().map_or(false, |h| h["cookieConfigured"].as_bool() == Some(false)) =>
                bad("还没有保存登录。先点「登录 Suno」。"),
            "check" => match self.call("/check", 90) {
                Some(r) if r["ok"].as_bool() == Some(true) => Ok(json!({"ok": true, "who": r["who"]})),
                Some(r) => bad(r["message"].as_str().unwrap_or("登录校验失败。").to_string()),
                None => bad("桥接没有响应，先启动桥接。"),
            },
            _ => bad("没有这个接口。"),
        }
    }
}

#[cfg(windows)]
fn run_quiet(exe: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new(exe).args(args).creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null()).output().map_err(|e| e.to_string())?;
    if !out.status.success() { return Err(format!("{exe} 执行失败（{}）", out.status)); }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

/// 本机哪个进程在监听这个端口
#[cfg(windows)]
fn listening_pid(port: u16) -> Option<u32> { find_pid(&run_quiet("netstat.exe", &["-ano", "-p", "TCP"]).ok()?, port) }

#[cfg(windows)]
fn find_pid(table: &str, port: u16) -> Option<u32> {
    let local = format!("127.0.0.1:{port}");
    table.lines().map(|l| l.split_whitespace().collect::<Vec<_>>())
        // 不看状态列（会随系统语言变），远端是 0.0.0.0:0 的就是监听
        .find(|c| c.len() >= 5 && c[1] == local && c[2] == "0.0.0.0:0")
        .and_then(|c| c[c.len() - 1].parse().ok()).filter(|pid| *pid > 4)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn finds_only_the_listener() {
        let table = "  TCP    127.0.0.1:50000    127.0.0.1:17832    ESTABLISHED    11\r\n  TCP    127.0.0.1:17832    127.0.0.1:50000    ESTABLISHED    12\r\n  TCP    127.0.0.1:17832    0.0.0.0:0    LISTENING    27576\r\n";
        assert_eq!(find_pid(table, 17832), Some(27576));
        assert_eq!(find_pid(table, 1783), None);
    }

    #[test]
    fn runtime_unpacks_once_and_cleans_old() {
        let root = std::env::temp_dir().join(format!("ax-bridge-test-{}", std::process::id()));
        std::fs::create_dir_all(root.join("old-version")).unwrap();
        let dir = unpack_to(&root, RUNTIME).unwrap();
        for f in [PYTHON, "bridge/bridge_server.py", "bridge/suno_dl.py", "bridge/cdp_cookie.py"] {
            assert!(dir.join(f).is_file(), "缺 {f}");
        }
        assert!(!root.join("old-version").exists());
        // 没有 .ok 视为释放到一半，要重新释放
        std::fs::remove_file(dir.join(".ok")).unwrap();
        std::fs::remove_file(dir.join("bridge/suno_dl.py")).unwrap();
        assert!(unpack_to(&root, RUNTIME).unwrap().join("bridge/suno_dl.py").is_file());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
