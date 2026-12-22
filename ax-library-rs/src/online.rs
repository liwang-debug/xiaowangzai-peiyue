// 每首两版独立缓冲，一集五段最多保留十个页面。只有用户选中的页面可以解除静音。
use crate::store::{bad, ApiResult};
use serde_json::{json, Value};
use std::{
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use windows_core::Interface;
use wry::WebViewExtWindows;
const LIMIT: usize = 10;
// 冷启动包含网页初始化时间；已起播曲目卡住时仍快速重试。
const START_TIMEOUT: u64 = 15;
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
}
static POOL: Mutex<Vec<State>> = Mutex::new(Vec::new());
static THREAD: OnceLock<()> = OnceLock::new();
static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
fn serial() -> u64 {
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}
pub fn desktop() {
    let _ = THREAD.set(());
}
pub fn stop() {
    POOL.lock().unwrap_or_else(|e| e.into_inner()).clear();
}
// 只接受预设阶段，网页返回的 URL、错误原文等不能进入诊断。
fn stage_label(key: &str) -> &'static str {
    match key {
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
    if s.stage.is_empty() {
        stage_label("")
    } else {
        s.stage
    }
}
// 每次主动试听只自动重建一次。重建后旧页面的 seq 失效，保留选区和最后播放位置。
fn retry_active(s: &mut State) -> bool {
    if s.paused || s.warm {
        return false;
    }
    let limit = if s.ready { 9 } else { START_TIMEOUT };
    if !s.failed
        && !s
            .started
            .is_some_and(|t| t.elapsed() >= Duration::from_secs(limit))
    {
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
    s.stage = "";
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
                    6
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
    if action == "warm-status" {
        return Some(Ok(
            json!({"ok":true,"supportsPlain":true,"scheduled":true,"items":pool.iter().map(|s|json!({"id":s.id,"stage":stage(s),"clicks":s.clicks,"reconnected":s.reconnected,"previous":s.previous,"queued":!s.launched && !s.failed,"ready":s.ready && !s.failed,"failed":s.failed,"peaks":s.peaks,"duration":s.length,"scan":s.scan,"buffer":s.buffer,"complete":s.finished})).collect::<Vec<_>>()}),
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
                peaks: vec![0; 64],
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
        // 对照模式使用全新的网页播放器，避免沿用已经采样过的音频元素。
        let plain = body["plain"] == true;
        if !warm && s.plain != plain {
            reset(s);
            s.plain = plain;
            s.retries = 0;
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
            if !s.ready && (s.failed || s.started.is_some_and(|t| t.elapsed().as_secs() > 22)) {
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
        if s.failed
            || (!s.ready
                && s.started
                    .is_some_and(|t| t.elapsed() >= Duration::from_secs(START_TIMEOUT)))
        {
            reset(s);
        }
        s.launched = true;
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
        crate::fleet::preview(stage(s));
        let reason = if s.failed { "失败" } else { "超时" };
        s.paused = true;
        s.warm = true;
        s.failed = true;
        s.retries = s.retries.max(3);
        return Some(bad(format!(
            "Suno 暂时无法播放。首次卡在{}。自动重连{}（{}）。点 ▶ 重新连接。",
            s.previous,
            reason,
            stage(s)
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
fn open() {
    use tao::{event_loop::EventLoopBuilder, platform::windows::EventLoopBuilderExtWindows};
    let event_loop = EventLoopBuilder::<()>::new().with_any_thread(true).build();
    let mut pump = player_window(&event_loop);
    event_loop.run(move |_, _, flow| pump(flow));
}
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
fn report(seq: u64, v: Value) {
    let mut pool = POOL.lock().unwrap_or_else(|e| e.into_inner());
    let Some(s) = pool.iter_mut().find(|s| s.seq == seq) else {
        return;
    };
    apply_report(s, &v);
}
fn apply_report(s: &mut State, v: &Value) {
    if s.failed || v["revision"].as_u64() != Some(s.revision as u64) {
        return;
    }
    if let Some(key) = v["stage"].as_str() {
        s.stage = stage_label(key);
        s.clicks = v["clicks"].as_u64().unwrap_or(0).min(2) as u8;
    }
    if v["error"] == true {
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
                let i = ((pos / s.length * 64.) as usize).min(63);
                s.peaks[i] = s.peaks[i].max(peak as u8);
                s.scan = pos;
                if v["complete"] == true {
                    s.finished = true;
                }
            }
        }
        if v["primed"] == true {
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
            let i = ((p / s.length.max(1.) * 64.) as usize).min(63);
            s.peaks[i] = s.peaks[i].max(peak as u8);
        }
        s.position = p;
        s.ready = true;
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
        let elapsed = s
            .started
            .is_some_and(|t| t.elapsed() >= Duration::from_secs(timeout));
        if elapsed {
            s.failed = true;
        }
        // 生成中的地址可能还未发布。即使网页立刻报错，也等到下一次检查窗口再重试。
        if (s.complete && s.failed && s.retries < 2) || (!s.complete && elapsed && s.retries < 3) {
            s.previous = stage(s);
            reset(s);
        }
    }
}
fn schedule(pool: &mut [State]) {
    if pool.iter().any(|s| !s.warm && !s.ready && !s.failed) {
        return;
    }
    if pool
        .iter()
        .filter(|s| s.launched && !s.ready && !s.failed)
        .count()
        >= 2
    {
        return;
    }
    if let Some(s) = pool
        .iter_mut()
        .filter(|s| s.warm && !s.failed && !s.launched)
        .min_by_key(|s| (s.retries, !s.complete))
    {
        s.launched = true;
        s.started = Some(Instant::now());
    }
}
pub fn player_window(
    event_loop: &tao::event_loop::EventLoop<()>,
) -> impl FnMut(&mut tao::event_loop::ControlFlow) + 'static {
    use tao::{event_loop::ControlFlow, window::WindowBuilder};
    let windows: Vec<_> = (0..LIMIT)
        .filter_map(|_| {
            WindowBuilder::new()
                .with_visible(false)
                .with_title("AX 配乐试听")
                .build(event_loop)
                .ok()
        })
        .collect();
    let mut context = wry::WebContext::new(Some(crate::store::data_dir().join("preview-webview")));
    let mut views: Vec<(u64, usize, wry::WebView, bool)> = vec![];
    let mut next = Instant::now();
    move |flow: &mut ControlFlow| {
        *flow = ControlFlow::WaitUntil(next);
        if Instant::now() < next {
            return;
        }
        let mut commands = {
            let mut pool = POOL.lock().unwrap_or_else(|e| e.into_inner());
            expire(&mut pool);
            check_preloads(&mut pool);
            schedule(&mut pool);
            pool.iter()
                .filter(|s| !s.failed && s.launched)
                .map(|s| {
                    (
                        s.seq,
                        s.id.clone(),
                        s.revision,
                        s.position,
                        s.paused,
                        s.warm,
                        s.ready,
                        s.end,
                        s.finished || s.plain,
                        s.plain,
                    )
                })
                .collect::<Vec<_>>()
        };
        commands.sort_by_key(|x| x.4);
        next = Instant::now()
            + Duration::from_millis(if commands.iter().any(|x| !x.4 || !x.6 || (x.5 && !x.8)) {
                80
            } else {
                140
            });
        *flow = ControlFlow::WaitUntil(next);
        views.retain_mut(|(seq, _, w, muted)| {
            let Some(c) = commands.iter().find(|c| c.0 == *seq) else {
                return false;
            };
            if c.4 && !*muted {
                if mute(w, true).is_err() {
                    return false;
                }
                *muted = true;
            }
            true
        });
        for (seq, id, revision, at, paused, warm, ready, end, _finished, plain) in commands {
            if !views.iter().any(|v| v.0 == seq) {
                let Some(slot) = (0..windows.len()).find(|i| !views.iter().any(|v| v.1 == *i))
                else {
                    continue;
                };
                let url = format!("https://suno.com/song/{id}");
                let target = url.clone();
                let result = wry::WebViewBuilder::new_with_web_context(&mut context)
                    .with_incognito(true)
                    .with_autoplay(true)
                    .with_navigation_handler(move |u| {
                        u == target || u.starts_with(&(target.clone() + "?"))
                    })
                    .with_initialization_script(include_str!("online.js"))
                    .with_ipc_handler(move |req| {
                        if let Ok(v) = serde_json::from_str(req.body()) {
                            report(seq, v);
                        }
                    })
                    .with_url(url)
                    .build(&windows[slot]);
                match result {
                    Ok(w) if mute(&w, true).is_ok() => views.push((seq, slot, w, true)),
                    _ => {
                        report(
                            seq,
                            json!({"revision":revision,"error":true,"stage":"webview"}),
                        );
                        continue;
                    }
                }
            }
            let Some((_, _, w, muted)) = views.iter_mut().find(|v| v.0 == seq) else {
                continue;
            };
            if !paused && *muted && !cfg!(test) {
                if mute(w, false).is_err() {
                    report(
                        seq,
                        json!({"revision":revision,"error":true,"stage":"unmute"}),
                    );
                    continue;
                }
                *muted = false;
            }
            let priming = warm && !ready;
            if w.evaluate_script(&format!(
                "window.__axTick?.({revision},{at},{paused},{priming},{warm},{end},{plain})"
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
        check_preloads(&mut pool);
        schedule(&mut pool);
        assert!(pool[2].launched && !pool[0].launched);
        assert_eq!(pool[0].previous, stage_label("no_data"));
        pool[0].retries = 2;
        pool[0].failed = true;
        check_preloads(&mut pool);
        assert!(pool[0].failed);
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
        pool[0].seen = Some(Instant::now() - Duration::from_secs(8));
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
                    .all(|s| s.finished && s.peaks.iter().filter(|x| **x > 0).count() > 48)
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
        assert!(pool[2].launched);
    }
    #[test]
    fn plain_isolated() {
        let mut pool = vec![];
        let start = json!({"id":"A","plain":true});
        for flag in [true, true, false] {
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
    }
}
