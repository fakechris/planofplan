# macOS 发布 checklist：签名、公证与安装（源自 Orbital 的五次事故）

> 来源：INV-1250。Orbital 侧只读 `zqiren/Orbital` 钉定提交
> `bc206f7a43eac411a76bdc1fe8981165234e8111`（GPL-3.0-or-later，**只引事实与行号，不复制代码**）；
> 我方侧以 main `cfded00` 为准：`scripts/build-menubar.sh`、`macos/PlanofplanMenuBar/Sources/PlanofplanMenuBar/main.swift`。
> Bun 签名口径取自 Bun 官方指南《Codesign a single-file JavaScript executable on macOS》
> （`bun.com/guides/runtime/codesign-macos-executable`，2026-12-31 读取）。
>
> **现状一句话**：我方今天是**本机签名、本机安装**——自签证书、无 hardened runtime、无公证、无分发包。
> 本清单给 M6（INV-207 / INV-208）第一次做 Developer ID 签名 + 公证 + 分发包时逐项勾验；
> 之后每次改打包脚本，复验 §3 的"每次必验"。

## 0. 怎么用

- 每条检查项写成**可执行的命令或可判定的条件**，并注明它防的是哪次事故、对我方是否适用。
- 首次签名构建的勾验记录贴在当次 PR / 工单里，引用本文件的条目编号（①–⑤）。
- 清单里的 Apple 要求（公证三件套：Developer ID、hardened runtime、安全时间戳）在 M6 实施时以
  `man codesign`、`xcrun notarytool --help` 当时的输出为准。

## 1. 现状与差距（main `cfded00`）

| 环节 | 现状 | 差距 |
| --- | --- | --- |
| 签名身份 | 默认 `Lumen Local Codesign`，自签证书；拒绝 ad-hoc（`build-menubar.sh:7`、`:46-56`，理由是 Full Disk Access 的 TCC 授权要绑定稳定身份） | 不是 Developer ID，无法公证 |
| 签名参数 | `--force --sign <id> --identifier … --timestamp=none`，先签 `Contents/MacOS/planofplan-daemon` 再签 `.app`（`:94-101`） | 无 `--options runtime`、无 `--entitlements`、无安全时间戳——公证三项都不满足 |
| 签名时机 | 全部资产拷完之后才签（`:80-92` 拷贝，`:94` 签名） | 顺序正确，但没有"签完不得再写"的守卫 |
| 拷贝 | `cp` / `cp -R`（`:80-92`）；`web/` 下没有符号链接（实测 0 个） | 今天无影响；一旦 Resources 里有框架就会踩 ④ |
| 验证 | `codesign --verify --deep --strict`，装前装后各一次（`:102`、`:122`） | 没有 `spctl` 评估，没有"从分发包拖装"的验收 |
| 分发 | `mv` 到 `/Applications`（`:117-121`），launchd 先 bootout 再 bootstrap（`:104-129`） | 没有 DMG / zip，没有公证与装订 |
| 守护进程 | LaunchAgent plist 只写 `ProgramArguments`、`RunAtLoad`、`KeepAlive`（`main.swift:1216-1225`） | 没有 `ProcessType`；daemon 与 menubar 都没有 App Nap / 睡眠相关处理 |

**装好的 app 实测**（2026-12-31，§5 的命令，只读）：`Identifier=local.planofplan.menubar`，
`Authority=Lumen Local Codesign`，`TeamIdentifier=not set`，无 entitlements；
`spctl --assess --type execute` 的结果是 **rejected**（`origin=Lumen Local Codesign`）——它能在这台机器上
跑，是因为它在本机构建、没有隔离 xattr，并且用户已手动授予 Full Disk Access。换一台机器、或者经
下载 / AirDrop 带上隔离 xattr，Gatekeeper 就会拦下。bundle 内符号链接 0 个；plist 里只有
`RunAtLoad` 与 `KeepAlive`。

## 2. 五条教训 → 检查项

### ① 公证会解开归档，逐个验签；JIT 需要 `allow-jit`

