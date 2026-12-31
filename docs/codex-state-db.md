# Codex 本地索引库探查：`state_5.sqlite` 适不适合当会话枚举的一等来源

> 来源：INV-1252。环境：Codex CLI **0.162.1**，macOS。探查时间 2026-12-30 → 12-31，数字是当时的
> 快照（线上线程持续增加）。**全程只读**：`sqlite3 -readonly`、文件存在性与 mtime、我方解析器在隔离
> 的 `PLANOFPPLAN_HOME` 下运行；只看 schema、计数与 id，没有输出任何会话内容，没有写任何字段。
> 我方代码以 main `cfded00` 为准，行号均指该提交。Orbital 的做法（本机调研笔记 §4：
> `import_scanner.py:147-223` 优先走 `state_5.sqlite`、session_meta JSONL 兜底）只是引子，未复制代码。

## 0. 结论

**现在不接：不做一等来源。** 走文件枚举（现状），历史缺口用一次宽窗口回填补上；库留作二等来源，
等出现明确需要再按 §5 的最小契约接。三句话的理由：

1. **枚举没有现行缺陷。** 2026 年 8 月起，codex 线程在我方索引里是齐的：8 月以后"只在库里的"
   440 条中，400 条是我方有意并入父会话的 subagent 线程（§4.2），其余是个位数。真实的缺口是
   **历史性的**：2026-08 之前创建的 **940 条**线程从未被枚举，因为它们的文件 mtime 在我方开始扫
   codex 之前就出了 32 天窗口（§4.1）。补这个缺口不需要库，一次宽窗口刷新就够。
2. **库给的是便宜的元数据，不是内容。** 每线程的 `tokens_used`、git 三件、父子边（`thread_spawn_edges`）、
   归档标志、毫秒时间戳、1,628 个标题（`session_index.jsonl` 只有 289 行）——不打开 5.3 GB 的
   rollout 就能拿到。但消息正文仍然只能从 rollout 文件读（§3.3）。
3. **接入的代价是 schema 漂移。** 9 个月 64 次迁移、库文件名自带版本号、`rollout_path` 91% 不能
   直接当路径用、`has_user_event` 是死列（§6）。要接就必须"校验最小契约，任意不符即回退到文件
   遍历"。

顺带发现一个与库无关的缺陷，已单独提单 **INV-3968**：subagent 的 rollout 被记到父会话名下（§4.2）。

## 1. 本机有什么

`~/.codex` 下有 9 个 sqlite 库，全部带版本号文件名，全部 WAL 模式、被运行中的 Codex 持有：

| 文件 | 大小 | 内容 | 与本项的关系 |
| --- | --- | --- | --- |
| `state_5.sqlite` | 16.6 MB（+ WAL 4.2 MB） | 线程目录：`threads` 等 17 张表 | **本项对象** |
| `thread_history_1.sqlite` | 2.9 GB | rollout 的投影：`thread_turns` / `thread_items` / `thread_realtime_items` | 内容的另一份副本（§3.3） |
| `turn_metadata_1.sqlite` | 10.2 MB | 每轮元数据 | 未探查 |
| `logs_2.sqlite` | 98 MB（+ WAL 26 MB） | Codex 自身日志 | 无关 |
| `memories_1.sqlite`、`memories_v2_1.sqlite` | 692 KB / 45 KB | learned memory | INV-3747 已在处理记忆文件 |
| `goals_1.sqlite`、`queue_1.sqlite` | 45 KB / 41 KB | 目标、队列 | 无关 |

目录与文件：

| 位置 | 大小 | 文件数 | 说明 |
| --- | --- | --- | --- |
| `sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl[.zst]` | 5.3 GB | 2,276（`.jsonl.zst` 2,047 + `.jsonl` 229） | 真相源。旧文件被**就地**压成 zstd |
| `archived_sessions/` | 279 MB | 41 | 归档线程的 rollout 挪到这里 |
| `session_index.jsonl` | 41.5 KB | 289 行 | 线程名；我方已读它取标题（`src/sessions.ts:844-860`） |

## 2. `state_5.sqlite` 的结构

### 2.1 迁移史

`_sqlx_migrations`：**64** 个版本（1 → 64），安装时间 2026-02-26 → 2026-11-21，约每月 7 次。最近六次：

| 版本 | 安装时间（UTC） | 说明 |
| --- | --- | --- |
| 64 | 2026-11-21 | thread listing indexes |
| 63 | 2026-11-21 | session model ids |
| 62 | 2026-10-28 | threads attached parent |
| 61 | 2026-10-16 | thread read state |
| 60 | 2026-10-16 | guardian review feedback |
| 59 | 2026-10-10 | thread attachment reverse lookup |

