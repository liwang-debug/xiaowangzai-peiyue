// 剧情分析和 AI 打标用的模型，统一在后台设置：DeepSeek / KIMI / OpenAI 用 API Key；GPT、Claude 和 KIMI 也可以直接用本机已登录的账号。
// 用本机登录时只调用 Codex / Claude Code / Kimi Code 自带的命令行，由它自己带登录去请求；后台不读、不存它的登录凭证。
use crate::bridge::Job;
use crate::store::{bad, data_dir, ApiError, ApiResult, Store};
use serde_json::{json, Value};
use std::io::Write;
#[cfg(not(windows))]
use crate::mac::CommandExt;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
const CODEX_TIMEOUT: Duration = Duration::from_secs(180);
/// 登录状态缓存一会儿，免得每次刷新都启动一次 Codex
type Login = Mutex<Option<(Instant, Option<PathBuf>)>>;
static LOGIN: Login = Mutex::new(None);
static CLAUDE_LOGIN: Login = Mutex::new(None);
static KIMI_LOGIN: Login = Mutex::new(None);
/// 一次只问一个，免得同时开好几个 Codex
static ASKING: Mutex<()> = Mutex::new(());

/// 本机的 Codex：先找 Codex 应用自带的（取最新），再找 PATH 里的
fn codex_exe() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("AX_CODEX") { return Some(PathBuf::from(p)).filter(|p| p.is_file()); }
    #[cfg(not(windows))]
    return crate::mac::tool("codex");
    #[cfg(windows)]
    {
    let bins = PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("OpenAI/Codex/bin");
    let newest = std::fs::read_dir(bins).into_iter().flatten().flatten()
        .map(|d| d.path().join("codex.exe")).filter(|p| p.is_file())
        .max_by_key(|p| p.metadata().and_then(|m| m.modified()).ok());
    newest.or_else(|| std::env::split_paths(&std::env::var_os("PATH")?)
        .flat_map(|d| [d.join("codex.exe"), d.join("codex.cmd")]).find(|p| p.is_file()))
    }
}

fn quiet(exe: &Path) -> Command {
    let mut cmd = Command::new(exe);
    #[cfg(not(windows))]
    if let Ok(path) = std::env::join_paths(crate::mac::paths()) { cmd.env("PATH", path); }
    cmd.creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    cmd
}

/// 本机的 Claude Code：单独装的、npm 装的、Claude 桌面版自带的，用最新的一个。登录是共用的
fn claude_exe() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("AX_CLAUDE") { return Some(PathBuf::from(p)).filter(|p| p.is_file()); }
    #[cfg(not(windows))]
    return crate::mac::tool("claude");
    #[cfg(windows)]
    {
    let dir = |k: &str| std::env::var_os(k).map(PathBuf::from);
    let list = |p: PathBuf| std::fs::read_dir(p).into_iter().flatten().flatten().map(|d| d.path()).collect::<Vec<_>>();
    let mut found = Vec::new();
    if let Some(home) = dir("USERPROFILE") { found.push(home.join(".local/bin/claude.exe")); }
    let mut roaming: Vec<PathBuf> = dir("APPDATA").into_iter().collect();
    // 商店版桌面应用的数据在它自己的包目录里
    if let Some(local) = dir("LOCALAPPDATA") {
        roaming.extend(list(local.join("Packages")).into_iter()
            .filter(|p| p.file_name().map_or(false, |n| n.to_string_lossy().starts_with("Claude_"))).map(|p| p.join("LocalCache/Roaming")));
    }
    for base in roaming {
        found.push(base.join("npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe"));
        for version in list(base.join("Claude/claude-code")) {
            found.push(version.join("claude.exe"));
            found.extend(list(version).into_iter().map(|p| p.join("claude.exe")));
        }
    }
    if let Some(path) = std::env::var_os("PATH") { found.extend(std::env::split_paths(&path).map(|d| d.join("claude.exe"))); }
    found.into_iter().filter(|p| p.is_file()).max_by_key(|p| p.metadata().and_then(|m| m.modified()).ok())
    }
}