**原始事故**（Orbital `CLAUDE.md:445-460`）：Orbital 把浏览器载荷放在 `browsers.tar.gz` 里，原意之一
是不让 hardened-runtime 签名器碰 Chromium 的 JIT；但 Apple 的公证服务会解开 tar.gz，校验里面每一个
二进制——补丁过的 Chromium 破坏了 Google 的签名，内部又都没有 hardened runtime 和安全时间戳，于是每次
公证都是 Invalid（44 个 issue，全在 `browsers.tar.gz` 下）。修法（2026-08-08）：Developer ID 构建先解开
归档，给每个游离的 Mach-O 签名，按 deepest-first 封嵌套 bundle（helper `.app` → framework → 主 `.app`），
带与其余部分一致的宽松 entitlements（V8 需要 `allow-jit`），验证后重新打包。另一条：bundle 的主可执行
文件不能当作裸文件签（codesign 会把它当成给外层 bundle 签名，去校验尚未签名的子组件）。改完之后必须
用**手动触发的 CI 构建**确认到达 `status: Accepted`，且装好的 app 里浏览器自动化还能启动。

**对我方的检查项**：

- [ ] **签任何会执行 JavaScript 的二进制时带 Bun 官方指南的 entitlements**，"for the JavaScript engine
  to work correctly"：`com.apple.security.cs.allow-jit`、`allow-unsigned-executable-memory`、
  `disable-executable-page-protection`、`allow-dyld-environment-variables`、`disable-library-validation`，
  五个键均为 `true`。指南要求 Bun ≥ 1.2.4；我方打包脚本已要求 ≥ 1.4.2（`build-menubar.sh:58-67`）。
  **适用：是**——`Contents/MacOS/planofplan-daemon` 就是 `bun build --compile` 出来的单文件可执行
  （`:76`），Orbital 的 bundled `node` 驱动就是它的同类。
- [ ] **签名顺序由内向外**：先签 bundle 内每一个可执行文件与内嵌 helper（今天是 daemon，M6 若加
  helper / XPC 同理），最后签 `.app` 本身。现有脚本已经是这个顺序（`:94` → `:98`）；M6 改脚本时不许
  把顺序改回去，也不许对 bundle 的主可执行文件"当作裸文件"单独处理后再签外层。
- [ ] **若 M6 的分发包里有归档（tar / zip / 嵌套 dmg）**：公证前解开、逐个签、deepest-first 封、再打包。
  **适用：目前否**——我方 bundle 没有归档载荷（`Contents/web` 是静态文件）。只在引入归档时触发。
- [ ] **公证通过后做一次"功能仍在"的验收**，不只是看 `Accepted`：对 Orbital 是浏览器自动化能启动；
  对我方是——**装好的 app 里 daemon 能起、`planofplan tokens` 能跑完一次刷新**。Orbital 的 v0.6.6
  事故（见 ②）正是"签名通过了、运行时崩"。

### ② 只验 CI 构建的安装器，不验本地构建

**原始事故**（Orbital `CLAUDE.md:224-237`，他们称之为 CARDINAL RULE）：本地开发构建是 ad-hoc 签名、
没有 hardened runtime；CI 发布构建是 Developer ID + hardened runtime + 公证——是**另一个二进制**，运行时
约束不同。v0.6.6 的浏览器回归就是这样漏出去的：hardened-runtime 签名剥掉了 bundled `node` 驱动的 JIT
（没有 `allow-jit` entitlement → V8 `SIGTRAP`），而本地构建没有 hardened，**每一次本地构建都看不见**。
规则：每一个被冒烟、交给用户或附到 release 的安装器，都必须是 CI 流水线产出的那个，从那次运行下载；
复现不了用户环境就去拉 CI 安装器，不要相信本地那个。

**对我方的检查项**：

- [ ] **本地构建只用于开发；签名 / 公证后的包只认 CI 产物。** 冒烟测试、发给用户、挂到 release 的
  `.app` / `.dmg` / `.zip` 必须来自 CI（或将来等价的、与本地环境隔离的签名机）的那一次运行，按 run
  下载，记录 run id 与产物 sha256。**适用：是**——我方今天只有本地构建（`build-menubar.sh` 在开发机
  上签、装），M6 一旦引入 Developer ID 签名，本地与 CI 的产物就分叉了。
- [ ] **CI 里用带 hardened runtime 的参数签**（`--options runtime` + ① 的 entitlements），本地构建要么
  用同一套参数、要么在产物名和日志里明确标出"未 hardened，不可分发"。两种产物的差别要写进脚本注释，
  不要只存在于某个人的记忆里。
- [ ] **hardened 产物必须真跑一次 JIT 路径**：daemon 冷启动 + 一次用量刷新（会执行应用里大段 JS）。
  只检查"进程起来了"不算——`SIGTRAP` 发生在 V8 真正开始执行时。

