# AX Suno 配乐 · 交接文档（1.5.27，2026-12-21）

## 当前状态
推荐 dist/AX-Suno-Premiere-1.5.27-Windows（安装包）.zip，内含后台 2.6.2。外壳 21，退出 PR 重装。未复制共享盘。
用户要求分析按拼好的视频实际内容找转折点，并给了 ScriptSync 的截图。
- 后台 /speech（speech.rs，只认面板）：只读工程旁 ScriptSync/<工程名>.scriptsync.json，按序列 guid 取同一条时间线的台词时间、剧本外台词、素材内画面切换点。不改 ScriptSync 的文件。
- lib/speech.js fitSpeech：先核对台词素材还在不在原位，七成以上对得上才用，否则提示去 ScriptSync 点「同步」。变成 srtText（autoSrt），压低对白也用它；手动载入的 SRT 优先。
验证：面板 51/51；EP39 真实剪辑 + ScriptSync 真实记录 + 真实 GPT：多萝西示警 63.4 秒、独自回城 85.0 秒，与听到的一致（1.5.26 只靠切点时偏了 25 秒）。真实 Premiere 里 project.path、getInPoint 未执行。
下一步：用户装 1.5.27，在 EP39 点「刷新」，看是否显示「已用 ScriptSync 听到的台词时间」，再「分析本集」。

### 1.5.26 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.26-Windows（安装包）.zip，内含后台 2.6.1（没变）。外壳 20，退出 PR 重装。未复制共享盘。
用户要求：提示词按他的音乐 skill 写；单独生成要有过程动画，完成后原地出波形；分析要根据时间线，不只看剧本。
- lib/sunoPrompt.js：规则来自「音乐skill_20261016_v0.2.0」的 Suno 部分和剪辑版 skill 的 music-suno-module，写死在代码里，skill 更新要手动同步。每首独立成段、共用动机、不写时间码，不合规则重写一次，模型失败留草稿（piecePrompts）。
- 时长按画面算（premiere.js pictureEnd）：用户工程里 A7/A15 铺了 226 秒的 Bars and Tone，EP39 画面只到 132 秒，以前一直按 226 秒分析。readCut 读镜头、空当、标记给模型，剧情点吸附到 1 秒内的切点。
- 过程动画和波形：renderMade / drawMaking，高度由脚本改（面板 CSS 动画不可靠）。同一批两版都自动下载出波形。
验证：面板 48/48；五套 Chrome 模拟（空框为 null、假 Suno）通过；真实 GPT 用 EP39、EP37 的真实剪辑和剧本跑过。真实 Suno、真实 Premiere 里读视频轨和标记未执行。
下一步：用户装 1.5.26，刷新看时长是不是画面长度，重新「分析本集」，再单独生成一首。

### 1.5.25 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.25-Windows（安装包）.zip，内含后台 2.6.1（没变）。外壳 19，退出 PR 重装。未复制共享盘。**1.5.23、1.5.24 不要用**。
用户在 1.5.23 点「载入剧本」「检查热更新」都不弹窗口。原因（UXP 日志 `%APPDATA%/Adobe/Premiere Pro/Logs/UXPLogs_*`）：Premiere 里空文字框的 value 是 null，showFull 直接 .trim() 报错，启动中断；on() 里 refresh 在 try 外，busy 一直是 true。
修法：读文字统一走 textOf；on() 的 refresh 放进 try；剧本被清空过的集切回来时用 source 原文补上。
验证：Chrome 模拟把空框改成 null 后，1.5.24 卡死、1.5.25 五套全过（用打好的 ccx 又跑了三套）（含用户真实剧本数据的副本）；新增 tests/textfield.test.mjs。以后改面板用 null 模拟测。真实 Premiere 里还没装过。
下一步：用户装 1.5.25，先试「载入剧本」能弹窗口，再单独生成一首。

