/** 一个限额窗口（5h / 周 / 月 / 请求数 / 周期余额……）。8 个 plan 的限额模型统一建模为多窗口。 */
export interface QuotaWindow {
  /** 语义窗口 id：rolling_5h | weekly | monthly | requests | credits_period（也可扩展） */
  window: string;
  /** 展示名，如 "5H" / "Week" / "Month" / "Requests" */
  label: string;
  /** 已用数量；只有余额（如 credits）时可 null */
  used: number | null;
  /** 总量；纯余额时可 null */
  total: number | null;
  /** 计量单位。已知语义：percent/requests/credits/prompts/tokens/usd。
   * 也可承载原始币种代码（CNY/USD/EUR/GBP/JPY…）——DeepSeek 等余额型 provider
   * 用 API 响应里的实际币种填，前端按 3 位大写字母识别成货币渲染。 */
  unit: string;
  /** 已用百分比 0-100；未知为 null */
  percentage: number | null;
  /** 重置时间 epoch ms；未知为 null */
  resetAt: number | null;
  /** 窗口开始时间 epoch ms；由 server 根据窗口类型估算或 provider 返回。 */
  startedAt?: number | null;
  /** 附加说明（如 "不限量"、"网页端可见"） */
  note: string | null;
  /** 抓取时间（由写入方填充） */
  fetchedAt?: number;
  /** 高峰/低谷标记；由 tier engine 在 server 端按当前时间注解，非持久化字段。 */
  tier?: 'peak' | 'offpeak' | null;
  /** 当前时段费率倍率：offpeak=0.5，peak=1.0；规则不覆盖为 null。 */
  tierMultiplier?: number | null;
  /** 当前时段人类可读标签（例：'DeepSeek 高峰'）。 */
  tierLabel?: string | null;
  /** 距离下次切换的 epoch 毫秒；切换时间未知时为 null。 */
  tierNextChangeAt?: number | null;
  /** tier 规则使用的 IANA 时区，用于 tooltip 显示。 */
  tierTimezone?: string | null;
  /** 本地历史快照推导的消耗预测；不存在时保持 undefined，兼容旧消费方。 */
  forecast?: QuotaForecast;
}

export type QuotaForecastStatus =
  | 'ok'
  | 'no_consumption'
  | 'insufficient_data'
  | 'stale'
  | 'disabled'
  | 'unknown'
  | 'reset_required';

export type QuotaForecastConfidence = 'high' | 'medium' | 'low' | 'none';
export type QuotaForecastSource = 'adapter_snapshot' | 'manual' | 'unknown';
export type QuotaResetSemantics = 'fixed' | 'rolling' | 'provider_reported_rolling_unverified' | 'unknown';

/** 单个额度窗口的点估计。所有时间字段均为 epoch ms。 */
export interface QuotaForecast {
  status: QuotaForecastStatus;
  confidence: QuotaForecastConfidence;
  /** 观测截止时间。 */
  observedAt: number;
  resetAt: number | null;
  /** 预测使用的计量单位；百分比窗口固定为 percent。 */
  unit: string;
  used: number | null;
  capacity: number | null;
  /** 每小时消耗的额度单位或百分点。 */
  ratePerHour: number | null;
  estimatedExhaustionAt: number | null;
  estimatedUsedAtReset: number | null;
  estimatedRemainingAtReset: number | null;
  /** 理论用尽时间是否早于本次重置；reset 未知时为 null。 */
  expectedToExhaustBeforeReset: boolean | null;
  source: QuotaForecastSource;
  resetSemantics: QuotaResetSemantics;
  sampleCount: number;
  coverageMs: number;
  /** 供 CLI/MCP/UI 直接展示的中文降级原因或方法说明。 */
  reason: string;
}

/** 配额历史的一个聚合点（INV-3564）：[桶起点 ms, 均值, 最小, 最大, 样本数]。 */
export type QuotaHistoryPoint = [number, number, number, number, number];

/** 一个 plan 在一个窗口上的历史序列：快照按桶聚合，只含 percentage 非空的样本。 */
export interface QuotaHistorySeries {
  plan: string;
  window: string;
  label: string | null;
  unit: string;
  /** 相邻两点间隔超过它即为数据空洞（轮询失败、休眠、停用），折线应断开而不是插值。 */
  gapMs: number;
  /** 按时间升序；没有样本的桶不出现。 */
  points: QuotaHistoryPoint[];
}

/** 每 plan 的静态配置（config.json / db plans 表） */
export interface PlanConfig {
  slug: string;
  name: string;
  adapter: string;
  enabled: boolean;
  /** 隐藏:只影响展示(首页卡片与菜单栏下拉都不显示),不动轮询。由 daemon 保存,
   *  两个展示面读同一份状态(INV-3307);缺省 / false = 显示。 */
  hidden?: boolean;
  pollIntervalSec: number;
  /** 引用的手动凭据 id（~/.planofplan/credentials.json 的 key） */
  credRef?: string | null;
  /** adapter 私有参数，如 { region: "cn" } */
  extra: Record<string, string>;
}

