// Suno 歌曲的类型标签和提示词：面板里勾选一首歌就按风格描述自动分类，并把描述存到这个类型下，以后写配乐时套用。
use crate::moods::{self, classify, hits_in, stem_of};
use crate::store::{bad, now, ApiResult, Store};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;

pub const TABLE: &str = "CREATE TABLE IF NOT EXISTS timeline_copies(
    placed TEXT PRIMARY KEY COLLATE NOCASE, saved TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS songs(
    id TEXT PRIMARY KEY, title TEXT, prompt TEXT, tags TEXT, custom INTEGER, updated INTEGER);";
// 只复制成功落轨的原曲，按内容去重。后台目录由程序决定，不接受外部传入的目标路径。
fn archive_source(dir: &str, input: &std::path::Path, ext: &str) -> ApiResult<String> {
    use sha2::{Digest,Sha256};
    use std::io::{Read,Write};
    use crate::store::ApiError;
    let io_error=|e:std::io::Error|ApiError::Internal(format!("原曲副本未保存：{e}"));
    let mut file=std::fs::File::open(input).map_err(io_error)?;
    let size=file.metadata().map_err(io_error)?.len();
    if !(44..=300*1024*1024).contains(&size) {return bad("原曲大小异常");}
    let mut bytes=Vec::with_capacity(size as usize);
    Read::by_ref(&mut file).take(size+1).read_to_end(&mut bytes).map_err(io_error)?;
    if bytes.len() as u64 != size { return bad("原曲还在写入，请稍后重试"); }
    if !match ext {
        "wav"=> bytes.starts_with(b"RIFF") && &bytes[8..12]==b"WAVE",
        "mp3"=> bytes.starts_with(b"ID3") || (bytes[0]==255 && bytes[1]&224==224),
        _=>false
    } {return bad("仅收录有效的 WAV 和 MP3 音源");}
    let hash=Sha256::digest(&bytes).iter().map(|n|format!("{n:02x}")).collect::<String>();
    let folder=std::path::Path::new(dir).join("TimelineMusic");
    std::fs::create_dir_all(&folder).map_err(io_error)?;
    for n in 0..10 {
        let target=folder.join(format!("{hash}-{n}.{ext}"));
        if target.exists() {
            if std::fs::metadata(&target).map_err(io_error)?.len()==size &&
               std::fs::read(&target).map_err(io_error)?==bytes { return Ok(target.display().to_string()); }
            continue;
        }
        let mut out=std::fs::OpenOptions::new().write(true).create_new(true).open(&target).map_err(io_error)?;
        out.write_all(&bytes).map_err(io_error)?;
        out.sync_all().map_err(io_error)?;
        return Ok(target.display().to_string());
    }
    bad("原曲备份文件冲突")
}

const MAX_TAGS: usize = 3;
const MAX_PROMPT: usize = 3000;

pub struct SongNote { pub tags: Vec<String>, pub prompt: String }

fn split(tags: &str) -> Vec<String> { tags.split(',').filter(|s| !s.is_empty()).map(String::from).collect() }

/// 命中词多的类型排前面，最多取 3 个
fn song_tags(text: &str) -> Vec<String> {
    let mut tags: Vec<(usize, String)> = classify(text).tags.into_iter()
        .map(|t| (moods::mood(&t).map_or(0, |m| m.words.iter().filter(|w| hits_in(text, w)).count()), t)).collect();
    tags.sort_by(|a, b| b.0.cmp(&a.0));
    tags.into_iter().take(MAX_TAGS).map(|t| t.1).collect()
}

