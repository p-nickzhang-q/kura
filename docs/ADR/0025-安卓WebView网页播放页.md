# ADR 0025 — 安卓播放页改用 WebView 加载电脑端 embed 网页播放器

- 状态: 已放弃（被 ADR 0026 取代；主人反馈 WebView 播放不可行，已回退到原生播放页 + libVLC 内核）
- 日期: 2026-12-22
- 前情: [ADR 0012](0012-手机局域网播放.md)（局域网播放）、[ADR 0013](0013-浏览器按需转码.md)（网页 MSE fMP4）、
  [ADR 0014](0014-局域网播放进度.md)（进度）、[ADR 0015](0015-直连H264重封装缓冲.md)（网页 copy）、
  [ADR 0016](0016-安卓App_HLS按需转码.md)（安卓 HLS）、[ADR 0017](0017-播放源智能选择与自动回退.md)（安卓选源/回退）、
  [ADR 0023](0023-安卓HLS分段缩短与缓冲回看.md)（HLS 2s）、
  [ADR 0024](0024-安卓流式转码progressive-fMP4.md)（安卓 progressive fMP4，原生无 MSE 缓冲内跳）

## 背景

ADR 0024 把安卓原生播放器从「等整段 HLS 分片」推进到 `/transcode?start=` 的 progressive fMP4，
但 Media3 `FragmentedMp4Extractor` 对 ffmpeg 输出无 `sidx/mehd` 的 fMP4 只能按 `SeekMap.Unseekable`
处理：**任何跳转都要重建 `/transcode` 会话**，没有网页 MSE 的「缓冲内瞬时跳转」。

真机反馈对比（主协调者此前记录）：
- 原生原画直连：起播 2.55s / +10 1.34s / 远距 1.72s；
- 原生 HLS 2s：起播 1.08s / +10 0.525s / 远距 1.84s；
- 原生 progressive：起播 1.26s / +10 1.51s / 远距 1.37s；
- 网页 MSE：在已缓冲范围内跳转基本瞬时（ADR 0024 的 headless Chrome 对照为改 `currentTime` 约 179ms），
  且边转边播、首字节即开始填充 MSE。

主人此前否决的是「整个安卓 App 改成 WebView 套壳」。本次明确选择的是**只把播放页换成 WebView**，
加载电脑端现有网页播放器（MSE + `/transcode` fMP4，与网页端同引擎）；列表、详情、设置仍保持原生 Compose。

## 决策

### 1. 服务端只扩展现有播放页的 embed 入口，不新增接口/引擎

- 现有 `GET /?token=...` 播放页新增**可选** query：`embed=1&item=<key>&file=<id>&start=<秒>&autoplay=1`。
  - `embed=1` 才激活 embed 模式：只显示全视口播放器区域（隐藏列表、详情元信息、筛选、非播放区），
    提供返回/退出按钮；普通浏览器不带 `embed=1` 时所有原页面行为不变。
  - 启动时校验参数：`item` 必填且长度有限；`file` 若给必须是正整数；`start` 若给必须是非负有限秒数
    （最多 3 位小数）；`autoplay` 只接受 `1`/`0`/缺省。非法时页面用 `textContent` 给出可读错误，
    不拼 HTML/属性。已有条目的文案/错误仍用 `textContent`/既有 escape，不新增 XSS 面。
  - 按 `item` 调现有 `/api/item`，按 `file` 定位文件；缺省优先条目 `resume` 指向的文件，其次首个文件；
    `start` 缺省按文件可续播进度/条目 resume，最后回退 0；随后**调用现有 `playFile`**，
    因此直连、`mode=copy` 重封装、`/transcode` 全转码与网页完全同一条路径、同 MSE 预读/背压/seek 重建。
  - `autoplay=1`（默认）自动开始；`autoplay=0` 加载/定位后暂停。已有 5 秒节流/暂停/拖动去抖/结束/
    `pagehide`/`visibilitychange` 进度保存、已看口径、手势、倍速、拖动预览、±10 合并、播放信息面板全部保留。
  - `/api/capabilities` 新增布尔字段 `embedPlayer: true`（向后兼容；旧端缺字段）。
    不新增路由、不改 `/video` / `/transcode` / `/hls` / `/playback` 协议，MSE 仍只存在于现有网页播放器；
    不复制网页播放器到安卓，不把 token 拼进标题/日志/错误。