export interface AdapterContext {
  plan: PlanConfig;
  now(): number;
  log(msg: string): void;
}

export interface Credential {
  kind: 'bearer';
  value: string;
  /** 来源：manual（credentials.json）| env | auto */
  source: string;
  /** OAuth refresh token supplied by a provider-owned credential store. */
  refreshToken?: string | null;
  /** Previous browser refresh token kept as a one-step fallback after rotation. */
  refreshTokenFallback?: string | null;
  /** WorkOS organization selected by the browser session, when present. */
  organizationId?: string | null;
  /** Browser cookies used by WorkOS when redeeming a browser refresh session. */
  workosCookie?: string | null;
  /** 会话所属 plan slug(factory/kimi 多账号按 slug 隔离浏览器会话链)。 */
  sessionSlug?: string | null;
  /** OAuth access-token expiry, in epoch milliseconds when known. */
  expiresAt?: number | null;
  /** 部分 provider（Codex）需要 account id 头 */
  accountId?: string | null;
  /** 会话型 provider（Cursor）用完整 Cookie 头鉴权 */
  cookie?: string | null;
}

export interface PlanAdapter {
  slug: string;
  /** 自动检测凭据；无则返回 null（UI/CLI 提示手动配置） */
  detectCredentials(ctx: AdapterContext): Promise<Credential | null>;
  /** 拉取并归一化出多窗口快照 */
  fetchUsage(ctx: AdapterContext, cred: Credential): Promise<QuotaWindow[]>;
  /** 缺少凭据时的引导文案 */
  credentialHint?: string;
  /**
   * 是否支持手动 API key/token（auth set / dashboard 设置弹窗）。
   * 默认支持（detectCredentials 都先读 credRef），只有确实无法使用静态
   * 凭据的 adapter 才显式置 false。新 adapter 无需改 UI 即自动获得
   * key 配置入口——避免再出现「后端支持、前端漏掉入口」的缺口。
   */
  manualKey?: boolean;
  /**
   * 多源独立适配器声明：各配额窗口来自互相独立的请求（如 kimi 的 周/5H/月），
   * 单源失败属于常态。声明后 overview 取「每个稳定窗口各自最新一条快照」跨批
   * 粘性合并，本批缺失的窗口沿用最近一次成功数据；未声明（单响应型，如 codex）
   * 保持整批替换语义，避免旧 schema 行幽灵复活。
   */
  stickyWindows?: boolean;
}

export type UsageSource = 'local' | 'official';
export type UsageConfidence = 'measured' | 'official';

/** Normalized token-consumption row. QuotaWindow intentionally does not use this model. */
export interface UsageRecord {
  id: string;
  day: string;
  timestamp: number;
  provider: string;
  model: string;
  sessionId?: string | null;
  project?: string | null;
  sourceFile?: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  billableTokens: number | null;
  estimatedCostUsd: number | null;
  source: UsageSource;
  confidence: UsageConfidence;
  fetchedAt?: number;
}

/** Catalog row for one coding-agent session (work-graph M3). Token columns are
 *  a projection of usage_records, not a second ledger. */
export interface SessionRecord {
  id: string;
  provider: string;
  nativeId: string;
  cwd: string | null;
  title: string | null;
  sourceFile: string | null;
  startedAt: number | null;
  updatedAt: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
  seenAt: number;
  /** Enclosing git root of cwd, when one exists. */
  gitRoot?: string | null;
  /** origin URL, or git root when origin is missing. */
  gitUrl?: string | null;
  /** Display name from origin tail / root basename. */
  gitName?: string | null;
  /** 会话来源归因(session-origin.ts);未标记即真实用户会话。 */
  origin?: SessionOrigin;
  /** codex/claude subagent 的父 session id(provider:<parent_native_id>)。 */
  parentId?: string | null;
  /** 环境型启动方标识(如 `herdr:pane:10`);不进 session_links 边表。 */
  originDetail?: string | null;
  /** 用户数据层(session_user_meta):星标,由读侧联入,不落 sessions 表。 */
  starred?: boolean;
  /** 用户数据层:隐藏,列表默认过滤,「显示已隐藏」时可见。 */
  hidden?: boolean;
  /** 需求文本:从 session_messages 用户消息流抽取(motivation.ts),由读侧附上。 */
  requirement?: string | null;
  /**
   * Multi-dimension git identity for this session.
   * work = cwd walk-up; touch = tool-call paths; commit = git log in the
   * session window. Yarn / requirement project uses touch, not work.
   */
  repos?: SessionRepo[];
  /** 内容搜索（FTS）命中摘要，仅 /api/sessions?q= 时由 server 附上。 */
  messageHit?: SessionMessageHit | null;
}