### 2.2 表与行数

| 表 | 行数 | 说明 |
| --- | --- | --- |
| `threads` | 2,297 | 主表，44 列，26 个显式索引 |
| `thread_spawn_edges` | 876 | 父 → 子线程边（`parent_thread_id`, `child_thread_id`, `status`） |
| `thread_dynamic_tools` | 21 | 每线程的动态工具声明 |
| `thread_attachments` | 2 | 线程附件 |
| `projects` / `project_roots` / `project_idempotency_keys` | 18 / — / — | 项目（多根） |
| `thread_sections` / `thread_read_receipts` | — | 分区、已读状态 |
| `session_model_ids` | 0 | 预留 |
| `guardian_review_feedback` | 4 | 评审反馈 |
| `backfill_state` | 1 | `status = complete`（历史回填已完成） |
| `rollout_migration_state` | 1 | `legacy_to_paginated_v1`，带水位 |
| `rollout_migration_skipped_rollouts` | 7 | 迁移失败（`skip_reason = failed`，253 B – 431 KB） |
| `external_agent_config_imports`、`remote_control_enrollments` | — | 导入、远程控制注册 |

### 2.3 `threads` 的 44 列，按可靠性分组

| 组 | 列 | 本机实测（2,297 行） | 可靠性 |
| --- | --- | --- | --- |
| 身份 | `id`, `rollout_path`, `source`, `thread_source` | `source`：subagent 1,275 / exec 624 / cli 248 / vscode 149 / unknown 1。subagent 的 `source` 是一段 JSON（含 `parent_thread_id`、`agent_path`、`agent_nickname`），不是枚举 | `id` 可靠；`rollout_path` 要解析（§3.1）；`source` 要分类 |
| 时间 | `created_at`, `updated_at`, `recency_at` 及各自的 `_ms` | 秒与毫秒两套，由触发器同步；`_ms` 无空值。范围 2025-09-16 → 2026-12-30 | 可靠 |
| 位置 | `cwd`, `project_id`, `git_sha`, `git_branch`, `git_origin_url` | `cwd` 全有；`git_origin_url` 1,677；`git_sha` 1,861 | 可靠（非全量是正常的） |
| 内容提示 | `title`, `name`, `preview`, `first_user_message` | `title` 1,628；`first_user_message` 1,576 | 可靠；是用户原话，接入时按"历史是数据"对待 |
| 模型 | `model_provider`, `model`, `reasoning_effort` | `model` 1,941 | 可靠 |
| 计量 | `tokens_used` | > 0 的 1,846 行 | 可靠；是线程累计，不是逐请求 |
| 标志 | `archived`, `archived_at`, `is_pinned`, `memory_mode`, `history_mode` | `archived` 41；`history_mode` 全部 `paginated` | 可靠 |
| 标志 | `has_user_event` | **全部为 0** | **死列**，不要用 |
| 来源 | `cli_version`, `originator`, `agent_nickname`, `agent_role`, `agent_path`, `attached_thread_parent_id`, `creator_user_id`, `creator_account_id`, `daybreak_enabled` | `cli_version` 有 **95** 个不同取值 | 可靠 |
| 遗留 | `sandbox_policy`, `approval_mode` | 历史字段 | 不要用 |

`threads` 上的 26 个显式索引里，多数是 `(archived, <时间列> DESC, id DESC)` 的变体，还有十余个带
`WHERE preview <> ''` / `source IN (…)` 的部分索引——说明"可见线程"的定义在 Codex 自己的代码里也
变过多次（迁移 59–64 全是索引）。

## 3. 与 rollout 文件的对应关系

### 3.1 `rollout_path` 不能直接当路径用

- `id` 是 rollout 文件名的后缀（`rollout-<ts>-<id>.jsonl[.zst]`）：2,297 / 2,297 成立；磁盘上
  2,317 个文件里没有一个 id 出现两次。
- `rollout_path` 原样存在的只有 **210** 个；其余 **2,087** 个全部以 `<path>.zst` 存在；真正丢失 **0**。
- 41 个 `archived = 1` 的线程：`rollout_path` 原样存在 0 个，但文件全部找得到（`.zst` 或
  `archived_sessions/<basename>`）。
- 结论：需要解析器 `path → path | path.zst | archived_sessions/basename(.zst)`。列的语义变过两次
  （就地压缩、归档挪目录），列本身没变。

### 3.2 就地压缩保留 mtime

