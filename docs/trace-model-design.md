# 会话轨迹模型与 LumenBox 互操作设计

**状态**：设计定稿；第 0 期已交付（INV-3629 / PR #163，INV-3630 / PR #164）；第 1 期已实现（INV-3625，实现细节见 §3.4）；第 1b–4 期为候选
**日期**：2026-12-25（§3.4 更新于 2026-12-27）
**Involute**：M9 OTel 轨迹模型与 LumenBox 互操作（INV-3623）；选型依据见调研 INV-3621 与 `docs/obelisk-usf-research.md`

## 1. 要解决的问题

planofplan 没有会话轨迹的统一表达：

- 用量台账 `usage_records` 的 token 拆分最细（非缓存输入、缓存读、缓存写、输出、推理），但不进读取路径。
- 会话正文类型只有 `{role, text, toolName}`（`src/types.ts:550`），web 只渲染角色与文本。
- 对外没有任何轨迹输出，过程证据只能以 handoff markdown 的形式离开本机。

LumenBox 已经用 OTel GenAI 语义约定表达自己的模型调用（`src/host/trace.ts`，固定 1.37.0）。本设计让 planofplan 沿用同一套关联模型，并在此基础上与 LumenBox 互为补集：LumenBox 看到线上发生的，planofplan 看到日志里留下的。

## 2. 两个产品各看到什么

| | LumenBox | planofplan |
| --- | --- | --- |
| 看的对象 | 自己的回合，加上经 relay 的委派引擎调用 | 各家 coding agent 的本地日志 |
| 看到的 | token 四段、计量状态、首字延迟、重试、工具名与成败、prompt 指纹 | 全文、工具入参、文件触碰、commit、需求、额度 |
| 看不到的 | 引擎的 transcript；宿主机上其它 agent | LumenBox 自己 agent 的一切；容器内引擎的日志 |
| 轨迹输出 | OTLP/HTTP，`chat agentbox` 与 `execute_tool` span，traceId 即 turnId | 无 |

三处接缝：LumenBox 自己的用量不在 planofplan 里；委派引擎两边各看一半；没有共同的轨迹语言。

## 3. 轨迹模型

### 3.1 结构

| 层 | OTel 对应 | 说明 |
| --- | --- | --- |
| 会话 | 由 `gen_ai.conversation.id` 关联的一组 trace | 会话 id 即 `{provider}:{nativeId}` |
| 回合 | 一个 trace | 以用户消息为界；traceId 由（会话 id，回合序号）确定性导出 |
| 模型调用 | `chat` span，kind CLIENT，回合的根 span | 一次模型调用携带 model、usage、起止时间与有序片段 |
| 工具调用 | `execute_tool <name>` 子 span，kind INTERNAL | 挂在发起它的模型调用下 |

来源是 LumenBox 的回合直接用它的 turnId 作 traceId，这样 planofplan 重建的 span 与 LumenBox 实时发的 span 落在同一个 trace 里。

选一回合一个 trace 而不是一会话一个 trace：与 LumenBox 对齐，且体积有界（大会话有一万六千条消息）。

### 3.2 属性词汇

| 类别 | 键 | 约定 |
| --- | --- | --- |
| 共有 | `gen_ai.operation.name`（`chat` / `execute_tool`）、`gen_ai.provider.name`（并列旧名 `gen_ai.system`）、`gen_ai.request.model`、`gen_ai.response.model`、`gen_ai.usage.input_tokens`（含缓存）、`gen_ai.usage.output_tokens`、`gen_ai.tool.name`、`gen_ai.agent.name` | 两边逐字一致 |
| 共有·缓存与推理 | `gen_ai.usage.cache_read.input_tokens`、`gen_ai.usage.cache_creation.input_tokens`、`gen_ai.usage.reasoning.output_tokens` | 取语义约定注册表里的名字；注册表已把它们标为 deprecated，所以 schemaUrl 与 LumenBox 一样固定在 1.37.0。LumenBox 目前用的是自定义的 `agentbox.usage.cache_*`，建议它加写这三个键（纯增量） |
| LumenBox 专有 | `agentbox.*` | round、attempt、prompt 三段哈希、缓存份额 |
| planofplan 专有 | `pop.*` | `pop.observation=reconstructed`、`pop.session.id`、`pop.source_ref`、`pop.parser.version`、`pop.duration.kind`、`pop.tool.result.error`、`pop.requirement.id`、`pop.commit.shas` |
| 可选内容 | 事件 `gen_ai.user.message` / `gen_ai.assistant.message` | 默认关，与 LumenBox 一致 |

