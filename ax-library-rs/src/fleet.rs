//! 只写白名单快照。共享盘 I/O 永远不在界面或播放器线程执行。
use crate::store::now;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
// S 盘没映射或换了盘符时，用同一个共享的网络地址
// Mac 上用访达连上这个共享后，会出现在 /Volumes 里
#[cfg(not(windows))]
const ROOTS: [&str; 2] = ["/Volumes/Dramabox_HZ/Editor_Materials/LW/APP/小旺仔配乐", "/Volumes/Editor_Materials/LW/APP/小旺仔配乐"];
#[cfg(windows)]
const ROOTS: [&str; 2] = [r"S:\Editor_Materials\LW\APP\小旺仔配乐", r"\\DZ-HWZX\Dramabox_HZ\Editor_Materials\LW\APP\小旺仔配乐"];
/// 上报失败的原因，显示在本机页面
const REASONS: [&str; 4] = ["", "这台电脑连不上团队 S 盘，请检查盘符映射和网络", "S 盘上没有「小旺仔配乐」文件夹", "对「设备状态」文件夹没有写入权限"];
/// 隔离测试用：指定一个本机文件夹代替团队共享盘
fn test_root() -> Option<PathBuf> { std::env::var_os("AX_FLEET_TEST").map(PathBuf::from) }
fn target() -> Result<PathBuf, u8> {
    let mut why = 1;
    let roots = test_root().map_or_else(|| ROOTS.iter().map(PathBuf::from).collect(), |t| vec![t]);
    for root in &roots {
        if !root.is_dir() {
            if root.ancestors().last().is_some_and(|d| d.is_dir()) { why = 2; }
            continue;
        }
        let dir = root.join("设备状态");
        return if dir.is_dir() || fs::create_dir(&dir).is_ok() || dir.is_dir() { Ok(dir) } else { Err(3) };
    }
    Err(why)
}
#[derive(Default, Serialize, Deserialize, Clone, Debug)]
#[serde(default)] // 以后加字段，新旧版本互相都读得了
struct Report {
    id: String,
    /// 使用者自己填的备注名，不自动读取电脑名或账号
    name: String,
    /// 导入失败的分类，见 ui.html
    import_error: u8,
    at: i64,
    backend: String,
    panel: String,
    pr: String,
    active: bool,
    bridge: bool,
    ffmpeg: bool,
    chrome: bool,
    expired: bool,
    preview: u8,
    preview_at: i64,
    import_at: i64,
    imported: bool,
    played: bool,
    // ---- 2.6.23 起 ----
    /// 使用人员、部门、分组、备注：都是自己填的
    user: String,
    dept: String,
    group: String,
    note: String,
    /// 计算机名称、操作系统、系统版本：自动读取
    host: String,
    os: String,
    build: String,
    /// 桥接：0 旧版没报 1 正常 2 没开 3 启动中 4 异常
    bridge_state: u8,
    bridge_ver: String,
    /// 下载登录：0 不知道 1 正常 2 已到期 3 没登录过
    login: u8,
    /// Suno 账号：0 不知道 1 已登录 2 未登录
    suno: u8,
    /// Premiere 正在运行（插件面板不一定开着）
    pr_open: bool,
    /// 后台是正常退出的，不算失联
    closed: bool,
    /// 首次注册、最近一次没有任何异常的时间
    first: i64,
    ok_at: i64,
    /// 编号重复后换过新编号的时间
    rebound: i64,
    /// 主板指纹，只用来认克隆出来的电脑，不给界面
    seal: String,
    /// 最近的故障：（时间，类别，原因），类别见 ui.html
    log: Vec<(i64, u8, u8)>,
}
const LOG_KEEP: usize = 12;
/// 故障类别
const PREVIEW: u8 = 1;
const IMPORT: u8 = 2;
const BRIDGE: u8 = 3;
const LOGIN: u8 = 4;
const FFMPEG: u8 = 5;
const BROWSER: u8 = 6;
impl Report {
    /// 记一条故障。同一个原因 10 分钟内反复出现只算一次
    fn fail(&mut self, kind: u8, why: u8) {
        let t = now();
        if self.log.iter().any(|&(at, k, w)| k == kind && w == why && (0..600).contains(&(t - at))) { return; }
        self.log.push((t, kind, why));
        let extra = self.log.len().saturating_sub(LOG_KEEP);
        self.log.drain(..extra);
    }
    /// 现在有没有没解决的故障
    fn troubled(&self) -> bool {
        let day = now() - 86400;
        self.bridge_state == 4 || (self.bridge && (!self.ffmpeg || !self.chrome || self.expired))
            || (self.preview_at > day && !self.played) || (self.import_at > day && !self.imported)
    }
    /// 换一个新编号。keep：保留填过的资料；克隆出来的电脑上那些是原来那台的，要清掉
    fn renumber(&mut self, id: String, keep: bool) {
        let old = std::mem::take(self);
        *self = Report { seal: crate::device::seal(&id), id, backend: old.backend, panel: old.panel, pr: old.pr, host: old.host, os: old.os, build: old.build,
                         first: now(), rebound: now(), ..Default::default() };
        if keep { (self.name, self.user, self.dept, self.group, self.note) = (old.name, old.user, old.dept, old.group, old.note); }
    }
}
/// 管理员给别的电脑补填的资料，只存在管理员这台电脑上
#[derive(Default, Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
struct Label { name: String, user: String, dept: String, group: String, note: String }
type Labels = std::collections::BTreeMap<String, Label>;
#[derive(Default)]
struct Local {
    report: Report,
    admin: bool,
    enabled: bool,
    sent: i64,
    read: i64,
    rows: Vec<Report>,
    labels: Labels,
    /// 服务器上已发布的最新版本（插件，后台）
    released: (String, String),
    error: u8,
    read_error: bool,
}
static STATE: Mutex<Option<Local>> = Mutex::new(None);
fn locked() -> std::sync::MutexGuard<'static, Option<Local>> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}
fn admin() -> bool {
    use sha2::{Digest, Sha256};
    let guid = crate::device::reg(r"SOFTWARE\Microsoft\Cryptography", "MachineGuid").to_ascii_lowercase();
    !guid.is_empty()
        && Sha256::digest(format!("ax-admin-47/{guid}").as_bytes())
            .iter()
            .map(|v| format!("{v:02x}"))
            .collect::<String>()
            == "4d6d3bb575f70387083d5461571be2705b6032650de3b4a26122289b5f50dd3e"
}
fn valid_id(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn ver(s: &str) -> bool {
    s.len() <= 20
        && (2..=4).contains(&s.split('.').count())
        && s.split('.')
            .all(|x| !x.is_empty() && x.bytes().all(|b| b.is_ascii_digit()))
}
fn new_id() -> io::Result<String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|_| io::Error::other("rng"))?;
    Ok(b.iter().map(|v| format!("{v:02x}")).collect())
}
/// 设备编号：第一次运行时随机生成，存在本机，升级和重启都不变
fn identity(dir: &Path) -> io::Result<String> {
    fs::create_dir_all(dir)?;
    let p = dir.join("device-id");
    if p.try_exists()? {
        let id = fs::read_to_string(&p).unwrap_or_default().trim().to_string();
        if valid_id(&id) { return Ok(id); }
    }
    // 编号文件没了或坏了：先用另一份记录里的，免得同一台电脑重复注册
    let id = match saved(dir).id { id if valid_id(&id) => id, _ => new_id()? };
    fs::write(&p, &id)?;
    Ok(id)
}
fn saved(dir: &Path) -> Report {
    fs::read(dir.join("device.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}
/// 编号文件的创建时间就是首次注册时间
fn registered(dir: &Path) -> i64 {
    fs::metadata(dir.join("device-id")).and_then(|m| m.created()).ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or_else(now, |d| d.as_secs() as i64)
}
fn folder() -> PathBuf {
    if cfg!(windows) { PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap_or_default()).join("AX-Suno-Bridge") } else { crate::store::data_dir() }
}
/// 备注名：去掉控制字符，最多 20 个字
fn alias(s: &str) -> String { short(s, 20) }
fn short(s: &str, max: usize) -> String {
    s.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(max).collect()
}
/// 本机记住备注名和最近一次故障，重开后台不丢
fn remember(r: &Report) {
    let _ = fs::write(folder().join("device.json"), serde_json::to_vec(r).unwrap_or_default());
}
fn recall(dir: &Path, id: &str) -> Report {
    let mut r = saved(dir);
    let (seal, before) = (crate::device::seal(id), r.id.clone());
    // 整盘克隆到另一台电脑：编号一样，主板不一样，这台换新编号
    if before == id && !seal.is_empty() && !r.seal.is_empty() && r.seal != seal {
        if let Ok(new) = new_id() { if fs::write(dir.join("device-id"), &new).is_ok() { r.renumber(new, false); } }
    } else {
        r.id = id.into();
        if !seal.is_empty() { r.seal = seal; }
    }
    if r.first <= 0 { r.first = registered(dir); }
    r.name = alias(&r.name);
    (r.os, r.build) = crate::device::system();
    r.host = short(&crate::device::host(), 40);
    r.backend = env!("CARGO_PKG_VERSION").into();
    (r.panel, r.pr) = Default::default();
    (r.active, r.closed, r.pr_open) = (false, false, false);
    r
}
/// 共享盘上这个编号是不是已经被另一台电脑占着
fn taken(dir: &Path, r: &Report) -> bool {
    let Ok(f) = fs::File::open(dir.join(format!("{}.json", r.id))) else { return false };
    serde_json::from_reader::<_, Report>(f.take(LIMIT + 1)).is_ok_and(|o| !o.seal.is_empty() && !r.seal.is_empty() && o.seal != r.seal)
}
/// 一份报告最大多少字节
const LIMIT: u64 = 8192;
/// 清掉自己上次没写完的临时文件
fn tidy(dir: &Path, id: &str) {
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if valid_id(id) && name.starts_with(&format!("{id}.")) && name.ends_with(".tmp") { let _ = fs::remove_file(e.path()); }
    }
}
fn save(dir: &Path, r: &Report) -> io::Result<()> {
    if !valid_id(&r.id) {
        return Err(io::Error::other("id"));
    }
    let tmp = dir.join(format!("{}.{}.tmp", r.id, now()));
    let mut f = fs::File::create_new(&tmp)?;
    f.write_all(&serde_json::to_vec(r)?)?;
    drop(f);
    fs::rename(&tmp, dir.join(format!("{}.json", r.id))).inspect_err(|_| { let _ = fs::remove_file(&tmp); })
}
/// 文件在共享盘上的写入时间（按服务器的时钟）
fn written(m: &fs::Metadata) -> i64 {
    m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs() as i64)
}
/// 本机时钟比服务器快多少秒：用刚写好的本机报告来量
fn skew(dir: &Path, id: &str) -> Option<i64> {
    let wrote = written(&fs::metadata(dir.join(format!("{id}.json"))).ok()?);
    (wrote > 0).then(|| now() - wrote)
}
/// skew：本机时钟减服务器时钟。所有电脑的时间都换算成本机时钟，才能和「现在」比
fn scan(dir: &Path, skew: i64) -> io::Result<Vec<Report>> {
    #[cfg(windows)]
    use std::os::windows::fs::MetadataExt;
    let mut rows = vec![];
    for e in fs::read_dir(dir)?.take(4096) {
        let e = e?;
        let p = e.path();
        if p.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Some(id) = p
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| valid_id(s))
        else {
            continue;
        };
        let Ok(m) = e.metadata() else { continue };
        #[cfg(windows)]
        if m.file_attributes() & 0x400 != 0 { continue; }
        if !m.is_file() || m.len() > LIMIT {
            continue;
        }
        let Ok(f) = fs::File::open(p.as_path()) else {
            continue;
        };
        let Ok(mut r) = serde_json::from_reader::<_, Report>(f.take(LIMIT + 1)) else {
            continue;
        };
        for t in [&mut r.name, &mut r.user, &mut r.dept, &mut r.group] { *t = alias(t); }
        for t in [&mut r.note, &mut r.host, &mut r.os, &mut r.build] { *t = short(t, 60); }
        r.seal.clear();
        if !ver(&r.bridge_ver) { r.bridge_ver.clear(); }
        // 各台电脑的时钟可能不准，以共享盘记下的写入时间为准；服务器的钟也可能不准，再加上时差
        let wrote = match written(&m) { 0 => 0, t => t + skew };
        if wrote > 0 && r.at > 0 && (wrote - r.at).abs() > 60 {
            let shift = wrote - r.at;
            for t in [&mut r.at, &mut r.preview_at, &mut r.import_at, &mut r.first, &mut r.ok_at, &mut r.rebound] { if *t > 0 { *t += shift; } }
            for e in &mut r.log { e.0 += shift; }
        }
        let at = r.at;
        for t in [&mut r.first, &mut r.ok_at, &mut r.rebound] { if *t < 0 || *t > at + 1 { *t = 0; } }
        r.log.retain(|e| e.0 > 0 && e.0 <= at + 1);
        r.log.truncate(LOG_KEEP);
        if r.id == id
            && r.at > 0
            && r.preview <= 40
            && r.import_error <= 40
            && ver(&r.backend)
            && [&r.panel, &r.pr].iter().all(|s| s.is_empty() || ver(s))
            && [r.preview_at, r.import_at]
                .iter()
                .all(|&t| t >= 0 && t <= r.at + 1)
        {
            rows.push(r)
        }
    }
    Ok(rows)
}
pub fn panel(v: &str, pr: &str, event: &str, reason: u8) {
    if let Some(l) = locked().as_mut() {
        let r = &mut l.report;
        if ver(v) {
            r.panel = v.into();
            r.pr = if ver(pr) { pr.into() } else { String::new() };
        }
        match event {
            "error" => {
                r.import_at = now();
                r.import_error = reason.min(40);
                r.imported = false;
                r.fail(IMPORT, r.import_error);
                remember(r)
            }
            "done" => { r.imported = true; remember(r) }
            _ => {}
        }
    }
}
pub fn preview(stage: &str) {
    let code = match stage {
        "未收到网页回报" => 1,
        "已有音源但没有音频数据" => 2,
        "音频网络错误" => 3,
        "播放器创建失败" => 4,
        "音频解码失败" | "音源不可用" | "媒体加载失败" => 5,
        "无法执行播放脚本" => 6,
        "" => 0,
        "未取得音源" => 7,
        "正在连接 Suno 网站" | "连接 Suno 网站超时" => 9,
        "连不上 Suno 网站" | "找不到 Suno 网站地址" => 10,
        "Suno 网站证书异常" => 11,
        "Suno 网站拒绝访问" | "网页被转到其他地址" => 12,
        "正在启动播放组件" | "播放组件没有响应" | "播放组件意外退出" => 13,
        "网页加载中" => 14,
        "未找到可用播放按钮" => 15,
        _ => 8,
    };
    if let Some(l) = locked().as_mut() {
        let changed = code != 0 || !l.report.played;
        l.report.played = code == 0;
        if code != 0 {
            l.report.preview = code;
            l.report.preview_at = now();
            l.report.fail(PREVIEW, code);
        }
        // 播放中每次进度都会到这里，只在结果变化时写盘
        if changed { remember(&l.report); }
    }
}
fn health(r: &mut Report, b: &Value) {
    let before = (r.bridge_state, r.bridge && !r.ffmpeg, r.bridge && !r.chrome, r.login);
    r.bridge = b["state"] == "running";
    r.bridge_state = match b["state"].as_str() { Some("running") => 1, Some("stopped") => 2, Some("starting") => 3, _ => 4 };
    if let Some(v) = b["version"].as_str().filter(|v| ver(v)) { r.bridge_ver = v.into(); }
    r.ffmpeg = b["ffmpeg"] == true || b["ffmpeg"].as_str().is_some_and(|s| !s.is_empty());
    r.chrome = b["chrome"] == true || b["chrome"].as_str().is_some_and(|s| !s.is_empty());
    r.expired = b["loginLeft"].as_i64().is_some_and(|s| s <= 0);
    r.login = if !r.bridge { 0 } else if r.expired { 2 } else { match b["loggedIn"].as_bool() { Some(true) => 1, Some(false) => 3, None => 0 } };
    // 只在刚变坏的那一刻记一条
    if r.bridge_state == 4 && before.0 != 4 { r.fail(BRIDGE, 0); }
    if r.bridge && !r.ffmpeg && !before.1 { r.fail(FFMPEG, 0); }
    if r.bridge && !r.chrome && !before.2 { r.fail(BROWSER, 0); }
    if r.login == 2 && before.3 != 2 { r.fail(LOGIN, 0); }
}
/// 后台正常退出时补一次上报，管理员看到的是「已退出」而不是「失联」。最多等 1.5 秒，共享盘没反应也不耽误退出
pub fn leaving() {
    let Some(mut r) = locked().as_mut().filter(|l| l.enabled).map(|l| { l.enabled = false; l.report.clone() }) else { return };
    remember(&r);
    (r.at, r.closed, r.active) = (now(), true, false);
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || { if let Ok(dir) = target() { let _ = save(&dir, &r); } let _ = tx.send(()); });
    let _ = rx.recv_timeout(Duration::from_millis(1500));
}
/// 发布文件夹里最新的版本（插件，后台）
fn released(dir: &Path) -> (String, String) {
    let mut best = (String::new(), String::new());
    let num = |v: &str| v.split('.').map(|x| x.parse().unwrap_or(0)).collect::<Vec<u32>>();
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !name.ends_with(".zip") { continue; }
        for (head, best) in [("AX-Suno-Premiere-", &mut best.0), ("AX曲库后台-", &mut best.1)] {
            let Some(v) = name.strip_prefix(head).and_then(|t| t.split('-').next()).map(|v| v.trim_end_matches(".zip")) else { continue };
            if ver(v) && num(v) > num(best) { *best = v.into(); }
        }
    }
    best
}
pub fn start(app: Arc<crate::api::App>) {
    // 换了端口的是测试实例，不进团队的设备列表
    if app.port != 17881 && test_root().is_none() { return; }
    std::thread::spawn(move || run(app));
}
fn run(app: Arc<crate::api::App>) {
    let dir = folder();
    // 应用数据目录一时写不了就隔一会儿再试
    let id = loop {
        match identity(&dir) { Ok(id) => break id, Err(_) => std::thread::sleep(Duration::from_secs(30)) }
    };
    let enabled = matches!(fs::read(dir.join("report")).as_deref(), Ok(b"1"))
        || !dir.join("report").try_exists().unwrap_or(true);
    let admin = admin();
    let labels = fs::read(dir.join("device-labels.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    *locked() = Some(Local {
        admin,
        enabled,
        labels,
        report: recall(&dir, &id),
        ..Default::default()
    });
    let mut tidied = false;
    let mut ahead = 0;
    let mut kept = 0;
    remember(&locked().as_ref().unwrap().report);
    loop {
        let place = target();
        let mine = locked().as_ref().unwrap().report.clone();
        if let (Ok(dir), false) = (&place, tidied) { tidy(dir, &mine.id); tidied = true; }
        // 两台电脑同一个编号：先占着的那台保留，这台换新的
        if place.as_ref().is_ok_and(|dir| taken(dir, &mine)) {
            if let Ok(new) = new_id() {
                if fs::write(folder().join("device-id"), &new).is_ok() {
                    let mut state = locked();
                    let l = state.as_mut().unwrap();
                    l.report.renumber(new, false);
                    remember(&l.report);
                }
            }
        }
        if locked().as_ref().unwrap().enabled {
            let b = app.bridge.status();
            let active = crate::api::panel_recent();
            let suno = if app.suno.status()["connected"] == true { 1 } else { 2 };
            let premiere = crate::device::premiere();
            let snap = {
                let mut state = locked();
                let l = state.as_mut().unwrap();
                health(&mut l.report, &b);
                l.report.at = now();
                l.report.active = active;
                l.report.suno = suno;
                l.report.pr_open = premiere.is_some();
                // 面板没开过时，也能从正在运行的 PR 认出版本
                if let Some(v) = premiere.filter(|v| !active && ver(v)) { l.report.pr = v; }
                if !l.report.troubled() { l.report.ok_at = l.report.at; }
                if l.report.at - kept > 300 { kept = l.report.at; remember(&l.report); }
                l.enabled.then(|| l.report.clone())
            };
            if let Some(r) = snap {
                let error = match &place { Ok(dir) => if save(dir, &r).is_ok() { 0 } else { 3 }, Err(why) => *why };
                if let (0, Ok(dir)) = (error, &place) { ahead = skew(dir, &r.id).unwrap_or(ahead); }
                let mut state = locked();
                let l = state.as_mut().unwrap();
                l.error = error;
                if error == 0 {
                    l.sent = now()
                }
            }
        }
        if admin {
            let new = place.as_ref().ok().and_then(|dir| dir.parent()).map(released);
            let rows = place.map_err(|_| io::Error::other("dir")).and_then(|dir| scan(&dir, ahead));
            let mut state = locked();
            let l = state.as_mut().unwrap();
            l.read_error = rows.is_err();
            if let Some(new) = new { l.released = new; }
            if let Ok(rows) = rows {
                l.rows = rows;
                l.read = now()
            }
        }
        std::thread::sleep(Duration::from_secs(30));
    }
}
fn clean(v: &Value) -> Label {
    let t = |k: &str, max| short(v[k].as_str().unwrap_or(""), max);
    Label { name: t("name", 20), user: t("user", 20), dept: t("dept", 20), group: t("group", 20), note: t("note", 60) }
}
/// 管理员填过的以管理员的为准，没填的用那台电脑自己填的
fn named(r: &Report, labels: &Labels) -> Report {
    let mut r = r.clone();
    if let Some(l) = labels.get(&r.id) {
        for (to, from) in [(&mut r.name, &l.name), (&mut r.user, &l.user), (&mut r.dept, &l.dept), (&mut r.group, &l.group), (&mut r.note, &l.note)] {
            if !from.is_empty() { *to = from.clone(); }
        }
    }
    r
}
pub fn view(body: &Value) -> crate::store::ApiResult<Value> {
    let mut state = locked();
    let Some(l) = state.as_mut() else {
        return Ok(json!({"ok":true,"initError":true}));
    };
    if let Some(v) = body["enabled"].as_bool() {
        if fs::write(folder().join("report"), if v { "1" } else { "0" }).is_err() {
            return Ok(json!({"ok":false,"error":"本机上报设置保存失败"}));
        }
        l.enabled = v;
    }
    if let Some(v) = body["name"].as_str() {
        l.report.name = alias(v);
        remember(&l.report);
    }
    if body["profile"].is_object() {
        let v: Label = clean(&body["profile"]);
        let r = &mut l.report;
        (r.name, r.user, r.dept, r.group, r.note) = (v.name, v.user, v.dept, v.group, v.note);
        remember(r);
    }
    // 管理员给别的电脑填资料
    if let Some(id) = body["label"]["id"].as_str().filter(|id| l.admin && valid_id(id)) {
        let mut labels = l.labels.clone();
        labels.insert(id.into(), clean(&body["label"]));
        if fs::write(folder().join("device-labels.json"), serde_json::to_vec(&labels).unwrap_or_default()).is_err() {
            return Ok(json!({"ok":false,"error":"资料保存失败"}));
        }
        l.labels = labels;
    }
    if body["rebind"] == true {
        let new = new_id().ok().filter(|new| fs::write(folder().join("device-id"), new).is_ok());
        let Some(new) = new else { return Ok(json!({"ok":false,"error":"新编号保存失败"})) };
        l.report.renumber(new, true);
        remember(&l.report);
    }
    let rows: Vec<Report> = if l.admin { l.rows.iter().map(|r| named(r, &l.labels)).collect() } else { vec![] };
    let mut own = l.report.clone();
    own.seal.clear();
    Ok(
        json!({"ok":true,"id":l.report.id,"enabled":l.enabled,"admin":l.admin,"sent":l.sent,"read":l.read,"name":l.report.name,"error":l.error!=0,"why":REASONS[l.error.min(3) as usize],"readError":l.read_error,"rows":rows,"own":own,"released":{"panel":l.released.0,"backend":l.released.1},"now":now()}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roundtrip() {
        let d = std::env::temp_dir().join(format!("ax47-{}-{}", std::process::id(), now()));
        let id = identity(&d).unwrap();
        assert_eq!(id, identity(&d).unwrap());
        let mut r = Report {
            id,
            at: now(),
            backend: "2.6.10".into(),
            ..Default::default()
        };
        health(
            &mut r,
            &json!({"state":"running","chrome":"secret","ffmpeg":true,"loginLeft":-5,"cookie":"secret"}),
        );
        assert!(r.chrome && r.ffmpeg && r.expired && r.bridge);
        assert!(!serde_json::to_string(&r).unwrap().contains("secret"));
        save(&d, &r).unwrap();
        r.preview = 2;
        save(&d, &r).unwrap();
        fs::write(d.join("a".repeat(32) + ".json"), "oops").unwrap();
        let rows = scan(&d, 0).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].preview, 2);
        // 新版多出来的字段、旧版缺的字段都能读；时钟快一小时的电脑也看得到
        let mut raw = serde_json::to_value(&r).unwrap();
        raw["future"] = json!(1);
        raw.as_object_mut().unwrap().remove("name");
        raw["at"] = json!(now() + 3600);
        fs::write(d.join(format!("{}.json", r.id)), raw.to_string()).unwrap();
        let rows = scan(&d, 0).unwrap();
        assert!(rows.len() == 1 && (rows[0].at - now()).abs() < 60);
        // 服务器的钟慢 505 秒：刚上报的电脑仍算刚刚上报，一小时前的仍是一小时前
        let file = d.join(format!("{}.json", r.id));
        for (ago, at) in [(0, now()), (3600, now() - 3600)] {
            raw["at"] = json!(at);
            fs::write(&file, raw.to_string()).unwrap();
            let slow = std::time::SystemTime::now() - Duration::from_secs(505 + ago);
            fs::File::options().write(true).open(&file).unwrap().set_modified(slow).unwrap();
            if ago == 0 { assert!((skew(&d, &r.id).unwrap() - 505).abs() < 3); }
            assert!((now() - scan(&d, 505).unwrap()[0].at - ago as i64).abs() < 5);
        }
        fs::write(d.join(format!("{}.1.tmp", r.id)), "x").unwrap();
        tidy(&d, &r.id);
        assert!(!d.join(format!("{}.1.tmp", r.id)).exists());
        assert_eq!(alias(" 剪辑\n一号 "), "剪辑一号");
        r.pr = "<script>".into();
        save(&d, &r).unwrap();
        assert!(scan(&d, 0).unwrap().is_empty());
        r.id = "../".into();
        assert!(save(&d, &r).is_err());
        if std::env::var_os("CHECK_AX_ADMIN").is_some() {
            assert!(admin(), "需在指定管理员机运行此验收");
        }
    }
    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ax-{name}-{}-{}", std::process::id(), now()));
        fs::create_dir_all(&d).unwrap();
        d
    }
    #[test]
    fn id_survives_and_clones_get_a_new_one() {
        let d = temp("id");
        let id = identity(&d).unwrap();
        let mut r = recall(&d, &id);
        assert!(r.id == id && r.first > 0 && now() - r.first < 60 && !r.host.is_empty());
        (r.name, r.user, r.closed) = ("剪辑一号".into(), "小王".into(), true);
        let put = |r: &Report| fs::write(d.join("device.json"), serde_json::to_vec(r).unwrap()).unwrap();
        put(&r);
        // 重启、升级：编号、资料、注册时间都在
        let again = recall(&d, &identity(&d).unwrap());
        assert!(again.id == id && again.user == "小王" && again.first == r.first && !again.closed);
        // 编号文件坏了：从另一份记录找回，不重复注册
        fs::write(d.join("device-id"), "").unwrap();
        assert_eq!(identity(&d).unwrap(), id);
        // 整盘克隆到另一块主板：换新编号，不带走原来那台的名字
        if !r.seal.is_empty() {
            r.seal = "0".repeat(16);
            put(&r);
            let clone = recall(&d, &id);
            assert!(clone.id != id && valid_id(&clone.id) && clone.name.is_empty() && clone.rebound > 0);
            assert_eq!(identity(&d).unwrap(), clone.id);
        }
        // 共享盘上撞号；读不到指纹时不乱换
        let mut a = Report { id: id.clone(), seal: "a".into(), at: now(), backend: "2.6.23".into(), ..Default::default() };
        save(&d, &a).unwrap();
        assert!(!taken(&d, &a));
        a.seal = "b".into();
        assert!(taken(&d, &a));
        a.seal.clear();
        assert!(!taken(&d, &a));
    }
    #[test]
    fn faults_and_login() {
        let mut r = Report::default();
        health(&mut r, &json!({"state":"stopped"}));
        assert!(r.bridge_state == 2 && !r.troubled() && r.log.is_empty());
        health(&mut r, &json!({"state":"error"}));
        health(&mut r, &json!({"state":"error"}));
        assert!(r.troubled() && r.log.len() == 1 && r.log[0].1 == BRIDGE);
        health(&mut r, &json!({"state":"running","ffmpeg":true,"chrome":true,"loginLeft":0,"loggedIn":true,"version":"1.0.0"}));
        assert!(r.login == 2 && r.bridge_ver == "1.0.0" && r.log.len() == 2);
        health(&mut r, &json!({"state":"running","ffmpeg":true,"chrome":true,"loginLeft":900,"loggedIn":true}));
        assert!(r.login == 1 && !r.troubled());
        for i in 0..30 { r.fail(PREVIEW, i); }
        assert_eq!(r.log.len(), LOG_KEEP);
    }
    #[test]
    fn labels_releases_and_size() {
        let d = temp("rel");
        for f in ["AX-Suno-Premiere-1.5.9-hot.zip", "AX-Suno-Premiere-1.5.75-Windows（安装包）.zip", "AX曲库后台-2.6.22-Windows（含FFmpeg）.zip", "AX-Suno-Premiere-1.5.99.txt"] { fs::write(d.join(f), "").unwrap(); }
        assert_eq!(released(&d), ("1.5.75".into(), "2.6.22".into()));
        let full = "字".repeat(80);
        let mut r = Report { id: "a".repeat(32), at: now(), first: now(), backend: "2.6.23".into(), seal: "f".repeat(16), ..Default::default() };
        let l: Label = clean(&json!({"name":full,"user":full,"dept":full,"group":full,"note":full}));
        (r.name, r.user, r.dept, r.group, r.note, r.host, r.os) = (l.name.clone(), l.user, l.dept, l.group, l.note, "h".repeat(40), "o".repeat(60));
        for i in 0..20 { r.fail(PREVIEW, i); }
        save(&d, &r).unwrap();
        let rows = scan(&d, 0).unwrap();
        assert!(rows.len() == 1 && rows[0].log.len() == LOG_KEEP && rows[0].seal.is_empty());
        let labels = Labels::from([(r.id.clone(), Label { user: "小李".into(), ..Default::default() })]);
        let shown = named(&rows[0], &labels);
        assert!(shown.user == "小李" && shown.name == l.name);
    }
}
