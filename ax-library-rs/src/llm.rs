// 剧情分析和 AI 打标用的模型，统一在后台设置：DeepSeek / OpenAI 用 API Key；GPT 也可以直接用本机已登录的 Codex。
// 用本机登录时只调用 Codex 自带的命令行，由它自己带登录去请求；后台不读、不存它的登录凭证。
use crate::bridge::Job;
use crate::store::{bad, data_dir, ApiError, ApiResult, Store};
use serde_json::{json, Value};
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CODEX_TIMEOUT: Duration = Duration::from_secs(180);
/// 登录状态缓存一会儿，免得每次刷新都启动一次 Codex
static LOGIN: Mutex<Option<(Instant, Option<PathBuf>)>> = Mutex::new(None);
/// 一次只问一个，免得同时开好几个 Codex
static ASKING: Mutex<()> = Mutex::new(());

/// 本机的 Codex：先找 Codex 应用自带的（取最新），再找 PATH 里的
fn codex_exe() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("AX_CODEX") { return Some(PathBuf::from(p)).filter(|p| p.is_file()); }
    let bins = PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("OpenAI/Codex/bin");
    let newest = std::fs::read_dir(bins).into_iter().flatten().flatten()
        .map(|d| d.path().join("codex.exe")).filter(|p| p.is_file())
        .max_by_key(|p| p.metadata().and_then(|m| m.modified()).ok());
    newest.or_else(|| std::env::split_paths(&std::env::var_os("PATH")?)
        .flat_map(|d| [d.join("codex.exe"), d.join("codex.cmd")]).find(|p| p.is_file()))
}

fn quiet(exe: &Path) -> Command {
    let mut cmd = Command::new(exe);
    cmd.creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    cmd
}

/// 已登录就返回 Codex 的位置
fn codex_login(fresh: bool) -> Option<PathBuf> {
    let mut cache = LOGIN.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, found)) = cache.as_ref() {
        if !fresh && at.elapsed() < Duration::from_secs(60) { return found.clone(); }
    }
    let found = codex_exe().filter(|exe| quiet(exe).args(["login", "status"]).status().map_or(false, |s| s.success()));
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

enum Model { Codex(PathBuf), Api { url: &'static str, label: &'static str, model: String, key: String } }

impl Store {
    fn model(&self, fresh: bool) -> Result<Model, String> {
        let cfg = self.load_config();
        let text = |k: &str| cfg.get(k).and_then(Value::as_str).unwrap_or("").trim().to_string();
        let (provider, key, model) = (text("apiProvider"), text("apiKey"), text("apiModel"));
        // 选了本机登录，或者压根没填 Key：用本机登录的 GPT
        if provider == "codex" || key.is_empty() {
            return codex_login(fresh).map(Model::Codex).ok_or_else(||
                "没找到本机已登录的 GPT。先在这台电脑的 Codex 里用 ChatGPT 账号登录，或在后台「设置与日志」填 API Key。".into());
        }
        let (url, label, default) = if provider == "openai" {
            ("https://api.openai.com/v1/chat/completions", "GPT", "gpt-4.1-mini")
        } else {
            ("https://api.deepseek.com/chat/completions", "DeepSeek", "deepseek-chat")
        };
        Ok(Model::Api { url, label, model: if model.is_empty() { default.into() } else { model }, key })
    }

    /// 现在能用哪个模型。界面和面板显示用，不含 Key
    pub fn llm_status(&self, fresh: bool) -> Value {
        match self.model(fresh) {
            Ok(Model::Codex(_)) => json!({"ok": true, "ready": true, "provider": "codex", "label": "GPT", "message": "正在用本机已登录的 GPT，不用填 Key。用量算在你的 ChatGPT 套餐里。"}),
            Ok(Model::Api { label, model, .. }) => json!({"ok": true, "ready": true, "provider": "api", "label": label, "message": format!("正在用 {label} API（{model}）。")}),
            Err(message) => json!({"ok": true, "ready": false, "provider": "", "label": "", "message": message}),
        }
    }

