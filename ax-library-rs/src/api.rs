// HTTP 接口：路径、参数、返回结构与旧版 library_server.py 一致，Premiere 面板 lib/libraryClient.js 不用改。
use crate::moods::{self, cue_from, match_cues};
use crate::store::{bad, ApiError, ApiResult, Store};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tiny_http::{Header, Method, Request, Response, Server};

const PAGE: &str = include_str!("ui.html");
pub const VERSION: &str = concat!(env!("CARGO_PKG_VERSION"), "-rust");

// 版本和心跳一起记录，普通请求不能让旧版本重新显示为在线。
/// 面板请求窗口打开后停在哪一页
static VIEW: std::sync::Mutex<Option<&'static str>> = std::sync::Mutex::new(None);
static PANEL: std::sync::Mutex<Option<(String, Instant)>> = std::sync::Mutex::new(None);
pub fn panel_recent()->bool{
    PANEL.lock().unwrap_or_else(|e|e.into_inner()).as_ref().is_some_and(|(_,t)|t.elapsed().as_secs()<90)
}
fn panel_version(value: &str) -> bool {
    value.len() <= 20 && value.split('.').count() == 3 &&
    value.split('.').all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
}

pub struct App {
    pub store: Arc<Store>,
    pub bridge: Arc<crate::bridge::Bridge>,
    pub suno: Arc<crate::suno::Suno>,
    pub port: u16,
    pub started: Instant,
    /// 最近一次非网页请求（面板）的时间，界面状态栏用
    pub last_client: AtomicI64,
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("header")
}

fn respond(request: Request, status: u16, body: Vec<u8>, content_type: &str) {
    let response = Response::from_data(body)
        .with_status_code(status)
        .with_header(header("Content-Type", content_type))
        .with_header(header("Cache-Control", "no-store"))
        .with_header(header("Access-Control-Allow-Origin", "*"))
        .with_header(header("Access-Control-Allow-Headers", "Content-Type"))
        .with_header(header("Access-Control-Allow-Methods", "GET, POST, OPTIONS"));
    let _ = request.respond(response);
}

fn audio_type(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("").to_lowercase().as_str() {
        "mp3" => "audio/mpeg", "wav" => "audio/wav", "m4a" | "aac" => "audio/mp4", "flac" => "audio/flac",
        "ogg" => "audio/ogg", "aif" | "aiff" => "audio/aiff", _ => "application/octet-stream",
    }
}

/// 试听：按 Range 分段回文件，网页播放器才能拖进度条
fn respond_audio(request: Request, path: &str) {
    use std::io::{Seek, SeekFrom};
    let Ok(mut file) = std::fs::File::open(path) else { return respond_json(request, 404, &json!({"ok": false, "error": "文件不在了，重新扫描一下。"})) };
    let size = file.metadata().map(|m| m.len()).unwrap_or(0);
    let range = request.headers().iter().find(|h| h.field.equiv("Range")).map(|h| h.value.as_str().to_string());
    let (start, end) = range.as_deref()
        .and_then(|r| r.strip_prefix("bytes="))
        .and_then(|r| r.split(',').next())
        .and_then(|r| r.split_once('-'))
        .map(|(a, b)| {
            let start = a.trim().parse::<u64>().unwrap_or(0).min(size.saturating_sub(1));
            let end = b.trim().parse::<u64>().ok().unwrap_or(size.saturating_sub(1)).min(size.saturating_sub(1));
            (start, end.max(start))
        })
        .unwrap_or((0, size.saturating_sub(1)));
    let partial = range.is_some() && size > 0;
    let length = if size == 0 { 0 } else { end - start + 1 };
    let _ = file.seek(SeekFrom::Start(start));
    let mut headers = vec![header("Content-Type", audio_type(path)), header("Accept-Ranges", "bytes"), header("Cache-Control", "no-store")];
    if partial { headers.push(header("Content-Range", &format!("bytes {start}-{end}/{size}"))); }
    let response = Response::new((if partial { 206 } else { 200 }).into(), headers, std::io::Read::take(file, length), Some(length as usize), None);
    let _ = request.respond(response);
}

