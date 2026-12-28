//! Mac 上的对应实现：和 Windows 版同名同用法，别的文件只换引用。只用系统自带的命令和接口。
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

/// Windows 用来不弹黑窗口的参数，Mac 没有这回事
pub trait CommandExt { fn creation_flags(&mut self, _: u32) -> &mut Self; }
impl CommandExt for Command { fn creation_flags(&mut self, _: u32) -> &mut Self { self } }

/// 跑一个系统命令，拿它的输出；失败是 None
pub fn run(exe: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(exe).args(args).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}
pub fn home() -> PathBuf { PathBuf::from(std::env::var_os("HOME").unwrap_or_default()) }

// ---------- 进程 ----------
/// 从 pid 往下的整棵进程树。table 每行是「进程 父进程」
fn family(table: &str, root: u32) -> Vec<u32> {
    let rows: Vec<(u32, u32)> = table.lines().filter_map(|l| {
        let mut n = l.split_whitespace().map(|v| v.parse().ok());
        Some((n.next()??, n.next()??))
    }).collect();
    let mut all = vec![root];
    let mut at = 0;
    while at < all.len() {
        for (pid, parent) in &rows { if *parent == all[at] && !all.contains(pid) { all.push(*pid); } }
        at += 1;
    }
    all
}
pub fn end_tree(pid: u32) {
    let Some(table) = run("/bin/ps", &["-axo", "pid=,ppid="]) else { return };
    let list: Vec<String> = family(&table, pid).iter().map(u32::to_string).collect();
    let mut args = vec!["-9"];
    args.extend(list.iter().map(String::as_str));
    let _ = run("/bin/kill", &args);
}
/// 放开时把子进程和它开的程序一起收掉
pub struct Job(u32);
impl Job { pub fn holding(child: &Child) -> Result<Job, String> { Ok(Job(child.id())) } }
impl Drop for Job {
    fn drop(&mut self) {
        // 已经结束的编号可能被别的程序用上，只收确实还是自己开的
        let own = run("/bin/ps", &["-o", "ppid=", "-p", &self.0.to_string()]).and_then(|p| p.trim().parse().ok());
        if own == Some(std::process::id()) { end_tree(self.0); }
    }
}
/// 本机哪个进程在监听这个端口
pub fn listening_pid(port: u16) -> Option<u32> {
    run("/usr/sbin/lsof", &["-nP", "-t", &format!("-iTCP@127.0.0.1:{port}"), "-sTCP:LISTEN"])?.lines().next()?.trim().parse().ok()
}

// ---------- 找程序 ----------
/// 双击打开的程序拿不到终端里的 PATH，常见安装位置要自己加上
pub fn paths() -> Vec<PathBuf> {
    let mut all = vec![home().join(".local/bin"), home().join(".kimi-code/bin"), "/opt/homebrew/bin".into(), "/usr/local/bin".into()];
    all.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_else(|| "/usr/bin:/bin:/usr/sbin:/sbin".into())));
    all
}
pub fn tool(name: &str) -> Option<PathBuf> {
    let mut found: Vec<PathBuf> = paths().into_iter().map(|d| d.join(name)).collect();
    if name == "codex" { found.push("/Applications/Codex.app/Contents/Resources/codex".into()); }
    if name == "claude" {
        // Claude 桌面版自带的
        for version in std::fs::read_dir(home().join("Library/Application Support/Claude/claude-code")).into_iter().flatten().flatten() {
            found.push(version.path().join("claude.app/Contents/MacOS/claude"));
            found.push(version.path().join("claude"));
        }
    }
    found.into_iter().find(|p| p.is_file())
}
/// 找 Edge / Chrome。桥接和登录用同一个，才是同一份登录
pub fn browser() -> Option<PathBuf> {
    ["Microsoft Edge", "Google Chrome"].iter()
        .flat_map(|n| [PathBuf::from("/Applications"), home().join("Applications")].map(|d| d.join(format!("{n}.app/Contents/MacOS/{n}"))))
        .find(|p| p.is_file())
}
/// 在「终端」里打开一个要用户自己操作的命令
pub fn terminal(exe: &Path, args: &[&str]) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let quote = |s: &str| format!("'{}'", s.replace('\'', "'\\''"));
    let file = crate::store::data_dir().join("login.command");
    let line = std::iter::once(quote(&exe.to_string_lossy())).chain(args.iter().map(|a| quote(a))).collect::<Vec<_>>().join(" ");
    std::fs::write(&file, format!("#!/bin/sh\nexec {line}\n"))?;
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700))?;
    Command::new("/usr/bin/open").arg(&file).spawn().map(|_| ())
}