/// 去掉会改变登录方式的环境变量，只认本机登录的账号
fn claude_env(cmd: &mut Command) -> &mut Command {
    for (k, _) in std::env::vars_os() {
        let name = k.to_string_lossy().to_uppercase();
        if (name.starts_with("CLAUDE") || name.starts_with("ANTHROPIC")) && name != "CLAUDE_CONFIG_DIR" { cmd.env_remove(&k); }
    }
    cmd
}

fn claude_login(fresh: bool) -> Option<PathBuf> {
    login(&CLAUDE_LOGIN, fresh, claude_exe, |exe| claude_env(&mut quiet(exe)).args(["auth", "status"]).status().map_or(false, |s| s.success()))
}
fn codex_login(fresh: bool) -> Option<PathBuf> {
    login(&LOGIN, fresh, codex_exe, |exe| quiet(exe).args(["login", "status"]).status().map_or(false, |s| s.success()))
}

/// 本机的 Kimi Code 命令行。Kimi 桌面版不带可以借用的命令行，要单独装
fn kimi_exe() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("AX_KIMI") { return Some(PathBuf::from(p)).filter(|p| p.is_file()); }
    #[cfg(not(windows))]
    return crate::mac::tool("kimi");
    #[cfg(windows)]
    {
    let home = std::env::var_os("KIMI_CODE_HOME").map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(|h| PathBuf::from(h).join(".kimi-code")));
    home.map(|h| h.join("bin")).into_iter()
        .chain(std::env::var_os("PATH").iter().flat_map(std::env::split_paths))
        .flat_map(|d| [d.join("kimi.exe"), d.join("kimi.cmd")]).find(|p| p.is_file())
    }
}
/// Kimi Code 没有查登录的命令。平时装了就算，点「重新检测」时才真的问一句
fn kimi_login(fresh: bool) -> Option<PathBuf> {
    if fresh { return login(&KIMI_LOGIN, true, kimi_exe, |exe| ask_kimi(exe, None, &[json!({"content": "只输出 {\"ok\":true}"})]).is_ok()); }
    match KIMI_LOGIN.lock().unwrap_or_else(|e| e.into_inner()).as_ref() { Some((_, found)) => found.clone(), None => kimi_exe() }
}
/// 所有工具都关掉，只让它回答
const KIMI_AGENT: &str = "---\nname: ax-answer\ndescription: Answer directly with JSON\ntools: []\nsubagents: []\n---\nAnswer directly. Output only the JSON the user asks for, without code fences.\n";
/// 从逐行 JSON 里取最后一段正式回答
fn kimi_answer(lines: &str) -> Option<String> {
    lines.lines().filter_map(|l| serde_json::from_str::<Value>(l.trim()).ok())
        .filter(|v| v["role"] == "assistant" && v["tool_calls"].as_array().is_none_or(Vec::is_empty))
        .filter_map(|v| match &v["content"] {
            Value::String(s) => Some(s.clone()),
            Value::Array(parts) => Some(parts.iter().filter_map(|p| p["text"].as_str()).collect::<String>()),
            _ => None,
        }).filter(|s| !s.trim().is_empty()).last()
}
fn ask_kimi(exe: &Path, model: Option<String>, messages: &[Value]) -> ApiResult<String> {
    let _guard = ASKING.lock().unwrap_or_else(|e| e.into_inner());
    let work = data_dir().join("kimi-work");
    let answer = work.join("answer.txt");
    let agent = work.join("answer-only.md");
    std::fs::create_dir_all(&work).and_then(|_| std::fs::write(&agent, KIMI_AGENT)).map_err(|e| ApiError::Internal(format!("本机 KIMI 没有运行起来：{e}")))?;
    let mut cmd = quiet(exe);
    cmd.args(["-p", "--stdin", "--output-format", "stream-json", "--agent-file"]).arg(&agent);
    if let Some(model) = model { cmd.arg("-m").arg(model); }
    let (ok, text, errors) = run_local("KIMI", &mut cmd, &work, &answer, true, messages)?;
    match kimi_answer(&text).filter(|_| ok) {
        Some(said) => Ok(unfence(&said).to_string()),
        None => {
            let line = errors.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("没有返回内容");
            bad(format!("本机 KIMI 没有完成：{}。没登录的话，到后台「设置与日志」点「登录 KIMI」。", line.trim().chars().take(200).collect::<String>()))
        }
    }
}

