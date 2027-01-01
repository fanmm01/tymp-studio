# Tymp Studio

> **面向 `.tymp` 纯文本记谱法的现代化跨平台 IDE、移动端离线/联网双模应用与轻量级稳定服务端**

Tymp Studio 将类 TXT 文本记谱规范（详见 [`docs_rule.md`](docs_rule.md)）全面工作站化，采用 **Apache License 2.0** 开源发布（详见 [`LICENSE`](LICENSE) 与 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)），在提供 **绝对八度垂直可视化网格、开源歌声合成（OpenVPI DiffSinger ONNX + 离线三共振峰合成器）、实时多轨试听、智能自动补全、11 种格式一站式转换、纯 C99 SV2 工程导出与 Antigravity AI 辅助编曲** 的同时，严格恪守 **100% 无损文本优先原则**——输入习惯与落盘文件完全符合原有 `.tymp` 文字规范，未修改的文件保存后逐字节一致。

---

## 核心特性

### 1. 绝对八度垂直网格编辑器（Canvas 2D）
- **三视图一键切换（`Ctrl+Shift+O`）**：
  - **八度阶梯视图（`octave-band`，默认）**：按真实八度绝对分层显示（例如小字五组 `O8 c⁵` 恒在小字四组 `O7 c⁴` 上方一格、`O5 c²` 恒在 `O4 c¹` 上方一格），内置 `C4` 中央 C 参考线与斑马纹分层，支持**全局统一八度锁**。
  - **七声音阶轮廓（`diatonic-roll`）**：按音级展开旋律起伏，音符头直接显示简谱数字与升降号。
  - **十二半音轮廓（`chromatic-roll`）**：按 MIDI 半音精确定位，左侧固定槽附带迷你黑白钢琴键刻度。
- **丝滑物理动效与高性能**：音符升降八度时触发 **`120 ms` 弹簧垂直过渡动画**（空闲时自动停止 `rAF`，0% CPU 占用）；行列虚拟滚动，万音符级总谱保持流畅（原生 C 核心 `-daemon` 增量解析约 7–9 ms）。
- **无损源码分屏对照（`Ctrl+\`）**：可随时展开右侧等宽 `.tymp` 原始文本编辑框，与画布光标双向联动。
- **6 套精美主题设计**：内置 3 套深色与 3 套日间主题，支持深浅色一键切换、跟随系统深浅色与 Android 系统状态栏/导航栏联动。
- **节拍指示自动补全与退出守护**：新建、编辑、工具执行与保存时自动依据中途换拍原地补全 `#timestamp:` 节拍指示（零行号偏移，`Ctrl+K` 支持为旧文件补插）；桌面端与 Android 返回键均具备未保存退出提醒弹窗。

### 2. 虚拟空白直达与智能节拍导航
- **任意空白格点击即达**：即使行尾之后全为空格，也可直接点按落光标，**不产生脏状态**；仅在真正键入字符时按需补齐 ASCII 空格。
- **智能拍号缩进**：
  - `Tab`：自动依据当前段拍号（4/4、3/4、6/8、2/2 等）与 `accu` 跳至**下一整拍**。
  - `Shift+Tab`：跳至**下半拍**（可在编辑器工具栏切换为 `Back-Tab` 退回上一整拍）。
  - `Alt + ← / →` 逐拍移动；`Ctrl + ← / →` 逐小节移动。
  - `Backspace`：在 `EDIT` 模式下，若光标与上一拍边界之间全为空格，一键反缩进退回上一整拍。

### 3. `Insert`（`AUX-INS`）机动行与单音歌词插入
- **不覆盖原音符的机动行直写**：按 `Insert` 切换至 `AUX-INS` 模式（画布亮起琥珀色呼吸边框）。在音符列上直接键入 `.` `'` `*` `+` `-` `~`，自动写入最近一条空闲上方机动行（自动避开 `|...|` 跨列指令区间），立刻重算音高并以垂直动画呈现、弹出真实音高变化提示（如 `A4 → A3 (-8va)` 或 `§11 表值不变，已写入 '.'`）及即时发声试听。
- **满行自动插行与 `@lN` 原子重编号**：当上方所有机动行在该列均被占用时，自动在上方插入一行 `||` 对齐空行，并在同一 Undo 事务内将全谱所有受影响的 `@lN` / `@lN^±M` 行号引用同步 `+1`。
- **智能多附加行显示（`Alt+A`）**：支持 `自动折叠 (auto)`、`全部展开 (expanded)`、`紧凑角标 (compact)` 三种模式。
- **联动弹出与块复制**：`AUX-INS` 模式下按 `Backspace` / `Delete` 后进先出弹出最上方机动符号（若为自动新建且已清空的行则自动折叠并恢复 `@lN`）；`Ctrl+C / V` 连同联动机动行一起复制粘贴（`Ctrl+Shift+V` 仅粘贴纯数字）。
- **单音歌词气泡（零核心改动 · Phase A）**：
  - 在 `AUX-INS` 模式下按 `"`、`L` 或直接启中文输入法（在 `EDIT` 模式下按 `Ctrl+L`），或在歌词轨双击音符，即可在音符正下方弹出 `LyricPill` 浮层。
  - 支持 `Enter` 确认、`Space`/`Tab` 跳下一可填词音符（自动跳过休止、和弦续音与括号音）、`Shift+Tab` 上一音、`Shift+Enter` 顺延插入、`Delete` 清空。
  - 精确替换 `[startOffset, endOffset)` 切片，**逐字节保留 `*l|"..."` 外部的 `|mf` 等表情指令**；无歌词行时自动插入 `/*lyrics*/||` 并重编号 `@lN`。
  - **稀疏草稿暂存**：当前方音符尚无歌词而直接跳到后面填词时，默认以虚线胶囊暂存于 `.tympproj.json` 的 `lyricDrafts`（悬停显示与对应音符的贝塞尔配对弧线），补齐前音后自动合并落盘；也可一键切换为 `补 '-' 延音`。

### 4. 现代化 IDE 自动补全（`Ctrl+Space`）
- **和弦补全**：结合当前调号将**顺阶和弦**置顶标注，显示构成音，支持转位后缀（`_6` / `_46` / `_56` / `_34` / `_2`）与 `Alt+P` 即时和弦试听。
- **标记模板补全**：组头一键补全 `&r"..."`、`P(V)&r"..."`、`x~{...}`、`&g"..."`、`@[...]` 等 6 类标记模板。
- **内联吉他指板图**：输入 `{D/xx0232}` 把位时实时渲染 **SVG 六弦指板图**。
- **作用域与指令补全**：支持乐器局部标记遮蔽、`|` 拍号/调号/速度/力度指令、`instruments.h` 中英文模糊检索、以及符合 `7n+{3,4,5,6,8}` 规则的 `@lN^±M` 平行和声补全。

### 5. 三引擎实时试听、开源歌声合成（DiffSinger）与混音台
- **开源歌声合成（Apache-2.0 · OpenVPI DiffSinger ONNX + 离线三共振峰）**：
  - **后端神经网络歌声（`DiffSinger ONNX`）**：通过轻量 Python Worker（[`svs_worker/tymp_svs_worker.py`](svs_worker/tymp_svs_worker.py)）与 Go 生命周期管理（[`internal/svs`](internal/svs/manager.go)，懒加载 + 并发串行锁 + 空闲 120s 自动卸载 + 512 MiB LRU 乐句磁盘缓存），可在桌面端与 `tymp-server` 上按需拉取免费/开源 OpenUtau DiffSinger 声库（内置精选目录 **CHiAKi 千亞紀**、**绮萱 Qixuan**，并支持导入任意本地 OpenUtau DiffSinger `.zip` 声库；**源码仓库与安装包绝不内嵌声库权重**）。
  - **纯前端零下载离线三共振峰歌声（`Formant`）**：基于 WebAudio 三共振峰滤波器（[`FormantVocalSynth.ts`](frontend/src/audio/FormantVocalSynth.ts)），依据歌词与内联 `[读音]` 注释实时映射元音（`a/e/i/o/u/ü`）与揉弦包络，桌面、PWA 与 Android APK 断网开箱即可人声试听。
  - 混音台支持按声部独立选择 `乐器 / 离线人声 / DiffSinger` 引擎与声库，顶栏提供「歌声合成」声库管理器。
- 支持点击顶栏 **`加载SF3`**，流式加载并由浏览器 `CacheStorage` 自动缓存本机 `MS Basic.sf3`（`spessasynth_lib` v4 `WorkletSynthesizer`）。
- 同时内置**零等待 WebAudio 多复音 GM 音色合成器**（钢琴/弦乐/铜管/木管/吉他包络 + 通道 10 打击乐），开箱即响。
- 走带控制支持播放/暂停/停止、区间循环（右键网格设置）、`0.5×–1.5×` 倍速、**`|rit`/`|rall`/`|accel`/`|vi-`/`|vi+`/`|ve`/`|vr`/`|a tempo`/`|。` 连续变速实时演奏与底栏光标实时速度/调号显示**、装饰音（倚音/颤音/波音/回音/琶音/跳音/重音）实时演奏、节拍器、键入即时发声、分轨 `Volume / Pan / Mute / Solo` 混音台、**纯静默 `-87 dB` 微弱 TPDF 保活防丢音**、**停止播放同步移动播放光标与编辑光标**，以及 **AI 补丁 A/B 对比试听**。

### 6. 11 种格式转换 + 纯 C99 SV2 `.svp` 导出核心
- **纯 ISO C99 `.svp` 核心（[`core/tymp2svp.c`](core/tymp2svp.c)）**：零外部依赖，直接生成 **Synthesizer V Studio 2 Pro（`version: 196`）** 工程文件（纯 UTF-8 JSON，无尾部 NUL 字节）：
  - 精确整数 blicks 换算（`705,600,000 / 60 = 11,760,000`，3/5/6/7 连音零浮点误差）。
  - 跨小节 `<Tie>` 自动合并、单音零重叠保护、中英文标点剥离、休止后孤立 `-` 自动替换为 `啊`（可自定义）。
  - `rit. / rall. / accel.` 逐拍插值变速与 `--ref-mid` 标准 MIDI 速度轨对齐。
  - 可选 `--auto-expr` 自动生成全套 **9 维 `cubic` 表现力曲线**（`pitchDelta` / `vibratoEnv` / `loudness` / `tension` / `breathiness` / `voicing` / `gender` / `toneShift` / `mouthOpening`，严格保证 `breathiness >= 0.0`）。
- **SV2 实时桥接推送**：接入 `sv2-realtime-bridge` v2.0，强制**写前二次确认令牌** + Lua 文件名守卫（防写错多开窗口）+ **保留目标轨原声库配置** + 推送后中文多音字提示。
- **全格式导出**：`.svp`、`MusicXML 4.0`、`.mid`（优先 MuseScore 4，缺省自动启用内置纯 Go SMF Type 1 写入器）、`.mscz`（支持分谱 `<Dynamic>` 自动镜像）、五线谱 `.pdf`、**内置 A4 分页矢量简谱 SVG/HTML 与 PDF**、`.wav`、`.mp3`、`.tymp`、`.expanded.tymp`。
- **多格式导入**：`.tymp` / `.txt` / `.musicxml` / `.xml` / `.mxl` / `.mid` / `.mscz` / `.mscx`。

### 7. Antigravity AI 辅助编曲（4 级权限体系 · 真实模型展示 · 专用 `.tymp` Skill）
通过服务端调用宿主机 `agy` CLI（`stream-json` 流式输出）并自动挂载内置 `--mcp` 工具（**`tymp_get_rule`** 内置 `docs_rule.md` 按节/关键词查询、**`tymp_validate`** 纯 C99 预检、**`tymp_patch_lines`** 局部行区间精确补丁含 `expectedOldText` 防错位与 `@lN` 偏移告警、`tymp_get_score_summary`、`tymp_read_region`、`tymp_list_instruments`、`tymp_propose_patch`、`tymp_apply_patch_direct`、`tymp_apply_maintenance`、`tymp_export_artifact`）。
- **专用 `.tymp` 编曲 Skill 与未保存草稿一致**：每轮自动注入精简嵌入式 `.tymp` 语法铁律与编曲护栏（[`internal/ai/arranging_prompt.md`](internal/ai/arranging_prompt.md)，另提供独立可复用 Skill 文档 [`docs/tymp-arranging-skill/SKILL.md`](docs/tymp-arranging-skill/SKILL.md)）；并通过内部环回 `GET /internal/ai/draft`（`X-Tymp-Internal-Token` 鉴权）让沙箱内的 `--mcp` 工具直接读取并修补编辑器当前**未保存草稿**，而非陈旧磁盘文件。
- **真实可用模型与运行时回显**：通过 `GET /api/v1/ai/models` 动态调用宿主机 `agy models`（5 分钟缓存，支持手动刷新 `↻`）列出真实模型 ID 与显示名；默认留空（省略 `--model` 交由 `agy` CLI 真实默认决定）。界面与审计日志 `.tymp-audit.jsonl` 严格区分 **`RequestedModel`（已选择）**、**默认配置（未运行）**、**运行时已确认模型**（仅在 `stream-json` 明确回传时写入 `model` 与 `lastUsedModel`）与**运行时未报告**，绝不将请求模型伪装为实际运行模型。
- **桌面本机 / 云端 `agy` 双源切换与 Plan 方案预览窗**：桌面端默认直连本机 `agy`（无需云端登录与邀请码，仅以检测到本机 `agy` 为前提），也可一键切换使用已登录云端服务器的 `agy`（令牌严格留存 Go 进程内）；服务端通过临时 `session_settings.json` 最小权限白名单放行 `tymp-studio-mcp_tymp` 并自动为内置思考档位后缀的模型省略 `--effort`；生成的 `implementation_plan.md` 等方案文档可直接在内置安全 Markdown 预览窗中打开（支持桌面本机外部打开与一键切至「审批确认」按方案执行）。
- 支持 **审批确认** 与 **全权限直写** 4 档随时切换：