### ③ 拷完资产再签名；Sequoia 拖装会静默跳过

**原始事故**（Orbital `CLAUDE.md:461`）：PyInstaller 在 BUNDLE 步骤就给 `.app` 做了 ad-hoc 签名，而拷
SPA / 图标进 `Contents/Resources/` 的步骤在那之后——新文件不在 `_CodeSignature/CodeResources` 里，seal
坏了（`codesign --verify` 报 "a sealed resource is missing or invalid"）。在 macOS Sequoia 及以后，
从 DMG **拖装到 `/Applications`** 时 Finder 会校验 seal，哈希不匹配的条目被跳过，表现是
"The operation can't be completed because some items had to be skipped."；而从别处（如 `~/Desktop`）
启动 app 一切正常，所以本地怎么试都发现不了。修法：资产拷完之后、做 DMG 之前，重新签名。

**对我方的检查项**：

- [ ] **签名是打包脚本里最后一个写 bundle 的步骤。** 现有脚本满足（`:92` 最后一次拷贝，`:94-101` 签名）；
  加一条守卫：签名之后到 `mv` 之前，任何对 `$STAGED_APP` 的写操作都算缺陷（代码评审项）。
  **适用：是。**
- [ ] **验收必须包含"从分发包拖装到 `/Applications`"**，并确认系统没有弹
  "some items had to be skipped"。今天我方的安装是 `mv`（`:121`），不经 Finder，所以永远碰不到这个错；
  M6 做了 DMG 之后它就会出现。**适用：M6 做分发包时是。**
- [ ] **不要用"从桌面能启动"当作分发包没问题的证据**——Orbital 就是这样被误导的。

### ④ 用 `ditto`，不用 `cp -r`；处理隔离 xattr

**原始事故**（Orbital `CLAUDE.md:462-464`）：bundle 里有约 2,500 个符号链接（dyld framework 的版本链接，
如 `Current -> A`），`cp -r` 会把它们解引用成真拷贝，DMG 体积几乎翻倍（587 MB staging → 247 MB DMG，
用 `ditto` 则是 274 MB → 122 MB）。另一条：`com.apple.quarantine` xattr 应剥掉（`xattr -cr`）以免
Gatekeeper 反复提示；`com.apple.provenance` 是 Sequoia 上内核给每个新建二进制加的受限 xattr，用户态
剥不掉，而且**不是**拖装失败的原因（seal 坏了才是）。bundle 是 ad-hoc 签名时首次启动会被 Gatekeeper
拦，需要右键 → 打开，或者上 Developer ID + 公证。

**对我方的检查项**：

- [ ] **staging `.app` 一律用 `ditto`**（`ditto src.app dst.app`），不新增 `cp -r` 的用法。现有脚本用
  `mv`（`:121`）与 `cp` 单文件（`:80-84`），`cp -R` 只用于 `web/`（`:92`，实测 0 个符号链接）。
  **适用：现在是"防守"，M6 一旦 bundle 里出现 framework / 版本链接就是"必须"。**
- [ ] **分发前 `xattr -cr <staged app>`**，并在干净账户的首次启动确认没有 Gatekeeper 提示。
  剥不掉的 `com.apple.provenance` 不用管。
- [ ] **分发产物用 Developer ID + 公证**，不把"右键 → 打开"写进发布说明。我方脚本已经拒绝 ad-hoc
  签名（`:46-50`），方向一致。

### ⑤ App Nap：没有窗口的进程会被限流

**原始做法**（Orbital `CLAUDE.md:355-356` 把"App Nap 抑制代码存在"列为发布检查项；实现在
`agent_os/platform/macos/provider.py:114-140`）：App Nap 会积极限流没有可见窗口的 app——定时器被推迟、
网络 I/O 降优先级、CPU 优先级降低；Orbital 在 `setup()`（`:67`）里调
`NSProcessInfo.processInfo().beginActivityWithOptions_reason_(0x00FFFFFF, …)`，标志是
`NSActivityUserInitiatedAllowingIdleSystemSleep`（"do not throttle"），`teardown()`（`:75`、`:142-151`）
里结束。注意这个标志**允许系统闲置睡眠**——它只防限流，不防睡眠。调研笔记里写的"IOPMAssertion 阻止
系统睡眠"在钉定提交里找不到对应代码，本清单按实际代码记。

**对我方的检查项**：

