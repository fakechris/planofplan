# Token 台账 schema 对照：planofplan `usage_records` × Orbital ledger

> 来源：INV-1253。Orbital 侧只读 `zqiren/Orbital` 钉定提交
> `bc206f7a43eac411a76bdc1fe8981165234e8111`（GPL-3.0，**只引用事实，不复制代码**）；
> 我方侧以 main `cfded00` 为准，行号均指该提交。真实数据核验见 §4、§7（只读快照，L0 零写入）。
>
> 制度（同 `session-format-sources.md`）：**动某家 provider 的 token 取数时，必须在同一次
> 变更里更新 §3 对应行和「已验证」日期。** 两类语义（加性 / 子集）认错一家，派生美元就
> 偏一个数量级，而且不会报错。

## 1. 两边的事实

### 1.1 Orbital

- **设计规则**（`agent_os/budget/ledger.py:15-25`）：token 是存储的事实；台账里不存美元，
  成本是读取时按费率表派生的视图；四个 token 字段互不相交；append-only；写失败只告警，
  绝不影响 agent loop。
- **行格式**（`ledger.py:103-121`）：一次 LLM 响应一行，扁平记录
  `{ts, session_id, source, provider, model, uncached_input, cache_read, cache_write, output}`
  外加可选的 `reported_cost` / `reported_cost_currency`——provider 上报的成本，原样保存、
  原样展示，不用自己的费率重算（`ledger.py:87-93`）。`source` 区分 management 与
  `subagent:*`，子 agent 的行只进展示、不进预算执行（`ledger.py:47-53`）。
- **归一化是进台账的唯一入口**（`agent_os/budget/normalize.py`）。provider 只分两种语义：
  - OPENAI_COMPAT，**子集语义**（`normalize.py:17-26`、`:120-129`）：
    `cache_read_tokens ⊆ input_tokens`，所以 `uncached_input = max(0, input_tokens − cache_read_tokens)`，
    `cache_write = 0`。
  - ANTHROPIC，**加性语义**（`normalize.py:28-35`、`:131-138`）：`input_tokens` 本来就不含
    缓存，原样拷贝。
  - 语义由 provider 的 `sdk` 属性决定（`normalize.py:60-77`）；不认识的 sdk 抛错，不静默跳过。
  - `total` 是四段之和的派生属性，用来做不相交断言（`normalize.py:96-99`）。
- **成本在查询时派生**（`ledger.py:541-660`）：`spend()` 按 (provider, model, source) 先累加
  四段，再乘**当前**费率；费率不落进台账，改价会改变历史事件的成本（文档写明这是有意的）。
  费率解析有全局兜底：没有价格数据的模型按 3.0 / 15.0 USD 每百万计
  （`agent_os/agent/pricing.py:112-115`、`:312-324`），并带逐字段的 origin（override / default，
  `pricing.py:416-487`）。
- **未知不当零的一处**：汇率换算里不认识的币种对返回 `None`，调用方把这一片标注出来并从
  换算合计里剔除（`ledger.py:516-539`）。
- **写入**：`append_event` 永不抛（`ledger.py:183-209`）；三个 append 方共用一个事后钩子
  （`ledger.py:124-180`）。

### 1.2 planofplan

- **表**：`usage_records`（`src/db.ts:164-185`）：`id, day, timestamp, provider, model,
  session_id, project, source_file, input_tokens, cached_input_tokens,
  cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
  billable_tokens, estimated_cost_usd, source, confidence, fetched_at, updated_at`。
  它是可重建的 L1 投影，真相源是各家 L0 日志。
- **行**由 `record()` 产出（`src/usage.ts:238-279`）；`total_tokens` 取来源给的值，没有就是
  四段之和（`usage.ts:87-88`、`:271-276`）。**`reasoning_output_tokens` 是 `output_tokens`
  的子集，是细分而不是第五段**：不进合计、不单独计价（`usage.ts:81-97`、`:216-236`）。
- **子集语义的拆分**：`splitCachedInput`（`usage.ts:211-214`）与 Orbital 的 OPENAI_COMPAT
  规则同形，多两点：把 cache creation 也算进重叠部分，重叠额钳在 `input` 以内。
