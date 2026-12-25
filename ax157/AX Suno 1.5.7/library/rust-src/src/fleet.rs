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
const ROOTS: [&str; 2] = [r"S:\Editor_Materials\LW\APP\小旺仔配乐", r"\\DZ-HWZX\Dramabox_HZ\Editor_Materials\LW\APP\小旺仔配乐"];
/// 上报失败的原因，显示在本机页面
const REASONS: [&str; 4] = ["", "这台电脑连不上团队 S 盘，请检查盘符映射和网络", "S 盘上没有「小旺仔配乐」文件夹", "对「设备状态」文件夹没有写入权限"];
fn target() -> Result<PathBuf, u8> {
    let mut why = 1;
    for root in ROOTS {
        let root = Path::new(root);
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
}
#[derive(Default)]
struct Local {
    report: Report,
    admin: bool,
    enabled: bool,
    sent: i64,
    read: i64,
    rows: Vec<Report>,
    error: u8,
    read_error: bool,
}
static STATE: Mutex<Option<Local>> = Mutex::new(None);
fn locked() -> std::sync::MutexGuard<'static, Option<Local>> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}
fn admin() -> bool {
    use sha2::{Digest, Sha256};
    use windows_sys::Win32::System::Registry::*;
    let w = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
    let mut buf = [0u16; 80];
    let mut n = 160;
    let rc = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            w(r"SOFTWARE\Microsoft\Cryptography").as_ptr(),
            w("MachineGuid").as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buf.as_mut_ptr().cast(),
            &mut n,
        )
    };
    if rc != 0 {
        return false;
    }
    let guid = String::from_utf16_lossy(&buf)
        .trim_end_matches('\0')
        .to_ascii_lowercase();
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
fn identity(dir: &Path) -> io::Result<String> {
    fs::create_dir_all(dir)?;
    let p = dir.join("device-id");
    if !p.try_exists()? {
        let mut b = [0u8; 16];
        getrandom::fill(&mut b).map_err(|_| io::Error::other("rng"))?;
        let id = b.iter().map(|v| format!("{v:02x}")).collect::<String>();
        fs::File::create_new(&p)?.write_all(id.as_bytes())?;
    }
    let id = fs::read_to_string(p)?;
    if valid_id(&id) {
        Ok(id)
    } else {
        Err(io::Error::other("id"))
    }
}
fn folder() -> PathBuf {
    PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap_or_default()).join("AX-Suno-Bridge")
}
/// 备注名：去掉控制字符，最多 20 个字
fn alias(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(20).collect()
}
/// 本机记住备注名和最近一次故障，重开后台不丢
fn remember(r: &Report) {
    let _ = fs::write(folder().join("device.json"), serde_json::to_vec(r).unwrap_or_default());
}
fn recall(id: &str) -> Report {
    let old: Report = fs::read(folder().join("device.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    Report { id: id.into(), name: alias(&old.name), preview: old.preview, preview_at: old.preview_at, played: old.played,
             import_at: old.import_at, imported: old.imported, import_error: old.import_error,
             backend: env!("CARGO_PKG_VERSION").into(), ..Default::default() }
}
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
        if !m.is_file() || m.file_attributes() & 0x400 != 0 || m.len() > 2048 {
            continue;
        }
        let Ok(f) = fs::File::open(p.as_path()) else {
            continue;
        };
        let Ok(mut r) = serde_json::from_reader::<_, Report>(f.take(2049)) else {
            continue;
        };
        r.name = alias(&r.name);
        // 各台电脑的时钟可能不准，以共享盘记下的写入时间为准；服务器的钟也可能不准，再加上时差
        let wrote = match written(&m) { 0 => 0, t => t + skew };
        if wrote > 0 && r.at > 0 && (wrote - r.at).abs() > 60 {
            let shift = wrote - r.at;
            for t in [&mut r.at, &mut r.preview_at, &mut r.import_at] { if *t > 0 { *t += shift; } }
        }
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
            l.report.preview_at = now()
        }
        // 播放中每次进度都会到这里，只在结果变化时写盘
        if changed { remember(&l.report); }
    }
}
fn health(r: &mut Report, b: &Value) {
    r.bridge = b["state"] == "running";
    r.ffmpeg = b["ffmpeg"] == true || b["ffmpeg"].as_str().is_some_and(|s| !s.is_empty());
    r.chrome = b["chrome"] == true || b["chrome"].as_str().is_some_and(|s| !s.is_empty());
    r.expired = b["loginLeft"].as_i64().is_some_and(|s| s <= 0);
}
pub fn start(app: Arc<crate::api::App>) {
    // 换了端口的是测试实例，不进团队的设备列表
    if app.port != 17881 { return; }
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
    *locked() = Some(Local {
        admin,
        enabled,
        report: recall(&id),
        ..Default::default()
    });
    let mut tidied = false;
    let mut ahead = 0;
    loop {
        let place = target();
        if let (Ok(dir), false) = (&place, tidied) { tidy(dir, &id); tidied = true; }
        if locked().as_ref().unwrap().enabled {
            let b = app.bridge.status();
            let active = crate::api::panel_recent();
            let snap = {
                let mut state = locked();
                let l = state.as_mut().unwrap();
                health(&mut l.report, &b);
                l.report.at = now();
                l.report.active = active;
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
            let rows = place.map_err(|_| io::Error::other("dir")).and_then(|dir| scan(&dir, ahead));
            let mut state = locked();
            let l = state.as_mut().unwrap();
            l.read_error = rows.is_err();
            if let Ok(rows) = rows {
                l.rows = rows;
                l.read = now()
            }
        }
        std::thread::sleep(Duration::from_secs(30));
    }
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
    Ok(
        json!({"ok":true,"id":l.report.id,"enabled":l.enabled,"admin":l.admin,"sent":l.sent,"read":l.read,"name":l.report.name,"error":l.error!=0,"why":REASONS[l.error.min(3) as usize],"readError":l.read_error,"rows":if l.admin{&l.rows[..]}else{&[][..]},"now":now()}),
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
}