| 级别 | 标识 | 底层 `agy` 参数 | 行为说明 |
|---|---|---|---|
| ① 只读分析 | `plan` (`READ-ONLY`) | `--mode plan --sandbox` | 仅做乐理分析与编曲建议，禁止任何写操作 |
| ② 审批确认（默认） | `patch-review` (`REVIEW`) | `--mode accept-edits --sandbox` | AI 修改写入暂存区，画布绿/琥珀/红虚线 Diff 高亮 + 原版 A / AI 版 B 试听，人工点击接受或拒绝 |
| ③ 工作区自动 | `workspace-auto` (`AUTO-WS`) | `--mode auto --sandbox` | 轮前自动快照 → AI 直写工作区 → 前端热重载并压入 Undo 栈 |
| ④ 全权限无限制 | `host-unrestricted` (`FULL-ACCESS`) | `--mode auto --dangerously-skip-permissions` | 无沙箱直通宿主机；**必须**服务端显式开启 `--allow-ai-full-access` 且在 Web 端完成密码二次提权（带 TTL 过期） |

全权限安全护栏：
- **非环回安全守卫**：绑定非本机地址（如 `0.0.0.0:27865` / `0.0.0.0:27880`）时，强制要求鉴权，且禁止同时开启 `--unsafe-no-auth` 与 `--allow-ai-full-access`（启动即拒绝）。
- **Pre-Turn 自动快照与一键回滚**：每轮 AI 改动前自动留存快照，卡片内一键回滚本轮。
- **进程树急停（Kill Switch）**：随时点击红色「终止 AI」强杀整棵子进程树。
- **全量审计日志**：所有操作与工具调用记录于工作区 `.tymp-audit.jsonl`。
- **独立 `SV2直推` 开关**：默认关闭，防止未经允许自动推送至 SV2。

### 8. 移动端支持（Android APK / iOS 模板 / PWA）与三模式引擎 / 多账号联机
- **共享前端 + 纯 C99 WASM 离线核（`tymp-core.wasm`，`262 KB`）**：在手机 Web Worker 中完整离线运行 AST 解析、`MusicXML 4.0` 导入导出（含 `fflate` 解压 `.mxl`）、`tympTools` 与**字节一致的纯 C99 SV2 `v196` `.svp` 导出**，搭配纯 TS 简谱 SVG 与 SMF MIDI 写入器。
- **多账号登录/注册 + 邀请码解锁 AI**：
  - 服务端开启鉴权后默认开放账号注册（`POST /api/v1/auth/register`，可用 `--disable-register` 关闭；Argon2id 哈希持久化至 `<workspace>/.tymp-users.json`，权限 `0600`，`SafePath` 禁止 API 读取）。
  - **记住账号（30 天免重复登录）**：登录/注册默认勾选 `rememberMe: true`，签发 **30 天滑动续期会话**（剩余 `< 15` 天自动续满 30 天），服务端仅以 **SHA-256 哈希**原子持久化至 `<workspace>/.tymp-sessions.json`（权限 `0600`，`SafePath` 禁止 API 读取，不存明文 Token，不持久化 Tier 4 提权），`tymp-server` 重启后仍保持登录；取消勾选则仅在本次运行内存中保留 24 小时会话，客户端绝不保存明文密码。
  - 每名注册用户拥有**独立隔离工作区** `<workspace>/users/<username>/`、独立 `ai.Orchestrator` 与独立 WebSocket 事件通道，互不可见、互不覆盖；客户端同步 `scopeKey` 也纳入用户名隔离。
  - 普通账号注册后即可正常联机读写与双向同步（**AI 编曲默认锁定**，服务端全部 `/api/v1/ai/*` 写/查询接口强制返回 `403 ai_invite_required`）。
  - 注册时或登录后在 AI 面板 / 节点管理中输入**专用 AI 邀请码（服务端 `--ai-invite-code` / `TYMP_AI_INVITE_CODE` / `aiInviteCode`，与管理员 `--token` 严格隔离）**即可通过 `POST /api/v1/auth/redeem-invite` **一次验证、永久解锁**该账号的 AI 辅助编曲（服务端日后更换 `--ai-invite-code` 不影响已解锁账号；普通账号不可用邀请码换取管理员会话，亦不可提权至 Tier 4 `host-unrestricted`）。
  - 兼容既有管理员 `--password-hash` / 静态 `Bearer <token>` 登录（访问根工作区且默认拥有 AI 权限）。
- **桌面端可选云同步与自适应窗口（`tymp-studio.exe` ↔ `tymp-server`）**：
  - 桌面端启动自动按显示器 DPI 与可用工作区（`RcWork`，排除任务栏）夹紧窗口尺寸并记忆上次宽高/最大化状态，最小支持自由缩放至 `480×360`（兼容 1080p@125%/150%/175%、1366×768、左右分屏 `Win+←/→`）；支持顶栏分级收敛与 `···` 溢出菜单、左右侧栏/底栏/源码分屏拖拽调大小（双击重置）以及 `Ctrl + 滚轮` 原生 WebView2 缩放。
  - 桌面端默认保持纯本地运行（零后台外联请求），完整保留本机 C99 核、MuseScore 4、SF3、SV2 桥接与本地 `agy` AI。
  - 点击桌面端顶栏右侧 **「云同步」** 即可通过内置 Go 同步客户端（[`internal/syncclient`](internal/syncclient/client.go)，绕开 WebView2 CORS/混合内容限制）登录/注册与手机端相同的账号（默认 `https://xingxu-fz.fun`），支持 **整库三路双向同步**、**单谱面按需推/拉**、**云端曲库浏览**、**保存已跟踪谱面自动推送**（绝不静默上传未同步的本地私有文件）、**拉取前自动快照** 与 **三路冲突解决**。
  - 会话令牌仅存放在本机用户配置目录（`cloud_sync.json`，`0600` 权限），`/api/v1/cloud/*` 仅在桌面端私有回环启用（远端服务端一律返回 `404`）。
- **三模式自由切换**：
  - **🟢 在线同步（`Hybrid`，原生 APK 首次启动默认）**：预置并默认选中 **`https://xingxu-fz.fun`**（连不上自动快速回退本地离线 WASM，登录页亦支持一键切离线单机）；本地 WASM 0 ms 即时解析 + `Documents/TympStudio` / OPFS / IndexedDB 持久化 + **按节点与工作区严格隔离的缓存/索引/补传队列** + `If-None-Match: *` 原子仅创建保护 + 单调 `revisionId` 补传确认 + 侧车元数据（歌词草稿/混音）与条件删除（`If-Match`）离线队列 + 三路冲突解决（修改冲突 / 同名新建冲突 / 删改冲突）+ 远端代理 AI / MS4 / SV2。
  - **🌐 远端直连（`Remote Direct`）**：直接读写远程服务器大曲库，支持勾选**本地 WASM 加速解析**（弱网省流量），且兼容 `--core none` 轻量无核服务端（自动回退本地 WASM 乐器目录与原始谱面解析）。
  - **✈️ 离线单机（`Offline`）**：完全脱机创作，内置 `tiantang_78_demo.tymp`（含中途 `|7/8` 拍号切换示例）。
- **触控专有体验**：48 px 手机单行顶栏、`>=44 px` 触控目标、`MobileNotationKeypad` 专有简谱键盘（`1..7` 上滑 `'` / 下滑 `.`、`AUX-INS` 批量附加行盘、自然音阶和弦盘、`|7/8` 改拍号托盘、物理蓝牙键盘接入自动折叠）、双指锚点缩放、单指惯性平移、AndroidKeyStore AES-256-GCM 令牌加密存储与 SAF 原生文件导出。

---

## 轻量命令行服务端（`tymp-server`）与手机连接指南

`tymp-server`（[`cmd/tymp-server`](cmd/tymp-server/main.go)）是专为**承载手机端三种模式远程内容**及未来远程工作区打造的**纯命令行无头（headless）服务端**。它与客户端解耦：

| 产物 | 体积（约） | 内嵌前端 | 适用场景 | 更新节奏 |
|---|---:|---|---|---|
| **`dist/tymp-server(.exe)`** | **~9 MB** | 否（可选 `--web-dir`） | **手机三模式远程后端**、家庭常驻主机、云 VPS / NAS / 树莓派 | **低（长期稳定）** |
| `dist/tymp-studio-server.exe` | ~15 MB | 是 | 单文件开箱即用浏览器 Web 工作站 | 中 |
| `dist/tymp-studio.exe` | ~15.8 MB | 是 | Windows 原生 Wails v2 桌面 IDE | 高（随 UI 迭代） |
| `dist/tymp-studio-android-release.apk` | ~5 MB | 是（含 WASM） | Android 正式签名离线/联网双模 App | 高（随 UI 迭代） |

### API v1 长期稳定性承诺
- 服务端全部接口统一挂载在 `/api/v1/*`，每个响应附带 **`X-Tymp-API-Version: 1`** 响应头，`/api/v1/ping` 返回 `apiVersion`、`minClientApiVersion`、`headless` 与实时能力矩阵 `capabilities`。
- **后续更新中，`tymp-server` 保持相对手机端与桌面端的高稳定性**：`v1` 协议仅做**向后兼容的增量扩展**，不破坏既有路径、鉴权、同步清单与 `If-Match` 409 冲突语义；桌面端与手机端可独立高频迭代，无需每次同步重启或重编服务器。
- 若宿主机装有 `agy` CLI，可用模型列表通过 `agy models` 动态获取，AI 模型更新同样无需重编服务端；如需托管新版 PWA，可通过 `--web-dir ./frontend/dist` 外部目录热替换。

### 两种部署形态（按宿主机环境自动降级）
1. **极简纯同步云端模式（零外部依赖，仅需单个 `tymp-server` 二进制）**：
   - 适用于轻量 Linux VPS / NAS（可显式传 `--core none --disable-ai`）。
   - 完整支持：**多设备乐谱读写、SHA-256 `sync/manifest` 双向同步、`If-Match` 409 乐观锁、`.tympproj.json` 侧车与历史快照、WebSocket 实时通知、SoundFont `.sf3` Range 流式托管**（AST 解析与 `.svp`/MusicXML/MIDI/简谱导出全部由手机本地 WASM 完成）。
2. **完整宿主机增强模式（推荐运行在家里/工作室电脑）**：
   - 自动探测同机可选工具并按需启用：
     - `core/` C99 核心：服务端 AST / `tympTools` / `.svp` / MusicXML 转换
     - `agy` CLI：手机端 AI 编曲代理（默认自动启用；若不想对外开放 AI，传入 **`--disable-ai`** 即可彻底关闭）
     - `MuseScore 4` + `MS Basic.sf3`：`.mscz` / `.pdf` / `.wav` / `.mp3` 导出与音色流式分发
     - `sv2-realtime-bridge v2.0`：Synthesizer V Studio 2 Pro 实时推轨

### 快速运行 `tymp-server`

**1. 生成安全凭证（推荐，避免明文密码留存命令历史）：**
```powershell
# 方式 A：生成 Argon2id 密码哈希（手机配对时输入密码，自动换取 24h 会话 Bearer Token）
.\dist\tymp-server.exe --hash-password "你的强密码"

# 方式 B：生成 256-bit 随机静态 Bearer Token（适合直接写入配对串一键导入）
.\dist\tymp-server.exe --gen-token
```

**2. 启动并一键打印手机配对串（`--print-pair`）：**
```powershell
# 家庭/工作室主机（默认即监听 0.0.0.0:27865，非环回强制鉴权，自动允许 Android/iOS 原生 Origin）
.\dist\tymp-server.exe --workspace D:\Scores `
  --password-hash "argon2id$v=19$..." `
  --public-url https://xingxu-fz.fun --name "默认服务端" --print-pair

# 静态 Token 一键配对（--print-pair 会自动附带 &token=...）
.\dist\tymp-server.exe --listen 0.0.0.0:27865 --workspace D:\Scores `
  --token "tymp_你的随机令牌" `
  --public-url https://xingxu-fz.fun --name "默认服务端" --print-pair

# 纯云端零依赖同步节点（禁用 C 核心探测与 AI 代理；反代时可改为 127.0.0.1:27865）
./tymp-server-linux-amd64 --listen 0.0.0.0:27865 --workspace /srv/tymp-scores \
  --core none --disable-ai --password-hash "$TYMP_PASSWORD_HASH" \
  --public-url https://xingxu-fz.fun --print-pair
```

**3. 使用 JSON 配置文件启动（推荐常驻部署）：**
复制 [`tymp-server.example.json`](tymp-server.example.json) 为 `tymp-server.local.json`（已被 `.gitignore` 忽略），填入 `workspace`、`publicUrl` 与 `passwordHash`（或 `token`）：
```powershell
.\dist\tymp-server.exe --config .\tymp-server.local.json
```
> 优先级：**命令行参数 > JSON 配置文件 > 环境变量**（`TYMP_LISTEN`、`TYMP_WORKSPACE`、`TYMP_PASSWORD_HASH`、`TYMP_API_TOKEN`、`TYMP_AI_INVITE_CODE`、`TYMP_ALLOWED_ORIGINS`、`TYMP_PUBLIC_URL`、`TYMP_NODE_NAME`、`TYMP_CORE_DIR`、`TYMP_WEB_DIR`）。