// ---------- 剪贴板 ----------
pub mod clip {
    use std::io::Write;
    use std::process::{Command, Stdio};
    /// 把文字放进系统剪贴板。只写不读
    pub fn copy(text: &str) -> Result<(), String> {
        if text.trim().is_empty() || text.contains('\0') { return Err("没有可复制的文字。".into()); }
        if text.len() > 20_000 { return Err("文字太长，没有复制。".into()); }
        let fail = |_| "没能写入剪贴板，请再点一次。".to_string();
        let mut child = Command::new("/usr/bin/pbcopy").env("LC_CTYPE", "UTF-8").stdin(Stdio::piped()).spawn().map_err(fail)?;
        if let Some(mut input) = child.stdin.take() { input.write_all(text.as_bytes()).map_err(fail)?; }
        if child.wait().map_err(fail)?.success() { Ok(()) } else { Err("没能写入剪贴板，请再点一次。".into()) }
    }
}

// ---------- 这台电脑的情况 ----------
pub mod device {
    use super::run;
    /// Windows 注册表里才有的东西；管理员身份认的是 Windows 电脑
    pub fn reg(_: &str, _: &str) -> String { String::new() }
    pub fn host() -> String { run("/usr/sbin/scutil", &["--get", "ComputerName"]).unwrap_or_default() }
    pub fn system() -> (String, String) {
        let get = |k: &str| run("/usr/bin/sw_vers", &[k]).unwrap_or_default();
        (format!("macOS {}", get("-productVersion")), get("-buildVersion"))
    }
    /// 主板指纹第一版不做，留空就不参与克隆判断
    pub fn seal(_: &str) -> String { String::new() }
    /// 正在运行的 Premiere 版本；没运行是 None，读不到版本是空字符串
    pub fn premiere() -> Option<String> {
        let table = run("/bin/ps", &["-axo", "comm="])?;
        let exe = table.lines().find(|l| l.rsplit('/').next().is_some_and(|n| n.starts_with("Adobe Premiere Pro")))?;
        let info = exe.split(".app/").next().map(|app| format!("{app}.app/Contents/Info"));
        Some(info.and_then(|p| run("/usr/bin/defaults", &["read", &p, "CFBundleShortVersionString"])).unwrap_or_default())
    }
    pub fn memory_gb() -> u64 {
        run("/usr/sbin/sysctl", &["-n", "hw.memsize"]).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0) >> 30
    }
}

// ---------- 系统代理 ----------
pub fn proxy() -> Option<String> { proxy_of(&run("/usr/sbin/scutil", &["--proxy"])?) }
fn proxy_of(text: &str) -> Option<String> {
    let get = |key: &str| text.lines().find_map(|l| l.trim().strip_prefix(key)?.trim().strip_prefix(':').map(|v| v.trim().to_string()));
    ["HTTPS", "HTTP"].iter().find_map(|kind| {
        if get(&format!("{kind}Enable")).as_deref() != Some("1") { return None; }
        Some(format!("{}:{}", get(&format!("{kind}Proxy"))?, get(&format!("{kind}Port"))?))
    })
}

// ---------- 钥匙串：Suno 授权存在这里，硬盘上的文件只是个记号 ----------
#[link(name = "Security", kind = "framework")]
extern "C" {
    fn SecKeychainAddGenericPassword(chain: *const c_void, sl: u32, s: *const u8, al: u32, a: *const u8, pl: u32, p: *const c_void, item: *mut *mut c_void) -> i32;
    fn SecKeychainFindGenericPassword(chain: *const c_void, sl: u32, s: *const u8, al: u32, a: *const u8, pl: *mut u32, p: *mut *mut c_void, item: *mut *mut c_void) -> i32;
    fn SecKeychainItemModifyAttributesAndData(item: *mut c_void, attrs: *const c_void, len: u32, data: *const c_void) -> i32;
    fn SecKeychainItemDelete(item: *mut c_void) -> i32;
    fn SecKeychainItemFreeContent(attrs: *const c_void, data: *mut c_void) -> i32;
}
#[link(name = "CoreFoundation", kind = "framework")]
extern "C" { fn CFRelease(item: *const c_void); }
const SERVICE: &str = "AX Suno 曲库后台";
/// 换了数据目录的测试实例用自己的一份，不碰正式的登录
fn account() -> String { crate::store::data_dir().display().to_string() }
fn keychain_find(with: impl FnOnce(*mut c_void)) -> Option<Vec<u8>> {
    let who = account();
    let (mut len, mut data, mut item) = (0u32, std::ptr::null_mut(), std::ptr::null_mut());
    unsafe {
        if SecKeychainFindGenericPassword(std::ptr::null(), SERVICE.len() as u32, SERVICE.as_ptr(), who.len() as u32, who.as_ptr(), &mut len, &mut data, &mut item) != 0 { return None; }
        let bytes = if data.is_null() { Vec::new() } else { std::slice::from_raw_parts(data as *const u8, len as usize).to_vec() };
        if !data.is_null() { SecKeychainItemFreeContent(std::ptr::null(), data); }
        with(item);
        if !item.is_null() { CFRelease(item); }
        Some(bytes)
    }
}
/// 和 Windows 的加解密同一个用法：存进去返回记号，拿记号取回来
pub fn keychain(data: &[u8], protect: bool) -> Option<Vec<u8>> {
    const MARK: &[u8] = b"keychain";
    if !protect { return if data == MARK { keychain_find(|_| {}) } else { None }; }
    let mut rc = -1;
    let had = keychain_find(|item| rc = unsafe { SecKeychainItemModifyAttributesAndData(item, std::ptr::null(), data.len() as u32, data.as_ptr().cast()) }).is_some();
    if !had {
        let who = account();
        rc = unsafe { SecKeychainAddGenericPassword(std::ptr::null(), SERVICE.len() as u32, SERVICE.as_ptr(), who.len() as u32, who.as_ptr(), data.len() as u32, data.as_ptr().cast(), std::ptr::null_mut()) };
    }
    (rc == 0).then(|| MARK.to_vec())
}
pub fn keychain_clear() { keychain_find(|item| unsafe { SecKeychainItemDelete(item); }); }

