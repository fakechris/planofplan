# 额度快照解析对照:Orbital `quota_store` ↔ `src/adapters/`

> INV-1249。把 Orbital `agent_os/daemon_v2/quota_store.py` 的协议事实与三条设计原则,逐字段对照到我们的 Claude / Codex 适配器,并把真实缺口以最小改动补上。
>
> - **Orbital 侧**:仓库 Orbital,提交 `bc206f7a43eac411a76bdc1fe8981165234e8111`,文件 `agent_os/daemon_v2/quota_store.py`(453 行,GPL-3.0)。下文写作 `quota_store.py:L`,只引用事实,不复制代码。
> - **我们侧**:本 PR 合入后的 `src/adapters/claude.ts`、`src/adapters/codex.ts`、`src/adapters/util.ts`(基于 main `cfded00` 的改动见 §6)。下文直接写 `claude.ts:L` / `codex.ts:L`。
> - Orbital 源码只读查阅,没有在本机运行;双方字段语义都以上游实测样例(我们仓库里的测试夹具)为准。

## 0. 结论

| 结论 | 说明 |
|---|---|
| 三条设计原则我们已满足,且不花任何 turn | 我们的来源是 REST 轮询 + 读取 CLI 已落盘的 rollout 快照,两者都不经过模型(§5)。 |
| Claude 四窗口语义已覆盖,且是超集 | `seven_day_<model>` 正则 + `limits[]` + 分组形态,新模型的周窗自动成一条,不像 Orbital 那样只认四个固定键(§2)。 |
| **发现并修复一处真实缺口** | Codex 窗口时长原来按「≤6h 算 5h、否则算周」阈值归类,未知时长(每日、每小时)会被标成第二条「周限额」/「5小时限额」——捏造语义。改为与 Orbital 一致的查表:300 分钟 → 5h、10080 分钟 → 周,其它丢弃(§3、§6)。 |
| **顺带补一处字段级防御** | 超出 `Date` 范围的 `resets_at` / `reset_at` 原样当成重置时刻,现在置为未知(§4、§6)。 |
| 有意不吸收的差异 | `limited` 标志、稀疏推送合并、`planType`:我们的上游没有这些字段,或已有等价机制(§7)。 |

## 1. 数据源与推送模型

| | Orbital | 我们 |
|---|---|---|
| Claude | **只靠推送**:Orbital 自己是驱动 CLI 的运行时,每轮对话 CLI 发 `rate_limit_event`,四窗口只在 `RateLimitInfo.raw["unifiedWindows"]` 里;首个 turn 之前(或重启后)只显示持久化的旧快照,"绝不花一个 turn 去探询"(`quota_store.py:14–17`)。 | **REST 轮询**:`GET /api/oauth/usage`(`claude.ts:25`、`claude.ts:297`),Keychain 的登录 token 只读不刷新(`claude.ts:1–16` 文件头)。我们不是 CLI 的宿主进程,拿不到带内事件;REST 是唯一的账户级来源。 |
| Codex | **按需读 + 稀疏推送**:app-server 的 `account/rateLimits/read`,至多 60 秒一次、单飞、10 秒超时(`quota_store.py:18–20`、`quota_store.py:59–62`、`quota_store.py:295–314`);`account/rateLimits/updated` 推送合并进已存快照(`quota_store.py:269–291`)。 | **REST 轮询 + 本地快照收割**:`GET …/wham/usage`(`codex.ts:22`、`codex.ts:404`,10 秒超时 `codex.ts:423`);响应缺 5h 窗口时(prolite 顶层只剩周限额),读 CLI 每轮写进 rollout 的 `rate_limits` 快照补上(`codex.ts:203–255`、`codex.ts:449–455`)——那正是 CLI 推送数据的落盘形态,只读最近 12 个文件的尾部 128KB(`codex.ts:111`、`codex.ts:127–151`)。 |
| 快照存储 | 每个 agent 一份最新快照,原子落盘到设置目录旁(`quota_store.py:211–229`、`quota_store.py:351–378`),变更钩子广播 `agent.quota_updated`(`quota_store.py:398–404`)。 | L1 索引库的 `snapshots` 表按批追加(`db.ts:1511–1530`),当前视图取最新一批(`db.ts:1533`、`core.ts:201–203`);库可随时删掉重建,L0 原生日志从不写。 |

