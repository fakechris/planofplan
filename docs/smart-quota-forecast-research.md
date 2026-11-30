# 智能额度预测调研：Droid / AGY / joy 与多窗口预测方法

> 调研日期：2026-11-29
>
> 范围：只调研公开官方文档、官方 OpenAPI 与官方产品页；不修改业务代码，不调用任何写任务接口。
>
> 证据标签：
>
> - **已确认**：可由官方一手资料直接支持。
> - **待验证**：官方资料缺失、表述模糊、账号/套餐相关，或需要真实账号响应验证。
> - **设计建议**：面向 planofplan 的预测产品或算法建议，不是供应商规则。

## 0. 执行摘要

### 0.1 最重要的结论

| 服务 | “两个”究竟指什么 | 时间窗口 | 共享关系 | 官方可读取额度 |
| --- | --- | --- | --- | --- |
| Google Antigravity（AGY） | **两个模型组**：Gemini models；Claude and GPT models | 每组有 **5 小时 + 周** 两个窗口；Free/Plus 的 5 小时资格见下文限定 | 同组模型共享；两组分别展示计数器 | 官方文档只承诺 Settings 页面与 CLI `/usage`；**未公开个人订阅额度 REST API 或额度响应 headers** |
| Factory Droid | **两个模型池**：Standard；Droid Core | **每池各有 5 小时 / 7 天 / 30 天**，共 6 个计数器 | 三个时间窗口独立；Standard 与 Core 的计数器分开；跨池计费耦合细节仍待验证 | 官方 OpenAPI 已公开 `GET /api/billing/limits`，返回两池的百分比、窗口结束时间与剩余秒数 |
| joy | **未知** | 未知 | 未知 | 未知；JoyCode、Jules、Codex 都只是候选，不能凭昵称认定 |

AGY 的组名来自官方 CLI 文档：Gemini models（示例为 Gemini Flash / Gemini Pro）与 Claude and GPT models；同组模型共享周限额和五小时限额。[G3]

Droid 的当前个人付费套餐不是“两个窗口”，而是“两个模型池 × 三个独立滚动窗口”。官方个人套餐页列出 5 小时、7 天、30 天；官方 OpenAPI 又明确返回 `limits.standard` 与 `limits.core`，每池都含 `fiveHour`、`weekly`、`monthly`。[F1] [F4]

### 0.2 对产品边界的影响

用户已选择 MVP「只提示预计剩余」。因此本报告的推荐输出仅包含：

- 当前已用/剩余；
- 观测到的消耗速度；
- 预计用尽时间；
- 重置前预计剩余；
- 可能失效的额度与概率；
- 置信度、数据新鲜度与证据来源。

**MVP 不输出“应该加速消耗”“应该降速”“应该切换模型”等行动建议。** 达标所需速率与目标利用率仅放在第 5.8 节，作为未来可选扩展。

### 0.3 关键未知项

1. AGY 五小时与周窗口的**锚点、是否连续滚动、周重置时区**未在官方文档说明。
2. AGY 个人订阅额度的私人后端 endpoint、JSON schema、headers 未公开；不能把第三方逆向路径当作官方契约。
3. Droid 官方一边称窗口为 rolling，一边描述“首次使用开始计时、窗口结束后重置”，并返回单一 `windowEnd`；**连续补充额度还是窗口末整体重置**仍需真实账号观测。
4. Droid Core 与 Standard 的计数器分开已确认，但 Core 是否同时扣减 Standard 配额，官方文字不足以完全证明。
5. “joy”没有足够信息映射到唯一产品。

## 1. 证据标准与研究限制

- 供应商规则只采用官方文档、官方 OpenAPI、官方定价/帮助页。
- 仓库既有 CodexBar/onWatch 等第三方实现只用于发现线索，不作为供应商规则证据。
- 本轮未登录用户账号，未发起真实配额请求；所有“接口可用”均指**官方契约存在**，不代表本机账号已实测。
- 网页搜索集成本轮不可用；候选产品通过官方站点直连与搜索摘要发现，再回到官方页面核实。
- 官方页面会变化，本文结论应随文档版本或真实账号响应重新校验。

## 2. Google Antigravity（AGY）

### 2.1 套餐与窗口：已确认

| 套餐/计费模式 | 官方确认的额度结构 | 备注 |
| --- | --- | --- |
| Google AI Ultra | 最高额度，**每 5 小时刷新**；最高周限额 | 未公布绝对容量 |
| Google AI Pro（付费） | 较高额度，**每 5 小时刷新，直到达到周限额**；较高周限额 | 5 小时窗口受周窗口约束 |
| Google AI Pro 试用 | 额度和模型集合不同于付费 Pro，受可用容量影响 | 试用种类较多，精确双窗口容量未公布 |
| Free / Google AI Plus | 有意义的额度，**按周刷新**；有周速率限制 | 官方 Plans 页没有明确承诺 Free/Plus 的五小时额度 |
| Google Workspace 默认登录 | 有限 starter quota | 不是个人 Pro/Ultra 配额 |
| Pay As You Go | 按 token 计费，**无 included quota** | 不是订阅额度预测场景 |
| Gemini Enterprise Standard / Plus | 第一方 Gemini 模型使用 pooled edition seat credits；第三方合作模型按 token 计费 | 与个人套餐不是同一配额体系 |

来源：Google Antigravity Plans [G1]、FAQ [G6]、Pay As You Go [G5]、Enterprise [G7]。

**已确认的付费个人套餐核心规则**：Pro/Ultra 的五小时额度会刷新，但 Pro 的五小时刷新只持续到周限额达到为止。因此五小时与周窗口不是彼此独立的“两份可相加额度”。[G1]

**待验证**：Free/Plus 是否实际存在五小时计数器。通用 `/usage` 文档描述了每组五小时与周窗口，但 Plans 页对 Free/Plus 只明确写周额度；不能把通用 UI 描述直接扩展为所有套餐的保证。[G1] [G3]