/** 消息级索引行（session_messages 表）。只存可见文本与 tool_use 入参。 */
export interface SessionMessageRow {
  id: string;
  sessionId: string;
  /** 源文件行号 / part 序号，会话内排序用。 */
  seq: number;
  role: 'user' | 'assistant' | 'tool' | 'system';
  kind: 'text' | 'tool_use' | 'summary';
  toolName: string | null;
  text: string;
  timestamp: number | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Complete normalized visible text; absent for legacy excerpts and tool inputs. */
  fullText?: string | null;
  parserVersion?: number | null;
}

/** 一次内容搜索命中的会话聚合：命中条数 + 最佳片段。snippet 里 \u0001/\u0002 包住命中词。 */
export interface SessionMessageHit {
  sessionId: string;
  count: number;
  snippet: string;
}

/** session_links 表行:session ↔ session 关系边(Launch 实体,§1.4b)。 */
export interface SessionLink {
  /** 被拉起的 session(子)。 */
  fromSession: string;
  /** 发起者 session(父);可能悬空(窗口外/已删),查询侧容忍。 */
  toSession: string;
  /** 首值 'spawned-by'。 */
  kind: string;
  evidenceKind: EvidenceKind;
  createdAt: number;
}

/** /api/sessions/:provider/:id/links 的解析行(带对端 session 摘要)。 */
export interface SessionLinkView {
  sessionId: string;
  evidenceKind: EvidenceKind;
  provider: string | null;
  title: string | null;
  /** true = 对端 session 不在库里(悬空)。 */
  dangling: boolean;
}

/** 计划文件的解析结果(plan 快照的 phases_json 内容)。 */
export interface PlanSection {
  heading: string;
  /** `**Status:** xxx` 行;无则 null。 */
  status: string | null;
  checked: number;
  total: number;
}

/** plan_files 表行(PlanFile 实体,身份 = 文件路径)。 */
export interface PlanFileRecord {
  /** 确定性 id:路径 sha1 前 12 位(与 projects 同款纪律)。 */
  id: string;
  path: string;
  kind: string;
  title: string | null;
  goal: string | null;
  currentPhase: string | null;
  /** 所属 repo(git remote url;无 remote 退 root;非 git 为 null)。 */
  repo: string | null;
  firstSeenAt: number;
  lastSeenAt: number;
  /** 文件从磁盘消失的时间;保留行供历史快照查询(thin-observer 同款)。 */
  missingSince: number | null;
  lastSnapshotId: string | null;
  /** 最近快照的 mtime(mtime 门控:未变则跳过重读/重哈希)。 */
  lastSnapshotMtimeMs: number | null;
  lastSnapshotHash: string | null;
}

/** plan_snapshots 表行(append-only;演进态 = 快照序列,不做任务级身份)。 */
export interface PlanSnapshotRecord {
  /** 确定性 id:<planFileId>:<rawHash 前 12>,同内容重捕幂等。 */
  id: string;
  planFileId: string;
  rawHash: string;
  mtimeMs: number;
  /** 捕获时该文件所在 repo 的 HEAD(verified 对账的 git 锚)。 */
  commitSha: string | null;
  sections: PlanSection[];
  checkboxChecked: number;
  checkboxTotal: number;
  currentPhase: string | null;
  capturedAt: number;
}

/** todo_snapshots 表行(TodoWrite/todo_write 消息快照,演进时间序列)。 */
export interface TodoSnapshotRecord {
  id: string;
  sessionId: string;
  seq: number;
  ts: number | null;
  items: Array<{ title: string; status: string }>;
}

/** progress_notes 表行(§5.3 ④:assistant 尾总结,message_inferred 档)。 */
export interface ProgressNoteRecord {
  /** 确定性 id:<session_id>:<seq>。 */
  id: string;
  sessionId: string;
  seq: number;
  ts: number | null;
  text: string;
}

/** requirements 表行(Requirement 实体,§1.5)。 */
export interface RequirementRecord {
  /** 确定性 id:req:<session_id>:<seq>(推断退化实体 seq = -1)。 */
  id: string;
  sessionId: string;
  /** 证据锚点:user 消息 seq;-1 = 无消息锚点(从 title 退化推断)。 */
  seq: number;
  text: string;
  /** v1 两档;user_confirmed / agent_proposed 是 HITL 后话。 */
  originLevel: 'user_explicit' | 'system_inferred';
  ts: number | null;
  /** span 归因到的 repo url(§1.5:证据窗口内实际碰的 repo)。 */
  repos: string[];
  /** LLM 精炼的需求陈述(可选;原话 text 永不被覆盖——合成缓存不替代原始证据)。 */
  refinedText?: string | null;
  /** 精炼尝试时间(空结果也标记,避免反复重试)。 */
  refinedAt?: number | null;
}

