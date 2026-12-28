// Suno 官方授权（OAuth + PKCE）和请求转发：登录只在后台做一次，Premiere 面板的 MCP 请求经这里带上令牌发出。
// 令牌用 Windows DPAPI 加密存在本机，不进日志，也不返回给面板或网页。
use crate::store::{bad, data_dir, now, ApiError, ApiResult, Store};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tiny_http::{Header, Response, Server};

const SCOPES: [&str; 8] = ["api:v0", "credits:spend", "download", "library:read", "library:search", "library:write", "offline_access", "profile:read"];
const LOGIN_MINUTES: u64 = 15;

#[derive(Clone)]
struct Tokens { access: String, refresh: String, expires: i64, client: String }

#[derive(Default)]
struct State { tokens: Option<Tokens>, waiting: bool, message: String }

pub struct Suno {
    store: Arc<Store>,
    state: Mutex<State>,
    /// 同一时间只续期一次：续期令牌用过就换新，并发会互相作废
    refreshing: Mutex<()>,
    login_round: AtomicU64,
    /// 授权成功后顺手把桥接的登录也存好
    bridge: Arc<crate::bridge::Bridge>,
    /// 只给自动测试用：指向本机的模拟服务
    test_origin: Option<String>,
    callback_port: u16,
    file: PathBuf,
}

pub struct Reply { pub status: u16, pub kind: String, pub session: Option<String>, pub body: Vec<u8> }

// ---------- 小工具 ----------
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }

fn encode(text: &str) -> String {
    text.bytes().map(|b| match b {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
        _ => format!("%{b:02X}"),
    }).collect()
}

fn form(pairs: &[(&str, &str)]) -> String {
    pairs.iter().map(|(k, v)| format!("{k}={}", encode(v))).collect::<Vec<_>>().join("&")
}

fn random(length: usize) -> Result<String, String> {
    let mut bytes = vec![0u8; length];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn is_suno(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else { return false };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("").to_lowercase();
    host == "suno.com" || (host.ends_with(".suno.com") && !host.contains(['@', ':']))
}

/// ureq 不认 Windows 的系统代理，这里自己读（开着代理软件时面板能连、后台也要能连）
fn system_proxy() -> Option<ureq::Proxy> {
    #[cfg(not(windows))]
    return crate::mac::proxy().and_then(|p| proxy_address(&p)).and_then(|a| ureq::Proxy::new(&a).ok());
    #[cfg(windows)]
    windows_proxy()
}
#[cfg(windows)]
fn windows_proxy() -> Option<ureq::Proxy> {
    use windows_sys::Win32::System::Registry::*;
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let key = wide(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings");
    let (name_on, name_server) = (wide("ProxyEnable"), wide("ProxyServer"));
    let mut on = 0u32;
    let mut size = 4u32;
    let mut text = [0u16; 1024];
    let mut text_size = 2048u32;
    unsafe {
        if RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), name_on.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), &mut on as *mut _ as *mut _, &mut size) != 0 || on == 0 { return None; }
        if RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), name_server.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), text.as_mut_ptr() as *mut _, &mut text_size) != 0 { return None; }
    }
    let end = text.iter().position(|c| *c == 0).unwrap_or(text.len());
    proxy_address(&String::from_utf16_lossy(&text[..end])).and_then(|a| ureq::Proxy::new(&a).ok())
}

fn proxy_address(setting: &str) -> Option<String> {
    let pick = if setting.contains('=') {
        let find = |name: &str| setting.split(';').find_map(|p| p.trim().strip_prefix(name).map(str::to_string));
        find("https=").or_else(|| find("http="))?
    } else { setting.trim().to_string() };
    let pick = pick.trim_start_matches("http://").trim_start_matches("https://").to_string();
    (!pick.is_empty()).then(|| format!("http://{pick}"))
}

// ---------- DPAPI ----------
#[cfg(not(windows))]
use crate::mac::keychain as dpapi;
#[cfg(windows)]
fn dpapi(data: &[u8], protect: bool) -> Option<Vec<u8>> {
    use windows_sys::Win32::Security::Cryptography::*;
    let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
    let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    unsafe {
        let ok = if protect {
            CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
        } else {
            CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
        };
        if ok == 0 || out.pbData.is_null() { return None; }
        let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        windows_sys::Win32::Foundation::LocalFree(out.pbData as _);
        Some(bytes)
    }
}

