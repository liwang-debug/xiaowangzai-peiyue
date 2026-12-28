// AX 曲库后台（Rust 版）：本地 HTTP 后台 127.0.0.1:17881 + 桌面窗口。
// 接口与数据库和旧版 library_server.py 完全兼容，Premiere 面板不用改。
// 用法：ax-library.exe            开窗口（关窗口 = 停后台）
//       ax-library.exe --headless 只跑后台不开窗口（可配合开机启动）
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod api;
#[cfg(windows)]
mod clip;
#[cfg(windows)]
mod device;
#[cfg(not(windows))]
mod mac;
#[cfg(not(windows))]
use mac::{clip, device};
mod fleet;
mod bridge;
mod llm;
mod script;
mod speech;
mod moods;
mod music;
mod player;
mod online;
mod prompts;
mod store;
mod suno;
mod update;
mod wav;

use std::sync::atomic::AtomicI64;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn local_agent() -> ureq::Agent {
    ureq::Agent::new_with_config(ureq::Agent::config_builder().timeout_global(Some(Duration::from_millis(1500))).proxy(None).build())
}
/// 占着端口的曲库后台是哪个版本；不是曲库后台返回 None
pub fn running_version(port: u16) -> Option<String> {
    let body: serde_json::Value = local_agent().get(&format!("http://127.0.0.1:{port}/health")).call().ok()?.body_mut().read_json().ok()?;
    (body["service"] == "ax-suno-library").then(|| body["version"].as_str().unwrap_or("").to_string())
}
/// 对已经开着的后台说一声：/show 叫出窗口，/quit 退出。旧版后台没有这两个接口，返回 false
fn ask_running(port: u16, path: &str) -> bool {
    // 前台权限在刚被双击的这个进程手里，先让出去，对方的窗口才能到最前
    #[cfg(windows)]
    unsafe { windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(u32::MAX); }
    local_agent().post(&format!("http://127.0.0.1:{port}{path}")).header("X-AX-Page", "1").send_json(serde_json::json!({}))
        .ok().and_then(|mut r| r.body_mut().read_json::<serde_json::Value>().ok()).is_some_and(|v| v["ok"] == true)
}
pub fn headless() -> bool {
    std::env::args().any(|a| a == "--headless") || std::env::var("AX_LIBRARY_HEADLESS").as_deref() == Ok("1")
}

/// 别的线程发给窗口的事
#[derive(Clone, Copy)]
enum Ui { Show, Quit }
static WINDOW: std::sync::Mutex<Option<tao::event_loop::EventLoopProxy<Ui>>> = std::sync::Mutex::new(None);
fn tell(ui: Ui) -> bool {
    WINDOW.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|w| w.send_event(ui).is_ok())
}
/// 把已经开着的窗口叫到前面；没有窗口返回 false
pub fn show_window() -> bool { tell(Ui::Show) }
/// 界面请求退出：有窗口走窗口，没有就直接收尾
pub fn quit_soon(app: Arc<api::App>) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));   // 先让回复发出去
        if tell(Ui::Quit) { std::thread::sleep(Duration::from_secs(4)); }
        leave(&app);
    });
}
/// 收尾后立刻结束进程，不等任何网页组件。内置桥接跟着进程一起退
fn leave(app: &api::App) -> ! {
    online::stop();
    fleet::leaving();
    // 正在写曲库的等它写完，最多两秒
    let until = Instant::now() + Duration::from_secs(2);
    let _guard = loop {
        if let Ok(g) = app.store.lock.try_lock() { break Some(g); }
        if Instant::now() > until { break None; }
        std::thread::sleep(Duration::from_millis(30));
    };
    // Mac 上桥接不会跟着后台自动结束，要先收掉
    #[cfg(not(windows))]
    app.bridge.end();
    #[cfg(windows)]
    unsafe { windows_sys::Win32::System::Threading::TerminateProcess(windows_sys::Win32::System::Threading::GetCurrentProcess(), 0); }
    std::process::exit(0)
}