按 mtime 月份分桶的文件数（2026-03 → 2026-07：122 / 142 / 179 / 143 / 571）与按创建月份分桶的
线程数（125 / 150 / 179 / 137 / 571）几乎重合：压缩保留了原 mtime。所以压缩不会让文件"重新
变新"，也不会触发按 mtime 的发现——这对 §4.1 的缺口有直接影响。

### 3.3 `thread_history_1.sqlite` 是 rollout 的投影，不是替代

- `thread_history_projection_state(thread_id, next_rollout_byte_offset, next_rollout_ordinal, …)`：
  按 rollout 的字节偏移增量投影。
- `thread_turns`：17,089 行 / 1,670 个线程（状态、起止、时长、`rollout_ordinal`、字节偏移）。
- `thread_items`：604,234 行 / 1,666 个线程，`item_json` 合计 2.18 GB，2025-09-26 → 2026-12-30。
  `item_type` 前几名：`commandExecution` 212,690、`reasoning` 196,591、`agentMessage` 108,776、
  `fileChange` 34,593、`mcpToolCall` 15,975、`userMessage` 12,158。
- 它自己的迁移：11 次（2026-08-09 → 2026-12-15）。
- 判断：这是 Codex 给自己 UI 用的 L1，结构比 rollout 更接近"消息级"，但是另一个会漂移的 schema，
  且 631 个线程在里面没有 item。**本项不建议把它当内容源**；记一笔，等 INV-276（消息级检索）
  需要更便宜的结构时再评估。

## 4. 与我方索引的覆盖对比

### 4.1 缺口是历史性的

我方索引（真实库只读）：codex 会话 928 个（按 `native_id` 去重）。与库对照：重合 917；只在我方
11（都是最近的）；**只在库里 1,380**。把这 1,380 条按线程创建月份拆开，再用我方解析器逐个跑
（≤ 3 MB 的 1,283 个文件全部返回会话行，0 个空、0 个抛错；97 个大文件未跑）：

| 创建时间 | 只在库里的线程 | 构成 |
| --- | --- | --- |
| 2025-09 → 2026-07 | **940** | cli 169、vscode 90、exec 361、subagent 319、unknown 1——**真正缺席** |
| 2026-08 → 2026-12 | 440 | subagent 400 条：我方解析器把它们记成了别的 id（§4.2）；31 个大文件未跑；其余 9 条 |

原因在发现阶段，不在抽取阶段：

- `walkFiles` 只收 mtime ≥ `since − 2 天` 的文件（`src/sessions.ts:265-295`，过滤在 `:286`）；
  `since` 默认 30 天（`:1223`）。
- 目录刷新只跟着用量刷新走（`src/usage.ts:1509`），窗口同上。目录行一旦入库永久保留，但
  **窗口之外的文件永远发现不了**；就地压缩又保留 mtime（§3.2）。
- 我方第一个 codex 会话是 2026-05-17，2026-07 起才成规模——7 月及之前的文件，mtime 在我方开始
  扫之前就出了窗口。

现行路径没有问题：最近 24 小时的 cli / vscode 线程全部在我方索引里，最新一条（01:51Z 创建）已被
收录。

**补法**：一次性宽窗口刷新（`planofplan sessions --refresh --days 470`），不必动库。它要把
`.zst` 解压着读完，最大的单文件 645 MB，建议等 INV-1334（zstd 管道流式解压）合入后做，或按月份
分段跑。这是对真实索引库的写操作，留给用户在 daemon 之外执行。

### 4.2 顺带发现的缺陷：subagent 的 rollout 被记到父会话名下

`extractCodex` 先从文件名取线程 id，随后让头部**每条** `session_meta` 的
`payload.id ?? payload.session_id` **覆盖**它，最后一条说了算（main `cfded00` 的 `src/sessions.ts:417-433`）。
subagent 的 rollout 会回放父线程的 meta——**第 1 行**是线程自己的，**第 2 行**带的是父线程 id
（2026-12-31 普查：503 个文件、67 个父线程；全部 2,356 个可读文件第 1 行 meta 的 id 都等于文件名线程 id）。于是：

- 2026-08 → 12 的 **400 个** subagent 线程，经我方解析器得到的是 **66 个**父线程的 id；
- 这 66 个父会话的目录行里，**54 个**的 `source_file` 指向的是 subagent 的 rollout 文件；
- `source_file` 驱动着"在 Finder 中显示"（`src/server.ts:1803-1811`）、墓碑（`:810`）和
  "文件消失即删会话"（`src/sessions.ts:1635-1637`）；
- 覆盖的初衷是"同一 session 拆成多个 rollout 文件"（`:452-453` 的注释、
  `docs/session-format-sources.md` 的"86 个文件共享一个 session id"），但按文件名 id 计，磁盘上
  **没有**一个 id 出现在两个文件里；那 86 个共享应是按修复前 `extractCodex` 的输出 id（头部最后一条
  meta）数出来的，来源正是 subagent 回放。修复与存量重建见 INV-3968。

