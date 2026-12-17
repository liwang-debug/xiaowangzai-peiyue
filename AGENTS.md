# AX Suno 开发规则
开工先读 HANDOFF.md，再按任务读源码。改前备份，只改相关部分，不改 bridge/ 既有脚本。UTF-8 读写，中文注释，沿用 byId / on / notice。
- 情绪词表同步修改 lib/localLibrary.js、library/library_server.py、ax-library-rs/src/moods.rs。新增 lib/*.js 登记到 bundle.json 的 modules。
- 改 manifest.json 或 boot.js 时，boot.js 的 SHELL 与 bundle.json 的 shell 同加一，告知必须重装。
- 改曲库后台后进入 ax-library-rs 运行 cargo build --release，同步 exe 和源码到面板 library/。后台占用文件时报告，不结束进程。
- 界面改版先找 Pinterest 参考，仅借布局和配色，打不开就说明。
- 跑自动测试，能模拟浏览器就做。Premiere 由用户实测，未跑的写「未执行」。
- 用 python release_ax.py 新版本号 --no-share 出包。复制到 S 盘前先问目标文件夹并取得确认。只本地提交，不推送。
- 完成后更新 HANDOFF.md 的状态、验证和下一步，说明改动、包位置、升级方式及 Premiere 测试项。
- 使用或披露凭证、删除、付款、对外发布和不可逆操作先确认具体授权范围，报告不暴露凭证。