- **美元**：`costFor`（`usage.ts:216-236`）= 四段 × 价格，价格回退链是 LiteLLM 快照 →
  家族正则 → null。结果在**入库时**写进 `estimated_cost_usd`，之后不随价格表变化。
- **聚合**：`aggregateKey`（`usage.ts:1008-1043`）逐列求和；`estimatedCostUsd` 只累加非空值
  （`:1039`），`buildPlanUsageSummary` 只要桶里有一条有价就给出合计（`:1092`）。
- **来源标签**：`source` = local / official，`confidence` = measured / official
  （`src/types.ts:162-163`）。

## 2. 字段对照

| Orbital 台账 | planofplan `usage_records` | 说明 |
| --- | --- | --- |
| `uncached_input` | `input_tokens` | 非缓存输入。子集语义的来源在入库前拆开 |
| `cache_read` | `cached_input_tokens` | |
| `cache_write` | `cache_creation_input_tokens` | 原生日志没有这个字段的来源记 0 |
| `output` | `output_tokens` | 含 reasoning |
| （无） | `reasoning_output_tokens` | output 的子集；不进合计、不单独计价 |
| `total`（派生属性） | `total_tokens` | 四段之和；来源带 total 时取来源值 |
| （无） | `billable_tokens` | 仅 official 来源 |
| （无；另有 `reported_cost`） | `estimated_cost_usd` | local：入库时按价格表派生并物化；official：厂商上报值 |
| （无） | `source`、`confidence` | 来源与置信度标签 |
| `source`（management / `subagent:*`） | （无对应） | Orbital 用它把子 agent 排除在预算执行之外；我们没有预算执行面 |
| `ts`（ISO UTC） | `timestamp`（毫秒）+ `day`（本地时区日桶） | |
| `session_id` / `provider` / `model` | 同名 | |
| 工作区（台账文件所在目录） | `project` | |

## 3. 各来源的原生字段与语义

「语义」一列：**加性** = 原生 input 不含缓存，直映；**子集** = 原生 input 含缓存，入库前
`splitCachedInput`。

| provider | 原生日志位置 | 原生字段 → 我方列 | 语义 | 代码 | 已验证 |
| --- | --- | --- | --- | --- | --- |
| claude | session JSONL `assistant.message.usage` | `input_tokens` → input；`cache_read_input_tokens` → cached；`cache_creation_input_tokens` → cache write；`output_tokens` → output | 加性 | `usage.ts:948-1006` | 2026-12-29 |
| codex | rollout `event_msg/token_count.info.last_token_usage`（没有时用 `total_token_usage` 差分） | `input_tokens`（含缓存）→ 拆成 input + cached；`cached_input_tokens`；`output_tokens`；`reasoning_output_tokens` | 子集 | `usage.ts:824-938` | 2026-12-29 |
| zcode | model-io 日志 `response.usage` | `inputTokens`（含缓存）→ 拆；`cacheReadTokens`；`cacheWriteTokens`；`outputTokens`；`reasoningTokens` | 子集 | `usage.ts:399-440` | 2026-12-29 |
| kimi-cli | `usage.record` 行的 `usage` | `inputOther` → input；`inputCacheRead`；`inputCacheCreation`；`output` | 加性 | `usage.ts:460-492` | 2026-12-29 |
| grok-cli | `logs/unified.jsonl` 的 `ctx` | `prompt_tokens`（含缓存）→ 拆；`cached_prompt_tokens`；`completion_tokens`；`reasoning_tokens` | 子集 | `usage.ts:501-545` | 2026-12-29 |
| dsh | `~/.dsh/sessions/**/session.jsonl.zstd`（新版 `session.v3` / `session.v4`）的 `assistant/message.data.usage` | `inputTokens`（未命中部分）；`cacheReadTokens`；`cacheWriteTokens`；`outputTokens`；`reasoningTokens` | 加性 | `usage.ts:584-615` | 2026-12-29 |
| workbuddy | `function_call` 行的 `providerData.usage` | `inputTokens`（全量 prompt）− `inputTokensDetails[].cached_tokens` → input；`cached_tokens` → cached；`outputTokens`；`outputTokensDetails[].reasoning_tokens` | 子集 | `src/workbuddy-session.ts:140-169` | 2026-12-29 |
| minimax-code | `messages.jsonl` 的 `assistant.message.usage` | `input`；`cacheRead`；`cacheWrite`；`output` | 加性 | `src/minimax-code-session.ts:143-164` | 2026-12-29 |
| antigravity | `conversations/<uuid>.db` 的 `gen_metadata` protobuf | field 2 = input（未缓存）；field 5 = cache_read；field 3 = output（含思考）；field 4 = cache_write（弃用，不读） | 加性 | `src/antigravity-usage.ts:5-9`、`usage.ts:1379-1408` | 2026-08-31（本机无数据） |
| factory / droid | — | 本地转录没有逐请求用量，不入账 | — | `usage.ts:659-663` | — |
| official | Anthropic / Factory 组织级 Analytics | `tokens.{input, output, cache_read, cache_creation}`；`estimated_cost.amount` 是厂商上报的美元 | 加性 | `src/official-usage.ts:25-78` | 本机未启用 |
| official（codex） | 官方用量桶 | 只有总量，四段全 0；带 `source = official` 标签 | — | `src/official-usage.ts:236-262` | 本机未启用 |
| orbital（#181，在途） | `{workspace}/orbital/ledger/usage.jsonl` | 四段 1:1 | 加性 | `src/usage.ts`（#181） | 夹具（本机无 Orbital） |
| lumenbox（#171，在途） | LumenBox usage ledger | `inputTokens` / `cacheReadTokens` / `cacheWriteTokens` / `outputTokens` 1:1 | 加性 | `src/usage.ts`（#171） | 夹具 |