fn respond_json(request: Request, status: u16, value: &Value) {
    respond(request, status, serde_json::to_vec(value).unwrap_or_default(), "application/json; charset=utf-8");
}

pub fn query_map(query: &str) -> std::collections::HashMap<String, String> {
    query.split('&').filter(|s| !s.is_empty()).map(|pair| {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        (decode(k), decode(v))
    }).collect()
}

fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => { out.push(b' '); i += 1; }
            b'%' if i + 2 < bytes.len() => {
                match u8::from_str_radix(std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("zz"), 16) {
                    Ok(b) => { out.push(b); i += 3; }
                    Err(_) => { out.push(b'%'); i += 1; }
                }
            }
            b => { out.push(b); i += 1; }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

fn strings(value: &Value) -> Vec<String> {
    match value {
        Value::Array(a) => a.iter().filter_map(Value::as_str).map(String::from).collect(),
        Value::String(s) => s.split(|c: char| c.is_whitespace() || ",，、".contains(c)).filter(|t| !t.is_empty()).map(String::from).collect(),
        _ => Vec::new(),
    }
}

impl App {
    fn get(&self, path: &str, query: &str) -> ApiResult<Value> {
        let q = query_map(query);
        match path {
            "/health" => Ok(json!({"ok": true, "service": "ax-suno-library", "version": VERSION, "port": self.port,
                                   "tracks": self.store.count()?, "root": self.store.root()?,
                                   "uptime": self.started.elapsed().as_secs(),
                                   // 面板记下来，后台退出后能从面板重新打开
                                   "exe": std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()})),
            "/stats" => self.store.stats(),
            "/tracks" => {
                let needle = q.get("q").map(|s| s.to_lowercase()).unwrap_or_default();
                let tag = q.get("tag").cloned().unwrap_or_default();
                let source = q.get("source").cloned().unwrap_or_default();
                let sort = q.get("sort").cloned().unwrap_or_default();
                let limit = q.get("limit").and_then(|l| l.parse::<usize>().ok()).unwrap_or(200).clamp(1, 20000);
                let rows: Vec<Value> = self.store.all_tracks()?.into_iter()
                    .filter(|t| needle.is_empty() || t["path"].as_str().unwrap_or("").to_lowercase().contains(&needle))
                    .filter(|t| tag.is_empty() || (tag == "_none" && t["tags"].as_array().map_or(true, |a| a.is_empty()))
                        || t["tags"].as_array().map_or(false, |a| a.iter().any(|x| x.as_str() == Some(tag.as_str()))))
                    .filter(|t| source.is_empty() || t["source"].as_str() == Some(source.as_str()))
                    .collect();
                let mut rows = rows;
                match sort.as_str() {
                    "energy" => rows.sort_by(|a, b| b["energy"].as_f64().unwrap_or(0.0).partial_cmp(&a["energy"].as_f64().unwrap_or(0.0)).unwrap_or(std::cmp::Ordering::Equal)),
                    "calm" => rows.sort_by(|a, b| a["energy"].as_f64().unwrap_or(0.0).partial_cmp(&b["energy"].as_f64().unwrap_or(0.0)).unwrap_or(std::cmp::Ordering::Equal)),
                    "tags" => rows.sort_by_key(|t| t["tags"].as_array().map_or(0, |a| a.len())),
                    _ => {}
                }
                let total = rows.len();
                Ok(json!({"ok": true, "total": total, "tracks": rows.into_iter().take(limit).collect::<Vec<_>>()}))
            }
            "/export" => Ok(json!({"ok": true, "root": self.store.root()?, "tracks": self.store.all_tracks()?})),
            "/config" => {
                let cfg = self.store.load_config();
                let key = cfg.get("apiKey").and_then(Value::as_str).unwrap_or("");
                let tail: String = key.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
                Ok(json!({"ok": true, "root": cfg.get("root").and_then(Value::as_str).unwrap_or(""),
                          "apiProvider": cfg.get("apiProvider").and_then(Value::as_str).unwrap_or("deepseek"),
                          "apiModel": cfg.get("apiModel").and_then(Value::as_str).unwrap_or(""),
                          "hasKey": !key.is_empty(), "apiKeyTail": tail, "dataDir": self.store.data_path()}))
            }
            "/bridge" => Ok(self.bridge.status()),
            "/suno" => Ok(self.suno.status()),
            "/songs" => self.store.songs(),
            "/music" => Ok(crate::music::view(self)),
            "/llm" => Ok(self.store.llm_status(false)),
            "/moods" => Ok(json!({"ok": true, "moods": moods::MOODS.iter().map(|m| json!({"id": m.id, "label": m.label, "energy": m.energy, "kinds": m.kinds})).collect::<Vec<_>>()})),
            "/logs" => Ok(json!({"ok": true, "lines": *self.store.log.lock().unwrap_or_else(|e| e.into_inner())})),
            "/status" => {
                let report = PANEL.lock().unwrap_or_else(|e| e.into_inner()).clone();
                let panel = report.map(|(version, at)| json!({"version":version,"age":at.elapsed().as_secs()}));
                let last = self.last_client.load(Ordering::Relaxed);
                Ok(json!({"ok": true, "view": VIEW.lock().unwrap_or_else(|e| e.into_inner()).take(), "version": VERSION, "port": self.port, "uptime": self.started.elapsed().as_secs(),
                          "panel":panel, "lastClient": last, "revision": self.store.revision()?, "now": crate::store::now()}))
            }
            _ => bad("没有这个接口。"),
        }
    }