fn read_tokens(file: &Path) -> Option<Tokens> {
    let v: Value = serde_json::from_slice(&dpapi(&std::fs::read(file).ok()?, false)?).ok()?;
    let text = |k: &str| v[k].as_str().unwrap_or("").to_string();
    Some(Tokens { access: text("access"), refresh: text("refresh"), expires: v["expires"].as_i64()?, client: text("client") }).filter(|t| !t.access.is_empty())
}

/// 找 Edge / Chrome，顺序和桥接的登录浏览器一致，才会用到同一份登录
#[cfg(not(windows))]
use crate::mac::browser as find_browser;
#[cfg(windows)]
fn find_browser() -> Option<PathBuf> {
    [r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe", r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
     r"C:\Program Files\Google\Chrome\Application\chrome.exe", r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"]
        .iter().map(PathBuf::from).find(|p| p.is_file())
}

impl Suno {
    pub fn new(store: Arc<Store>, bridge: Arc<crate::bridge::Bridge>) -> Self {
        let file = data_dir().join("suno_auth.bin");
        let state = State { tokens: read_tokens(&file), ..State::default() };
        Suno {
            store, bridge, file, state: Mutex::new(state), refreshing: Mutex::new(()), login_round: AtomicU64::new(0),
            test_origin: std::env::var("AX_SUNO_TEST_ORIGIN").ok().filter(|o| o.starts_with("http://127.0.0.1:")),
            callback_port: std::env::var("AX_SUNO_CALLBACK_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(47399),
        }
    }

    fn origin(&self) -> &str { self.test_origin.as_deref().unwrap_or("https://api.suno.com") }
    fn resource(&self) -> String { format!("{}/mcp", self.origin()) }
    fn redirect(&self) -> String { format!("http://127.0.0.1:{}/suno-callback", self.callback_port) }
    fn trusted(&self, url: &str) -> bool { is_suno(url) || self.test_origin.as_ref().map_or(false, |o| url.starts_with(&format!("{o}/"))) }

    fn agent(&self, seconds: u64) -> ureq::Agent {
        let mut config = ureq::Agent::config_builder().http_status_as_error(false).max_redirects(0).timeout_global(Some(Duration::from_secs(seconds)));
        if self.test_origin.is_some() { config = config.proxy(None); }
        else if let Some(proxy) = system_proxy() { config = config.proxy(Some(proxy)); }
        ureq::Agent::new_with_config(config.build())
    }

    /// 返回 (HTTP 状态, JSON)；连不上返回 Err
    fn json(&self, url: &str, post: Option<(&str, &str)>) -> Result<(u16, Value), String> {
        if !self.trusted(url) { return Err("Suno 授权服务地址校验失败。".into()); }
        let agent = self.agent(30);
        let mut reply = match post {
            Some((kind, body)) => agent.post(url).header("Content-Type", kind).send(body),
            None => agent.get(url).call(),
        }.map_err(|e| format!("连不上 Suno：{e}。检查网络或代理。"))?;
        let status = reply.status().as_u16();
        let text = reply.body_mut().read_to_string().map_err(|e| format!("Suno 返回读不了：{e}"))?;
        Ok((status, serde_json::from_str(&text).unwrap_or(Value::Null)))
    }

    fn json_ok(&self, url: &str, post: Option<(&str, &str)>) -> Result<Value, String> {
        match self.json(url, post)? {
            (200..=299, v) if v.is_object() => Ok(v),
            (status, _) => Err(format!("Suno 授权服务返回 HTTP {status}。")),
        }
    }

    fn metadata(&self) -> Result<Value, String> {
        let resource = self.json_ok(&format!("{}/.well-known/oauth-protected-resource/mcp", self.origin()), None)?;
        let issuer = resource["authorization_servers"][0].as_str().unwrap_or("").to_string();
        if !self.trusted(&issuer) { return Err("Suno 没有返回有效的授权服务地址。".into()); }
        let split = issuer.find("://").map(|i| i + 3).and_then(|s| issuer[s..].find('/').map(|i| s + i)).unwrap_or(issuer.len());
        let meta = self.json_ok(&format!("{}/.well-known/oauth-authorization-server{}", &issuer[..split], &issuer[split..]), None)?;
        for key in ["authorization_endpoint", "token_endpoint", "registration_endpoint"] {
            if !self.trusted(meta[key].as_str().unwrap_or("")) { return Err("Suno 授权服务地址校验失败。".into()); }
        }
        Ok(meta)
    }

    // ---------- 令牌 ----------
    fn set_tokens(&self, tokens: Option<Tokens>) {
        match &tokens {
            Some(t) => {
                let raw = json!({"access": t.access, "refresh": t.refresh, "expires": t.expires, "client": t.client}).to_string();
                let saved = dpapi(raw.as_bytes(), true).map(|b| std::fs::write(&self.file, b));
                if !matches!(saved, Some(Ok(()))) { self.store.log("Suno 登录没能保存到本机，关掉后台后要重新登录。"); }
            }
            None => {
                #[cfg(not(windows))]
                crate::mac::keychain_clear();
                let _ = std::fs::remove_file(&self.file);
            }
        }
        lock(&self.state).tokens = tokens;
    }

    /// Err 里的 bool：授权本身已失效（要重新登录），而不是网络问题
    fn exchange(&self, pairs: &[(&str, &str)], client: &str, old_refresh: &str) -> Result<Tokens, (bool, String)> {
        let meta = self.metadata().map_err(|e| (false, e))?;
        let resource = self.resource();
        let mut all = pairs.to_vec();
        all.push(("client_id", client));
        all.push(("resource", &resource));
        let (status, v) = self.json(meta["token_endpoint"].as_str().unwrap_or(""), Some(("application/x-www-form-urlencoded", &form(&all)))).map_err(|e| (false, e))?;
        let access = v["access_token"].as_str().unwrap_or("");
        if !(200..300).contains(&status) || access.is_empty() {
            return Err((status == 400 || status == 401, format!("Suno 授权服务返回 HTTP {status}。")));
        }
        Ok(Tokens {
            access: access.into(), refresh: v["refresh_token"].as_str().unwrap_or(old_refresh).into(),
            expires: now() + v["expires_in"].as_i64().filter(|s| *s > 0).unwrap_or(3600), client: client.into(),
        })
    }

    /// stale：刚被 Suno 拒绝的令牌，强制换一个
    fn access(&self, stale: Option<&str>) -> Result<String, (u16, String)> {
        let fresh = |t: &Tokens| t.expires > now() + 30 && stale != Some(t.access.as_str());
        let missing = || (401, "还没登录 Suno，请到曲库后台的「Suno 桥接」页登录。".to_string());
        if let Some(t) = lock(&self.state).tokens.as_ref().filter(|t| fresh(t)) { return Ok(t.access.clone()); }
        let _one = lock(&self.refreshing);
        // 排队期间别的请求可能已经续好了
        let current = lock(&self.state).tokens.clone();
        let Some(old) = current else { return Err(missing()) };
        if fresh(&old) { return Ok(old.access); }
        let expired = || (401, "Suno 登录已过期，请到曲库后台的「Suno 桥接」页重新登录。".to_string());
        if old.refresh.is_empty() { self.set_tokens(None); return Err(expired()); }
        let round = self.login_round.load(Ordering::SeqCst);
        let result = self.exchange(&[("grant_type", "refresh_token"), ("refresh_token", &old.refresh)], &old.client, &old.refresh);
        // 续期途中用户断开或换了账号，就不要再动现在的登录
        let same = lock(&self.state).tokens.as_ref().map_or(false, |t| t.access == old.access);
        if !same || (result.is_ok() && round != self.login_round.load(Ordering::SeqCst) && !same) { return Err((502, "登录状态刚变化，请再试一次。".into())); }
        match result {
            Ok(t) => { let access = t.access.clone(); self.set_tokens(Some(t)); Ok(access) }
            Err((true, _)) => { self.set_tokens(None); self.store.log("Suno 登录已失效，需要重新登录。"); Err(expired()) }
            Err((false, e)) => Err((502, e)),
        }
    }

    // ---------- 登录 ----------
    fn login(self: &Arc<Self>) -> ApiResult<Value> {
        let round = self.login_round.fetch_add(1, Ordering::SeqCst) + 1;
        let fail = ApiError::Internal;
        let meta = self.metadata().map_err(fail)?;
        let redirect = self.redirect();
        let request = json!({"client_name": "AX Suno for Premiere", "redirect_uris": [redirect], "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"], "token_endpoint_auth_method": "none", "scope": SCOPES.join(" ")}).to_string();
        let client = self.json_ok(meta["registration_endpoint"].as_str().unwrap_or(""), Some(("application/json", &request))).map_err(fail)?["client_id"].as_str().unwrap_or("").to_string();
        if client.is_empty() { return bad("Suno 未返回客户端 ID。"); }
        // 上一轮登录的监听最多半秒后放开端口
        let mut server = Err(String::new());
        for _ in 0..12 {
            server = Server::http(("127.0.0.1", self.callback_port)).map_err(|e| e.to_string());
            if server.is_ok() { break; }
            std::thread::sleep(Duration::from_millis(250));
        }
        let server = server.map_err(|e| fail(format!("端口 {} 被占用，收不到 Suno 的授权结果：{e}", self.callback_port)))?;
        let verifier = random(32).map_err(fail)?;
        let secret = random(24).map_err(fail)?;
        let supported = meta["scopes_supported"].as_array().cloned();
        let scope = SCOPES.iter().filter(|s| supported.as_ref().map_or(true, |a| a.iter().any(|v| v == **s))).copied().collect::<Vec<_>>().join(" ");
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let url = format!("{}?{}", meta["authorization_endpoint"].as_str().unwrap_or(""), form(&[
            ("response_type", "code"), ("client_id", &client), ("redirect_uri", &redirect), ("resource", &self.resource()), ("state", &secret),
            ("code_challenge", &challenge), ("code_challenge_method", "S256"), ("scope", &scope), ("prompt", "consent")]));
        if self.test_origin.is_none() { self.open_browser(&url)?; }
        { let mut s = lock(&self.state); s.waiting = true; s.message.clear(); }
        let me = self.clone();
        std::thread::spawn(move || me.wait_callback(server, round, client, verifier, secret));
        let mut reply = json!({"ok": true});
        if self.test_origin.is_some() { reply["url"] = json!(url); }
        Ok(reply)
    }

    /// 用桥接那个登录浏览器打开授权页：登录一次，生成和下载两边都能用
    fn open_browser(&self, url: &str) -> ApiResult<()> {
        let Some(exe) = find_browser() else { return bad("没找到 Edge 或 Chrome，请先装一个浏览器。") };
        let profile = data_dir().join("login-profile");
        let _ = std::fs::create_dir_all(&profile);
        let port = std::env::var("AX_LOGIN_PORT").unwrap_or_else(|_| "17833".into());
        Command::new(exe)
            .arg(format!("--remote-debugging-port={port}")).arg(format!("--user-data-dir={}", profile.display()))
            .args(["--no-first-run", "--no-default-browser-check", "--disable-features=msEdgeSplitScreen,msEdgeSidebarV2"]).arg(url)
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
            .spawn().map(|_| ()).map_err(|e| ApiError::Internal(format!("打不开登录浏览器：{e}")))
    }

    fn wait_callback(&self, server: Server, round: u64, client: String, verifier: String, secret: String) {
        let end = Instant::now() + Duration::from_secs(LOGIN_MINUTES * 60);
        let current = || self.login_round.load(Ordering::SeqCst) == round;
        let mut result: Result<(), String> = Err("等待登录超时，请重新点「登录 Suno」。".into());
        while current() && Instant::now() < end {
            let Ok(Some(request)) = server.recv_timeout(Duration::from_millis(400)) else { continue };
            let address = request.url().to_string();
            let (path, query) = address.split_once('?').unwrap_or((address.as_str(), ""));
            let query = crate::api::query_map(query);
            let get = |k: &str| query.get(k).map(String::as_str).unwrap_or("");
            // 不是这次登录的回调一律不理，继续等
            if path != "/suno-callback" || get("state") != secret {
                let _ = request.respond(Response::from_string("not found").with_status_code(404));
                continue;
            }
            result = if get("code").is_empty() { Err("Suno 授权被取消或拒绝。".into()) } else {
                self.exchange(&[("grant_type", "authorization_code"), ("code", get("code")), ("code_verifier", &verifier), ("redirect_uri", &self.redirect())], &client, "")
                    .map_err(|e| e.1)
                    .and_then(|t| if current() { self.set_tokens(Some(t)); Ok(()) } else { Err("已开始新的登录。".into()) })
            };
            let text = match &result {
                Ok(()) => "Suno 登录成功，回到曲库后台或 Premiere 就能用了。这个浏览器窗口最小化即可，先别关。".to_string(),
                Err(e) => format!("登录没有完成：{e}"),
            };
            let page = format!("<!doctype html><meta charset=utf-8><title>AX 曲库后台</title><body style='font:18px/1.8 Microsoft YaHei,sans-serif;background:#0e0f13;color:#e8eaf2;display:grid;place-items:center;height:90vh'><p>{}</p>", text.replace('&', "&amp;").replace('<', "&lt;"));
            let kind = Header::from_bytes("Content-Type", "text/html; charset=utf-8").expect("header");
            let _ = request.respond(Response::from_string(page).with_header(kind));
            break;
        }
        drop(server);
        if !current() { return; }
        let ok = result.is_ok();
        { let mut s = lock(&self.state); s.waiting = false; s.message = result.err().unwrap_or_default(); }
        if ok {
            self.store.log("Suno 已登录。");
            // 同一个浏览器里已经登录了 suno.com，顺手把桥接要的登录也存好；失败不影响生成和歌曲库
            if self.test_origin.is_none() {
                match self.bridge.post("renew", &json!({})) {
                    Ok(_) => self.store.log("下载用的登录也已保存。"),
                    Err(ApiError::Bad(e) | ApiError::Internal(e)) => self.store.log(format!("下载用的登录还没保存：{e}")),
                }
            }
        }
    }

    // ---------- 对外 ----------
    pub fn status(&self) -> Value {
        let s = lock(&self.state);
        let connected = s.tokens.as_ref().map_or(false, |t| !t.refresh.is_empty() || t.expires > now());
        json!({"ok": true, "connected": connected, "waiting": s.waiting, "message": s.message})
    }

    pub fn post(self: &Arc<Self>, action: &str) -> ApiResult<Value> {
        match action {
            "login" => self.login(),
            "logout" => {
                self.login_round.fetch_add(1, Ordering::SeqCst);
                self.set_tokens(None);
                { let mut s = lock(&self.state); s.waiting = false; s.message.clear(); }
                self.store.log("已断开 Suno 账号。");
                Ok(self.status())
            }
            _ => bad("没有这个接口。"),
        }
    }

    /// 转发一条 MCP 请求；只会发往 Suno 官方地址
    pub fn forward(&self, body: &str, session: Option<String>, version: Option<String>) -> Reply {
        let error = |status: u16, message: String| Reply { status, kind: "application/json; charset=utf-8".into(), session: None, body: json!({"ok": false, "error": message}).to_string().into_bytes() };
        let mut stale: Option<String> = None;
        loop {
            let token = match self.access(stale.as_deref()) { Ok(t) => t, Err((status, message)) => return error(status, message) };
            let mut request = self.agent(180).post(&self.resource())
                .header("Authorization", &format!("Bearer {token}")).header("Accept", "application/json, text/event-stream").header("Content-Type", "application/json");
            if let Some(s) = &session { request = request.header("MCP-Session-Id", s); }
            if let Some(v) = &version { request = request.header("MCP-Protocol-Version", v); }
            let mut reply = match request.send(body) { Ok(r) => r, Err(e) => return error(502, format!("连不上 Suno：{e}。检查网络或代理。")) };
            let status = reply.status().as_u16();
            // 401 表示请求没被执行，换新令牌重发一次不会重复扣积分
            if status == 401 && stale.is_none() { stale = Some(token); continue; }
            let head = |name: &str| reply.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
            let (kind, session) = (head("content-type").unwrap_or_else(|| "application/json".into()), head("mcp-session-id"));
            return match reply.body_mut().read_to_vec() {
                Ok(body) => Reply { status, kind, session, body },
                Err(e) => error(502, format!("Suno 返回读不了：{e}")),
            };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_suno_hosts() {
        assert!(is_suno("https://api.suno.com/mcp") && is_suno("https://suno.com"));
        for bad in ["http://api.suno.com/", "https://evilsuno.com/", "https://suno.com.evil.com/", "https://a@evil.com/.suno.com", "https://x@api.suno.com/"] { assert!(!is_suno(bad), "{bad}"); }
    }

    #[test]
    fn proxy_setting_forms() {
        assert_eq!(proxy_address("127.0.0.1:7890").as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(proxy_address("http=127.0.0.1:1;https=127.0.0.1:2").as_deref(), Some("http://127.0.0.1:2"));
        assert_eq!(proxy_address("socks=127.0.0.1:1"), None);
    }

    #[test]
    fn dpapi_round_trip() {
        let sealed = dpapi(b"secret-token", true).unwrap();
        assert!(!sealed.windows(12).any(|w| w == b"secret-token"));
        assert_eq!(dpapi(&sealed, false).unwrap(), b"secret-token");
    }
}