fn open_window(app: Arc<api::App>) -> Result<(), String> {
    let port = app.port;
    use tao::event::{Event, WindowEvent};
    use tao::event_loop::{ControlFlow, EventLoopBuilder};
    use tao::window::WindowBuilder;
    let event_loop = EventLoopBuilder::<Ui>::with_user_event().build();
    let window = WindowBuilder::new()
        .with_title("AX 曲库后台")
        .with_inner_size(tao::dpi::LogicalSize::new(1280.0, 800.0))
        .with_min_inner_size(tao::dpi::LogicalSize::new(860.0, 560.0))
        .build(&event_loop)
        .map_err(|e| e.to_string())?;
    // WebView2 的缓存放到 %APPDATA%\AX-Suno-Bridge\webview2，不在 exe 旁边生成文件夹（插件目录可能只读）
    let mut context = wry::WebContext::new(Some(store::data_dir().join("webview2")));
    let webview = wry::WebViewBuilder::new_with_web_context(&mut context)
        .with_url(format!("http://127.0.0.1:{port}/"))
        .with_background_color((10, 13, 18, 255))
        .build(&window)
        .map_err(|e| format!("打不开界面（需要系统自带的 WebView2）：{e}"))?;
    *WINDOW.lock().unwrap_or_else(|e| e.into_inner()) = Some(event_loop.create_proxy());
    // Mac 的网页组件只能待在主线程，播放器和窗口共用一个循环
    #[cfg(not(windows))]
    let mut player = { mac::menu(); online::player_window(&event_loop, 0) };
    let own = window.id();
    event_loop.run(move |event, _, control_flow| {
        let _keep = &webview;
        *control_flow = ControlFlow::Wait;
        #[cfg(not(windows))]
        player(&event, control_flow);
        match event {
            Event::WindowEvent { window_id, .. } if window_id != own => {}
            #[cfg(not(windows))]
            Event::LoopDestroyed => leave(&app),
            Event::UserEvent(Ui::Show) => { window.set_minimized(false); window.set_visible(true); window.set_focus(); }
            Event::UserEvent(Ui::Quit) | Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                window.set_visible(false);
                leave(&app)
            }
            _ => {}
        }
    });
}

fn fail(message: &str) -> ! {
    eprintln!("{message}");
    rfd::MessageDialog::new().set_title("AX 曲库后台").set_description(message).set_level(rfd::MessageLevel::Error).show();
    std::process::exit(1);
}

/// 真正起了服务之后要做的事。只有提供服务的这个进程管桥接，只开窗口的不管
fn begin(app: &Arc<api::App>) {
    let total = app.store.count().unwrap_or(0);
    app.store.log(format!("AX 曲库后台 {} 已启动：http://127.0.0.1:{}/ ，库里 {total} 首，数据在 {}", api::VERSION, app.port, app.store.data_path()));
    crate::fleet::start(app.clone());
    app.bridge.clone().watch();
    app.bridge.clone().keep_login();
    if app.bridge.auto_start() {
        let app = app.clone();
        std::thread::spawn(move || {
            if let Err(store::ApiError::Bad(e) | store::ApiError::Internal(e)) = app.bridge.start() { app.store.log(e); }
        });
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|a| a == "--self-check") { println!("{}", env!("CARGO_PKG_VERSION")); return; }
    let port: u16 = std::env::var("AX_LIBRARY_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(17881);
    if args.first().is_some_and(|a| a == "--guard-update") { return update::guard(&args[1..], port); }
    let headless = headless();
    let store = Arc::new(store::Store::new());
    let bridge = Arc::new(bridge::Bridge::new(store.clone()));
    let suno = Arc::new(suno::Suno::new(store.clone(), bridge.clone()));
    let app = Arc::new(api::App { store, bridge, suno, port, started: Instant::now(), last_client: AtomicI64::new(0) });

    match api::serve(app.clone()) {
        Ok(()) => begin(&app),
        // 端口被占：如果是另一个曲库后台在跑，就只开窗口连过去；否则报错
        Err(e) => {
            let Some(running) = running_version(port) else {
                fail(&format!("端口 {port} 被别的程序占用，后台起不来：{e}"));
            };
            if headless {
                eprintln!("已有曲库后台在 {port} 端口运行，不再重复启动。");
                return;
            }
            // 同一个版本（或更新的）已经开着窗口：把它叫到前面就行，免得开两个、关了一个另一个还在。
            // 开着的比较旧：让它退出，由这个接手。
            if update::version(&running) >= Some(update::own()) {
                if ask_running(port, "/show") { return; }
            } else {
                ask_running(port, "/quit");
            }
            // 先开的那个退出后由这个窗口接手，不然窗口还在、后台却没了
            let app = app.clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_secs(1));
                if api::serve(app.clone()).is_ok() { return begin(&app); }
            });
        }
    }

    if headless {
        loop { std::thread::park(); }
    }
    if let Err(e) = open_window(app) {
        fail(&e);
    }
}