**4. 明文白名单与 HTTPS 配置：**
- **Release 签名 APK** 通过 `network_security_config.xml` 保持全局默认禁止明文 HTTP（`<base-config cleartextTrafficPermitted="false">`），**仅对本机调试地址（`localhost` / `127.0.0.1` / `10.0.2.2`）与默认服务端 `154.8.155.71` 放行 HTTP 直连**；接入其他公网地址仍需使用 **HTTPS**。
- **方案 ①（推荐）前置 Caddy / Nginx 反向代理**：参考 [`Caddyfile.example`](Caddyfile.example)（默认反代 `127.0.0.1:27880`，托管 `tymp-server` 时改为 `127.0.0.1:27865` 并传 `--listen 127.0.0.1:27865 --secure-cookie`）。
- **方案 ② 直接启用内置 TLS**（配合 `tailscale cert` / `mkcert` / Let's Encrypt 证书，无需反向代理）：
  ```bash
  ./tymp-server-linux-amd64 --listen 0.0.0.0:27865 --workspace /srv/tymp-scores \
    --tls-cert /etc/tymp/fullchain.pem --tls-key /etc/tymp/privkey.pem \
    --password-hash "$TYMP_PASSWORD_HASH" --print-pair
  ```
  > 启用 `--tls-cert` 时会自动开启 `--secure-cookie`，并在内部额外起一个 `127.0.0.1` 随机端口回环仅供本机 `agy --mcp` 回调。
- **方案 ③ 额外托管 PWA 网页**：追加 `--web-dir ./frontend/dist` 即可同时在浏览器打开 PWA，无需重编 `tymp-server`。

### 手机端连接与配对步骤
1. 打开 Android App（或 PWA），点击顶栏的**文件名 / 模式胶囊**（如 `离线`、`直连` 或 `在线同步`），进入 **「运行模式与多节点联网配对」** 弹窗。
2. **添加服务器节点**（二选一）：
   - **一键粘贴配对串**：复制服务端 `--print-pair` 输出的 `tymp://pair?url=https%3A%2F%2F...&name=...`（支持 `tymp://pair?...`、JSON 或裸 URL），点 **「解析」**；若服务端使用密码鉴权，再补填密码即可（密码不会写入配对串）。
   - **手动填写**：填入节点备注名、HTTPS 服务器地址，选择鉴权方式（密码换取 Bearer Token / 静态 Token）。
3. 点击 **「测试并保存节点」**，界面会显示实测往返延迟（ms）及宿主机能力徽标（`MS4` / `SF3` / `AI` / `SV2` / `SVP-C99`）。Token 在 Android/iOS 原生端由 **AndroidKeyStore AES-256-GCM** 加密保存，WebSocket 连接自动通过 `POST /api/v1/auth/ws-ticket` 换取 **30 秒一次性票据**（绝不在 URL 中暴露永久 Token）。
4. 在弹窗顶部切换运行模式：
   - 推荐日常选 **🟢 在线同步（`Hybrid`）**，弱网/地铁离线可照常编辑，恢复网络自动补传 Outbox；若双端同时改了同一首谱，会弹出 **409 三路冲突解决**。
   - 可保存**多个节点**（例如「24h 云端纯同步 VPS」+「家里带 AI/SV2 的台式机」），随时一键切换。

### Linux `systemd` 常驻示例
```ini
[Unit]
Description=Tymp Studio Lightweight Headless Server (API v1)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=tymp
WorkingDirectory=/opt/tymp-server
ExecStart=/opt/tymp-server/tymp-server-linux-amd64 --config /opt/tymp-server/tymp-server.local.json
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

### 验证服务在线
```bash
curl -i https://music.example.com/
# -> {"apiVersion":1,"headless":true,"ping":"/api/v1/ping","service":"tymp-server","version":"1.0.0"}

curl -s https://music.example.com/api/v1/ping
# -> {"apiVersion":1,"authEnabled":true,"authenticated":false,"headless":true,"minClientApiVersion":1,"ok":true,...}
```

---

## 目录结构

```text
tymp-studio/
├── cmd/
│   └── tymp-server/       # 轻量级高稳定命令行无头服务端 (纯 Go, 无前端内嵌, API v1)
├── core/                  # C99 原生解析/转换/SV2/WASM 核心源码与可执行文件
│   ├── tymp2musicXML.c    # MusicXML 4.0 / -json-ast / -daemon 解析核心
│   ├── tymp2svp.h / .c    # 纯 ISO C99 SV2 v196 .svp 生成核心
│   ├── tymp_wasm_api.c    # Emscripten WASM 导出桥接层
│   ├── musicxml2tymp.c    # MusicXML -> .tymp 反向转换
│   ├── tympTools.c        # add-group / remeter / add-accomp / add-harmony
│   └── instruments.h      # 87 个 GM 乐器原型表
├── internal/              # Go 1.27 单体后端
│   ├── ai/                # 4 级权限 Antigravity CLI 编排、快照、急停与审计
│   ├── app/               # Wails 与 HTTP 共用的业务门面
│   ├── audio/             # SoundFont Range/ETag 流式托管
│   ├── auth/              # Argon2id / Bearer Token / 限速 / 二次提权
│   ├── converter/         # 11 格式转换流水线与纯 Go SMF Type 1 写入器
│   ├── engine/            # C 核心 -daemon 守护进程管理
│   ├── jianpu/            # 内置 A4 分页矢量 SVG/PDF 简谱排版引擎
│   ├── mcp/               # 内置 stdio JSON-RPC 2.0 MCP 服务
│   ├── server/            # REST / WebSocket / SPA embed.FS 路由
│   ├── sv2/               # tymp2svp.exe 薄封装 & sv2-realtime-bridge v2.0 客户端
│   └── workspace/         # 路径沙箱、原子写入、.tympproj.json 与历史快照
├── frontend/              # React 18 + TypeScript + Zustand + Canvas 2D + PWA 前端
│   ├── public/wasm/       # 预编译纯 C99 tymp-core.wasm (277 KB) 与加载器
│   ├── src/api/           # 三模式 Backend 路由 (localWasm / hybridSync / remoteDirect)
│   ├── src/canvas/        # OctaveGridEditor.tsx 与触控手势状态机
│   ├── src/editor/        # 无损文本模型、节拍导航、机动行、歌词事务、和弦目录与空格事务（141 项 Vitest 单测）
│   ├── src/export/        # 纯 TS 离线简谱 SVG 与 SMF MIDI 写入器
│   ├── src/storage/       # Capacitor Documents / OPFS / IndexedDB 持久化与同步队列
│   └── src/components/    # TopBar / MobileNotationKeypad / ServerPairModal / AiDrawer 等
├── mobile/                # Capacitor 7 原生壳 (Android + iOS 模板 + 安全/SAF 插件)
├── scripts/               # build_core / build_wasm / build_server_lite / build_android / build_ios_ci / sync_core
├── sample_workspace/      # 示例 .tymp 乐谱
├── dist/                  # 已编译成品（tymp-studio / tymp-studio-server / tymp-server / APK）
├── tymp-server.example.json # 轻量无头服务端配置模板
├── Caddyfile.example      # HTTPS 反向代理示例
└── docs_rule.md           # .tymp 记谱法完整规则参考
```

---

## 快速开始

### 环境依赖（源码编译时）
- **Go** 1.27+（可选 **Wails v2** CLI 用于桌面端打包）
- **Node.js** 20+ 与 **npm**
- **GCC**（支持 `-std=c99`，Windows 下已验证 MinGW-W64 8.1.0）
- **可选运行时增强**：
  - **MuseScore 4**：用于导出 `.mscz`、五线谱 `.pdf`、`.wav`、`.mp3` 与自动加载 `MS Basic.sf3`
  - **Edge / Chrome**：用于无头打印矢量简谱 PDF（无浏览器时仍可导出矢量 SVG/HTML）
  - **Antigravity CLI（`agy`）**：用于 AI 辅助编曲面板
  - **sv2-realtime-bridge v2.0**：用于向在线 Synthesizer V Studio 2 Pro 实时推轨

### 方式一：直接运行已打包成品

**1. 启动原生桌面端（Wails v2）：**
```powershell
.\dist\tymp-studio.exe --workspace .\sample_workspace
```

**2. 启动自托管 Web 工作站（服务器储存）：**
```powershell
.\dist\tymp-studio-server.exe --serve 127.0.0.1:27880 --workspace .\sample_workspace --password 你的密码
```
如需开放远程访问并允许 AI 全权限模式（公网部署请务必前置 Caddy/Nginx HTTPS 并加 `--secure-cookie`，参考 [`Caddyfile.example`](Caddyfile.example)）：
```powershell
.\dist\tymp-studio-server.exe --serve 0.0.0.0:27880 --workspace D:\Scores --password 你的密码 --allow-ai-full-access --secure-cookie
```
启动后浏览器访问 `http://127.0.0.1:27880` 即可使用。

> **提示**：可使用 `--hash-password "你的密码"` 预先生成 Argon2id 哈希，通过 `--password-hash` 或环境变量 `TYMP_PASSWORD_HASH` 传入，避免明文密码出现在命令行历史中。

**3. 独立命令行纯 C99 导出 `.svp`：**
```powershell
.\core\tymp2svp.exe .\sample_workspace\demo_rumei.tymp vocal.svp --vocals-only --auto-expr --lang mandarin --orphan-lyric 啊
```

---

### 方式二：从源码编译与测试

```powershell
# 1. 编译 5 个 C99 核心二进制（输出至 core/）
.\scripts\build_core.ps1

# 2. 运行前端单元测试并构建生产包（输出至 frontend/dist）
cd frontend
npm install
npx vitest run
npm run build
cd ..

# 3. 运行 Go 后端与轻量服务端单元测试
go test ./internal/... ./cmd/... -count=1

# 4. 编译轻量命令行无头服务端（纯 Go CGO_ENABLED=0，支持交叉编译 Linux）
.\scripts\build_server_lite.ps1 -Target host          # dist\tymp-server.exe
.\scripts\build_server_lite.ps1 -Target linux-amd64   # dist\tymp-server-linux-amd64
.\scripts\build_server_lite.ps1 -Target all           # Windows + Linux amd64/arm64

# 5. 编译一体化自托管 Web 服务端（单文件内嵌前端）
go build -tags server -o dist\tymp-studio-server.exe .

# 6. 编译原生桌面端（Wails v2，输出至 build\bin\tymp-studio.exe）
wails build -s -skipbindings -o tymp-studio.exe

# 7. 编译 C99 WASM（可选，已预编译在 frontend/public/wasm/，需 Emscripten emsdk）
.\scripts\build_wasm.ps1

# 8. 编译 Android Debug / 签名 Release APK（需 JDK 21 + Android SDK）
.\scripts\build_android.ps1 -SkipWasm
.\scripts\build_android.ps1 -Release -SkipWasm `
  -KeystorePath "$env:USERPROFILE\.tymp-studio\tymp-studio-release.jks" `
  -KeyAlias tymp-release -KeystorePassword "<口令>" -KeyPassword "<口令>"
```
Linux / macOS 用户可直接使用根目录 [`Makefile`](Makefile)：`make all` / `make server-lite` / `make server-lite-linux` / `make desktop` / `make test`。iOS / iPadOS 在 macOS 上运行 `bash scripts/build_ios_ci.sh`。

> **Windows 测试注记**：MinGW-W64 8.1.0 与 Go 1.27 的 CGo `-race` 检测器运行时 DLL 存在兼容性冲突（`0xc0000139`），Windows 本地请使用 `go test ./internal/... -count=1`。

---

## 常用 CLI 参数

### `tymp-server`（轻量无头服务端，默认监听 `0.0.0.0:27865`）

| 参数 | 环境变量 | 说明 |
|---|---|---|
| `--listen <addr>` | `TYMP_LISTEN` | 监听地址（默认 **`0.0.0.0:27865`**，支持 `127.0.0.1:27865` / `:27865`；非环回强制要求鉴权） |
| `--config <path>` | `TYMP_CONFIG` | JSON 配置文件路径（参考 [`tymp-server.example.json`](tymp-server.example.json)） |
| `--workspace <dir>` | `TYMP_WORKSPACE` | `.tymp` 工作区根目录 |
| `--core <dir>` | `TYMP_CORE_DIR` | 可选 C99 核心目录（填 `none` 进入纯零核心同步模式） |
| `--web-dir <dir>` | `TYMP_WEB_DIR` | 可选外部静态 PWA/Web 目录热挂载（默认空 = 纯 API 无头模式） |
| `--disable-ai` | — | 显式关闭 AI 代理（即使宿主机已安装 `agy`） |
| `--disable-register` | — | 关闭公开账号注册（已注册账号仍可登录；默认开放注册） |
| `--password <str>` / `--password-hash <h>` | `TYMP_PASSWORD` / `TYMP_PASSWORD_HASH` | 管理员登录密码或 Argon2id 哈希 |
| `--token <str>` | `TYMP_API_TOKEN` | 静态 Bearer 令牌，同时作为**多账号 AI 辅助编曲邀请码** |
| `--gen-token` / `--hash-password <pw>` | — | 生成 256-bit 随机令牌 / Argon2id 哈希并退出 |
| `--allowed-origins <list>` | `TYMP_ALLOWED_ORIGINS` | 额外 CORS/WS Origin（默认已合并 `https://localhost,capacitor://localhost`） |
| `--no-default-mobile-origins` | — | 取消默认放行的移动端 Capacitor Origin |
| `--tls-cert <pem>` / `--tls-key <pem>` | — | 可选内置 HTTPS 证书与私钥（自动开启 `--secure-cookie`） |
| `--public-url <url>` / `--name <label>` | `TYMP_PUBLIC_URL` / `TYMP_NODE_NAME` | `--print-pair` 对外基址与节点备注名 |
| `--print-pair` | — | 启动时输出 `tymp://pair?...` 一键配对串（绝不输出明文密码） |
| `--allow-ai-full-access` / `--unsafe-no-auth` | — | 同下（非环回严禁同时开启） |
| `--version` | — | 打印服务端版本与 API 协议版本（`api/v1`）并退出 |