    /// 问一次模型，返回正文。messages 是 [{ role, content }]，要求模型只回 JSON
    pub fn ask(&self, messages: &[Value], temperature: f64) -> ApiResult<String> {
        match self.model(false).map_err(ApiError::Bad)? {
            Model::Codex(exe) => self.ask_codex(&exe, messages),
            Model::Api { url, label, model, key } => {
                let agent = ureq::Agent::new_with_config(ureq::Agent::config_builder().http_status_as_error(false).timeout_global(Some(Duration::from_secs(120))).build());
                let mut reply = agent.post(url).header("Authorization", &format!("Bearer {key}"))
                    .send_json(&json!({"model": model, "temperature": temperature, "response_format": {"type": "json_object"}, "messages": messages}))
                    .map_err(|e| ApiError::Internal(format!("{label} 连不上：{e}")))?;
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
                Ok(body["choices"][0]["message"]["content"].as_str().unwrap_or("").to_string())
            }
        }
    }

    fn ask_codex(&self, exe: &Path, messages: &[Value]) -> ApiResult<String> {
        let _guard = ASKING.lock().unwrap_or_else(|e| e.into_inner());
        let fail = |e: std::io::Error| ApiError::Internal(format!("本机 GPT 没有运行起来：{e}"));
        // 空目录里只读运行，不带用户的插件和工具配置，也不留会话记录
        let work = data_dir().join("codex-work");
        std::fs::create_dir_all(&work).map_err(fail)?;
        let answer = work.join("answer.txt");
        let _ = std::fs::remove_file(&answer);
        let prompt = messages.iter().map(|m| m["content"].as_str().unwrap_or("")).collect::<Vec<_>>().join("\n\n---\n\n")
            + "\n\n---\n\n直接回答，不要运行命令、不要读文件、不要联网。只输出要求的 JSON。";
        let cfg = self.load_config();
        let mut cmd = quiet(exe);
        cmd.args(["exec", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "-s", "read-only", "--disable", "shell_tool"])
            .arg("-C").arg(&work).arg("-o").arg(&answer);
        // 模型名只在明确选了本机登录时才用，免得把 deepseek-chat 传给 GPT
        if cfg.get("apiProvider").and_then(Value::as_str) == Some("codex") {
            if let Some(model) = cfg.get("apiModel").and_then(Value::as_str).map(str::trim).filter(|m| !m.is_empty()) { cmd.arg("-m").arg(model); }
        }
        let log = work.join("last-error.txt");
        let mut child = cmd.arg("-").current_dir(&work).stdin(Stdio::piped())
            .stderr(std::fs::File::create(&log).map_err(fail)?).spawn().map_err(fail)?;
        let _job = Job::holding(&child).map_err(ApiError::Internal)?;   // 后台退出时一起收掉
        if let Some(mut stdin) = child.stdin.take() { let _ = stdin.write_all(prompt.as_bytes()); }
        let start = Instant::now();
        let status = loop {
            if let Some(status) = child.try_wait().map_err(fail)? { break status; }
            if start.elapsed() > CODEX_TIMEOUT { let _ = child.kill(); return bad("本机 GPT 超过 3 分钟没有回复，请再试一次。"); }
            std::thread::sleep(Duration::from_millis(200));
        };
        let text = std::fs::read_to_string(&answer).unwrap_or_default();
        let errors = std::fs::read_to_string(&log).unwrap_or_default();
        // 剧本和回答不留在硬盘上
        let _ = std::fs::remove_file(&answer);
        let _ = std::fs::remove_file(&log);
        if !status.success() || text.trim().is_empty() {
            *LOGIN.lock().unwrap_or_else(|e| e.into_inner()) = None;
            let line = errors.lines().rev().find(|l| l.to_lowercase().contains("error")).unwrap_or("没有返回内容");
            return bad(format!("本机 GPT 没有完成：{}", line.trim().chars().take(200).collect::<String>()));
        }
        Ok(text)
    }
}
