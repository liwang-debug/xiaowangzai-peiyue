# 小旺仔配乐 1.5.50 / 后台 2.6.13 交接

2026-12-22。源码唯一基线：根目录 ax157/AX Suno 1.5.7（面板）和 ax-library-rs（后台）。library/rust-src 是后台源码副本，发版时自动核对一致。build-local 只剩历史，不再当源码用。

## 1.5.50 改动
- 用户实测 1.5.49 时一直「连接中」。现场状态：后台创建网页组件（WebView2）的调用一直不返回，播放器线程整个停住，后面的歌全在排队。没能在隔离环境重现这次卡死，触发原因是推断。
- 处理（online.rs）：网页组件用完不销毁，换歌只换网址，建过的就不再新建；等待创建时每 200 毫秒唤醒一次线程；仍卡住约 12 秒就放弃该线程，换新线程和另一个缓存目录继续，正在听的歌保留位置和选区，一次运行最多换 6 次。
- 新测试：tests/preload-flow.py（真实联网换页）、hang_recovers_online（故意卡 25 秒，28 秒恢复播放）。
- 本机 cargo 下载缓存和系统临时目录会被清掉。工作文件放 build-local/dev-1550，其中 build.sh + vendor 可离线编译。

## 1.5.49 改动
- 「设备监控」页只在管理员电脑显示（用户要求）。其他电脑照常上报，说明、开关和备注名移到「设置与日志」最下面，不隐瞒上报。

## 1.5.48 改动（未发布，已并入 1.5.49）
- A 试听 online.rs / online.js：播放器独立线程；15 秒没进展或总计 45 秒才判超时；接入网页导航、HTTP 和进程错误；普通缓存目录 preview-webview（去掉隐私模式）；同时最多预载 3 页，扫完的让位（parked）；播放时不扫波形。
- B 关窗 main.rs：点叉直接收尾并结束进程；同版本双击走 /show，旧版走 /quit 后接手。
- C 落轨 lib/premiere.js：只检查目标时间段；读不到时间算冲突；写入前后比对同轨其他片段；MP3 后方有素材仍拒绝。
- D 监控 fleet.rs：备注名（手填）、失败原因、导入失败分类编号、S 盘网络地址备用、按共享盘写入时间校正时钟、字段向前兼容、故障重启后保留。非 17881 端口不上报。
- E 更新 update.rs + 面板「更新曲库后台」：校验 → --self-check 试运行 → 改名替换 → --guard-update 盯 30 秒，失败换回。安装脚本把后台装到 %LOCALAPPDATA%\AX-Suno-Premiere\Backend。
- F api.rs trusted()：核对 Host、来源和专用请求头。release_ax.py 核对面板 NEED_BACKEND、源码和程序三者版本一致。

## 发版
改后台：同步改 Cargo.toml / Cargo.lock / panel.js 的 NEED_BACKEND，编译后复制 exe 和 src 到 library，再运行 python release_ax.py X.Y.Z --no-share。发布到 S 盘前先问用户。

## 验证
已跑通过：面板 109；Rust 33（另有联网一项单独跑过）；播放器脚本 10；浏览器模拟两组；真实程序联动 backend、player、script、songs、suno-login、timeline、takeover、switch、window、update；断网、拒绝、卡住三种网络；两首公开歌静音联网试听和波形扫描。
没验证：真实 Premiere（26.5.3 和 27.0）落轨、撤销、面板内点更新；其他电脑；真实 S 盘多机上报；真实扬声器；真实运行 Install-Windows.cmd 的插件安装部分。

## 注意
- 后台 2.6.10 及更早没有 /update，必须用安装包装一次。
- 2.6.10 的管理员页读不了 2.6.11 及以后的上报（旧版禁止新字段），管理员电脑要先升级。
- 桥接下载保持原样，没有扩展。