## 2. Claude `unifiedWindows` 四窗口

Orbital 的映射是一张固定的四键表(`quota_store.py:49–54`),`overage` 被明确排除——它是按量付费状态,不是订阅窗口(`quota_store.py:47–48`)。旧版 CLI 没有 `unifiedWindows` 时退回顶层 `rateLimitType` + `utilization` / `resetsAt`(`quota_store.py:126–133`)。我们的 REST 响应字段名不同,但窗口语义一一对应:

| Orbital 键 → kind | 我们的 REST 字段 → window id | 我们侧位置 | 说明 |
|---|---|---|---|
| `five_hour` → `five_hour` | `five_hour` → `rolling_5h`(标签 5H) | `claude.ts:105` | `utilization`、`resets_at`、`used_dollars` / `limit_dollars`(有则带金额) |
| `seven_day` → `weekly` | `seven_day` → `weekly`(标签 Week) | `claude.ts:106` | 同上 |
| `seven_day_opus` → `weekly_opus` | `seven_day_opus` → `weekly_opus`(Opus Week) | `claude.ts:112–129` | 由正则 `^(?:seven_day\|weekly)_<model>$` 命中,不是写死的键 |
| `seven_day_sonnet` → `weekly_sonnet` | `seven_day_sonnet` → `weekly_sonnet` | 同上 | 同上 |
| (不认:`seven_day_fable` 等新模型键) | `seven_day_fable` → `weekly_fable`(Fable Week) | 同上 | **我们是超集**:Anthropic 加新模型的周窗时自动成一条;Orbital 的固定表会把它们丢掉 |
| — | `weekly_scoped` / `model_scoped_weekly` / `seven_day_scoped` 分组形态 | `claude.ts:133–148` | REST 响应的另一种排布,按 `model` / `name` / `label` / 键名取模型名 |
| — | `limits[]` 里 `kind: "weekly_scoped"` 的行 | `claude.ts:154–178` | 新响应把所有窗口放进 `limits[]`;`session` / `weekly_all` 行与上面重复,跳过 |
| (`overage` 不算窗口) | `overage` 不匹配任何规则 → 不成窗口 | — | 一致 |
| — | `extra_usage`(启用时)→ `monthly`(Month,USD) | `claude.ts:180–201` | REST 独有,Orbital 的 SDK 事件里没有 |

**量纲不同,别混用**:Orbital 对 SDK 事件里的 `utilization` 乘 100(`_pct(entry.get("utilization"), 100.0)`),可见那边是 0–1 的小数(`quota_store.py:84–90`、`quota_store.py:122`);REST 响应里的 `utilization` 已经是 0–100 的百分数(本机实测夹具 `test/claude.test.ts:7–32`,7 与 18 直接就是 7% / 18%),我们直接钳制使用(`claude.ts:89–103`)。SDK 事件那边我们是按 Orbital 的 ×100 反推的,没有读过事件本身。

**重置时刻的形态也不同**:SDK 事件的 `resetsAt` 是 Unix 秒(`quota_store.py:74–81` 只认数字);REST 的 `resets_at` 是 ISO 字符串(夹具 `test/claude.test.ts:10`),我们的 `resetTimeMs` 两种都接(秒 / 毫秒 / ISO,`claude.ts:74–80`)。

## 3. Codex `windowDurationMins` 映射表

Orbital 只认两个时长,并强调 "primary / secondary 的顺序没有承诺"——窗口靠时长识别,不靠槽位(`quota_store.py:18–20`):