/// 打开命令行自己的登录窗口，账号由用户在浏览器里登录
pub fn sign_in(provider: &str) -> ApiResult<Value> {
    if provider == "kimi" {
        let Some(exe) = kimi_exe() else { return bad(NO_KIMI) };
        *KIMI_LOGIN.lock().unwrap_or_else(|e| e.into_inner()) = None;
        #[cfg(not(windows))]
        crate::mac::terminal(&exe, &["login"]).map_err(|e| ApiError::Internal(format!("KIMI 登录窗口没有打开：{e}")))?;
        #[cfg(windows)]
        Command::new(exe).arg("login").creation_flags(CREATE_NEW_CONSOLE).spawn()
            .map_err(|e| ApiError::Internal(format!("KIMI 登录窗口没有打开：{e}")))?;
        return Ok(json!({"ok": true}));
    }
    let Some(exe) = claude_exe() else { return bad(NO_CLAUDE) };
    #[cfg(not(windows))]
    crate::mac::terminal(&exe, &["auth", "login"]).map_err(|e| ApiError::Internal(format!("Claude 登录窗口没有打开：{e}")))?;
    #[cfg(windows)]
    claude_env(&mut Command::new(exe)).args(["auth", "login"]).creation_flags(CREATE_NEW_CONSOLE).spawn()
        .map_err(|e| ApiError::Internal(format!("Claude 登录窗口没有打开：{e}")))?;
    Ok(json!({"ok": true}))
}
const NO_KIMI: &str = "这台电脑没有 Kimi Code 命令行（Kimi 桌面版的登录不能借用）。装好 Kimi Code 并登录后点「重新检测」，或改用「KIMI · 用 API Key」。";
const NO_CLAUDE: &str = "这台电脑没有 Claude Code。装 Claude 桌面版并打开一次「Code」，或单独安装 Claude Code，再点「重新检测」。";

/// 已登录就返回命令行的位置
fn login(cache: &Login, fresh: bool, find: fn() -> Option<PathBuf>, check: fn(&PathBuf) -> bool) -> Option<PathBuf> {
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, found)) = cache.as_ref() {
        if !fresh && at.elapsed() < Duration::from_secs(60) { return found.clone(); }
    }
    let found = find().filter(check);
    *cache = Some((Instant::now(), found.clone()));
    found
}

/// 分析要几十秒，面板提交后轮询取结果，免得一条请求挂太久被断开
static JOBS: Mutex<Vec<(String, Instant, Option<Result<String, String>>)>> = Mutex::new(Vec::new());

pub fn submit(store: std::sync::Arc<Store>, messages: Vec<Value>, temperature: f64) -> ApiResult<Value> {
    let mut raw = [0u8; 12];
    getrandom::fill(&mut raw).map_err(|e| ApiError::Internal(e.to_string()))?;
    let id: String = raw.iter().map(|b| format!("{b:02x}")).collect();
    {
        let mut jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
        jobs.retain(|j| j.1.elapsed() < Duration::from_secs(900));
        jobs.push((id.clone(), Instant::now(), None));
    }
    let key = id.clone();
    std::thread::spawn(move || {
        let answer = store.ask(&messages, temperature).map_err(|e| match e { ApiError::Bad(m) | ApiError::Internal(m) => m });
        if let Some(job) = JOBS.lock().unwrap_or_else(|e| e.into_inner()).iter_mut().find(|j| j.0 == key) { job.2 = Some(answer); }
    });
    Ok(json!({"ok": true, "id": id}))
}