### `tymp-studio` / `tymp-studio-server`（桌面端 & 一体化 Web 端）

| 参数 | 环境变量 | 说明 |
|---|---|---|
| `--serve <addr>` | — | 启动 Web HTTP/WS 服务（默认 `127.0.0.1:27880`，支持 `:27880` / `0.0.0.0:27880`） |
| `--workspace <dir>` | — | `.tymp` 工作区根目录（默认 `./sample_workspace`） |
| `--core <dir>` | — | C 核心二进制目录（默认自动探测 `./core`） |
| `--password <str>` | `TYMP_PASSWORD` | Web 登录密码 |
| `--password-hash <hash>` | `TYMP_PASSWORD_HASH` | 预计算的 Argon2id 密码哈希 |
| `--token <str>` | `TYMP_API_TOKEN` | 静态 Bearer API 令牌 |
| `--hash-password <str>` | — | 输出 Argon2id 哈希并退出 |
| `--allowed-origins <list>` | — | 允许的 WebSocket Origin 白名单（逗号分隔） |
| `--secure-cookie` | — | 为会话 Cookie 启用 `Secure` 标志（HTTPS 下推荐） |
| `--allow-ai-full-access` | — | 允许启用 Tier 4 全权限 AI（仍需应用内密码二次提权） |
| `--unsafe-no-auth` | — | 显式允许非环回无认证绑定（**禁止**与 `--allow-ai-full-access` 同用） |
| `--musescore <path>` | — | 指定 `MuseScore4` 可执行文件路径（默认自动探测） |
| `--soundfont <path>` | — | 指定 `.sf2`/`.sf3` 音色库路径（默认自动探测 `MS Basic.sf3`） |
| `--sv2-bridge <path>` | — | 指定 `sv2-realtime-bridge` v2.0 目录 |
| `--agy <path>` | — | 指定 `agy` CLI 路径 |
| `--mcp` | `TYMP_MCP_TOKEN` | 启动内置 stdio MCP 服务（由 AI 编排器自动调用） |

---

## 常用快捷键

| 快捷键 | 功能 |
|---|---|
| `左键任意空白格` | 虚拟光标直达（不脏化文档，键入时按需补空格） |
| `Ctrl + 单击 / 拖拽` | 离散加选 / 再次点击反选（支持跨行与批量编辑） |
| `Shift + 单击 / 拖拽 / 方向键` | 从锚点创建单行或跨行矩形块选区（`Ctrl+Shift` 追加块选） |
| `Ctrl + A` | 三段渐进全选：当前行 → 当前组 → 当前作品全部展开声部 |
| `Esc` | 优先清空选区；无选区时退出 `AUX-INS` 模式 |
| `Space` / `Shift+Space` | 保留内容并前进 / 整组插列 |
| `Shift+Backspace` | 整组删左列，影响其他声部音符时默认确认 |
| `F5` / `Alt+Space` / `Ctrl+Alt+Space` | 播放 / 暂停。部分系统会拦截 `Alt+Space` |
| `~` / `_` | 还原临时变音 / 延续前音 |
| `Tab` | 跳到下一整拍（`4/4` = 四分音符 4 列；`3/8`·`6/8`·`7/8`·`9/8`·`12/8` = 八分音符 2 列） |
| `Shift + Tab` | 默认跳拍组（二/四/不规则拍 = 2 拍；`3n` 拍 = 3 拍，不规则小节末截齐至小节线；可在工具栏切为半拍或退一拍） |
| `\|7/8`（组头/和弦/组尾/无 `=` 机动行） | 中途改拍号（组头行亦兼容省略 `\|` 的裸 `3/4`；自动同步小节线、标尺徽章、MusicXML、简谱、MIDI 与 `.svp`） |
| `单击歌词条` | 从单击位置起直接逐字内联编辑歌词（支持 IME、实时音词高亮、`*l\|"..."` 行外记号零破坏） |
| `Alt + ← / →` | 逐拍左/右移动（配 `Shift` 扩选） |
| `Ctrl + ← / →` | 逐小节左/右移动（配 `Shift` 扩选） |
| `Backspace / Delete`（`EDIT`） | 有选区时原子批量清为空格；无选区退格在全空白拍内智能退回上一整拍 |
| `Insert` | 切换 `EDIT` 记谱模式 ↔ `AUX-INS` 机动行/歌词插入模式 |
| `. ' * + - ~`（`AUX-INS`） | 向最近空上方机动行写入符号（支持多选区批量施加），满行自动插行并重编号 `@lN` |
| `Backspace / Del`（`AUX-INS`） | 弹出最上方机动符号（支持多选区批量弹出；空自动行自动折叠） |
| `" / L / 中文输入法`（`AUX-INS`） | 在音符下方弹出单音歌词气泡 `LyricPill`（`EDIT` 模式按 `Ctrl+L`） |
| `Alt + ↑ / ↓` | 快捷升/降八度（支持多选区批量升降，自动写入 `'` 或 `.` 并试听新音高） |
| `Ctrl + Space` | 呼出智能自动补全（含 `\|7/8` 等拍号、`Alt+P` 即时试听高亮和弦） |
| `Ctrl + C / X / V` | 连同联动机动行一起复制/剪切/粘贴（支持多行矩形；`Ctrl+Shift+V` 仅粘贴数字） |
| `Ctrl + Shift + O` | 切换 `八度阶梯` / `七声音阶轮廓` / `十二半音轮廓` |
| `Alt + A` | 切换附加行 `自动折叠` / `全部展开` / `紧凑角标` |
| `Ctrl + \` | 打开/关闭 `.tymp` 原始源码分屏对照 |
| `Ctrl + K` | 打开命令面板 |
| `Ctrl + S / Z / Y` | 无损保存 / 原子撤销 / 重做 |

---

## 版本更新日志（Changelog）

### v1.7.5（2027-01-01）

- **新增手机端双层增量更新（APK 二进制差分 + Web OTA 文件级差量）**：
  - **APK 差分补丁（`TYMPDLT1` / `.apkdelta`）**：新增零依赖纯 Java 流式合成器 [`TympDeltaPatcher.java`](mobile/android/app/src/main/java/studio/tymp/mobile/TympDeltaPatcher.java) 与自校验生成工具 [`scripts/build_incremental_patches.py`](scripts/build_incremental_patches.py)，直接基于本机已装 `base.apk`（`sourceDir`）完成基线 SHA-256 核验、低内存流式合成及目标 APK 逐字节 SHA-256 验真（100% 完整保留 APK V2 签名），将 ~40 MB 全量安装包压缩至 ~1.5–2 MB（省流最高 95%+）；若基线不匹配或校验异常则自动无感回退全量下载。
  - **前端热更新文件级差量（`web-ota-delta.zip`）**：扩展 [`WebOtaManager.java`](mobile/android/app/src/main/java/studio/tymp/mobile/WebOtaManager.java)，仅拉取变动/新增文件与 `delta-manifest.json`，复用本地未改动资源并逐文件核验 SHA-256，保留双次启动失败自动回滚看门狗与全量回退机制；服务端 `/api/v1/releases/latest` 同步支持 `apkDeltas` 与 `webBundleDeltas` 清单及 `.apkdelta` 分发。
- **新增手机端与电脑端真后台下载与断点续传**：
  - **Android 前台服务后台下载**：新增 [`TympUpdateDownloadService.java`](mobile/android/app/src/main/java/studio/tymp/mobile/TympUpdateDownloadService.java)（`foregroundServiceType="dataSync"` + 限时 `WakeLock` + 系统通知栏实时进度/取消按钮/下载完成点击通知直达安装，兼容 Android 10–16 后台弹窗限制），关闭更新弹窗、切换应用或息屏均不中断下载；Android `versionCode` 升级至 `24`。
  - **Windows 电脑端独立后台下载与断点续传**：[`internal/desktopupdater`](internal/desktopupdater/updater.go) 新增独立生命周期后台协程（`POST /api/v1/desktop/update/download-start`）、HTTP `Range`/`If-Range` `.part` 断点续传与 `ready.json` 跨重启持久化。
  - **全新非阻塞更新交互**：下载状态上提至全局 Store，弹窗解除下载锁定并支持一键「转入后台下载」；桌面端与移动端顶栏实时展示后台下载进度胶囊与就绪徽标，且下载完成时不打断未保存乐谱编辑。

### v1.7.4（2026-12-31）

- **全新设计 Windows 电脑版专属桌面图标与安装向导视觉**：
  - 彻底替换原 Wails 默认黑白 “W” 占位图标，全新精绘深邃黑曜石-靛青玻璃质感与建筑感 `T` + 极光青八分音符 `♪` 主徽标（[`build/appicon.png`](build/appicon.png)，`1024×1024` 超采样渲染，内嵌微刻五线谱与 `.tymp` 小节线细节）。
  - 为 [`build/windows/icon.ico`](build/windows/icon.ico) 制作 **9 档独立光学精调帧**（`256/128/64/48 px` 全细节主版 + `40/32/24/20/16 px` 独立小尺寸高对比精调版），在 Windows 11 深色任务栏、浅色桌面、窗口标题栏、资源管理器及 `.tymp` 关联文件图标下均保持清晰锐利。
  - 同步为 Windows Inno Setup 安装程序定制配套欢迎侧栏（[`wizard-banner.bmp`](build/windows/installer/wizard-banner.bmp)）与顶部徽标（[`wizard-small.bmp`](build/windows/installer/wizard-small.bmp)）。

### v1.7.3（2026-12-30）

- **新增 Synthesizer V Studio 1 & 2（`.svp`）工程文件导入功能（三端离线/联网全支持）**：
  - 实现 Go（[`internal/converter/svp2tymp.go`](internal/converter/svp2tymp.go)）与 TypeScript（[`frontend/src/import/svpToTymp.ts`](frontend/src/import/svpToTymp.ts)）双端同构 `.svp` 转换引擎（共享 3 套黄金夹具通过 100% 逐字节一致性与 `.tymp → .svp → .tymp` 真核心往返校验），无缝兼容桌面端 Wails、自托管 Web/PWA、混合模式及纯离线 Android 移动端。
  - 自动剥离 UTF-8 BOM 及 Synthesizer V 保存时常见的文件尾随 `\x00` 字节；完整展开 `library[]` + `tracks[].groups[]`（含 `blickOffset` / `pitchOffset` 与 `[blickAbsoluteBegin, blickAbsoluteEnd)` 裁切）；自动识别并跳过 `isInstrumental` / 参考音频伴奏轨、跳过静音音符；精准还原中途多段变拍与变速（含同列连写与密集微幅抽稀）、Krumhansl 自动测调、1/2 拍三连音（`%` / `%%` 含 `_` 延音与 `0` 休止）、超两小节长持音自动拆音续唱（歌词 `-`）、四行标准人声槽位、`br`/`sil`/`sp`/`AP` 呼吸过滤以及自定义音素 `[p:...]` 无损往返。
  - 新增懒加载 **`SvpImportModal`** 预览选轨弹窗（支持多轨勾选、一键「设为主旋律 LV」、工程声明调号与自动测调一键切换、24 大小调与量化/歌词偏好记忆）；接入桌面文件对话框、`Ctrl+K`、PWA `file_handlers` 及 Android `.svp` 外部打开方式（Windows 安装包不抢占系统 `.svp` 双击关联）。
- **修复核心音区规则缺陷：唱名 `8` 严格完全等价于 `1'`**：
  - 修复 `core/tympUtils.c` `octave_lookup` 原先在 §11 查表后再无条件追加 `+7` 步导致的严重跨组偏差——当紧邻前音为 `4`、`5` 或 `6`（`1` 本就与 `1'` 同落高音 `1`）时，`8` 不再错误抬升为 `1''`，现与 `1'` 完全等价；同步统一 `8'`（`=== 1''`）、`8.`（`=== 1`）、`8..`（`=== 1.`）、首音 `8`、机动行八度叠加、`rechain_voice`、`|@[1+]` 固定变音与前端移调/锚点查找，并重编 5 个原生 C99 核心与 `tymp-core.wasm`；Android `versionCode` 升级至 `22`。

### v1.7.2（2026-12-30）

