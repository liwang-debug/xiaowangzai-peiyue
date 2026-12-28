// 存储与业务：SQLite 曲库、扫描分类、统计、LLM 打标签。数据库与旧版 library_server.py 同一份文件、同一结构。
use crate::moods::{self, classify, label_of, stem_of};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub const AUDIO_EXT: &[&str] = &["mp3", "wav", "m4a", "aac", "aif", "aiff", "flac", "ogg", "wma"];
const MAX_TRACKS: usize = 20000;
const MAX_DEPTH: usize = 8;
const SKIP_DIRS: &[&str] = &[".git", "$recycle.bin", "system volume information", "node_modules", "__pycache__"];

/// 业务错误：Bad = 用户输入问题（HTTP 400），Internal = 其他（HTTP 500）
pub enum ApiError { Bad(String), Internal(String) }
pub type ApiResult<T> = Result<T, ApiError>;
pub fn bad<T>(message: impl Into<String>) -> ApiResult<T> { Err(ApiError::Bad(message.into())) }
impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self { ApiError::Internal(format!("数据库：{e}")) }
}

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// 路径统一成系统自己的写法。Mac 的文件名里可以有反斜杠，不动它
pub const SEP: char = std::path::MAIN_SEPARATOR;
pub fn native(path: &str) -> String { if cfg!(windows) { path.replace('/', "\\") } else { path.to_string() } }