/// 面板存的文件名是「歌名 (编号前 8 位).wav」，取出编号
pub fn song_key(name: &str) -> Option<String> {
    let stem = stem_of(name);
    let key = stem.strip_suffix(')')?.rsplit_once(" (")?.1;
    (key.len() == 8 && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')).then(|| key.to_lowercase())
}

pub fn notes(conn: &Connection) -> ApiResult<HashMap<String, SongNote>> {
    let mut stmt = conn.prepare("SELECT id, tags, prompt FROM songs")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?;
    Ok(rows.flatten().map(|(id, tags, prompt)| (id.chars().take(8).collect::<String>().to_lowercase(), SongNote { tags: split(&tags), prompt })).collect())
}

impl Store {
    pub fn songs(&self) -> ApiResult<Value> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let conn = self.open()?;
        let mut stmt = conn.prepare("SELECT id, title, prompt, tags, custom FROM songs ORDER BY updated DESC, title")?;
        let rows = stmt.query_map([], |r| {
            let tags = split(&r.get::<_, String>(3)?);
            Ok(json!({"id": r.get::<_, String>(0)?, "title": r.get::<_, String>(1)?, "prompt": r.get::<_, String>(2)?, "tags": tags, "custom": r.get::<_, i64>(4)? != 0}))
        })?;
        Ok(json!({"ok": true, "songs": rows.flatten().collect::<Vec<_>>()}))
    }

    /// items: [{ id, title, prompt, type? }]。type 是用户手选的主类型，选过之后自动分类不再改它
    pub fn save_songs(&self, items: &[Value]) -> ApiResult<Value> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut conn = self.open()?;
        let tx = conn.transaction()?;
        let mut saved = Vec::new();
        for item in items {
            let text = |k: &str, max: usize| item[k].as_str().unwrap_or("").trim().chars().take(max).collect::<String>();
            let (id, title, mut prompt) = (text("id", 100), text("title", 120), text("prompt", MAX_PROMPT));
            if id.is_empty() { continue; }
            let picked = text("type", 40);
            if !picked.is_empty() && moods::mood(&picked).is_none() { return bad("不认识的类型。"); }
            let old: Option<(String, String, i64)> = tx.query_row("SELECT prompt, tags, custom FROM songs WHERE id=?1", [&id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional()?;
            // 列表里的描述可能比单曲详情短，留更完整的那份
            if let Some((p, _, _)) = &old { if p.chars().count() > prompt.chars().count() { prompt = p.clone(); } }
            let mut tags = song_tags(&format!("{title} {prompt}"));
            let mut custom = 0;
            if !picked.is_empty() {
                tags.retain(|t| *t != picked);
                tags.insert(0, picked);
                tags.truncate(MAX_TAGS);
                custom = 1;
            } else if let Some((_, t, 1)) = &old { tags = split(t); custom = 1; }
            tx.execute("INSERT INTO songs(id,title,prompt,tags,custom,updated) VALUES(?1,?2,?3,?4,?5,?6)
                ON CONFLICT(id) DO UPDATE SET title=excluded.title, prompt=excluded.prompt, tags=excluded.tags, custom=excluded.custom, updated=excluded.updated",
                params![id, title, prompt, tags.join(","), custom, now()])?;
            saved.push(json!({"id": id, "title": title, "prompt": prompt, "tags": tags, "custom": custom != 0}));
        }
        tx.commit()?;
        Ok(json!({"ok": true, "songs": saved}))
    }

    /// 只删存下的提示词，歌的类型标签保留
    pub fn drop_prompt(&self, id: &str) -> ApiResult<()> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.open()?.execute("UPDATE songs SET prompt='' WHERE id=?1", [id])?;
        Ok(())
    }

    /// 刚下好的歌：在曲库文件夹里就直接入库并带上标签，不用重新扫描。返回是否入库
    pub fn add_song_file(&self, path: &str) -> ApiResult<bool> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let conn = self.open()?;
        let root: String = conn.query_row("SELECT v FROM meta WHERE k='root'", [], |r| r.get(0)).optional()?.unwrap_or_default();
        let clean = |s: &str| s.replace('/', "\\").trim_end_matches('\\').to_string();
        let (root_clean, path) = (clean(&root), clean(path));
        let prefix = format!("{}\\", root_clean.to_lowercase());
        // 上级目录写法不认，免得把库外文件记进来
        if root_clean.is_empty() || path.split('\\').any(|p| p == "..") || !path.to_lowercase().starts_with(&prefix) || !std::path::Path::new(&path).is_file() { return Ok(false); }
        let rel: Vec<&str> = path.get(prefix.len()..).unwrap_or("").split('\\').collect();
        let Some((name, folders)) = rel.split_last() else { return Ok(false) };
        let ext = name.rsplit('.').next().unwrap_or("").to_lowercase();
        if !crate::store::AUDIO_EXT.contains(&ext.as_str()) { return Ok(false); }
        let dirs = folders[folders.len().saturating_sub(3)..].join("/");
        let (tags, auto) = auto_tags(&notes(&conn)?, name, &dirs, "");
        conn.execute("INSERT INTO tracks(path,name,root,dirs,title,artist,genre,tags,keywords,energy,source,custom,updated)
            VALUES(?1,?2,?3,?4,'','','',?5,?6,?7,'rule','',?8)
            ON CONFLICT(path) DO UPDATE SET tags=CASE WHEN IFNULL(tracks.custom,'')='' THEN excluded.tags ELSE tracks.tags END,
              keywords=excluded.keywords, energy=excluded.energy, updated=excluded.updated",
            params![path, name, root, dirs, tags.join(","), auto.keywords.join(","), auto.energy, now()])?;
        Ok(true)
    }
}