/** session_index_state 表行：消息级索引的行级续扫水位。 */
export interface SessionIndexState {
  path: string;
  mtimeMs: number;
  size: number;
  parsedBytes: number;
  lines: number;
  parserVersion: number;
}

/**
 * zcode 一个会话的变更信号（zcode_session_state 表，INV-4021）。`parts` 来自索引-only 的
 * 计数，抓新增 / 删除；`sessionUpdated` 是 zcode 自己的 session.time_updated——工具调用
 * pending → completed 这类原地更新不加行，只抬 part 与 session 的 time_updated（本机快照
 * 385 个会话、17.5 万次原地更新，没有一次比 session.time_updated 新）。`partUpdated` 是
 * 抽取时精确的 max(part.time_updated)，只给每轮一次的核对用：核对发现它变了而便宜信号
 * 没变，说明有就地更新没碰 session 行，那个会话重抽。
 */
export interface ZcodeSessionState {
  parts: number;
  partUpdated: number;
  sessionUpdated: number;
  parserVersion: number;
  /** 上一次用精确聚合核对过的时刻；每轮核对最久没核对的一个会话。 */
  checkedAt: number;
}

/** session_file_touches 表行:一次工具调用对一个文件的触碰。 */
export interface SessionFileTouch {
  id: string;
  sessionId: string;
  provider: string;
  /** 规范化后的绝对路径(能 resolve 的话)。 */
  filePath: string;
  toolName: string;
  /** read / write / edit / search / …(opOfTool 归类)。 */
  op: string;
  ts: number | null;
  ordinal: number;
}

/** /api/files/sessions 的聚合行:一个文件被哪些 session 碰过。 */
export interface FileTouchSession {
  sessionId: string;
  provider: string;
  title: string | null;
  lastTs: number | null;
  touches: number;
  ops: string[];
}

/** session_commits 表行:session ↔ commit 归因。 */
export interface SessionCommit {
  sessionId: string;
  /** repo url,与 session_repos.url 对齐。 */
  repo: string;
  sha: string;
  /**
   * declared = trailer 声明;witnessed = transcript 目击 git commit 输出 sha,或命令里
   * 写明的 commit message 与 git log 对上(INV-3296);candidate = 时间窗推断。
   */
  kind: 'declared' | 'witnessed' | 'candidate';
  /**
   * 证据来路:trailer = commit message 里的声明;sha = 输出里目击到的 sha;
   * message = 命令里的消息 + 时间窗 + 窗内唯一。message 比 sha 弱(不直接指认 sha),
   * 比 candidate 强。candidate 没有来路。
   */
  evidence?: CommitEvidence;
  ts: number | null;
  summary: string;
  /** commit 触碰文件与 session_file_touches 有交集(candidate 里的强信号)。 */
  fileOverlap: boolean;
  /**
   * 是否已推送到远端(以本地 remote-tracking refs 为准)。
   * undefined = 未知(远端查询失败,按已推送处理,维持渲染链接的旧行为)。
   */
  pushed?: boolean;
}

export type CommitEvidence = 'trailer' | 'sha' | 'message';

/** projects 表行:一等项目实体,身份 = git remote URL(无 remote 退化为 root path)。 */
export interface Project {
  /** url 的确定性短 hash(sha1 前 12 位,见 db.ts projectEntityId)。 */
  id: string;
  url: string;
  name: string;
  /** 本地主根(session_repos.root 的多数值)。 */
  root: string | null;
  createdAt: number;
  lastSeenAt: number;
}

/** 项目页列表/详情的 agent 分解行。 */
export interface ProjectAgentStat {
  provider: string;
  /** 全部 session 数(含自动化)。 */
  sessions: number;
  /** origin='user' 的 session 数。 */
  userSessions: number;
  /** 非 user(subagent/plugin/exec/herdr)的 session 数。 */
  automatedSessions: number;
  tokens: number;
  lastActive: number | null;
}

export interface ProjectListItem extends Project {
  /** 窗口内 session 数(全部 origin)。 */
  sessionCount: number;
  /** 窗口内 origin='user' 的 session 数。 */
  userSessionCount: number;
  /** 窗口内真实在该仓库工作(role='work'/'commit',不含仅顺带 touch)的 session 数。 */
  workSessionCount?: number;
  /** 按 sessions 倒排。 */
  agents: ProjectAgentStat[];
  lastActive: number | null;
  commitCount: number;
  /** commitCount 来源:provenance=真实 git 历史归因缓存;session_commits=会话启发式归因。 */
  commitSource?: 'provenance' | 'session_commits';
  /** 全量考古缓存 commit 总数(用于窗口内 0 commit 时提示「全量 N」,消除左右时间窗割裂)。 */
  totalCommitCount?: number;
  /** 窗口内推导需求数。 */
  requirementCount: number | null;
  /** 是否为真实 git 仓库(远程 URL 或磁盘存在 .git)。 */
  hasGit?: boolean;
  /** 是否属于工具/Skill/临时目录(项目页默认折叠)。 */
  isToolRepo?: boolean;
  /** 归并到此主项目的全部 repo URL(含自身)。 */
  aliasUrls?: string[];
  /** 归并到此主项目的其它别名名称(不含自身 name)。 */
  aliasNames?: string[];
}

