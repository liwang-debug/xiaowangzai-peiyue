//! 歌曲下载的保存位置和格式：在后台设置里改，面板下载时由后台读写文件。
//! 只碰用户选过的文件夹（当前的和以前的），只认文件夹里直接放着的音频，不进子文件夹。
use crate::api::App;
use crate::store::{ApiError, ApiResult};
use serde_json::{json, Map, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static SAVE: Mutex<()> = Mutex::new(());
const KINDS: [&str; 6] = ["mp3", "wav", "m4a", "aac", "aif", "aiff"];
const LIMIT: u64 = 1 << 30;

fn bad<T>(m: impl Into<String>) -> ApiResult<T> { Err(ApiError::Bad(m.into())) }
fn text(cfg: &Map<String, Value>, key: &str) -> String { cfg.get(key).and_then(Value::as_str).unwrap_or("").to_string() }

pub fn view(app: &App) -> Value {
    let cfg = app.store.load_config();
    let folder = text(&cfg, "musicFolder");
    let format = text(&cfg, "musicFormat");
    json!({"ok": true, "exists": !folder.is_empty() && Path::new(&folder).is_dir(), "folder": folder,
           "format": if format == "mp3" { "mp3" } else { "wav" }})
}

fn save(app: &App, body: &Value, adopt: bool) -> ApiResult<Value> {
    let _one = SAVE.lock().unwrap_or_else(|e| e.into_inner());
    let mut cfg = app.store.load_config();
    if adopt && !text(&cfg, "musicFolder").is_empty() { return Ok(view(app)); }
    if let Some(folder) = body["folder"].as_str().map(str::trim) {
        let path = Path::new(folder);
        if !path.is_absolute() || !path.is_dir() { return bad("这个文件夹不存在，请重新选择。"); }
        let mut known: Vec<Value> = cfg.get("musicFolders").and_then(Value::as_array).cloned().unwrap_or_default();
        known.retain(|v| v.as_str() != Some(folder));
        known.insert(0, json!(folder));
        known.truncate(50);
        cfg.insert("musicFolder".into(), json!(folder));
        cfg.insert("musicFolders".into(), Value::Array(known));
    }
    if let Some(format) = body["format"].as_str() {
        if format != "wav" && format != "mp3" { return bad("格式只能是 WAV 或 MP3。"); }
        cfg.insert("musicFormat".into(), json!(format));
    }
    app.store.save_config(&cfg);
    Ok(view(app))
}

/// 下载途中换了保存位置，正在下的那首仍写回原来的文件夹，所以以前选过的也认
fn folder(app: &App, dir: &str) -> ApiResult<PathBuf> {
    let cfg = app.store.load_config();
    let known = cfg.get("musicFolders").and_then(Value::as_array).is_some_and(|l| l.iter().any(|v| v.as_str() == Some(dir)));
    if dir.is_empty() || !known { return bad("保存位置已变化，请重试。"); }
    let path = PathBuf::from(dir);
    if !path.is_dir() { return bad("保存位置打不开了，请在后台「设置与日志」重新选择。"); }
    Ok(path)
}

fn audio(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(stem, kind)| !stem.is_empty() && KINDS.contains(&kind.to_lowercase().as_str()))
}
fn target(app: &App, dir: &str, name: &str) -> ApiResult<PathBuf> {
    let base = folder(app, dir)?;
    if name.len() > 600 || name.chars().any(|c| c.is_control() || "\\/:*?\"<>|".contains(c)) || !audio(name) { return bad("文件名不对。"); }
    Ok(base.join(name))
}
fn info(path: &Path, name: &str) -> ApiResult<Value> {
    match std::fs::metadata(path) {
        Ok(m) if m.is_file() => Ok(json!({"ok": true, "name": name, "path": path.display().to_string(), "size": m.len()})),
        _ => bad("没有这个文件。"),
    }
}

pub fn post(app: &App, body: &Value, from_page: bool) -> ApiResult<Value> {
    let (dir, name) = (body["dir"].as_str().unwrap_or(""), body["name"].as_str().unwrap_or(""));
    match body["action"].as_str().unwrap_or("") {
        "set" if from_page => save(app, body, false),
        "adopt" => save(app, body, true),
        "path" => { let p = target(app, dir, name)?; Ok(json!({"ok": true, "path": p.display().to_string()})) }
        "stat" => info(&target(app, dir, name)?, name),
        "list" => {
            let base = folder(app, dir)?;
            let entries = std::fs::read_dir(&base).map_err(|e| ApiError::Bad(format!("保存位置读不了：{e}")))?;
            let files: Vec<Value> = entries.flatten().filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                if audio(&name) { info(&e.path(), &name).ok() } else { None }
            }).collect();
            Ok(json!({"ok": true, "files": files}))
        }
        "rename" => {
            let to = body["to"].as_str().unwrap_or("");
            let path = target(app, dir, to)?;
            std::fs::rename(target(app, dir, name)?, &path).map_err(|e| ApiError::Bad(format!("改名失败：{e}")))?;
            info(&path, to)
        }
        _ => bad("没有这个操作。"),
    }
}

/// 要读的文件；不在保存位置里就是错误
pub fn file(app: &App, dir: &str, name: &str) -> ApiResult<PathBuf> {
    let path = target(app, dir, name)?;
    info(&path, name)?;
    Ok(path)
}

/// 先写临时文件，收全了再改名：断线不会留下半首歌，也不会冲掉原来的文件
pub fn write(app: &App, dir: &str, name: &str, length: Option<usize>, body: &mut dyn Read) -> ApiResult<Value> {
    let path = target(app, dir, name)?;
    let Some(length) = length.map(|n| n as u64).filter(|n| *n > 0 && *n <= LIMIT) else { return bad("文件是空的或太大。") };
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let part = path.with_file_name(format!(".ax-{stamp}.part"));
    let done = (|| -> std::io::Result<u64> {
        let mut out = std::fs::File::create(&part)?;
        let n = std::io::copy(&mut body.take(length), &mut out)?;
        out.sync_all()?;
        Ok(n)
    })();
    let result = match done {
        Ok(n) if n == length => std::fs::rename(&part, &path).map_err(|e| format!("存不进去：{e}")),
        Ok(_) => Err("没有收完整，请再试一次。".into()),
        Err(e) => Err(format!("存不进去：{e}")),
    };
    if let Err(message) = result { let _ = std::fs::remove_file(&part); return bad(message); }
    info(&path, name)
}