pub fn data_dir() -> PathBuf {
    // Mac 上和桥接脚本用同一个位置
    #[cfg(not(windows))]
    let base = std::env::var("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".config"));
    #[cfg(windows)]
    let base = std::env::var("APPDATA").map(PathBuf::from).unwrap_or_else(|_| {
        std::env::var("USERPROFILE").map(|h| Path::new(&h).join("AppData").join("Roaming")).unwrap_or_else(|_| PathBuf::from("."))
    });
    let dir = base.join("AX-Suno-Bridge");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

// Windows 规范化网络路径后会得到 \\?\UNC\主机\共享，需还原为标准 UNC。
fn panel_path(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    path.strip_prefix(r"\\?\").unwrap_or(path).to_owned()
}

pub struct Store {
    db_path: PathBuf,
    config_path: PathBuf,
    pub lock: Mutex<()>,
    pub log: Mutex<Vec<String>>,
}

impl Store {
    pub fn new() -> Self {
        let dir = data_dir();
        Store { db_path: dir.join("library.db"), config_path: dir.join("library_config.json"), lock: Mutex::new(()), log: Mutex::new(Vec::new()) }
    }

    pub fn data_path(&self) -> String { self.db_path.parent().map(|p| p.display().to_string()).unwrap_or_default() }

    pub fn log(&self, message: impl AsRef<str>) {
        let secs = now();
        let line = format!("[{:02}:{:02}:{:02}] {}", (secs / 3600 + 8) % 24, secs / 60 % 60, secs % 60, message.as_ref());
        eprintln!("{line}");
        let mut log = self.log.lock().unwrap_or_else(|e| e.into_inner());
        log.push(line);
        let extra = log.len().saturating_sub(300);
        log.drain(..extra);
    }

    pub fn open(&self) -> ApiResult<Connection> {
        let conn = Connection::open(&self.db_path)?;
        conn.busy_timeout(std::time::Duration::from_secs(15))?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS tracks(
                path TEXT PRIMARY KEY, name TEXT, root TEXT, dirs TEXT, title TEXT, artist TEXT, genre TEXT,
                tags TEXT, keywords TEXT, energy REAL, source TEXT, custom TEXT, updated INTEGER);
             CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);",
        )?;
        conn.execute_batch(crate::prompts::TABLE)?;
        Ok(conn)
    }

    fn meta_get(conn: &Connection, key: &str) -> ApiResult<String> {
        Ok(conn.query_row("SELECT v FROM meta WHERE k=?1", [key], |r| r.get::<_, String>(0)).optional()?.unwrap_or_default())
    }

    fn meta_set(conn: &Connection, key: &str, value: &str) -> ApiResult<()> {
        conn.execute("INSERT INTO meta(k,v) VALUES(?1,?2) ON CONFLICT(k) DO UPDATE SET v=excluded.v", params![key, value])?;
        Ok(())
    }

    // ---------- 配置 ----------
    pub fn load_config(&self) -> Map<String, Value> {
        std::fs::read_to_string(&self.config_path).ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    }

    pub fn save_config(&self, cfg: &Map<String, Value>) {
        let text = serde_json::to_string_pretty(cfg).unwrap_or_else(|_| "{}".into());
        if let Err(e) = std::fs::write(&self.config_path, text) {
            self.log(format!("配置保存失败：{e}"));
        }
    }

    // ---------- 读 ----------
    fn row_json(row: &Row) -> rusqlite::Result<Value> {
        let text = |i: usize| -> rusqlite::Result<String> { Ok(row.get::<_, Option<String>>(i)?.unwrap_or_default()) };
        let split = |s: &str, sep: char| -> Vec<String> { s.split(sep).filter(|x| !x.is_empty()).map(String::from).collect() };
        let name = text(1)?;
        let tags = split(&text(7)?, ',');
        let labels: Vec<&str> = tags.iter().filter_map(|t| label_of(t)).collect();
        let source = text(10)?;
        Ok(json!({
            "path": text(0)?, "name": name, "root": text(2)?, "dirs": split(&text(3)?, '/'),
            "title": text(4)?, "artist": text(5)?, "genre": text(6)?,
            "tags": tags, "labels": labels, "keywords": split(&text(8)?, ','),
            "energy": row.get::<_, Option<f64>>(9)?.unwrap_or(0.5),
            "source": if source.is_empty() { "rule".to_string() } else { source },
            "custom": text(11)?, "stem": stem_of(&name),
        }))
    }

    pub fn all_tracks(&self) -> ApiResult<Vec<Value>> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let conn = self.open()?;
        let mut stmt = conn.prepare("SELECT path,name,root,dirs,title,artist,genre,tags,keywords,energy,source,custom FROM tracks ORDER BY name COLLATE NOCASE")?;
        let rows = stmt.query_map([], Self::row_json)?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn root(&self) -> ApiResult<String> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        Self::meta_get(&self.open()?, "root")
    }

    pub fn count(&self) -> ApiResult<i64> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        Ok(self.open()?.query_row("SELECT COUNT(*) FROM tracks", [], |r| r.get(0))?)
    }

    pub fn stats(&self) -> ApiResult<Value> {
        let rows = self.all_tracks()?;
        let (root, scanned) = {
            let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
            let conn = self.open()?;
            (Self::meta_get(&conn, "root")?, Self::meta_get(&conn, "scanned_at")?.parse::<i64>().unwrap_or(0))
        };
        let mut counts: HashMap<String, usize> = HashMap::new();
        let mut tagged = 0;
        let mut llm = 0;
        let mut custom = 0;
        for t in &rows {
            let tags = t["tags"].as_array().cloned().unwrap_or_default();
            if !tags.is_empty() { tagged += 1; }
            match t["source"].as_str() { Some("llm") => llm += 1, Some("custom") => custom += 1, _ => {} }
            for tag in tags.iter().filter_map(Value::as_str) {
                *counts.entry(tag.to_string()).or_insert(0) += 1;
            }
        }
        let mut sorted: Vec<(String, usize)> = counts.into_iter().collect();
        sorted.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        let all: Vec<Value> = sorted.iter().filter_map(|(k, v)| label_of(k).map(|l| json!({"id": k, "label": l, "count": v}))).collect();
        let top: Vec<Value> = all.iter().take(8).cloned().collect();
        Ok(json!({
            "ok": true, "total": rows.len(), "tagged": tagged, "untagged": rows.len() - tagged,
            "llm": llm, "custom": custom, "root": root, "scannedAt": scanned, "top": top, "moods": all,
        }))
    }

    pub fn match_tracks(&self, exclude: &[String]) -> ApiResult<Vec<moods::Track>> {
        let rows = self.all_tracks()?;
        let strings = |v: &Value| -> Vec<String> { v.as_array().map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default() };
        Ok(rows.iter()
            .filter(|t| !exclude.iter().any(|p| Some(p.as_str()) == t["path"].as_str()))
            .map(|t| moods::Track {
                path: t["path"].as_str().unwrap_or("").to_string(),
                name: t["name"].as_str().unwrap_or("").to_string(),
                tags: strings(&t["tags"]), keywords: strings(&t["keywords"]),
                energy: t["energy"].as_f64().unwrap_or(0.5),
                custom: t["custom"].as_str().unwrap_or("").to_string(),
            })
            .collect())
    }

    // ---------- 扫描 ----------
    pub fn scan(&self, root: &str) -> ApiResult<Value> {
        let root_path = std::fs::canonicalize(root.trim()).map_err(|_| ApiError::Bad(format!("路径不存在或不是文件夹：{root}")))?;
        if !root_path.is_dir() {
            return bad(format!("路径不存在或不是文件夹：{root}"));
        }
        // canonicalize 在 Windows 上会带 \\?\ 前缀，去掉后与面板传来的路径一致
        let root_text = panel_path(&root_path.to_string_lossy());
        let root_clean = PathBuf::from(&root_text);
        let mut found: Vec<(String, String, String)> = Vec::new();
        let walker = walkdir::WalkDir::new(&root_clean).max_depth(MAX_DEPTH + 1).into_iter().filter_entry(|e| {
            if e.depth() == 0 || !e.file_type().is_dir() { return true; }
            let name = e.file_name().to_string_lossy().to_lowercase();
            !name.starts_with('.') && !SKIP_DIRS.contains(&name.as_str())
        });
        let mut skipped = 0;
        let mut capped = false;
        for item in walker {
            let entry = match item {
                Ok(entry) => entry,
                Err(e) => {
                    if e.depth() == 0 { return bad(format!("无法读取曲库目录：{e}")); }
                    skipped += 1;
                    continue;
                }
            };
            if !entry.file_type().is_file() { continue; }
            let path = entry.path();
            let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
            if !AUDIO_EXT.contains(&ext.as_str()) { continue; }
            if found.len() >= MAX_TRACKS { capped = true; break; }
            let name = entry.file_name().to_string_lossy().to_string();
            let rel: Vec<String> = path.strip_prefix(&root_clean).ok()
                .and_then(|p| p.parent())
                .map(|p| p.components().map(|c| c.as_os_str().to_string_lossy().to_string()).collect())
                .unwrap_or_default();
            let dirs = rel[rel.len().saturating_sub(3)..].join("/");
            found.push((path.display().to_string(), name, dirs));
        }
        let mut warnings = Vec::new();
        if skipped > 0 { warnings.push(format!("有 {skipped} 项无法读取")); }
        if capped { warnings.push(format!("超过 {MAX_TRACKS} 首，仅扫描前 {MAX_TRACKS} 首")); }
        if found.is_empty() && skipped > 0 { return bad("未找到音频且部分路径无法读取，请检查目录权限。"); }
        let scan_warning = warnings.join("，");
        if !scan_warning.is_empty() { self.log(&scan_warning); }
        self.log(format!("扫描 {root_text}：找到 {} 首", found.len()));

        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut conn = self.open()?;
        let tx = conn.transaction()?;
        let mut existing: HashMap<String, (String, String, String, String, String, String)> = HashMap::new();
        {
            let mut stmt = tx.prepare("SELECT path, IFNULL(custom,''), IFNULL(title,''), IFNULL(artist,''), IFNULL(genre,''), IFNULL(source,''), IFNULL(tags,'') FROM tracks")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, (r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?))))?;
            for row in rows.flatten() { existing.insert(row.0, row.1); }
        }
        let songs = crate::prompts::notes(&tx)?;
        let (mut added, mut updated) = (0, 0);
        let stamp = now();
        for (full, name, dirs) in &found {
            let old = existing.get(full);
            let (custom, title, artist, genre, source, old_tags) = old.cloned().unwrap_or_default();
            let extra = [title.as_str(), &artist, &genre, &custom].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
            let (auto, result) = crate::prompts::auto_tags(&songs, name, dirs, &extra);
            // 自定义标签优先；LLM 打过的标签重扫时保留（旧版会被规则覆盖掉）
            let tags: Vec<String> = if !custom.is_empty() {
                custom.split(',').filter(|s| !s.is_empty()).map(String::from).collect()
            } else if source == "llm" {
                let mut merged = auto.clone();
                for t in old_tags.split(',').filter(|s| !s.is_empty()) {
                    if !merged.iter().any(|m| m == t) { merged.push(t.to_string()); }
                }
                merged
            } else {
                auto
            };
            if old.is_some() { updated += 1 } else { added += 1 }
            let new_source = if !custom.is_empty() { "custom" } else { "rule" };
            tx.execute(
                "INSERT INTO tracks(path,name,root,dirs,title,artist,genre,tags,keywords,energy,source,custom,updated)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)
                 ON CONFLICT(path) DO UPDATE SET
                   name=excluded.name, root=excluded.root, dirs=excluded.dirs, tags=excluded.tags,
                   keywords=excluded.keywords, energy=excluded.energy, updated=excluded.updated",
                params![full, name, root_text, dirs, title, artist, genre, tags.join(","), result.keywords.join(","),
                        result.energy, new_source, custom, stamp],
            )?;
        }
        Self::meta_set(&tx, "root", &root_text)?;
        Self::meta_set(&tx, "scanned_at", &stamp.to_string())?;
        let total: i64 = tx.query_row("SELECT COUNT(*) FROM tracks", [], |r| r.get(0))?;
        tx.commit()?;
        Ok(json!({"ok": true, "root": root_text, "scanWarning": scan_warning, "added": added, "updated": updated, "total": total, "tagged": 0}))
    }

    /// 路径是否在库里（试听、定位文件前校验，不让网页读库外文件）
    pub fn contains(&self, path: &str) -> ApiResult<bool> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        Ok(self.open()?.query_row("SELECT 1 FROM tracks WHERE path=?1", [path], |_| Ok(())).optional()?.is_some())
    }

    /// 批量加/减标签：结果记为手动标签（重扫保留）
    pub fn bulk_tags(&self, paths: &[String], add: &[String], remove: &[String]) -> ApiResult<usize> {
        let valid = |list: &[String]| -> Vec<String> { list.iter().map(|t| t.trim().to_lowercase()).filter(|t| moods::mood(t).is_some()).collect() };
        let (add, remove) = (valid(add), valid(remove));
        if add.is_empty() && remove.is_empty() { return bad("没有要加或要去掉的标签。"); }
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut conn = self.open()?;
        let tx = conn.transaction()?;
        let mut changed = 0;
        for path in paths {
            let Some(old) = tx.query_row("SELECT IFNULL(tags,'') FROM tracks WHERE path=?1", [path], |r| r.get::<_, String>(0)).optional()? else { continue };
            let mut tags: Vec<String> = old.split(',').filter(|s| !s.is_empty() && !remove.iter().any(|r| r == s)).map(String::from).collect();
            for t in &add { if !tags.contains(t) { tags.push(t.clone()); } }
            let joined = tags.join(",");
            if joined == old { continue; }
            tx.execute("UPDATE tracks SET tags=?1, custom=?1, source=?2, updated=?3 WHERE path=?4",
                params![joined, if tags.is_empty() { "rule" } else { "custom" }, now(), path])?;
            changed += 1;
        }
        tx.commit()?;
        Ok(changed)
    }

    // ---------- 手改标签 ----------
    /// source 传 rule / llm 时用于「撤销」：原样恢复成非手动标签
    pub fn set_tags(&self, path: &str, tags: &[String], source: Option<&str>) -> ApiResult<Vec<String>> {
        let tags: Vec<String> = tags.iter().map(|t| t.trim().to_lowercase()).filter(|t| moods::mood(t).is_some()).collect();
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let conn = self.open()?;
        let exists = conn.query_row("SELECT 1 FROM tracks WHERE path=?1", [path], |_| Ok(())).optional()?.is_some();
        if !exists { return bad("这条不在库里，先扫描。"); }
        let joined = tags.join(",");
        if let Some(src @ ("rule" | "llm")) = source {
            conn.execute("UPDATE tracks SET tags=?1, custom='', source=?2, updated=?3 WHERE path=?4", params![joined, src, now(), path])?;
            return Ok(tags);
        }
        // 清空 = 恢复自动分类：按文件名重算一次
        if tags.is_empty() {
            let (name, dirs): (String, String) = conn.query_row("SELECT IFNULL(name,''), IFNULL(dirs,'') FROM tracks WHERE path=?1", [path], |r| Ok((r.get(0)?, r.get(1)?)))?;
            let (tags, auto) = crate::prompts::auto_tags(&crate::prompts::notes(&conn)?, &name, &dirs, "");
            conn.execute("UPDATE tracks SET tags=?1, keywords=?2, energy=?3, custom='', source='rule', updated=?4 WHERE path=?5",
                params![tags.join(","), auto.keywords.join(","), auto.energy, now(), path])?;
            return Ok(tags);
        }
        conn.execute("UPDATE tracks SET tags=?1, custom=?1, source='custom', updated=?2 WHERE path=?3", params![joined, now(), path])?;
        Ok(tags)
    }

    // ---------- LLM 打标签（只发文件名） ----------
    pub fn tag_with_llm(&self, only_untagged: bool) -> ApiResult<usize> {
        let menu = moods::MOODS.iter().map(|m| format!("{}（{}）", m.id, m.label)).collect::<Vec<_>>().join("、");
        let system = format!(
            "你是影视配乐选曲师。给你一批本地音乐文件名（可能含中文关键词），给每一条打情绪/场景标签。\n标签只能从这里选，可多选：{menu}。\n\
             只输出 JSON：{{\"items\":[{{\"i\":序号(从 0 开始),\"tags\":[\"hero\"],\"energy\":0到1的数字}}]}}。不要解释。拿不准就给最接近的一个标签，不认识的类型给空数组。");

        let targets: Vec<(String, String, String)> = {
            let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
            let conn = self.open()?;
            let mut stmt = conn.prepare("SELECT path, IFNULL(name,''), IFNULL(dirs,''), IFNULL(custom,''), IFNULL(source,'') FROM tracks ORDER BY updated DESC")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?)))?;
            rows.flatten()
                .filter(|(_, _, _, custom, source)| custom.is_empty() && (!only_untagged || source != "llm"))
                .map(|(p, n, d, _, _)| (p, n, d))
                .take(600)
                .collect()
        };
        if targets.is_empty() { return Ok(0); }
        let mut done = 0;
        for (batch_index, chunk) in targets.chunks(50).enumerate() {
            let list = chunk.iter().enumerate().map(|(i, t)| format!("{i}. {}", t.1)).collect::<Vec<_>>().join("\n");
            let content = self.ask(&[json!({"role": "system", "content": system}), json!({"role": "user", "content": list})], 0.1)?;
            let items = match (content.find('{'), content.rfind('}')) {
                (Some(a), Some(b)) if b > a => serde_json::from_str::<Value>(&content[a..=b]).ok().and_then(|v| v["items"].as_array().cloned()).unwrap_or_default(),
                _ => { self.log("这批打标结果不是 JSON，跳过"); continue; }
            };
            let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
            let conn = self.open()?;
            for item in items {
                let Some(index) = item["i"].as_u64().map(|i| i as usize) else { continue };
                let Some((path, name, dirs)) = chunk.get(index) else { continue };
                let ids: Vec<String> = item["tags"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_lowercase).filter(|t| moods::mood(t).is_some()).collect()).unwrap_or_default();
                if ids.is_empty() { continue; }
                let base = classify(&format!("{} {}", stem_of(name), dirs.replace('/', " ")));
                let mut tags = base.tags.clone();
                for id in ids { if !tags.contains(&id) { tags.push(id); } }
                let energy = item["energy"].as_f64().map(|e| (e.clamp(0.02, 1.0) * 100.0).round() / 100.0).unwrap_or(base.energy);
                conn.execute("UPDATE tracks SET tags=?1, keywords=?2, energy=?3, source='llm', updated=?4 WHERE path=?5",
                    params![tags.join(","), base.keywords.join(","), energy, now(), path])?;
                done += 1;
            }
            self.log(format!("LLM 打标 {}/{}", (batch_index * 50 + chunk.len()).min(targets.len()), targets.len()));
        }
        Ok(done)
    }
}