**真实数据对语义的核验**（只读，只看数字）：

- dsh：一个近期会话（`deepseek-v4-flash`）180 行用量里 178 行
  `cacheReadTokens > inputTokens`（如 input 122、cacheRead 222,336）。子集语义不可能出现
  这种数，确认加性；`reasoningTokens` 每行 ≤ `outputTokens`。
- kimi-cli：抽样 `inputOther` 2,508 / `inputCacheRead` 7,680，同上，加性。
- codex：`cached_input_tokens ≤ input_tokens`，`total_tokens = input_tokens + output_tokens`，
  子集。新版日志多了 `cache_write_input_tokens`：它是 input 里与缓存读不重叠的一部分（ccusage #1617
  的真实样本 `input 935,040 = 缓存读 875,306 + 缓存写 57,610 + 未缓存 2,124`，`input + output = total`），
  INV-3952 起映射到 cache write 并按子集语义从 input 里扣掉（PR #184，在途）；本机该字段全为 0。

**计费差异为什么必须拆**：按我方价格表（`usage.ts:167-203`），cache read 是输入价的
2.5%–25%（多数 5%–10%），cache write 多为输入价的 125%–130%（Anthropic、DeepSeek、Kimi、
GLM、MiniMax），gpt-5 系等于输入价，grok-4.7 与混元 hy4 没有这个价。把缓存混在 input 里，要么
缓存按全价再计一遍，要么为了对账不敢给缓存折扣。实测：codex 拆分修复之前的 42,170 行
旧行，按"缓存不打折"重算是 $27,968，按不相交口径重算是 $3,709，差 7.5 倍。子集语义的
来源（codex、zcode、grok-cli、workbuddy）原生日志没有 cache write 字段；加性语义的来源
（claude、kimi-cli、dsh、minimax-code）有。

## 4. 三个校准点

### 4.1 token 分类不相交——设计成立，存量数据有三类例外

设计上两类语义各有明确处理，`total = 四段之和`，reasoning 不进合计。与 Orbital 的差别
只有两处，都是有意的：保留 reasoning 细分（Orbital 没有）；子集拆分把 cache creation 也
从 input 里扣掉。

存量（只读快照，2026-12-29，`source = local` 共 350,704 行）：

