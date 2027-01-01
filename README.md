# planofplan

本机的多 coding agent 洞察中枢：从 Claude Code / Codex / Kimi / GLM 等 agent 的本地 session 里做**内容抽取 → 用户动机洞察 → agent 行为跟踪 → commit 到动机的归因**。

归因链：`用户消息（动机） → session（意图载体） → tool calls（行为） → file touches（触及面） → commit（结果）`。

两条产品线：**额度与消耗**（多 plan 配额 dashboard + macOS menubar，形态参考 CodexBar，架构参考 onWatch）是入口和钩子；**工作谱系**（session → 需求 → commit 的归因链）是主线。session 索引层设计参照 Obelisk 研究（[`docs/obelisk-session-research.md`](docs/obelisk-session-research.md)）。

**当前版本：[v0.1.6](https://github.com/fakechris/planofplan/releases/tag/v0.1.6)**（2026-11-30，移除重复参考线，仅保留跨周期结论）

| 里程碑 | 内容 | 状态 |
|---|---|---|
| M1 额度监控与多 Plan 配额底座 | 11 个订阅 adapter、多时间窗轮询、本地日志 token 聚合 + LiteLLM 价格快照、浏览器 Cookie 读取 | ✅ 已交付 |
| M2 工作谱系与会话多源索引 | 14 家 agent 本地会话解析、行级水位增量扫描、文件监听 + SSE、星标/墓碑、消息级 FTS | ✅ 已交付 |
| M3 需求抽取与 Commit 归因 | 仓库识别、文件触碰 × commit 启发式归因、commit trailer 声明通道、谱系周报 | ✅ 已交付 |
| M4 只读 MCP 与 Agent 状态面 | 15 个只读 MCP 工具、`/api/agent-status` 实时状态、任务简报与交接包 | ✅ 已交付 |
| M5 macOS 菜单栏与常驻守护 | Swift menubar app、launchd 自愈守护（默认关闭） | ✅ 已交付 |
| M6 便携单二进制打包 | daemon 用 `bun build --compile` 内嵌进 app（连同 `web/` 静态资源），launchd 直接指向 bundle 内二进制，运行时不依赖 Bun 与仓库路径 | ✅ 已实现（app 仍需本机自签名构建，release 不附二进制） |

session 索引只读 agent 原生日志（L0 不可变），索引库可随时删除重建。设计见 [`docs/work-graph-design.md`](docs/work-graph-design.md)。

界面按 **Lumen Design System** 实现：Atelier 浅色与 Vault 深色双主题，首次打开跟随系统设置，顶栏按钮可切换（`data-theme`，选择保存在浏览器），IBM Plex Sans/Sans SC/Mono 字体随页面自带（`web/fonts/`），4px 网格，额度阈值 75%/90% 染色。

界面有英文和中文两套，首次打开是英文，顶栏按钮切换，选择保存在浏览器。中文原文写在 `web/index.html` 与 `web/app.js` 里，英文译文在 `web/i18n-en.js`（用法见 `web/i18n.js`）；新增文案漏了译文，`test/web-i18n.test.ts` 会失败。菜单栏 app、CLI、MCP 与导出的交接包仍是中文。

### 额度预测（本地计算）

预测引擎已实现并留档：逐窗口计算消耗速度、预计用尽时间、重置前预计剩余、置信度、来源和 reset 语义，JSON API 会返回完整 `forecast` 字段。当前 Web、CLI 和 MCP **只计算、不渲染预测**，界面保持原样；预测只读取已有快照，不新增供应商请求，也不把 token 日志换算成订阅额度。Droid Standard/Core 与 AGY Gemini/Claude-GPT 始终分开计算。

## 快速开始

```bash
bun install

# 方式一：环境变量提供 MiniMax Coding Plan Key
export MINIMAX_CODING_API_KEY=sk-cp-xxxx
bun run serve        # http://localhost:9288

# 方式二：存到本地凭据文件（~/.planofplan/credentials.json，0600）
bun run planofplan auth set minimax --key sk-cp-xxxx
bun run serve

# 不配 key 也能预览界面（内置示例数据，内存库不落盘）
bun run demo
```

## CLI
```
planofplan serve [--demo] [--port N]    启动守护进程 + Web dashboard
planofplan usage [--json] [--provider sl] 全 plan 配额输出
planofplan tokens [--json] [--days N] [--provider sl] token usage & spend 报表
planofplan sessions [--json] [--days N] [--provider sl] [--search q] [--refresh] 本地 session 目录
planofplan knowledge import <交接包.md> [--repo r] [--all] [--dry-run] [--json]  交接包「经验候选」段里勾选的条目导入为 candidate 经验卡（INV-3647）
planofplan knowledge import --from-memory <path|id> --kind constraint|decision|failed-attempt [--problem s] [--action s] [--repo r] [--dry-run] [--json]  把一条 agent 记忆导入为 candidate 经验卡（INV-3747）
planofplan skills [--json] [--search q] [--refresh] 本机 coding agent skills 目录
planofplan pricing refresh|status        拉取 / 查看 LiteLLM 模型价格快照
planofplan hook install [--repo 路径]    装 commit trailer 钩子（见下文 declared 归因）
planofplan alerts [--usage N|off] [--balance N|off] 额度告警阈值（通知由 menubar 发出）
planofplan status                        各 plan 调度/凭据/最近抓取状态
planofplan refresh [slug]                手动刷新一个/全部 plan
planofplan browser-auth                  读取 Safari kimi-auth 并刷新 Kimi（其他浏览器经 menubar 选择）
planofplan factory-auth                  从 droid CLI 登录态导入 Factory 会话
planofplan auth set <slug> --key <v>     存手动 key（credentials.json, 0600）
planofplan auth set <slug> --auto        改回自动检测（env / CLI 凭据）
planofplan auth clear <slug>             清掉手动 key
```

`tokens` / `/api/usage` 是独立于 quota 百分比的 Usage & Spend 报表：

- 默认只读本地 provider 日志：Antigravity `~/.gemini/antigravity/conversations/*.db`（gen_metadata protobuf）、Codex `~/.codex/sessions`、Claude
  `~/.claude/projects`、ZCode `~/.zcode/cli/rollout`、Kimi CLI
  `~/.kimi-code/sessions`、Grok CLI `~/.grok/logs/unified.jsonl`、DSH
  `~/.dsh/sessions`、WorkBuddy `~/.workbuddy/projects/**/*.jsonl`。Codex 使用累计 token 的非负增量，Claude 使用
  `message.id + requestId` 去重，DSH 只取最终 `assistant/message` 事件避免
  streaming chunk 重复；WorkBuddy 只入账 `function_call` 行 `providerData.usage`
  记录到的请求（assistant 主响应不落 usage，不虚构）；豆包（DoubaoWork）
  会话目录与编程 agent 文件快照接入（chat IndexedDB leveldb + `coding/snapshot`），
  本地无 token 数据、消耗显示 Unknown（sdk_storage 全加密，不虚构）；
  MiniMax Code CLI（`~/.minimax/v2/sessions/**/messages.jsonl`，usage 四字段
  不相交，与 claude 壳路由的 MiniMax 轨道分开统计）。
- Droid/Factory 的 `~/.factory/sessions` 当前只有 session/message 元数据，没有可靠的
  per-turn token ledger，因此不会把 `summaryTokens` 或消息数伪装成 token usage；Droid
  的真实组织 token consumption 仍使用 Factory Analytics。
- 统计 input、cache read、cache creation、output、reasoning、total，并按日期、provider、
  model、source 聚合。
- 本地成本是价格表估算，不是账单；未知模型不显示虚构价格。
- 设置 `ANTHROPIC_ADMIN_API_KEY` 可加入 Claude Code Analytics，设置
  `FACTORY_API_KEY` 可加入 Factory organization Analytics。二者要求各自的组织级权限，
  并作为 `official` 来源单独标记。
- 设置 `CODEX_APP_SERVER_USAGE=1` 可尝试调用本机 Codex app-server 的
  `account/usage/read` 官方日汇总。官方数据与本地日志可能存在范围差异，报表不会把它们
  伪装成同一份账单。
- Dashboard 普通打开和 `GET /api/usage` 默认只读已保存数据，不会同步扫描大日志目录。
  使用 Dashboard 的“扫描本地日志”按钮，或调用 `GET /api/usage?days=30&refresh=1`
  显式启动后台扫描；扫描期间 API 会返回上次已保存的数据和 `scanStatus`。
- Session catalog（`planofplan sessions` / `/api/sessions`）在 daemon 启动时增量索引，
  之后由文件监听（`src/watcher.ts`）实时驱动：session 目录有写入就自动触发增量扫描
  并通过 SSE（`/api/events`）推送 dashboard 刷新，无需打开页面或手动扫描；
  未变文件按行级水位跳过，扫描过程分片让出事件循环。

JSON API：

```text
GET /api/usage?days=30
GET /api/usage?days=7&provider=codex
GET /api/usage?days=30&refresh=1
```

## Agent 状态 API(桌宠/外设消费)

`GET /api/agent-status` 返回本机 coding agent 的**实时 4 槽状态快照**
(6 态模型:idle/working/needs-you/review/failed/celebrate,3s TTL 缓存,
`?disable=amp,agy` 临时禁源,`?force=1` 跳缓存)。扫描 dsh/opencode HTTP、
claude/droid hooks 文件、codex/kimi/zcode/grok 会话新鲜度、amp/agy 进程,
归并逻辑与优先级见 [`docs/agent-status-api.md`](docs/agent-status-api.md)。
桌面宠(`moyu-badge/sender`)是第一个消费方:拉本接口 → BLE 推给设备。

## MCP（agent 查 planofplan）

daemon 在 `POST http://localhost:<port>/mcp` 提供只读 MCP（streamable HTTP，
无会话状态；Host 头校验同样生效）。被监控的 agent 可以反过来查配额与谱系——
这是三家里没人做的错位面：agentsview/obelisk 的 agent 面是通用历史检索，
这里集成配额、谱系、技能库与跨项目上下文。十五个工具，全部带 `readOnlyHint`
注解（受限客户端可自动放行）；列表类工具截断时尾部给出可执行改参建议：

- `plan_quota_status` 各订阅的配额窗口、重置倒计时与本地消耗预测
- `usage_summary` 本地日志的 token 用量/成本估算（按天/provider/模型）
- `session_search` 跨全部 agent 会话的元数据 ∪ 消息正文 FTS 搜索
  （`exclude` 参数可排除调用者自己的 session id——agent 搜历史时不把当前会话误当证据）
- `read_session` 分页深读一条会话的消息正文（信封已过滤；每条截 2000 字符，
  整页有字节预算，页尾给出 `Use offset=N to continue` 续读指示）
- `repo_lineage` 一个仓库最近的会话→需求→commit 谱系
- `requirement_status` 最近抽取的需求及其 commit 落地状态
- `recent_edits` 最近被 agent 改动的文件流与关联会话
- `lineage_report` 需求 × commit × token 消耗的谱系周报，附偏差裁决段（INV-2167：
  只报差异，四分类 PROPOSE FIX/CONTEST/ESCALATE/DECLINE；CONTEST 附可两跳核验的
  引用，无可解析引用自动降级 ESCALATE；全一致输出 No drift detected）
- `message_search` 消息级搜索，返回稳定的 `SourceRef`（引用证据用）
- `read_message` 按完整 `SourceRef` 读取消息快照（保留换行与代码块，`next_cursor` 续读；
  源日志已变化时返回 `STALE_SOURCE`）
- `session_handoff` 导出会话或单个需求的交接包（三段信封 INV-2168：Core 自包含摘要 /
  References 显式引用清单（`@session:{…}` 带 source_revision、commit、文件路径）/ Excluded
  排除项及原因（越界路径/URL 未物化），包尾附复述验收自检门；可选附最近对话附录；
  Excluded 之后有「经验候选」段，留给交接方 agent 写下这次踩过的坑——planofplan 只给
  模板、不生成条目，人勾选后 `planofplan knowledge import` 落为 candidate 经验卡）
- `planofplan_search_skills` 跨本机 150+ coding agent skills 库快速检索与路由
- `planofplan_project_context` 跨项目切换时的上下文透视（需求、落地 commits、活跃会话与 zg 语义索引就绪状态）
- `planofplan_task_brief` 任务开始前的项目简报:给定项目与本次任务,组合相关历史需求
  (带 span commit 证据等级)、已审核经验卡、近期 commit、文件触碰流与 zg 状态;
  `exclude_session` 排除调用者自己
- `knowledge_query` 查询已人工审核且未过期的经验卡(约束/决定/失败尝试,INV-485);
  待审核候选需显式 `include_candidates` 且不作依据(交接包导入的卡标 `[agent 自报]`)
- `experience_graph` 查询研发经验图谱节点（INV-2169，M8）：仓库 index 与需求簇 leaf
  的五元组契约（path/summary/interface/invariants/side_effects），断言每条带可解析
  证据引用与等级（无证据不入库）；合成走 `planofplan experience --refresh`
  （单飞子进程，超 15 节点安全门需 `--yes`）
- `agent_memory_search` / `agent_memory_read` 检索与读取 agent 自己写下的记忆笔记
  （Claude auto-memory 与 Codex learned memory，INV-3747；只读 L0 源，随会话扫描建
  L1 索引）：中文 ≥ 3 字符按子串命中，结果带来源会话 `@session:{…}` 与 `pop:` 引用、
  引用它的 Codex 回答（消息级 `pop:` 与行区间）、文件路径、`content_hash`、`updated_at`，
  并固定标注“agent 自报 · 未审核 · 不作依据”——它是 agent 自述，不是人核对过的事实，
  不进默认建议；隐藏或已删除会话关联的条目不返回。HTTP 同源：
  `GET /api/agent-memories?q=…&provider=claude|codex`、`GET /api/agent-memories/:id`。
  交接包 References 的「关联记忆」小节列出与源会话关联的条目（有界、不内联全文）；
  人工选中的条目可用 `planofplan knowledge import --from-memory` 落为 candidate 经验卡。
  **来源 transcript 已被宿主清理的记忆**（INV-3844）：Claude Code 按保留期清掉旧 transcript，而记忆
  文件活得比 transcript 久，所以不少记忆写的 `originSessionId` 在索引里已找不到对应会话。规则维持
  「来源 transcript 不在 = 无来源」：这类记忆照常检索、带标注，**不建卡**；但读取面（MCP / HTTP 的
  `originState`：`linked` / `missing` / `none`）与 `--from-memory` 的拒绝原因会把「来源 transcript 已不在
  索引里」与「记忆没写来源」分开说，不混为一谈。

交接包（handoff）与 agent 产出文本中的会话指针统一为 `@session:{<sessionId>}`
引用格式：后继 agent 拿到引用可直接调 `read_session` 深读（两跳：先取 `SourceRef`
再 `read_message`，版本不符报 `STALE_SOURCE`），
`repairHandoffReferences()` 对 LLM 常见的缺括号/全角括号畸形做容错修复。
包是三段信封（借鉴 EGM GoldfishContext）：References 只携带引用不携带展开后的内容，
引用解析出工作目录/仓库范围外的路径与未物化的 URL 一律进 Excluded 并写明原因。


给 agent 的工具使用指南(何时用哪个工具、自指防护惯例):[`docs/skills/planofplan/SKILL.md`](docs/skills/planofplan/SKILL.md)。

接入 Claude Code：

```bash
claude mcp add --transport http planofplan http://localhost:9288/mcp
```

接入 Codex（`~/.codex/config.toml`）：

```toml
[mcp_servers.planofplan]
url = "http://localhost:9288/mcp"
```

## 需求 LLM 精炼层（可选）

图谱/需求页默认展示 session 的第一条用户消息（原话）。开启精炼后，每轮索引
会用已配置的 LLM（`config.json` 的 `llm` 段）把多轮用户消息提炼成一句需求陈述，
展示侧优先精炼、原话永不被覆盖（`requirements.refined_text` 留档），无法提炼时
保持原话。增量、每轮限量、失败不标记可重试。

```json
// ~/.planofplan/config.json
{ "llm": { "provider": "minimax", "model": "MiniMax-M3", "refine": true } }
```

或环境变量 `PLANOFPLAN_REQUIREMENT_LLM=1`。参照系：agentsview recall 的严格
锚定蒸馏 + obelisk memories 的"合成缓存不替代原始证据"。

## commit trailer 声明通道（declared 归因）

commit 归因的 `declared` 分级靠 commit message 里的 `Harness-Session: <session-id>`
trailer，但没有任何 harness 会自己写它——通道一度形同虚设。现在可以装一个
`prepare-commit-msg` 钩子把它建起来：

```bash
cd <某个 repo>
planofplan hook install          # 卸载:planofplan hook uninstall
```

之后该 repo 里 agent 的 `git commit` 会自动向 daemon 查询当前活跃 session
（6 小时内、cwd/gitRoot 匹配）并盖上 trailer，归因侧零改动即产出 declared
级证据。daemon 不在/查不到 session 时静默跳过，绝不阻塞提交；merge/squash
模式不盖章；已有别人的 prepare-commit-msg 时拒绝安装。

## commit 归因的证据来源与保留

`session_commits` 的 witnessed 行按 `evidence` 列区分来源：`trailer`（commit message
里的 `Harness-Session` 声明）、`sha`（transcript 里目击到的 commit 输出）、`message`
（transcript 里写明的 commit message 与 git 历史按「消息相同 + 时间窗 + 窗内唯一」对上）。

两张目击表（`session_commit_witnesses` / `session_commit_message_witnesses`）是从 L0
派生的小表，随会话目录行保留，**不随消息保留期裁剪**（`PLANOFPLAN_MESSAGE_RETENTION_DAYS`，
默认 60 天，只管消息 / 文件 touch，见下节）；只有会话被删除时才级联删除。这样任何窗口
的归因重算都能复现强证据——此前目击跟着消息一起按 60 天裁，而 daemon 启动扫描按
90 天重算，60–90 天前会话的 witnessed 行每次重启都会降成 candidate（INV-3331）。

### 消息保留期与水位

`PLANOFPLAN_MESSAGE_RETENTION_DAYS`（默认 60 天）只裁消息与文件 touch：每轮扫描收尾把
`updated_at` 早于截止点的会话的消息 / touch 删掉；目录行、commit 目击、仓库归属都留着。
daemon 启动扫描的窗口是 90 天，比保留期长 30 天，61–90 天前更新过的会话每轮都会被
发现。它们的**水位保留、只把位置清零**（`session_index_state` 的 `parsed_bytes` /
`lines` 置 0，INV-4004）：文件没变，新鲜度判断照常跳过；文件变了（续写），位置为 0
不能续扫，整文件重读，被裁掉的旧行随之回来。此前裁剪连水位一起删，这 30 天的日志每轮
都被整文件重读一遍再裁掉（本机 211 个文件 / 13 秒）。保留期调大或关掉清理时，位置为 0
的水位失效一次，消息在下一轮补回来；多会话库（opencode）要等库文件变化时才整库重抽。
kimi / grok 的水位记在正文文件（`wire.jsonl` / `chat_history.jsonl`）上，清零的也是它。

## macOS menubar app

构建并安装到唯一运行位置 `/Applications/planofplan.app`：

```bash
bun run menubar:build
open /Applications/planofplan.app
```

打包要求 Bun ≥ 1.4.2(1.3.x 编译出的 daemon 会在启动扫描里段错误);全局 bun 较旧时用
`PLANOFPLAN_BUILD_BUN=/path/to/bun bun run menubar:build` 指定。

`menubar:build` 只允许在 Git 工作区干净且所有源代码已经 commit 后运行。构建会把当前
commit 的完整 SHA、短 SHA、构建时间和版本写入 app，并原子替换
`/Applications/planofplan.app`。不要从 `dist` 启动旧副本。

总览行代表窗口的选取口径（周限额优先、耗尽窗口门控）有 Swift 单测：

```bash
swift test --package-path macos/PlanofplanMenuBar
```

对着本机 daemon 的真实数据复核时，把 `/api/overview` 存成文件并设置
`PLANOFPPLAN_OVERVIEW_JSON=<文件路径>` 再跑：会打印每个 plan 新旧口径的代表窗口，
并把总览页离屏渲染成图片（输出路径用 `PLANOFPPLAN_RENDER_OUT` 指定）。

menubar app 会启动 bundle 内编译好的 daemon（`Contents/MacOS/planofplan-daemon`，运行时无需 Bun），并提供查看用量、刷新全部 plan、打开 Dashboard，以及**选择一个浏览器**读取 Kimi/Factory 网页会话。

浏览器读取不会自动遍历所有浏览器：在 menubar 里选择 Safari / Chrome / Comet / Dia / Firefox
之一。每个浏览器的 Keychain 结果和 Kimi token 只在当前进程内存缓存，后台轮询不会再次弹出密码。
命令行入口 `bun src/cli.ts browser-auth` 只读取 Safari 的 kimi-auth 并刷新 Kimi。

`menubar:build` 使用证书身份 `Lumen Local Codesign` 对 app 签名，并拒绝
ad-hoc 签名。这样 Full Disk Access 的 TCC 授权绑定稳定的 Bundle ID /
designated requirement，而不是每次构建都会变化的 cdhash。

首次使用时，确认本机存在这个证书身份：

```bash
security find-identity -v -p codesigning | grep 'Lumen Local Codesign'
```

如果不存在，在“钥匙串访问 → 证书助理 → 创建证书”中创建一个
“Code Signing”自签名证书，名称使用 `Lumen Local Codesign`，并设为始终信任。
然后只需把首次稳定签名生成的 `/Applications/planofplan.app` 加入 Full Disk Access；
以后用同一身份重建不会重复要求授权。

Chrome、Comet、Dia 等 Chromium 浏览器首次读取可能弹出对应的 macOS Safe Storage
Keychain 授权；Safari Cookie 由原生 app 读取。首次检测到 Safari cookie 文件被系统保护时，
app 会自动打开“完全磁盘访问权限”设置页并持续检测授权结果，授权后自动重试 Kimi，
无需用户在 planofplan 内手动选择浏览器。macOS 仍要求用户在系统设置中确认开关。
Cookie token 不写入数据库或凭据文件。

`planofplan usage --json` 输出示例：

```json
{
  "generatedAt": 1755440000000,
  "plans": [
    {
      "slug": "minimax",
      "name": "MiniMax legacy",
      "adapter": "minimax",
      "enabled": true,
      "status": "ok",
      "authStatus": "auto",
      "windows": [
        {
          "id": "rolling_5h",
          "label": "5H",
          "used": 380,
          "total": 1000,
          "unit": "prompts",
          "percentage": 38,
          "resetAt": 1755448400000,
          "note": null
        }
      ],
      "lastFetchedAt": 1755447200000,
      "lastAttemptAt": 1755447200000,
      "lastError": null
    }
  ]
}
```

## 常驻 daemon（launchd 自愈，默认关闭）

menubar app 只在自身启动时探测并拉起一次 daemon，daemon 之后死掉它不会重试
（2026-08-19 的事故原因）。**开机自启默认不开启**，也不会替用户安装任何
LaunchAgent；在 Dashboard header 的「开机自启」开关里显式选择：

- **从关到开**：安装 `local.planofplan.daemon` LaunchAgent（KeepAlive 崩溃/被杀
  约 10s 自动重启，RunAtLoad 登录自启），daemon 会切换到 launchd 守护下重启接管，
  页面短暂重连。端口与 menubar bundle 一致（默认 9291），menubar 探测到端口健康
  就不会重复 spawn。
- **从开到关**：删除 LaunchAgent 注册；注销/重启后不再自动启动。当前会话里已在
  运行的 daemon 不受影响，继续服务到注销为止。

CLI 等价命令与检查方式：

```bash
bun run daemon:install                                    # 安装并立即启动（同开关开启）
bun run daemon:uninstall                                   # 删除自启注册（同开关关闭）
launchctl print gui/$(id -u)/local.planofplan.daemon      # 查看守护状态
```

- 日志在 `~/.planofplan/serve.log`（kimi Safari 授权警告每分钟追加约两行，注意定期
  `: > ~/.planofplan/serve.log` 清空）。
- plist 指向 `/Applications/planofplan.app/Contents/MacOS/planofplan-daemon`，与仓库位置无关；
  重建 app 后 launchd 自动用新二进制。
- 开启守护后不要再手动 `bun run serve`：默认端口不同（9288 vs 9291），会出现两个
  daemon 同时轮询并写同一个 SQLite 库。

## 监听地址与远程访问

索引里是本机全部 coding agent 会话，所以 daemon 默认只监听回环地址（`127.0.0.1`
与 `::1`），局域网与 Tailscale 上的其他机器连不上。Host 头校验只防浏览器 DNS
rebinding，不是鉴权。

确需远程访问时同时设置两个环境变量；只设地址不设 token 会拒绝启动：

```bash
PLANOFPLAN_BIND=100.x.y.z PLANOFPLAN_TOKEN=<至少 16 字符> bun src/cli.ts serve
# 客户端每个请求带 Authorization: Bearer <token>；远程 Host 还需加入 PLANOFPLAN_ALLOWED_HOSTS
```

## 出站代理（provider 级）

本机出口访问某些额度端点受限时（如 Anthropic 区域封锁），可以只让指定 provider 的
额度请求走 HTTP(S) 代理（支持 `http://user:pass@host:port` 认证），不改全局网络。
解析优先级：

1. Dashboard 该 plan 设置弹窗的「网络代理」（写入 plan 的 `extra.proxy`，`PUT /api/plans/:slug/proxy`）
2. `~/.planofplan/config.json` 顶层 `"proxy": "http://..."`
3. 环境变量 `PLANOFPPLAN_HTTP_PROXY`

代理只影响 planofplan 自身的额度轮询；终端里的 agent CLI 仍需在 shell 设 `HTTPS_PROXY`。
代理值可能含密码，任何日志与 API 都不回显（overview 只暴露 `proxyConfigured` 布尔）。

## 配置

运行时状态全部在 `~/.planofplan/`（可用 `PLANOFPPLAN_HOME` 改）：

- `config.json` — 每 plan 配置（slug/name/adapter/enabled/hidden/poll_interval_sec/extra）；`backfilledAdapters` 记录已补过默认 plan 的 adapter，升级新增 adapter 时每个只自动补一次，设置页删除的 plan 不会在重启后回来
- `credentials.json` — 手动 API Key（0600）
- `planofplan.db` — 用量快照与历史（SQLite）

默认配置注册 `minimax`（region=cn）。新增 plan = 在 `config.json` 加一条 + `src/adapters/` 加一个 adapter。

plan 的三个操作（首页卡片与设置页都有入口；首页与菜单栏下拉读同一份状态）：

- **停用**：停止轮询，首页卡片与菜单栏下拉都不显示；设置页可重新启用，启用即恢复显示。
- **隐藏**：只影响展示（首页卡片与菜单栏下拉都不显示），轮询照常；设置页可恢复显示。
- **删除**：整个项删除——首页、菜单栏、轮询、配置里都不再有，重启不复活；需要时在设置页重新添加。

卡片底部的**历史走势**展开该 plan 各窗口的用量折线（24 小时 / 7 天 / 30 天 / 90 天），展开期间每 5 分钟静默刷新，接口报错时至少隔 30 秒再试。数据来自 `GET /api/quota/history?plans=<slug>&days=7`：在库内按桶聚合成均值 / 最小 / 最大 / 样本数，单序列最多 360 点，只画有百分比的窗口；可用 `plans=`、`windows=`、`bucket=`（分钟）限定 plan、窗口与桶大小，`days` 默认 7、最大到快照保留期。失败的轮询不写占位行，所以图上的断线表示那段时间没有采到数据（休眠、停用、接口失败），不是用量为 0。只能回看快照保留期（默认 90 天，`PLANOFPLAN_SNAPSHOT_RETENTION_DAYS`）。

## 架构

```
src/cli.ts        入口：serve / usage / tokens / sessions / status / refresh / auth / pricing / hook / alerts
src/core.ts       Scheduler（轮询/退避/stale，入口吞错）+ overview 组装
src/db.ts         SQLite：plans / snapshots / usage_records / sessions / session_user_meta
src/auth.ts       manual key 存取（0600）+ env 读取
src/adapters/     每 plan 一个 adapter：detectCredentials -> fetchUsage -> QuotaWindow[]
src/usage.ts      本地 JSONL scanner、token 去重、日期/model/provider 聚合
src/pricing.ts    模型价格快照（LiteLLM 拉取 + 家族表兜底）
src/sessions.ts   session 目录（catalog + 消息级索引 + 行级水位 + 墓碑过滤）
src/*-session.ts  各 agent 会话 parser（amp / antigravity / devin / doubao / minimax-code / opencode …）
src/commit-attribution.ts  会话 × commit 归因（declared / witness / 启发式分级）
src/agent-status.ts        实时 agent 状态快照（/api/agent-status）
src/watcher.ts    文件监听：根目录 recursive watch + 静默窗/maxWait 防抖
src/mcp.ts        只读 MCP server（/mcp，15 个配额/用量/会话/谱系/知识工具）
src/official-usage.ts  Anthropic / Factory Analytics + 可选 Codex app-server usage
web/              静态前端（无构建，vanilla JS + CSS；SSE 实时刷新）
```

adapter 接口见 `src/types.ts`。MiniMax 的端点/解析规格出处：CodexBar `docs/minimax.md` + `MiniMaxUsageFetcher.swift`、JinHanAI/coding-plan-monitor（实测实现）。

各 agent 本地 session 格式的证据与坑（动 parser 前必读、动 parser 时必更）：[`docs/session-format-sources.md`](docs/session-format-sources.md)。

## 覆盖矩阵与验证状态（2026-11-24）

### 额度 adapter

| plan | adapter | 真机验证 | 备注 |
|---|---|---|---|
| MiniMax legacy | minimax | ✅ | 5h 多车道（general/video）+ weekly 车道 |
| GLM Coding Plan | glm | ⏳ | 自动尝试 z.ai / BigModel quota host，支持 5h/week/MCP；只需在 Dashboard 的 GLM 设置弹窗填写 API key，不需要选择区域 |
| Claude Code | claude | ✅ | 读 Keychain OAuth；5H / Week / Fable Week（`limits[].weekly_scoped` 解析）；5H 7% / Week 18%（实测） |
| OpenAI Codex | codex | ✅ | 读 `~/.codex/auth.json`；5H 90%（实测） |
| Kimi Code | kimi | ✅ | 读 `~/.kimi-code/credentials/kimi-code.json`；按 onWatch 规则自动刷新并写回轮换 token；月限额取同一接口的 `usages.limit_month_total`，上游回到旧形状时才需要 kimi.com 网页登录态 |
| Grok | grok | ✅ | 读 `~/.grok/auth.json`；Credits 95%（实测，8/18 重登后；SuperGrok） |
| Cursor legacy | cursor | ✅ | 读 `state.vscdb`；legacy 0/500（实测，本月已重置） |
| Factory Droid | factory | ⏳ | 对齐 CodexBar：API key 走 `/api/billing/limits`，网页会话走 Factory cookie；Standard 5H/Week/Month + legacy Standard/Premium |
| DeepSeek | deepseek | ✅ | `DEEPSEEK_API_KEY` → `/user/balance` 余额（真实币种，赠送/充值拆分）+ 峰谷时段提示 |
| Antigravity CLI | agy | ✅ | 调 `agy -p "/usage"` 非交互取配额（零 token、不留会话），复用 agy 自身 Google 登录态 |
| Devin | devin | ✅ | 读 Devin.app `state.vscdb` 会话 token（只读），轮询账户级周/日额度与 overage 余额 |

### 本地会话与 token 来源

session 目录覆盖 14 个 provider：Claude Code、Codex、Grok CLI、DSH、Kimi CLI、ZCode、
Factory Droid、Antigravity、OpenCode、Amp、WorkBuddy、豆包（DoubaoWork）、MiniMax Code、Devin。
其中 token 消耗能否入账取决于本地日志是否带可靠 usage，详见上文 Usage & Spend 说明；
没有可靠 token 数据的来源显示 Unknown，不虚构。

## 已知限制

- GLM 待 API key：在 Dashboard 的 GLM 设置弹窗填写，或运行 `planofplan auth set glm --key <key>`；也可设置 `Z_AI_API_KEY` / `ZAI_API_KEY` / `BIGMODEL_API_KEY`
- Factory 可设置 `FACTORY_API_KEY`、`~/.factory/.env` 或运行 `planofplan auth set factory --key <key>`；也可在 `app.factory.ai` 登录后通过 menubar 读取 Safari/Chromium/Firefox 的 Factory session cookie。接口与窗口语义对齐 CodexBar `docs/factory.md`，onWatch 当前没有 Factory adapter
- Factory WorkOS refresh token 一次性轮换：daemon 维护自己的轮换链并写入 `~/.planofplan/factory-session.json`（跨重启存活），浏览器/CLI 各持独立链互不影响；只有 menubar 重读或 `planofplan factory-auth` 导入 droid CLI 登录态（`~/.factory/auth.v2.*`，AES-256-GCM，key 在 Keychain `Factory CLI`）才会切换/消耗对应来源的 token——导入 droid CLI 的链会让 CLI 下次要求重新登录，因此只作手动恢复入口，不做自动凭据源
- Bun fetch 不读取 shell 的 HTTP(S)_PROXY；需要代理的 provider 请用上文「出站代理」按 provider 配置
- Kimi 月限额优先取 CLI `/coding/v1/usages` 响应里的 `usages.limit_month_total`（2026-12 起，与周/5H 同一请求，数值与网页路径一致）；只有响应里没有这个字段时才回退到网页会话读取：menubar 会按 provider 自动读取所选浏览器；遵循 CodexBar 的 `desktopAuthToken()`/`importSession().authToken` 会话导入，不以 JWT `exp` 单独判断网页是否登出。Keychain 结果与 token 只在内存缓存，不遍历、不重复授权
- Kimi CLI access_token 只有 15 分钟有效期：按 onWatch 规则在过期时自动调用 `auth.kimi.com/api/oauth/token`，并把轮换后的 access/refresh token 安全写回原 `kimi-code.json`；设 `KIMI_USE_REFRESH=0` 可关闭
- Kimi 周额度接口按 100 计（97/100 = 剩余 3%）；周额度与 5h 窗口接口都不带 used 字段（周额度自 2026-12 起也去掉了），统一用 remaining 反推
- 默认只监听回环地址、无鉴权；远程访问必须同时设 `PLANOFPLAN_BIND` + `PLANOFPLAN_TOKEN`（见上文）
- GitHub Release 只附源码（不附 macOS app 二进制）：app 签名依赖本机自签证书 `Lumen Local Codesign`，需要在本机 `bun run menubar:build`；CLI 已通过 npm 发布为 `@lumenopen/planofplan`（需 Bun `>= 1.2`）
- UI 的启停/授权开关写 db，重启后以 config.json 为准（文档见设计 §8）

## 测试

```bash
bun test           # 全量单元测试（adapter 解析、扫描器、归因、MCP、server 等）
bun run typecheck  # tsc --noEmit
```

## npm 发布（自动）

CLI 包 [`@lumenopen/planofplan`](https://www.npmjs.com/package/@lumenopen/planofplan) 已接入 **npm OIDC Trusted Publishing**（`.github/workflows/npm-publish.yml`），自动签发 Sigstore Provenance，无需本机 `npm publish` 或 `NPM_TOKEN`：

1. 安装 / 直接运行：`bunx @lumenopen/planofplan status` 或 `npm install -g @lumenopen/planofplan`（运行时需 Bun `>= 1.2.0`）。
2. 发版：递增 `package.json` 的 `version` 并合入 `main`，然后执行 `gh release create vX.Y.Z --generate-notes`（也可手动 `workflow_dispatch` 触发 `npm-publish.yml`）。