### 2.2 模型分组与共享额度：已确认

官方 CLI `/usage` 文档明确写道：

- 面板按模型组显示剩余额度；
- 示例组为 **Gemini models（Gemini Flash and Gemini Pro）**；
- 另一组为 **Claude and GPT models**；
- **同组模型共享周限额和五小时限额**。[G3]

官方模型选择页也分别展示 “Gemini Models” 与 “Claude and GPT models” 的 Weekly / Five Hour 剩余百分比。[G2]

因此：

| 模型组 | 组内共享 | 组间关系 |
| --- | --- | --- |
| Gemini models | 是，共享该组五小时与周窗口 | 官方 UI 分别展示两组计数器；不是同一个合并百分比 |
| Claude and GPT models | 是，共享该组五小时与周窗口 | 同上 |

**重要纠正**：AGY 当前官方文档没有把第一组称为 “Standard”。“Standard” 是 Droid 的模型池名；AGY 的官方组名是 “Gemini models”。[G3] [F4]

**待验证**：

- 具体模型到组的映射会随模型上下架/新增变化，应以账号内 `/usage` 与模型目录为准；官方模型页也注明部分模型将于 2026-11-30 移除。[G2]
- Orchestrator 同时使用 planner 与 executor，但官方文档没有说明一次 Orchestrator 任务在两个模型组间如何扣减。[G2]
- Enterprise 的 Claude 请求会伴随第一方 Gemini 后台协调模型，可能产生第一方 token 消耗；这是 Enterprise 规则，不能直接套用到个人套餐。[G7]

### 2.3 重置规则：已确认与待验证

**已确认**：

- Ultra：额度每五小时刷新，另有最高周限额。[G1]
- 付费 Pro：额度每五小时刷新，直到周限额达到；达到周限额后，不能继续依赖五小时刷新。[G1]
- Free/Plus：按周刷新，并有周速率限制。[G1]
- 本次官方个人套餐文档未列出月窗口，不能假设 AGY 存在月配额。[G1]
- 配额大小主要与可用容量及 Agent 完成工作量有关，复杂任务可能消耗更多；官方明确说限制可能调整。[G1]

**待验证**：

- 五小时是固定周期、首次使用后五小时、还是滑动窗口；官方未说明。
- 周窗口的锚点、时区、是否自然周重置；官方未说明。
- 未使用额度是否滚存；官方个人 Plans 页未说明。
- 周限额达到后，五小时计数器是否仍显示刷新或冻结；需真实账号观测。

### 2.4 额度 API、headers 与公开/私人边界

| 表面 | 官方状态 | 能否作为个人订阅额度自动采集契约 |
| --- | --- | --- |
| Antigravity App **Settings** | 官方说明可查看跨模型 baseline quota usage | 可人工查看；未公开机器可读 API [G1] |
| Antigravity CLI `/usage` 或 `/quota` | 官方 TUI 命令；打开时从本地与 backend 刷新模型配置和额度状态 | 官方支持的人机界面；**未文档化 headless JSON 输出或稳定 schema** [G3] |
| CLI `/credits` 与 statusline | 官方支持查看 AI Premium credits | credits 是超额余额，不等同于 baseline quota [G4] |
| 个人订阅额度 REST endpoint | 本次官方文档/索引中未发现 | **未知/未公开** |
| 额度响应 headers | 本次官方文档中未发现 | **未知/未公开** |
| Gemini Developer API | 公开 API，按 project 的 RPM/TPM/RPD 等限制；RPD 在太平洋时间午夜重置；超限返回 `429 RESOURCE_EXHAUSTED` | 是另一套 API 配额，不是 AGY 订阅额度 [G8] |
| Gemini Enterprise / Pay As You Go | 官方公开 Cloud 项目、IAM 与 endpoint 文档 | 企业/API 计费体系，不是个人 Pro/Ultra 额度 [G5] [G7] |

**合规风险（已确认）**：AGY FAQ 明确说，使用第三方软件/工具/服务通过 Antigravity 登录访问产品违反 Terms of Service；在第三方 coding agent 中包装 `agy` 或自动轮换账号也不受 consumer plan 支持。官方建议第三方 coding agent 使用 Gemini Enterprise 或 Google AI Studio API key。[G6]

因此，planofplan 若考虑 AGY 自动采集：

- 不能把私人逆向 endpoint 描述为“官方 API”；
- 不能把 cookie/OAuth 私人路径当作稳定契约；
- 自动采集方案需要单独的产品/合规决策；
- 使用 Gemini API key 会得到 API project 配额，而不是用户当前 AGY 订阅额度。

### 2.5 AGY 待验证清单

- 各套餐下 Gemini / Claude-GPT 两组的实际窗口数量；
- Free/Plus 是否真有五小时窗口；
- 五小时与周窗口的锚点和时区；
- 周限额达到后五小时窗口的行为；
- 未使用额度是否滚存；
- Settings/CLI 是否提供可导出的 JSON；
- 是否存在官方支持的 webhook/push；
- 真实账号中模型组映射与 Orchestrator 扣减方式。

## 3. Factory Droid

### 3.1 套餐边界：已确认

| 套餐 | 官方规则 |
| --- | --- |
| Free | Bring your own inference；不是 Factory Managed Inference 的 Standard/Core 配额场景 [F1] |
| Pro / Plus / Max | Factory Managed Inference，使用滚动 Rate Limits [F1] |
| Teams | 每个 seat 有自己的 Pro Rate Limits，集中计费 [F2] |
| Business / Enterprise | 自定义 workspace/合同额度，不采用个人滚动 Rate Limit 模型 [F2] |

### 3.2 双池与三窗口：已确认

官方个人套餐页列出三个滚动窗口：**5 小时、7 天、30 天**，每个独立运行。[F1]

官方 OpenAPI 的 `GET /api/billing/limits` 返回：

```text
limits.standard.fiveHour
limits.standard.weekly
limits.standard.monthly
limits.core.fiveHour
limits.core.weekly
limits.core.monthly
```