- **热修复：根治 Windows 安装到 `C:\Program Files\Tymp Studio` 后启动失败与安装后启动卡死**：
  - **修复只读安装目录默认工作区权限崩溃**：重构桌面端默认工作区解析（[`internal/desktopwin/workspace_state.go`](internal/desktopwin/workspace_state.go)），优先恢复用户上次选择的工作区（持久化于 `%APPDATA%\TympStudio\workspace_state.json`），其次探测可写开发目录 `sample_workspace`，在已安装环境下自动回落至用户可写的 **`%USERPROFILE%\Documents\Tymp Studio`**（彻底避免尝试在只读 `C:\Program Files\Tymp Studio\` 下创建 `sample_workspace` 导致 `Access is denied` 无声退出）。
  - **修复管理员模式安装完毕启动 WebView2 卡死**：为 Inno Setup `[Run]` 启动项补齐 `runasoriginaluser`（并设置工作目录为 `{userdocs}`），确保「为所有用户安装」完成后自动降权以普通用户身份启动 Tymp Studio；同时在 `main_desktop.go` 中为手动以管理员身份运行的场景自动隔离 `WebviewUserDataPath`（`%LOCALAPPDATA%\TympStudio\WebView2-Admin`），防止提权 WebView2 与普通用户 `EBWebView` 配置死锁。
  - **启动异常可见化**：桌面端启动失败时现弹出原生 Windows 错误提示框并写入 `%LOCALAPPDATA%\TympStudio\startup_error.log`，不再静默退出；Android `versionCode` 升级至 `21`。

### v1.7.1（2026-12-30）

- **新增 Windows 标准安装程序（`tymp-studio-v1.7.1-windows-amd64-setup.exe`）**：
  - 新增基于 Inno Setup 6 的简体中文 / 英文双语现代安装向导（[`build/windows/installer/tymp-studio.iss`](build/windows/installer/tymp-studio.iss) 与 [`scripts/build_windows_installer.ps1`](scripts/build_windows_installer.ps1)），采用 LZMA2 高压缩单文件分发。
  - 默认以当前用户模式安装至 `%LOCALAPPDATA%\Programs\Tymp Studio`（免 UAC 弹窗），同时支持管理员选择「为所有用户安装」；自动记忆旧安装目录与附加选项以实现无缝覆盖升级，并严格保留个人乐谱工作区、设置及已下载声库/模型。
  - 内置桌面与开始菜单快捷方式、控制面板标准卸载项以及可选 **`.tymp` 文件双击关联**（关联后双击电脑任意 `.tymp` 乐谱即可直接用 Tymp Studio 打开编辑）；打包完整涵盖桌面主程序、`tymp-studio-server.exe`、`tymp-server.exe`、`core/*.exe`、`svs_worker/` 与 `audio_worker/`。
- **桌面端全面支持自动检查更新与应用内一键下载安装**：
  - 新增桌面专属 Go 原生更新引擎（[`internal/desktopupdater`](internal/desktopupdater/updater.go) + [`routes_desktop_update.go`](internal/server/routes_desktop_update.go)，仅桌面回环会话可用、远端服务端恒返回 404），彻底绕过 WebView2 CORS 限制并复用与 Android 端一致的 **官方服务器（`https://xingxu-fz.fun`）→ Gitee → GitHub** 静默回退链及 HTTPS 主机白名单 / 防降级 / SSRF 防护。
  - 支持流式实时进度条下载、可中断取消、Windows PE (`MZ`) / ZIP (`PK`) 魔数与 HTML 登录墙拦截、强制 **SHA-256 完整性校验**（不匹配自动清理临时文件），并在启动安装程序前进行**未保存乐谱守护**（若当前有未保存编辑，提供「保存乐谱并立即安装」/「保留当前窗口启动安装」/「在文件夹中显示」），无未保存改动时自动关闭旧进程并在安装完成后重新启动新版。
  - 桌面端启动后每 12 小时静默检查一次更新（可在设置或更新窗一键关闭），顶栏及 `···` 溢出菜单、设置面板、`Ctrl+K` 命令面板与崩溃恢复页（`CrashRecoveryPanel`）均全面接入桌面端检查与修复更新；官方自动更新源同步分发 Windows 安装包 `.exe`（含内嵌 SHA-256）与 Android APK / Web OTA；Android `versionCode` 升级至 `20`。

### v1.7.0（2026-12-29）

- **彻底修复桌面端五线谱（OSMD）与矢量简谱（SVG）预览问题并新增独立大窗预览**：
  - **简谱矢量预览修复**：修复 Flex 列容器缺省 `flex-shrink: 0` 将 A4 页面压扁至 `19 px` 且无法滚动的致命布局缺陷，改为响应式宽度与真实比例自适应（`width="100%"` + 保留 `viewBox`，零右侧裁切），桌面端简谱抽屉默认高度提升至 `300 px`，Go 简谱引擎同步补齐 `.jp-ruby` 与 `.jp-orn` 样式类。
  - **五线谱实时预览修复**：修复底栏内嵌五线谱固定 `minHeight` 撑破底栏并挤出状态栏的溢出问题；桌面 Wails 环境下优先直连本地原生 `/api/v1/export`（不再绕行受限的 WASM Worker）；修正 OSMD 3.0 `.Zoom` 属性缩放、新增并发加载串行队列、支持单声部/智能精简分谱筛选（15 轨交响总谱默认精简人声首屏秒出，保留一键切换全总谱），并在简谱与五线谱标签页均新增 **独立全屏大窗预览（支持 `Esc` 与点击空白收起）**。
- **全新「编曲小工具箱（Arranging Toolkit）」四大工作台（懒加载零首屏负担）**：
  - **提取主唱 / 和声 / 多轨分轨（Stem Separator）**：提供零下载纯端侧 DSP 引擎（Mid-Side + 立体声 RMS HPSS 能量守恒，支持 2 轨 / 主唱+和声+伴奏 3 轨 / 5 轨，三端断网即用）以及桌面端/服务端可选按需开源 ONNX 神经模型引擎（[`internal/audiotools`](internal/audiotools/manager.go) + [`audio_worker/tymp_audio_worker.py`](audio_worker/tymp_audio_worker.py)，复用轻量 Python `onnxruntime` 运行 UVR MDX-Net `Kim_Vocal_2` / `UVR_MDXNET_KARA_2` / `UVR-MDX-NET-Inst_HQ_3`，免装 PyTorch、零仓库/APK 膨胀）。
  - **人声 / 钢琴音频生成 `.tymp` 音符组（Audio-to-Notes）**：内置人声单音 YIN 基频追踪、钢琴复音谐波和提取与和弦识别，并可选调用 Spotify `basic-pitch` ONNX 神经扒谱；提供 Canvas 钢琴卷帘预览与试听，严格遵循 `.tymp` §11 递进八度与上方附加行规范生成音符组（非 C 调 `melody-chords` 自动补 `~` 防双重移调），一键原子插入当前乐谱并支持 `Ctrl+Z` 撤销。
  - **拍号 / 曲速 / 调号自动识别与手动敲击测速（BPM / Meter / Key + Tap Tempo）**：双频段 z-score 自相关 BPM 与拍号识别（区分 `4/4`、`3/4`、`6/8`、`2/4`、`5/4`、`7/8`）、Krumhansl-Schmuckler 24 大小调识别、同步节拍器叠加核验、键盘/触屏手动 Tap Tempo 与重拍定拍号，支持一键写入 `|vb` / `|vbr`（复合 `/8` 拍自动换算附点四分速度 `/ 1.5`）/ 拍号 / 调号至曲首或光标处。
  - **常用编曲小工具（含实时麦克风调音器）**：高精度实时麦克风半音调音器（支持 `A4 = 432–444 Hz` 校准、音分指针、结合当前乐谱调号实时显示首调简谱与哼唱记录、标准基准音发生器）、BPM ↔ Delay / Reverb / LFO 时值换算表，以及 24 调顺阶和弦进行生成器（8 套经典模板、即时试听、支持检测 `chord_follow` 状态无损写入 `chords:` 行并自动联动平移 `@lN` 行号引用）。
- **2 路独立对抗式 Code Review 全量闭环加固**：
  - 发版前完成后端安全/ONNX/并发（15 项 B1–B15）与前端预览/DSP/模态生命周期（14 项 F1–F14）双路独立只读审查并 100% 闭环修复（含 Basic Pitch 三输出通道精确绑定与半窗重叠裁切、WAV 头合法性防 OOM、UTF-8 中文路径兼容、非阻塞进程回收与 `-race` 零竞态、模态键盘/焦点/麦克风轨道防泄漏、`|vbr` 1.5× 速度对齐、`@lN` 与 `|...` 保护、MusicXML DOMParser 自闭合标签/实体过滤及大音频上传重采样预检），实测前端 41 套件 295 用例、Windows & Linux `go test -race` 15 包及无头 Edge CDP 真实 DOM 回归全绿；Android `versionCode` 升级至 `19`。

### v1.6.0（2026-12-25）

- **已备案 HTTPS 域名全链路切换（`https://xingxu-fz.fun`）**：
  - 移动端默认服务端配置、自动更新源与桌面端云同步全面由直连 IP（`http://154.8.155.71:27865`）切换至已备案并启用 Caddy 自动 HTTPS / HTTP/2+3 的 **`https://xingxu-fz.fun`**，旧版配置、记住密码凭据与云同步范围自动无痛迁移并保留 DNS 异常时应急回退通道。
- **核心架构拆分解耦与工作区体验升级**：
  - 将 Go `internal/server/http.go` 拆分为鉴权、文件、SVS、AI、云同步等 6 个高内聚路由模块；抽离 `OctaveGridEditor` 几何布局模块（`gridLayout.ts`）并新增顶部全曲缩略图导航条（`ScoreMinimap`）；非首屏弹窗按需 `React.lazy` 拆包；左侧栏升级为可搜索分层文件夹树、4 套内置编曲模板向导及可视化历史快照时间线与差异对比恢复窗。
- **多语种歌声合成（中/粤/日/英/韩/自动）+ DiffSinger 韵律表现力 + 纯端侧 48 kHz/24-bit WAV 与分轨 Stem 混音导出**：
  - 四端引擎（Web OPFS、Android 原生、桌面 Python/Go 及零下载离线共振峰）全面支持声部级语言切换（普通话 / 粤语 Jyutping `hanzi_jyutping.bin` 51 KB / 日语假名 / 英语 / 韩语 Hangul / 自动识别）；新增气声/张力/性别/辅音速度/颤音深度 5 维表现力控制、滑音/力度曲线、自动 `AP` 换气及 `dur`/`pitch`/`variance` 可选多阶段模型接入。
  - 新增纯端侧离线混音渲染器（`spessasynth_core` `SpessaSynthProcessor` + DiffSinger/共振峰人声 + Schroeder 混响 + `-1.0 dBTP` 限幅器），无需安装 MuseScore 4 即可三端直接导出 `48 kHz / 24-bit` 完整混音 WAV 与多轨分轨 Stem ZIP；混音台同步支持实时混响、`chords:` 和弦轨伴奏试听与 1 小节预备拍。
- **作曲效率工具箱与实时粤语 0243 协音检查**：
  - 新增选区/声部/全曲原子无损移调（支持按半音或目标调、可选联动 `|=Key` 与 `chords:` 和弦轨）、全谱分域查找替换（`Ctrl+F` / `Ctrl+H`）、快速跳小节（`Ctrl+G`）与小节批量复制/插删、WebMIDI 外接键盘 + 屏幕虚拟琴键步进录入（支持 60 ms 多键和弦捕获），以及基于 `hanzi_jyutping.bin` 的实时粤语 0243 倒字/上声下行/入声过长提示（画布标注 + 诊断面板点击跳转）。
- **BYOK 多模型自带 API Key + 乐理自检 MCP (`tymp_audit_score`) + 按块局部 Diff 审批**：
  - 保留 `agy` CLI 之外，支持桌面端与手机/Web 端直连用户自有 API Key（DeepSeek / OpenAI / Google Gemini / Anthropic Claude / 本地 Ollama / 自定义中转，密钥严格留存本地且绝不回显或入日志）；新增 `tymp_audit_score` 乐理自检（音域/超 8 秒无换气/超八度大跳）与按声部/段落分块局部采纳 AI Diff。
- **应用内零依赖实时五线谱（OSMD）+ 简谱双向交互联动**：
  - 五线谱标签页按需懒加载 `opensheetmusicdisplay@3.0.0`（BSD-3-Clause）直接渲染实时 MusicXML 4.0，支持播放光标同步与点击跳回画布；Go 与 TS 简谱矢量引擎同步注入 `data-line` / `data-col` 交互锚点，支持播放实时高亮自动滚动、点击跳回画布、单声部分谱提取与吉他和弦指板图。
- **Android 前端资源 OTA 热更新（~1.5 MB）+ 断点续传 + GitHub Actions CI/CD**：
  - 基于 Capacitor 7 原生 `Bridge.setServerBasePath`（同步持久化 `CapWebViewSettings`）+ SHA-256 强制验签 + Zip-Slip 拦截 + `minNativeVersionCode` 守卫 + 启动连续两次失败自动回滚哨兵，小版本修复无需重下整包 APK；CrashRecoveryPanel 崩溃页亦支持一键恢复内置前端或拉取热修复；APK 下载新增 HTTP `Range` + `If-Range` / `Content-Range` 校验断点续传；仓库新增 `.github/workflows/ci.yml` 与 `release.yml` 自动化验证发版流水线。
- **3 路独立对抗式全量 Code Review 与闭环缺陷加固**：
  - 发版前完成全栈独立只读代码审查并 100% 闭环修复全部 5 项 P0、16 项 P1、18 项 P2 与 2 项 P3 缺陷（含 Android Web OTA 持久化、BYOK SSRF/跨主机密钥隔离、旧 IP 域名作用域无缝迁移、渐进八度无损移调与多键 MIDI 录入、SF3 和弦伴奏、预备拍与离线 DiffSinger 同步等），补齐全套 1 对 1 自动化回归测试（前端 40 套件 279 用例、Go 14 包含 Linux `-race` 零竞态、Android JUnit 12 用例全绿）；Android / iOS `versionCode` 升级至 `18`。

### v1.5.4（2026-12-17）

- **全端客户端侧 DiffSinger 声库部署与离线推理架构（彻底取消服务端声库管理员限制）**：
  - **Android 原生端侧 SVS 引擎（`TympSvsPlugin` + `onnxruntime-android 1.32.0` + `SnakeYAML 2.3`）**：声库直接部署并存储在手机本地私有目录（`filesDir/svs/`），支持在离线、混合、直连任意模式下自由下载预置声库（内置 `hf-mirror.com` 自动回退与 HTTP `307/308` 重定向支持）、粘贴自定义 HTTPS `.zip` 直链下载、调用 Android 原生 SAF 文件选择器流式导入任意本地 OpenUtau DiffSinger `.zip`（支持 UTF-8 / GB18030 / Shift_JIS 文件名、Zip-Slip 拦截与 `StatFs` 空间校验）、取消下载、清空本地 WAV 缓存、90 秒空闲自动卸载与系统低内存回调释放模型；安装完成后**飞行模式亦可 100% 离线神经试唱**。
  - **浏览器 / PWA 端侧 OPFS + 懒加载 Web ONNX**：新增 [webSvsEngine.ts](frontend/src/svs/webSvsEngine.ts)、[opfsVoicebankStore.ts](frontend/src/svs/opfsVoicebankStore.ts) 与 [svsOnnx.worker.ts](frontend/src/svs/svsOnnx.worker.ts)（自研零依赖 ONNX Protobuf 头解析精确还原输入张量维度与类型），将声库与 WAV 缓存存储在浏览器本地 OPFS 并按需懒加载 `/ort-wasm/`（不阻塞首屏、不进入 SW 预缓存、自动从 Android APK 剔除）。
  - **跨端共享 43.7 KB 紧凑汉字拼音词典**：新增 [gen_hanzi_pinyin_bin.py](scripts/gen_hanzi_pinyin_bin.py) 与 [hanzi_pinyin.bin](frontend/public/svs/hanzi_pinyin.bin)（覆盖 `U+4E00..U+9FFF` 全部 20,924 个映射汉字），Android Java 与 Web/PWA 零依赖 O(1) 离线查表并完整支持 `字[读音]` 覆盖。
  - **桌面端对齐与无头服务端精简**：桌面端本地 SVS 同步新增镜像回退、自定义链接下载、取消下载与手动释放进程接口；无头 `tymp-server` 默认不再启用服务端 SVS（显式配置 `--svs-dir` 仍向后兼容），节省云端内存与磁盘。
  - **播放体验优化**：[VocalSynthModal.tsx](frontend/src/components/VocalSynthModal.tsx) 全面解禁离线/普通用户操作并新增「预渲染当前乐谱人声」「释放内存」「链接下载」「取消下载」与可用空间显示；[AudioEngine.ts](frontend/src/audio/AudioEngine.ts) 改为顺序代际可取消乐句渲染队列，停止/拖动光标立即丢弃过期乐句省电省算力；Android / iOS `versionCode` 升级至 `17`（默认 `arm64-v8a` 精简发版）。

### v1.5.3（2026-12-17）

- **修复 C99 核心与 WASM 作品标题/多作品切分回归**：
  - 修复 `v1.5.0` 引入注释剥离后，[tymp2musicXML.c](core/tymp2musicXML.c) 仅读取 `rows[i].head` 导致所有以中文（非 ASCII）、`A–G` 字母、数字或括号开头的乐谱标题（`find_metadata_end` 返回 `0`、正文落入 `rows[i].music`）在 AST、MusicXML、SVP 导出中丢失 `title`/`author` 且多作品 `" by "` 切分失效的问题；改为通过 `row_full_text()` 拼合无注释整行提取首作品与后续作品标题/作者。
  - 统一全仓 Go 测试辅助函数支持 `TYMP_CORE_DIR` 环境变量覆盖，确保 Windows/Linux 下均针对最新编译的 C99 核心执行测试，并新增中文 / `A–G` / 注释前导 / 多作品标题的 Go 与 WASM 双端回归测试。
  - 同步重编 C99 核心与纯 C99 WASM（`tymp-core.wasm`），包含 `v1.5.2` 全部 React `#185` 热修与崩溃隔离级应急更新器；Android / iOS `versionCode` 升级至 `16`。

### v1.5.2（2026-12-17）

- **紧急热修：彻底根治 React Error #185（无限重渲染崩溃）**：
  - 修复 [OctaveGridEditor.tsx](frontend/src/canvas/OctaveGridEditor.tsx) 在 Zustand v5（`useSyncExternalStore`）下使用 `useStudioStore((s) => s.meta.lyricPronunciations ?? [])` 导致打开任何无侧车读音注释乐谱时无限触发重渲染并抛出 `Minified React error #185` 崩溃的致命缺陷；改为复用已订阅的 `meta` 与模块级稳定空数组常量（同步稳定 `lyricDrafts` 引用与 `setLyricEditSession` 浅相等守卫，消除行内歌词打字期间冗余重渲染）。
  - 新增全仓 Zustand 选择器静态不变量扫描与稳定性回归测试 [react185SelectorStability.test.ts](frontend/src/__tests__/react185SelectorStability.test.ts)，并在真实手机视口（`390×844`）生产包冒烟验真通过。
- **新增崩溃隔离级应急更新器（界面崩溃时仍可升级）**：
  - 新增零 Store 依赖的 [CrashRecoveryPanel.tsx](frontend/src/components/CrashRecoveryPanel.tsx) 并接入 `ErrorBoundary`（含内层极简兜底边界）：即使主界面或状态管理发生异常，崩溃恢复页仍自动/手动检测可用修复版、自由切换更新源（官方服务器 / Gitee / GitHub）、支持 Android 原生 APK 下载安装与未知来源权限续装，并常驻 Gitee / GitHub 发布页直达链接与「清缓存并重载」入口。
- **工程卫生**：补齐 [vite-env.d.ts](frontend/src/vite-env.d.ts)（`/// <reference types="vite/client" />`），全面兼容 TypeScript `noUncheckedSideEffectImports` 检查；Android / iOS `versionCode` 升级至 `15`。

### v1.5.1（2026-12-16）

- **全栈独立 Code Review 41 项缺陷闭环修复（2 P0 · 22 P1 · 16 P2 · 1 P3）**：
  - **P0 致命缺陷清零**：
    - 修复窄屏与手机端行内歌词编辑栏给 `<input>` 施加巨额左右 `padding` 导致输入内容被裁切至 0–13px 不可见的故障，重构为外层滚动容器 + 动态首尾 Spacer 居中对齐，且打字不再与画布中心锁互相抢焦点。
    - 封堵 DiffSinger SVS 乐句渲染 OOM 攻击面：Go 侧 `ValidateRenderRequest`（HTTP `400`）与 Python Worker `MAX_PHRASE_FRAMES = 4096` / `MAX_PHRASE_SPAN_SEC = 30s` / `MAX_NOTE_DUR_SEC = 20s` 在加载声库前即拦截极端时值、非法 MIDI 与非有限数。
  - **C99 核心、WASM、连续变速与导出一致性（16 项）**：
    - 修复前端 `tempoMap.ts` 与 Go `pipeline.go` 忽略 C99 真实 `kind: "words"` 渐变速方向事件（`|rit.`/`|rall.`/`|accel.`/`|ve`/`|vr`/`|a tempo`）及 `|ve` 误覆盖 `pre_ramp_qbpm` 导致 `|a tempo` 无法恢复原速的缺陷，并修正反向目标速度与渐变速中延音记号切分。
    - 修复 `|=bm` 被误判为降号调、中途非小节边界转调（如 `|=G`）分裂小节与生成幽灵休止、附加行 `|=bA` 未同步转调 `chords:` 行、文件前导 `//` 注释分裂空作品 0、多行 `/* ... */` 块注释遗漏及 `/* TODO: check lyrics */` 误判为歌词行。
    - 修复 `|arp` 未传播至和弦所有音符、`AudioEngine` / 简谱漏匹配 `arpeggio-up`、`|gp21` 后倚音遇和弦/`_` 延音链错位及 SVP 合并连音顺序颠倒、`|g3++`/`|g3--`/`|g3~` 倚音重升降与还原丢失、`|gliss` 缺 `<glissando type="stop"/>`、裸行 `海[p:h ai]` 含空格注音被误判非歌词、C99/TS/SVP 标点与全角 `－` 延音统一、绝对音名倚音（`|gG`）在简谱漏转首调、`|tr~` 渲染 `tr♮` 与简谱中途转调徽章及 Ruby 行距。
  - **开源歌声合成（SVS）、安全鉴权、外部文件与 SV2 桥接（12 项）**：
    - 修正 CHiAKi（HuggingFace）与 Qixuan（GitHub v2.7.0）预置声库实时可访问下载链接；补齐 Python DiffSinger Worker 真实 OpenUtau 多模块协议支持（`languages` 张量、rank-0/rank-1 与 `int64`/`float32` `depth`/`steps`/`speedup`、`mel_base` `e↔10`、`.emb` 说话人嵌入、`dsdict*.yaml`、`yue:`/`ja:`/`en:` 前缀保留、三音素以上元音核分配、同起音去重、`stdout` 专用协议 fd 隔离与 `HideWindow` 无黑框）。
    - 限制普通用户调用 `/api/v1/svs/cache/clear`（`403`）并对其 `/api/v1/svs/status` 脱敏宿主机路径；完善 SVS 解压原子替换、缓存声库时间戳键、上传体积上限与 CORS `Access-Control-Expose-Headers`（`X-Tymp-SVS-Cache` / `X-Tymp-SVS-Singer` 百分号编码）。
    - 全链路封禁 `@ext/` 外部句柄误入工作区新建/删除/AI 编辑与云同步镜像；修复桌面端「另存为外部 `.tymp`」丢失 `.tympproj.json` 侧车元数据与云同步弹窗误显外部文件推拉按钮。
    - 修复 SV2 桥接超时残留 `req_*.json` 与 30s 锁一致性、`ScanPolyphones` 仅在具备 `Phonemes` 时跳过告警，以及 `<dir>/runtime/` 子目录心跳发现与推送。
  - **前端编辑器、实时试听与移动端体验（11 项）**：
    - 升级 `AudioEngine`：颤音/波音/回音改为按当前调号计算调内上下邻音并正确演奏 `|tr~` 还原颤音、保留装饰音歌词与 Ruby、新增 `|gliss` 阶梯滑音；DiffSinger 升级为按乐句范围逐句回退共振峰、引入播放代际号修复拖拽/循环/实时倍速错位并提供 `clearSvsCache()`。
    - 修复 `<#4>` / `<b7>` / `<3#4>` 前置变音倚音捕获、手机歌词符号条对 `LyricPill` 全量生效及切谱清理残留弹窗、侧车 `lyricPronunciations` 随增删行移位与撤销重做同步、`graceCap`/`keyPop` 点击失焦收起、`Ctrl+/` 注释组头与删除纯注释行及 `RawSplitPane` 第 0 列注释 bug，以及纯离线模式下 SVS 远端操作守卫；Android `versionCode` 升级至 `14`。

