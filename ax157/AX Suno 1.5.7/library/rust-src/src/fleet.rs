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
const DIR: &str = r"S:\Editor_Materials\LW\APP\小旺仔配乐\设备状态";
#[derive(Default, Serialize, Deserialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
struct Report {
    id: String,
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
    error: bool,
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
fn save(dir: &Path, r: &Report) -> io::Result<()> {
    if !valid_id(&r.id) {
        return Err(io::Error::other("id"));
    }
    let tmp = dir.join(format!("{}.{}.tmp", r.id, now()));
    let mut f = fs::File::create_new(&tmp)?;
    f.write_all(&serde_json::to_vec(r)?)?;
    drop(f);
    fs::rename(tmp, dir.join(format!("{}.json", r.id)))
}
fn scan(dir: &Path) -> io::Result<Vec<Report>> {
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
        let Ok(r) = serde_json::from_reader::<_, Report>(f.take(2049)) else {
            continue;
        };
        if r.id == id
            && r.at > 0
            && r.at <= now() + 120
            && r.preview <= 8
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
pub fn panel(v: &str, pr: &str, event: &str) {
    if let Some(l) = locked().as_mut() {
        let r = &mut l.report;
        if ver(v) {
            r.panel = v.into();
            r.pr = if ver(pr) { pr.into() } else { String::new() };
        }
        match event {
            "error" => {
                r.import_at = now();
                r.imported = false
            }
            "done" => r.imported = true,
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
        _ => 8,
    };
    if let Some(l) = locked().as_mut() {
        l.report.played = code == 0;
        if code != 0 {
            l.report.preview = code;
            l.report.preview_at = now()
        }
    }
}
fn health(r: &mut Report, b: &Value) {
    r.bridge = b["state"] == "running";
    r.ffmpeg = b["ffmpeg"] == true || b["ffmpeg"].as_str().is_some_and(|s| !s.is_empty());
    r.chrome = b["chrome"] == true || b["chrome"].as_str().is_some_and(|s| !s.is_empty());
    r.expired = b["loginLeft"].as_i64().is_some_and(|s| s <= 0);
}
pub fn start(app: Arc<crate::api::App>) {
    let dir = folder();
    let Ok(id) = identity(&dir) else { return };
    let enabled = matches!(fs::read(dir.join("report")).as_deref(), Ok(b"1"))
        || !dir.join("report").try_exists().unwrap_or(true);
    let admin = admin();
    *locked() = Some(Local {
        admin,
        enabled,
        report: Report {
            id,
            backend: env!("CARGO_PKG_VERSION").into(),
            ..Default::default()
        },
        ..Default::default()
    });
    std::thread::spawn(move || loop {
        let dir = Path::new(DIR);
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
                let ok = save(dir, &r).is_ok();
                let mut state = locked();
                let l = state.as_mut().unwrap();
                l.error = !ok;
                if ok {
                    l.sent = now()
                }
            }
        }
        if admin {
            let rows = scan(dir);
            let mut state = locked();
            let l = state.as_mut().unwrap();
            l.read_error = rows.is_err();
            if let Ok(rows) = rows {
                l.rows = rows;
                l.read = now()
            }
        }
        std::thread::sleep(Duration::from_secs(30));
    });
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
    Ok(
        json!({"ok":true,"id":l.report.id,"enabled":l.enabled,"admin":l.admin,"sent":l.sent,"read":l.read,"error":l.error,"readError":l.read_error,"rows":if l.admin{&l.rows[..]}else{&[][..]},"now":now()}),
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
        let rows = scan(&d).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].preview, 2);
        r.pr = "<script>".into();
        save(&d, &r).unwrap();
        assert!(scan(&d).unwrap().is_empty());
        r.id = "../".into();
        assert!(save(&d, &r).is_err());
        if std::env::var_os("CHECK_AX_ADMIN").is_some() {
            assert!(admin(), "需在指定管理员机运行此验收");
        }
    }
}