其中 `weekly` / `monthly` 是 API 字段名；官方套餐文档把它们定义为 7 天 / 30 天。[F1] [F4]

| 模型池 | 窗口 | 计数器关系 |
| --- | --- | --- |
| Standard | 5 小时 / 7 天 / 30 天 | 三个窗口独立；单一 Standard 池计数器，不按模型 ID 拆分 |
| Droid Core | 5 小时 / 7 天 / 30 天 | 三个窗口独立；单一 Core 池计数器，不按模型 ID 拆分 |

Standard 与 Core 的计数器在 OpenAPI 中是两个独立对象，这是“双池”最直接的一手证据。[F4]

### 3.3 模型组、渠道与共享关系

**已确认**：

- Standard Usage 在个人套餐上优先消耗。[F1]
- Standard 用完后，可进入 Droid Core；OpenAPI 的 `overagePreference` 可为 `droidCore` 或 `extraUsage`。[F1] [F4]
- Droid Core 是 Factory 指定的开源权重模型池；具体列表会在 Settings > Models 中变化。[F1]
- 三个时间窗口独立：击中五小时不会让周/月更快消耗，反之亦然；发起请求需要三个窗口都有余量。[F1]
- 模型有不同 multiplier，例如官方模型目录为 Claude、GPT、Gemini、Core 模型分别列出倍率；这会影响同一池内的消耗速度。[F3]
- Droid session 会按模型用量消耗 Factory Standard Credits，云环境还会产生 compute usage。[F1]

**待验证/表述模糊**：

- 套餐页摘要称 Droid Core 是“separate Rate Limits”的免费开源权重池；同页 FAQ 又说 Core “uses the same Standard Usage billing, restricted to the Core model pool”。[F1]
- OpenAPI 已证明 Core 有独立配额计数器，但没有明确说明 Core 请求是否也同时扣减 Standard 计数器。[F4]
- 因此可以确认：**两池窗口计数器不共享**；不能确认：**两池在所有计费/配额维度上完全无耦合**。
- Standard 池内“所有模型共享同一池窗口”可由 API 只有一个 Standard 池计数器支持；但“池内所有模型消耗倍率相同”不成立，模型 multiplier 不同。[F3] [F4]
- 自有 API key/BYOK 不应自动计入 Factory Managed Inference 配额；官方 Free 套餐与 BYOK 是单独路径，Analytics API 也区分 `managed_inference`、`byok`、`compute`。[F1] [F5]

### 3.4 重置与滚存：已确认与待验证

**已确认**：

- 官方称三个窗口都是 rolling：5 小时、7 天、30 天；每个从首次使用 Droid 开始计时，窗口结束后重置。[F1]
- Standard Usage 不按月滚存；购买的 Extra Usage 会滚存。[F1]
- API 返回 `windowEnd` 与 `secondsRemaining`；没有运行窗口时两者为 `null`；已结束窗口的 `usedPercent` 为 0。[F4]

**待验证**：

- “rolling” 是否指连续滑动补充，还是首次使用锚定的整段窗口；官方同时使用 rolling 与 windowEnd 描述，资料不足以判定。
- `windowEnd` 是当前窗口的结束边界，还是下一次“全部恢复”的时间；需观测同一窗口内 `usedPercent` 是否会在无消费时下降。
- 时区与首次使用锚点的存储方式未公开。

**预测设计原则**：始终以服务端 `windowEnd` / `secondsRemaining` 为权威；在未确认连续滚动前，不自行模拟“每秒补回一点额度”。

### 3.5 官方额度 API：已确认

#### `GET /api/billing/limits`

- 官方 Factory Public OpenAPI 已公开该路径，operationId 为 `getBillingTokenLimits`。[F4]
- Base URL：`https://api.factory.ai/`。[F4]
- 认证：`Authorization: Bearer <Factory API key 或 user access token>`。[F4] [F6]
- 可选请求头：`X-Factory-Org-Id`；API key 固定作用于自身组织并忽略该头。[F4]
- `limits` 只在有 active subscription 的付费组织返回；Teams 按 authenticated principal，其他付费 tier 按 organization。[F4]
- 主要字段：

| 字段 | 含义 |
| --- | --- |
| `usesTokenRateLimitsBilling` | 是否使用 token rate-limit billing；`limits` 存在时为 true |
| `hasActiveSubscription` | 是否有 enterprise plan 或 active subscription |
| `limits.standard` / `limits.core` | 两模型池 |
| `usedPercent` | 0–100 的整数；任何用量至少显示为 1；窗口结束显示 0 |
| `windowEnd` | 当前窗口结束时间；无窗口时为 null |
| `secondsRemaining` | 距 `windowEnd` 的秒数，向上取整；无窗口时为 null |
| `unlimited` | 该窗口无 cap 时存在，显示 0% 且无 windowEnd |
| `overagePreference` | Standard 用完后选择 `extraUsage` 或 `droidCore` |
| `canManageOverage` | Manager 及以上可管理超额偏好 |
| `extraUsageBalanceCents` | 预付超额余额，单位美分；仅 Manager 及以上可见 |
| `extraUsageAllowed` | 是否有 active subscription 且非 free trial；仅 Manager 及以上可见 |

来源：Factory OpenAPI [F4]。

**限制**：

- 只给百分比，不给绝对配额容量；无法仅凭该接口换算 token 数或可完成任务数。
- 不给窗口开始时间；不能仅靠响应构造完整事件账本。
- 低用量时 `usedPercent` 至少为 1，微小消耗的斜率会有量化噪声。[F4]
- OpenAPI 未定义额度响应 headers；不能依赖未文档化的 header。
- 个人 Pro/Plus/Max 账号能否用 API key 调用并看到 `limits`，官方文字以“paid organization”描述；建议真实账号验证，但文档契约本身是公开的。

#### 官方 Analytics API 不是剩余额度 API