### v1.5.0（2026-12-16）

- **开源歌声合成（OpenVPI DiffSinger ONNX + 离线三共振峰）与 Apache-2.0 许可证**：
  - 全仓库统一切换为 **Apache License 2.0**（新增 [`LICENSE`](LICENSE) 与 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)），完整兼容 OpenVPI / DiffSinger / ONNX Runtime 与开放声库生态。
  - 新增轻量无依赖 Python 推理 Worker（[`svs_worker/tymp_svs_worker.py`](svs_worker/tymp_svs_worker.py)）与 Go 生命周期管理（[`internal/svs`](internal/svs/manager.go)），支持桌面端与 `tymp-server`（新增 `--svs-dir` / `--svs-python`）按需下载管理精选开源声库（**CHiAKi 千亞紀**、**绮萱 Qixuan**）或导入本地 OpenUtau DiffSinger `.zip` 声库；具备懒启动、并发-1 锁、120s 空闲自动卸载与 512 MiB LRU 乐句磁盘缓存（针对低内存 VPS 友好）。
  - 新增纯 WebAudio **离线三共振峰人声合成器**（[`FormantVocalSynth.ts`](frontend/src/audio/FormantVocalSynth.ts)），零下载全离线映射拼音/粤拼/内联 `[读音]` 与汉字元音（含 `j/q/x/y+u → ü`）；混音台支持按声部选择 `乐器 / 离线人声 / DiffSinger` 与声库，顶栏新增声库管理弹窗。
- **歌词系统三大革新（2a 视口中心对齐锁 · 2b 手机歌词专用键条与标点对齐 · 2c 读音注释）**：
  - **平滑中心锁定滚动（2a）**：新增 [`lyricScrollSync.ts`](frontend/src/editor/lyricScrollSync.ts)，基于 `(noteColCenterX, textCharCenterX)` 分段线性插值与动态首尾留白 + 双向同步互斥锁，解决歌词密度与音符密度不一致导致的横滑错位，让屏幕中心区域的编辑歌词与上方音符歌词平滑对齐。
  - **手机歌词模式防误触与标点零占格（2b）**：移动端聚焦歌词输入时，上方 `MobileNotationKeypad` 自动切换为紧凑**歌词专用符号条**（`-`、`+`、`，`、`。`、`、`、`？`、`！`、`……`、`[注音]`、`空格`、`‹`、`›`、`⌫`、`✓`、`✕`），同时锁死画布网格数字/变音入口，彻底避免加延音 `-` 误降远端音符；统一 C99 核心、SVP、WASM 与前端分词器，确保独立中英文标点（`，。！？；：、……（）「」《》“”` 等）绝不窃取音符格位。
  - **读音注释 / Ruby 系统（2c）**：支持内联优先语法 `字[读音]`（如 `长[cháng]`、`行[hang2]`、`海[yue:hoi2]`、`褪[p:t u i]`）与 `.tympproj.json` 侧车 `lyricPronunciations`，贯通画布 Ruby 小字显示、`LyricPill`（内置 50 个常见中文多音字一键气泡）、Go/TS 矢量简谱 SVG、DiffSinger SVS 与 SV2 `.svp`/桥接推送。
- **核心语义升级：精准装饰音与代码风格注释**：
  - C99 核心、WASM、MusicXML 4.0、AudioEngine 与画布同步新增零列偏移装饰音指令（`|g3` / `|g32` / `|ga3` / `|gp21` 倚音与后倚音、`|tr` / `|tr+` / `|tr-` 颤音、`|mord` / `|imord` 波音、`|turn` / `|iturn` 回音、`|arp` / `|arpv` 琶音、`|gliss` 滑音、`|stac` / `|ten` / `|acc` / `|marc` 演奏法）；在数字行键入 `<3>` / `<32>` / `<=3>` / `</21>` 自动弹出即时预览胶囊并在闭合 `>` 时**零列偏移原子提升**至上方附加行（自动堆叠附加行并同步递增 `@lN`）。
  - 新增 `//` 单行/行尾注释与 `/* ... */` 块注释（严格保留 `/*lyrics*/` 歌词标识），支持画布注释横幅渲染与 `Ctrl+/` 一键切换注释。