| `windowDurationMins` | Orbital kind(`quota_store.py:56–57`) | 我们的 window id | 我们侧位置 |
|---|---|---|---|
| 300(5 小时) | `five_hour` | `rolling_5h`(5小时限额) | `codex.ts:89–97` |
| 10080(7 天) | `weekly` | `weekly`(周限额) | 同上 |
| 其它 | **丢弃该窗口**(`quota_store.py:152–154`) | **丢弃该窗口**(本 PR 修复,见 §6) | `codex.ts:280`、`codex.ts:334`、`codex.ts:234` |
| 字段缺省 | 丢弃(`_CODEX_WINDOW_KINDS.get(None)` 为空) | 退回槽位顺序:primary → 5h,secondary → 周 | `codex.ts:93` |

时长缺省时的处理是双方唯一的分歧,我们保留退回槽位:wham/usage 的早期响应不带 `limit_window_seconds`,而那时 primary / secondary 的顺序是接口文档承诺的(`codex.ts:8–11` 文件头);时长一旦出现就以时长为准(prolite 的 primary 就是周限额,`test/codex.test.ts` 的「2026-08 真实 API 响应」夹具)。

同一个 `codexWindowKind` 查表用在三处,因为上游有三种写法:

| 上游写法 | 时长字段 | 位置 |
|---|---|---|
| wham/usage 顶层 `rate_limit.primary_window` / `secondary_window` | `limit_window_seconds`(秒) | `codex.ts:264–295` |
| `additional_rate_limits[]` 的嵌套 `rate_limit`(如 `GPT-5.3-Codex-Spark`) | `limit_window_seconds`(秒) | `codex.ts:306–355` |
| rollout 里的 `rate_limits.primary` / `secondary` | `window_minutes`(分钟) | `codex.ts:154–196`、`codex.ts:203–255` |

秒与分钟先统一成分钟再查表(`codex.ts:100–102`)。

其余字段:

| Orbital | 位置 | 我们 | 位置 |
|---|---|---|---|
| 百分比 `usedPercent`(已是 0–100) | `quota_store.py:155` | `used_percent`,钳制 0–100 | `codex.ts:291` |
| `resetsAt` Unix 秒 → ISO | `quota_store.py:74–81` | `reset_at` 秒 × 1000;rollout 另接 `resets_in_seconds`(相对秒) | `codex.ts:292`、`codex.ts:174–178` |
| 同 kind 去重(两个槽位同kind时留第一个) | `quota_store.py:153` | 顶层两个窗口 id 不同即不冲突;附加车道按 `window\|label` 分区,同名不覆盖 | `db.ts:1543–1547` |
| `rateLimitsByLimitId["codex"]`,退回 `rateLimits` | `quota_store.py:182–191` | REST 没有 limit-id 桶:顶层 `rate_limit` + `additional_rate_limits`(可挂根节点或 `rate_limit` 下,两处都收) | `codex.ts:306–307` |
| `planType` 存进快照 | `quota_store.py:172–176` | REST 的 `plan_type` 适配器不读(`codex.ts:66` 只有类型声明);套餐档位来自 plan 配置 | — |
| `limited = rateLimitReachedType is not None` | `quota_store.py:169` | REST 没有该字段;前端按百分比 ≥ 100 呈现 | — |
| 稀疏推送合并:同类窗口替换、其它类沿用、`plan` 为 null 不清空已知值 | `quota_store.py:269–291` | 整批替换(`db.ts:1533`),缺 5h 窗口时用 rollout 快照补;多源 adapter 另有粘性窗口(INV-1242,`core.ts:198–203`) | `codex.ts:449–455` |

## 4. 防御式解析逐字段

Orbital 的原则:"两边的载荷都不是稳定的公共契约,所以每一次解析都是防御式的——坏字段只丢该窗口,这里从不往对话轮次里抛异常"(`quota_store.py:22–28`);入口函数全部 `try/except` 兜底(`quota_store.py:424–436`、`quota_store.py:439–453`)。