export interface ProjectRequirementItem {
  sessionId: string;
  text: string;
  provider: string;
  updatedAt: number;
}

export interface ProjectDetail extends ProjectListItem {
  /** 窗口内 session 时间线(updatedAt 倒排,带 origin/parentId)。 */
  sessions: SessionRecord[];
  /** 窗口内 user session 的推导需求(motivation 抽取)。 */
  requirements: ProjectRequirementItem[];
  /** 窗口内落在该项目的 commit(session_commits where repo = url)。 */
  commits: SessionCommit[];
}

export type GitRole = 'work' | 'touch' | 'commit';
export type EvidenceKind = 'observed' | 'declared' | 'candidate';

/** 会话来源:user=真实用户;subagent=子代理;plugin:claude=被 claude 插件拉起;
 *  exec=脚本化调用(codex_exec/exec);herdr=herdr 窗格关联(启发式)。 */
export type SessionOrigin = 'user' | 'subagent' | 'plugin:claude' | 'exec' | 'herdr';

/** One git repository associated with a session, in a specific role. */
export interface SessionRepo {
  sessionId: string;
  role: GitRole;
  url: string;
  root: string;
  name: string;
  evidenceKind: EvidenceKind;
  firstSeq?: number | null;
}

export interface WorkRequirement {
  id: string;
  sessionId: string;
  text: string;
  provider: string;
  /** Touch-git display name, or '(unmapped)' when the span touched no repo. */
  project: string;
  updatedAt: number;
  /** §1.5 origin 分级(user_explicit / system_inferred),图谱着色用。 */
  originLevel?: string;
}

export interface WorkProject {
  id: string;
  name: string;
  root: string | null;
  url: string | null;
  sessionCount: number;
  providers: string[];
  requirements: WorkRequirement[];
}

export interface WorkNode {
  id: string;
  kind: 'session' | 'project' | 'requirement' | 'commit';
  label: string;
  provider?: string;
  sessionId?: string;
  /** commit 节点专用:与 session 的文件触碰有交集(candidate 里的强信号)。 */
  fileOverlap?: boolean;
  /** requirement 节点专用:§1.5 origin 分级,着色用。 */
  originLevel?: string;
}

export interface WorkEdge {
  from: string;
  to: string;
  kind: 'worked-in' | 'touched' | 'landed-in' | 'in-project' | 'has-requirement';
  /**
   * work/touch filesystem facts are observed. Time-window commit matches are
   * candidate. Commit trailers are declared. Semantic clustering is not written.
   */
  evidenceKind: EvidenceKind;
}

export interface WorkGraph {
  projects: WorkProject[];
  nodes: WorkNode[];
  edges: WorkEdge[];
}

export interface TranscriptTurn {
  role: 'user' | 'assistant' | 'tool';
  text: string;
  toolName?: string;
}

export type ResumeKind = 'cli' | 'url' | 'app';

/** Per-provider resume override in ~/.planofplan/config.json → resume.<provider>. */
export interface ResumeOverride {
  kind?: ResumeKind;
  /** CLI path or name. `~` is expanded. Example: ~/.local/bin/claude.sh */
  bin?: string;
  /** Extra argv after the binary; `{id}` is replaced with the native session id. */
  args?: string[];
  /** Extra env for Terminal launch. Prefer a wrapper script over putting secrets here. */
  env?: Record<string, string>;
  /** URL jump; `{id}` and `{cwd}` are interpolated. */
  url?: string;
  /** macOS app name for `open -a`, e.g. ZCode. */
  app?: string;
}

export type ResumeConfig = Record<string, ResumeOverride>;

export interface SessionResume {
  available: boolean;
  command: string | null;
  reason?: string;
  kind?: ResumeKind;
  label?: string;
}

export interface SessionTranscript {
  session: SessionRecord;
  turns: TranscriptTurn[];
  truncated: boolean;
  resume: SessionResume;
}

export interface SessionList {
  generatedAt: number;
  since: number;
  until: number;
  sessions: SessionRecord[];
  byProvider: Array<{ provider: string; count: number }>;
  byProject: Array<{ project: string; count: number }>;
  graph: WorkGraph;
  indexedAt: number | null;
  indexStatus: 'idle' | 'running';
}