### 1.5.24 历史交付（有上面的故障，不要用）
当时推荐 dist/AX-Suno-Premiere-1.5.24-Windows（安装包）.zip，内含后台 2.6.1（没变）。外壳 18，退出 PR 重装。未复制共享盘。
用户要求直接列出三首提示词、每首可以单独生成。autoPieces：有方案和剧情点但没有分段提示词时自动写好（旧的分析结果也能列）。generate-1..3：各自点两次确认、各扣一次；一首在生成时可以再生成别的；同一首再生成会追加版本。总按钮只生成还没生成过的那几首，全都有了才是三首重来。
验证：面板 41/41，browser-local、四套 Chrome 模拟（假 Suno）通过；后台没改，联动测试沿用 1.5.23 的结果。真实 Suno 和真实 Premiere 未执行。
下一步：用户装 1.5.24，先单独生成一首试听，再决定其余的。

### 1.5.23 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.23-Windows（安装包）.zip，内含后台 2.6.1。外壳 17，退出 PR 重装。未复制共享盘。
修两个用户在真实环境遇到的问题：
1. 后台窗口显示「后台无响应」：后台开了两次时，后开的只有窗口，先开的退出后没人提供服务。现在后开的每秒试一次，端口空出来就接手（main.rs 的 begin）。
2. 真实 Premiere 里 1.5.18 的撑高没生效（UXP 多行输入框不跟着 style.height 变，Chrome 模拟看不出来）。改成 showFull：平时用普通 div 显示全文，点一下换成输入框，点别处收回。以后不要靠 textarea 的高度。
验证：面板 41/41，七组后台联动（含新的 tests/takeover-flow.py，旧版 2.6.0 能重现、2.6.1 通过）、browser-local 和三套 Chrome 模拟通过。真实 Premiere 未执行。
下一步：用户装 1.5.23，看文字是否显示全，再重新点「分析本集」试 1.5.17–1.5.22 的功能。

### 1.5.22 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.22-Windows（安装包）.zip，内含后台 2.6.0（没变）。外壳 16，退出 PR 重装。未复制共享盘。
用户要求歌曲库内容同步到配乐方案和候选落轨。理解为：现成的歌按类型推荐，和生成的版本一起选（来自语音，待用户确认）。
实现：分析时让模型给每个剧情点标 moods（只能用 localLibrary 的类型 id），存进 marks；`pickSongs` / `songFit` 按类型、文字、能量打分，太短的不推荐。面板每 10 分钟最多读一次最近 100 首（只读），在每首提示词下面列最多三首。加入后是 job.clips 里带 lib: true 的一条，job.status 可为 library（只有歌曲库的歌、没生成过）；重新生成时按同样分法保留。下载走 fetchLocal（要额度时走桥接），点 ▶ 或落轨时才下。
验证：面板 41/41，browser-local 和三套 Chrome 模拟通过；六组后台联动在加 moods 之前跑过（之后后台没改）；真实 GPT 对第 37、39 集给的类型合理。真实歌曲库、真实 Premiere 未执行。
下一步：用户装 1.5.22，对一集重新点「分析本集」，看推荐准不准，再试听、落轨。

### 1.5.21 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.21-Windows（安装包）.zip，内含后台 2.6.0（新接口 /player，面板和后台要一起换）。外壳 15，退出 PR 重装。未复制共享盘。
用户要求候选里每首有波纹、点击就能听。Windows 版 Premiere 的 UXP 面板放不出声音，所以由后台放：`ax-library-rs/src/player.rs` 用系统 MCI，单独线程，5 秒没人问进度就停；MP3 先用 symphonia 解成 WAV（MCI 估 MP3 时长会差一倍）。`/player` 只认面板的 X-AX-Panel 头。
面板 `renderTakes`：每个版本一张卡片，64 根柱子，点哪里从哪里放，「用这版」换版本。要落轨的版本自动下载并画波纹（已选过保存位置时），其余点了再下；波纹存在 job.clips[].peaks。
Suno 已关掉直接在线播放的地址（页面 audio_url 是 forbidden，CDN 403），所以是用官方 audio-download 下载 WAV 后播放，不要去绕。
验证：面板 40/40；六组后台联动（含新的 tests/player-flow.py，真实系统播放静音文件）和 browser-local 通过；Chrome 模拟通过。真实 Suno 歌曲、真实 Premiere 未执行。
下一步：用户装 1.5.21，生成三首后在候选里试听、换版本、落轨。

