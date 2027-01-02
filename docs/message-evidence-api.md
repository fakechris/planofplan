# 消息检索与稳定续读

Author: Astra · INV-276

MCP `message_search` / `read_message` 与 HTTP `GET /api/messages/search` /
`GET /api/messages/read` 使用同一查询服务。接口只读取索引及原日志文件的元数据，
不会修改原日志、调用模型或接受任意文件路径。

## 搜索与过滤

`message_search({q, limit?: 20, offset?: 0, ...filters})` 返回 JSON：
`items`、`truncated`、`next_offset`、`search_mode`、`freshness`、`warnings`。
每条命中包含 `source_ref`、`snippet`、`role`、`kind`、`timestamp`、
`content_complete`、`source_status` 和 `indexed_at`。

过滤字段在分页前生效，搜索和续读均支持：

| 字段 | 语义 |
| --- | --- |
| `project` | 精确匹配 session cwd、仓库 root、URL 或 name；属于会话级关联，不代表单条消息的文件归因 |
| `provider` | 精确 provider 名称 |
| `role` | user / assistant / system / tool |
| `kind` | text / summary / tool_use；搜索始终排除 tool_use |
| `since` / `until` | 消息时间戳，包含起点、不包含终点；epoch 毫秒或 ISO 日期；启用时无时间戳消息不匹配 |
| `exclude` | 排除一个 session ID |

`q` 长度为 1–500 个 UTF-16 code units，`limit` 为 1–100。
至少三个非空白 Unicode codepoints 时使用已有 FTS5 trigram 索引；短查询使用
LIKE，并在 `search_mode` 中标记 `like_short_query`。FTS 查询失败时标记
`like_fallback`。LIKE 可能扫描较多记录。

### 标识符精确通道与 why（INV-1608）

查询里的每个词仍然都必须出现（INV-899 的全词 AND 不变），变的是每个词到哪里去找。
标识符词不进全文排名，而是到实体表 `message_entities(message_id, kind, value)`
里精确命中：入库时从同一段可检索正文（脱敏之后、同样只看 `text`）抽出来，随消息行
同写同删；建表之前入库的行由扫描收尾一次性补齐（`maintenance_state` 里的哨兵
`message_entities.backfill`），补齐之前标识符词按普通词处理，不比改动前差。

| 词形 | kind | 匹配 |
| --- | --- | --- |
| `INV-1008`（不分大小写） | `inv` | 精确；`INV-1008` 不再命中 `INV-10085` |
| 7–40 位十六进制 | `sha`（8 位时兼查 `uuid`） | 前缀；纯数字串不算 |
| uuid 或其 8 位前缀段 | `uuid` | 前缀 |
| 路径，可带 `:行号`，`./` 前缀去掉 | `path` | 精确，或前缀（`src/sessions` 命中 `src/sessions.ts`），或按绝对路径的尾巴（`planofplan/src/db.ts`） |
| `#198`（3–5 位数字） | `pr` | 精确 |
| `ovp://…` / `inv:…` / `pop:…` | `ref` | 精确（scheme 不分大小写） |
| `SQLiteError` 这类错误类名 | `error` | 精确，不分大小写 |

`search_mode` 在原有取值后面加 `+entity`（只有标识符词时是 `entity`）。每条命中带
`why`：`{ tier, channels, terms }`——`tier 2` 是标识符精确命中（没有标识符词时，
一条消息里逐字出现整个查询也算 2），`tier 1` 是全词命中；`channels` 说明是
`entity` / `fts5` / `like` 哪几路找到的；`terms` 是命中的词。

`session_search` 按会话排名，键是 `(tier, score)`，每一层都算全，不因为前列已经够一页就
省掉后面的。第一遍是原来的「每个词都在同一条消息里」的查询，它的会话是 tier 2 / tier 1。
第二遍找其余的：每个词各自出现在哪，按会话计数——标识符走实体表、长词走 FTS（都很
快），短词合并成一次 LIKE 扫描（以前是每个短词各扫一遍）。词分散在几条消息里的会话是
tier 1，只命中部分词的是 tier 0，且至少命中两个词才列出（有两个以上长词时要命中其中
两个），只碰上一个词的会话不计入结果而被计数——完全没有全词命中时，结果里会说明有多少
这样的会话被略去，不把空结果说成「没发生过」。每个会话一行 why：`tier`、命中的词
（第一遍的会话给出「每词都在同一条消息里」的消息数，第二遍的按词给出消息数）和通道。