export interface UsageScanFile {
  path: string;
  provider: string;
  size: number;
  mtimeMs: number;
  scannedAt: number;
  scannedSince: number;
  parsedBytes: number;
  cursorJson?: string | null;
}

export interface UsageAggregate {
  key: string;
  day?: string;
  provider: string;
  model: string;
  recordCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  billableTokens: number | null;
  estimatedCostUsd: number | null;
  source?: UsageSource;
  confidence?: UsageConfidence;
  lastFetchedAt?: number | null;
}

export interface UsageReport {
  generatedAt: number;
  since: number;
  until: number;
  recordCount: number;
  totals: Omit<UsageAggregate, 'key' | 'day' | 'provider' | 'model' | 'source' | 'confidence' | 'recordCount'> & {
    recordCount: number;
  };
  daily: UsageAggregate[];
  models: UsageAggregate[];
  providers: UsageAggregate[];
  sources: Array<{
    source: UsageSource;
    confidence: UsageConfidence;
    recordCount: number;
    totalTokens: number;
    estimatedCostUsd: number | null;
    fetchedAt: number | null;
  }>;
  /** 按 plan 归属的用量汇总（usage provider/model → plan 映射），供 menubar
   * 分页页脚显示当页 provider 的用量；与 totals 同源同缓存。 */
  byPlan: PlanUsageSummary[];
}

export interface PlanUsageSummary {
  plan: string;
  totalTokens: number;
  estimatedCostUsd: number | null;
  topModels: Array<{ model: string; totalTokens: number }>;
  topProjects: Array<{ project: string; totalTokens: number; estimatedCostUsd: number | null }>;
  /** 最近活跃会话（dsh 深链跳转用）；url 仅对有跳转目标的 provider 生成。 */
  recentSessions: Array<{ sessionId: string; timestamp: number; project: string | null; url: string | null }>;
  /** 30 天逐日序列（今日/图表用），按 day 升序。 */
  daily: Array<{ day: string; totalTokens: number; estimatedCostUsd: number | null }>;
}

/** 带错误分类的 adapter 异常，供 scheduler 判定 auth/network/api/parse */
export class AdapterError extends Error {
  constructor(
    public kind: 'auth' | 'network' | 'api' | 'parse' | 'unknown',
    message: string,
    /** 服务端明示的恢复等待（429 的 retry-after / x-ratelimit-reset）。
     * 调度器据此把 paused_until 推到恢复时刻，而不是按失败次数猜。 */
    public retryAfterSec?: number,
  ) {
    super(message);
    this.name = 'AdapterError';
  }
}

export interface PlanStateRow {
  plan_id: string;
  last_success_at: number | null;
  last_attempt_at: number | null;
  last_error: string | null;
  consecutive_failures: number;
  paused_until: number | null;
  auth_status: string;
}

export const AUTH_STATUS = {
  AUTO: 'auto',
  MANUAL: 'manual',
  MISSING: 'missing',
  INVALID: 'invalid',
  UNKNOWN: 'unknown',
} as const;

export interface SkillRecord {
  name: string;
  path: string;
  description: string;
  allowedTools?: string[];
  triggers?: string[];
  mtimeMs: number;
  updatedAt: number;
}

export interface SkillHit {
  name: string;
  path: string;
  description: string;
  allowedTools?: string[];
  triggers?: string[];
  score?: number;
}

/** INV-485 经验卡:约束/决定/失败尝试的证据化沉淀。状态与 INV 任务状态完全独立;
 *  candidate 卡绝不进入默认建议,审核(reviewed)是唯一人工晋级的有效态。 */
export type KnowledgeCardKind = 'constraint' | 'decision' | 'failed-attempt';
export type KnowledgeCardStatus = 'candidate' | 'reviewed' | 'rejected';
/** 来源类别(INV-3647):这张卡是谁写下的。null = 未标注(旧行与表单建卡)。 */
export const KNOWLEDGE_SOURCE_CLASSES = ['user_direct', 'local_verified', 'agent_inferred', 'external_untrusted', 'unknown'] as const;
export type KnowledgeCardSourceClass = (typeof KNOWLEDGE_SOURCE_CLASSES)[number];

// ── Agent 记忆(INV-3747):Claude auto-memory 与 Codex learned memory 的只读索引 ──

/** 记忆文件来自哪个 agent 的目录。 */
export type AgentMemoryProvider = 'claude' | 'codex';

/** 记忆正文的一个分节(按 markdown 标题切分);标题之前的引言 heading 为空串。 */
export interface AgentMemorySection {
  /** 标题级别(1–6);引言为 0。 */
  level: number;
  heading: string;
  body: string;
}

/**
 * 一条 agent 记忆(L1,可随索引重建)。内容恒为 agent 自报:能检索、带出处,
 * 但不是人核对过的事实,不自动成为 reviewed 知识。
 */