### 1.5.20 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.20-Windows（安装包）.zip，内含后台 2.5.0（没变）。外壳 14，退出 PR 重装。未复制共享盘。
生成完自动进「候选落轨」1.5.19 已有；1.5.20 补上等待途中出错（断网、登录过期）后自动重试，间隔 3–30 秒，只查询不扣积分，不用再手动点「查找本集任务」。
验证：面板 39/39，browser-local 通过，Chrome 模拟连续三轮断网后自动进候选。真实 Suno 和 Premiere 未执行。
下一步：同 1.5.19，用户装 1.5.20 后生成三首试用。

### 1.5.19 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.19-Windows（安装包）.zip，内含后台 2.5.0（没变）。外壳 13，退出 PR 重装。未复制共享盘。
用户要求一集拆成三首音乐、三份提示词、同时生成。默认「一集三首」，可切回「整集一首」。
实现：模型给每个剧情点标 piece（1–3），`lib/score.js` 的 splitPieces 按它分段，不合用就按时长分匀，每首至少 15 秒，太短的集会少于三首；piecePrompts 写每首的提示词。`panel.js` 的 generatePieces 并发提交，每首自己的 idempotency_key；没提交成功的留着原标识，按钮变成「补交第 N 首」，只交那几首。确认内容（序列、方式、提示词）变了要重新确认。job.parts / clips[].part / job.picks 记录每首的版本，「N 首按时间放到时间线」用 placeSegments 放到同一条轨。
验证：面板 39/39；五组后台联动和 browser-local 通过；Chrome 模拟（假 Suno）确认三条同时在途、一条失败后只补一条且标识不变、换集再回来不丢；真实 GPT 对第 37、39 集都分成三首。真实 Suno 生成（会扣积分）和真实 Premiere 未执行。
还没做：候选里的波纹和面板内试听；歌曲库内容同步到配乐方案和候选落轨。
下一步：用户装 1.5.19，对一集重新点「分析本集」，生成三首并放到时间线。

### 1.5.18 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.18-Windows（安装包）.zip，内含后台 2.5.0（没变）。外壳 12，退出 PR 重装。未复制共享盘。
用户反馈「剧情与音乐方向」「剧情点」框里的字显示不全：原来高度写死 72px。现在 `panel.js` 的 fitTexts 按字数和宽度估行数撑高（`tree.js` 的 textLines，不靠 UXP 的 scrollHeight），提示词框一起改；剧本输入框最高 520px。剧情点文字框不再折叠。
验证：面板 38/38，Chrome 模拟 500 / 760 宽三个框都不裁字。真实 Premiere 未执行。
下一步：用户装 1.5.18 看这几个框是否全显示，再按下面 1.5.17 的测试项重新分析第 37、39 集。

### 1.5.17 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.17-Windows（安装包）.zip，内含后台 2.5.0（没变）。外壳 11，退出 PR 重装。未复制共享盘。
用户反馈 1.5.15 把一集拆得太碎（真实第 37、39 集各 12 个点），要求只抓几个剧情点 / 节奏点，并按「SevenLcc 配乐与音效设计 skill v0.2.0」的方法做。
实现：`lib/analyze.js` 的提问改成先看观众感受路线，再划连续音乐段落，再定剧情功能（skill 的 19 类）、表达变体、进入 / 变化 / 退出和音乐；约 45 秒一段，短剧 3–6 段（`lib/score.js` 的 beatLimit），给多了由 keepBeats 合并；本地库剧本分段同一规则。观众路线、变化、退出存在 marks 里，对照图按段分块显示。界面上「拐点」统一叫「剧情点」。顺带修好 `38. 第三十八集` 这种带序号的标题混进上一集末尾。
没用到 skill 的部分：静态资产、拆分 U、曲库平台检索、音效建议、按段单独出 Suno 任务（仍是整集一条提示词）。
验证：真实本机 GPT 分析用户的第 37 集得 5 段、第 39 集得 6 段；面板 37/37，六组联动测试和整面板 Chrome 模拟通过。1.5.17 在真实 Premiere 里未执行。
下一步：用户装 1.5.17，对第 37、39 集重新点「分析本集」（旧结果不会自动变），看段落划分对不对。

