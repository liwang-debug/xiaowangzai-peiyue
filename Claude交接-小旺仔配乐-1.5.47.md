# 小旺仔配乐 1.5.47 · Claude 接手说明

2026-12-22，Windows 内部测试版。面板 AX Suno 1.5.47，Rust 曲库后台 2.6.10，含 FFmpeg。没有安装到用户电脑，也没有操作正在工作的 PR、曲库后台或工程。先看项目 AGENTS.md、HANDOFF.md，再改代码。不要自动安装、结束进程、删除旧包、操作登录、提交付费任务或推送新版本。变更共享目录前确认具体授权。

## 从哪里开始

- 项目根目录为 `E:\CODEX\程序\AX-Suno-交接包-1.5.7`。
- 本版工作目录为 `build-local/ax-1547-1797925099205`，下文记为 W。主面板在 W/panel，完整标准后台源码在 W/panel/library/rust-src。W/ax-library-rs 是本次编译副本，故意用 ax-library-test2610 作 bin 名避免碰到旧程序。W/release_ax.py 和 W/base 为配套打包入口和底包。W/before.zip 是改前备份。
- 不要拿项目根下的 ax157、ax-library-rs 或 release_ax.py 当本版源码。根目录下的 ax-library-rs/target 仅复用了编译缓存。前版基线为 build-local/ax-1546-1797923850108/panel。
- 测试包在 W/out 和项目 dist。服务器 `S:\Editor_Materials\LW\APP\小旺仔配乐`。热更新仅更新面板，所有电脑都需要新版后台。Linux、Mac 未适配。

## 设计与代码

1. src/main.rs 的 begin 只在拿到 HTTP 服务端口的进程中启动 fleet。src/fleet.rs 在本地比较 Windows MachineGuid 的带前缀摘要，仅本管理员电脑显示全员列表。原值不写入报告。不要随意重新生成管理员绑定，重装系统或克隆系统可能改变或复制绑定。
2. 每个 Windows 用户在 %LOCALAPPDATA%\AX-Suno-Bridge 下使用 device-id 保存 128 位随机编号，report 文件记录是否上报。默认开启，可在「设备监控」关闭。编号前 10 位显示给用户。不同 Windows 用户可能出现同一台机器多个编号。没有扫描局域网、远程执行或远程控制。
3. 独立线程每轮采集桥接运行、FFmpeg、Chrome 可用性和下载登录是否过期，写入 `S:\Editor_Materials\LW\APP\小旺仔配乐\设备状态\<编号>.json`，同目录临时文件写好后重命名替换。管理员同线程读快照，每轮结束休眠 30 秒。共享盘卡住时本轮可能延长。没有服务端守护进程或主动推送。没有授权修改 ACL，所有能读写该共享目录的人均可能读取或篡改快照，管理员入口是界面限制。仅限可信内网测试。建议下一步由文件服务器管理员配置专用权限，并验证客户端能替换自己的文件。
4. panel.js 的 reportPanel 启动及每 30 秒上报实际插件版、host.version，placementStep 的 done/error 立即报告导入结果。src/api.rs 接受 /health 查询并只记录允许值。90 秒后面板版本标为上次。POST /fleet 只允许本机 Host 和 X-AX-Page 头，普通设备不返回其他设备报告。src/ui.html 每 10 秒更新缓存视图，异常优先，失联门槛 120 秒。关机、关后台、网络断开、暂停上报均可能失联。第一次写失败的设备不会出现在列表。
5. src/online.rs 在主动试听重试最终失败时按 stage 归类，播放进度变化时标记后续已成功。代码 1 网页无回报，2 音源无数据，3 网络，4 WebView 创建，5 媒体或解码，6 脚本，7 未取得音源，8 其他超时或播放失败。仅保留最近一次试听及导入问题，本次运行 24 小时内显示，重启可能覆盖。预热失败、未启动的后台、没有收到心跳的旧版不能完整诊断。不保存原始错误、路径、媒体、剧本、登录或账号内容。
6. 历史同事电脑 1.5.46 截图为首次和重试均未收到网页回报。FFmpeg 用于转码，不能解释此现象。不要把 1.5.47 当作已经修好该机试听。下一步区分 WebView2 创建、页面导航、注入、回调及网络请求阶段，使用专门测试环境。PR 26.5.3 无法从 UXP 插件直接拖入本地音频，需 27.0+，可先导入素材箱再拖。按钮导入失败需单独取清晰报错。参考 https://developer.adobe.com/premiere/uxp/plugins/tutorials/drag-and-drop/

## 复现验证与下版流程

先复制 W 的 panel、base、release_ax.py 到新隔离工作目录，复制 panel/library/rust-src 为同级 ax-library-rs。更新版本时同步两份 Cargo.toml、Cargo.lock、测试固定版本、后台版本提示和说明。所有源码 UTF-8。不要碰已有 bridge 脚本。面板业务改动无需改 boot.js 或外壳号。

```powershell
# 从隔离副本下的 ax-library-rs 运行，保留 .cargo/config.toml 静态运行库设置
cargo test --locked --offline -j 1 fleet::tests -- --test-threads=1
cargo test --locked --offline -j 1 online::tests -- --test-threads=1
cargo build --release --locked --offline -j 1
# 把新 exe 复制到隔离 panel/library/AX曲库后台.exe，同步完整源码到 library/rust-src
# 在副本根目录，改用新版本号及空输出目录
python -X utf8 -B release_ax.py 1.5.47 panel out --no-share
Set-Location panel
node tests/browser-progress.mjs
node tests/browser-local.mjs
```

- CHECK_AX_ADMIN=1 仅在本管理员电脑验收管理员绑定时设置。本版 Rust 设备测试 1 项、在线播放 8 项通过，公开歌曲联调 1 项忽略。面板 100 项通过，含 tests/fleet.test.mjs。Chrome 隔离模拟通过两组面板及三台虚拟设备页面 W/monitor.html。该 HTML 是模拟样例，不是生产页面。
- 完整包、独立后台 ZIP 逐文件校验、CCX 与热更新内容比对、安装脚本 -PackageOnly、缺文件检测、两包离线 1 秒 WAV → MP3 → WAV 通过。未在真实 PR、其他电脑或真实多机网络中验收。
- 先测两台电脑。管理员和同事各自解压完整包，保存工程后退出 PR 和旧后台再安装。启动新版后台核对管理员全员视图和同事单机视图。两端看本机编号与写入时间，约一分钟内核对两条记录。打开 PR 核对插件版本。测试机暂停上报超过两分钟再恢复，核对同一编号恢复。优先用测试工程验证试听和落轨。出现异常仅提供编号、时间、版本和故障类别，禁止采集凭据。
- 下一步优先验证 S 盘映射和每个用户的改写权限、服务启动失败的盲区、首轮共享超时、后台退出造成的失联提示，以及不同机器时钟偏差。真实设备首次失败仍要从本机提示排查。不要把管理员视图当作完整资产清单。

## SHA-256

- 完整包 8b2ec93e67352e40b4d009b36e8369d616320bd745518f25010cb89eff7ccc21
- 独立后台 6bfe7190ded5198fc089393d23f2400b73937356991d87ee1abfbd61a5d2c97e
- 热更新 a47e2a62aed570435833be33a0995cf9835e50128894a9822189c87680249b5e