- **四项核心缺陷修复与跨端工作区升级（4a / 4b / 4c / 4d）**：
  - **4a 连续变速实装与底栏实时速度显示**：新增解析微积分分段速度引擎（[`tempoMap.ts`](frontend/src/audio/tempoMap.ts)），让 `|rit`/`|rall`/`|accel`/`|vi-`/`|vi+`/`|ve`/`|vr`/`|a tempo`/`|。`/`|vt` 在 AudioEngine 试听、TS/Go SMF 导出与画布时间轴标尺全面生效，并在底栏实时显示光标处精准速度与变速状态。
  - **4b 中途转调实装与降号调直观写法**：修复中途换调未改变试听音高的问题，新增 C99/WASM/Audio/SMF（`0xFF 0x59`）全程动态调号切换；支持直观降号调写法（`|=bA`、`|=Ab`、`|=bB`、`|=bE`、`|=bD`、`|=bG`、`|=bC` 及 `-A`/`A-`/`♭A` 等），并自动将 `#G` 等同音异名统一规范化；画布左上角新增可点击调号选择器，智能补全与新建乐谱补齐全部 12 大调 / 12 小调。
  - **4c 桌面端原地编辑任意外部 `.tymp` + Android SAF 自定义工作区**：桌面端支持通过 `Ctrl+O`、`Ctrl+Shift+S`、顶栏入口或命令行参数直接**原地打开、编辑并保存电脑任意目录的 `.tymp` 文件**（无需先导入工作区，内置最近外部文件列表与外部文件保护）；Android 端新增基于 SAF（`ACTION_OPEN_DOCUMENT_TREE` + 持久化 URI 权限）的自定义工作区目录功能，支持自由指向手机任意文件夹（`versionCode 13`）。
  - **4d 桌面端 SV2 进程自动探测与桥接协议修复**：新增 Windows/跨平台 SV2 进程及 `~/.sv2-bridge` 目录自动探测、陈旧心跳过滤，并修复 `sv2-realtime-bridge` RPC 致命参数错误（`action: "eval"` → `"eval_lua"` + `params: { code }` + 锁与原子写入），多开实例实时识别与推轨恢复稳定。

### v1.4.4.1（2026-12-16）

- **官方自动检查更新源临时切至服务器直连 IP（`http://154.8.155.71:27865`）**：
  - 因 `xingxu-fz.fun` 正在接受备案审核暂不可访问，官方更新默认入口切换为直连 IP `http://154.8.155.71:27865`（保留失败自动回退 Gitee → GitHub，备案通过后可无缝切回域名）；Android `versionCode` 升级至 `12`。
  - 客户端同步强化下载链接路径规范化校验与域名资产自动重写至 IP 源，「查看发行页」指向可访问的 HTTPS Gitee 对应版本页，确保应用内与浏览器兜底下载均畅通。

### v1.4.4（2026-12-16）

- **全栈安全与多租户隔离加固（51 项独立全量 Code Review 闭环修复）**：
  - **鉴权与凭据隔离**：分离静态管理员 `--token` 与普通用户 AI 邀请码 **`--ai-invite-code`**（`TYMP_AI_INVITE_CODE` / `aiInviteCode`），杜绝邀请码越权换取管理员会话；彻底解耦静态 Bearer 提权与随机 Session 命名空间（拒绝字面量 `"bearer"`/`"local"` 会话）；桌面回环服务对全部 `/api/` 路径强制校验 `X-Tymp-Desktop-Token` 与回环 `Host`；`/api/v1/ai/elevate` 接入 IP 限流且输错返回 `403`（不再误触发桌面云同步自动登出）；全部变更类路由强制 `POST`；同源 `CheckOrigin` 支持自托管 Web 域名。
  - **沙箱、AI 编排与 SV2 安全**：`SafePath` 封禁全部点前缀段（`.agents`、`.tymp-*`、`.git`、`.gemini`）、Windows NTFS 尾随点/空格、保留设备名及冒号 ADS，`SafeFilePath` 阻止根路径逃逸；`agy` MCP 插件配置迁至工作区外按回合隔离的 `0700` 临时目录并绑定回合专属 `InternalToken`，消除并发回合覆写与恶意工作区插件执行风险；`/api/v1/sv2/*` 限制仅桌面/管理员访问并严格校验 `instanceId` 与存活心跳；审计日志脱敏为会话 SHA-256 指纹且设为 `0600`；`/api/v1/releases/latest` 仅对回环反代采信 `X-Forwarded-*` 并支持 `--public-url` 权威基址。
  - **云同步与前端会话安全**：桌面云同步远端删除前强制生成无条件历史快照（`SaveSnapshot`）并全程启用 CAS 防覆盖在途编辑；桌面云 AI 镜像写回后自动更新同步基线避免误报 409；TopBar 全部 3 处退出登录统一走未保存确认与文档卸载（`logoutAccount`），杜绝跨账号泄露乐谱与 AI 对话；服务器弹窗非活动节点测速不再劫持活动服务器；`rollbackTurn` 补齐 `savedSha` 更新、脏状态检查与异步代际守卫。
- **C99 核心、WASM、SV2 与全端导出一致性修复**：
  - 加固 `utf8_len_of` / `is_all_chinese` / `contains_chinese` 的 UTF-8 续字节与 `\0` 边界校验，根除截断歌词堆越界读与 WASM OOB 风险。
  - 统一 `~` 还原记号在非 C 调首音与后续音及 `|@[...]` 固定变音下的调内自然音语义；修复空续组反向覆写开场拍号/速度、跨小节线连音重复演奏、素数括号 32 位 LCM 溢出、极端速度/比例非有限浮点、`{135} _` 柱式和弦全音延音与 `.expanded.tymp` 保留 `_`、SVP `rit.` 在 `6/8 |vbr100 → |4/4` 换拍后的速度跳涨、连续 `|4/4|vs6-4` 双重调制、UTF-8 和弦/歌词列漂移、`=` 内嵌 `%` 子连音全 5 端（AudioEngine / Go+TS SMF / SVP / 简谱）重锚对齐、SMF 超低 BPM 24 位 `uspq` 钳位、Go/TS 简谱奇八分拍跨小节线减时线与 `6/8` 复拍分组、Go 简谱 `displayTempo`/`tempoUnit` 渲染、MSCZ 力度镜像仅限第一谱表首小节且剥离 `<eid>`、SV2 `BuildSafeLua` 单变量复用支持 >200 音符并转义换行符，以及 `-daemon` 全局序列复位。
- **编辑器事务、音频、同步与 Android 更新器打磨**：
  - 修复 `voice` 作用域 `Shift+Space` 碰撞覆写机动符、受保护声部删列附加行未按 `effectiveLineRanges` 对齐、多段删列稀疏歌词草稿列号偏移、`planSafeRippleDeleteLine` 原始列坐标追踪与分离擦除/位移区间、快速连按网格编辑异步 AST 串行队列、多行块粘贴恢复 `auxBelowSlices`、行内/手机文本编辑防记号粘连与裸行支持、多词歌词覆盖边界空格、`AudioEngine` 力度 `workIdx`/`scope`/列序精确匹配、混合模式 `importUpload`/`restoreSnapshot` 绑定上下文防切节点串传、跨谱面 WS AI 事件过滤、连续快速保存延迟回显 SHA 环形去重，以及 Android 更新器 HTTP 回退 `releasePageUrl`、Gitee CDN `.sha256` 重定向白名单、可中断取消下载与切换更新源清空旧包状态。

### v1.4.3（2026-12-16）

- **检查更新默认分发源切换为服务器内部（`https://xingxu-fz.fun` 优先）**：
  - `tymp-server` 新增 `--releases-dir` / `releasesDir` 配置与免鉴权只读端点 `GET /api/v1/releases/latest`、`GET/HEAD /api/v1/releases/download/<file>`（严格路径/扩展名白名单与 `EvalSymlinks` 防穿越，支持断点续传与内嵌 SHA-256）。
  - Android 原生更新插件（`TympAppUpdaterPlugin.java`）与前端更新引擎默认策略升级为 **`server-first`（官方服务器 `https://xingxu-fz.fun` → 静默回退 Gitee → 静默回退 GitHub）**，保留 `server-only` / `gitee-first` / `gitee-only` / `github-only` 切换并平滑迁移旧版默认设置。
- **修复列删除遇多符号体（速度记号/和弦/指令）整次弹回与直接退格纠错受阻**：
  - 整组删列（`Shift+Backspace`）与 `voice` 作用域插/删列遇他行存在 `|vb120`、`|vbr90`、`|vs6-4`、`|s6`、`G7/B`、`[135]` 等多符号体时，不再一票否决整次弹回：受保护记号原地锁定不截断，并从其紧接右侧多余空白吸收等量空格（严格保留 ≥1 分隔空格防粘连），保持同行后续变速、和弦及八度点 `'` 与主旋律逐列对齐。
  - 光标所在单行直接编辑（如输错 `|vbv`、`Cmaj8`、`[136]` 后按 `Backspace`/`Delete`/`Shift+Backspace`，或在 `Cmaj7|Am7` 间插空）直接放行，仅对整组兄弟行与多行矩形块选区施加多符号体连带保护。

### v1.4.2（2026-12-12）

- **修复自动保存误报冲突**：后端写盘广播的文件变更事件早于保存响应返回时，前端现通过 SHA-256 校验并等待在途保存确认，准确区分自身保存与外部修改——自身自动保存不再误报冲突、保存期间继续输入保留最新改动，真正的外部修改仍正常触发冲突保护。
- **应用内更新器四段版本号兼容**：`appUpdater.ts` 新增对四段数字版本号（如 `1.4.x.1`）的正确排序与比较支持，避免将四段补丁号误判为预发布版。

### v1.4.1（2026-12-12）

- 编辑器设置可独立配置空格、退格及其 Shift 组合键，可恢复默认键位。插删列支持当前行、当前声部及整组。首次升级启用新默认值。
- 开启删音联动时，直接换音保留原词。清空普通数字音符后，在同一声部同一列补回音符，原词和相应歌词草稿一起恢复。支持连续清空、逆序补音、临时换为休止或延音。期间可移动光标和保存。插删列、另改歌词或重开文件后不再自动恢复。
- 默认停止编辑 3 秒后保存原谱。可关闭或设为 1、3、5、10、30 秒。混合模式断网时保存在本地并排队。出现冲突时自动写入暂停，手动处理后再继续。
- 数字行新增延音符 `_`，例如 `7 %_65` 仅起音三次。按 `~` 清理音符升降号，保留八度。手机键盘增加延音和插列，修正降号说明。

### v1.4.0（2026-12-12）
- **移动端附加行/任意行自定义键盘编辑与快捷键升级**：
  - 修复手机端触屏无法唤起系统软键盘编辑附加行/指令（导致无法自定义变速等）的 Bug：新增悬浮「自定义文本 / 指令编辑栏」（真实 `inputMode="text"` 唤起 Android/iOS 软键盘、自动识别并原地替换光标处已有 `|...|` 或和弦 token、保留列对齐、附常用指令快捷芯片与触控 `✓`/`✕` 按钮）；同步为 `segPop` / `meterPop` 补齐 `✓`/`✕` 触控按钮，并支持在附加行/组头/组尾/和弦行双击或长按菜单直接唤起键盘编辑。
  - 简谱键盘第一排工具条按 `... [⌫] [⇧⌫] [Del] [⌨] [⌄]` 升级：新增支持长按连发的 **`⇧⌫`（`Shift+Backspace` 退格前移）** 快捷键，并在第一排右起第二位（折叠键盘之左）放置 **`⌨` 唤起系统键盘** 按键（折叠态同样提供「⌨ 键盘」胶囊）。
  - 光标移至附加行时自动切换至专属 `aux_row` 面板（不再误落回数字盘）；**`group` 首行（`group_head`）面板**新增 **`|vs1-2`、`|vs2-1`、`|vs2-3`、`|vs3-2`** 一键快捷及 `|vb…` / `|vbr…` / `|vs…` 自定义编辑入口。
- **全栈速度记号规范升级（`|vb` 向后兼容 + 新增 `|vbr` + 新增 `|vsA-B`）**：
  - 保持 **`|vbX`** 在任意拍号下恒为四分音符速度（`♩ = X`），100% 向后兼容所有存量乐谱。
  - 新增 **`|vbrX`** 拍号联动速度：在 `3/8` 及其倍数拍（`3/8`、`6/8`、`9/8`、`12/8`…）下表示附点四分音符速度（`♩. = X`，等价规范四分 BPM `1.5X`），其余拍号下为四分音符（`♩ = X`）；处于 `|vbr` 模式时，纯换拍无新速度记号将沿用原数字按新拍号单位重解释（如 `6/8 |vbr100` → `|4/4` 转为 `♩ = 100`）。
  - 新增 **`|vsA-B`** 比例变速记号（如 `|vs6-4`、`|vs1-2`、`|vs2-1`、`|vs2-3`、`|vs3-2`、`|vs1.5-1`）：按四分音符时值比换算（`新四分 BPM = 旧四分 BPM × B / A`），使记号前 `A` 拍与后 `B` 拍时长相等；同一无空格连续 `|` 链（如 `|4/4|vs6-4`、`|6/8|vbr100`）统一锚定链首列生效。
  - 贯通 C99 原生核心（Windows / Linux）、WASM、MusicXML 4.0（`<beat-unit-dot/>` + `<sound tempo>` + 往返导入还原 `|vbr`）、SVP v196、SMF MIDI、AudioEngine 试听（BPM 上限放宽至 960）、简谱 SVG、画布标尺/HUD 与 `Ctrl+Space` 智能补全。