impl Store {
    /// 时间线上的音乐入库并分类，文件留在原处。items: [{ path, id? }]，id 是对应的 Suno 歌曲。
    /// 已在库里的不重复收；手动或 AI 打过的标签不动。返回新收的文件名、类型
    pub fn add_timeline(&self, items: &[Value]) -> ApiResult<Value> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut conn = self.open()?;
        let songs = notes(&conn)?;
        let root: String = conn.query_row("SELECT v FROM meta WHERE k='root'", [], |r| r.get(0)).optional()?.unwrap_or_default();
        let prefix = format!("{}\\", root.replace('/', "\\").trim_end_matches('\\').to_lowercase());
        let tx = conn.transaction()?;
        let mut archived=0;
        let (mut added, mut updated, mut missing) = (Vec::new(), 0, 0);
        for item in items.iter().take(500) {
            let path = item["path"].as_str().unwrap_or("").trim().replace('/', "\\");
            let file = std::path::Path::new(&path);
            let name = file.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            let ext = name.rsplit('.').next().unwrap_or("").to_lowercase();
            if !file.is_absolute() || path.split('\\').any(|p| p == "..") || !crate::store::AUDIO_EXT.contains(&ext.as_str()) { continue; }
            if !file.is_file() { missing += 1; continue; }
            let copying=item["archive"]==true;
            let path=if copying {
                let saved=archive_source(&self.data_path(), file, &ext)?;
                let placed=item["placed"].as_str().unwrap_or(&path).replace('/',"\\");
                tx.execute("INSERT INTO timeline_copies(placed,saved) VALUES(?1,?2) ON CONFLICT(placed) DO UPDATE SET saved=excluded.saved",params![placed,saved])?;
                archived+=1;
                saved
            } else {
                let saved:Option<String>=tx.query_row("SELECT saved FROM timeline_copies WHERE placed=?1", [&path],|r|r.get(0)).optional()?;
                if saved.is_some_and(|s|std::path::Path::new(&s).is_file()) {continue;}
                path
            };
            let name=if copying {
                let title=item["title"].as_str().unwrap_or("").trim();
                if title.is_empty() { name } else { format!("{}.{}",title.chars().take(120).collect::<String>(),ext) }
            } else { name };
            let key = item["id"].as_str().unwrap_or("").chars().take(8).collect::<String>().to_lowercase();
            // 曲库里的文件照常显示目录；别处的只标「时间线」，工程目录名（常含剧名）不参与分类
            let inside = prefix.len() > 1 && path.to_lowercase().starts_with(&prefix);
            let dirs = if copying { "时间线/原曲".to_string() } else if inside {
                let rel: Vec<&str> = path.get(prefix.len()..).unwrap_or("").split('\\').collect();
                let folders = &rel[..rel.len().saturating_sub(1)];
                folders[folders.len().saturating_sub(3)..].join("/")
            } else { "时间线".to_string() };
            let (mut tags, auto) = auto_tags(&songs, &name, &dirs, "");
            if let Some(song) = songs.get(&key).filter(|s| !s.tags.is_empty()) { tags = song.tags.clone(); }
            let old: Option<(String, String, String, String)> = tx.query_row(
                "SELECT path, IFNULL(tags,''), IFNULL(custom,''), IFNULL(source,'') FROM tracks WHERE path=?1 COLLATE NOCASE", [&path],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).optional()?;
            if let Some((saved, old_tags, custom, source)) = old {
                // 原来没认出来、现在对上了 Suno 歌曲，补上类型
                if old_tags.is_empty() && custom.is_empty() && source != "llm" && !tags.is_empty() {
                    tx.execute("UPDATE tracks SET tags=?1, updated=?2 WHERE path=?3", params![tags.join(","), now(), saved])?;
                    updated += 1;
                }
                continue;
            }
            tx.execute("INSERT INTO tracks(path,name,root,dirs,title,artist,genre,tags,keywords,energy,source,custom,updated)
                VALUES(?1,?2,?3,?4,'','','',?5,?6,?7,'rule','',?8)",
                params![path, name, if inside { root.as_str() } else { "" }, dirs, tags.join(","), auto.keywords.join(","), auto.energy, now()])?;
            added.push(json!({"name": name, "tags": tags}));
        }
        tx.commit()?;
        if !added.is_empty() { self.log(format!("从 Premiere 时间线收录 {} 首", added.len())); }
        Ok(json!({"ok": true, "added": added, "updated": updated, "missing": missing, "archived": archived}))
    }

    /// 曲目有没有变过，后台页面据此自动刷新
    pub fn revision(&self) -> ApiResult<String> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        Ok(self.open()?.query_row("SELECT COUNT(*) || '-' || IFNULL(MAX(updated),0) FROM tracks", [], |r| r.get(0))?)
    }
}

/// 曲库文件的自动分类：认得出是哪首 Suno 歌就用那首歌的类型，否则按文件名和目录
pub fn auto_tags(songs: &HashMap<String, SongNote>, name: &str, dirs: &str, extra: &str) -> (Vec<String>, moods::Classified) {
    let song = song_key(name).and_then(|k| songs.get(&k));
    let text = [stem_of(name), dirs.replace('/', " "), extra.to_string(), song.map(|s| s.prompt.clone()).unwrap_or_default()]
        .into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
    let auto = classify(&text);
    let tags = song.filter(|s| !s.tags.is_empty()).map(|s| s.tags.clone()).unwrap_or_else(|| auto.tags.clone());
    (tags, auto)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_from_saved_name() {
        assert_eq!(song_key("夜行 (Remix) (AB12cd34).wav").as_deref(), Some("ab12cd34"));
        for name in ["夜行.wav", "歌手 - 夜行.wav", "夜行 (Remix).mp3", "x (1234567).wav"] { assert_eq!(song_key(name), None, "{name}"); }
    }

    #[test]
    fn strongest_type_first() {
        let tags = song_tags("Night cinematic, tense thriller chase, pressure");
        assert_eq!(tags[0], "tension");
        assert!(tags.len() <= MAX_TAGS && tags.contains(&"epic".to_string()));
    }
}