| 情形 | Orbital | 位置 | 我们 | 位置 |
|---|---|---|---|---|
| 顶层不是对象 | 返回 None | `quota_store.py:112–113`、`quota_store.py:166–167` | 抛 `AdapterError('parse')`,调度器记一次失败 | `claude.ts:83–85`、`codex.ts:258–260` |
| 窗口条目不是对象 | 跳过 | `quota_store.py:120–121`、`quota_store.py:150–151` | 跳过 | `claude.ts:90`、`codex.ts:270` |
| 百分比不是数字(bool 也算坏) | 该窗口丢弃 | `quota_store.py:84–86`、`quota_store.py:93–95` | `num()` 拒绝非 number / NaN / Infinity(JS 里 `typeof true !== 'number'`),该窗口丢弃 | `claude.ts:69–72`、`codex.ts:80–83`、`claude.ts:91–92` |
| 百分比越界 | 钳到 0–100,保留 1 位小数 | `quota_store.py:88–90` | `clampPct` 钳到 0–100,保留 2 位小数 | `util.ts:8–12` |
| 重置时刻缺失 / 非数字 / 溢出 | `None`,窗口保留 | `quota_store.py:74–81`、`quota_store.py:96` | `null`,窗口保留;**溢出**(超出 `Date` 范围)本 PR 起也为 `null` | `claude.ts:74–80`、`util.ts:16–19`、`codex.ts:292` |
| 窗口时长未知 | 丢弃该窗口 | `quota_store.py:152–154` | 丢弃该窗口(本 PR 修复) | `codex.ts:92–98` |
| 一个可用窗口都没有 | 返回 None,保留旧快照 | `quota_store.py:135–136`、`quota_store.py:170–171` | 抛 `AdapterError('parse')`;调度器不炸,只记失败次数与 `last_error`,旧窗口按 stale 路径继续显示 | `claude.ts:203–205`、`codex.ts:373–375`、`core.ts:465–480` |
| 解析异常往上传 | 入口 `try/except` 吞掉并记日志 | `quota_store.py:430–436` | 调度器 `catch` 住一切:非 `AdapterError` 包成 `unknown`,返回 `{ ok: false }` | `core.ts:466` |
| 限流 / 超时 | 读超时 10 秒、失败不抛、60 秒内不重试 | `quota_store.py:61–62`、`quota_store.py:316–325` | 请求超时 10–15 秒;429 短等待就地重试,长等待带 `retryAfterSec` 交给调度器退避 | `codex.ts:423`、`claude.ts:368`、`claude.ts:379–380`、`core.ts:41` |

## 5. 三条设计原则

**① 快照是纯展示数据,绝不进 transcript / 上下文 / 推送事件。** Orbital:额度从不写进 transcript、session JSONL、manager 上下文或聊天 WS 事件(`quota_store.py:22–28`)。我们:窗口只进 L1 索引库的 `snapshots` 表(`db.ts:1511–1530`),只经 `/api/overview`、CLI `usage` 与 MCP 的 `plan_quota_status` 工具(`mcp.ts:872`)读出;适配器对 L0 只读(Codex 的 rollout 尾部、`auth.json`、Keychain),从不写回;适配器日志统一经 `redactSecrets` 脱敏(`core.ts:434`)。**满足。**

**② 防御式解析:字段不是稳定契约,坏字段只丢该窗口,任何解析异常不许炸进正常链路。** 逐字段见 §4。**修复后满足**:此前唯一不满足的是 Codex 未知窗口时长——不仅没丢,还按阈值猜成了 5h / 周。

**③ push 优先、按需探询兜底,不为主要路径花 turn。** Orbital:Claude 完全靠推送,明言"绝不花一个 turn 去探询"(`quota_store.py:14–17`);Codex 的按需读有频率上限与超时(`quota_store.py:59–62`)。我们:两条路径都不经过模型——REST 轮询花的是 HTTP 请求(不是 turn),rollout 收割读的是 CLI 已经写下的推送数据,零成本。Claude REST 端点限流较严(约 5 次 / token,`claude.ts:11–12`),所以 429 一律交调度器退避、不空转。**满足**;差别在成本形态(请求 vs. 零请求),原因是我们不是 CLI 的宿主进程(§1)。

## 6. 本次改动与验证