### 1.5.16 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.16-Windows（安装包）.zip，内含后台 2.5.0（没变）。外壳 10。未复制共享盘。
按用户要求：安装脚本确认插件装好后，自动关掉旧的曲库后台（先正常关窗，5 秒不退再结束），再打开包里的新后台；安装失败不动旧后台。功能和界面与 1.5.15 相同。
验证：`python tests/switch-flow.py` 6 项（改名副本、隔离端口），面板 36/36。完整的 Install-Windows.cmd 未执行。
下一步：用户开着旧后台装 1.5.16，看输出里的 BACKEND_CLOSED / BACKEND_OK；再按下面 1.5.15 的测试项试分集和对照图。

### 1.5.15 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.15-Windows（安装包）.zip，内含后台 2.5.0；面板和后台必须一起换。外壳 9，退出 PR 重装，不能热更新。未复制共享盘。
按用户要求参照 ScriptSync 1.5.13 做分集：载入整部剧本自动拆成每集，切换时间线按名字跳集（EP12 / 第12集 / E12），每集的方案分开存在面板数据目录 `season-<工程>.json`；「自动分析本集」和「配乐方案」并成左右对照图，左边剧本逐行，右边拐点用竖线连着挂在对应的行。
实现：`src/script.rs` 只取正文（docx / pdf / fdx / 文本，GB18030 也行）；`lib/season.js` 拆集和换新版剧本；`lib/tree.js` 剧本分行、拐点定位。拐点仍以「配乐拐点」文字为准（提示词和本地库都读它），行号和类型另存在 marks，按拐点文字对应；模型分析时给剧本编号，返回 line。
验证：`python tests/script-flow.py` 7 项（含真实 PDF），`tests/season.test.mjs` 6 项，面板 36/36，Rust 14/14，其余联动测试通过；整面板 Chrome 模拟载入、跟随、改拐点、换剧本再换回无报错；真实本机 GPT 的 10 个拐点都落在正确的行。真实 Premiere 里的界面和跳集未执行；没用真实剧本文件试过。
限制：Word 里用自动编号写的「第N集」读不到；没有对白 SRT 时拐点时间是模型估的。
下一步：用户装 1.5.15，载入一部真实剧本，切到带集号的时间线看是否跳集，点「分析本集」看右边拐点。

### 1.5.14 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.14-Windows（安装包）.zip，内含后台 2.4.0；面板和后台必须一起换。外壳 8，退出 PR 重装，不能热更新。未复制共享盘。
按用户要求：时间线上的音乐自动进后台「全部曲目」并分类；面板去掉「生成平台」和苏诺之音（`lib/sunocn.js` 已删，Git 里有）；剧情分析模型改在后台设置，GPT 自动用本机已登录的账号。
实现：面板每 8 秒比较各音轨片段数，有变化才读路径（`premiere.js` 的 `timelineMusic`）：MX / BGM / 音乐 / 配乐轨全收，DX / SFX 等不看，其他轨只收「04 音乐」素材箱和 Suno 文件；送后台 `/timeline`，曲库外的文件目录只标「时间线」，不让工程目录名影响分类。`src/llm.rs`：没填 Key 就调用本机 Codex 命令行（只读、空目录、不带用户配置），不读它的登录文件；面板走 `/llm/ask` 提交再轮询 `/llm/result`。
验证：`python tests/timeline-flow.py` 17 项（假 Codex），面板 30/30，Rust 13/13，其余联动测试通过，整面板 Chrome 模拟无报错；真实本机 GPT 跑通整集分析（41 秒）和剧本分段（15 秒）。真实 Premiere 时间线读取未执行。
限制：同一轨上换成另一首、片段数不变时不会马上发现，要等片段数变化或切换序列。面板里以前存的 DeepSeek Key 不会带到后台。
下一步：用户装 1.5.14，往 MX 轨拖一首歌，约 10 秒后看后台「全部曲目」有没有出现并分好类；再点一次「分析本集」。