| 现象 | 行数 | 时间范围 | 性质 |
| --- | --- | --- | --- |
| codex「幻影」行：四段全 0，只有 `total_tokens`（3 万–9.8 万） | 487（合计 27,456,572 token） | 2026-10-13 → 12-29 | **缺陷**，修复见 PR #184（在途，§5 G1）；12-30 复查已增至 497 行 |
| codex 旧行：input 仍含缓存，`total = input + output` | 42,170（缓存 6.08B） | 2026-08-14 → 11-02 | 拆分修复前入库，没有自愈（§5 G2） |
| grok-cli 旧行：同上 | 318 | 2026-09-09 → 10-09 | 同上（§5 G2） |
| zcode 旧行：同上 | 7,917 | 2026-08-30 → 12-29 | main 已有自愈（INV-3629）；线上 daemon 还是 `a140fb0`（早于修复），新行仍在产生，部署后第一次刷新自愈 |

幻影行的来源：codex 在上下文压缩之后发一条**不是用量**的 `token_count` 事件，
`last_token_usage` 四段全 0、`total_tokens` 是压缩后的上下文长度，累计值不变。
扫描器的 `hasTokens()` 把 `totalTokens > 0` 也算作有量（`usage.ts:144-151`、`:914`），
于是出了一条只有总量的记录。它的成本是 0 或 Unknown（四段全 0），但总量进了所有
token 合计。

其余：claude 141,846 行、minimax-code 27,352 行、kimi-cli 21,734 行、dsh 5,857 行、
workbuddy 4,183 行全部满足 `total = 四段之和`；全库没有负数；`reasoning > output` 0 行。
kimi-cli 有 14 行 input = 0 而 cached > 0（整段 prompt 命中缓存），合法。

### 4.2 美元只作派生视图——成立；与 Orbital 的差别是派生时机

- local 行的美元全部由 `costFor` 从四段派生；来源里的美元不入账（Claude 的 `total_cost_usd`
  不读；Orbital 台账的 `reported_cost` 不读，见 #181）。
- official 行的 `estimated_cost_usd` 是厂商上报值（`official-usage.ts:59-72`），用
  `source` / `confidence` = official 区分——等价于 Orbital 的 `reported_cost`，只是放在
  同一列里。
- 差别：Orbital 在查询时按**当前**费率派生、不落盘；我们在入库时派生并把结果**物化**在
  `estimated_cost_usd`。后果是刷新价格表、修正价格都不回溯历史行，要靠自愈逐行重算
  （zcode 的自愈就是这么做的）。这是取舍，不是缺陷；记在 §5 G6 供后续决定。

### 4.3 未知价格显示 Unknown——记录级成立，聚合级不完整

- 记录 / 模型级成立：没有价格的模型 `estimated_cost_usd` 为 null，页面显示 `--`
  （`web/app.js:3151-3158`）。没有兜底费率——这一点比 Orbital 严：Orbital 对没有价格
  数据的模型按 3.0 / 15.0 USD 兜底（`pricing.py:112-115`），按我们的守则属于捏造价格，
  **不借**。
- 聚合级不完整：合计只累加有价的记录，无价记录被静默剔除，没有任何"未计价"的说明
  （`usage.ts:1039`、`:1092`；`usage_summary` 只在有价时输出成本那一行，`src/mcp.ts:137`）。
  近 30 天的真实占比：

  | provider | 有价 token | 无价 token | 无价占比 | 无价的模型 |
  | --- | --- | --- | --- | --- |
  | codex | 313M | 8,333M | **96.4%** | gpt-6.3-astra、gpt-6.2-astra / sol、codex-auto-review |
  | grok-cli | 232M | 24M | 9.3% | grok-4.6 |
  | workbuddy | 110M | 2M | 2% | fast-model |
  | claude、minimax-code、kimi-cli、zcode、dsh | 全部有价 | 0 | 0% | — |

  codex 的"估算成本"只覆盖 3.6% 的用量，页面上没有任何提示。Orbital 在汇率换算上的
  做法可以借：不认识的那一片标注出来、从合计里剔除，而不是悄悄少算（§5 G3）。
- 另有一个记录级看不出来、聚合级才暴露的问题：**美元来自哪一层价格没有记录**。近 30 天
  存储的 $5,627 里 $4,573 来自 LiteLLM 快照，$1,054（18.7%）来自家族正则兜底——
  kimi-cli、zcode、grok-cli、workbuddy 四家的美元**全部**是家族兜底价（模型名不在快照
  里），页面和记录上都无法与快照价区分。Orbital 的 rate origin 是这个问题的对应物
  （§5 G4）。