// ---------- 试听：系统自带的 afplay。命令写法照 Windows 的 MCI，播放器那边不用改 ----------
#[derive(Default)]
struct Tape { file: PathBuf, head: Vec<u8>, start: u64, size: u64, rate: u64, align: u64, from: u64, to: u64, since: Option<std::time::Instant>, child: Option<Child> }
impl Tape {
    fn length(&self) -> u64 { self.size * 1000 / self.rate.max(1) }
    fn position(&self) -> u64 { self.since.map_or(self.from, |t| (self.from + t.elapsed().as_millis() as u64).min(self.to)) }
    fn halt(&mut self) {
        self.from = self.position();
        self.since = None;
        if let Some(mut c) = self.child.take() { let _ = c.kill(); let _ = c.wait(); }
    }
    fn running(&mut self) -> bool {
        let alive = self.child.as_mut().is_some_and(|c| matches!(c.try_wait(), Ok(None)));
        if !alive && self.child.is_some() { self.from = self.to; self.since = None; self.child = None; }
        alive
    }
}
thread_local! { static TAPE: std::cell::RefCell<Tape> = std::cell::RefCell::default(); }
/// WAV 的格式段、声音数据的位置和长度
fn wav_parts(b: &[u8], whole: u64) -> Option<(Vec<u8>, u64, u64)> {
    if b.get(..4)? != b"RIFF" || b.get(8..12)? != b"WAVE" { return None; }
    let (mut at, mut format) = (12usize, None);
    loop {
        let head = b.get(at..at + 8)?;
        let size = u32::from_le_bytes(head[4..8].try_into().ok()?) as usize;
        if &head[..4] == b"fmt " { format = Some(b.get(at + 8..at + 8 + size)?.to_vec()); }
        if &head[..4] == b"data" { return Some((format.filter(|f| f.len() >= 16)?, at as u64 + 8, (size as u64).min(whole.saturating_sub(at as u64 + 8)))); }
        at = at.checked_add(8)?.checked_add(size)?.checked_add(size & 1)?;
    }
}
pub fn mci(command: &str) -> Result<String, String> {
    use std::io::{Read, Seek, SeekFrom, Write};
    let io = |e: std::io::Error| e.to_string();
    TAPE.with(|t| {
        let mut t = t.borrow_mut();
        let words: Vec<&str> = command.split_whitespace().collect();
        match words.first().copied().unwrap_or("") {
            "open" => {
                let path = PathBuf::from(command.split('"').nth(1).ok_or("没有文件")?);
                let mut file = std::fs::File::open(&path).map_err(io)?;
                let whole = file.metadata().map_err(io)?.len();
                let mut top = Vec::new();
                Read::by_ref(&mut file).take(1 << 20).read_to_end(&mut top).map_err(io)?;
                let (head, start, size) = wav_parts(&top, whole).ok_or("只认 WAV 音频。")?;
                let word = |i: usize| u32::from_le_bytes([head[i], head[i + 1], head[i + 2], head[i + 3]]) as u64;
                let (rate, align) = (word(8), (word(12) & 0xffff).max(1));
                if rate == 0 { return Err("只认 WAV 音频。".into()); }
                t.halt();
                *t = Tape { file: path, start, size, rate, align, head, ..Default::default() };
                Ok(String::new())
            }
            "play" => {
                t.halt();
                let number = |after: &str| words.iter().position(|w| *w == after).and_then(|i| words.get(i + 1)).and_then(|v| v.parse::<u64>().ok());
                let from = number("from").unwrap_or(0).min(t.length());
                let to = number("to").unwrap_or(t.length()).clamp(from, t.length());
                // afplay 不能从中间放，把要放的那段另存一份
                let byte = |ms: u64| (ms * t.rate / 1000 / t.align * t.align).min(t.size);
                let (a, size) = (byte(from), byte(to) - byte(from));
                let part = t.file.with_file_name("preview-part.wav");
                let mut out = std::io::BufWriter::new(std::fs::File::create(&part).map_err(io)?);
                let mut top = Vec::new();
                top.extend(b"RIFF"); top.extend((20 + t.head.len() as u32 + size as u32).to_le_bytes()); top.extend(b"WAVEfmt ");
                top.extend((t.head.len() as u32).to_le_bytes()); top.extend(&t.head); top.extend(b"data"); top.extend((size as u32).to_le_bytes());
                out.write_all(&top).map_err(io)?;
                let mut file = std::fs::File::open(&t.file).map_err(io)?;
                file.seek(SeekFrom::Start(t.start + a)).map_err(io)?;
                std::io::copy(&mut file.take(size), &mut out).map_err(io)?;
                out.flush().map_err(io)?;
                t.child = Some(Command::new("/usr/bin/afplay").arg(&part).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map_err(io)?);
                (t.from, t.to, t.since) = (from, to, Some(std::time::Instant::now()));
                Ok(String::new())
            }
            "pause" => { t.halt(); Ok(String::new()) }
            "close" => {
                t.halt();
                if !t.file.as_os_str().is_empty() { let _ = std::fs::remove_file(t.file.with_file_name("preview-part.wav")); }
                *t = Tape::default();
                Ok(String::new())
            }
            "status" => Ok(match words.last().copied() {
                Some("length") => t.length().to_string(),
                Some("mode") => if t.running() { "playing".into() } else { "stopped".into() },
                _ => { t.running(); t.position().to_string() }
            }),
            _ => Ok(String::new()),
        }
    })
}