`gen_ai.conversation.id` 按语义约定放会话 id。LumenBox 在这个键里放的是 turnId（它另有 `agentbox.conversation` 放会话 id），这是一个已知的语义差异，不影响按 traceId 关联。

### 3.3 口径

- **token**：`input_tokens` 是含缓存的总数，由台账四段相加得到。planofplan 的台账是非重叠四段；ZCode 入库未拆缓存的缺陷已由 INV-3629 修复，见 §6。
- **未知不是零**：计量状态沿用 LumenBox 的五态（complete、cache_unverified、cache_unknown、missing、invalid）。台账缺字段时 usage 为 Unknown，不做任何以字符数估算 token 的做法。
- **时长三态**：原生起止为 measured（如 ZCode 工具 part 的 `state.time`）；由日志时间戳推出为 bounded（上界，与 LumenBox 对引擎工具的口径一致）；都没有为 null。
- **首方优先**：一次模型调用只由一方发出带 usage 的 span。LumenBox 首方计量的调用，planofplan 不再导出带 usage 的 span。

### 3.4 实现（INV-3625）

代码：`src/trace-model.ts`（与存储无关的纯模型）、`src/trace-reader.ts`（读取与视图）、`src/server.ts`（HTTP）、`src/mcp.ts`（MCP）、`web/trace-chart.js` 与 `web/app.js`（web）。全部只读；L0 文件不重新解析，索引行逐行流式读取，算完 SourceRef 就丢掉正文。

**读取来源**

| provider | 调用边界 | 起止 | 用量 | 工具结果 |
| --- | --- | --- | --- | --- |
| zcode | 原生 sqlite：一条 assistant 消息就是一步、一次调用 | `time.created` → 台账完成时刻，measured；没有台账行时到 `time.completed`，bounded | 台账优先；台账没有的用原生 `tokens` | `state.status` 与 `state.time`，measured |
| 其它 | 索引行，以台账行为骨干 | 日志时间戳，bounded | 台账优先；索引行的 input / output | 未入索引，Unknown |

**台账骨干规则。** 两条相邻台账完成时刻之间的输出行归给后一次完成。实测（claude，一个会话 77,691 行、8,770 次响应，按 `message.id` 数）：一次响应写成两行以上，各行的时刻不同（中位相差 2 秒，p90 12 秒），台账时刻是最后一行的时刻，同一响应各行的 usage 相同。所以“相同时刻的行是一次响应”只对三分之一的响应成立，按它切会把一次响应拆成带重复用量的多个调用——第一版就是这样，654 个 claude 会话里只有 136 个的调用数等于台账行数；换成台账骨干规则后是 650 个。

台账首尾之外、离首尾超过 5 分钟的输出没有骨干（台账开始得晚，或索引比台账新），按用户消息与 compaction 切，边界内助手行的 (input, output) 变了也算新的一次调用。台账中间缺行时，缺的那次响应会并进后一次调用：少计，不多计。

**zcode 的回合边界**也取自原生：user 角色的消息里只有 `semantics.origin = real_user` 的是用户原话；todo 提醒、系统提醒、后台通知是运行时注入（实测一个长会话 6,131 条 user 消息里 1,140 条是注入），不是回合边界；`compact_summary` 是压缩事件；`origin = system` 的时间线事件不是模型调用。调用与边界按 part 在原生顺序里的位置归回合（已入索引的用 seq，没入索引的按前后邻居插值），不按时间——用户在工具运行期间排队的消息，创建时刻可早于上一步的完成时刻。

**对照不变量**（单测锁定）：`rows = matched + ledgerOnly`；`模型调用数 = matched + ledgerOnly + nativeUsage + unmeasured`。

**存储**：新增 `idx_usage_records_session (session_id, timestamp) WHERE session_id IS NOT NULL`。只加索引不改表，存量库下次打开时补上。

**出口**（同一份投影）：

- HTTP `GET /api/sessions/:id/trace?offset&limit&call_offset&preview`：聚合概览 `overview`、降采样后的 prompt 曲线 `chart`（最多 400 根柱）、一页回合 `turns`、`warnings`。
- MCP `read_session(view=trace, offset, limit, call_offset, call_limit, include_preview)`：同样的 `overview` 与 `turns`，不带 `chart`；整页受 24 KB 字节预算约束，放不下时先少给回合、再少给回合内的调用。
- 回合内的调用也分页：一个回合可能有上万次调用，`turns.next_call_offset` 指向续读处。
- 隐藏与墓碑会话两处都被拒绝（HTTP 404，MCP `isError`）。默认不含正文；`preview` 只给用户消息开头最多 160 个字符。