#[cfg(test)]
mod scan_tests {
    use super::*;

    #[test]
    fn timeline_archive_is_independent() {
        let dir=std::env::current_dir().unwrap().join(format!("target/track-test-{}-{}",std::process::id(),now()));
        std::fs::create_dir_all(&dir).unwrap();
        let store=Store{db_path:dir.join("test.db"),config_path:dir.join("test.json"),lock:Mutex::new(()),log:Mutex::new(vec![])};
        let src=dir.join("source.wav"); let placed=dir.join("edit.wav");
        let mut data=vec![0u8;100];data[..4].copy_from_slice(b"RIFF");data[8..12].copy_from_slice(b"WAVE");
        std::fs::write(&src,&data).unwrap();std::fs::write(&placed,&data[..50]).unwrap();
        let entry=json!({"path":src,"placed":placed,"archive":true,"title":"Test"});
        for _ in 0..2 { assert_eq!(store.add_timeline(&[entry.clone()]).ok().unwrap()["archived"],1); }
        assert_eq!(store.add_timeline(&[json!({"path":placed})]).ok().unwrap()["added"].as_array().unwrap().len(),0);
        let conn=store.open().ok().unwrap();
        assert_eq!(conn.query_row("SELECT count(*) FROM tracks",[],|r|r.get::<_,i64>(0)).unwrap(),1);
        let saved:String=conn.query_row("SELECT path FROM tracks",[],|r|r.get(0)).unwrap();
        assert_ne!(saved,src.to_string_lossy());assert_eq!(std::fs::read(saved).unwrap(),data);
    }