### 1.5.13 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.13-Windows（安装包）.zip，内含后台 2.3.1；面板和后台必须一起换。外壳 7，退出 PR 重装，不能热更新。未复制共享盘。
修复：下载登录到期（黄点）时下载被拦。原因一，面板体检见到期就拦，走不到桥接里的续期；原因二，登录窗口最小化后网页冻结，`__session` 过期被浏览器丢掉，桥接续期只读到不能用的 `__client`。
实现：`ax-library-rs/assets/wake_login.py` 清掉快过期的 `__session` 并刷新 suno.com 页面换新；`bridge.rs` 的 `keep_login` 每 20 秒检查，剩不到 5 分钟就续，失败隔 10 分钟再试；`/bridge/renew` 对面板开放（需 X-AX-Panel），面板 `bridgeReady()` 下载前先续。bridge/ 原脚本未改。
验证：用真实登录窗口和隔离数据目录，放入过期凭证，后台 17 秒内自动续好且桥接登录校验通过；面板 Chrome 模拟到期后下载成功、续期失败有提示；面板 29/29，Rust 13/13，三套联动测试通过。真实歌曲下载、关掉登录窗口后由面板自动打开、Premiere 内操作未执行。
下一步：用户装 1.5.13，放着超过 1 小时后下载一首，确认不再提示过期。

### 1.5.12 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.12-Windows（安装包）.zip，内含后台 2.3.0；面板和后台必须一起换。外壳 6，退出 PR 重装，不能热更新。未复制共享盘。
用户已确认 1.5.11 能安装、能下载。按用户要求：官方 Suno 默认下 WAV（苏诺之音多数只给 MP3，默认 MP3；手动改过各自记住）；勾选歌曲自动分类型；风格描述按类型存下来，在「配乐方案」页套用。
实现：`ax-library-rs/src/prompts.rs` 新表 `songs`（id、描述、类型、是否手选），接口 `/songs`、`/songs/drop-prompt`、`/songs/file`；扫描时按文件名里的歌曲编号认出类型。面板桥接下载后改成「歌名 (编号前 8 位).wav」，同名两版不再互相覆盖。桥接的 WAV 是播放器音频转码，不是无损母带。
验证：面板 29/29，Rust 13/13，`python tests/songs-flow.py` 13 项、suno-login-flow、backend-flow 通过，整面板 Chrome 模拟（勾选、改类型、套用、删除、连下两首同名歌）无报错，桥接的 WAV 转换用本机生成的音频实测通过。真实 Suno 歌曲下 WAV、真实风格描述的分类效果、Premiere 内操作未执行。
下一步：用户装 1.5.12，勾选几首真实歌曲看类型准不准、提示词有没有存上，下载一首确认是 WAV，再到「配乐方案」套用。

### 1.5.11 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.11-Windows（安装包）.zip，内含后台 2.2.0；面板和后台必须一起换。外壳 5，退出 PR 重装，不能热更新。未复制共享盘。
按用户要求：Suno 官方登录移到后台「Suno 桥接」页，面板不再有连接步骤，每 5 秒跟一次后台登录状态；去掉「写歌」页，MusicBuddy 卡片移到「歌曲库」页。苏诺之音仍在面板设置里连接。
实现：`ax-library-rs/src/suno.rs` 做 OAuth（回调 127.0.0.1:47399 自动接收）、DPAPI 加密存令牌（suno_auth.bin）、续期，`POST /suno/mcp` 转发到 Suno 官方 MCP，只认 X-AX-Panel / X-AX-Page 头和本机 Host；读 Windows 系统代理。授权页在桥接的登录浏览器里打开，成功后顺手保存下载登录。面板 `lib/suno.js` 只剩 BackendAuth。
验证：面板 29/29，Rust 11/11，backend-flow 通过，`python tests/suno-login-flow.py`（模拟 Suno）18 项通过，整面板 Chrome 模拟无报错，真实 Suno 授权页能打开。真实登录、生成、下载、Premiere 内操作未执行。
用户已实测：安装成功，能下载（当时存成 MP3）。