**实测**（2026-12-27，索引库只读快照，1,139 个有台账行的会话）：

| provider | 会话 | 调用数 = 台账行数 | 模型调用 | 台账行 |
| --- | --- | --- | --- | --- |
| claude | 654 | 650 | 78,661 | 78,656 |
| codex | 220 | 220 | 121,350 | 121,350 |
| dsh | 46 | 46 | 5,857 | 5,857 |
| grok | 61 | 61 | 3,291 | 3,291 |
| workbuddy | 96 | 92 | 3,888 | 3,884 |
| zcode | 62 | 25 | 46,522 | 6,456 |

- 对照不变量零违例。18 个最大的会话里 67,430 个 SourceRef 全部能被 `read_message` 原样校验。
- claude `af5ada9d`：投影 8,745 次调用 = 台账 8,745 行，工具调用 8,675 次，与直接数 L0 得到的 8,675 个 `tool_use` 一致。zcode `sess_739caa89`：303 = 303，其中 302 次 measured。
- 字节预算：18,528 次调用的 codex 会话，MCP 一页 23.7 KB；HTTP 从 15 MB 降到 279 KB。
- L0 只读：zcode 原生库的私有副本在读取前后 sha256 相同；claude 的三个源日志 sha256 相同。WAL 模式下只读连接会用到同目录的 `-shm`，与现有 transcript 读取路径一样。
- 读取耗时：平均约 40 ms 一个会话；最大的 zcode 会话（9,192 次调用）热读 0.44 秒。

**已知边界**

1. claude 与 codex 的工具结果不在索引里，失败数是 Unknown（null）。INV-3626 把工具结果的成败入索引后，这里自动变成已知，模型不用改。
2. zcode 的台账只覆盖原生库的一小部分（原生库约 6.98 万次模型调用，台账 8,463 行）：model-io 日志随会话结束被删，台账只收到还活着的那部分。投影对这部分用原生 `tokens` 补齐（`usage.source = native`），台账本身的缺口不在本项范围。
3. 索引里几乎没有输出的会话（如部分 codex 会话只有台账行）整段落在一个回合里。
4. 每次请求都重新装配整个会话的轨迹，没有缓存。

## 4. 分期

| 期 | 合同 | 交付 |
| --- | --- | --- |
| 0 | ZCode 用量口径缺陷（INV-3629，PR #163） | `parseZcodeRecord` 入库前拆缓存；旧行按签名就地修正（zcode 的 model-io 日志随会话结束被删，重扫回填不了） |
| 0b | ZCode 日志被原地重写后历史行被删（INV-3630，PR #164） | zcode 重扫时不再按文件删除，只做 upsert；其它 provider 保留“删后重写” |
| 1 | INV-3625 轨迹投影（已实现） | 与存储无关的纯数据模块；`GET /api/sessions/:id/trace`；MCP `read_session` 的 trace 视图；web 会话轨迹视图与 Overview。见 §3.4 |
| 1b | INV-3626 消息索引标志 | 工具结果的成败、字节数、时长；消息的回滚 / 压缩状态；`message_search` 的 `tool_error` 过滤 |
| 2 | INV-3627 OTLP 导出 | 一个编码器、三个出口（MCP、HTTP、CLI）加可选的 HTTP 推送；`local` / `published` 两种形态 |
| 3 | INV-3624 provider lumenbox | LumenBox 的 `usage.jsonl`、`conversation.jsonl`、`turns.jsonl` 作为只读 L0 源 |
| 4 | INV-3628 委派引擎关联 | 来源分类、`agentbox.*` 关联属性、未计量委派的闭合 |

依赖：INV-3627 阻塞于 INV-3625；INV-3628 阻塞于 INV-3627 与 INV-3624。

## 5. 不变量

