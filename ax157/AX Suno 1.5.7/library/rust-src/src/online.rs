// 每首两版独立缓冲。最多记十首，但同时只开几个网页；扫完波形的让出位置。只有用户选中的页面可以解除静音。
use crate::store::{bad, ApiResult};
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
    sync::{atomic::{AtomicBool, AtomicU64, Ordering}, Mutex, OnceLock},
    time::{Duration, Instant},
};
#[cfg(windows)]
use webview2_com::Microsoft::Web::WebView2::Win32::*;
#[cfg(windows)]
use windows_core::Interface;
#[cfg(windows)]
use wry::{WebViewBuilderExtWindows, WebViewExtWindows};
const LIMIT: usize = 10;
// 预载的网页同时最多开几个（正在听的另算）
const PAGES: usize = 3;
// 每个网页都是完整的 Suno 页面，很吃处理器和内存。配置低的电脑少开几个，把资源留给 PR
fn page_cap(cores: usize, memory_gb: u64) -> usize {
    if cores <= 8 || memory_gb <= 16 { 1 } else if cores <= 16 || memory_gb <= 32 { 2 } else { PAGES }
}
fn pages_allowed() -> usize {
    #[cfg(test)]
    return PAGES;
    #[cfg(not(test))]
    {
        static CAP: OnceLock<usize> = OnceLock::new();
        *CAP.get_or_init(|| {
            // 测试时指定档位
            if let Some(n) = std::env::var("AX_PLAYER_PAGES").ok().and_then(|n| n.parse::<usize>().ok()) { return n.clamp(1, PAGES); }
            #[cfg(not(windows))]
            let gb = crate::device::memory_gb();
            #[cfg(windows)]
            use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
            #[cfg(windows)]
            let mut m: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
            #[cfg(windows)]
            {
            m.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
            }
            // 系统会留一部分内存，16 GB 的机器读出来是 15.x，四舍五入
            #[cfg(windows)]
            let gb = if unsafe { GlobalMemoryStatusEx(&mut m) } != 0 { (m.ullTotalPhys + (1 << 29)) >> 30 } else { 0 };
            page_cap(std::thread::available_parallelism().map_or(1, |n| n.get()), gb)
        })
    }
}
// 前两项是 wry 的默认参数。这些网页从不显示，不占显卡，把显存留给 PR
#[cfg(windows)]
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required --disable-gpu";
// 空着的网页组件留一个备用（重建有时会卡），多出来的过一会儿就关掉还内存
const SPARE: Duration = Duration::from_secs(45);
// 波形的格数，和面板的 BARS 一致
const BARS: usize = 200;
// 起播看「多久没有进展」，不看总时间：慢电脑只要网页还在往前走就继续等，总上限兜底。
const START_TIMEOUT: u64 = 15;
const START_LIMIT: u64 = 45;
// 哪一代播放器线程正在创建网页、从什么时候开始。系统组件不回应时会一直停在这里
static BUILDING: Mutex<Option<(u64, Instant)>> = Mutex::new(None);
// 播放器线程的代号。卡死的那一代作废，换新的一代接着干
static GENERATION: AtomicU64 = AtomicU64::new(0);
const HANG: u64 = 12;
const RESCUES: u64 = 6;
fn building() -> std::sync::MutexGuard<'static, Option<(u64, Instant)>> {
    BUILDING.lock().unwrap_or_else(|e| e.into_inner())
}
fn hung(seconds: u64) -> bool {
    building().is_some_and(|(_, t)| t.elapsed().as_secs() >= seconds)
}
fn stuck() -> bool { hung(10) }
// 创建网页卡死时没法取消，只能放弃那个线程，另开一个
fn rescue(pool: &mut [State]) {
    // Mac 的网页组件在主线程，换不了线程
    if !cfg!(windows) { return; }
    let generation = GENERATION.load(Ordering::SeqCst);
    if !hung(HANG) || generation >= RESCUES {
        return;
    }
    *building() = None;
    GENERATION.store(generation + 1, Ordering::SeqCst);
    restart_pages(pool);
    std::thread::spawn(open);
}
fn restart_pages(pool: &mut [State]) {
    for s in pool.iter_mut().filter(|s| s.launched && !s.failed) {
        let (retries, end) = (s.retries, s.end);
        reset(s);
        s.retries = retries;
        // 正在听的那首马上重连，选区和位置不变；预载的回去排队
        if !s.warm {
            s.end = end;
            s.launched = true;
            s.started = Some(Instant::now());
        }
    }
}
#[derive(Default)]
struct State {
    id: String,
    seq: u64,
    seen: Option<Instant>,
    started: Option<Instant>,
    position: f64,
    length: f64,
    ready: bool,
    failed: bool,
    revision: u32,
    paused: bool,
    warm: bool,
    peaks: Vec<u8>,
    complete: bool,
    retries: u8,
    end: f64,
    scan: f64,
    buffer: u64,
    finished: bool,
    region_end: bool,
    plain: bool,
    played: bool,
    launched: bool,
    stage: &'static str,
    clicks: u8,
    reconnected: bool,
    previous: &'static str,
    moved: Option<Instant>,
    parked: bool,
    /// 只为快点出声，不用扫波形（歌曲库推荐）
    quick: bool,
    /// 提前点播放没成功过，这首改回等网页完全就绪
    slow: bool,
    fast: bool,
    /// 这个播放器接过音量分析，原速直听不能沿用
    tapped: bool,
}
impl State {
    fn scanned(&self) -> bool { self.finished || self.plain || self.quick }
}
// 这次运行里成功放过一首后，网站组件有缓存，后面的歌可以早点按播放
static FAST: AtomicBool = AtomicBool::new(false);
// 网页是不是没登录 Suno。没登录时网站只让听开头，后面声音会变闷
static GUEST: AtomicBool = AtomicBool::new(false);
static LOGIN: AtomicBool = AtomicBool::new(false);
static POOL: Mutex<Vec<State>> = Mutex::new(Vec::new());
static THREAD: OnceLock<()> = OnceLock::new();
static NEXT: AtomicU64 = AtomicU64::new(1);
fn serial() -> u64 {
    NEXT.fetch_add(1, Ordering::Relaxed)
}
pub fn stop() {
    POOL.lock().unwrap_or_else(|e| e.into_inner()).clear();
}
// 只接受预设阶段，网页返回的 URL、错误原文等不能进入诊断。
fn stage_label(key: &str) -> &'static str {
    match key {
        "create" => "正在启动播放组件",
        "stuck" => "播放组件没有响应",
        "crashed" => "播放组件意外退出",
        "connect" => "正在连接 Suno 网站",
        "offline" => "连不上 Suno 网站",
        "dns" => "找不到 Suno 网站地址",
        "cert" => "Suno 网站证书异常",
        "timeout" => "连接 Suno 网站超时",
        "denied" => "Suno 网站拒绝访问",
        "gone" => "这首歌的网页打不开",
        "server" => "Suno 网站出错",
        "redirect" => "网页被转到其他地址",
        "page" => "网页加载中",
        "initializing" => "正在初始化网页播放器",
        "switching" => "网页正在尝试切换音源",
        "button" => "未找到可用播放按钮",
        "clicked" => "已点击播放",
        "source" => "未取得音源",
        "no_data" => "已有音源但没有音频数据",
        "start" => "音频未开始播放",
        "prime" => "预缓冲未完成",
        "seek" => "定位中",
        "playing" => "等待播放进度",
        "network" => "音频网络错误",
        "decode" => "音频解码失败",
        "unsupported" => "音源不可用",
        "media" => "媒体加载失败",
        "rejected" => "网页播放请求失败",
        "webview" => "播放器创建失败",
        "unmute" => "播放器解除静音失败",
        "script" => "无法执行播放脚本",
        _ => "未收到网页回报",
    }
}
fn stage(s: &State) -> &'static str {
    if s.stage.is_empty() || s.stage == stage_label("create") {
        stage_label(if stuck() { "stuck" } else if s.launched { "create" } else { "" })
    } else {
        s.stage
    }
}
// 告诉用户该查哪里
fn hint(stage: &str) -> &'static str {
    let is = |keys: &[&str]| keys.iter().any(|k| stage_label(k) == stage);
    if is(&["connect", "offline", "dns", "cert", "timeout", "denied", "redirect", "page"]) {
        "请用这台电脑的浏览器打开 suno.com 试试，并检查代理、VPN 或防火墙。"
    } else if is(&["create", "stuck", "crashed", "webview"]) {
        "请关掉 AX 曲库后台再打开；还不行就更新系统的 WebView2。"
    } else {
        ""
    }
}
fn stalled(s: &State, quiet: u64) -> bool {
    let Some(start) = s.started else { return false };
    let last = s.moved.map_or(start, |m| m.max(start));
    last.elapsed().as_secs() >= quiet || start.elapsed().as_secs() >= START_LIMIT.max(quiet)
}
// 宿主看到的网页连接状态。页面脚本没跑起来时也能说清楚卡在哪
fn host(seq: u64, key: &str, fatal: bool) {
    let mut pool = POOL.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(s) = pool.iter_mut().find(|s| s.seq == seq) { host_stage(s, key, fatal); }
}
fn host_stage(s: &mut State, key: &str, fatal: bool) {
    if s.failed || (s.ready && !fatal) { return; }
    s.stage = stage_label(key);
    s.moved = Some(Instant::now());
    if fatal { s.failed = true; }
}
// 网页导航结果 → 阶段。None 表示正常或由页面脚本继续判断
fn navigation(ok: bool, error: i32, http: i32) -> Option<(&'static str, bool)> {
    // COREWEBVIEW2_WEB_ERROR_STATUS：1–5 证书，6/9/10/11/12 连不上，7 超时，13 域名，14 主动取消，15 跳转失败
    match (error, http) {
        (_, 404 | 410) => Some(("gone", true)),
        (_, 403 | 429 | 407) => Some(("denied", false)),
        (_, 500..=599) => Some(("server", true)),
        _ if ok => None,
        (1..=5, _) => Some(("cert", true)),
        (7, _) => Some(("timeout", true)),
        (13, _) => Some(("dns", true)),
        (14, _) => None,
        (15, _) => Some(("redirect", true)),
        _ => Some(("offline", true)),
    }
}
// 每次主动试听只自动重建一次。重建后旧页面的 seq 失效，保留选区和最后播放位置。
fn retry_active(s: &mut State) -> bool {
    if s.paused || s.warm {
        return false;
    }
    let late = if s.ready {
        s.started.is_some_and(|t| t.elapsed().as_secs() >= 9)
    } else {
        stalled(s, START_TIMEOUT)
    };
    if !s.failed && !late {
        return false;
    }
    if s.reconnected {
        return true;
    }
    let end = s.end;
    s.previous = stage(s);
    reset(s);
    s.end = end;
    s.reconnected = true;
    s.launched = true;
    s.started = Some(Instant::now());
    false
}
fn reset(s: &mut State) {
    if s.clicks > 0 && !s.ready { s.slow = true; }
    s.tapped = false;
    s.stage = "";
    s.moved = None;
    s.parked = false;
    s.clicks = 0;
    s.seq = serial();
    s.launched = false;
    s.failed = false;
    s.end = 0.;
    s.finished = false;
    s.scan = 0.;
    s.buffer = 0;
    s.region_end = false;
    s.ready = false;
    s.started = None;
    s.retries = s.retries.saturating_add(1);
}
fn expire(pool: &mut Vec<State>) {
    pool.retain(|s| {
        !s.seen.is_some_and(|t| {
            t.elapsed().as_secs()
                > if !s.paused {
                    15
                } else if s.played {
                    1800
                } else {
                    300
                }
        })
    });
}
fn handle(pool: &mut Vec<State>, action: &str, body: &Value) -> Option<ApiResult<Value>> {
    expire(pool);
    rescue(pool);
    if action == "warm-status" {
        return Some(Ok(
            json!({"ok":true,"supportsPlain":true,"guest":GUEST.load(Ordering::SeqCst),"scheduled":true,"items":pool.iter().map(|s|json!({"id":s.id,"stage":stage(s),"clicks":s.clicks,"reconnected":s.reconnected,"previous":s.previous,"queued":!s.launched && !s.failed,"parked":s.parked,"ready":s.ready && !s.failed,"failed":s.failed,"peaks":s.peaks,"duration":s.length,"scan":s.scan,"buffer":s.buffer,"complete":s.finished})).collect::<Vec<_>>()}),
        ));
    }
    if matches!(action, "warm" | "stream") {
        let warm = action == "warm";
        let id = body["id"].as_str().unwrap_or("");
        if id.is_empty()
            || id.len() > 100
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Some(bad("歌曲编号无效"));
        }
        let complete = body["pending"] != true;
        let index = if let Some(i) = pool.iter().position(|s| s.id == id) {
            i
        } else {
            if pool.len() >= LIMIT {
                let victim = pool
                    .iter()
                    .enumerate()
                    .filter(|(_, s)| s.paused)
                    .min_by_key(|(_, s)| (s.played, s.seen))
                    .map(|(i, _)| i);
                if let Some(i) = victim {
                    pool.remove(i);
                } else {
                    return Some(bad("播放器忙"));
                }
            }
            pool.push(State {
                id: id.into(),
                seq: serial(),
                warm: true,
                paused: true,
                started: None,
                peaks: vec![0; BARS],
                ..State::default()
            });
            pool.len() - 1
        };
        if !warm {
            for s in pool.iter_mut().filter(|s| !s.warm && s.id != id) {
                s.paused = true;
                s.warm = true;
                s.revision = s.revision.wrapping_add(1);
            }
        }
        let s = &mut pool[index];
        // 面板已有完整波形的不再扫一遍
        if warm && body["scanned"] == true { s.finished = true; }
        // 对照模式使用全新的网页播放器，避免沿用已经采样过的音频元素。
        let plain = body["plain"] == true;
        // 预载好的网页没接过分析，直接沿用，不用重连
        if !warm && plain && !s.plain && s.tapped {
            reset(s);
            s.retries = 0;
        }
        if !warm || (plain && !s.tapped) { s.plain = plain; }
        if warm {
            s.quick = body["quick"] == true;
            if !s.scanned() { s.parked = false; }
        }
        if s.warm || !warm {
            s.seen = Some(Instant::now());
        }
        if let Some(length) = body["length"].as_f64().filter(|x| *x > 0.) {
            s.length = length;
        }
        if !s.complete && complete {
            s.complete = true;
            s.retries = 0;
            if !s.ready && (s.failed || stalled(s, 22)) {
                reset(s);
            }
        }
        if warm {
            return Some(Ok(
                json!({"ok":true,"playing":false,"ready":s.ready && !s.failed}),
            ));
        }
        s.reconnected = false;
        s.previous = "";
        if s.failed || (!s.ready && stalled(s, START_TIMEOUT)) {
            reset(s);
        }
        s.launched = true;
        s.parked = false;
        s.moved = None;
        s.played = true;
        s.warm = false;
        s.region_end = false;
        s.end = body["end"]
            .as_f64()
            .filter(|v| *v > body["at"].as_f64().unwrap_or(0.) && *v <= 7200.)
            .unwrap_or(0.);
        s.paused = false;
        s.revision = s.revision.wrapping_add(1);
        s.position = body["at"].as_f64().unwrap_or(0.).clamp(0., 7200.);
        s.started = Some(Instant::now());
        return Some(Ok(
            json!({"ok":true,"playing":true,"reused":s.ready,"buffering":!s.ready,"position":s.position,"length":s.length}),
        ));
    }
    let s = pool.iter_mut().find(|s| !s.warm)?;
    s.seen = Some(Instant::now());
    if action == "pause" || action == "stop" {
        s.paused = true;
        s.revision = s.revision.wrapping_add(1);
    }
    if retry_active(s) {
        let now = stage(s);
        crate::fleet::preview(now);
        let reason = if s.failed { "失败" } else { "超时" };
        s.paused = true;
        s.warm = true;
        s.failed = true;
        s.retries = s.retries.max(3);
        return Some(bad(format!(
            "Suno 暂时无法播放。首次卡在{}。自动重连{}（{}）。{}点 ▶ 重新连接。",
            s.previous,
            reason,
            now,
            hint(now)
        )));
    }
    let playing = !s.paused && !(s.ready && s.length > 0. && s.position >= s.length - 0.04);
    let result = json!({"ok":true,"playing":playing,"buffering":!s.ready && playing,"length":s.length,"position":s.position,"peaks":s.peaks,"regionEnd":s.region_end,"stage":stage(s),"clicks":s.clicks,"reconnected":s.reconnected,"previous":s.previous});
    if s.region_end || action == "stop" || (!playing && !s.paused) {
        s.paused = true;
        s.warm = true;
        s.revision = s.revision.wrapping_add(1);
    }
    Some(Ok(result))
}
pub fn control(action: &str, body: &Value) -> Option<ApiResult<Value>> {
    if action == "hold" {
        hold(body["on"] == true);
        return Some(Ok(json!({"ok":true})));
    }
    if action == "login" {
        LOGIN.store(true, Ordering::SeqCst);
        THREAD.get_or_init(|| { std::thread::spawn(open); });
        return Some(Ok(json!({"ok":true})));
    }
    let result = handle(
        &mut POOL.lock().unwrap_or_else(|e| e.into_inner()),
        action,
        body,
    );
    if matches!(action, "warm" | "stream") && matches!(result, Some(Ok(_))) {
        THREAD.get_or_init(|| {
            std::thread::spawn(open);
        });
    }
    result
}
/// Mac 的播放器跟着主窗口走（main.rs），不另开线程
#[cfg(not(windows))]
fn open() {}
#[cfg(windows)]
fn open() {
    use tao::{event_loop::EventLoopBuilder, platform::{run_return::EventLoopExtRunReturn, windows::EventLoopBuilderExtWindows}};
    let generation = GENERATION.load(Ordering::SeqCst);
    let mut event_loop = EventLoopBuilder::<()>::new().with_any_thread(true).build();
    // 等系统创建网页时，回应可能不带窗口消息，等待就醒不过来。隔一会儿推一下
    let thread = unsafe { windows_sys::Win32::System::Threading::GetCurrentThreadId() };
    std::thread::spawn(move || while GENERATION.load(Ordering::SeqCst) == generation {
        std::thread::sleep(Duration::from_millis(200));
        if building().is_some_and(|(g, _)| g == generation) {
            unsafe { windows_sys::Win32::UI::WindowsAndMessaging::PostThreadMessageW(thread, 0, 0, 0); }
        }
    });
    // 播放器有自己的线程：系统组件卡住时，后台窗口照样能操作、能关掉。
    let mut pump = player_window(&event_loop, generation);
    event_loop.run_return(move |event, _, flow| pump(&event, flow));
}
/// 网页组件的公共设置
#[cfg(windows)]
fn tuned<'a>(web: wry::WebViewBuilder<'a>, _: Option<Tag>) -> wry::WebViewBuilder<'a> { web.with_additional_browser_args(BROWSER_ARGS) }
#[cfg(not(windows))]
fn tuned<'a>(web: wry::WebViewBuilder<'a>, tag: Option<Tag>) -> wry::WebViewBuilder<'a> {
    // 窗口从不显示，不让系统把网页停掉
    let web = web.with_background_throttling(wry::BackgroundThrottlingPolicy::Disabled);
    let Some(tag) = tag else { return web };
    web.with_initialization_script(MUTE_JS).with_on_page_load_handler(move |event, url| {
        if matches!(event, wry::PageLoadEvent::Started) && url != "about:blank" && allowed(&url, &tag.id.borrow()) { host(tag.seq.get(), "page", false); }
    })
}
/// Mac 的网页组件没有整页静音，每个网页一打开就先把所有声音关掉，轮到它放才打开
#[cfg(not(windows))]
const MUTE_JS: &str = "(()=>{let on=true;const all=()=>document.querySelectorAll('audio,video').forEach(a=>{a.muted=true});const play=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(){if(on)this.muted=true;return play.apply(this,arguments)};document.addEventListener('play',e=>{if(on&&e.target)e.target.muted=true},true);window.__axMute=v=>{on=v;if(v)all()}})()";
#[cfg(not(windows))]
fn mute(view: &wry::WebView, value: bool) -> Result<(), wry::Error> { view.evaluate_script(&format!("window.__axMute?.({value})")) }
#[cfg(not(windows))]
fn memory(_: &wry::WebView, _: bool) {}
#[cfg(not(windows))]
fn skip_pictures(_: &wry::WebView) -> Result<(), ()> { Ok(()) }
#[cfg(not(windows))]
fn listen(_: &wry::WebView, _: &Tag) -> Result<(), ()> { Ok(()) }
#[cfg(windows)]
fn mute(view: &wry::WebView, value: bool) -> windows_core::Result<()> {
    // 页面脚本开始前在宿主层静音，切版时先静音旧页，再允许新页出声。
    unsafe {
        let engine = view
            .controller()
            .CoreWebView2()?
            .cast::<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_8>()?;
        engine.SetIsMuted(value)?;
        let mut muted = windows_core::BOOL::default();
        engine.IsMuted(&mut muted)?;
        if muted.as_bool() != value {
            return Err(windows_core::Error::from_hresult(windows_core::HRESULT(
                0x80004005u32 as i32,
            )));
        }
        Ok(())
    }
}
// 只许停在这首歌自己的页面，允许网站加语言前缀或参数
fn allowed(url: &str, id: &str) -> bool {
    if url == "about:blank" { return true; }
    let Some(rest) = url.strip_prefix("https://suno.com/").or_else(|| url.strip_prefix("https://www.suno.com/")) else { return false };
    let path = rest.split(['?', '#']).next().unwrap_or("").trim_end_matches('/');
    let mut parts = path.rsplit('/');
    parts.next() == Some(id) && parts.next() == Some("song") && parts.next().is_none_or(|lang| lang.len() <= 7 && lang.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')) && parts.next().is_none()
}
// 网页组件反复使用，换歌只换网址。每个组件记着自己现在归哪首歌
#[derive(Clone, Default)]
struct Tag {
    seq: Rc<Cell<u64>>,
    id: Rc<RefCell<String>>,
    dead: Rc<Cell<bool>>,
}
struct Page {
    slot: usize,
    tag: Tag,
    view: wry::WebView,
    muted: bool,
    free: Option<Instant>,
}
impl Page {
    fn seq(&self) -> u64 { self.tag.seq.get() }
    // 停掉这首，留着组件给下一首
    fn release(&mut self) -> bool {
        self.tag.seq.set(0);
        self.tag.id.borrow_mut().clear();
        if !self.muted && mute(&self.view, true).is_err() { return false; }
        self.muted = true;
        self.free = Some(Instant::now());
        memory(&self.view, true);
        self.view.load_url("about:blank").is_ok()
    }
    fn assign(&mut self, seq: u64, id: &str) -> bool {
        *self.tag.id.borrow_mut() = id.into();
        self.tag.seq.set(seq);
        self.free = None;
        memory(&self.view, false);
        host(seq, "connect", false);
        self.view.load_url(&format!("https://suno.com/song/{id}")).is_ok()
    }
}
// 空着时让系统收回内存，用之前再恢复。老版本组件没有这个接口，忽略
#[cfg(windows)]
fn memory(view: &wry::WebView, low: bool) {
    let level = if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL };
    unsafe {
        let _ = view.controller().CoreWebView2().and_then(|v| v.cast::<ICoreWebView2_19>()).and_then(|v| v.SetMemoryUsageTargetLevel(level));
    }
}
// 播放器网页从不显示，封面图和字体不用下载解码。拦不住也不影响播放
#[cfg(windows)]
fn skip_pictures(view: &wry::WebView) -> windows_core::Result<()> {
    use webview2_com::WebResourceRequestedEventHandler;
    unsafe {
        let engine = view.controller().CoreWebView2()?;
        let environment = engine.cast::<ICoreWebView2_2>()?.Environment()?;
        for kind in [COREWEBVIEW2_WEB_RESOURCE_CONTEXT_IMAGE, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_FONT] {
            engine.AddWebResourceRequestedFilter(windows_core::w!("*"), kind)?;
        }
        let mut token = Default::default();
        engine.add_WebResourceRequested(&WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
            if let Some(a) = args {
                a.SetResponse(&environment.CreateWebResourceResponse(None, 204, windows_core::w!("No Content"), windows_core::w!(""))?)?;
            }
            Ok(())
        })), &mut token)?;
    }
    Ok(())
}
// 事件是不是这首歌自己的网页发的。上一首或空白页迟到的事件不算
#[cfg(windows)]
fn ours(view: &Option<ICoreWebView2>, tag: &Tag) -> bool {
    let Some(view) = view else { return false };
    let mut uri = windows_core::PWSTR::null();
    if unsafe { view.Source(&mut uri) }.is_err() { return false; }
    let url = webview2_com::take_pwstr(uri);
    url != "about:blank" && allowed(&url, &tag.id.borrow())
}
#[cfg(windows)]
fn listen(view: &wry::WebView, tag: &Tag) -> windows_core::Result<()> {
    use webview2_com::{ContentLoadingEventHandler, NavigationCompletedEventHandler, ProcessFailedEventHandler};
    let (loading, done, failed) = (tag.clone(), tag.clone(), tag.clone());
    unsafe {
        let engine = view.controller().CoreWebView2()?;
        let mut token = Default::default();
        engine.add_ContentLoading(&ContentLoadingEventHandler::create(Box::new(move |view, args| {
            let mut bad = windows_core::BOOL::default();
            if let Some(a) = args { let _ = a.IsErrorPage(&mut bad); }
            if !bad.as_bool() && ours(&view, &loading) { host(loading.seq.get(), "page", false); }
            Ok(())
        })), &mut token)?;
        engine.add_NavigationCompleted(&NavigationCompletedEventHandler::create(Box::new(move |view, args| {
            let Some(a) = args else { return Ok(()) };
            if !ours(&view, &done) { return Ok(()); }
            let (mut ok, mut error, mut http) = (windows_core::BOOL::default(), COREWEBVIEW2_WEB_ERROR_STATUS::default(), 0);
            let _ = a.IsSuccess(&mut ok);
            let _ = a.WebErrorStatus(&mut error);
            if let Ok(more) = a.cast::<ICoreWebView2NavigationCompletedEventArgs2>() { let _ = more.HttpStatusCode(&mut http); }
            if let Some((key, fatal)) = navigation(ok.as_bool(), error.0, http) { host(done.seq.get(), key, fatal); }
            Ok(())
        })), &mut token)?;
        engine.add_ProcessFailed(&ProcessFailedEventHandler::create(Box::new(move |_, args| {
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            if let Some(a) = args { let _ = a.ProcessFailedKind(&mut kind); }
            // 只有浏览器或页面进程没了才算失败，辅助进程会自己恢复
            if matches!(kind, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED | COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED) {
                failed.dead.set(true);
                host(failed.seq.get(), "crashed", true);
            }
            Ok(())
        })), &mut token)?;
    }
    Ok(())
}
fn report(seq: u64, v: Value) {
    let mut pool = POOL.lock().unwrap_or_else(|e| e.into_inner());
    let Some(s) = pool.iter_mut().find(|s| s.seq == seq) else {
        return;
    };
    apply_report(s, &v);
}
// 记一次响度。和上一次挨得近时，中间跳过的格子按两头补齐，不留断口；跳播不补
fn draw(peaks: &mut [u8], from: f64, to: f64, length: f64, value: u8) {
    let last = peaks.len() - 1;
    let cell = |t: f64| ((t / length * peaks.len() as f64) as usize).min(last);
    let (a, b) = (cell(from), cell(to));
    peaks[b] = peaks[b].max(value);
    if to > from && to - from < 2. && b > a + 1 {
        let start = if peaks[a] > 0 { peaks[a] } else { value } as f64;
        for i in a + 1..b {
            let mid = start + (value as f64 - start) * (i - a) as f64 / (b - a) as f64;
            peaks[i] = peaks[i].max(mid as u8);
        }
    }
}
fn apply_report(s: &mut State, v: &Value) {
    if s.failed || v["revision"].as_u64() != Some(s.revision as u64) {
        return;
    }
    if let Some(key) = v["stage"].as_str() {
        let next = stage_label(key);
        // 被网站拒绝时页面上也没有播放按钮，保留更准确的原因
        if !(key == "button" && s.stage == stage_label("denied")) && next != s.stage {
            s.stage = next;
            s.moved = Some(Instant::now());
        }
        s.clicks = v["clicks"].as_u64().unwrap_or(0).min(2) as u8;
    }
    if let Some(guest) = v["guest"].as_bool() { GUEST.store(guest, Ordering::SeqCst); }
    if v["error"] == true {
        // 早点播没成功：马上换回稳妥的等法再来一次，不算重试
        if s.clicks > 0 && !s.ready && !s.slow && s.fast {
            let (retries, end) = (s.retries, s.end);
            reset(s);
            s.retries = retries;
            s.end = end;
            s.launched = true;
            s.started = Some(Instant::now());
            return;
        }
        s.failed = true;
        return;
    }
    if let Some(b) = v["buffer"].as_u64().filter(|b| *b <= 100) {
        s.buffer = b;
    }
    if let Some(l) = v["length"].as_f64().filter(|l| *l > 0. && *l <= 7200.) {
        s.length = l;
    }
    if v["regionEnd"] == true && !s.paused && s.end > 0. {
        s.paused = true;
        s.position = v["position"].as_f64().unwrap_or(s.end);
        s.region_end = true;
        return;
    }
    if s.paused {
        if let Some(pos) = v["sample"]
            .as_f64()
            .filter(|p| *p >= 0. && *p <= s.length && s.length > 0.)
        {
            if let Some(peak) = v["peak"].as_u64().filter(|v| *v <= 100) {
                draw(&mut s.peaks, s.scan, pos, s.length, peak as u8);
                s.scan = pos;
                if v["complete"] == true {
                    s.finished = true;
                }
            }
        }
        if v["primed"] == true {
            FAST.store(true, Ordering::SeqCst);
            s.ready = true;
            s.failed = false;
        }
        return;
    }
    if let Some(l) = v["length"].as_f64().filter(|l| *l > 0.) {
        s.length = l;
    }
    if let Some(p) = v["position"].as_f64().filter(|p| *p >= 0.) {
        if (s.position - p).abs() > 0.001 {
            if !s.warm && !s.paused {crate::fleet::preview("");}
            s.started = Some(Instant::now());
        }
        if let Some(peak) = v["peak"].as_u64().filter(|x| *x <= 100) {
            draw(&mut s.peaks, s.position, p, s.length.max(1.), peak as u8);
        }
        s.position = p;
        s.ready = true;
        FAST.store(true, Ordering::SeqCst);
    }
    if v["ended"] == true {
        s.position = s.length;
        s.ready = true;
    }
}
// 一次只创建一个新的后台页面。最多两首同时预热，主动点击的曲目不排队。
fn check_preloads(pool: &mut [State]) {
    for s in pool.iter_mut().filter(|s| s.warm && !s.ready) {
        let timeout = if s.complete { START_TIMEOUT } else { 20 };
        let elapsed = stalled(s, timeout);
        // 连不上时网页会立刻报错，隔几秒再试，避免一口气用完重试次数
        let rested = s.started.is_some_and(|t| t.elapsed().as_secs() >= 4);
        if elapsed {
            s.failed = true;
        }
        // 生成中的地址可能还未发布。即使网页立刻报错，也等到下一次检查窗口再重试。
        if (s.complete && s.failed && rested && s.retries < 2) || (!s.complete && elapsed && s.retries < 3) {
            s.previous = stage(s);
            reset(s);
        }
    }
}
// 收回一个网页，波形留着。没扫完的回到队列里等
fn park(s: &mut State) {
    let (retries, buffer) = (s.retries, s.buffer);
    let done = s.scanned();
    let finished = s.finished;
    reset(s);
    s.retries = retries;
    s.buffer = buffer;
    s.finished = finished;
    s.parked = done;
    s.revision = s.revision.wrapping_add(1);
}
// 面板写时间线期间让出处理器。到点自动恢复，面板没来得及说「好了」也不会一直停着
static HOLD: Mutex<Option<Instant>> = Mutex::new(None);
fn held() -> bool { HOLD.lock().unwrap_or_else(|e| e.into_inner()).is_some_and(|t| Instant::now() < t) }
fn hold(on: bool) { *HOLD.lock().unwrap_or_else(|e| e.into_inner()) = on.then(|| Instant::now() + Duration::from_secs(60)); }
fn live(s: &State) -> bool {
    s.warm && s.launched && !s.failed
}
fn schedule(pool: &mut [State]) { schedule_with(pool, pages_allowed()) }
fn schedule_with(pool: &mut [State], cap: usize) {
    // PR 正在写时间线：不开新网页，也不扫波形
    if held() { return; }
    // 正在播放的网页也占名额，低配电脑播放时就不再开预载
    let playing = pool.iter().filter(|s| !s.warm && !s.paused && s.launched && !s.failed).count();
    let cap = cap.saturating_sub(playing);
    while pool.iter().filter(|s| live(s)).count() > cap {
        let Some(s) = pool.iter_mut().filter(|s| live(s)).min_by_key(|s| (!s.scanned(), s.played, s.seen)) else { break };
        park(s);
    }
    if cap == 0 || pool.iter().any(|s| !s.warm && !s.ready && !s.failed) {
        return;
    }
    if pool
        .iter()
        .filter(|s| s.launched && !s.ready && !s.failed)
        .count()
        >= cap.min(2)
    {
        return;
    }
    let waiting = |s: &State| s.warm && !s.failed && !s.launched && !s.parked;
    if !pool.iter().any(waiting) {
        return;
    }
    if pool.iter().filter(|s| live(s)).count() >= cap {
        // 只有扫完波形的才让位，没扫完的先做完
        let Some(s) = pool.iter_mut().filter(|s| live(s) && s.ready && s.scanned()).min_by_key(|s| (s.played, s.seen)) else { return };
        park(s);
    }
    if let Some(s) = pool
        .iter_mut()
        .filter(|s| waiting(s))
        .min_by_key(|s| (s.retries, !s.complete))
    {
        s.launched = true;
        s.started = Some(Instant::now());
    }
}
pub fn player_window<T: 'static>(
    event_loop: &tao::event_loop::EventLoop<T>,
    generation: u64,
) -> impl FnMut(&tao::event::Event<T>, &mut tao::event_loop::ControlFlow) + 'static {
    use tao::{event_loop::ControlFlow, window::WindowBuilder};
    let windows: Vec<_> = (0..PAGES + 3)
        .filter_map(|_| {
            WindowBuilder::new()
                .with_visible(false)
                .with_title("AX 配乐试听")
                .build(event_loop)
                .ok()
        })
        .collect();
    let mut context = wry::WebContext::new(Some(crate::store::data_dir().join(if generation % 2 == 0 { "preview-webview" } else { "preview-webview-2" }))); // 救援时换个目录，避开卡住的浏览器进程
    let mut pages: Vec<Page> = vec![];
    // 试听登录：和播放器共用同一份网页资料，用户自己在里面登录，程序不读账号密码
    let login = WindowBuilder::new()
        .with_visible(false)
        .with_title("登录 Suno（试听用）· 登录好后关掉这个窗口")
        .with_inner_size(tao::dpi::LogicalSize::new(1080., 760.))
        .build(event_loop)
        .ok();
    let mut login_view: Option<wry::WebView> = None;
    let mut next = Instant::now();
    move |event: &tao::event::Event<T>, flow: &mut ControlFlow| {
        if let (Some(w), tao::event::Event::WindowEvent { window_id, event: tao::event::WindowEvent::CloseRequested, .. }) = (&login, event) {
            if *window_id == w.id() && login_view.take().is_some() {
                w.set_visible(false);
                // 重新打开网页，登录才生效
                GUEST.store(false, Ordering::SeqCst);
                restart_pages(&mut POOL.lock().unwrap_or_else(|e| e.into_inner()));
            }
        }
        if GENERATION.load(Ordering::SeqCst) != generation {
            login_view = None;
            pages.clear();
            *flow = ControlFlow::Exit;
            return;
        }
        *flow = ControlFlow::WaitUntil(next);
        if Instant::now() < next {
            return;
        }
        if LOGIN.swap(false, Ordering::SeqCst) {
            if let Some(w) = &login {
                if login_view.is_none() {
                    *building() = Some((generation, Instant::now()));
                    // 同一份网页资料的启动参数必须一致，否则打不开
                    let made = tuned(wry::WebViewBuilder::new_with_web_context(&mut context), None)
                        .with_navigation_handler(|u| u.starts_with("https://") || u.starts_with("about:"))
                        .with_url("https://suno.com/")
                        .build(w);
                    if GENERATION.load(Ordering::SeqCst) != generation { return; }
                    *building() = None;
                    login_view = made.ok();
                }
                if login_view.is_some() && std::env::var_os("AX_TEST_HIDDEN").is_none() {
                    w.set_minimized(false);
                    w.set_visible(true);
                    w.set_focus();
                }
            }
        }
        let mut commands = {
            let mut pool = POOL.lock().unwrap_or_else(|e| e.into_inner());
            expire(&mut pool);
            check_preloads(&mut pool);
            schedule(&mut pool);
            let busy = held() || pool.iter().any(|s| !s.failed && s.launched && !s.paused);
            pool.iter_mut()
                .filter(|s| !s.failed && s.launched)
                .map(|s| {
                    s.fast = !s.slow && FAST.load(Ordering::SeqCst);
                    s.tapped |= !s.plain && (!s.paused || (s.warm && s.ready && !s.scanned() && !busy));
                    (
                        s.seq,
                        s.id.clone(),
                        s.revision,
                        s.position,
                        s.paused,
                        s.warm,
                        s.ready,
                        s.end,
                        s.scanned(),
                        s.plain,
                        s.fast,
                    )
                })
                .collect::<Vec<_>>()
        };
        commands.sort_by_key(|x| x.4);
        // 有歌在放或在连接时先不扫波形，带宽和 CPU 留给正在听的
        let busy = held() || commands.iter().any(|x| !x.4);
        next = Instant::now()
            + Duration::from_millis(if commands.iter().any(|x| !x.4 || !x.6 || (x.5 && !x.8)) {
                80
            } else {
                140
            });
        *flow = ControlFlow::WaitUntil(next);
        let mut spare = pages.iter().filter(|p| p.seq() == 0).count();
        let keep = pages_allowed().saturating_sub(commands.len()).min(1);
        pages.retain_mut(|p| {
            if p.tag.dead.get() { return false; }
            if p.seq() == 0 {
                if p.free.is_some_and(|t| t.elapsed() >= SPARE) && spare > keep { spare -= 1; return false; }
                return true;
            }
            let Some(c) = commands.iter().find(|c| c.0 == p.seq()) else { return p.release() };
            if c.4 && !p.muted {
                if mute(&p.view, true).is_err() { return false; }
                p.muted = true;
            }
            true
        });
        for (seq, id, revision, at, paused, warm, ready, end, finished, plain, fast) in commands {
            if !pages.iter().any(|p| p.seq() == seq) {
                if let Some(p) = pages.iter_mut().find(|p| p.seq() == 0) {
                    if !p.assign(seq, &id) { host(seq, "webview", true); p.tag.dead.set(true); }
                    continue;
                }
                let Some(slot) = (0..windows.len()).find(|i| !pages.iter().any(|p| p.slot == *i)) else {
                    if windows.is_empty() { host(seq, "webview", true); }
                    continue;
                };
                host(seq, "create", false);
                *building() = Some((generation, Instant::now()));
                #[cfg(test)]
                if tests::HANG_ONCE.swap(false, Ordering::SeqCst) { std::thread::sleep(Duration::from_secs(25)); }
                let tag = Tag::default();
                let (guard, inbox) = (tag.clone(), tag.clone());
                let result = tuned(wry::WebViewBuilder::new_with_web_context(&mut context), Some(tag.clone()))
                    // 播放器用自己的缓存目录（和后台界面、浏览器登录分开），重连时不用整页重新下载
                    .with_autoplay(true)
                    .with_navigation_handler(move |u| {
                        let ok = allowed(&u, &guard.id.borrow());
                        if !ok { host(guard.seq.get(), "redirect", true); }
                        ok
                    })
                    .with_initialization_script(include_str!("online.js"))
                    .with_ipc_handler(move |req| {
                        // 换歌后上一首迟到的消息不能算到新歌头上
                        if !allowed(&req.uri().to_string(), &inbox.id.borrow()) { return; }
                        if let Ok(v) = serde_json::from_str(req.body()) { report(inbox.seq.get(), v); }
                    })
                    .build(&windows[slot]);
                // 等得太久、已经换了新的一代：这边直接收工
                if GENERATION.load(Ordering::SeqCst) != generation { return; }
                *building() = None;
                match result {
                    // 先静音、挂好连接监听，再打开网页
                    Ok(view) if mute(&view, true).is_ok() && listen(&view, &tag).is_ok() => {
                        let _ = skip_pictures(&view);
                        let mut page = Page { slot, tag, view, muted: true, free: None };
                        if page.assign(seq, &id) { pages.push(page); } else { host(seq, "webview", true); }
                    }
                    _ => host(seq, "webview", true),
                }
                // 一轮只建一个，中间让别的命令先走
                break;
            }
            let Some(p) = pages.iter_mut().find(|p| p.seq() == seq) else {
                continue;
            };
            if !paused && p.muted && !cfg!(test) {
                if mute(&p.view, false).is_err() {
                    host(seq, "unmute", true);
                    continue;
                }
                p.muted = false;
            }
            let priming = warm && !ready;
            let scan = warm && !finished && !busy;
            if p.view.evaluate_script(&format!(
                "window.__axTick?.({revision},{at},{paused},{priming},{scan},{end},{plain},{fast})"
            ))
            .is_err()
            {
                report(
                    seq,
                    json!({"revision":revision,"error":true,"stage":"script"}),
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    pub static HANG_ONCE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    #[test]
    fn weak_machines_open_fewer_pages() {
        assert_eq!([(4, 8), (8, 32), (28, 16), (12, 32), (28, 64)].map(|(c, m)| page_cap(c, m)), [1, 1, 1, 2, 3]);
        let mut pool = vec![];
        for id in ["A", "B", "C"] { handle(&mut pool, "warm", &json!({"id":id})).unwrap().ok().unwrap(); }
        for _ in 0..3 { schedule_with(&mut pool, 1); }
        assert_eq!(pool.iter().filter(|s| s.launched).count(), 1);
        // 扫完的让位，下一首接着来
        let s = pool.iter_mut().find(|s| s.launched).unwrap();
        (s.ready, s.finished) = (true, true);
        schedule_with(&mut pool, 1);
        assert_eq!(pool.iter().filter(|s| s.launched).count(), 1);
        assert_eq!(pool.iter().filter(|s| s.parked).count(), 1);
    }
    #[test]
    fn playing_page_counts_toward_the_cap() {
        let mut pool = vec![];
        for id in ["A", "B"] { handle(&mut pool, "warm", &json!({"id":id})).unwrap().ok().unwrap(); }
        handle(&mut pool, "stream", &json!({"id":"A"})).unwrap().ok().unwrap();
        pool[0].ready = true;
        schedule_with(&mut pool, 1);
        assert!(pool[0].launched && !pool[1].launched, "低配电脑播放时不再开第二个网页");
        schedule_with(&mut pool, 2);
        assert!(pool[1].launched);
        // 放着的歌变成占满名额：预载的让位，正在听的不动
        schedule_with(&mut pool, 1);
        assert!(!pool[1].launched && !pool[0].paused && pool[0].launched);
        // 暂停后把名额还给预载，低配电脑的波形不会一直等
        pool[0].paused = true;
        schedule_with(&mut pool, 1);
        assert!(pool[1].launched);
    }
    #[test]
    fn restart_keeps_what_is_playing() {
        let mut pool = active();
        handle(&mut pool, "warm", &json!({"id":"B"})).unwrap().ok().unwrap();
        schedule(&mut pool);
        pool[1].launched = true;
        pool[1].peaks[3] = 9;
        let old = pool.iter().map(|s| s.seq).collect::<Vec<_>>();
        restart_pages(&mut pool);
        assert!(pool.iter().zip(&old).all(|(s, o)| s.seq != *o));
        assert!(pool[0].launched && !pool[0].paused && (pool[0].position, pool[0].end) == (5., 9.));
        assert!(!pool[1].launched && pool[1].peaks[3] == 9);
    }
    // 单独运行：第一次创建网页故意卡 25 秒，应自动换线程并播放（测试程序始终静音）
    #[test]
    #[ignore = "联网"]
    fn hang_recovers_online() {
        HANG_ONCE.store(true, Ordering::SeqCst);
        control("stream", &json!({"id":std::env::var("AX_TEST_CLIP").unwrap(),"at":0})).unwrap().ok().unwrap();
        let start = Instant::now();
        loop {
            std::thread::sleep(Duration::from_millis(200));
            let p = control("status", &json!({})).unwrap().ok().unwrap();
            if p["position"].as_f64().unwrap() > 0.5 { println!("recovered {:?}", start.elapsed()); break; }
            assert!(start.elapsed().as_secs() < 60, "{p}");
        }
        assert_eq!(GENERATION.load(Ordering::SeqCst), 1);
        std::thread::sleep(Duration::from_secs(27).saturating_sub(start.elapsed()));
        assert!(control("status", &json!({})).unwrap().ok().unwrap()["playing"] == true, "旧线程醒来后不影响播放");
    }
    #[test]
    fn preload_timeout_yields_to_waiting_tracks_and_stops() {
        let mut pool = vec![];
        for id in ["A", "B", "C"] {
            handle(&mut pool, "warm", &json!({"id":id}))
                .unwrap()
                .ok()
                .unwrap();
        }
        schedule(&mut pool);
        schedule(&mut pool);
        pool[0].stage = stage_label("no_data");
        pool[0].started = Some(Instant::now() - Duration::from_secs(16));
        pool[0].moved = None;
        check_preloads(&mut pool);
        schedule(&mut pool);
        assert!(pool[2].launched && !pool[0].launched);
        assert_eq!(pool[0].previous, stage_label("no_data"));
        pool[0].retries = 2;
        pool[0].failed = true;
        check_preloads(&mut pool);
        assert!(pool[0].failed);
    }
    #[test]
    fn slow_page_keeps_waiting_while_moving() {
        let mut pool = active();
        let seq = pool[0].seq;
        pool[0].started = Some(Instant::now() - Duration::from_secs(20));
        host_stage(&mut pool[0], "page", false);
        assert!(!retry_active(&mut pool[0]) && pool[0].seq == seq, "有进展就继续等");
        pool[0].started = Some(Instant::now() - Duration::from_secs(46));
        assert!(!retry_active(&mut pool[0]) && pool[0].seq != seq, "总时间到上限才重连");
    }
    #[test]
    fn network_errors_are_named() {
        for (error, http, key) in [(9, 0, "offline"), (13, 0, "dns"), (7, 0, "timeout"), (2, 0, "cert"), (0, 404, "gone"), (0, 503, "server")] {
            let (name, fatal) = navigation(false, error, http).unwrap();
            assert_eq!((name, fatal), (key, true));
        }
        assert_eq!(navigation(false, 0, 403), Some(("denied", false)));
        assert!(navigation(true, 0, 200).is_none() && navigation(false, 14, 0).is_none());
        let mut pool = active();
        host_stage(&mut pool[0], "offline", true);
        handle(&mut pool, "status", &json!({})).unwrap().ok().unwrap();
        host_stage(&mut pool[0], "offline", true);
        let Some(Err(crate::store::ApiError::Bad(msg))) = handle(&mut pool, "status", &json!({})) else { panic!() };
        assert!(msg.contains("连不上 Suno 网站") && msg.contains("suno.com"), "{msg}");
    }
    #[test]
    fn only_the_song_page() {
        for ok in ["https://suno.com/song/A", "https://suno.com/song/A?x=1", "https://www.suno.com/song/A/", "https://suno.com/zh-CN/song/A"] { assert!(allowed(ok, "A"), "{ok}"); }
        for no in ["https://suno.com/song/B", "https://suno.com.evil.test/song/A", "http://suno.com/song/A", "https://suno.com/login?next=/song/A", "https://suno.com/a/b/song/A"] { assert!(!allowed(no, "A"), "{no}"); }
    }
    #[test]
    fn finished_pages_give_way() {
        let mut pool = vec![];
        for i in 0..6 { handle(&mut pool, "warm", &json!({"id":format!("c{i}")})).unwrap().ok().unwrap(); }
        for _ in 0..12 {
            schedule(&mut pool);
            assert!(pool.iter().filter(|s| s.launched).count() <= PAGES);
            for s in pool.iter_mut().filter(|s| s.launched) { s.ready = true; s.finished = true; s.peaks[0] = 50; }
        }
        assert!(pool.iter().all(|s| s.finished && s.peaks[0] == 50), "每首都轮到，波形都留着");
        assert_eq!(pool.iter().filter(|s| s.parked).count(), 3);
        let i = pool.iter().position(|s| s.parked).unwrap();
        let id = pool[i].id.clone();
        handle(&mut pool, "stream", &json!({"id":id})).unwrap().ok().unwrap();
        assert!(pool[i].launched && !pool[i].parked && pool[i].finished);
    }
    #[test]
    fn waveform_has_no_holes_but_skips_jumps() {
        let mut p = vec![0; BARS];
        for i in 0..=100 { draw(&mut p, (i as f64 - 1.).max(0.) * 0.5, i as f64 * 0.5, 50., 40); }
        assert!(p.iter().all(|x| *x == 40));
        let mut p = vec![0; BARS];
        draw(&mut p, 5., 40., 50., 40);
        assert_eq!(p.iter().filter(|x| **x > 0).count(), 1);
    }
    fn active() -> Vec<State> {
        let mut pool = vec![];
        handle(
            &mut pool,
            "stream",
            &json!({"id":"A","length":30,"at":5,"end":9}),
        )
        .unwrap()
        .ok()
        .unwrap();
        pool
    }
    #[test]
    fn no_data_retry_preserves_region_and_stops() {
        let mut pool = active();
        let first = pool[0].seq;
        apply_report(
            &mut pool[0],
            &json!({"revision":1,"stage":"no_data","clicks":2}),
        );
        pool[0].started = Some(Instant::now() - Duration::from_secs(8));
        assert!(!retry_active(&mut pool[0]));
        assert_eq!(first, pool[0].seq);
        pool[0].started = Some(Instant::now() - Duration::from_secs(16));
        pool[0].moved = None;
        let status = handle(&mut pool, "status", &json!({}))
            .unwrap()
            .ok()
            .unwrap();
        assert_ne!(first, pool[0].seq);
        assert_eq!(status["reconnected"], true);
        assert_eq!(status["buffering"], true);
        assert_eq!(status["previous"], stage_label("no_data"));
        assert_eq!((pool[0].position, pool[0].end), (5., 9.));
        pool[0].started = Some(Instant::now() - Duration::from_secs(16));
        pool[0].moved = None;
        let Some(Err(crate::store::ApiError::Bad(msg))) = handle(&mut pool, "status", &json!({}))
        else {
            panic!()
        };
        assert!(msg.contains("超时") && msg.contains(stage_label("no_data")));
        assert!(pool[0].failed && pool[0].paused);
        let seq = pool[0].seq;
        handle(&mut pool, "stream", &json!({"id":"A"}))
            .unwrap()
            .ok()
            .unwrap();
        assert_ne!(pool[0].seq, seq);
        assert!(!pool[0].failed && !pool[0].reconnected);
    }
    #[test]
    fn early_failure_rebuilds_once_and_sanitizes() {
        let mut pool = active();
        apply_report(
            &mut pool[0],
            &json!({"revision":0,"stage":"network","error":true}),
        );
        assert!(!pool[0].failed);
        apply_report(
            &mut pool[0],
            &json!({"revision":1,"stage":"network","error":true}),
        );
        assert!(pool[0].failed);
        let status = handle(&mut pool, "status", &json!({}))
            .unwrap()
            .ok()
            .unwrap();
        assert_eq!(status["previous"], stage_label("network"));
        apply_report(
            &mut pool[0],
            &json!({"revision":1,"stage":"not_safe_to_copy","error":true,"clicks":500}),
        );
        assert_eq!(pool[0].clicks, 2);
        let Some(Err(crate::store::ApiError::Bad(msg))) = handle(&mut pool, "status", &json!({}))
        else {
            panic!()
        };
        assert!(!msg.contains("not_safe_to_copy"));
        assert!(msg.contains(stage_label("network")));
    }
    #[test]
    fn progress_keeps_view_and_pause_disables_retry() {
        let mut pool = active();
        let seq = pool[0].seq;
        pool[0].started = Some(Instant::now() - Duration::from_secs(10));
        apply_report(
            &mut pool[0],
            &json!({"revision":1,"position":5.4,"length":30}),
        );
        let status = handle(&mut pool, "status", &json!({}))
            .unwrap()
            .ok()
            .unwrap();
        assert_eq!(status["buffering"], false);
        assert_eq!(status["position"], 5.4);
        pool[0].started = Some(Instant::now() - Duration::from_secs(15));
        handle(&mut pool, "pause", &json!({}))
            .unwrap()
            .ok()
            .unwrap();
        assert_eq!(pool[0].seq, seq);
    }
    #[test]
    fn unavailable_during_generation() {
        let mut pool = vec![];
        handle(&mut pool, "warm", &json!({"id":"A","pending":true}))
            .unwrap()
            .ok()
            .unwrap();
        let before = pool[0].seq;
        pool[0].failed = true;
        handle(&mut pool, "warm", &json!({"id":"A","pending":false}))
            .unwrap()
            .ok()
            .unwrap();
        assert_ne!(pool[0].seq, before);
        assert!(!pool[0].failed && pool[0].paused && pool[0].warm);
        let after = pool[0].seq;
        pool[0].ready = true;
        handle(&mut pool, "stream", &json!({"id":"A"}))
            .unwrap()
            .ok()
            .unwrap();
        assert_eq!(pool[0].seq, after);
        pool[0].seen = Some(Instant::now() - Duration::from_secs(17));
        expire(&mut pool);
        assert!(pool.is_empty());
    }
    #[test]
    fn pairs() {
        let mut pool = vec![];
        for id in ["A", "B"] {
            handle(&mut pool, "warm", &json!({"id":id,"pending":true}))
                .unwrap()
                .ok()
                .unwrap();
        }
        let seqs = pool.iter().map(|s| s.seq).collect::<Vec<_>>();
        for id in ["B", "A", "B"] {
            handle(&mut pool, "stream", &json!({"id":id}))
                .unwrap()
                .ok()
                .unwrap();
            assert_eq!(pool.iter().filter(|s| !s.paused).count(), 1);
            assert_eq!(pool.iter().find(|s| !s.paused).unwrap().id, id);
            assert_eq!(pool.iter().map(|s| s.seq).collect::<Vec<_>>(), seqs);
        }
        for i in 0..LIMIT + 2 {
            handle(&mut pool, "warm", &json!({"id":format!("extra{i}")}))
                .unwrap()
                .ok()
                .unwrap();
        }
        assert_eq!(pool.len(), LIMIT);
        assert!(pool.iter().any(|s| s.id == "B" && !s.paused));
    }
    #[test]
    #[ignore = "隔离的公开曲目静音联调"]
    fn pair_online() {
        let ids = [
            std::env::var("AX_TEST_CLIP").unwrap(),
            std::env::var("AX_SECOND").unwrap(),
        ];
        let start = Instant::now();
        for id in &ids {
            control("warm", &json!({"id":id,"pending":true}))
                .unwrap()
                .ok()
                .unwrap();
        }
        let mut seen = [false; 2];
        loop {
            std::thread::sleep(Duration::from_millis(100));
            if start.elapsed().as_secs() == 8 {
                for id in &ids {
                    control("warm", &json!({"id":id})).unwrap().ok().unwrap();
                }
            }
            let pool = POOL.lock().unwrap();
            for (i, s) in pool.iter().enumerate() {
                assert!(s.paused);
                if !seen[i] && s.ready {
                    seen[i] = true;
                    println!("warm {i}: {:?}", start.elapsed());
                }
            }
            if seen == [true, true] {
                break;
            }
            assert!(start.elapsed().as_secs() < 85, "not ready {:?}", seen);
        }
        for n in [1, 0, 1] {
            let at = Instant::now();
            let r = control("stream", &json!({"id":ids[n],"at":0}))
                .unwrap()
                .ok()
                .unwrap();
            assert_eq!(r["reused"], true);
            loop {
                std::thread::sleep(Duration::from_millis(25));
                let p = control("status", &json!({})).unwrap().ok().unwrap();
                if p["position"].as_f64().unwrap() > 0.0 {
                    println!(
                        "play {n} after {:?} position {}",
                        at.elapsed(),
                        p["position"]
                    );
                    break;
                }
                assert!(at.elapsed().as_secs() < 8, "no playback");
            }
            std::thread::sleep(Duration::from_millis(700));
            let p = control("status", &json!({})).unwrap().ok().unwrap();
            assert!(p["position"].as_f64().unwrap() > 0.35);
        }
        control("stream", &json!({"id":ids[0],"at":5.0,"end":6.25}))
            .unwrap()
            .ok()
            .unwrap();
        let now = Instant::now();
        loop {
            std::thread::sleep(Duration::from_millis(60));
            let p = control("status", &json!({})).unwrap().ok().unwrap();
            if p["regionEnd"] == true {
                println!("region {} {:?}", p["position"], now.elapsed());
                assert_eq!(p["playing"], false);
                assert!((p["position"].as_f64().unwrap() - 6.25).abs() < 0.2);
                break;
            }
            assert!(now.elapsed().as_secs() < 9, "{p}");
        }
        control("stop", &json!({}));
        for i in 0..120 {
            std::thread::sleep(Duration::from_secs(1));
            let pool = POOL.lock().unwrap();
            if i % 5 == 0 {
                for s in pool.iter() {
                    println!(
                        "{} / {} peaks {} buffer {} done {}",
                        s.scan,
                        s.length,
                        s.peaks.iter().filter(|x| **x > 0).count(),
                        s.buffer,
                        s.finished
                    );
                }
            }
            if pool.len() == 2
                && pool
                    .iter()
                    .all(|s| s.finished && s.peaks.iter().filter(|x| **x > 0).count() > 150)
            {
                println!("both scanned");
                break;
            }
            assert!(i < 119);
        }
        for _ in 0..2 {
            let t = Instant::now();
            let p = control("stream", &json!({"id":ids[0],"at":0}))
                .unwrap()
                .ok()
                .unwrap();
            assert_eq!(p["reused"], true);
            loop {
                std::thread::sleep(Duration::from_millis(25));
                let pos = control("status", &json!({})).unwrap().ok().unwrap();
                if pos["position"].as_f64().unwrap() > 0.02 {
                    println!("replay {:?}", t.elapsed());
                    break;
                }
                assert!(t.elapsed().as_secs() < 12);
            }
            control("pause", &json!({}));
        }
        let direct = control("stream", &json!({"id":ids[0],"at":2.0,"plain":true}))
            .unwrap()
            .ok()
            .unwrap();
        assert_eq!(direct["reused"], false);
        let now = Instant::now();
        loop {
            std::thread::sleep(Duration::from_millis(100));
            let p = control("status", &json!({})).unwrap().ok().unwrap();
            if p["position"].as_f64().unwrap() > 2.7 {
                println!("plain playback verified {:?}", now.elapsed());
                break;
            }
            assert!(now.elapsed().as_secs() < 40);
        }
        stop();
    }
    #[test]
    fn queue_priority() {
        let mut pool = vec![];
        for i in 0..10 {
            handle(&mut pool, "warm", &json!({"id":format!("c{i}")}))
                .unwrap()
                .ok()
                .unwrap();
        }
        for _ in 0..12 {
            schedule(&mut pool);
        }
        assert_eq!(pool.iter().filter(|s| s.launched).count(), 2);
        assert!(pool[8].started.is_none());
        handle(&mut pool, "stream", &json!({"id":"c8"}))
            .unwrap()
            .ok()
            .unwrap();
        assert!(pool[8].launched && !pool[8].paused);
        pool[0].ready = true;
        schedule(&mut pool);
        assert!(!pool[2].launched);
        pool[8].ready = true;
        schedule(&mut pool);
        // 正在听的占一个名额：三个网页已满，扫完的让位后才轮到下一首
        assert!(!pool[2].launched);
        pool[0].finished = true;
        schedule(&mut pool);
        assert!(pool[2].launched && !pool[0].launched);
        assert_eq!(pool.iter().filter(|s| s.launched).count(), PAGES);
    }
    #[test]
    fn plain_isolated() {
        let mut pool = vec![];
        let start = json!({"id":"A","plain":true});
        for flag in [true, true] {
            let previous = pool.first().map(|s: &State| s.seq);
            handle(&mut pool, "stream", &json!({"id":start["id"],"plain":flag}))
                .unwrap()
                .ok()
                .unwrap();
            assert_eq!(pool[0].plain, flag);
            if let Some(seq) = previous {
                assert_eq!(pool[0].seq == seq, flag);
            }
        }
        // 预载好、没接过分析的直接沿用；接过的换新网页
        for (tapped, kept) in [(false, true), (true, false)] {
            pool[0].plain = false;
            pool[0].tapped = tapped;
            let seq = pool[0].seq;
            handle(&mut pool, "stream", &start).unwrap().ok().unwrap();
            assert!(pool[0].plain && !pool[0].tapped);
            assert_eq!(pool[0].seq == seq, kept);
        }
    }
    #[test]
    fn quick_songs_skip_scan_until_needed() {
        let mut pool = vec![];
        handle(&mut pool, "warm", &json!({"id":"A","quick":true})).unwrap().ok().unwrap();
        assert!(pool[0].scanned() && !pool[0].finished);
        pool[0].parked = true;
        handle(&mut pool, "warm", &json!({"id":"A"})).unwrap().ok().unwrap();
        assert!(!pool[0].scanned() && !pool[0].parked);
    }
    #[test]
    fn early_click_falls_back_once() {
        let mut pool = active();
        pool[0].fast = true;
        let revision = pool[0].revision;
        let (seq, bad) = (pool[0].seq, json!({"revision":revision,"stage":"unsupported","error":true,"clicks":1}));
        apply_report(&mut pool[0], &bad);
        assert!(pool[0].seq != seq && pool[0].slow && pool[0].launched && !pool[0].failed);
        assert_eq!((pool[0].position, pool[0].end, pool[0].retries), (5., 9., 0));
        apply_report(&mut pool[0], &bad);
        assert!(pool[0].failed, "稳妥的等法也失败才算失败");
    }
}