export interface AgentMemoryRecord {
  /** `${provider}:${sha256(path) 前 16 位}`,确定性 id。 */
  id: string;
  provider: AgentMemoryProvider;
  /** 记忆文件的绝对路径(L0,只读)。 */
  path: string;
  /** 文件内容 sha256;增量水位按它判定,不按 mtime。 */
  contentHash: string;
  /** Claude originSessionId / Codex thread_id 原值;没写为 null。 */
  originNativeId: string | null;
  /** 索引里连得上的来源会话 id(provider:native_id);连不上为 null。 */
  originSession: string | null;
  /** cwd 落在已识别仓库内时的仓库 URL(归一化);否则 null。 */
  repo: string | null;
  title: string | null;
  /** 一行描述:Claude 的 description 字段 / Codex 标题后的首段。 */
  description: string | null;
  sections: AgentMemorySection[];
  cwd: string | null;
  /** Codex 头部的 git_branch;Claude 为 null。 */
  gitBranch: string | null;
  /** Codex 头部的 rollout_path;Claude 为 null。 */
  rolloutPath: string | null;
  /** Claude frontmatter 的 name;Codex 为 null。 */
  name: string | null;
  nodeType: string | null;
  type: string | null;
  /** Claude modified / Codex updated_at,毫秒;没写为 null。 */
  updatedAt: number | null;
  /** 文件 mtime(毫秒),只作记录,不参与水位判定。 */
  mtime: number;
  size: number;
  firstSeenAt: number;
}

/** 会话 → 记忆的引用边:Codex 回答里的 <oai-mem-citation>,或 Claude 的 originSessionId 反查。 */
export interface AgentMemoryCite {
  sessionId: string;
  /** Codex 引用:引用里原样的相对路径(rollout_summaries/<名>.md);origin 边:记忆文件绝对路径。 */
  memoryPath: string;
  /** 引用的行区间,如 "19-31,40-41";origin 边为 null。 */
  lines: string | null;
  source: 'oai-mem-citation' | 'origin';
  /** 引用所在的消息 id(供 pop: 消息级引用);origin 边为 null。 */
  messageId: string | null;
  /** 引用块 <rollout_ids> 里合法的 UUID(所描述的线程);非法的已忽略。 */
  rolloutIds: string[];
}

export interface KnowledgeCardSourceRef {
  /** @session:{id} / requirement id / commit sha / 自由 url */
  ref: string;
  note?: string;
}

export interface KnowledgeCardCounterexample {
  text: string;
  source?: string;
  at: number;
}

export interface KnowledgeCardRecord {
  id: string;
  kind: KnowledgeCardKind;
  /** 问题/场景:什么情况下查这张卡。 */
  problem: string;
  /** 结论/动作:约束是什么、决定了什么、什么尝试失败。 */
  action: string;
  /** 前置条件与适用范围说明(自由文本)。 */
  preconditions: string | null;
  /** 适用仓库(url 或名称片段;null = 不限)。 */
  repo: string | null;
  /** 适用文件/模块(repo 相对路径)。 */
  scopePaths: string[];
  /** 建卡时的 commit 锚点(证据版本,供过期判断)。 */
  repoRevision: string | null;
  /** 适用版本范围说明(自由文本)。 */
  versionRange: string | null;
  /** 来源证据;没有来源的卡不允许进入 reviewed。 */
  sourceRefs: KnowledgeCardSourceRef[];
  counterexamples: KnowledgeCardCounterexample[];
  status: KnowledgeCardStatus;
  /** 来源类别;agent 自报的候选恒为 agent_inferred,人工署名晋级后也不改写。 */
  sourceClass?: KnowledgeCardSourceClass | null;
  reviewer: string | null;
  reviewedAt: number | null;
  /** 到期时间(null=不过期);过期由查询层按时间推导,不改写存储状态。 */
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
}

// ── 经验图谱节点(INV-2169,M8;借鉴 EGM bootstrap 五元组契约)────────

/** 证据等级:reviewed=知识卡人工审核;declared/witnessed/candidate=commit 归因三档。 */
export type ExperienceEvidenceLevel = 'declared' | 'witnessed' | 'candidate' | 'reviewed';

export interface ExperienceEvidence {
  /** 可解析证据引用:@session:{…} / pop:… / req:… / inv:INV-N / ovp://… / commit sha(7-40 hex) / URL。 */
  ref: string;
  level: ExperienceEvidenceLevel;
}

export interface ExperienceInvariant {
  /** 断言文本;每条必须带 ≥1 条证据引用,无证据断言拒绝入库。 */
  text: string;
  evidence: ExperienceEvidence[];
}

export type ExperienceNodeKind = 'leaf' | 'index';