- 受控 JS 桥 `window.KuraAndroid`（仅 Android WebView 注入）：
  - 方法仅 `ready()`、`exit()`、`setOrientation("landscape"|"portrait")`、
    `event(type, value)`（type 白名单 `ready/playing/first_frame/seek`，value 有限非负数）、
    `error(code)`（code 白名单 `params/item/network/media/file`）。
  - 页面检测桥不存在时保持网页原行为（Fullscreen API / `screen.orientation.lock` / 浏览器返回）；
    检测到桥时 embed 横屏/退出交给原生处理，不依赖 WebView 中可能失败的 `requestFullscreen`/
    `screen.orientation.lock`；`#fs-btn` 在桥宿主下隐藏，横屏按钮调用桥，Android 返回键可先退出横屏。
  - 页面在 `pagehide`/`visibilitychange` 之外提供宿主受控调用 `__kuraHostPause` / `__kuraHostLeave`
    （取消待提交 seek、flush 进度 beacon、暂停；离开时停止转码/中止流），应对 WebView 生命周期事件差异。
  - 桥只做退出/横屏/就绪/受限诊断事件，不接受 URL、脚本、任意命令或 token；Android 侧再次做参数白名单
    与原 URL 同源校验。

### 2. Android 播放页替换，原生列表/详情/设置保留

- 新增 `WebPlayerActivity`：全屏、深色、edge-to-edge、沉浸式系统栏、屏幕常亮，硬件加速 WebView。
  - 仅加载当前配置 `baseUrl` 同源页面；禁 file/content 访问、禁缩放、禁混合内容、禁弹窗、
    `setMediaPlaybackRequiresUserGesture(false)` 仅用于局域网受信 Kura 页面自动播放。
  - 外链/异常导航拦截并给安全提示（不显示 URL/token）；同源以外的 http/https 资源请求也被拦截。
  - 桥方法只在 WebView 当前 URL 与配置同源时生效；错误/日志不输出完整 URL/token。
  - `onPause`/`onStop` 调页面 `__kuraHostPause` 并 `webView.onPause()`；销毁前调 `__kuraHostLeave`、
    释放桥/WebView；进度经页面既有 `POST /playback` / `sendBeacon` 保存。
  - 返回键：先退出横屏/全屏（通知页面同步按钮状态），否则关闭播放页回原生详情；
    旧端普通网页模式下优先 WebView 历史返回，再关闭。
- 原生详情 `DetailScreen` 不再创建/启动 `PlayerController`/`PlayerStage` 内嵌播放器：
  顶部保留封面/播放入口占位（点击、主按钮「继续/从头/重新播放」、文件行播放全部打开 WebView 播放页）；
  详情字段、多文件、文件进度、续播、复制直链、更新/设置保持原生不变。
- 通过 Activity Result 返回详情后，`DetailState` 稍候从服务端重新拉取 `/api/item` 并同步已看/续播/文件进度
  与列表卡片（等待页面 beacon 落库，不丢刚产生的进度）。
- 保留现有原生 ExoPlayer / `PlayerStage` / `PlayerController` / `PlaybackSource` / `ProgressivePlayback` /
  HLS 2s / 自动选源回退代码，作为降级与调试对照；详情页不并行运行原生 ExoPlayer。

### 3. 旧端兼容与有界降级

- 能力判定（纯函数）：`/api/capabilities.embedPlayer === true` 才走 embed；字段缺失/false/能力请求失败
  都视为旧端/未知 -> **在 WebView 中加载现有普通网页 `/?token=...#item=<key>`**，让用户至少能手动播放；
  页面上的原生悬浮条提供「返回详情」「原生播放器」，不会白屏死等桥。
- 新端 embed 页面：15 秒未收到 `KuraAndroid.ready()`、主框架加载错误/HTTP≥400/渲染进程退出、
  或页面桥报告参数/条目/媒体错误时，显示可读错误面板（重试加载网页播放器 / 改用原生播放器 /
  外部播放器打开直链 / 返回详情）。用户也可在旧端悬浮条选「原生播放器」。
- 原生降级屏复用现有 `PlayerController` + `PlayerStage`（同一套选源/自动回退/HLS/progressive/进度逻辑），
  提供返回按钮；同一时刻只运行 WebView 或原生 ExoPlayer 之一。
- 旧版 ADR 0016–0024 的历史决策文本原样保留，不修改旧 ADR 结论。

### 4. 诊断与安全

- 仅 `BuildConfig.DEBUG` 的 `KuraPerf` logcat 记录 `WEB_PAGE_START/FINISH`、`WEB_LOAD`、
  `WEB_READY/TIMEOUT`、`WEB_PLAYING/FIRST_FRAME/SEEK`、`WEB_PAGE_ERROR`、
  `WEB_LOAD_ERROR/HTTP_ERROR`、`WEB_NAV_BLOCKED/RESOURCE_BLOCKED`、`WEB_ORIENTATION` 等；
  事件参数只有白名单枚举/数字位置，不记录 URL、token、文件名或页面字符串。Release 不输出。