### 1.5.10 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.10-Windows（安装包）.zip，内含后台 2.1.0；只换后台用 dist/AX曲库后台-2.1.0-Windows.zip（关掉旧后台再解压启动，1.5.9 面板可不重装）。外壳 4，升级面板需退出 PR 重装，不能从 1.5.9 热更新。未复制共享盘。
后台 2.1.0 内嵌 Suno 桥接：exe 自带精简 Python 3.12.10 和原版桥接脚本（未改），释放到 %APPDATA%\AX-Suno-Bridge\bridge-runtime，随后台启动和退出，意外退出最多自动重启 3 次。新增「Suno 桥接」页：状态、登录、验证、自动启动开关、换掉旧桥接。面板只改了提示文字。安装包不再单独带 bridge/，免得两份抢 17832。
验证：面板测试随发版通过，python tests/backend-flow.py 10/10，node tests/browser-local.mjs 通过，Rust 8/8。隔离端口和数据目录实测：自动启动、崩溃重启、随后台退出、沿用和替换旧桥接、端口被占用、登录窗口打开且关后台后保留。「撤掉旧版开机自启」只写了代码，未执行。真实 Suno 登录、真实歌曲下载、没装 Python 的电脑、Premiere 内操作均未执行。
下一步：用户打开新后台，在「Suno 桥接」页点「换成内置桥接」，登录后验证，再从 Premiere 下载一首自己的歌。

### 1.5.9 历史交付
当时推荐 dist/AX-Suno-Premiere-1.5.9-Windows（安装包）.zip，内含未改动的后台 2.0.1。发版更新 manifest 版本，按约定外壳 3，旧面板需退出 PR 重装。未复制共享盘。
修复模型时间码误读、筛选后附加旧情绪词、留白和超界点占曲、整集换曲、后台断线误写离线库、扫描警告缺失。批量铺轨按段回读媒体和起止时间，长曲裁短，短曲尾部留空并提示，裁短与插入分步撤销。若裁短失败，已写入素材可能留在时间线上，按提示检查。
验证：面板 29/29，隔离 EXE 联动套件 10/10（其中 9 项与面板测试重合）。面板目录下 python tests/backend-flow.py 使用临时库和模拟 Premiere，node tests/browser-local.mjs 的 Chrome 局部模拟通过。安装包、CCX、后台 EXE 和热更包比对通过。真实安装、PR、共享盘及在线模型调用未执行。
下一步：用 30 秒测试序列，剧情来源选配乐方案页拐点，填 00:00 温暖、00:08 留白、00:13 反击英雄（各一行），用长音乐验证 0–8 秒和 13–30 秒落轨，留白无声、序列不延长。再测短曲、换曲、改标签及重扫。

### 1.5.8 历史交付
此前推荐 dist/含后台2.0.1/ 的 1.5.8 整合包。dist/ 根目录原 1.5.8 安装包内是旧后台，面板 CCX 相同。单独更新用 dist/AX曲库后台-2.0.1-Windows.zip，手动关闭旧后台后解压启动新 exe，无需重装已装的 1.5.8 面板。
后台 2.0.1 修正 Windows UNC 路径还原，提示扫描漏项、达到曲目上限和模型打标失败。已同步 library/ 的 exe 和 Rust 源码。发版脚本自定义源码目录时用绝对路径。