    fn post(self: &Arc<Self>, path: &str, body: &Value) -> ApiResult<Value> {
        match path {
            "/scan" => {
                let cfg = self.store.load_config();
                let root = body["root"].as_str().filter(|s| !s.trim().is_empty())
                    .or_else(|| cfg.get("root").and_then(Value::as_str)).unwrap_or("").to_string();
                if root.is_empty() { return bad("请先选择音乐文件夹。"); }
                let mut result = self.store.scan(&root)?;
                let mut cfg = self.store.load_config();
                cfg.insert("root".into(), result["root"].clone());
                self.store.save_config(&cfg);
                if body["llm"].as_bool() == Some(true) {
                    match self.store.tag_with_llm(true) {
                        Ok(n) => result["tagged"] = json!(n),
                        Err(ApiError::Bad(m)) | Err(ApiError::Internal(m)) => {
                            self.store.log(format!("LLM 打标失败：{m}"));
                            result["warning"] = json!(format!("LLM 打标失败：{m}"));
                        }
                    }
                }
                Ok(result)
            }
            "/tag" => Ok(json!({"ok": true, "tagged": self.store.tag_with_llm(body["all"].as_bool() != Some(true))?})),
            "/track" => {
                let path = body["path"].as_str().unwrap_or("");
                let tags = self.store.set_tags(path, &strings(&body["tags"]), body["source"].as_str())?;
                Ok(json!({"ok": true, "path": path, "tags": tags}))
            }
            // Suno 歌曲的类型和提示词（面板勾选时调用）
            "/songs" => self.store.save_songs(body["songs"].as_array().map(Vec::as_slice).unwrap_or(&[])),
            "/llm/ask" => {
                let messages = body["messages"].as_array().filter(|m| !m.is_empty()).ok_or_else(|| ApiError::Bad("没有要分析的内容。".into()))?;
                crate::llm::submit(self.store.clone(), messages.clone(), body["temperature"].as_f64().unwrap_or(0.3))
            }
            "/llm/result" => crate::llm::result(body["id"].as_str().unwrap_or("")),
            "/llm/login" => crate::llm::sign_in_claude(),
            "/llm/check" => Ok(self.store.llm_status(true)),
            "/script" => crate::script::read(body["path"].as_str().unwrap_or("")),
            "/speech" => crate::speech::read(body["project"].as_str().unwrap_or(""), body["sequence"].as_str().unwrap_or("")),
            "/fleet" => crate::fleet::view(body),
            "/update" => crate::update::install(self, body),
            "/quit" => { crate::quit_soon(self.clone()); Ok(json!({"ok": true})) }
            "/player" => crate::player::handle(body),
            "/timeline" => self.store.add_timeline(body["items"].as_array().map(Vec::as_slice).unwrap_or(&[])),
            "/songs/drop-prompt" => { self.store.drop_prompt(body["id"].as_str().unwrap_or(""))?; Ok(json!({"ok": true})) }
            "/songs/file" => Ok(json!({"ok": true, "added": self.store.add_song_file(body["path"].as_str().unwrap_or(""))?})),
            "/tracks/tags" => {
                let paths = strings(&body["paths"]);
                if paths.is_empty() { return bad("先选中曲目。"); }
                let changed = self.store.bulk_tags(&paths, &strings(&body["add"]), &strings(&body["remove"]))?;
                Ok(json!({"ok": true, "changed": changed}))
            }
            // 在资源管理器里定位文件
            "/reveal" => {
                let path = body["path"].as_str().unwrap_or("");
                if !self.store.contains(path)? { return bad("这条不在库里。"); }
                std::process::Command::new("explorer.exe").arg(format!("/select,{path}")).spawn()
                    .map_err(|e| ApiError::Internal(format!("打不开资源管理器：{e}")))?;
                Ok(json!({"ok": true}))
            }
            "/match" => {
                let cues: Vec<moods::Cue> = body["cues"].as_array().map(|a| a.iter().map(cue_from).collect()).unwrap_or_default();
                if cues.is_empty() { return bad("没有拐点。每行写「00:31 事件」。"); }
                let exclude = strings(&body["exclude"]);
                // tags：只在带这些标签的曲目里挑（面板「按标签筛曲」），空 = 不限
                let only = strings(&body["tags"]);
                let tracks: Vec<moods::Track> = self.store.match_tracks(&exclude)?.into_iter()
                    .filter(|t| only.is_empty() || t.tags.iter().any(|x| only.contains(x)))
                    .collect();
                let picks = match_cues(cues, &tracks, body["reuse"].as_bool() == Some(true));
                Ok(json!({"ok": true, "count": picks.len(), "picks": picks, "library": tracks.len(), "duration": body["duration"]}))
            }
            "/config" => {
                let mut cfg = self.store.load_config();
                for key in ["root", "apiProvider", "apiModel"] {
                    if let Some(v) = body.get(key).filter(|v| !v.is_null()) {
                        cfg.insert(key.into(), json!(v.as_str().map(String::from).unwrap_or_else(|| v.to_string())));
                    }
                }
                if let Some(k) = body["apiKey"].as_str().map(str::trim).filter(|k| !k.is_empty()) {
                    cfg.insert("apiKey".into(), json!(k));
                }
                self.store.save_config(&cfg);
                Ok(json!({"ok": true}))
            }
            "/show" => {
                // 面板点「在后台修改」时，窗口打开后直接停在设置页
                if body["view"].as_str() == Some("settings") { *VIEW.lock().unwrap_or_else(|e| e.into_inner()) = Some("settings"); }
                Ok(json!({"ok": crate::show_window()}))
            }
            // 原生选文件夹对话框（网页拿不到完整路径，所以由后台弹）
            "/pick-folder" => {
                let picked = {
                    let music = body["for"].as_str() == Some("music");
                    let mut dialog = rfd::FileDialog::new().set_title(if music { "选择歌曲保存位置" } else { "选择音乐库文件夹" });
                    if let Some(now) = body["start"].as_str().filter(|p| std::path::Path::new(p).is_dir()) { dialog = dialog.set_directory(now); }
                    dialog.pick_folder()
                };
                Ok(json!({"ok": true, "path": picked.map(|p| p.display().to_string())}))
            }
            _ => bad("没有这个接口。"),
        }
    }