Factory Analytics API 提供组织级或个人 self-scoped 的历史 Factory Standard Credits、工具、活动与生产力数据；`/tokens` 是按 UTC 天的消耗，`/cost/me/query` 是个人历史消耗。组织级路由要求 Enterprise；多数要求 Manager/Owner，部分 Advanced Analytics 路由接受由 Manager/Owner 创建的服务账号 key。`/cost/me/query` 也要求 Enterprise，但任意成员可查询自己的数据。[F5]

它不承诺返回：

- 当前剩余订阅额度；
- 5 小时/周/月窗口重置时间；
- 与 `/api/billing/limits` 等价的个人 quota snapshot。

因此 Analytics 可用于消耗历史回填，但不能替代 quota adapter。[F5]

#### CLI `/limits`

官方个人套餐页说明可在 **Settings > Usage** 或 Droid `/limits` 查看用量；CLI reference 是交互式命令资料，未文档化稳定的机器可读 quota JSON。[F1] [F7]

### 3.6 与仓库既有笔记的差异

- `factory-usage-research.md` 写作时尚未记录官方个人 billing-limits OpenAPI；当前官方 OpenAPI 已公开 `GET /api/billing/limits`，旧结论“没有 documented public API endpoint”应视为已被新证据更新。[F4]
- `token-usage-codexbar-research.md` 与旧实现提到的 legacy subscription-usage 路径来自第三方实现；当前官方 OpenAPI 未把这些路径列为个人额度契约，不能作为规则事实。[F4]
- README 中 “Standard 5H/Week/Month + legacy Standard/Premium” 不足以描述当前双池结构；当前一手证据是 Standard/Core 两池各三个窗口。[F1] [F4]

## 4. “joy” 身份排查

### 4.1 结论

**“joy” 是未知昵称/缩写。** 现有公开一手资料不足以把它唯一映射到 JoyCode、Jules、Codex 或其他产品。

### 4.2 候选对比

| 候选 | 官方一手事实 | 是否符合“两种额度窗口”的描述 | 判断 |
| --- | --- | --- | --- |
| JoyCode（京东） | 团队版 10,000 积分；企业版 80,000 积分；套餐自购买起 1 个月，到期清零；升级时未消耗团队版积分清零；企业共享资源包也是 1 个月有效 [J1] | 未发现 5 小时/周双窗口；更接近“月度积分 + 共享资源包” [J1] | 名称最接近，但双窗口说法未证实 |
| Jules（Google） | 滚动 24 小时每日任务数：15 / 100 / 300；并发任务：3 / 15 / 60；家庭计划成员不共享任务限额 [JU1] | 是“每日任务 + 并发”两个维度，但不是 5 小时/周，也不是模型组 | 不能凭 joy ≈ Jules 认定 |
| Codex（OpenAI） | Plus / Standard Business 的本地消息示例按五小时；周限额可能适用；Pro 当前无五小时限制；本地与 cloud 共享套餐额度 [O1] | 结构上确实可能有五小时 + 周，且 app-server 公开额度读取协议 [O2] | 是合理候选，但没有证据表明用户叫它 joy |
| 其他 | 无足够信息 | 未知 | 保留未知 |

### 4.3 JoyCode 的补充事实

- 积分是 AI 模型资源配额，实际消耗取决于任务复杂度与模型；失败请求不扣积分。[J2]
- 扣减顺序：活动积分 → 个人套餐积分 → 资源包；同类积分优先消耗最早到期项。[J2]
- 积分耗尽后仍可使用限时免费模型。[J2]
- 设置中的“按日/按周”是 **Token 数据统计**，有 T+1 延迟；官方明确说该页“不代表账号余额或费用”。[J3]
- 因此不能把 JoyCode 的日/周统计页误认为两个配额窗口。

### 4.4 解开 joy 所需信息

请用户补充任一可识别信息：

- 产品官网或账号域名；
- 登录页/套餐页截图；
- 两个窗口的原始标签；
- 模型名称与套餐名；
- 是否有 `/limits`、`/usage`、`/status` 等命令。

在这些信息出现前，报告与数据模型应使用 `provider_alias = "joy"`、`identity_status = "unresolved"`，不要写入 Jules/Codex/JoyCode 的规则。

## 5. 多窗口额度预测方法

> 本节均为**设计建议**。方法参考 NIST 最小二乘/指数平滑、Prometheus 查询函数语义与 Google SRE 多窗口 burn-rate 思路；公式是为 planofplan 设计的工程表达，不是供应商承诺。[M1] [M2] [M3] [M4]

### 5.1 归一化数据模型

每条预测序列至少按以下键隔离：

```text
provider + account + plan + pool/group + window_type + epoch_id
```

建议字段：

| 字段 | 用途 |
| --- | --- |
| `observed_at` | 快照观测时间 |
| `used` / `remaining` | 原单位或百分比 |
| `unit` | percent / credits / points / requests / unknown |
| `capacity` | 已知绝对容量；未知则为 null |
| `window_duration` | 5h / 7d / 30d 等 |
| `reset_at` / `window_end` | 服务端权威结束时间 |
| `reset_semantics` | fixed / rolling / provider_reported_rolling_unverified / unknown |
| `pool/group` | AGY Gemini、AGY Claude-GPT、Droid Standard、Droid Core |
| `source` / `freshness` | 官方 API、人工快照、私人路径、过期状态 |
| `model_mix` | 模型及推理强度/倍率，用于解释消耗速度变化 |

**原则**：

- quota snapshot 与 token usage 是两种数据，不能互相伪造。
- AGY 百分比不能反推 token；Droid 百分比也不能反推绝对 credits。
- 不同池、不同单位的剩余额度不能直接相加。
- 同一模型池的多个窗口是并发约束，不是多份独立预算。

### 5.2 从快照估计消耗速度

设同一 epoch 内相邻两次快照为 `(t₁, u₁)`、`(t₂, u₂)`，`u` 为已用额度：

```text
Δt = t₂ - t₁
d  = max(0, u₂ - u₁)
r  = d / Δt
```