- [ ] **实测 daemon 是否被限流，不要假设。** 我方 daemon 由 launchd 以 LaunchAgent 方式启动，不是
  NSApplication，App Nap 对它是否适用没有验证过。M5（INV-195）验收时量一下：轮询间隔的实际抖动、
  长时间空闲后的首次刷新延迟。若被限流，手段是 plist 的 `ProcessType`（今天的 plist 没有这个键，
  `main.swift:1216-1225`），而不是照搬 Orbital 的 AppKit 调用。
- [ ] **menubar app 在有活动期间声明"正在做事"**（Swift 的 `ProcessInfo.beginActivity`，用
  `.userInitiatedAllowingIdleSystemSleep` 一类的"允许闲置睡眠"标志），活动结束后配对 `endActivity`。
  **适用：是**——它同样没有可见窗口，却负责常驻探测与重启 daemon。
- [ ] **不要上 `IOPMAssertion` 阻止系统睡眠**，除非出现"用户合盖 / 闲置导致刷新中断"的真实问题；
  一个观察工具不该阻止用户的机器睡眠。

## 3. 我方的发布序列（M6 实施时照此）

```
1. 编译        swift build；bun build --compile（Bun ≥ 1.4.2，build-menubar.sh:58-76）
2. 组装        mkdir 骨架 → ditto 拷贝全部资产（web、Resources、Info.plist 改写、port）
               ——此后不得再写入
3. 签名        由内向外：daemon（带 ① 的 entitlements）→ 内嵌 helper → .app
               Developer ID；--options runtime；--timestamp（安全时间戳，不是 none）
4. 验证        codesign --verify --deep --strict --verbose=2 <app>
               codesign -d --entitlements - --xml <app>   （确认五个键在）
               spctl --assess --type execute -vv <app>（CI 产物：应显示 accepted / notarized）
5. 公证        ditto -c -k --keepParent <app> <app>.zip
               xcrun notarytool submit <app>.zip --keychain-profile <profile> --wait
               xcrun stapler staple <app>
6. 分发包      需要时 hdiutil 做 DMG；staging 用 ditto
7. 安装验收    从分发包拖装到 /Applications（干净账户）：没有 "items had to be skipped"、
               没有 Gatekeeper 提示；xattr -cr 在分发前做
8. 运行验收    装好的 app：daemon 起来、一次用量刷新跑完（JIT 真被执行）、menubar 常驻探测正常
9. 产物纪律    只认 CI 产物：记录 run id 与 sha256；本地产物标"不可分发"
```

**每次必验**（改打包脚本后）：3 的参数与顺序、4 的全部、7 的拖装、8 的运行验收。
**一次性**（首次 Developer ID 构建）：全部九步，加 ⑤ 的限流实测。

## 4. 不照搬的

- **ad-hoc 签名 + "右键打开"的发布说明**：我方已拒绝 ad-hoc（`:46-50`，TCC 授权要稳定），目标是根本
  不出现 Gatekeeper 提示。
- **归档里的浏览器载荷及其签名脚本**：没有这个形态；只保留"有归档就要解开逐个签"的规则。
- **AppKit 的 App Nap 调用**：我方 daemon 是 Bun 进程，不链接 AppKit；用 launchd 的 `ProcessType`
  与 Swift 侧的 `ProcessInfo` 活动声明对应。
- **Orbital 文档里自相矛盾的地方**：`CLAUDE.md:436-439`、`:369` 写着"代码签名与公证尚未配置、只有
  占位"，而 `:224-237`、`:445-460` 描述的 CI 发布构建已经是 Developer ID + hardened + 公证。以带事故
  与修法的后两处为准，前两处视为过期段落。

## 5. 核验命令（只读）

```sh
# 现状：装好的 app 用的是什么签名
codesign -dvvv /Applications/planofplan.app 2>&1 | grep -E "Authority|TeamIdentifier|flags|Timestamp|Runtime"
codesign -d --entitlements - --xml /Applications/planofplan.app   # 今天为空
spctl --assess --type execute -vv /Applications/planofplan.app
# bundle 里有没有符号链接（有则 ④ 生效）
find /Applications/planofplan.app -type l | wc -l
# plist 的资源调度键（今天没有 ProcessType）
/usr/libexec/PlistBuddy -c Print ~/Library/LaunchAgents/local.planofplan.daemon.plist | grep -E "ProcessType|KeepAlive|RunAtLoad"
```