    #[test]
    fn windows_paths() {
        assert_eq!(panel_path(r"\\?\UNC\server\share\音乐"), r"\\server\share\音乐");
        assert_eq!(panel_path(r"\\?\D:\音乐"), r"D:\音乐");
        assert_eq!(panel_path(r"\\server\share"), r"\\server\share");
    }

    #[test]
    fn scan_and_rescan() {
        // 只用 target 里的独立测试库，不访问用户配置。
        let dir = PathBuf::from("target").join(format!("scan-{}-{}", std::process::id(), now()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("温暖 warm.wav"), []).unwrap();
        std::fs::write(dir.join("忽略.txt"), []).unwrap();
        let store = Store {
            db_path: dir.join("test.db"), config_path: dir.join("test.json"),
            lock: Mutex::new(()), log: Mutex::new(Vec::new()),
        };
        let root = dir.to_str().unwrap();
        let first = store.scan(root).ok().unwrap();
        assert_eq!(first["added"], 1);
        assert_eq!(first["scanWarning"], "");
        let rows = store.all_tracks().ok().unwrap();
        let path = rows[0]["path"].as_str().unwrap();
        assert!(rows[0]["tags"].as_array().unwrap().contains(&json!("hope")));
        store.set_tags(path, &["rain".into()], None).ok().unwrap();
        let again = store.scan(root).ok().unwrap();
        assert_eq!(again["updated"], 1);
        assert_eq!(again["total"], 1);
        assert_eq!(store.all_tracks().ok().unwrap()[0]["tags"], json!(["rain"]));
        assert!(store.match_tracks(&[path.to_string()]).ok().unwrap().is_empty());
        assert!(store.scan("target/no-such-ax-library-folder").is_err());
        assert_eq!(store.count().ok(), Some(1));
    }
}