- `r` 单位是“额度单位/小时”或“百分点/小时”。
- 负增量不能当作负消耗；可能是重置、滚动补充、纠正或脏数据。
- 只有 `epoch_id` 相同且未跨越 `reset_at` 周期边界时，才能计算增量；服务端倒计时造成的秒级时间抖动不应被误判为新周期。

#### 时间感知 EWMA（MVP 默认）

普通 EWMA 按样本数加权，在轮询间隔不均匀时会失真。建议按真实经过时间衰减：

```text
α = exp(-Δt / τ)
r_t = α · r_(t-1) + (1 - α) · (d / Δt)
```

等价地，用半衰期 `h`：

```text
α = 2^(-Δt / h)
```

含义：最近一小时的数据权重取决于真实时间，而不是“最近第几个样本”。NIST 对指数平滑的定义是历史观测按指数递减权重。[M2]

**初始参数（设计建议）**：

- 5 小时窗口：`h = 50 分钟`；
- 7 天窗口：`h = 28 小时`；
- 30 天窗口：`h = 5 天`。

这些值只是窗口长度的 1/6 起始点，应通过历史回测选择；不是官方规则。

#### 事件时间加权回归

当样本较多且需要区分“突发”与“持续趋势”时，在同一 epoch 内拟合：

```text
u_i = a + b · t_i + ε_i
```

并使用近因权重：

```text
w_i = exp(-(t - t_i) / τ)
x_i = t_i - t_ref

b = Σ w_i (x_i - x̄_w) (u_i - ū_w)
    ─────────────────────────────
          Σ w_i (x_i - x̄_w)^2
```

`b` 即加权消耗速度。NIST 给出了最小二乘直线斜率公式；Prometheus 的 `deriv` / `predict_linear` 以 gauge 序列做线性回归，本设计额外要求不跨重置拼接。[M1] [M3]

**建议**：

- EWMA 作为默认；
- 至少 6–10 个有效样本、覆盖窗口长度 20% 以上时，可在 P2 增加加权回归交叉校验；
- 两者差异大时降低置信度，而不是盲目选更大的预测；
- 不跨 reset、不跨套餐、不跨模型池回归。

#### 墙钟时间与活跃时间

Agent 使用通常是突发式。建议同时保留：

- `wall_clock_rate`：用于“重置前是否会剩余”的预测；
- `active_rate`：仅在实际工作时段内的消耗速度；
- `idle_ratio`：无消耗时间占比。

MVP 可只展示墙钟速率，并把活跃速率作为解释字段；没有足够工作时段数据时，不把短时高速外推到整个周/月窗口。

### 5.3 固定窗口预测

若服务端确认窗口末整体重置，设：

- `R`：当前剩余额度；
- `r`：预计消耗速度；
- `D = reset_at - now`：距重置时间；
- `L = R + used`：总容量。

则：

```text
预计重置前消耗 = r · D
预计重置前剩余   = max(0, R - r · D)
预计用尽时间     = R / r              （r > 0）
```

判读：

- `R / r < D`：预计在重置前用尽；
- `R / r ≥ D`：预计不会在重置前用尽；
- `r = 0`：不能计算有限用尽时间；
- `D ≤ 0`：窗口已结束，必须切换 epoch，不能继续预测。

若只有百分比，令 `L = 100`，所有公式仍成立，但结果单位是“百分点”。

### 5.4 滚动窗口预测

真正的滑动窗口应表示为：

```text
U(t) = Σ q_j · 1{t - W < t_j ≤ t}
```

其中 `q_j` 是事件 `t_j` 的额度消耗，`W` 是窗口长度。

若有事件级额度账本，未来 `h` 小时的预测为：

```text
U(t+h) = U(t) + λ · h - E(h)
```

`E(h)` 是已知将在 `(t, t+h]` 内滑出窗口的旧消耗。该式适用于 `h ≤ W`；更长 horizon 应逐段迭代，并计入新消费事件的到期。用分段线性搜索找到最小的 `h`，使 `U(t+h) = L`，即预计用尽时间。

**关键限制**：

- 只有 `usedPercent` 快照、没有事件账本时，无法把“消耗”和“旧额度滑出”分开。
- Droid 官方目前同时使用 rolling 与 `windowEnd` 描述，不能擅自认定它是连续滑动。[F1] [F4]
- MVP 对 Droid 使用服务端 `windowEnd` 作为当前 epoch 边界，标记 `reset_semantics = provider_reported_rolling_unverified`；不模拟连续补充。
- 未来若持续观测到无消费时 `usedPercent` 下降，再启用事件到期模型。

### 5.5 重置与异常处理

建议规则：

1. 优先使用显式 `epoch_id`；没有时，`reset_at` / `window_end` 大幅变化或观测时间越过旧边界才关闭旧 epoch，秒级抖动不切周期。
2. 已用下降 → 不计算负速率；标记 `reset_or_refill_or_correction`，在语义不明时停止或降低置信度。
3. 窗口结束但服务端仍返回旧 `usedPercent` → 数据过期，不输出高置信预测。
4. 套餐、模型池、账号变化 → 新序列，不复用旧速率。
5. 快照超过新鲜度阈值 → 只显示最后已知值，不显示“当前预计”。
6. Factory 的低用量量化：任何用量至少为 1%；样本不足时提高最小消耗假设或降低置信度。[F4]

### 5.6 置信区间

固定窗口下，若速率估计的不确定度为 `σ_r`：

```text
预计剩余的不确定度 ≈ D · σ_r
用尽时间 T = R / r 的近似不确定度 ≈ R · σ_r / r²
```

但 Agent 消耗通常重尾、突发，正态近似容易过度自信。建议：

1. 保留同一 pool/window 的历史预测残差；
2. 按 session 或天做 block bootstrap，保留突发相关性；
3. 蒙特卡洛采样 `r* = max(0, r + ε*)`；
4. 计算 `R* = max(0, R - r*D)` 与 `T* = R/r*`；
5. 输出 P10 / P50 / P90，而不是单一小数点后时间。