已单独提单：**INV-3968**（缺陷，Ready）。库里的 `threads.id ↔ rollout_path` 与
`thread_spawn_edges` 恰好是修这个问题所需的权威映射，但修复不必依赖库——以文件名 id 为准即可。

## 5. 若要接入：最小契约与回退

| 环节 | 做法 |
| --- | --- |
| 发现 | 在 `CODEX_HOME` 下按 `state_*.sqlite` 找，不写死 `_5` |
| 打开 | 只读连接 + `busy_timeout`（与 zcode 库同法，#166 / #169）；库被运行中的 Codex 以 WAL 持有 |
| 校验 | `PRAGMA table_info(threads)` 必须含 `id, rollout_path, created_at, updated_at, cwd, source`；缺任何一列即回退到文件遍历，并记一条日志 |
| 可选列 | 其余全部按"有则用"：`title, tokens_used, git_sha, git_branch, git_origin_url, archived, model, reasoning_effort, cli_version` |
| 路径解析 | `path → path \| path.zst \| archived_sessions/<basename>(.zst)`；三者都没有就不枚举该线程 |
| 用途 | 目录枚举（不依赖 mtime，可补 §4.1 的历史缺口而不碰 5.3 GB）、标题、每线程 tokens、git 归属、父子边 |
| 不用 | `has_user_event`、`sandbox_policy`、`approval_mode`；`archived` 不自动映射成我方的隐藏 / 墓碑（归档是 Codex 的整理动作，不是用户的删除意图）；`thread_history_1.sqlite` 暂不作内容源 |
| 保留 | 文件遍历继续作为新鲜度信号与回退路径 |

## 6. 漂移风险评估

**中等，可控。** 证据与对策：

- 迁移频率：64 次 / 9 个月，最近一次 2026-11-21；库名 `state_5` 本身就是版本号，`logs_2`、
  `memories_1`、`thread_history_1`、`goals_1`、`queue_1`、`turn_metadata_1` 同理——Codex 升级可能
  换库名。对策：按通配找库，找不到就回退。
- 列会死：`has_user_event` 全 0。对策：只信 §5 校验过的列。
- 列的语义会变：`rollout_path` 经历了就地压缩与归档挪目录两次变化，列没改。对策：解析器。
- 存储形态在变：`history_mode` 全部 `paginated`，`rollout_migration_state = legacy_to_paginated_v1`，
  7 个 rollout 迁移失败。rollout 文件目前仍是真相源（§3.1 证明文件都在），但 Codex 正在把历史
  投影进 sqlite；如果将来 rollout 不再落盘，我方的 codex 解析器需要转向 `thread_history_1.sqlite`。
  对策：把"rollout 文件数 / 线程数"做成一个可观测的比值，跌破阈值时报警。
- 版本碎片：线程的 `cli_version` 有 95 个取值。老线程的列值是老版本 CLI 写的，语义未必与新版本
  一致。对策：按列的"有则用"，不做跨版本的一致性假设。

## 7. 核验方法（全部只读）

```sh
codex --version
ls -la ~/.codex/*.sqlite
sqlite3 -readonly ~/.codex/state_5.sqlite ".schema"
sqlite3 -readonly ~/.codex/state_5.sqlite "SELECT COUNT(*), MIN(version), MAX(version), MIN(installed_on), MAX(installed_on) FROM _sqlx_migrations;"
sqlite3 -readonly ~/.codex/state_5.sqlite "SELECT COUNT(*), SUM(archived), SUM(tokens_used>0), SUM(has_user_event), COUNT(DISTINCT cli_version) FROM threads;"
sqlite3 -readonly ~/.codex/state_5.sqlite "SELECT id, rollout_path FROM threads;"   # 再逐个测 -f "$p" 与 -f "$p.zst"
find ~/.codex/sessions -type f -name '*.jsonl.zst' | wc -l; find ~/.codex/sessions -type f -name '*.jsonl' | wc -l
sqlite3 -readonly ~/.codex/thread_history_1.sqlite "SELECT COUNT(*), COUNT(DISTINCT thread_id), SUM(LENGTH(item_json)) FROM thread_items;"
```

覆盖率对照：导出两边的 id（我方 `sessions.native_id where provider='codex'`，只读），`comm` 求差，
再用 `extractSessionRecords('codex', file, mtime)` 在隔离的 `PLANOFPPLAN_HOME` 下对差额文件逐个跑，
只统计返回行的 `nativeId` 是否等于线程 id。