1. 首方优先，不重复计量。一个会话若已回链到 LumenBox 的 delegate 记录，planofplan 台账只收引擎日志一侧。
2. 未知不是零。
3. 重建的 span 一律带 `pop.observation=reconstructed`，不和首方 span 混淆。
4. 日志时间戳推出的时长是上界。
5. 默认导出只含 id、模型与 token 数，不含正文。推送载荷可能带正文时目录 0700、文件 0600。
6. 导出永不阻塞 HTTP 与 SSE：在独立的有界队列执行，投递失败对调用方不可见。
7. L0 只读。LumenBox home 下的文件没有稳定契约，解析必须防御并用 `FORMAT` 版本门控。

## 6. ZCode 用量口径缺陷

`src/usage.ts` 写明的存储不变量：OpenAI 语义的 prompt 含 cached 与 cache_creation，入库前用 `splitCachedInput` 拆成非缓存输入加 cached，`costFor` 据此直接计价。

这是一次回归。2026-11-10 之前 `costFor` 在计价时对所有非 claude 的 provider 做 `input − cached`，zcode 行的成本是对的，只是 input 列没拆。提交 `ea77f27`（“OpenAI 语义 input 拆列统一口径”）把拆分从计价时挪到入库时，给 codex 加了 `splitCachedInput`，漏了 zcode 的 `parseZcodeRecord`。此后 zcode 行既存了含缓存的 input，又按它计价。

修法有两半，缺一不可：

- **新行**：`parseZcodeRecord` 入库前拆缓存。
- **旧行**：每次刷新先按签名就地改写——`provider = zcode`、`cached + cache_creation > 0`、`cached + cache_creation ≤ input`、`total = input + output` 的行，把 input 减去缓存两段并重算成本。修正后的行 `total` 等于四段之和，不再命中签名，所以重复执行是幂等的。

没有采用“扫描状态升版 → 重扫”：zcode 的 model-io 日志只在会话存活期间存在，本机 8,334 行 zcode 记录的 127 个源文件里 124 个已被删除，重扫最多只能修到当时仍开着的会话。

本机实测（2026-12-25，索引库快照，60 天窗口）：zcode 5,376 行，修正前只有 214 行满足“总数 = 四段之和”，修正后全部满足；成本合计 $750.15 → $170.61。

| 模型 | 行数 | 修正前 | 修正后 |
| --- | --- | --- | --- |
| glm-5.3-flash | 2,334 | $277.97 | $99.41 |
| glm-5.3 | 692 | $168.59 | $21.13 |
| glm-5.4 | 866 | $148.76 | $19.95 |
| GLM-5.4 | 368 | $80.78 | $10.82 |
| GLM-5.3 | 532 | $61.28 | $12.22 |
| GLM-5.3-Flash | 584 | $12.78 | $7.09 |

这个缺陷同时会阻塞 OTLP 导出：`input_tokens` 会被重复加上缓存。

两点相邻的事实，不属于这个缺陷：

- 同一个模型在日志里有两种大小写（`glm-5.3-flash` 与 `GLM-5.3-Flash`），价格快照区分大小写，大写名命中快照里另一档价。修正前后都是如此。
- zcode 会在会话存续期间原地重写 model-io 日志，丢掉较早的记录（触发条件未查明）。刷新按“文件 + 时间窗”删旧行、只回填文件里现有的内容，被丢掉的那部分历史行会从索引里消失，而 L0 已经没有它了。已由 INV-3630 修复：zcode 重扫时不再按文件删除，只做 upsert。

## 7. LumenBox 侧需要的配合

不在本仓库范围内，记录为对接前提：

- **远程 MCP 条目**：`mcpServers` 现在要求有 `command`（`src/config.ts:517`），纯 `url` 条目会被忽略。放开后 LumenBox 的 agent 可以直接用 planofplan 的只读 MCP 查跨 harness 的历史。临时办法是 stdio 桥接命令。
- **稳定接口**：把 `usage.jsonl` 的记录形状纳入稳定接口。LumenBox 的文档本来就把这份格式定位为给外部 collector 拉取的。
- **引擎 transcript 出箱**：只读挂载到宿主机，或随 `audit export` 导出。host 目前刻意不读，属于 LumenBox 的设计决策。INV-3628 以此为前提。
- **可选对齐**：加写注册表里的缓存 token 键名；工具 span 的 kind（LumenBox 对所有 span 都用 CLIENT）。

## 8. 不做的事

- 不引入 USF / ATIF / STS 作为导出格式。
- 不做自包含无损存储：与 L1 可随时删除重建、60 天裁剪相悖。
- 不做多机同步。
- 不以字符数估算 token 当计量（与 INV-914 一致）。
- 不改 LumenBox 仓库。