置信度分级（设计建议）：

| 等级 | 条件 |
| --- | --- |
| 高 | 官方新鲜快照；明确 reset；同 epoch 样本充足；残差稳定；模型 mix 稳定 |
| 中 | 官方快照但样本较少；或 reset 语义未完全确认；或模型 mix 有变化 |
| 低 | 私人/手工来源；间隔过大；刚重置；量化噪声大；速率接近 0 |
| 未知 | 没有可靠 remaining 或单位不明；reset 未知时只允许低置信度速率和理论用尽时间 |

回测指标建议：速率 MAE、分位数 pinball loss、P10–P90 覆盖率、用尽时间误差、重置前剩余误差。

### 5.7 多窗口与浪费风险

#### 多窗口不是相加

对同一模型 `m`，若已知每个窗口的单位成本 `c_i(m)` 与剩余 `R_i`，理论可完成工作量为：

```text
X_max(m) = min_i [ R_i / c_i(m) ]
```

这表示所有并发窗口都要满足。Droid 官方也明确说三个窗口都需有余量才能发请求。[F1]

但 AGY/Droid 的 quota API 只给百分比、不给绝对容量时，无法计算 `X_max`。此时只能逐窗口展示，不能把两个百分比相加，也不能声称“总共还剩 X tokens”。

#### 预计未使用而失效

固定窗口、无滚存时：

```text
W_expected = max(0, R - r · D)
P(waste > θ) = P(R - r* · D > θ)
```

其中 `θ` 是用户关心的剩余阈值，例如 10%。

- `W_expected`：预计未使用而失效的额度；
- `P(waste > θ)`：可能浪费超过阈值的概率；
- 有滚存时，只有超过滚存上限的部分才算浪费；
- Droid Standard 不按月滚存，Extra Usage 会滚存；AGY 个人额度是否滚存未知。[F1] [G1]
- 滚动窗口没有单一“全部失效”的重置点，应说“当前窗口结束时预计剩余”，不要直接叫“浪费”。

### 5.8 未来可选扩展：达标所需速率（非 MVP）

若未来用户设定“在 `D` 时间内使用到 `G`”或“目标利用率 `ρ`”，可计算：

```text
G = ρ · L
r_required = max(0, G - used) / D
r_max      = max(0, L - used) / D
```

多窗口、多模型时还要满足：

```text
Σ_m x_m · c_i(m) ≤ R_i    对每个窗口 i
```

**本节仅作为未来产品扩展记录。** 当前 MVP 不展示 required rate、不比较目标利用率、不给出加速或降速建议。

## 6. 推荐 MVP

### 6.1 范围

**做：**

- 逐 provider / account / plan / pool / window 输出预测；
- JSON 保留当前剩余、消耗速度、预计用尽时间、重置前预计剩余和置信度；用户面只在标题行显示跨周期结论“预计剩约 X% / 按此速度会不够”；
- 首版显示点估计与置信度；积累预测残差后再增加 P10/P50/P90；
- 仅在确认不滚存时显示预计失效额度；否则只显示“窗口结束时预计剩余”；
- 显示数据时间、来源与 reset 语义；
- 支持 Droid 官方 billing-limits 优先；
- 支持已有合法快照作为预测输入。

**不做：**

- 不输出“应该加速消耗”；
- 不输出“应该降速”；
- 不自动切换模型；
- 不把不同池的百分比合并成一个总数；
- 不用 token 日志伪造 quota；
- 不把私人 endpoint 称为官方 API；
- 不在 reset 语义未知时模拟连续滚动。

### 6.2 推荐算法组合

1. **序列切分**：按 pool + window + epoch 隔离。
2. **速率**：首版使用时间感知 EWMA；加权回归交叉校验留到 P2 回测阶段。
3. **预测**：有明确 `reset_at` 时使用固定窗口公式；语义未知时保留“provider-reported”标签。
4. **置信度**：首版按样本数、覆盖时长、数据新鲜度、周期稳定性和速率离散度分级；block bootstrap 与 P10/P50/P90 留到有足够历史残差后。
5. **剩余**：仅对确认不滚存的窗口计算预计未使用额度；滚存未知时标记“待验证”，只描述窗口结束时预计剩余。
6. **多窗口**：逐窗口展示；只有单位成本已知时才计算 binding window 或最大可完成工作量。
7. **降级**：样本不足显示“趋势不足”，不要用 0 或无限时间冒充预测。

### 6.3 建议输出示例

以下数字纯属说明，不是真实账号数据：

```text
AGY · Gemini 组 · 5 小时窗口
预计剩约 35%
```

```text
Droid · Standard · 7 天窗口
按此速度会不够
```

文案只描述预测，不包含行动建议。

### 6.4 Provider 优先级

| 优先级 | Provider | 原因 |
| --- | --- | --- |
| P0 | Droid Standard/Core | 官方公开 quota API，双池六窗口、reset 字段齐全 [F4] |
| P1 | AGY | 规则已确认，但自动采集缺官方公开 API；预测引擎可先消费人工/已有合法快照 [G3] [G6] |
| P2 | joy | 身份未解，不能写入规则；先建立 unknown provider 占位 |
| 参考 | Codex | 官方 app-server 有 `account/rateLimits/read` 与更新通知，可作为协议设计参照 [O2] |

### 6.5 MVP 验收标准

- 同一账号重置前后不会出现负消耗速率。
- 不同模型组/池不会混在同一序列。
- Droid Standard 与 Core 分别展示，不合并。
- AGY Gemini 与 Claude-GPT 分别展示，不合并。
- 没有绝对容量时不输出 token/credits 绝对剩余。
- 数据过期时明确显示“过期”，不继续给高置信预测。
- 所有预测文案均不含“应该加速/降速/切换”等建议。
- 每个窗口显示证据来源与 reset 语义。

### 6.6 planofplan 仓库现状与落地顺序

#### 现有基础