// ---------- 菜单 ----------
/// 没有「编辑」菜单，网页里的 Command+C / V 就不起作用
pub fn menu() {
    use objc2::{sel, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{NSApplication, NSMenu, NSMenuItem};
    use objc2_foundation::NSString;
    let Some(main) = MainThreadMarker::new() else { return };
    let bar = NSMenu::new(main);
    let groups = [
        // 退出走关窗口那条路，桥接才会一起收掉
        ("AX 曲库后台", vec![("退出", sel!(performClose:), "q")]),
        ("编辑", vec![("撤销", sel!(undo:), "z"), ("剪切", sel!(cut:), "x"), ("拷贝", sel!(copy:), "c"), ("粘贴", sel!(paste:), "v"), ("全选", sel!(selectAll:), "a")]),
    ];
    for (title, items) in groups {
        let menu = NSMenu::initWithTitle(NSMenu::alloc(main), &NSString::from_str(title));
        for (name, action, key) in items {
            unsafe { menu.addItemWithTitle_action_keyEquivalent(&NSString::from_str(name), Some(action), &NSString::from_str(key)); }
        }
        let holder = NSMenuItem::new(main);
        holder.setSubmenu(Some(&menu));
        bar.addItem(&holder);
    }
    NSApplication::sharedApplication(main).setMainMenu(Some(&bar));
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn whole_family_is_found() {
        let mut got = family("  10 1\n 20 10\n 30 20\n 40 1\nbad\n", 10);
        got.sort();
        assert_eq!(got, [10, 20, 30]);
    }
    #[test]
    fn reads_the_system_proxy() {
        assert_eq!(proxy_of("<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n}").as_deref(), Some("127.0.0.1:7890"));
        assert!(proxy_of("<dictionary> {\n  HTTPEnable : 0\n  HTTPProxy : x\n  HTTPPort : 1\n}").is_none());
    }
    #[test]
    fn wav_header() {
        let mut b = b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0".to_vec();
        b.extend([0u8; 16]); b.extend(b"data\x08\0\0\0"); b.extend([0u8; 4]);
        let (head, at, size) = wav_parts(&b, b.len() as u64).unwrap();
        assert_eq!((head.len(), at, size), (16, 44, 4), "没写完的文件按实际长度算");
    }
    #[test]
    fn reads_this_mac() {
        assert!(device::system().0.starts_with("macOS 1") && device::memory_gb() > 0);
        let me = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        assert_eq!(listening_pid(me.local_addr().unwrap().port()), Some(std::process::id()));
    }
}
