// AX 曲库后台（Rust 版）：本地 HTTP 后台 127.0.0.1:17881 + 桌面窗口。
// 接口与数据库和旧版 library_server.py 完全兼容，Premiere 面板不用改。
// 用法：ax-library.exe            开窗口（关窗口 = 停后台）
//       ax-library.exe --headless 只跑后台不开窗口（可配合开机启动）
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod api;
mod fleet;
mod bridge;
mod llm;
mod script;
mod speech;
mod moods;
mod player;
mod online;
mod prompts;
mod store;
mod suno;

use std::sync::atomic::AtomicI64;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn already_running(port: u16) -> bool {
    let agent = ureq::Agent::new_with_config(ureq::Agent::config_builder().timeout_global(Some(Duration::from_millis(1500))).build());
    agent.get(&format!("http://127.0.0.1:{port}/health")).call()
        .ok()
        .and_then(|mut r| r.body_mut().read_to_string().ok())
        .map_or(false, |body| body.contains("ax-suno-library"))
}

fn open_window(port: u16) -> Result<(), String> {
    use tao::event::{Event, WindowEvent};
    use tao::event_loop::{ControlFlow, EventLoop};
    use tao::window::WindowBuilder;
    let event_loop = EventLoop::new();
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
        .with_background_color((14, 15, 19, 255))
        .build(&window)
        .map_err(|e| format!("打不开界面（需要系统自带的 WebView2）：{e}"))?;
    let mut preview=online::player_window(&event_loop);
    event_loop.run(move |event, _, control_flow| {
        let _keep = &webview;
        preview(control_flow);
        if let Event::WindowEvent { event: WindowEvent::CloseRequested, .. } = event {
            *control_flow = ControlFlow::Exit;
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
    let headless = std::env::args().any(|a| a == "--headless") || std::env::var("AX_LIBRARY_HEADLESS").as_deref() == Ok("1");
    if !headless { online::desktop(); }
    let port: u16 = std::env::var("AX_LIBRARY_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(17881);
    let store = Arc::new(store::Store::new());
    let bridge = Arc::new(bridge::Bridge::new(store.clone()));
    let suno = Arc::new(suno::Suno::new(store.clone(), bridge.clone()));
    let app = Arc::new(api::App { store, bridge, suno, port, started: Instant::now(), last_client: AtomicI64::new(0) });

    match api::serve(app.clone()) {
        Ok(()) => begin(&app),
        // 端口被占：如果是另一个曲库后台在跑，就只开窗口连过去；否则报错
        Err(e) => {
            if !already_running(port) {
                fail(&format!("端口 {port} 被别的程序占用，后台起不来：{e}"));
            }
            if headless {
                eprintln!("已有曲库后台在 {port} 端口运行，不再重复启动。");
                return;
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
    if let Err(e) = open_window(port) {
        fail(&e);
    }
}