| 能力 | 现状 | 代码位置 |
| --- | --- | --- |
| 动态多窗口模型 | 已有 `QuotaWindow[]`，不限制窗口数量 | `src/types.ts:2-35` |
| Droid 双池 | 新接口已解析 Standard/Core × 5H/Week/Month；旧接口回退 Standard/Premium | `src/adapters/factory.ts:106-165`、`src/adapters/factory.ts:184-215` |
| AGY 双模型组 | 已解析 Gemini、Claude/GPT × 5H/Week；`disabled` 窗口显式保留 | `src/adapters/agy.ts:81-127` |
| 历史快照 | 已有逐窗口快照、单窗口 history 查询、90 天保留 | `src/db.ts:1452-1472`、`src/db.ts:1580-1588` |
| API | overview 已返回所有窗口；history API 已存在 | `src/server.ts:185-200`、`src/server.ts:439-446` |
| 前端 | 已逐窗口展示百分比、时间进度和重置倒计时 | `web/app.js:3252-3402` |
| 消耗预测 | **尚未实现**；时间进度线不是消耗速度预测 | `web/app.js:193-201`、`web/app.js:3360-3370` |

因此不需要重写采集层，也不需要新增供应商请求。首版预测可以直接消费已有 `snapshots`，在本地计算。

#### 建议实施顺序

1. **纯预测引擎（P0）**
   - 新增 `src/quota-forecast.ts` 与 `test/quota-forecast.test.ts`。
   - 输入同一 `(plan_id, stable_window_key, epoch)` 的历史快照；输出 `rate`、`estimatedExhaustionAt`、`estimatedRemainingAtReset`、`confidence`、`reason`。
   - 使用时间感知 EWMA；样本不足直接返回 `insufficient_data`，不补 0、不输出无限时间。
   - 窗口键必须与 DB 的最新窗口分区规则一致，避免 Droid/AGY 的池或模型组互相污染。

2. **数据正确性修补（P0）**
   - Factory 的 `usedPercent` 缺失目前会落到 `0`（`src/adapters/factory.ts:113-123`），应改为 `null`，否则预测会把“未知”误判为“没有消耗”。
   - AGY `disabled`、未知单位、过期读数不输出确定性预测；reset 未知时只给低置信度速率和理论用尽时间。
   - 负增量只标记异常，不计入负消耗；重置或语义不明时重新分段。

3. **周期元数据（P0/P1）**
   - 最小版可依据 reset 边界与已用下降推断 epoch，但对模糊周期降低置信度。
   - 稳定版新增可选的 `started_at`、`cycle_id`、`reset_semantics`、`pool/group` 字段；当前运行时 `startedAt` 写入 DB 时会被丢弃（`src/db.ts:1453-1469`），需要持久化或明确放弃。
   - 不把 `resetAt - 固定时长` 的估算（`src/core.ts:67-74`）当成供应商真实账期。

4. **API 与消费面（P1）**
   - 在 overview 的每个窗口下增加可选 `forecast`，保持旧字段兼容。
   - CLI `usage --json` 与 MCP `plan_quota_status` 复用同一结果，不各写一套预测。
   - 预测历史按最新快照做 60 秒缓存；不需要预测的内部 overview 调用可跳过历史查询，避免每次打开页面都重复扫描。

5. **Web 交互（P1/P2）**
   - 预测结论内联到窗口标题行，不单独占一行；只显示跨周期的“预计剩约 X% / 按此速度会不够”，且预测终点与当前进度差异必须达到 10 个百分点，避免同义重复。
   - 不在进度条上绘制时间参考线或预测竖线，避免与当前进度和文字结论重复；历史折线留到后续展开面板。
   - 摘要只汇总“多少个窗口预计撞顶 / 预计剩余”，不把不同池的百分比平均成一个 Plan 总分。

6. **回测与调优（P2）**
   - 用历史快照做 walk-forward 回测，比较 EWMA、加权回归和简单分段平均。
   - 记录速率 MAE、预计剩余误差、用尽时间误差；残差稳定后再输出 P10/P50/P90。
   - 周/月窗口加入工作日与时段特征，避免把某次突发高速外推到整个周期。

#### 首版验收测试

- 同一线性消耗序列能正确算出的速率、用尽时间和重置前剩余。
- 1、2、3 个窗口以及 Droid 六窗口、AGY 四窗口均能独立处理。
- 重置前后不会算出负速率，也不会跨周期回归。
- `disabled`、未知值、过期值、空历史、零消耗和样本不足都有明确降级结果。
- 不同池、模型组、单位和套餐不会混在同一序列。
- 预测不新增供应商请求；现有 `bun test` 与新增测试全部通过。
- 所有文案只描述“按最近速度预计……”，不含加速、降速或切换模型建议。

#### 实施状态（2026-11-29）

- 已落地 P0/P1：纯预测引擎、周期切分、EWMA、置信度、来源/reset 语义、Factory 未知值修补、60 秒历史缓存、overview/API/CLI/MCP/Web 展示。
- 已补充 Droid 六窗口、AGY 四窗口、跨重置单调序列、未知单位、纯余额、过期/disabled、CLI 与 API 回归测试。
- 尚未落地 P2：加权回归交叉校验、walk-forward 回测、P10/P50/P90、历史折线、周/月季节性；菜单栏详细面板仍只显示原始额度。

## 7. 需要用户或供应商确认的问题

### AGY

1. 你使用的是 Free/Plus、Pro 试用、付费 Pro、Ultra、Enterprise 还是 Pay As You Go？
2. 设置页是否同时显示 Gemini 与 Claude/GPT 两组？
3. 五小时重置是固定钟点、首次使用后五小时，还是连续滚动？
4. 周窗口显示的具体重置时间是什么时区？
5. 未使用额度是否会滚存？
6. 是否接受仅通过官方 UI/CLI 人工读取，还是必须自动采集？

### Droid