### 面板 1.5.8 初版
1.5.8 已在 dist/ 本地出包，未复制到共享盘。原始交接提交 b1b1a99。源码目录仍沿用 1.5.7 名称，成品/ 保留旧包。
发版同步了 manifest.json，按项目规则外壳已从 1 升至 2。1.5.7 用户必须退出 Premiere，解压 Windows 安装包重装。仅同外壳版本可热更新。
本次修复匹配后铺轨按钮未启用、切换序列刷新或修改剧本后残留旧匹配、换轨换曲沿用确认。筛选变化清空旧匹配，导入前后检查目标空轨。修正 npm test 引用了缺失测试文件的问题。后台和 bridge/ 未改。

## 这是什么
Premiere Pro 的 UXP 面板（id `com.ax.premiere.suno-native`，最低 PR 25.6，纯 JS），配一个 Rust 写的 Windows 曲库后台。
功能：Suno 生成配乐、歌曲库下载导入、MusicBuddy 网页下载自动导入、按剧本从本地曲库匹配并铺轨。

## 目录
- `ax157/AX Suno 1.5.7/`：面板源码
  - `index.html` + `boot.js`：外壳，启动时在自带版本和热更新版本里选新的
  - `bundle.json`：热更新清单（html / css / modules / main / shell）
  - `app.html`、`style.css`、`panel.js`（主逻辑，单文件）、`lib/*.js`
  - `lib/localLibrary.js` 分类、剧本拆段、匹配；`lib/libraryClient.js` 后台客户端；`lib/premiere.js` 读序列和铺轨；`lib/hot.js` 热更新校验
  - `library/`：后台成品 exe、Python 备用版、说明；`dist-win/`：安装脚本和安装说明；`tests/`
- `ax-library-rs/`：曲库后台 Rust 源码，界面在 `src/ui.html`
- `base/`：1.5.4 原包，打包时从里面取对接说明；`make_bridge_runtime.py` 从里面取桥接脚本
- `release_ax.py`：发版脚本；`成品/`：1.5.7 安装包、热更新包，以及单独的曲库后台包

## 主要链路
- 本地库页：① 粘贴剧本拆段并打情绪标签（后台有可用模型就用，没有用关键词）→ ② 按标签筛选 → ③ 每段只在自己的标签里选歌，选不到才放宽到全库 → 点两次铺轨。
- 后台：`127.0.0.1:17881`，数据在 `%APPDATA%\AX-Suno-Bridge\library.db`。后台离线时面板自己扫描。连接入口在面板「设置」。
- Suno 下载桥接：端口 17832，由曲库后台内嵌并管理（`ax-library-rs/src/bridge.rs`）。运行包 `ax-library-rs/assets/bridge-runtime.zip` 由 `make_bridge_runtime.py` 生成。Suno 改版时可在 exe 旁建 `bridge-override/` 放 4 个脚本临时替换。
- 热更新：设置 → 插件更新 → 检查热更新，选共享文件夹，点两次安装并重载；坏包自动退回自带版本。

## 用户已定的规则
- 热更新和安装方式与「小旺仔导出」一致：`*-hot.zip` + `Install-Windows.cmd`（Adobe UPIA）。
- 本地库流程是先贴剧本，再筛标签，再匹配；后台连接放设置里。
- 用户自己在 Premiere 里测试，不要代测，除非用户要求。
- 界面改版先去 Pinterest 找参考，只借布局和配色。
- 不改 `bridge/` 里的既有脚本；改文件前先备份；中文注释；沿用 `byId` / `on` / `notice`。
- 只报真实运行结果，没跑过的写「未执行」。

