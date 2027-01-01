---
name: planofplan
description: 本机 Agent 记忆、用量配额、项目上下文透视与 150+ 技能库路由中枢。
triggers:
  - 查配额还剩多少
  - 查最近改动和需求
  - 跨项目切换透视
  - 搜寻本机技能
---

# planofplan: 本机 agent 洞察中枢查询技能

> 给 coding agent 用的 planofplan MCP 工具使用指南。daemon 常驻本机
> (默认 `http://localhost:9291/mcp`,streamable HTTP)。未接入时:
> `claude mcp add --transport http planofplan http://localhost:9291/mcp`。


## 什么时候用

用户问以下任何一类问题时,优先调 planofplan 工具而不是猜或搜索:

- **额度**:"我还剩多少额度" "5H 窗口什么时候重置" → `plan_quota_status`
- **用量**:"最近烧了多少 token" "这周花了多少钱" → `usage_summary`(注意:本地日志估算,不是账单)
- **找历史对话**:"之前哪个对话聊过 X" → `session_search`
- **深读会话**:"那个对话具体聊了什么" → 拿到 id 后用 `read_session` 分页读。
  页尾的 `Use offset=N to continue` 是机械续读协议——按指示翻页即可;
  截断告知不是错误。`role=user` 只看用户原话,`role=assistant` 只看模型回复。
  交接文本里的 `@session:{<id>}` 引用可直接作为 session_id 使用。
- **接手交接包**:`session_handoff` 导出的是三段信封——Core(自包含摘要,
  零上下文可读)/ References(显式引用清单,带 source_revision)/ Excluded
  (排除项及原因)。包尾有复述验收门:改动前先复述 "What this proposes" 与
  "How the current system works" 并交回核对,复述有偏差就是包缺陷。
  References 里的引用逐跳展开,不要一次性全读;内容版本不符会报 STALE_SOURCE,
  此时重新检索而不是沿用旧内容。
- **repo 脉络**:"这个 repo 最近做了什么" "X 需求落了没有" → `repo_lineage`
- **需求清单**:"最近提了哪些需求" "哪些还没落" → `requirement_status`
- **文件动向**:"最近 agent 都在改什么文件" → `recent_edits`
- **周期回顾**:"这周做了什么、落了多少、各烧多少" → `lineage_report`
- **查技能能力**:"怎么整理 Obsidian 知识库" "用什么 skill 生成 PPT/画架构图" "找找有没有关于 X 的 skill" → `search_skills`
- **项目切换透视**:"切换到 X 项目" "了解一下这个项目背景" "这个项目代码索引建了没有" → `inspect_project_context`
- **仓库经验图谱**:"这个仓库踩过什么坑" "有哪些约束和决定" → `experience_graph`
  (五元组节点:summary 是需求原话零捏造;断言每条带证据引用与等级,
  无证据不入库;引用指向隐藏会话的断言已滤除)。经验卡原文用
  `knowledge_query`;图谱尚未合成时提示用户跑
  `planofplan experience --refresh`。
- **Agent 自己记下的经验**:"以前记过关于 X 的笔记吗" "上次这条经验记在哪" →
  `agent_memory_search`(再 `agent_memory_read { id }` 读全文)。它检索的是 Claude
  auto-memory 与 Codex learned memory 里 agent 自己写下的笔记(INV-3747),每条带
  来源会话 `@session:{…}` / `pop:` 引用、文件路径与 `content_hash`,并固定标注
  "agent 自报 · 未审核 · 不作依据"——转述时保留这个标注,不要把它当成已审核的结论;
  隐藏或已删除会话关联的条目不会返回。

## 交接时怎么写经验候选

收尾交接时(调 `session_handoff` 拿到包之后)顺手把这次踩过的坑写进包里的
「经验候选」段。它是任务列表,格式与规则在段头;条目写在
`<!-- planofplan:experience-candidates:v1 -->` 这一行之后:

- 只写能指回 References 证据的内容;没有证据不写。
- kind 取 `constraint`(必须遵守的约束)/ `decision`(做过的决定)/
  `failed-attempt`(试过不行的路);一行一条,`→` 两侧都要有字。
- 可选缩进行 `- 前置:` 与 `- 证据:`(可解析的引用:`@session:{…}`、`pop:`、
  `req:`、`inv:INV-N`、`ovp://…`、commit sha、URL;其余会被丢弃并告警)。
- 这些是 agent 自报(inferred),未审核,不作依据;planofplan 自己不生成条目,
  也不替你判断真假。

写好后把包交给下一位或用户。人勾选条目后运行
`planofplan knowledge import <交接包.md>`(`--all` 导入全部,`--dry-run` 只报告):
勾选的条目落为 candidate 经验卡(来源类别 `agent_inferred`,不进默认建议),
经人工署名晋级后 `knowledge_query` 与 `experience_graph` 才把它作为建议返回。
MCP 工具全部只读:导入是 CLI,不是 MCP 写入。

第二个候选来源是 agent 记忆本身:`planofplan knowledge import --from-memory <path|id>
--kind constraint|decision|failed-attempt`(可选 `--problem` / `--action` 改写,默认取
记忆原话)把人选中的一条记忆落为 candidate 卡,`sourceRefs` = 来源会话 `@session:{…}` +
记忆文件路径 + `content_hash`。连不上来源会话、或关联隐藏/已删除会话的条目不建卡;
重复导入幂等。kind 必须由人指定——不从内容猜分类。

「连不上来源会话」有两种,`--dry-run` 与 `agent_memory_search` 的出处会分开说:记忆本身没写
来源(`originState: none`),或记忆写了 `originSessionId` 但来源 transcript 已不在索引里
(`missing`——Claude Code 按保留期清理 transcript,记忆文件活得比它久)。两者都算无来源、不建卡;
遇到 `missing` 不要替它猜来源,也不要把记忆内容当成已经核对过的事实。

## 惯例与坑


1. **自指防护**:你是 coding agent 时,`session_search` 请带上
   `exclude=<你自己的 session id>`——否则你正在进行的会话会混进"历史证据"。
2. **成本口径**:`usage_summary`/`lineage_report` 的金额是按本地日志 ×
   公开牌价的估算,不是账单;回答时保留这个限定。
3. **commit 三档证据**:`repo_lineage`/`lineage_report` 里 declared(trailer
   声明)> witnessed(transcript 目击)> candidate(时间窗推断)。
   引用 candidate 级关联时向用户说明是推断。
4. **中文搜索**:`session_search` 走 trigram,查询词 ≥3 字符;两字词用
   `limit` 放宽并接受更宽的召回。
5. **截断不是错误**:列表工具尾部出现 `(showing X of Y — ...)` 时,按建议
   改参(提高 limit/收窄查询/缩短天数)重试,而不是报告失败。
6. 工具全部只读(带 `readOnlyHint` 注解);quota 数据来自 daemon 的周期
   抓取,可能滞后数分钟。