/// 取过一次就删
pub fn result(id: &str) -> ApiResult<Value> {
    let mut jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    let Some(at) = jobs.iter().position(|j| j.0 == id) else { return bad("这次分析已经失效，请重新点一次。") };
    if jobs[at].2.is_none() { return Ok(json!({"ok": true, "done": false})); }
    match jobs.remove(at).2 { Some(Ok(content)) => Ok(json!({"ok": true, "done": true, "content": content})), Some(Err(m)) => bad(m), None => bad("没有结果。") }
}

enum Model { Codex(PathBuf), Claude(PathBuf), Kimi(PathBuf), Api { urls: &'static [&'static str], label: &'static str, model: String, key: String, env: bool } }

/// 用 API Key 的平台：（设置里的名字，显示名，地址，默认模型，环境变量）。KIMI 国内站和国际站的 Key 不通用，国内站不认再试国际站
const APIS: [(&str, &str, &[&str], &str, &str); 3] = [
    ("deepseek", "DeepSeek", &["https://api.deepseek.com/chat/completions"], "deepseek-flash", "DEEPSEEK_API_KEY"),
    ("kimi-api", "KIMI", &["https://api.moonshot.cn/v1/chat/completions", "https://api.moonshot.ai/v1/chat/completions"], "kimi-k3.1-pro", "MOONSHOT_API_KEY"),
    ("openai", "GPT", &["https://api.openai.com/v1/chat/completions"], "gpt-4.1-mini", ""),
];
/// 某个平台的 Key，以及是不是从电脑的环境变量里认出来的。每个平台各存各的，换平台不会把 Key 发错地方
fn key_of(cfg: &serde_json::Map<String, Value>, provider: &str) -> (String, bool) {
    let text = |v: Option<&Value>| v.and_then(Value::as_str).unwrap_or("").trim().to_string();
    let mut key = text(cfg.get("apiKeys").and_then(|k| k.get(provider)));
    // 旧版只有一个 Key，只给它原来的平台用；原来选的是本机登录时，分不清是哪家的，DeepSeek 和 GPT 都照旧能用
    if key.is_empty() && provider != "kimi-api" {
        let old = text(cfg.get("apiKeyOf"));
        if old.is_empty() || old == provider { key = text(cfg.get("apiKey")); }
    }
    if !key.is_empty() { return (key, false); }
    let name = APIS.iter().find(|a| a.0 == provider).map_or("", |a| a.4);
    let key = if name.is_empty() { String::new() } else { std::env::var(name).unwrap_or_default().trim().to_string() };
    let found = !key.is_empty();
    (key, found)
}
/// 存设置。换平台前先记下旧版那个 Key 是谁的
pub fn save_choice(cfg: &mut serde_json::Map<String, Value>, body: &Value) {
    let was = cfg.get("apiProvider").and_then(Value::as_str).unwrap_or("deepseek").to_string();
    if cfg.contains_key("apiKey") && !cfg.contains_key("apiKeyOf") && (was == "deepseek" || was == "openai") { cfg.insert("apiKeyOf".into(), json!(was)); }
    for key in ["apiProvider", "apiModel"] { if let Some(v) = body[key].as_str() { cfg.insert(key.into(), json!(v.trim())); } }
    let provider = cfg.get("apiProvider").and_then(Value::as_str).unwrap_or("deepseek").to_string();
    if let (Some(key), true) = (body["apiKey"].as_str().map(str::trim).filter(|k| !k.is_empty()), APIS.iter().any(|a| a.0 == provider)) {
        let keys = cfg.entry("apiKeys").or_insert_with(|| json!({}));
        if !keys.is_object() { *keys = json!({}); }
        keys[provider.as_str()] = json!(key);
    }
}
/// 各平台有没有 Key，只给尾号
pub fn keys_view(cfg: &serde_json::Map<String, Value>) -> Value {
    Value::Object(APIS.iter().map(|a| {
        let (key, env) = key_of(cfg, a.0);
        let tail: String = if key.chars().count() > 8 { key.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect() } else { String::new() };
        (a.0.to_string(), json!({"has": !key.is_empty(), "tail": tail, "env": env}))
    }).collect())
}
/// 各家参数不一样：DeepSeek 默认会先思考，打标和分析用不着；KIMI K3 一直思考，调到最低，也不收温度
fn request(label: &str, model: &str, temperature: f64, messages: &[Value]) -> Value {
    let mut body = json!({"model": model, "response_format": {"type": "json_object"}, "messages": messages});
    match label {
        "KIMI" => if model.starts_with("kimi-k3") { body["reasoning_effort"] = json!("low"); },
        "DeepSeek" => {
            body["temperature"] = json!(temperature);
            // 这两个名字 2026 年 7 月停用了，换成对应的新模型
            let think = match model { "deepseek-chat" => { body["model"] = json!("deepseek-flash"); false } "deepseek-reasoner" => { body["model"] = json!("deepseek-flash"); true } _ => false };
            body["thinking"] = json!({"type": if think { "enabled" } else { "disabled" }});
        }
        _ => body["temperature"] = json!(temperature),
    }
    body
}

impl Store {
    fn model(&self, fresh: bool) -> Result<Model, String> {
        let cfg = self.load_config();
        let text = |k: &str| cfg.get(k).and_then(Value::as_str).unwrap_or("").trim().to_string();
        let (provider, model) = (text("apiProvider"), text("apiModel"));
        let api = |name: &str| APIS.iter().find(|a| a.0 == name).map(|a| { let (key, env) = key_of(&cfg, name); (a, key, env) }).filter(|(_, key, _)| !key.is_empty());
        let with = |(a, key, env): (&(&'static str, &'static str, &'static [&'static str], &'static str, &str), String, bool)| Model::Api { urls: a.2, label: a.1, model: if model.is_empty() { a.3.into() } else { model.clone() }, key, env };
        if provider == "claude" {
            return claude_login(fresh).map(Model::Claude).ok_or_else(|| if claude_exe().is_some() {
                "这台电脑的 Claude 还没登录。到后台「设置与日志」点「登录 Claude」。Claude 桌面版的登录不通用，要单独登录一次。".into()
            } else { NO_CLAUDE.into() });
        }
        if provider == "kimi" { return kimi_login(fresh).map(Model::Kimi).ok_or_else(|| if kimi_exe().is_some() {
            "这台电脑的 Kimi Code 没有回应，多半是还没登录。点「登录 KIMI」，登录后再点「重新检测」。".into()
        } else { NO_KIMI.into() }); }
        if provider == "kimi-api" { return api("kimi-api").map(with).ok_or_else(|| "还没填 KIMI 的 API Key。到 platform.kimi.com 创建，填在下面。".into()); }
        let picked = api(if provider == "openai" { "openai" } else { "deepseek" }).filter(|k| !(provider.is_empty() && k.2));
        // 选了本机登录，或者压根没填 Key：用本机登录的 GPT；没指定用谁时，GPT 没登录就看 Claude
        if provider == "codex" || picked.is_none() {
            if let Some(exe) = codex_login(fresh) { return Ok(Model::Codex(exe)); }
            if provider != "codex" { if let Some(exe) = claude_login(fresh) { return Ok(Model::Claude(exe)); } }
            // 没指定用谁：电脑的环境变量里有 DeepSeek 或 KIMI 的 Key 就用
            if provider.is_empty() { if let Some(k) = api("deepseek").or_else(|| api("kimi-api")) { return Ok(with(k)); } }
            return Err("没找到本机已登录的 GPT。先在这台电脑的 Codex 里用 ChatGPT 账号登录，或在后台「设置与日志」改用 Claude、KIMI，或填 DeepSeek 等的 API Key。".into());
        }
        Ok(with(picked.unwrap()))
    }

    /// 现在能用哪个模型。界面和面板显示用，不含 Key
    pub fn llm_status(&self, fresh: bool) -> Value {
        match self.model(fresh) {
            Ok(Model::Codex(_)) => json!({"ok": true, "ready": true, "provider": "codex", "label": "GPT", "message": "正在用本机已登录的 GPT，不用填 Key。用量算在你的 ChatGPT 套餐里。"}),
            Ok(Model::Claude(_)) => json!({"ok": true, "ready": true, "provider": "claude", "label": "Claude", "message": "正在用本机已登录的 Claude，不用填 Key。用量算在你的 Claude 套餐里。"}),
            Ok(Model::Kimi(_)) => json!({"ok": true, "ready": true, "provider": "kimi", "label": "KIMI", "message": if fresh { "KIMI 已登录，可以用。用量算在你的 KIMI 套餐里；每次提问 Kimi Code 会在它自己的记录里留一份。" } else { "已找到本机的 Kimi Code。点「重新检测」可以确认登录（会问一句很短的话）。" }}),
            Ok(Model::Api { label, model, env, .. }) => json!({"ok": true, "ready": true, "provider": "api", "label": label, "message": format!("正在用 {label} API（{model}）。{}", if env { "Key 是从这台电脑的环境变量里认出来的。" } else { "" })}),
            Err(message) => json!({"ok": true, "ready": false, "provider": "", "label": "", "message": message}),
        }
    }

    /// 问一次模型，返回正文。messages 是 [{ role, content }]，要求模型只回 JSON
    pub fn ask(&self, messages: &[Value], temperature: f64) -> ApiResult<String> {
        match self.model(false).map_err(ApiError::Bad)? {
            Model::Codex(exe) => self.ask_codex(&exe, messages),
            Model::Claude(exe) => self.ask_claude(&exe, messages),
            Model::Kimi(exe) => ask_kimi(&exe, self.local_model("kimi"), messages).inspect_err(|_| *KIMI_LOGIN.lock().unwrap_or_else(|e| e.into_inner()) = None),
            Model::Api { urls, label, model, key, .. } => {
                let agent = ureq::Agent::new_with_config(ureq::Agent::config_builder().http_status_as_error(false).timeout_global(Some(Duration::from_secs(if label == "KIMI" { 180 } else { 120 }))).build());
                let data = request(label, &model, temperature, messages);
                let send = |url: &str| agent.post(url).header("Authorization", &format!("Bearer {key}")).send_json(&data)
                    .map_err(|e| ApiError::Internal(format!("{label} 连不上：{e}")));
                let mut reply = send(urls[0])?;
                for url in &urls[1..] { if reply.status().as_u16() == 401 { reply = send(url)?; } }
                let status = reply.status().as_u16();
                let body: Value = reply.body_mut().read_json().unwrap_or(json!({}));
                if status != 200 {
                    let detail: String = body["error"]["message"].as_str().unwrap_or("").chars().take(160).collect();
                    return bad(match status {
                        401 => format!("{label} 的 API Key 无效或已过期，到后台「设置与日志」更换。"),
                        402 | 429 => format!("{label} 余额不足或请求太频繁。{detail}"),
                        _ => format!("{label} 返回 HTTP {status}。{detail}"),
                    });
                }
                let said = body["choices"][0]["message"]["content"].as_str().unwrap_or("").trim();
                if said.is_empty() { return bad(format!("{label} 这次没有返回内容，请再试一次。")); }
                Ok(said.to_string())
            }
        }
    }

    /// 明确选了这个本机登录时，设置里填的模型名才算数，免得把 deepseek-chat 传过去
    fn local_model(&self, provider: &str) -> Option<String> {
        let cfg = self.load_config();
        if cfg.get("apiProvider").and_then(Value::as_str) != Some(provider) { return None; }
        cfg.get("apiModel").and_then(Value::as_str).map(str::trim).filter(|m| !m.is_empty()).map(String::from)
    }

    fn ask_claude(&self, exe: &Path, messages: &[Value]) -> ApiResult<String> {
        let _guard = ASKING.lock().unwrap_or_else(|e| e.into_inner());
        let work = data_dir().join("claude-work");
        let answer = work.join("answer.txt");
        let mut cmd = quiet(exe);
        // 不给任何工具，不带用户的插件、规则和 MCP，也不留会话记录
        claude_env(&mut cmd).args(["-p", "--output-format", "json", "--tools", "", "--strict-mcp-config", "--setting-sources", "",
            "--no-session-persistence", "--disable-slash-commands", "--system-prompt", "Answer directly. Output only the JSON the user asks for, without code fences.",
            "--model", self.local_model("claude").as_deref().unwrap_or("sonnet")]);
        let (ok, text, errors) = run_local("Claude", &mut cmd, &work, &answer, true, messages)?;
        let reply: Value = serde_json::from_str(text.trim()).unwrap_or(Value::Null);
        let said = reply["result"].as_str().unwrap_or("").trim();
        if !ok || said.is_empty() || reply["is_error"].as_bool() == Some(true) {
            *CLAUDE_LOGIN.lock().unwrap_or_else(|e| e.into_inner()) = None;
            if said.contains("Not logged in") || said.contains("/login") { return bad("Claude 登录已失效，到后台「设置与日志」点「登录 Claude」。"); }
            let line = if said.is_empty() { errors.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("没有返回内容") } else { said };
            return bad(format!("本机 Claude 没有完成：{}", line.trim().chars().take(200).collect::<String>()));
        }
        Ok(unfence(said).to_string())
    }

    fn ask_codex(&self, exe: &Path, messages: &[Value]) -> ApiResult<String> {
        let _guard = ASKING.lock().unwrap_or_else(|e| e.into_inner());
        // 空目录里只读运行，不带用户的插件和工具配置，也不留会话记录
        let work = data_dir().join("codex-work");
        let answer = work.join("answer.txt");
        let mut cmd = quiet(exe);
        cmd.args(["exec", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "-s", "read-only", "--disable", "shell_tool"])
            .arg("-C").arg(&work).arg("-o").arg(&answer);
        if let Some(model) = self.local_model("codex") { cmd.arg("-m").arg(model); }
        cmd.arg("-");
        let (ok, text, errors) = run_local("GPT", &mut cmd, &work, &answer, false, messages)?;
        if !ok || text.trim().is_empty() {
            *LOGIN.lock().unwrap_or_else(|e| e.into_inner()) = None;
            let line = errors.lines().rev().find(|l| l.to_lowercase().contains("error")).unwrap_or("没有返回内容");
            return bad(format!("本机 GPT 没有完成：{}", line.trim().chars().take(200).collect::<String>()));
        }
        Ok(text)
    }
}

/// 模型偶尔还是会包一层 ```json
fn unfence(text: &str) -> &str {
    let Some(rest) = text.trim().strip_prefix("```") else { return text.trim() };
    rest.strip_prefix("json").unwrap_or(rest).trim().trim_end_matches("```").trim()
}

/// 在空目录里跑一次本机命令行：提问走标准输入，回答落到 answer。返回 (是否成功, 回答, 报错)
fn run_local(name: &str, cmd: &mut Command, work: &Path, answer: &Path, to_stdout: bool, messages: &[Value]) -> ApiResult<(bool, String, String)> {
    let fail = |e: std::io::Error| ApiError::Internal(format!("本机 {name} 没有运行起来：{e}"));
    std::fs::create_dir_all(work).map_err(fail)?;
    let _ = std::fs::remove_file(answer);
    let prompt = messages.iter().map(|m| m["content"].as_str().unwrap_or("")).collect::<Vec<_>>().join("\n\n---\n\n")
        + "\n\n---\n\n直接回答，不要运行命令、不要读文件、不要联网。只输出要求的 JSON。";
    let log = work.join("last-error.txt");
    if to_stdout { cmd.stdout(std::fs::File::create(answer).map_err(fail)?); }
    let mut child = cmd.current_dir(work).stdin(Stdio::piped()).stderr(std::fs::File::create(&log).map_err(fail)?).spawn().map_err(fail)?;
    if to_stdout { cmd.stdout(Stdio::null()); }
    cmd.stderr(Stdio::null());   // 放开文件，结束后才删得掉
    let _job = Job::holding(&child).map_err(ApiError::Internal)?;   // 后台退出时一起收掉
    if let Some(mut stdin) = child.stdin.take() { let _ = stdin.write_all(prompt.as_bytes()); }
    let start = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(fail)? { break Some(status); }
        if start.elapsed() > CODEX_TIMEOUT { let _ = child.kill(); let _ = child.wait(); break None; }
        std::thread::sleep(Duration::from_millis(200));
    };
    let text = std::fs::read_to_string(answer).unwrap_or_default();
    let errors = std::fs::read_to_string(&log).unwrap_or_default();
    // 剧本和回答不留在硬盘上
    let _ = std::fs::remove_file(answer);
    let _ = std::fs::remove_file(&log);
    match status {
        Some(status) => Ok((status.success(), text, errors)),
        None => bad(format!("本机 {name} 超过 3 分钟没有回复，请再试一次。")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keys_stay_with_their_vendor() {
        let mut cfg = json!({"apiProvider": "deepseek", "apiKey": "sk-old-deepseek-1234"}).as_object().unwrap().clone();
        save_choice(&mut cfg, &json!({"apiProvider": "kimi-api"}));
        assert!(key_of(&cfg, "kimi-api").0 != "sk-old-deepseek-1234" && key_of(&cfg, "openai").0.is_empty());
        save_choice(&mut cfg, &json!({"apiProvider": "kimi-api", "apiKey": " sk-kimi-5678 "}));
        assert_eq!((key_of(&cfg, "kimi-api").0.as_str(), key_of(&cfg, "deepseek").0.as_str()), ("sk-kimi-5678", "sk-old-deepseek-1234"));
        let shown = keys_view(&cfg).to_string();
        assert!(shown.contains("5678") && !shown.contains("sk-kimi"));
        // 选本机登录时填的 Key 不知道是谁的，不存
        save_choice(&mut cfg, &json!({"apiProvider": "codex", "apiKey": "sk-x"}));
        assert!(!json!(cfg).to_string().contains("sk-x"));
    }
    #[test]
    fn each_vendor_gets_its_own_parameters() {
        let b = request("DeepSeek", "deepseek-chat", 0.3, &[]);
        assert!(b["model"] == "deepseek-flash" && b["thinking"]["type"] == "disabled" && b["temperature"] == 0.3);
        assert_eq!(request("DeepSeek", "deepseek-reasoner", 0.3, &[])["thinking"]["type"], "enabled");
        let b = request("KIMI", "kimi-k3.1-pro", 0.3, &[]);
        assert!(b["temperature"].is_null() && b["reasoning_effort"] == "low" && b["thinking"].is_null());
        assert!(request("GPT", "gpt-4.1-mini", 0.3, &[])["thinking"].is_null());
    }
    #[test]
    fn kimi_final_answer() {
        let t = "{\"role\":\"assistant\",\"content\":\"先看看\",\"tool_calls\":[{}]}\n{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"{\\\"a\\\":1}\"}]}\n{\"type\":\"session.resume_hint\"}\n";
        assert_eq!(kimi_answer(t).unwrap(), "{\"a\":1}");
        assert!(kimi_answer("not json").is_none());
    }
    #[test]
    fn fences_are_removed() {
        for t in ["{\"a\":1}", "```json\n{\"a\":1}\n```", " ```\n{\"a\":1}\n``` "] { assert_eq!(super::unfence(t), "{\"a\":1}"); }
    }
}