短词的计数终究要读正文：全是短词时第一遍和第二遍是同一次扫描；长词旁边只有一个短词时，
那次扫描只看命中了其它词的会话的消息（长词到处都是时也就接近整库）。2 GB 的索引上一次
扫描在 1–7 秒之间，取决于页缓存。

搜索范围仍是已有 `text` 字段的可见文本前 10,000 字符摘要，**不包含正文更后面的文字**。
完整正文的保留与续读不会扩大已有 FTS 的覆盖范围。搜索分页是实时结果视图，
新索引写入可能改变排序；它不是不可变结果集的游标。

## 稳定引用与正文续读

搜索结果、旧 `session_search` 命中及 `read_session` 消息都提供：

```json
{
  "provider": "claude",
  "session_id": "claude:example",
  "message_id": "claude:example:message-uuid",
  "source_seq": 42,
  "source_revision": "sha256:...",
  "parser_version": 8
}
```

引用绑定索引中的规范化消息身份、正文及解析器版本。`source_seq` 是解析器源序号，
不随 role 过滤改变。旧 `read_session.offset` 则是过滤后从 1 开始的消息位置，
其正文仍是预览；消息列表读完不表示每条正文读完。

调用 `read_message({source_ref, char_limit: 4000})`，然后使用返回的
`next_cursor` 调用 `read_message({cursor, char_limit: 4000})`，直到游标为 null。
也可显式传 `char_start`。HTTP 的 `source_ref` 是经过 URL 编码的 JSON，
其余参数为查询字符串。

结果包含 `text`、`char_start`、`char_end`、`total_chars`、`char_unit`、
`content_complete`、`truncated`、`next_cursor` 和来源状态。位置单位为 UTF-16
code units；`char_limit` 范围 2–16,000；接口不会从中间切开代理对。
游标携带原引用、下一个位置及过滤条件，每次读取重新检查可见性。
`cursor` 不能同时携带 `source_ref` 或 `char_start`。

`source_revision` 是索引消息内容的 SHA-256，**不是原始日志文件的校验值**。
索引内容或解析器版本发生改变时，旧引用返回 `STALE_SOURCE`（HTTP 409），
调用方需重新搜索。接口不保存每个历史 revision 的版本链。

## 完整性、原日志状态与可见性

数据库迁移 v13 增加可空的 `full_text`、`parser_version`，保留用户元数据。
消息解析器 v8 在正常扫描重解析时填充规范化可见正文，保留内部换行，
沿用既有信封过滤与首尾空白清理。旧记录在重扫前、以及只保存受限工具入参的记录，
返回 `content_complete: false`；即使 `truncated: false` 也不能宣称正文完整。

所有结果的 `freshness` 为 `indexed_snapshot`，`indexed_at` 是会话最近索引时间。
`source_status` 区分：

- `index_only`：记录没有原文件路径。
- `present_unverified`：文件存在，没有对应扫描水位可比较。
- `indexed_metadata_matches`：文件大小和 mtime 与水位一致，不等于内容校验通过。
- `changed_since_index`：原文件元数据已变化，仍返回带警告的索引快照。
- `missing`：原文件无法 stat。默认读取返回 `SOURCE_MISSING`（HTTP 404）；
  显式 `allow_archived: true` 才可读取保留快照，续读游标会保留该选项。

隐藏或墓碑会话在搜索、会话预览、消息续读时统一排除，即使已有旧引用或
`allow_archived` 也不能绕过。无效输入返回 `INVALID_ARGUMENT` / `INVALID_CURSOR` /
`INVALID_RANGE`（HTTP 400）。MCP 同样返回结构化错误并设置 `isError: true`。