export interface ExperienceNodeRecord {
  /** 内容指纹 id(expv:<hash>);同 id 幂等,内容回退复活旧行。 */
  id: string;
  nodeKind: ExperienceNodeKind;
  /** 仓库键(url 或名称,与 session_repos/knowledge_cards 对齐)。 */
  repo: string;
  /** leaf:需求 id 锚;index:仓库键本身。 */
  path: string;
  /** 父节点逻辑键(index 行为 exp-index:<repo>),稳定于内容变更,非行 id。 */
  parentId: string | null;
  /** 自包含摘要(需求原话/聚合事实;零捏造)。 */
  summary: string;
  /** LLM 可选精炼(镜像 requirements.refined_text);空串=已尝试无精炼,null=未尝试。 */
  summaryRefined: string | null;
  /** 对外接触面:文件路径(仓库相对)/工具名。 */
  interface: string[];
  invariants: ExperienceInvariant[];
  /** 观察到的行为副作用(commit 摘要等,带等级标注)。 */
  sideEffects: string[];
  /** 内容来源指纹(稳定标识,不含时间戳),参与幂等比较。 */
  sources: Record<string, unknown>;
  status: 'active' | 'superseded';
  supersededBy: string | null;
  createdAt: number;
  updatedAt: number;
}

/** saveExperienceNode 的落库结果动作。 */
export type ExperienceNodeSaveAction = 'created' | 'superseded' | 'unchanged' | 'resurrected';

export interface ExperienceNodeSaveResult {
  action: ExperienceNodeSaveAction;
  id: string;
}

// ── 仓库 Commit 级多 Agent 与模型归因考古(INV-2195,M3) ───────────────

export type CommitProvenanceTier =
  | 'hunk-matched'
  | 'declared'
  | 'witnessed-author'
  | 'hunk-partial'
  | 'write-touch'
  | 'bash-write'
  | 'merged-only'
  | 'unattributed';

export type CommitRelayKind =
  | ''
  | 'cross-agent-code'
  | 'cross-model-code'
  | 'multi-session-code'
  | 'write-then-merge';

export interface CommitProvenanceAuthor {
  provider: string;
  model: string;
  lines: number;
  source: string;
}

/**
 * 该会话写过的行落在这条 commit 的位置(INV-3296):按文件给出 [start, end] 行号区间
 * (新文件行号,1 起;相邻行合并成一个区间)。
 */
export interface CommitProvenanceHitRanges {
  file: string;
  ranges: Array<[number, number]>;
  /** 区间数超过上限被截断,只保留最靠前的若干个。 */
  truncated: boolean;
}

export interface CommitProvenanceSessionHit {
  provider: string;
  sessionId: string;
  model: string;
  lines: number;
  strongLines: number;
  files: string[];
  title: string;
  /** 命中的行号区间;commit 没有可解析的 @@ 头时不输出。 */
  hitRanges?: CommitProvenanceHitRanges[];
}

export interface CommitProvenanceRecord {
  repoUrl: string;
  sha: string;
  prNumber: number | null;
  committedAt: number;
  authorName: string;
  subject: string;
  tier: CommitProvenanceTier;
  primaryProvider: string | null;
  primaryModel: string | null;
  totalDistLines: number;
  matchedDistLines: number;
  relayKind: CommitRelayKind;
  filesCount: number;
  files: string[];
  authors: CommitProvenanceAuthor[];
  declared: string[];
  witnessedAuthor: string[];
  mergedBy: string[];
  reviewers: string[];
  sessions: CommitProvenanceSessionHit[];
  analyzerVersion: number;
  analyzedAt: number;
}

export interface RepoHistorySummary {
  repoUrl: string;
  repoName: string;
  repoRoot: string | null;
  days: number | null;
  dateRange: string;
  totalCommits: number;
  prCount: number;
  cachedCommits: number;
  newlyAnalyzedCommits: number;
  sessionsScanned: number;
  elapsedMs: number;
  authorAttributed: number;
  authorPct: number;
  mergedOnly: number;
  unattributed: number;
  tierCounts: Record<string, number>;
  totalLines: number;
  matchedLines: number;
  matchedLinesPct: number;
  activeProviders: string[];
  providerCommits: Record<string, number>;
  modelLines: Array<{ provider: string; model: string; lines: number }>;
  dirOwnership: Array<{ dir: string; commits: number; providers: Record<string, number> }>;
  daily: Array<{ day: string; providers: Record<string, number>; linesByProvider: Record<string, number> }>;
  relayCounts: {
    crossAgentCode: number;
    crossModelCode: number;
    multiSessionCode: number;
    writeThenMerge: number;
  };
}

export interface RepoHistoryReport {
  cached: boolean;
  summary: RepoHistorySummary;
  records: CommitProvenanceRecord[];
  /** 窗口内总 commit 记录数(启用 limit 截断时与 records.length 区分)。 */
  recordsTotal?: number;
  /** 是否因 limit 截断了 records 明细(summary 始终基于全量计算)。 */
  recordsTruncated?: boolean;
}