1. 你看到的是 Standard/Core，还是旧版 Standard/Premium？
2. `/api/billing/limits` 在你的账号上是否返回 `limits.standard` 与 `limits.core`？
3. 无消费时，五小时 `usedPercent` 会逐渐下降，还是只在 `windowEnd` 跳回 0？
4. Core 消耗时 Standard 百分比是否同时变化？
5. 你的套餐是个人、Teams 还是 Business/Enterprise？

### joy

1. 官网/域名是什么？
2. 两个窗口的原始名称和时长是什么？
3. 是否按模型组、渠道、积分包或并发数区分？

## 8. 官方来源

### Google Antigravity / Gemini

- [G1] Google Antigravity — Plans：<https://antigravity.google/docs/plans/>
- [G2] Google Antigravity — Choose a model：<https://antigravity.google/docs/models/>
- [G3] Google Antigravity CLI — Model quotas `/usage`：<https://antigravity.google/docs/cli/commands/usage/>
- [G4] Google Antigravity CLI — AI credits：<https://antigravity.google/docs/cli/credits/>
- [G5] Google Antigravity — Pay As You Go：<https://antigravity.google/docs/pay-as-you-go/>
- [G6] Google Antigravity — FAQ：<https://antigravity.google/docs/faq/>
- [G7] Google Antigravity — Gemini Enterprise：<https://antigravity.google/docs/enterprise/>
- [G8] Gemini Developer API — Rate limits：<https://ai.google.dev/gemini-api/docs/rate-limits>

### Factory Droid

- [F1] Factory — Individual Plans：<https://docs.factory.com/pricing/individuals>
- [F2] Factory — Organization Plans：<https://docs.factory.com/pricing/organizations>
- [F3] Factory — Available Models：<https://docs.factory.com/models>
- [F4] Factory Public OpenAPI（含 `/api/billing/limits`）：<https://docs.factory.com/openapi.json>
- [F5] Factory Analytics API：<https://docs.factory.com/api-reference/analytics>
- [F6] Factory Authentication API：<https://docs.factory.com/api-reference/authentication>
- [F7] Factory Droid CLI Reference：<https://docs.factory.com/droid-cli/cli-reference>

### joy 候选

- [J1] JoyCode — 价格：<https://joycode.jd.com/docs/joycode/pricing>
- [J2] JoyCode — 积分：<https://joycode.jd.com/docs/joycode/credits>
- [J3] JoyCode — 设置与数据统计：<https://joycode.jd.com/docs/joycode/settings#settings-usage>
- [J4] JoyCode — 产品介绍：<https://joycode.jd.com/docs/joycode/overview>
- [JU1] Jules — Limits and Plans：<https://jules.google/docs/usage-limits/>
- [O1] OpenAI Codex — Pricing：<https://developers.openai.com/codex/pricing/>
- [O2] OpenAI Codex — App Server：<https://developers.openai.com/codex/app-server/>

### 预测方法

- [M1] NIST/SEMATECH e-Handbook — Least Squares：<https://www.itl.nist.gov/div898/handbook/pmd/section4/pmd431.htm>
- [M2] NIST/SEMATECH e-Handbook — Single Exponential Smoothing：<https://www.itl.nist.gov/div898/handbook/pmc/section4/pmc431.htm>
- [M3] Prometheus — Query functions（`rate`、`increase`、`deriv`、`predict_linear`）：<https://prometheus.io/docs/prometheus/latest/querying/functions/>
- [M4] Google SRE Workbook — Alerting on SLOs（多窗口 burn-rate 思路）：<https://sre.google/workbook/alerting-on-slos/>

### 引用链接定义

[G1]: https://antigravity.google/docs/plans/
[G2]: https://antigravity.google/docs/models/
[G3]: https://antigravity.google/docs/cli/commands/usage/
[G4]: https://antigravity.google/docs/cli/credits/
[G5]: https://antigravity.google/docs/pay-as-you-go/
[G6]: https://antigravity.google/docs/faq/
[G7]: https://antigravity.google/docs/enterprise/
[G8]: https://ai.google.dev/gemini-api/docs/rate-limits
[F1]: https://docs.factory.com/pricing/individuals
[F2]: https://docs.factory.com/pricing/organizations
[F3]: https://docs.factory.com/models
[F4]: https://docs.factory.com/openapi.json
[F5]: https://docs.factory.com/api-reference/analytics
[F6]: https://docs.factory.com/api-reference/authentication
[F7]: https://docs.factory.com/droid-cli/cli-reference
[J1]: https://joycode.jd.com/docs/joycode/pricing
[J2]: https://joycode.jd.com/docs/joycode/credits
[J3]: https://joycode.jd.com/docs/joycode/settings#settings-usage
[J4]: https://joycode.jd.com/docs/joycode/overview
[JU1]: https://jules.google/docs/usage-limits/
[O1]: https://developers.openai.com/codex/pricing/
[O2]: https://developers.openai.com/codex/app-server/
[M1]: https://www.itl.nist.gov/div898/handbook/pmd/section4/pmd431.htm
[M2]: https://www.itl.nist.gov/div898/handbook/pmc/section4/pmc431.htm
[M3]: https://prometheus.io/docs/prometheus/latest/querying/functions/
[M4]: https://sre.google/workbook/alerting-on-slos/

## 更新日志

- 2026-11-29：完成首版调研；确认 AGY 双模型组、Droid 双池三窗口与官方 billing-limits API；将 joy 标为未知；按用户补充收敛 MVP 为“只提示预计剩余”，不提供消耗行动建议；补充 planofplan 代码现状、实施顺序与验收测试；完成 P0/P1 实现与复核修正，记录 P2 延期项。
- 2026-11-30：根据用户反馈简化用户面文案，移除百分点/小时与置信度文字，改为 🔴/🟡/🟢 一句话状态；进一步收敛为标题行内联的跨周期结论，当前进度和大致够用不再重复展示；新增 10 个百分点差异阈值，隐藏“当前 18% + 预计剩 81.7%”这类同义重复；移除时间参考线和预测竖线，仅保留进度条与一句结论。