**改动**(基于 main `cfded00`,只动 INV-165 既有适配器):

| 文件 | 改动 |
|---|---|
| `src/adapters/codex.ts` | 新增 `codexWindowKind(windowMinutes, slotIsPrimary)` 与 300 / 10080 两常量(`codex.ts:89–97`):时长已知但不在表里 → `null`;缺省 → 槽位顺序。顶层窗口、附加限额嵌套窗口、rollout 收割三处原本各自的「≤6h」阈值全部改为查表(`codex.ts:233–234`、`codex.ts:276–280`、`codex.ts:330–334`)。 |
| `src/adapters/util.ts` | 新增 `validEpochMs`:超出 `Date` 范围的时间戳返回 `null`(`util.ts:16–19`)。 |
| `src/adapters/claude.ts` | `resetTimeMs` 经 `validEpochMs`(`claude.ts:76`、`claude.ts:79`)。 |
| `src/adapters/codex.ts` | 三处 `resetAt` 与 rollout 的 `resets_at` 经 `validEpochMs`(`codex.ts:175`、`codex.ts:292`、`codex.ts:345`)。 |

**修复前的真实行为**(探针在 main `cfded00` 上实测):

| 输入 | 修复前 | 修复后 |
|---|---|---|
| `primary_window.limit_window_seconds = 86400`(每日),`secondary_window = 604800` | 两条「周限额」(`weekly` ×2,每日窗口被标成周) | 只剩真正的 `weekly` |
| `limit_window_seconds = 3600`(每小时) | 标成「5小时限额」 | 丢弃 |
| 附加限额嵌套窗口 `43200` | `extra_weekly`「Spark·周限额」 | 丢弃 |
| rollout `window_minutes = 60` | `local_weekly`「周限额」 | 丢弃 |
| `reset_at = 1e30` | `resetAt = 1e33` | `resetAt = null` |
| Claude `resets_at = 1e30` | `resetAt = 1e30` | `resetAt = null` |

已知时长(18000 / 604800 秒、300 / 10080 分钟)与时长缺省的行为不变,既有 `test/codex.test.ts` / `test/claude.test.ts` 全部原样通过。

**验证**:

- 新增 `test/inv1249-defensive-quota-parse.test.ts` **20 个用例**:未知时长(顶层 / 嵌套 / rollout)、时长缺省与坏类型退回槽位、全部窗口被丢后报 parse 错而非编一个、坏类型只丢该窗口、`reset_at` 字符串 / 溢出、越界钳制、`overage` 不成窗口、ISO 与秒级时间戳兼容。先红后绿:同一份用例跑在修复前的源码上 **7 个失败 / 13 个通过**,修复后 20 个全绿。
- 全量 `bun test`:**1008 通过 / 0 失败**(main 988 + 20);`bun run typecheck` 零错误。

## 7. 有意不吸收的差异

| 差异 | 为什么不改 |
|---|---|
| Claude 改成推送(`rate_limit_event`) | 我们不是驱动 CLI 的运行时,没有带内通道;REST 是唯一账户级来源。若将来 Claude Code 把限流数据落盘到 L0,可以像 Codex 的 rollout 收割那样只读接入,届时再评估。 |
| `limited` 标志 / Claude `status == "rejected"` | REST 响应没有对应字段;`QuotaWindow` 也没有这个维度,前端按百分比呈现。引入一个上游不给的字段只会制造"未知"。 |
| 稀疏推送合并、`plan` 为 null 不清空 | 我们每次拿到的是完整响应,整批替换即可;缺 5h 的场景已由 rollout 收割覆盖(`codex.ts:449–455`)。 |
| `planType` 入快照 | REST 的 `plan_type` 目前没有消费方;适配器不读就不存,避免存了没人用的字段。 |
| 时长缺省即丢弃 | 见 §3:早期 wham/usage 响应不带时长,槽位顺序是当时的接口契约;保留退回让旧响应照常出窗口。 |
| 百分比保留 1 位小数 | 我们统一保留 2 位(`clampPct`),全仓一致。 |