    /// 别的网页不能读写曲库后台。
    /// 面板和后台页面会带专用请求头，网页跨站带不了；旧版面板不带头，但它不是网页，没有 http(s) 来源。
    /// 同时核对 Host，防止有人把自己的域名指到本机。
    fn trusted(&self, request: &Request) -> bool {
        let head = |name: &'static str| request.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str().to_string());
        let hosts = [format!("127.0.0.1:{}", self.port), format!("localhost:{}", self.port)];
        if !head("Host").is_some_and(|h| hosts.contains(&h)) { return false; }
        if head("X-AX-Page").is_some() || head("X-AX-Panel").is_some() { return true; }
        let own = |v: &str| hosts.iter().any(|h| v == format!("http://{h}"));
        match head("Origin") {
            Some(o) if o.starts_with("http://") || o.starts_with("https://") => own(&o),
            // 空白来源：带浏览器标记的是网页里的隔离框架
            _ => !head("Sec-Fetch-Site").is_some_and(|s| s != "same-origin" && s != "none"),
        }
    }

    pub fn handle(self: &Arc<Self>, mut request: Request) {
        let url = request.url().to_string();
        let (path, query) = url.split_once('?').unwrap_or((url.as_str(), ""));
        let path = path.to_string();
        let query = query.to_string();
        let method = request.method().clone();
        let from_page = request.headers().iter().any(|h| h.field.equiv("X-AX-Page"));
        // 只把面板会调的接口算作「面板来访」，浏览器自己要 favicon 之类不算
        let panel_api = matches!(path.as_str(), "/health" | "/stats" | "/tracks" | "/export" | "/scan" | "/tag" | "/track" | "/match" | "/suno" | "/suno/mcp");
        if !from_page && panel_api && method != Method::Options {
            if path == "/health" && method == Method::Get {
                if let Some(v) = query_map(&query).get("panelVersion").filter(|v| panel_version(v)) {
                    let q=query_map(&query);
                    crate::fleet::panel(v,q.get("pr").map(String::as_str).unwrap_or(""),q.get("placement").map(String::as_str).unwrap_or(""),q.get("reason").and_then(|v|v.parse().ok()).unwrap_or(0));
                    *PANEL.lock().unwrap_or_else(|e| e.into_inner()) = Some((v.clone(), Instant::now()));
                }
            }
            self.last_client.store(crate::store::now(), Ordering::Relaxed);
        }
        if method == Method::Options {
            return respond(request, 204, Vec::new(), "text/plain");
        }
        let home = method == Method::Get && (path == "/" || path == "/index.html");
        if !home && !self.trusted(&request) {
            return respond_json(request, 403, &json!({"ok": false, "error": "只能从曲库后台或 Premiere 面板操作。"}));
        }
        if method == Method::Get && path == "/audio" {
            let target = query_map(&query).get("path").cloned().unwrap_or_default();
            return match self.store.contains(&target) {
                Ok(true) => respond_audio(request, &target),
                _ => respond_json(request, 404, &json!({"ok": false, "error": "这条不在库里。"})),
            };
        }
        if home {
            return respond(request, 200, PAGE.as_bytes().to_vec(), "text/html; charset=utf-8");
        }
        // 下载好的歌由后台读写，正文是音频，要赶在按文字读取之前处理
        if path == "/music/file" {
            let q = query_map(&query);
            let (dir, name) = (q.get("dir").cloned().unwrap_or_default(), q.get("name").cloned().unwrap_or_default());
            if !request.headers().iter().any(|h| h.field.equiv("X-AX-Panel")) {
                return respond_json(request, 403, &json!({"ok": false, "error": "只能从 Premiere 面板操作。"}));
            }
            if method == Method::Get {
                return match crate::music::file(self, &dir, &name) {
                    Ok(p) => respond_audio(request, &p.display().to_string()),
                    Err(ApiError::Bad(m)) | Err(ApiError::Internal(m)) => respond_json(request, 404, &json!({"ok": false, "error": m})),
                };
            }
            let length = request.body_length();
            let saved = crate::music::write(self, &dir, &name, length, request.as_reader());
            return match saved {
                Ok(v) => respond_json(request, 200, &v),
                Err(ApiError::Bad(m)) | Err(ApiError::Internal(m)) => { self.store.log(format!("保存歌曲失败：{m}")); respond_json(request, 400, &json!({"ok": false, "error": m})) }
            };
        }
        let result = if method == Method::Post {
            let mut raw = String::new();
            let _ = request.as_reader().read_to_string(&mut raw);
            // 登录、桥接操作只认后台自己的页面，转发和下载登录续期还认 Premiere 面板：别的网页带不了这些头（跨域预检不放行）。
            // 再核对 Host，防止有人把自己的域名指到本机冒充同源
            let head = |name: &'static str| request.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str().to_string());
            let local = head("Host").map_or(false, |h| h == format!("127.0.0.1:{}", self.port) || h == format!("localhost:{}", self.port));
            if path == "/music" && !(local && (from_page || head("X-AX-Panel").is_some())) {
                return respond_json(request, 403, &json!({"ok": false, "error": "只能从曲库后台或 Premiere 面板操作。"}));
            }
            if (matches!(path.as_str(), "/fleet" | "/quit") && !(local && from_page)) || (path == "/show" && !(local && (from_page || head("X-AX-Panel").is_some()))) {
                return respond_json(request,403,&json!({"ok":false}));
            }
            let mcp = path == "/suno/mcp";
            if (path.starts_with("/bridge/") || path.starts_with("/suno/") || path.starts_with("/llm/")) && !(local && (from_page || ((mcp || path == "/bridge/renew" || path == "/llm/ask" || path == "/llm/result") && head("X-AX-Panel").is_some()))) {
                return respond_json(request, 403, &json!({"ok": false, "error": "只能在曲库后台里操作。"}));
            }
            // 能读曲库外的文件，只认面板
            if (path == "/timeline" || path == "/script" || path == "/speech" || path == "/player" || path == "/update" || path == "/copy") && !(local && head("X-AX-Panel").is_some()) {
                return respond_json(request, 403, &json!({"ok": false, "error": "只能从 Premiere 面板操作。"}));
            }
            if mcp {
                let reply = self.suno.forward(&raw, head("MCP-Session-Id"), head("MCP-Protocol-Version"));
                let mut response = Response::from_data(reply.body).with_status_code(reply.status).with_header(header("Cache-Control", "no-store"));
                for (name, value) in [("Content-Type", Some(reply.kind)), ("Mcp-Session-Id", reply.session)] {
                    if let Some(h) = value.and_then(|v| Header::from_bytes(name.as_bytes(), v.as_bytes()).ok()) { response = response.with_header(h); }
                }
                let _ = request.respond(response);
                return;
            }
            let body: Value = serde_json::from_str(if raw.trim().is_empty() { "{}" } else { &raw }).unwrap_or(json!({}));
            if let Some(action) = path.strip_prefix("/bridge/") { self.bridge.post(action, &body) }
            else if let Some(action) = path.strip_prefix("/suno/") { self.suno.post(action) }
            else if path == "/copy" { crate::clip::copy(body["text"].as_str().unwrap_or("")).map(|_| json!({"ok": true})).map_err(ApiError::Bad) }
            else if path == "/music" { crate::music::post(self, &body, from_page) }
            else { self.post(&path, &body) }
        } else {
            self.get(&path, &query)
        };
        match result {
            Ok(value) => respond_json(request, 200, &value),
            Err(ApiError::Bad(message)) => respond_json(request, if message == "没有这个接口。" { 404 } else { 400 }, &json!({"ok": false, "error": message})),
            Err(ApiError::Internal(message)) => {
                self.store.log(format!("{method} {path} 出错：{message}"));
                respond_json(request, 500, &json!({"ok": false, "error": message}));
            }
        }
    }
}

/// 起服务；端口被占（已有一个后台在跑）返回 Err
pub fn serve(app: Arc<App>) -> Result<(), String> {
    let server = Server::http(("127.0.0.1", app.port)).map_err(|e| e.to_string())?;
    let server = Arc::new(server);
    // 等 Suno 出歌的转发会占住线程，多留几个给曲库
    for _ in 0..16 {
        let server = server.clone();
        let app = app.clone();
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                app.handle(request);
            }
        });
    }
    Ok(())
}

#[test]
fn versions_only() {
    assert!(panel_version("1.5.30"));
    for v in ["", "1..2", "x.2.3", "1.2", "1.2.3.4"] { assert!(!panel_version(v)); }
}