- 所有错误文案为可读中文分类，不回显 URL/token；桥与同源校验均有纯 Kotlin 单测。

## 验证（本次执行与限制）

- 服务端/core：更新 `packages/core/tests/lan.test.ts` 覆盖 capabilities `embedPlayer`、
  embed CSS/HTML/桥/宿主暂停钩子、embed 参数校验（非法 item/file/start/autoplay）。
- Android JVM：新增 `WebPlayerLogicTest` 覆盖旧端回退决策、embed/legacy URL 构造与百分号编码、
  `start` 钳制/缺省、同源校验（含 `javascript:`/`file:`/`intent:`/跨端口/host）、
  桥方向/事件/错误白名单、错误文案不含 URL/token/密钥。
- 本地 headless Chrome（临时库 + 合成 H.264 yuv420p/yuv444p 素材 + 127.0.0.1 临时 LAN 服务）：
  - 普通页面：列表/详情仍正常，body 不带 embed 类、embed 退出按钮隐藏；
  - 注入 `window.KuraAndroid` stub 的 embed 页面：列表/详情/筛选隐藏、播放器铺满视口，
    自动按 `file/start=5` 起播，桥收到 `ready`、`first_frame/progress` 与 `setOrientation(landscape/portrait)`，
    退出按钮调用 `exit` 且 `POST /playback` 落进度（5.x 秒）；
  - 转码文件 `start=12`：走 `/transcode`（MSE 自动转码），+10 后桥收到 `seek`，退出保存进度；
  - 无桥页面：仍可加载/播放（保持网页原 Fullscreen API 路径）；
  - 非法 `file=abc` 显示可读错误并调用桥 `error("params")`；恶意 `item=<img onerror>` 不执行、
    错误区不产生 HTML 元素；页面文本不含 token。
  - 旧端普通网页 `#item=<key>` 即上述普通页面路径，可手动打开播放。
- 未验证：**真机 WebView 实测待手机重新连接**（自动播放策略、MSE 缓冲内跳转手感、横竖屏/沉浸式、
  系统返回与页面桥时序、`onStop`/`onPause` 进度落库、旧版电脑端 App 回退、真实 Wi-Fi/HEVC 10-bit 素材）。

## 后果

- 得：安卓播放页与网页端共用同一 MSE/progressive 引擎，缓冲内跳转直接复用网页体验，且不维护第二套
  流式播放协议；原生列表/详情/设置不受 WebView 影响；旧端与失败场景仍可手动/原生降级。
- 失：Android 播放页依赖系统 WebView 与局域网 HTTP 页面；多一层 JS 桥与 Activity 生命周期协调；
  旧端只能打开普通网页手动播放或切原生播放器；WebView 真机性能/兼容仍需实测。
- 与旧 ADR 的关系：这是对 ADR 0024「不引入 WebView/MSE」的**限定性修订**（仅安卓播放页，
  且 MSE 仍只在电脑端已有网页播放器里；原生 ExoPlayer 代码与回退保留）。ADR 0012/0013/0014/0015/0016/0017/
  0018/0019/0021/0022/0023 的鉴权、端口、进度口径、MSE/HLS 路由与边界不变；ADR 0020 硬编/诊断不变。

## 何时重新评估

- 真机 WebView 仍明显慢于原生或出现解码/自动播放/横屏系统问题、或需要离线/后台画中画 → 再评估原生播放器
  与 WebView 的分工或改进桥；不要重新把整个 App 改成 WebView 套壳。
- 若 WebView 对旧端/弱机兼容成本过高 → 可把 embed 页降级为旧版普通网页 + 原生 ExoPlayer 双路径，
  但仍不复制网页 MSE 引擎到原生。


## 后续（ADR 0026，2026-12-23）：已放弃

主人真机试用了 WebView 播放页后反馈**不可行**（WebView 内 MSE/自动播放/横屏与进度生命周期体验不如原生），
要求撤销 WebView、改回原生播放页（最终采用 **libVLC** 播放内核，见
[ADR 0026](0026-安卓播放内核改用libVLC.md)）。实现上已完整撤销本 ADR 的客户端 WebView 播放页/播放入口改造，
以及服务端 `embed=1` 页面与 `window.KuraAndroid` 桥（`embedPlayer` 字段一并移除），
`packages/core/src/lan.ts` 回到普通网页播放器；列表/详情/设置与播放页重新全部原生。
本文的决策与实测记录作为历史保留，不再代表当前实现；当前播放内核、选源/回退、seek 与缓存见
[ADR 0026](0026-安卓播放内核改用libVLC.md)。
