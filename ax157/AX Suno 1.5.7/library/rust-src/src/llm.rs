// 剧情分析和 AI 打标用的模型，统一在后台设置：DeepSeek / OpenAI 用 API Key；GPT 和 Claude 也可以直接用本机已登录的账号。
// 用本机登录时只调用 Codex / Claude Code 自带的命令行，由它自己带登录去请求；后台不读、不存它的登录凭证。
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
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
const CODEX_TIMEOUT: Duration = Duration::from_secs(180);
/// 登录状态缓存一会儿，免得每次刷新都启动一次 Codex
type Login = Mutex<Option<(Instant, Option<PathBuf>)>>;
static LOGIN: Login = Mutex::new(None);
static CLAUDE_LOGIN: Login = Mutex::new(None);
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

/// 本机的 Claude Code：单独装的、npm 装的、Claude 桌面版自带的，用最新的一个。登录是共用的
fn claude_exe() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("AX_CLAUDE") { return Some(PathBuf::from(p)).filter(|p| p.is_file()); }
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

/// 打开 Claude 自己的登录窗口，账号由用户在浏览器里登录
pub fn sign_in_claude() -> ApiResult<Value> {
    let Some(exe) = claude_exe() else { return bad(NO_CLAUDE) };
    let mut cmd = Command::new(exe);
    claude_env(&mut cmd).args(["auth", "login"]).creation_flags(CREATE_NEW_CONSOLE).spawn()
        .map_err(|e| ApiError::Internal(format!("Claude 登录窗口没有打开：{e}")))?;
    Ok(json!({"ok": true}))
}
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

enum Model { Codex(PathBuf), Claude(PathBuf), Api { url: &'static str, label: &'static str, model: String, key: String } }

impl Store {
    fn model(&self, fresh: bool) -> Result<Model, String> {
        let cfg = self.load_config();
        let text = |k: &str| cfg.get(k).and_then(Value::as_str).unwrap_or("").trim().to_string();
        let (provider, key, model) = (text("apiProvider"), text("apiKey"), text("apiModel"));
        if provider == "claude" {
            return claude_login(fresh).map(Model::Claude).ok_or_else(|| if claude_exe().is_some() {
                "这台电脑的 Claude 还没登录。到后台「设置与日志」点「登录 Claude」。Claude 桌面版的登录不通用，要单独登录一次。".into()
            } else { NO_CLAUDE.into() });
        }
        // 选了本机登录，或者压根没填 Key：用本机登录的 GPT；没指定用谁时，GPT 没登录就看 Claude
        if provider == "codex" || key.is_empty() {
            if let Some(exe) = codex_login(fresh) { return Ok(Model::Codex(exe)); }
            if provider != "codex" { if let Some(exe) = claude_login(fresh) { return Ok(Model::Claude(exe)); } }
            return Err("没找到本机已登录的 GPT。先在这台电脑的 Codex 里用 ChatGPT 账号登录，或在后台「设置与日志」改用 Claude、填 API Key。".into());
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
            Ok(Model::Claude(_)) => json!({"ok": true, "ready": true, "provider": "claude", "label": "Claude", "message": "正在用本机已登录的 Claude，不用填 Key。用量算在你的 Claude 套餐里。"}),
            Ok(Model::Api { label, model, .. }) => json!({"ok": true, "ready": true, "provider": "api", "label": label, "message": format!("正在用 {label} API（{model}）。")}),
            Err(message) => json!({"ok": true, "ready": false, "provider": "", "label": "", "message": message}),
        }
    }

    /// 问一次模型，返回正文。messages 是 [{ role, content }]，要求模型只回 JSON
    pub fn ask(&self, messages: &[Value], temperature: f64) -> ApiResult<String> {
        match self.model(false).map_err(ApiError::Bad)? {
            Model::Codex(exe) => self.ask_codex(&exe, messages),
            Model::Claude(exe) => self.ask_claude(&exe, messages),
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
    #[test]
    fn fences_are_removed() {
        for t in ["{\"a\":1}", "```json\n{\"a\":1}\n```", " ```\n{\"a\":1}\n``` "] { assert_eq!(super::unfence(t), "{\"a\":1}"); }
    }
}