## 容易踩的坑
- 分类词表有三份，要同步改：`lib/localLibrary.js`、`library/library_server.py`、`ax-library-rs/src/moods.rs`。英文词按整词匹配（否则 warm 会命中 war）。
- 新增 `lib/*.js` 必须写进 `bundle.json` 的 modules，测试会检查。
- 改了 `manifest.json` 或 `boot.js`：`boot.js` 的 SHELL 和 `bundle.json` 的 shell 一起加一，这一版只能用安装包重装。
- 热更新 zip 必须是仅存储，不能压缩，用脚本打。
- 面板 CSS 不用 flex gap、伪元素、CSS 变量。
- 改 Rust 后要把 `target/release/ax-library.exe` 复制成 `library/AX曲库后台.exe`，并把 `src` 同步到 `library/rust-src/src`。exe 正在运行时会被占用。
- Rust 版和 Python 版后台共用 17881 端口，不要同时开。
- 安装脚本先删旧版本再装新版本；如果安装这一步失败，机器上会暂时没有这个插件。
- `README.md` 和 `base/` 里的对接说明有一部分是旧版内容，与本文冲突时以本文和代码为准。

## 命令（在本目录运行）
```powershell
python release_ax.py 1.5.27 --no-share
```
同步版本号、跑测试，在 `dist/` 出 ccx、热更新包、安装包和单独的曲库后台包。去掉 `--no-share` 会同时复制到 `S:\Editor_Materials\LW\测试`。
```powershell
cd ax-library-rs; cargo build --release
```
必须进到 `ax-library-rs` 里编译，才会用上 `.cargo/config.toml`（把 VC++ 运行库编进 exe）。在别处用 `--manifest-path` 编出来的 exe，在没装运行库的电脑上会打不开。
需要：Python 3、Node.js；改后台另需 Rust。

## 验证情况
- 后台 2.0.1 在 ax-library-rs 执行 cargo test --release 6/6、cargo build --release 通过。独立数据库和端口的 EXE 扫描、标签修改、重扫、匹配和 Chrome 显示通过。整合包面板测试 25/25，双包 EXE 一致，ZIP 校验通过。
- 下一步由用户验证真实共享目录、原有曲库及 Premiere 连接 17881。以上未执行，真实模型调用、超过两万首的扫描及原生窗口未执行。

### 面板初版验证
- 1.5.8 发版测试 25/25 通过，其中 5 项模拟 Premiere 铺轨。安装包内 CCX 比对、ZIP 完整性、热更新仅存储及外壳版本检查通过。
- Chrome 局部模拟通过。在面板源码目录运行 node tests/browser-local.mjs，使用实际 HTML 和局部事件代码检查按钮、换轨换曲撤销确认、改剧本清空。未加载完整 UXP 宿主。
- 本轮未执行真实安装、Premiere 操作、真实后台联调、Rust 测试及下载导入。

### 1.5.7 及更早版本记录
- 已过：面板测试 20/20；Rust 测试 4/4；浏览器模拟里热更新的安装、重载、已是最新、坏包回退；安装脚本的 CCX 校验。
- 较早版本（1.5.5）在真实 Premiere 2026 里确认过：离线索引写入、重启后恢复文件夹授权。
- **未执行**：`Install-Windows.cmd` 完整安装；PR 里的热更新重载；PR 里的新剧本匹配流程和一键铺轨；PR 面板连接 17881 后台；MusicBuddy 真实下载导入。

## 1.5.8 历史待实测清单
1. 退出 PR，运行 `Install-Windows.cmd`，是否出现 `INSTALL_VERIFIED`，菜单里是否只有一个入口。
2. 面板能否正常打开，顶部是否显示 v1.5.8。
3. 设置里能否连上曲库后台，「打开后台页面」是否正常。
4. 粘贴剧本 → 筛标签 → 匹配 → 铺轨，各段是否落在对应时间。
5. 匹配后改剧本、筛选标签或切换同长度序列并刷新，确认旧结果清空。首次确认后换轨、换歌，确认需要重新点两次。
6. 在测试序列中，刷新后给目标空轨加入临时素材，确认铺轨会停止且原素材保留。检查长音乐超过序列结尾时后续各段能否正常铺入。

## 搁置
读取 MusicBuddy 曲库：没有公开接口，要用户登录后查看网页请求才能判断，尚未写代码。