## 5. 差距清单（本项不改代码，各自立项）

| # | 差距 | 证据 | 影响 | 立项 |
| --- | --- | --- | --- | --- |
| G1 | codex 压缩后的非用量 `token_count` 事件被记成用量 | §4.1；`usage.ts:914` 的 `hasTokens` 把 `totalTokens > 0` 也算有量 | 487 行、27.5M 幻影 token 进了合计 | INV-3952（缺陷）：扫描器只在四段有量时出行，清理存量行——PR #184（在途） |
| G2 | codex / grok-cli 拆分前的旧行没有自愈 | §4.1；自愈只筛 `provider = 'zcode'`（`src/db.ts:1927-1965`），而筛选条件对这两家的旧行同样精确命中 | 42,488 行 input 含缓存：页面 input 偏高、`total ≠ 四段之和`；存储的美元是当时口径算的 | INV-3953（缺陷）：把自愈推广到这两家——PR #185（在途，基底 #166）。副本实测：原有价的 codex 行 $1,811 → $661；另有 17,961 行（`gpt-6-astra`、`gpt-6.1-sol`）入库时家族价尚未入表、是 Unknown，重算后计出 $1,898——重算会改写历史美元，这是 G4 的一部分 |
| G3 | 聚合成本不披露无价部分 | §4.3 | codex 96.4% 的用量无价，却只显示一个合计数 | INV-3954（改进，候选）：`usage_summary` 与页面合计带"未计价 token / 行数" |
| G4 | 美元的价格来源（快照 / 家族兜底）不可见 | §4.3 | 18.7% 的美元是兜底价，与快照价无法区分 | INV-3955（改进，候选）：聚合层标出兜底价的占比 |
| G5 | codex `cache_write_input_tokens` 未映射 | `usage.ts:81-97` 只读 `cache_creation_input_tokens` | 实测两份 rollout 共 6,533 个事件该字段全为 0，当前无影响 | 随 INV-3952 映射并加夹具——PR #184（在途） |
| G6 | 美元物化，价格刷新不回溯 | §4.2 | 修价要靠自愈 | 未立项：设计取舍，另议是否改为报表时派生 |

## 6. 不借的

- Orbital 的全局兜底费率（3.0 / 15.0 USD）：违反"零捏造价格"。
- `source` 过滤的预算执行语义：我们没有预算执行面。
- 台账文件本身（JSONL append-only）：我们的真相源是各家 L0 日志，`usage_records` 是可重建
  的 L1 投影；稳定 id 加文件级替换 / 追加已经覆盖了幂等。

## 7. 核验方法

- 时间：2026-12-29 PST（2026-12-30 UTC）。我方代码：main `cfded00`；线上 daemon：
  `a140fb0`。价格表：线上 `pricing-snapshot.json` 的副本。
- 只读快照：`sqlite3 -readonly ~/.planofplan/planofplan.db ".backup <tmp>/snapshot.db"`，
  全部查询在快照上做，用完删除。L0 日志只读、只看数字，不输出会话内容。
- 不变量审计：

  ```sql
  SELECT provider, COUNT(*) AS n,
    SUM(total_tokens = input_tokens + cached_input_tokens
      + cache_creation_input_tokens + output_tokens) AS total_eq_sum4,
    SUM(reasoning_output_tokens > output_tokens) AS reasoning_gt_output,
    SUM(estimated_cost_usd IS NULL) AS cost_null
  FROM usage_records WHERE source = 'local' GROUP BY provider;
  ```

- 幻影行：`provider = 'codex' AND input_tokens = 0 AND cached_input_tokens = 0
  AND cache_creation_input_tokens = 0 AND output_tokens = 0 AND total_tokens > 0`。
- 旧行：`cached_input_tokens + cache_creation_input_tokens > 0
  AND total_tokens = input_tokens + output_tokens`。
- 价格来源分层：对每行用 `modelPriceFor(model)` 判定——有值是快照；无值而存储成本非空是
  家族兜底；存储成本为空是 Unknown。