### v1.3.3（2026-12-11）
- **Android APK 自动更新检测与应用内下载安装（默认 Gitee 源 → 静默回退 GitHub）**：
  - 新增原生 Android 插件 `TympAppUpdaterPlugin`（支持读取真实安装 `versionName`/`versionCode`、免 CORS HTTPS Release 请求、流式进度条下载、HTTPS 跳转白名单与降级防护、HTML 登录页/非 APK 魔数拦截、SHA-256 完整性校验、`FileProvider` 调起系统安装器以及 Android 8+ `REQUEST_INSTALL_PACKAGES` 权限一键引导与返回自动续装）。
  - 新增前端更新检测引擎 [appUpdater.ts](frontend/src/platform/appUpdater.ts) 与更新弹窗 [AppUpdateModal.tsx](frontend/src/components/AppUpdateModal.tsx)：Android 启动后延迟 2.5 秒静默检测（每 12 小时节流，离线静默不打扰）；默认优先探测 Gitee 源（`fan-yixu/tymp-studio` / `fan-yixu/tymp-studio.git`），不可达或无公开 Release 时自动静默回退 GitHub（`fanmm01/tymp-studio`），并支持在设置与弹窗中手动切换源、查看 Markdown 更新日志、跳过指定版本或一键改用浏览器兜底下载。
  - `scripts/build_android.ps1` 构建签名 APK 时自动伴随输出 `tymp-studio-android-release.apk.sha256`；发布新版时只需在 Gitee（需仓库公开）或 GitHub 创建 `vX.Y.Z` Release 并上传 `.apk`（及可选 `.apk.sha256` 或在说明中写 `SHA-256: <64位哈希>`），旧版 APK 即可自动感知并安全升级。

### v1.3.2（2026-12-11）
- **Android 启动崩溃热修复（Capacitor 7 原生监听句柄兼容）**：
  - 修复在 Android Capacitor 7 原生 WebView 启动时，由于 `window.Capacitor.Plugins.App.addListener(...)` 同步返回 `{ remove }` 句柄而非 `Promise`，导致 `App.tsx` 中前台切回（`appStateChange`）与硬件返回键（`backButton`）监听器直接调用 `.then(...)` 触发 `TypeError: ...addListener(...).then is not a function` 并落入错误边界的问题。
  - 将 `App` / `Network` 原生监听统一收敛至 `mobileBridge.ts` 的 `attachCapListener` 安全适配器（同时兼容同步句柄、异步 `Promise`、提前卸载回收与同步 `remove()`），Android `versionCode` 升级至 `5`（可无缝覆盖安装）。

### v1.3.1（2026-12-10）
- **AI 会话记录持久化、多会话切换与清空管理**：
  - 全端新增基于 `.tympproj.json` 侧车元数据的 **AI 会话持久化机制**（每首乐谱最多保留 30 条独立会话、每会话 120 条消息，自动随桌面本地工作区、云端同步与移动端混合模式持久化同步；重开软件/切谱自动恢复原会话消息、方案卡片与 `agy` CLI `conversationId` 上下文，自动迁移旧版 `conversationId` / `cloudConversationId`）。
  - 桌面端按 **「本机 agy」/「云端 agy」** 独立隔离活动会话，防止不同宿主的 `conversationId` 串号，且支持在历史列表中一键跨源切换回旧会话。
  - `AiDrawer` 顶部新增紧凑 **会话管理栏** 与可折叠 **历史会话抽屉**：支持 **新建空白会话**（新上下文）、**切换历史会话**（含搜索、来源筛选、相对时间、最后模型与摘要预览）、**内联重命名**、**复制 Markdown 记录**、**清空当前会话（重置上下文，防误触二次确认）**、**删除单条会话** 与 **清空全部历史**；同时在 `Ctrl+K` 命令面板中新增快捷命令。
  - 正在后台运行的 AI 回合严格按归属 `sessionId` 路由流式事件，切换查看其他会话或打开其他乐谱时绝不串写消息，并显示「正在运行中 · 查看进度」快速跳转提示。
- **AI 权限展示与 Plan 执行修复**：
  - 每条 AI 回复气泡现显式展示其实际执行权限徽章（`READ-ONLY` / `REVIEW` / `AUTO-WS` / `FULL-ACCESS`），杜绝切换顶部下拉框后误判旧消息执行档位；修复 Plan 方案预览窗「按方案执行」会强制将已选 `workspace-auto` / `host-unrestricted` 降级回 `patch-review` 的问题，并同步更新内置编曲系统提示词（v1.3 全和弦规范与优先使用 `tymp_*` MCP 工具护栏）。

### v1.3.0（2026-12-10）
- **空格键默认行为三档配置 (`spacebarBehavior`)**：
  - 在「编辑器设置」与 `Ctrl+K` 命令面板中新增三档空格键默认行为：`当前行插入空格并右推`（既有默认）、`整组同步右移`（连同组头、和弦、同组全声部与附加行中的 `|vb`/`|sN`/`|7/8` 等指示一并右移 1 列，自动保护指令与和弦词不被劈断，跳过歌词行与自动对齐的 `#timestamp:`）、以及 `控制播放 / 暂停`（此时 `Shift+Space` 切换为插入空格，歌词/弹窗输入区内仍正常打空格）。
- **全栈丰富和弦种类与 `/Bass` 斜杠低音支持**：
  - C99 核心（`tympImpl.h` / `tympUtils.c` / `tymp2musicXML.c`）与 WASM 同步升级为结构化权威和弦解析器，支持 **60+ 常用与进阶和弦品质**（强力 `5`、`sus2/sus4/sus2sus4`、`add2/add4/add9/madd9/add11/add#11`、`6/m6/6/9/m6/9`、`mM7/mmaj7`、`aug7/7#5`、`augmaj7/maj7#5`、`7sus4/7sus2/7b5/maj7b5`、`9/maj9/m9/mM9/9sus4/maj7#11/11/m11/m11b5/13/maj13/m13/13sus4/7b13`、变化属和弦 `7b9/7#9/7b9b5/7b9#5/7#9b5/7#9#5/7alt` 等），并将 `dim7`/`o7` 升级为标准全减七和弦（`diminished-seventh`, `0,3,6,9`），同时保持 `maj`=增三、`min`=减三、`min7`/`m7b5`/`ø7`=半减七的存量谱兼容。
  - 新增 **斜杠低音 `/Bass`**（如 `C/E`、`Am7/G`、`D/F#`、`C6/9/G`），支持 `|=K` 首调同步移调、MusicXML 4.0 `<harmony>` + `<degree>` + `<bass>` 精确输出与 `&r"..."` 织体置底消解。
  - 抽离前端唯一和弦引擎 [chordCatalog.ts](frontend/src/editor/chordCatalog.ts)，同步升级 `Ctrl+Space` 智能补全（含 `/Bass` 补全与真实音高试听）、左侧分类和弦词库与低音选择器、移动端扩展和弦后缀盘与 [docs_rule.md](docs_rule.md) §7 规范。
- **云端 AI `--effort` 纵深加固、版本号统一与 Linux 无头 MuseScore 4 优化**：
  - 前端 `studioStore` 与桌面云端代理 `syncclient` 对带思考强度后缀的模型彻底不发送 `effort`；统一全栈版本号为 `1.3.0` 并在 `tymp-server` 启动日志与 `/api/v1/ping` 透出；`pipeline.go` 在 Linux 无头环境优先通过 `xvfb-run -a` 驱动 MuseScore 4.7.8（已在 `154.8.155.71` 实测 `.pdf`/`.mscz`/`.mp3` 通过）。

### v1.2.0（2026-12-10）
- **Antigravity CLI (`agy 1.5`) 协议升级与 MCP 白名单**：
  - 适配 `agy 1.5+` `--input-format stream-json --output-format stream-json` NDJSON 协议（`event: init | step_update | result`），改用工作区插件 `.agents/plugins/tymp-studio-mcp/{plugin.json, mcp_config.json}` 与最小权限 `session_settings.json` 精确放行 `mcp(tymp-studio-mcp_tymp/*)`。
  - 带固定思考档位后缀的模型（如 `gemini-4-neon-xhigh`、`claude-sonnet-5-5-high`）自动省略 `--effort` 防止参数冲突，并在前端灰显思考档位下拉；展开 `call_mcp_tool` 为具体 MCP 工具名并透传工具报错，彻底杜绝静默空白气泡。
- **桌面端本机 / 云端 `agy` 双源切换 & 安全 Plan 方案预览窗**：
  - 桌面端新增「本机 agy / 云端 agy」切换（本机免登录/免邀请码，仅以检测到本地 `agy` 为前提；云端通过 Go 回环代理与按需 WebSocket 桥接保持令牌零泄漏，补丁审批/回滚双端落盘）。
  - 服务端按不透明 `artifactId` 白名单安全捕获 `brain/<convId>/*.md`（严格防目录穿越、跨账号隔离与 512 KiB 上限），全端内置零依赖安全 `MarkdownView` 与 `PlanArtifactModal`（支持复制、桌面本机外部打开与一键切至「审批确认」按方案执行）。
- **未保存退出警告与认证加固**：
  - 桌面端（Wails `beforeClose` 钩子 + 自动还原最小化窗口）与 Android 返回键均增加未保存退出三选弹窗（取消 / 放弃并退出 / 保存并退出）。
  - 桌面端（OS 凭据存储 / DPAPI）与移动端新增可选「记住密码」，并完善会话过期自动退出假登录、保护未保存草稿自动恢复。
- **播放、音频与节拍指示体验升级**：
  - 修复 `|vb` 速度记号在经过中途换拍后失效的跨层 Bug（C99 核心、WASM、AudioEngine、SMF、MusicXML、SVP 与 HUD 全栈同步）。
  - 修复 `/*lyrics*/` 歌词行输入连字符 `-` 后触发误判清空的恶性 Bug（`lyric_row_has_text`）。
  - 新增纯静默区间 `-87 dB` 微弱 TPDF 保活抖动（防声卡/蓝牙休眠丢音，默认开启）与「停止播放时同步将播放光标与编辑光标移至停止位置」（默认开启，两段式停止归零）。
  - 新增 `#timestamp:` 节拍指示自动补全（新建模板、编辑、工具执行与保存时原地按中途换拍重绘，零行号偏移、排除歌词行宽度；`Ctrl+K` 支持为旧文件补插并重编号 `@lN`）。
- **远端服务器增强**：在 Linux 无头 `tymp-server` 上支持自动探测与无头运行 MuseScore 4（含 Linux C99 核心与 `MS Basic.sf3` 音色库托管）。

### v1.1.0（2026-12-09 ~ 2026-12-10）
- **连音与记谱规则增强**：
  - 优化三连音与多连音视觉弧线/比例排布；确立单 `%` 最多 8 音序、双 `%%` 最多 4 音序的严格连音组截断规范；修复首调变音显示（如附加行 `-` 正确呈现 `♭6`）。
  - 改变默认后缀输入逻辑：始终优先写入附加行，绝不溢写至音符右侧；满行时按需新增下附加行或追加上附加行（并预留多上附加行扩展接口）。
  - 彻底将专属下附加行与歌词行解耦，旧有文件打开编辑时按需自动补下附加行。
- **编辑器高效操作**：
  - 新增 `Shift+Backspace` 退格前移（删除并使后续前移，同步前移裸附加符并锁定保护 `|vb` / `|sN` 指令段）。
  - 新增设置项「删音联动清除从属附加行与歌词」（默认开启，自动保留速度/力度/换拍等非单音指令）。
  - 新增音符持续长度浅色延音条显示，并确立单音最长延音 2 个完整小节上限。
  - 支持多个 `|` 开头记号无空格连续并排书写（如 `|4/4|=C|vb120`）。

### v1.0.0（2026-12-08 ~ 2026-12-09）
- **核心工作站发布**：推出基于 Wails v2 + React 18 + Canvas 2D + C99 解析核的跨平台 `.tymp` 文本记谱 IDE，涵盖绝对八度三视图、`Insert` 机动行插入、`LyricPill` 歌词气泡、智能补全（含吉他指板图）、双引擎试听与混音台、11 种格式导出、纯 C99 `tymp2svp.c` v196 与 SV2 实时推轨桥接、以及 4 级权限 Antigravity AI 编曲。
- **移动端混合架构与轻量无头服务端**：编译纯 C99 `tymp-core.wasm`（262 KB）并打包 Capacitor 7 正式签名 Android APK / iOS 模板 / PWA，提供在线同步（Hybrid）、远端直连（Remote）与离线单机（Offline）三模式；推出轻量高稳定无头 `tymp-server`（API v1，默认监听 `0.0.0.0:27865`，预置默认服务器 `154.8.155.71:27865`）。
- **多账号、桌面云同步、主题与审查加固**：完成 16 项同步与安全审查加固（节点/工作区隔离、原子仅创建、单调补传确认、离线侧车/删改队列、PWA 完整预缓存）；新增多账号注册/登录、30 天记住账号、独立用户工作区与永久 AI 邀请码解锁；新增桌面端可选原生 Go 云同步、6 套日夜间主题与小分辨率 DPI 自适应窗口（最小 `480×360`）。

---

## 开源许可证（License）

本项目采用 **[Apache License 2.0](LICENSE)** 开源协议发布。第三方组件与可选按需拉取的开源声库归属声明见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

---

## 同步上游解析核心

若上游仓库 `d:\Datastruct\luoguc` 的基础规则或 C 解析源码有更新，可运行：
```powershell
.\scripts\sync_core.ps1
```
随后重新执行 `.\scripts\build_core.ps1` 即可，不会改动上游仓库。
