import { Database } from 'bun:sqlite';
import { isFtsQueryError, likeAllTerms, likeClauses, likeSnippet, planMessageQuery, searchableRowSql } from './message-query.ts';
import { redactNullable } from './redact.ts';
import { createHash } from 'node:crypto';
import type {
  AgentMemoryCite,
  AgentMemoryProvider,
  AgentMemoryRecord,
  AgentMemorySection,
  FileTouchSession,
  PlanConfig,
  PlanStateRow,
  Project,
  QuotaWindow,
  QuotaHistorySeries,
  PlanFileRecord,
  PlanSection,
  PlanSnapshotRecord,
  ProgressNoteRecord,
  RequirementRecord,
  SessionCommit,
  SessionFileTouch,
  KnowledgeCardRecord,
  SessionLink,
  SessionLinkView,
  TodoSnapshotRecord,
  SessionIndexState,
  ZcodeSessionState,
  SessionMessageHit,
  SessionMessageRow,
  SessionRecord,
  SessionRepo,
  UsageRecord,
  UsageReport,
  UsageScanFile,
  ExperienceNodeRecord,
  ExperienceNodeSaveResult,
  CommitProvenanceAuthor,
  CommitProvenanceRecord,
  CommitProvenanceSessionHit,
  CommitProvenanceTier,
  CommitRelayKind,
} from './types.ts';
import { buildUsageReport } from './usage.ts';
import { codexThreadFromPath } from './codex-rollout.ts';
import { nameOfUrl, planRepoNameOf } from './repos.ts';
import { isKnownEnvelope } from './motivation.ts';
import { backfillLaunchLinks } from './session-links.ts';
import { materializeRequirements } from './requirements.ts';
import { materializePlanFiles, materializeProgressNotes, materializeTodoSnapshots } from './plans.ts';

/** projects.id:url 的确定性短 hash(sha1 前 12 位)。无 remote 的 repo 用
 *  root path 做输入(dsh-track 同款退化),同输入必得同 id,物化幂等。 */
export function projectEntityId(url: string): string {
  return createHash('sha1').update(url).digest('hex').slice(0, 12);
}

/** 配额快照保留期:纯时序数据,过期即清,否则每天 ~2 万行无限累积。
 *  PLANOFPLAN_SNAPSHOT_RETENTION_DAYS 可调(默认 90,非法值回落 90)。 */
export function snapshotRetentionDays(): number {
  const raw = Number(process.env.PLANOFPLAN_SNAPSHOT_RETENTION_DAYS);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 90;
}

/** 库空间回收阈值:空闲页超过它才值得 VACUUM/增量回收,常态扫描零成本。 */
export const SPACE_RECLAIM_THRESHOLD_BYTES = 256 * 1024 * 1024;

/** 单条会话允许归属为项目活跃证据的最大 touch 仓库数(INV-2200):
 *  全盘清理/备份/盘点类会话常一次 touch 10~60 个仓库,超过此阈值时仅保留其 role='work'/'commit',
 *  不再向所有路过仓库广播「刚活跃」假象。 */
export const MAX_TOUCH_REPOS_PER_SESSION = 5;

/** 一次性存量 updated_at 漂移校准哨兵(INV-2200)。 */
export const UPDATED_AT_RECONCILE_STATE_PATH = '__reconcile_drifted_updated_at_v1__';

/** 稳定窗口键：跨批次语义稳定，可安全粘性沿用（latestStickyByPlan 只回填这些键）。 */
const STABLE_SNAPSHOT_WINDOWS = ['rolling_5h', 'weekly', 'monthly', 'requests', 'credits_period'] as const;

/** 窗口展示等级：5h → 周 → 月 → 请求数 → 周期额度 → 自定义（standard_* / core_* 车道再按 5h/周/月细分）。
 *  卡片的窗口顺序（latestByPlan / latestAll）与历史接口的序列顺序（snapshotWindows）共用它，两处不会走散。 */
const SNAPSHOT_WINDOW_RANK_SQL = `CASE
    WHEN window = 'rolling_5h' OR window LIKE 'standard_%' THEN 10
    WHEN window LIKE 'core_%' OR window = 'weekly' THEN 20
    WHEN window = 'monthly' THEN 30
    WHEN window = 'requests' THEN 40
    WHEN window = 'credits_period' THEN 50
    ELSE 100
  END,
  CASE
    WHEN window = 'rolling_5h' OR window LIKE '%_5h' THEN 10
    WHEN window = 'weekly' OR window LIKE '%_weekly' THEN 20
    WHEN window = 'monthly' OR window LIKE '%_monthly' THEN 30
    ELSE 100
  END`;

/** 窗口展示顺序：先按等级，同级按窗口名，再按标签。 */
const SNAPSHOT_WINDOW_ORDER_SQL = `${SNAPSHOT_WINDOW_RANK_SQL}, window, label`;

/** 存量脱敏回填的完成哨兵(INV-898);sessions.ts 的孤儿水位清理必须跳过它。 */
export const REDACT_BACKFILL_STATE_PATH = '__redact_backfill_v1__';

/** 当前 schema 迁移天花板:迁移链每级 `PRAGMA user_version = N` 的最大值。
 *  测试断言迁移完成度时引用本常量,不要硬编码,避免每次加迁移破一片。 */
export const SCHEMA_VERSION = 15;

/**
 * The FTS triggers, generated from searchableRowSql so the index, message_search and the
 * web API agree on which rows are searchable (INV-900). ensureSearchTriggers compares the
 * stored definitions with these on every open and rebuilds when they differ, so a change
 * here reaches existing databases without a user_version gate.
 */
function ftsTriggerSql(ifNotExists: boolean): string[] {
  const create = `CREATE TRIGGER ${ifNotExists ? 'IF NOT EXISTS ' : ''}`;
  return [
    `${create}session_messages_fts_ai AFTER INSERT ON session_messages
  WHEN ${searchableRowSql('new')} BEGIN
  INSERT INTO session_messages_fts(rowid, text) VALUES (new.rowid, new.text);
END`,
    `${create}session_messages_fts_ad AFTER DELETE ON session_messages
  WHEN ${searchableRowSql('old')} BEGIN
  INSERT INTO session_messages_fts(session_messages_fts, rowid, text)
  VALUES ('delete', old.rowid, old.text);
END`,
    // 逐语句条件(不能用单个 WHEN):可检索性双向变化都要保持索引与内容表一致
    `${create}session_messages_fts_au AFTER UPDATE ON session_messages BEGIN
  INSERT INTO session_messages_fts(session_messages_fts, rowid, text)
  SELECT 'delete', old.rowid, old.text WHERE ${searchableRowSql('old')};
  INSERT INTO session_messages_fts(rowid, text)
  SELECT new.rowid, new.text WHERE ${searchableRowSql('new')};
END`,
  ];
}

type AgentMemoryRow = {
  id: string; provider: string; path: string; content_hash: string; origin_native_id: string | null;
  origin_session: string | null; repo: string | null; title: string | null; description: string | null;
  sections: string; cwd: string | null; git_branch: string | null; rollout_path: string | null; name: string | null;
  node_type: string | null; type: string | null; updated_at: number | null; mtime: number; size: number;
  first_seen_at: number; search_text: string;
};

function parseJsonArray<T>(text: string | null | undefined): T[] {
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch {
    return [];
  }
}

/** 进 FTS 的可检索正文:标题、描述、各分节标题与正文(全部是记忆文件的原话)。 */
function agentMemorySearchText(memory: Pick<AgentMemoryRecord, 'title' | 'description' | 'sections'>): string {
  return [
    memory.title ?? '',
    memory.description ?? '',
    ...memory.sections.flatMap((section) => [section.heading, section.body]),
  ].filter(Boolean).join('\n');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS plans (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  adapter TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  poll_interval_sec INTEGER NOT NULL DEFAULT 60,
  cred_ref TEXT,
  extra TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id TEXT NOT NULL,
  window TEXT NOT NULL,
  label TEXT,
  used REAL,
  total REAL,
  unit TEXT NOT NULL DEFAULT 'percent',
  percentage REAL,
  reset_at INTEGER,
  fetched_at INTEGER NOT NULL,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_snapshots_latest ON snapshots(plan_id, window, fetched_at DESC);
CREATE INDEX IF NOT EXISTS idx_snapshots_plan_fetched ON snapshots(plan_id, fetched_at DESC);
CREATE TABLE IF NOT EXISTS plan_state (
  plan_id TEXT PRIMARY KEY,
  last_success_at INTEGER,
  last_attempt_at INTEGER,
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  paused_until INTEGER,
  auth_status TEXT NOT NULL DEFAULT 'unknown'
);
CREATE TABLE IF NOT EXISTS usage_records (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  session_id TEXT,
  project TEXT,
  source_file TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  billable_tokens INTEGER,
  estimated_cost_usd REAL,
  source TEXT NOT NULL,
  confidence TEXT NOT NULL,
  fetched_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_records_time ON usage_records(timestamp);
CREATE INDEX IF NOT EXISTS idx_usage_records_provider_model ON usage_records(provider, model, timestamp);
CREATE TABLE IF NOT EXISTS usage_scan_files (
  path TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms REAL NOT NULL,
  scanned_at INTEGER NOT NULL,
  scanned_since INTEGER NOT NULL,
  parsed_bytes INTEGER NOT NULL DEFAULT 0,
  cursor_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_usage_scan_files_provider ON usage_scan_files(provider);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  native_id TEXT NOT NULL,
  cwd TEXT,
  title TEXT,
  source_file TEXT,
  started_at INTEGER,
  updated_at INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL,
  seen_at INTEGER NOT NULL,
  git_root TEXT,
  git_url TEXT,
  git_name TEXT,
  origin TEXT NOT NULL DEFAULT 'user',
  parent_id TEXT,
  origin_detail TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_native ON sessions(provider, native_id);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_cwd ON sessions(cwd);
CREATE TABLE IF NOT EXISTS session_repos (
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  url TEXT NOT NULL,
  root TEXT,
  name TEXT NOT NULL,
  evidence_kind TEXT NOT NULL,
  first_seq INTEGER,
  PRIMARY KEY (session_id, role, url)
);
CREATE INDEX IF NOT EXISTS idx_session_repos_session ON session_repos(session_id);
CREATE INDEX IF NOT EXISTS idx_session_repos_name ON session_repos(name);
-- 消息级索引：只存 user/assistant 可见文本 + tool_use 入参（截断），tool_result 正文不入库。
CREATE TABLE IF NOT EXISTS session_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'text',
  tool_name TEXT,
  text TEXT,
  timestamp INTEGER,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER
);
CREATE INDEX IF NOT EXISTS idx_session_messages_session ON session_messages(session_id, seq);
-- trigram：中文子串搜索的最短查询是 3 字符，更短的查询由 Store 回退 LIKE。
-- 只索引用户可见文本与 shell 类工具的命令(searchableRowSql,INV-900):其余工具
-- 入参 JSON 是搜索噪音也是体积大头(实测 915MB 索引里六成来自 156k 行工具入参)。
CREATE VIRTUAL TABLE IF NOT EXISTS session_messages_fts USING fts5(
  text, content=session_messages, content_rowid=rowid, tokenize='trigram');
${ftsTriggerSql(true).join(';\n')};
-- 消息级行级续扫水位（字节偏移 + 行号 + 解析器版本）。
CREATE TABLE IF NOT EXISTS session_index_state (
  path TEXT PRIMARY KEY,
  mtime_ms REAL NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  parsed_bytes INTEGER NOT NULL DEFAULT 0,
  lines INTEGER NOT NULL DEFAULT 0,
  parser_version INTEGER NOT NULL DEFAULT 1
);
-- zcode 整库的按会话变更信号(INV-4021)。zcode 的全部会话在同一个 WAL 库里,主文件
-- mtime 不可信,字节水位用不上;每个会话记 part 行数(索引-only 计数)、zcode 自己的
-- session.time_updated 与抽取时精确的 max(part.time_updated),下一轮信号没变的会话不重抽。
-- 可重建的 L1:删库即失,首轮全量重抽后再记。
CREATE TABLE IF NOT EXISTS zcode_session_state (
  native_id TEXT PRIMARY KEY,
  parts INTEGER NOT NULL,
  part_updated INTEGER NOT NULL,
  session_updated INTEGER NOT NULL,
  parser_version INTEGER NOT NULL,
  checked_at INTEGER NOT NULL DEFAULT 0
);
-- 用户数据层:星标/隐藏/删除墓碑(参照 Wake 的 tombstones 双键设计)。
-- L1 目录可整体重建,用户意图必须独立存放:重建后墓碑拦住被删 session 复活,
-- 星标/隐藏也要幸存。file_path 键在 id 提取规则变化时兜底。
CREATE TABLE IF NOT EXISTS session_user_meta (
  session_id TEXT PRIMARY KEY,
  file_path TEXT,
  starred INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_user_meta_file ON session_user_meta(file_path);
-- 额度告警状态(INV-922):用户状态,扫描与重建都不碰。一行 = 该窗口本周期已提醒;
-- 删除 = 重新武装;delivered_at 为空 = 等待菜单栏 app 发通知。
CREATE TABLE IF NOT EXISTS quota_alerts (
  key TEXT PRIMARY KEY,
  plan_slug TEXT NOT NULL,
  window TEXT NOT NULL,
  kind TEXT NOT NULL,
  value REAL,
  threshold REAL,
  message TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);
-- 文件 touch 行为层:tool_use 入参里的结构化文件路径(Bash command 不解析)。
CREATE TABLE IF NOT EXISTS session_file_touches (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  file_path TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  op TEXT NOT NULL,
  ts INTEGER,
  ordinal INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_file_touches_path ON session_file_touches(file_path);
CREATE INDEX IF NOT EXISTS idx_session_file_touches_session ON session_file_touches(session_id, ordinal);
-- commit 归因:session ↔ git commit(declared trailer / candidate 时间窗)。
-- evidence:证据来路(trailer / sha / message),witnessed 靠它区分强弱;旧行为 NULL。
CREATE TABLE IF NOT EXISTS session_commits (
  session_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  sha TEXT NOT NULL,
  kind TEXT NOT NULL,
  ts INTEGER,
  summary TEXT,
  file_overlap INTEGER NOT NULL DEFAULT 0,
  pushed INTEGER NOT NULL DEFAULT 1,
  evidence TEXT,
  PRIMARY KEY (session_id, sha)
);
CREATE INDEX IF NOT EXISTS idx_session_commits_sha ON session_commits(sha);
-- commit witness:transcript 里 git commit 输出的 sha 目击(tool_use↔tool_result
-- 配对,L1 派生可重建)。归因时与 git log 按 sha 前缀合并成 witnessed 分级。
CREATE TABLE IF NOT EXISTS session_commit_witnesses (
  session_id TEXT NOT NULL,
  sha TEXT NOT NULL,
  ts INTEGER,
  PRIMARY KEY (session_id, sha)
);
CREATE INDEX IF NOT EXISTS idx_scw_sha ON session_commit_witnesses(sha);
-- commit message 目击:transcript 里 git commit 命令写明的消息全文(L1 派生可重建)。
-- 带 -q 的提交输出里没有 sha,这条通道不依赖输出;归因时与 git log 按
-- 「消息相同 + 时间窗 + 窗内唯一」对上,落成 witnessed(evidence='message')。
CREATE TABLE IF NOT EXISTS session_commit_message_witnesses (
  session_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  ts INTEGER NOT NULL,
  PRIMARY KEY (session_id, subject, ts)
);
CREATE INDEX IF NOT EXISTS idx_session_commits_repo ON session_commits(repo, ts);
-- 一等项目实体:身份 = git remote URL(无 remote 退化为 root path)。
-- 从 session_repos 物化(collectSessionCatalog 末尾增量 upsert + v5 迁移 backfill)。
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  url TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  root TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
-- session↔session 关系边(Launch 实体,ia-redesign §1.4b)。首值 kind='spawned-by',
-- 方向:from=被拉起的(子)→ to=发起者(父)。to 允许悬空(窗口外/已删)。
CREATE TABLE IF NOT EXISTS session_links (
  from_session TEXT NOT NULL,
  to_session TEXT NOT NULL,
  kind TEXT NOT NULL,
  evidence_kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (from_session, to_session, kind)
);
CREATE INDEX IF NOT EXISTS idx_session_links_to ON session_links(to_session, kind);
-- 需求实体(ia-redesign §1.5):从 user 消息流规则抽取,origin 分级 + span
-- 级项目归因(requirement_repos,证据窗口内实际碰的 repo)。
CREATE TABLE IF NOT EXISTS requirements (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  origin_level TEXT NOT NULL,
  ts INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_requirements_session ON requirements(session_id);
CREATE INDEX IF NOT EXISTS idx_requirements_ts ON requirements(ts);
CREATE TABLE IF NOT EXISTS requirement_repos (
  requirement_id TEXT NOT NULL,
  url TEXT NOT NULL,
  PRIMARY KEY (requirement_id, url)
);
CREATE INDEX IF NOT EXISTS idx_requirement_repos_url ON requirement_repos(url);
-- 计划态实体(§5 计划研究):plan 文件身份锚路径,append-only 快照序列;
-- todo_snapshots 是消息层(TodoWrite)的演进快照。不做任务级身份(thin-observer 教训)。
CREATE TABLE IF NOT EXISTS plan_files (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  title TEXT,
  goal TEXT,
  current_phase TEXT,
  repo TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  missing_since INTEGER,
  last_snapshot_id TEXT,
  last_snapshot_mtime_ms INTEGER,
  last_snapshot_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_plan_files_repo ON plan_files(repo);
CREATE TABLE IF NOT EXISTS plan_snapshots (
  id TEXT PRIMARY KEY,
  plan_file_id TEXT NOT NULL,
  raw_hash TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  commit_sha TEXT,
  sections_json TEXT NOT NULL,
  checkbox_checked INTEGER NOT NULL,
  checkbox_total INTEGER NOT NULL,
  current_phase TEXT,
  captured_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plan_snapshots_file ON plan_snapshots(plan_file_id, captured_at);
CREATE TABLE IF NOT EXISTS todo_snapshots (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ts INTEGER,
  items_json TEXT NOT NULL,
  UNIQUE (session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_todo_snapshots_session ON todo_snapshots(session_id, seq);
-- ④ 尾总结:assistant 干完活的自报(已完成/本轮/下一步…),message_inferred 档。
CREATE TABLE IF NOT EXISTS progress_notes (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ts INTEGER,
  text TEXT NOT NULL,
  UNIQUE (session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_progress_notes_session ON progress_notes(session_id, seq);
-- Handoff(§1.7):一次导出动作一行,交接链可观测。源悬空也保留(历史)。
-- target_session_id/linked_at(INV-1427):交付后被目标 provider 在 target_dir
-- 新起的会话接住时回链;只说明「被接住」,不证明读完包或验收完成。
CREATE TABLE IF NOT EXISTS handoffs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  provider TEXT,
  target_dir TEXT NOT NULL,
  package_path TEXT NOT NULL,
  ok INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  target_session_id TEXT,
  linked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_handoffs_source ON handoffs(source_type, source_id, created_at);
-- 经验卡(INV-485):约束/决定/失败尝试的证据化沉淀。candidate/reviewed/rejected
-- 与 INV 任务状态独立;过期(expires_at)由查询层按时间推导,不改写存储状态。
CREATE TABLE IF NOT EXISTS knowledge_cards (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  problem TEXT NOT NULL,
  action TEXT NOT NULL,
  preconditions TEXT,
  repo TEXT,
  scope_paths TEXT NOT NULL DEFAULT '[]',
  repo_revision TEXT,
  version_range TEXT,
  source_refs TEXT NOT NULL DEFAULT '[]',
  counterexamples TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'candidate',
  source_class TEXT,
  reviewer TEXT,
  reviewed_at INTEGER,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_cards_repo ON knowledge_cards(repo, status, updated_at);
-- Agent 记忆(INV-3747):Claude auto-memory 与 Codex learned memory 的只读索引。
-- L1 可重建(删库后由扫描器从 L0 记忆文件重建);内容恒为 agent 自报,不进
-- 默认建议。水位按 content_hash(agent-memory.ts),mtime 只作记录。
CREATE TABLE IF NOT EXISTS agent_memories (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  content_hash TEXT NOT NULL,
  origin_native_id TEXT,
  origin_session TEXT,
  repo TEXT,
  title TEXT,
  description TEXT,
  sections TEXT NOT NULL DEFAULT '[]',
  cwd TEXT,
  git_branch TEXT,
  rollout_path TEXT,
  name TEXT,
  node_type TEXT,
  type TEXT,
  updated_at INTEGER,
  mtime INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL DEFAULT 0,
  first_seen_at INTEGER NOT NULL,
  search_text TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_agent_memories_origin ON agent_memories(origin_session);
-- 与 session_messages_fts 同一 trigram 口径的独立 FTS 表(记忆正文可按中文子串检索)。
CREATE VIRTUAL TABLE IF NOT EXISTS agent_memories_fts USING fts5(
  search_text, content=agent_memories, content_rowid=rowid, tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS agent_memories_fts_ai AFTER INSERT ON agent_memories BEGIN
  INSERT INTO agent_memories_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
END;
CREATE TRIGGER IF NOT EXISTS agent_memories_fts_ad AFTER DELETE ON agent_memories BEGIN
  INSERT INTO agent_memories_fts(agent_memories_fts, rowid, search_text)
  VALUES ('delete', old.rowid, old.search_text);
END;
CREATE TRIGGER IF NOT EXISTS agent_memories_fts_au AFTER UPDATE ON agent_memories BEGIN
  INSERT INTO agent_memories_fts(agent_memories_fts, rowid, search_text)
  VALUES ('delete', old.rowid, old.search_text);
  INSERT INTO agent_memories_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
END;
-- 会话 → 记忆的引用边:Codex 回答里的 <oai-mem-citation>(source=oai-mem-citation,
-- memory_path 是引用里原样的相对路径),或 Claude originSessionId / Codex thread_id
-- 反查命中的来源会话(source=origin,memory_path 是记忆文件绝对路径)。同一边的
-- 多次引用按 memory_path 合并(行区间并集)。
CREATE TABLE IF NOT EXISTS session_memory_cites (
  session_id TEXT NOT NULL,
  memory_path TEXT NOT NULL,
  source TEXT NOT NULL,
  lines TEXT,
  message_id TEXT,
  rollout_ids TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (session_id, memory_path, source)
);
CREATE INDEX IF NOT EXISTS idx_session_memory_cites_memory ON session_memory_cites(memory_path);
-- 经验图谱节点(INV-2169,M8):path/summary/interface/invariants/side_effects
-- 五元组。L1 可重建数据(与 session_user_meta 状态层隔离);同自然键
-- (node_kind,path)至多一行 active(部分唯一索引),内容变更走 superseded
-- 标记不删除;id 是内容指纹,内容回退会复活旧行。invariants 每条必须带
-- ≥1 条可解析证据引用(校验在 experience-graph.ts,入库前唯一入口)。
CREATE TABLE IF NOT EXISTS experience_nodes (
  id TEXT PRIMARY KEY,
  node_kind TEXT NOT NULL,
  repo TEXT NOT NULL,
  path TEXT NOT NULL,
  parent_id TEXT,
  summary TEXT NOT NULL,
  summary_refined TEXT,
  interface TEXT NOT NULL DEFAULT '[]',
  invariants TEXT NOT NULL DEFAULT '[]',
  side_effects TEXT NOT NULL DEFAULT '[]',
  sources TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- active 唯一性含 repo 维度(INV-2186):跨仓需求在关联的每个仓库各一行
-- active 叶子;path 只是需求锚,不含仓库。
CREATE UNIQUE INDEX IF NOT EXISTS idx_experience_nodes_active_repo ON experience_nodes(node_kind, repo, path) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_experience_nodes_repo ON experience_nodes(repo, status, updated_at);
-- 仓库 Commit 级多 Agent 与模型归因缓存(INV-2195,M3):
-- L1 可重建索引,按 (repo_url, sha) 增量持久化,与 session_user_meta 隔离;
-- git commit 不可变,分析过且 analyzer_version 相同的 SHA 永不重复计算。
CREATE TABLE IF NOT EXISTS commit_provenance (
  repo_url TEXT NOT NULL,
  sha TEXT NOT NULL,
  pr_number INTEGER,
  committed_at INTEGER NOT NULL,
  author_name TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL,
  primary_provider TEXT,
  primary_model TEXT,
  total_dist_lines INTEGER NOT NULL DEFAULT 0,
  matched_dist_lines INTEGER NOT NULL DEFAULT 0,
  relay_kind TEXT NOT NULL DEFAULT '',
  files_count INTEGER NOT NULL DEFAULT 0,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  analyzer_version INTEGER NOT NULL DEFAULT 1,
  analyzed_at INTEGER NOT NULL,
  PRIMARY KEY (repo_url, sha)
);
CREATE INDEX IF NOT EXISTS idx_commit_provenance_repo_time ON commit_provenance(repo_url, committed_at DESC);
`;

interface SnapshotRow {
  id: number;
  plan_id: string;
  window: string;
  label: string | null;
  used: number | null;
  total: number | null;
  unit: string;
  percentage: number | null;
  reset_at: number | null;
  fetched_at: number;
  note: string | null;
}

/** 百分比保留两位小数：AVG 会带浮点尾巴，与 rowToWindow 的钳制口径一致。 */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function rowToWindow(r: SnapshotRow): QuotaWindow {
  return {
    window: r.window,
    label: r.label ?? r.window,
    used: r.used,
    total: r.total,
    unit: r.unit as QuotaWindow['unit'],
    // 历史 snapshots 里可能保留 8.799999999999999 之类的浮点尾巴，渲染前统一
    // 钳到 [0, 100] 并保留两位小数。
    percentage: r.percentage == null ? null : round2(Math.max(0, Math.min(100, r.percentage))),
    resetAt: r.reset_at,
    note: r.note,
    fetchedAt: r.fetched_at,
  };
}

export interface QuotaAlertRecord {
  key: string;
  planSlug: string;
  window: string;
  kind: 'usage' | 'balance';
  value: number | null;
  threshold: number | null;
  message: string;
  createdAt: number;
  deliveredAt?: number | null;
}

export class Store {
  /** 简易嵌套事务:外层已开事务时直接执行,避免嵌套 BEGIN 报错。 */
  private txDepth = 0;

  /**
   * 当前是否在 withTransaction 里。调用方据此把「分块落库」之类的大写入挪到
   * 事务外(INV-3309):落进别人的事务里虽然能跑,但那一批回滚时会连带丢掉。
   */
  get inTransaction(): boolean {
    return this.txDepth > 0;
  }

  /** BEGIN 的自愈版(INV-2010):BUSY 等原因打断上一轮 ROLLBACK 时,连接会
   * 残留未结事务,此后每次 BEGIN 都报 "cannot start a transaction within a
   * transaction"(旧日志 11135 次,直到进程重启才恢复)。这里先 ROLLBACK
   * 清场再重试一次;仍失败才把原始 BEGIN 错误抛出去。 */
  private beginSelfHealing(): void {
    try {
      this.db.exec('BEGIN');
      return;
    } catch (beginError) {
      try {
        this.db.exec('ROLLBACK');
        this.db.exec('BEGIN');
        return;
      } catch {
        throw beginError;
      }
    }
  }

  /**
   * Store 的事务一律走这里:可重入(外层已开事务时直接执行)、BEGIN 自愈。
   * 不要直接 db.exec('BEGIN')——一旦被外层事务包住就是 "cannot start a
   * transaction within a transaction"(INV-3309:replaceSessionRepos 被目录行
   * flush 带进 zcode 分块事务,旧日志 5 万次报错,zcode 会话索引成批丢失)。
   */
  withTransaction<T>(work: () => T): T {
    if (this.txDepth > 0) return work();
    this.beginSelfHealing();
    this.txDepth += 1;
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      // ROLLBACK 自身也可能被 BUSY 打断(这正是残留事务的成因);吞掉回滚
      // 错误保住 txDepth 语义,未结事务由 beginSelfHealing 在下一次事务前清场。
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* self-heal next time */
      }
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  constructor(public readonly db: Database) {
    db.exec(SCHEMA);
    // INV-2186:旧 active 唯一索引缺 repo 维度(跨仓需求叶子互相顶掉)。SCHEMA 已建
    // 新名索引(idx_experience_nodes_active_repo);这里解除旧名约束。新库从未有过
    // 旧名索引,IF EXISTS 静默跳过——幂等。
    db.exec('DROP INDEX IF EXISTS idx_experience_nodes_active');
    try {
      db.exec('ALTER TABLE usage_records ADD COLUMN fetched_at INTEGER');
    } catch {
      // Existing databases already have the column, or were created by the current schema.
    }
    try {
      db.exec('ALTER TABLE usage_records ADD COLUMN source_file TEXT');
    } catch {
      // Existing databases already have the column, or were created by the current schema.
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_usage_records_source_file ON usage_records(source, source_file)');
    try {
      db.exec('ALTER TABLE usage_scan_files ADD COLUMN scanned_since INTEGER NOT NULL DEFAULT 0');
    } catch {
      // Existing databases already have the column, or were created by the current schema.
    }
    try {
      db.exec('ALTER TABLE usage_scan_files ADD COLUMN parsed_bytes INTEGER NOT NULL DEFAULT 0');
    } catch {
      // Existing databases already have the column, or were created by the current schema.
    }
    try {
      db.exec('ALTER TABLE usage_scan_files ADD COLUMN cursor_json TEXT');
    } catch {
      // Existing databases already have the column, or were created by the current schema.
    }
    for (const column of ['git_root TEXT', 'git_url TEXT', 'git_name TEXT']) {
      try {
        db.exec(`ALTER TABLE sessions ADD COLUMN ${column}`);
      } catch {
        // Existing databases already have the column, or were created by the current schema.
      }
    }
    for (const column of ['target_session_id TEXT', 'linked_at INTEGER']) {
      try {
        db.exec(`ALTER TABLE handoffs ADD COLUMN ${column}`);
      } catch {
        // Existing databases already have the column, or were created by the current schema.
      }
    }
    try {
      // 经验卡的来源类别(INV-3647):旧行为 NULL,读取面显示「来源未标注」
      db.exec('ALTER TABLE knowledge_cards ADD COLUMN source_class TEXT');
    } catch {
      // Existing databases already have the column, or were created by the current schema.
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_git_name ON sessions(git_name)');
    db.exec(`CREATE TABLE IF NOT EXISTS session_repos (
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      url TEXT NOT NULL,
      root TEXT,
      name TEXT NOT NULL,
      evidence_kind TEXT NOT NULL,
      first_seq INTEGER,
      PRIMARY KEY (session_id, role, url)
    )`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_session_repos_session ON session_repos(session_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_session_repos_name ON session_repos(name)');

    // 库维护状态(键值表):auto_vacuum 激活标记等。不用 user_version 挂钩
    // ——本机库已被未知构建推到 16 的教训(见下方 v15 注释),编号门会永久
    // 关掉;CREATE IF NOT EXISTS 天然幂等,新老库一视同仁。
    db.exec(`CREATE TABLE IF NOT EXISTS maintenance_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`);

    // v1：本地 usage 记录的 day 曾按 UTC 分桶，与 menubar/web 的「今日」（本地
    // 日期）不一致。一次性按本地时区重算（official 记录保留 provider 原样日期）。
    const version = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (version < 1) {
      db.exec(`UPDATE usage_records
               SET day = strftime('%Y-%m-%d', timestamp / 1000, 'unixepoch', 'localtime')
               WHERE source = 'local'`);
      db.exec('PRAGMA user_version = 1');
    }
    // v2:session_commits 加 pushed 列(本地未推送的 commit 不渲染远端链接)。
    // 新库已由 SCHEMA 带上该列,ALTER 会因重复列报错——容错跳过即可。
    if (version < 2) {
      try {
        db.exec('ALTER TABLE session_commits ADD COLUMN pushed INTEGER NOT NULL DEFAULT 1');
      } catch {
        // 列已存在(新库 SCHEMA 已含)
      }
      db.exec('PRAGMA user_version = 2');
    }
    // session_commits 加 evidence 列(INV-3296:trailer / sha / message)。不看
    // user_version——存量库的版本号已到顶,只认列在不在;新库 SCHEMA 已含,报错即跳过。
    try {
      db.exec('ALTER TABLE session_commits ADD COLUMN evidence TEXT');
    } catch {
      // 列已存在(新库 SCHEMA 已含)
    }
    // v3:sessions 加 origin/parent_id 列。列在这里补,但版本号不由这里推:
    // backfill(session-origin.ts,含文件重读)完成后才把 user_version 置 3,
    // 中途崩溃会在下次扫描时重跑 backfill(幂等)。
    if (version < 3) {
      for (const column of ["origin TEXT NOT NULL DEFAULT 'user'", 'parent_id TEXT']) {
        try {
          db.exec(`ALTER TABLE sessions ADD COLUMN ${column}`);
        } catch {
          // 列已存在(新库 SCHEMA 已含)
        }
      }
    }
    // v5:projects 实体表。表结构由 SCHEMA 建好,这里从 session_repos backfill
    // 物化一遍(幂等,与 collectSessionCatalog 末尾的增量物化同一条路径)。
    if (version < 5) {
      this.materializeProjects();
      db.exec('PRAGMA user_version = 5');
    }
    // v6:Launch 实体(session_links 由 SCHEMA 建好;sessions 加 origin_detail)。
    // backfill(claude parent / 边物化 / plugin 回链,纯 SQL+路径)在
    // session-links.ts,幂等;herdr 的 origin_detail 由 collect 时的 herdr pass 补。
    if (version < 6) {
      try {
        db.exec('ALTER TABLE sessions ADD COLUMN origin_detail TEXT');
      } catch {
        // 列已存在(新库 SCHEMA 已含)
      }
      backfillLaunchLinks(this);
      db.exec('PRAGMA user_version = 6');
    }
    // v7:Requirement 实体。表结构由 SCHEMA 建好;backfill 从已索引的
    // session_messages / file_touches / session_repos 全量重导(幂等)。
    if (version < 7) {
      materializeRequirements(this);
      db.exec('PRAGMA user_version = 7');
    }
    // v8:计划态实体。todo 快照纯库内重导;plan 文件扫盘(mtime 门控,
    // 之后每轮 collect 增量)。git/FS 调用一次性,失败不阻塞迁移。
    if (version < 8) {
      try {
        materializeTodoSnapshots(this);
        materializePlanFiles(this, { spotlight: false });
      } catch {
        /* backfill is best-effort;collect 轮会补 */
      }
      db.exec('PRAGMA user_version = 8');
    }
    // v9:④ 尾总结(assistant 自报)。纯库内重导,幂等。
    if (version < 9) {
      try {
        materializeProgressNotes(this);
      } catch {
        /* backfill is best-effort;collect 轮会补 */
      }
      db.exec('PRAGMA user_version = 9');
    }
    // v10:Handoff 交接记录表(无 backfill,动作发生时写入)。
    if (version < 10) {
      db.exec('PRAGMA user_version = 10');
    }
    // v11:FTS 瘦身——只索引 kind != 'tool_use' 的行(实测 915MB 索引六成来自
    // 工具入参噪音)。不清消息、不触发重扫:直接 DROP 旧索引释放空间,再从
    // content 表的 text 行显式重建(external-content FTS 允许显式 rowid 直填,
    // 触发器同款路径),最后换带条件的新触发器 + VACUUM 回收文件页。
    if (version < 11) {
      db.exec('DROP TRIGGER IF EXISTS session_messages_fts_ai');
      db.exec('DROP TRIGGER IF EXISTS session_messages_fts_ad');
      db.exec('DROP TRIGGER IF EXISTS session_messages_fts_au');
      db.exec('DROP TABLE IF EXISTS session_messages_fts');
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS session_messages_fts USING fts5(
        text, content=session_messages, content_rowid=rowid, tokenize='trigram')`);
      db.exec(`INSERT INTO session_messages_fts(rowid, text)
        SELECT rowid, text FROM session_messages WHERE kind != 'tool_use' AND text IS NOT NULL`);
      db.exec(`CREATE TRIGGER session_messages_fts_ai AFTER INSERT ON session_messages
        WHEN new.kind != 'tool_use' BEGIN
        INSERT INTO session_messages_fts(rowid, text) VALUES (new.rowid, new.text);
      END`);
      db.exec(`CREATE TRIGGER session_messages_fts_ad AFTER DELETE ON session_messages
        WHEN old.kind != 'tool_use' BEGIN
        INSERT INTO session_messages_fts(session_messages_fts, rowid, text)
        VALUES ('delete', old.rowid, old.text);
      END`);
      db.exec(`CREATE TRIGGER session_messages_fts_au AFTER UPDATE ON session_messages
        WHEN old.kind != 'tool_use' BEGIN
        INSERT INTO session_messages_fts(session_messages_fts, rowid, text)
        VALUES ('delete', old.rowid, old.text);
        INSERT INTO session_messages_fts(rowid, text) VALUES (new.rowid, new.text);
      END`);
      try {
        db.exec('VACUUM');
      } catch {
        /* VACUUM 失败(磁盘满/锁)不阻塞启动,空间留待下次 */
      }
      db.exec('PRAGMA user_version = 11');
    }
    // v12:需求 LLM 精炼层——refined_text 是可选的合成缓存,原话 text 永不覆盖
    //(obelisk memories 纪律);refined_at 兼作"已尝试"标记,空结果不重试。
    if (version < 12) {
      try {
        db.exec('ALTER TABLE requirements ADD COLUMN refined_text TEXT');
      } catch {
        // 已有列
      }
      try {
        db.exec('ALTER TABLE requirements ADD COLUMN refined_at INTEGER');
      } catch {
        // 已有列
      }
      db.exec('PRAGMA user_version = 12');
    }
    if (version < 13) {
      this.withTransaction(() => {
        const columns = new Set((db.query('PRAGMA table_info(session_messages)').all() as Array<{ name: string }>).map((row) => row.name));
        if (!columns.has('full_text')) db.exec('ALTER TABLE session_messages ADD COLUMN full_text TEXT');
        if (!columns.has('parser_version')) db.exec('ALTER TABLE session_messages ADD COLUMN parser_version INTEGER');
        db.exec('PRAGMA user_version = 13');
      });
    }
    // v14:FTS 重建 + 触发器修复。外部内容表的 delete+insert churn 从不
    // 回收,死 segment 把 fts_data 养到 317MB(小时级可见增长);DROP 重建
    // 一次性归零,旧 au 触发器漏掉的 kind 迁移行(单看 old.kind)随之清除,
    // 新触发器逐语句条件化保证四种迁移组合都不再错;VACUUM 连同 churn
    // 死页一起回收。重建后由调度器每日 'optimize' 防止死段再积累。
    if (version < 14) {
      db.exec('DROP TRIGGER IF EXISTS session_messages_fts_ai');
      db.exec('DROP TRIGGER IF EXISTS session_messages_fts_ad');
      db.exec('DROP TRIGGER IF EXISTS session_messages_fts_au');
      db.exec('DROP TABLE IF EXISTS session_messages_fts');
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS session_messages_fts USING fts5(
        text, content=session_messages, content_rowid=rowid, tokenize='trigram')`);
      db.exec(`INSERT INTO session_messages_fts(rowid, text)
        SELECT rowid, text FROM session_messages WHERE kind != 'tool_use' AND text IS NOT NULL`);
      db.exec(`CREATE TRIGGER session_messages_fts_ai AFTER INSERT ON session_messages
        WHEN new.kind != 'tool_use' BEGIN
        INSERT INTO session_messages_fts(rowid, text) VALUES (new.rowid, new.text);
      END`);
      db.exec(`CREATE TRIGGER session_messages_fts_ad AFTER DELETE ON session_messages
        WHEN old.kind != 'tool_use' BEGIN
        INSERT INTO session_messages_fts(session_messages_fts, rowid, text)
        VALUES ('delete', old.rowid, old.text);
      END`);
      db.exec(`CREATE TRIGGER session_messages_fts_au AFTER UPDATE ON session_messages BEGIN
        INSERT INTO session_messages_fts(session_messages_fts, rowid, text)
        SELECT 'delete', old.rowid, old.text WHERE old.kind != 'tool_use';
        INSERT INTO session_messages_fts(rowid, text)
        SELECT new.rowid, new.text WHERE new.kind != 'tool_use';
      END`);
      // 列表兜底的部分索引:user 文本行只占全表零头,窗口过滤走这个小索引
      db.exec(`CREATE INDEX IF NOT EXISTS idx_session_messages_user_text
        ON session_messages(session_id, seq) WHERE role = 'user' AND kind = 'text'`);
      try {
        db.exec('VACUUM');
      } catch {
        /* VACUUM 失败(磁盘满/锁)不阻塞启动,空间留待下次 */
      }
      db.exec('PRAGMA user_version = 14');
    }
    // v15:snapshots 保留期回填。配额快照是纯时序数据,此前无限增长
    //(52.7 万行/日增 2 万),90 天之外的行一次性清掉;此后由调度器日清。
    if (version < 15) {
      this.pruneSnapshotsBefore(Date.now() - snapshotRetentionDays() * 86_400_000);
      db.exec('PRAGMA user_version = 15');
    }
    this.ensureSearchTriggers();
    // 存量脱敏(INV-898)。解析器版本 +1 只会重扫源文件仍在的会话;源文件已删除而
    // 索引保留的会话靠这里原地脱敏。完成标记用 session_index_state 哨兵行,不用
    // user_version:实测本机库已被未知构建推到 16,编号门会被永久关掉(与
    // session-origin.ts 的 v4 教训同)。只改真有变化的行(触发器同步 FTS),之后
    // optimize 合并掉仍含旧词条的段。
    if (!this.getSessionIndexState(REDACT_BACKFILL_STATE_PATH)) {
      const changed = this.redactStoredText();
      try {
        if (changed > 0) db.exec(`INSERT INTO session_messages_fts(session_messages_fts) VALUES ('optimize')`);
      } catch {
        /* 失败不阻塞启动;调度器每日 optimize 兜底 */
      }
      this.upsertSessionIndexState({
        path: REDACT_BACKFILL_STATE_PATH, mtimeMs: Date.now(), size: 0, parsedBytes: 0, lines: changed, parserVersion: 0,
      });
    }
    // 存量 updated_at 漂移一次性校准(INV-2200):Claude/Codex 向老日志尾部追加
    // cost-state/permission-mode/pr-link 等非对话元事件会顶高文件 mtime,导致休眠数月的老会话
    // 复活为「刚刚活跃」。按 idx_session_messages_session 倒序单点 seek 回拨到最后一条真实消息时间。
    if (!this.getSessionIndexState(UPDATED_AT_RECONCILE_STATE_PATH)) {
      const fixed = this.reconcileDriftedSessionUpdatedAt();
      this.upsertSessionIndexState({
        path: UPDATED_AT_RECONCILE_STATE_PATH, mtimeMs: Date.now(), size: 0, parsedBytes: 0, lines: fixed, parserVersion: 0,
      });
    }
  }

  /** 将 updated_at 比最后一条真实消息时间虚高超过阈值(默认 1h)的会话回拨到真实消息时间(INV-2200)。 */
  reconcileDriftedSessionUpdatedAt(driftThresholdMs = 3_600_000): number {
    const sessions = this.db.query('SELECT id, updated_at FROM sessions').all() as Array<{ id: string; updated_at: number }>;
    if (sessions.length === 0) return 0;
    const lastMsgStmt = this.db.query(
      'SELECT timestamp FROM session_messages WHERE session_id = ? AND timestamp IS NOT NULL ORDER BY seq DESC LIMIT 1',
    );
    const updateStmt = this.db.query('UPDATE sessions SET updated_at = ? WHERE id = ?');
    let fixed = 0;
    this.withTransaction(() => {
      for (const s of sessions) {
        const last = lastMsgStmt.get(s.id) as { timestamp: number | null } | null;
        if (last?.timestamp != null && last.timestamp > 0 && s.updated_at - last.timestamp > driftThresholdMs) {
          updateStmt.run(last.timestamp, s.id);
          fixed += 1;
        }
      }
    });
    return fixed;
  }

  /**
   * Bring the FTS triggers to the current definition and, when they changed, rebuild the
   * index from the rows that are searchable now (INV-900). Compared by text, not gated
   * by user_version. Returns whether a rebuild ran.
   */
  ensureSearchTriggers(): boolean {
    const normalize = (sql: string) => sql.replace(/IF NOT EXISTS /i, '').replace(/\s+/g, ' ').trim();
    const want = ftsTriggerSql(false);
    const names = ['session_messages_fts_ai', 'session_messages_fts_ad', 'session_messages_fts_au'];
    const have = new Map((this.db.query(
      `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN (${names.map(() => '?').join(', ')})`,
    ).all(...names) as Array<{ name: string; sql: string }>).map((row) => [row.name, normalize(row.sql)]));
    if (names.every((name, i) => have.get(name) === normalize(want[i]!))) return false;
    this.withTransaction(() => {
      for (const name of names) this.db.exec(`DROP TRIGGER IF EXISTS ${name}`);
      for (const sql of want) this.db.exec(sql);
      this.db.exec(`INSERT INTO session_messages_fts(session_messages_fts) VALUES ('delete-all')`);
      this.db.exec(`INSERT INTO session_messages_fts(rowid, text)
        SELECT rowid, text FROM session_messages m WHERE ${searchableRowSql('m')} AND text IS NOT NULL`);
    });
    return true;
  }

  /** 原地脱敏已入库的消息正文与会话标题;返回改动行数。分块按 rowid 走,避免一次读全表。 */
  redactStoredText(): number {
    let changed = 0;
    const update = this.db.query('UPDATE session_messages SET text = ?, full_text = ? WHERE rowid = ?');
    let after = 0;
    for (;;) {
      const rows = this.db.query(
        'SELECT rowid, text, full_text AS fullText FROM session_messages WHERE rowid > ? ORDER BY rowid LIMIT 2000',
      ).all(after) as Array<{ rowid: number; text: string | null; fullText: string | null }>;
      if (rows.length === 0) break;
      this.withTransaction(() => {
        for (const row of rows) {
          const text = redactNullable(row.text);
          const fullText = redactNullable(row.fullText);
          if (text !== row.text || fullText !== row.fullText) {
            update.run(text, fullText, row.rowid);
            changed += 1;
          }
        }
      });
      after = rows[rows.length - 1]!.rowid;
    }
    const titles = this.db.query('SELECT id, title FROM sessions WHERE title IS NOT NULL').all() as Array<{ id: string; title: string }>;
    const setTitle = this.db.query('UPDATE sessions SET title = ? WHERE id = ?');
    this.withTransaction(() => {
      for (const row of titles) {
        const title = redactNullable(row.title);
        if (title !== row.title) {
          setTitle.run(title, row.id);
          changed += 1;
        }
      }
    });
    return changed;
  }

  getUserVersion(): number {
    return (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
  }

  setUserVersion(version: number): void {
    this.db.exec(`PRAGMA user_version = ${Math.floor(version)}`);
  }

  /**
   * 从 session_repos 物化 projects(root 取多数值,name 取首个非空)。
   * 幂等:collectSessionCatalog 末尾增量调用,v5 迁移 backfill 也走这里。
   */
  materializeProjects(): number {
    const rows = this.db.query('SELECT url, name, root FROM session_repos').all() as Array<{
      url: string;
      name: string | null;
      root: string | null;
    }>;
    const byUrl = new Map<string, { name: string; roots: Map<string, number> }>();
    for (const row of rows) {
      if (!row.url) continue;
      let group = byUrl.get(row.url);
      if (!group) {
        group = { name: row.name ?? '', roots: new Map() };
        byUrl.set(row.url, group);
      }
      if (!group.name && row.name) group.name = row.name;
      if (row.root) group.roots.set(row.root, (group.roots.get(row.root) ?? 0) + 1);
    }
    const now = Date.now();
    const stmt = this.db.query(
      `INSERT INTO projects (id, url, name, root, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(url) DO UPDATE SET
         name = COALESCE(NULLIF(excluded.name, ''), projects.name),
         root = COALESCE(excluded.root, projects.root),
         last_seen_at = excluded.last_seen_at`,
    );
    this.withTransaction(() => {
      for (const [url, group] of byUrl) {
        const root = [...group.roots.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
        stmt.run(projectEntityId(url), url, group.name || nameOfUrl(url), root, now, now);
      }
    });
    return byUrl.size;
  }

  listProjects(): Project[] {
    const rows = this.db.query(
      'SELECT id, url, name, root, created_at, last_seen_at FROM projects ORDER BY last_seen_at DESC',
    ).all() as Array<{
      id: string;
      url: string;
      name: string;
      root: string | null;
      created_at: number;
      last_seen_at: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      url: row.url,
      name: row.name,
      root: row.root,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
    }));
  }

  getProject(id: string): Project | null {
    const row = this.db.query(
      'SELECT id, url, name, root, created_at, last_seen_at FROM projects WHERE id = ?',
    ).get(id) as {
      id: string;
      url: string;
      name: string;
      root: string | null;
      created_at: number;
      last_seen_at: number;
    } | null;
    if (!row) return null;
    return {
      id: row.id,
      url: row.url,
      name: row.name,
      root: row.root,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
    };
  }

  /** 窗口内 session↔project 活动(列表聚合公共原料,已按 url+session 去重,
   *  并排除单会话 touch 超过 MAX_TOUCH_REPOS_PER_SESSION 仓的跨仓广播噪音,INV-2200)。 */
  projectActivity(since: number | null, until: number): Array<{
    url: string;
    sessionId: string;
    provider: string;
    origin: string;
    totalTokens: number;
    updatedAt: number;
    role: string;
  }> {
    const cte = `WITH noisy_touch AS (
      SELECT session_id
      FROM session_repos
      WHERE role = 'touch'
      GROUP BY session_id
      HAVING COUNT(DISTINCT url) > ?
    )`;
    const whereTime = since != null
      ? 'AND s.updated_at >= ? AND s.updated_at < ?'
      : 'AND s.updated_at < ?';
    const sql = `${cte}
      SELECT DISTINCT r.url AS url, s.id AS sessionId, s.provider AS provider,
             s.origin AS origin, s.total_tokens AS totalTokens, s.updated_at AS updatedAt,
             r.role AS role
      FROM session_repos r
      JOIN sessions s ON s.id = r.session_id
      WHERE (r.role != 'touch' OR r.session_id NOT IN (SELECT session_id FROM noisy_touch))
      ${whereTime}`;
    const args = since != null
      ? [MAX_TOUCH_REPOS_PER_SESSION, since, until]
      : [MAX_TOUCH_REPOS_PER_SESSION, until];
    return this.db.query(sql).all(...args) as Array<{
      url: string;
      sessionId: string;
      provider: string;
      origin: string;
      totalTokens: number;
      updatedAt: number;
      role: string;
    }>;
  }

  /** 窗口内各 repo 的去重 commit 计数(INV-2198:按 DISTINCT sha,避免多候选会话虚增)。 */
  projectCommitCounts(since: number | null): Map<string, number> {
    const rows = since != null
      ? this.db.query(
        'SELECT repo, COUNT(DISTINCT sha) AS n FROM session_commits WHERE ts >= ? GROUP BY repo',
      ).all(since) as Array<{ repo: string; n: number }>
      : this.db.query(
        'SELECT repo, COUNT(DISTINCT sha) AS n FROM session_commits GROUP BY repo',
      ).all() as Array<{ repo: string; n: number }>;
    return new Map(rows.map((row) => [row.repo, row.n]));
  }

  /** 窗口内各 repo 的去重 commit SHA 集合(供合并后的多别名项目跨 URL 去重计数)。 */
  projectCommitShas(since: number | null): Map<string, Set<string>> {
    const rows = since != null
      ? this.db.query(
        'SELECT DISTINCT repo, sha FROM session_commits WHERE ts >= ?',
      ).all(since) as Array<{ repo: string; sha: string }>
      : this.db.query(
        'SELECT DISTINCT repo, sha FROM session_commits',
      ).all() as Array<{ repo: string; sha: string }>;
    const out = new Map<string, Set<string>>();
    for (const row of rows) {
      let set = out.get(row.repo);
      if (!set) {
        set = new Set<string>();
        out.set(row.repo, set);
      }
      set.add(row.sha);
    }
    return out;
  }

  /** 窗口内 commit_provenance(真实 git 历史归因表)的去重 SHA 集合(按 repo_url 分组)。 */
  projectProvenanceShas(since?: number | null): Map<string, Set<string>> {
    const rows = since != null
      ? this.db.query(
        'SELECT repo_url AS repo, sha FROM commit_provenance WHERE committed_at >= ?',
      ).all(since) as Array<{ repo: string; sha: string }>
      : this.db.query(
        'SELECT repo_url AS repo, sha FROM commit_provenance',
      ).all() as Array<{ repo: string; sha: string }>;
    const out = new Map<string, Set<string>>();
    for (const row of rows) {
      let set = out.get(row.repo);
      if (!set) {
        set = new Set<string>();
        out.set(row.repo, set);
      }
      set.add(row.sha);
    }
    return out;
  }

  /** 窗口内 commit_provenance 各 repo_url 的真实 commit 计数。 */
  projectProvenanceCounts(since?: number | null): Map<string, number> {
    const out = new Map<string, number>();
    for (const [repo, shas] of this.projectProvenanceShas(since)) {
      out.set(repo, shas.size);
    }
    return out;
  }

  /** 详情:窗口内该项目的 session 时间线(updated_at 倒排)。 */
  projectSessions(url: string, since: number | null, until: number): SessionRecord[] {
    return this.projectSessionsForUrls([url], since, until);
  }

  /** 详情:窗口内合并多别名 URL 的 session 时间线(按 session.id 去重,过滤跨仓广播 touch,updated_at 倒排)。 */
  projectSessionsForUrls(urls: string[], since: number | null, until: number): SessionRecord[] {
    const uniq = [...new Set(urls.filter(Boolean))];
    if (uniq.length === 0) return [];
    const placeholders = uniq.map(() => '?').join(', ');
    const whereTime = since != null
      ? 'AND s.updated_at >= ? AND s.updated_at < ?'
      : 'AND s.updated_at < ?';
    const sql = `WITH noisy_touch AS (
        SELECT session_id
        FROM session_repos
        WHERE role = 'touch'
        GROUP BY session_id
        HAVING COUNT(DISTINCT url) > ?
      )
      SELECT DISTINCT s.id, s.provider, s.native_id, s.cwd, s.title, s.source_file,
              s.started_at, s.updated_at, s.input_tokens, s.output_tokens, s.total_tokens,
              s.estimated_cost_usd, s.seen_at, s.git_root, s.git_url, s.git_name,
              s.origin, s.parent_id, s.origin_detail
       FROM sessions s
       JOIN session_repos r ON r.session_id = s.id
       WHERE r.url IN (${placeholders})
         AND (r.role != 'touch' OR r.session_id NOT IN (SELECT session_id FROM noisy_touch))
         ${whereTime}
       ORDER BY s.updated_at DESC`;
    const args = since != null
      ? [MAX_TOUCH_REPOS_PER_SESSION, ...uniq, since, until]
      : [MAX_TOUCH_REPOS_PER_SESSION, ...uniq, until];
    const rows = this.db.query(sql).all(...args) as Array<{
      id: string;
      provider: string;
      native_id: string;
      cwd: string | null;
      title: string | null;
      source_file: string | null;
      started_at: number | null;
      updated_at: number;
      input_tokens: number;
      output_tokens: number;
      total_tokens: number;
      estimated_cost_usd: number | null;
      seen_at: number;
      git_root: string | null;
      git_url: string | null;
      git_name: string | null;
      origin: string | null;
      parent_id: string | null;
      origin_detail: string | null;
    }>;
    return rows.map((row) => sessionFromRow(row));
  }

  /** 详情:窗口内落在该项目的 commit(ts 倒排,按 sha 去重保留最高证据档)。 */
  projectCommits(url: string, since: number | null): SessionCommit[] {
    return this.projectCommitsForUrls([url], since);
  }

  /** 详情:窗口内多别名 URL 合并后的 commit 列表(按 sha 去重,保留最高证据档)。 */
  projectCommitsForUrls(urls: string[], since: number | null): SessionCommit[] {
    const uniq = [...new Set(urls.filter(Boolean))];
    if (uniq.length === 0) return [];
    const placeholders = uniq.map(() => '?').join(', ');
    const rows = (since != null
      ? this.db.query(
        `SELECT session_id, repo, sha, kind, ts, summary, file_overlap, pushed, evidence
         FROM session_commits WHERE repo IN (${placeholders}) AND ts >= ? ORDER BY ts DESC`,
      ).all(...uniq, since)
      : this.db.query(
        `SELECT session_id, repo, sha, kind, ts, summary, file_overlap, pushed, evidence
         FROM session_commits WHERE repo IN (${placeholders}) ORDER BY ts DESC`,
      ).all(...uniq)) as Array<{
      session_id: string;
      repo: string;
      sha: string;
      kind: string;
      ts: number | null;
      summary: string | null;
      file_overlap: number;
      pushed: number;
      evidence: string | null;
    }>;
    const rank = (kind: SessionCommit['kind']): number => (kind === 'declared' ? 3 : kind === 'witnessed' ? 2 : 1);
    const bySha = new Map<string, SessionCommit>();
    for (const raw of rows) {
      const item = sessionCommitFromRow(raw);
      const prev = bySha.get(item.sha);
      if (!prev) {
        bySha.set(item.sha, item);
        continue;
      }
      const pick = rank(item.kind) > rank(prev.kind) ? item : prev;
      bySha.set(item.sha, {
        ...pick,
        fileOverlap: Boolean(prev.fileOverlap || item.fileOverlap),
        pushed: prev.pushed === true || item.pushed === true,
        summary: pick.summary || prev.summary || item.summary,
        ts: Math.max(prev.ts ?? 0, item.ts ?? 0) || null,
      });
    }
    return [...bySha.values()].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
  }

  /** 配置 → db plans 表（INSERT OR IGNORE；已存在时只更新非运行时字段） */
  /** 追加单条 repo 归属(存量 backfill 用;PK 冲突忽略)。 */
  appendSessionRepo(row: { sessionId: string; role: string; url: string; root: string | null; name: string; evidenceKind: string }): void {
    this.db.query(
      `INSERT OR IGNORE INTO session_repos (session_id, role, url, root, name, evidence_kind, first_seq)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
    ).run(row.sessionId, row.role, row.url, row.root, row.name, row.evidenceKind);
  }

  /** 有 work 归属的 session id 集合(backfill 判缺用)。 */
  sessionIdsWithWorkRepo(): Set<string> {
    const rows = this.db.query("SELECT DISTINCT session_id FROM session_repos WHERE role = 'work'").all() as Array<{ session_id: string }>;
    return new Set(rows.map((row) => row.session_id));
  }

  /**
   * 计划发现通道 A(证据驱动):agent 实际触碰过的计划类 md 路径,
   * 带最近触碰会话的 work 项目归属——计划文件可能写在任何地方
   * (App Support 研究目录、~/.claude/plans、memory),cwd 目录树
   * 永远猜不全,但 touch 遥测从不撒谎。
   */
  touchedPlanFilePaths(): Array<{ path: string; repoUrl: string | null }> {
    const rows = this.db.query(
      `SELECT t.file_path AS path, t.session_id AS sessionId, MAX(t.ts) AS lastTs
       FROM session_file_touches t
       WHERE t.file_path LIKE '%.md'
         AND (lower(t.file_path) LIKE '%plan%' OR lower(t.file_path) LIKE '%roadmap%'
              OR lower(t.file_path) LIKE '%todo.md' OR lower(t.file_path) LIKE '%backlog%'
              OR lower(t.file_path) LIKE '%handoff%'
              OR t.file_path LIKE '%/plans/%' OR t.file_path LIKE '%/specs/%')
       GROUP BY t.file_path`,
    ).all() as Array<{ path: string; sessionId: string | null; lastTs: number | null }>;
    // 会话 → work repo url(一次性;触摸文件归到"写它的会话的项目"下,
    // ~/.claude/plans 的随机名文件由此落到正确的项目组)
    const workRepo = new Map<string, string>();
    const repoRows = this.db.query(
      `SELECT sr.session_id AS sessionId, sr.url AS url, MAX(s.updated_at) AS ua
       FROM session_repos sr JOIN sessions s ON s.id = sr.session_id
       WHERE sr.role = 'work' GROUP BY sr.session_id`,
    ).all() as Array<{ sessionId: string; url: string }>;
    for (const row of repoRows) workRepo.set(row.sessionId, row.url);
    // 每个文件取最近一次触碰的会话(同文件多会话时)
    const latest = new Map<string, string | null>();
    const perFile = new Map<string, { sessionId: string | null; lastTs: number | null }>();
    for (const row of rows) {
      const prev = perFile.get(row.path);
      if (!prev || (row.lastTs ?? 0) >= (prev.lastTs ?? 0)) perFile.set(row.path, { sessionId: row.sessionId, lastTs: row.lastTs });
    }
    for (const [path, info] of perFile) latest.set(path, info.sessionId);
    return rows.map((row) => ({ path: row.path, repoUrl: latest.get(row.path) ? workRepo.get(latest.get(row.path)!) ?? null : null }))
      .filter((row, index, all) => all.findIndex((r) => r.path === row.path) === index);
  }

  deletePlan(slug: string): void {
    this.db.query('DELETE FROM plans WHERE slug = ?').run(slug);
  }

  syncPlan(cfg: PlanConfig): void {
    const existing = this.getPlan(cfg.slug);
    const now = Date.now();
    if (!existing) {
      this.db
        .query(
          `INSERT INTO plans (slug, name, adapter, enabled, poll_interval_sec, cred_ref, extra, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          cfg.slug,
          cfg.name,
          cfg.adapter,
          cfg.enabled ? 1 : 0,
          cfg.pollIntervalSec,
          cfg.credRef ?? null,
          JSON.stringify(cfg.extra ?? {}),
          now,
          now,
        );
      return;
    }
    // 运行时字段（enabled/cred_ref/extra）不在启动同步时覆盖，以 db 为准。
    // extra 里可能包含 UI 保存的 provider 级 browser 选择。
    const extra = cfg.adapter === 'glm'
      ? stripGlmRegion({ ...cfg.extra, ...existing.extra })
      : { ...cfg.extra, ...existing.extra };
    this.db
      .query(
        `UPDATE plans SET name = ?, adapter = ?, poll_interval_sec = ?, extra = ?, updated_at = ? WHERE slug = ?`,
      )
      .run(
        cfg.name,
        cfg.adapter,
        cfg.pollIntervalSec,
        JSON.stringify(extra),
        now,
        cfg.slug,
      );
  }

  /** 将旧版 glm_legacy/glm_current 的本地快照与状态迁移到 canonical glm。 */
  migrateLegacyGlmPlans(): { credentialRefs: string[]; sourceCredentialRef: string | null } {
    const canonical = this.getPlan('glm');
    if (canonical) {
      const credentialRefs: string[] = [];
      for (const oldSlug of ['glm_current', 'glm_legacy']) {
        const old = this.getPlan(oldSlug);
        if (!old) continue;
        if (old.credRef && old.credRef !== canonical.credRef) credentialRefs.push(old.credRef);
        this.db.query(`UPDATE snapshots SET plan_id = 'glm' WHERE plan_id = ?`).run(oldSlug);
        this.db.query(`DELETE FROM plan_state WHERE plan_id = ?`).run(oldSlug);
        this.db.query(`DELETE FROM plans WHERE slug = ?`).run(oldSlug);
      }
      return { credentialRefs, sourceCredentialRef: null };
    }
    const current = this.getPlan('glm_current');
    const legacy = this.getPlan('glm_legacy');
    const source = current ?? legacy;
    if (!source) return { credentialRefs: [], sourceCredentialRef: null };

    this.db
      .query(
        `INSERT INTO plans (slug, name, adapter, enabled, poll_interval_sec, cred_ref, extra, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'glm',
        'GLM Coding Plan',
        'glm',
        source.enabled ? 1 : 0,
        source.pollIntervalSec,
        source.credRef ?? null,
        JSON.stringify(stripGlmRegion(source.extra)),
        Date.now(),
        Date.now(),
      );

    for (const oldSlug of ['glm_current', 'glm_legacy']) {
      if (!this.getPlan(oldSlug)) continue;
      this.db.query(`UPDATE snapshots SET plan_id = 'glm' WHERE plan_id = ?`).run(oldSlug);
      if (oldSlug === source.slug) {
        this.db.query(`UPDATE plan_state SET plan_id = 'glm' WHERE plan_id = ?`).run(oldSlug);
      } else {
        this.db.query(`DELETE FROM plan_state WHERE plan_id = ?`).run(oldSlug);
      }
      this.db.query(`DELETE FROM plans WHERE slug = ?`).run(oldSlug);
    }
    return {
      credentialRefs: [current?.credRef, legacy?.credRef].filter(
        (ref): ref is string => !!ref,
      ),
      sourceCredentialRef: source.credRef ?? null,
    };
  }

  getPlan(slug: string): PlanConfig | null {
    const row = this.db
      .query(`SELECT * FROM plans WHERE slug = ?`)
      .get(slug) as
      | {
          slug: string;
          name: string;
          adapter: string;
          enabled: number;
          poll_interval_sec: number;
          cred_ref: string | null;
          extra: string;
        }
      | null;
    if (!row) return null;
    return planFromRow(row);
  }

  listPlans(): PlanConfig[] {
    const rows = this.db
      .query(`SELECT * FROM plans ORDER BY slug`)
      .all() as Array<{
      slug: string;
      name: string;
      adapter: string;
      enabled: number;
      poll_interval_sec: number;
      cred_ref: string | null;
      extra: string;
    }>;
    return rows.map(planFromRow);
  }

  updatePlanRuntime(slug: string, patch: { enabled?: boolean; cred_ref?: string | null }): void {
    const fields: string[] = [];
    const values: (string | number | null)[] = [];
    if (patch.enabled !== undefined) {
      fields.push('enabled = ?');
      values.push(patch.enabled ? 1 : 0);
    }
    if (patch.cred_ref !== undefined) {
      fields.push('cred_ref = ?');
      values.push(patch.cred_ref);
    }
    if (!fields.length) return;
    fields.push('updated_at = ?');
    values.push(Date.now());
    values.push(slug);
    this.db.query(`UPDATE plans SET ${fields.join(', ')} WHERE slug = ?`).run(...values);
  }

  updatePlanExtra(slug: string, patch: Record<string, string | null>): void {
    const plan = this.getPlan(slug);
    if (!plan) return;
    const extra = { ...plan.extra };
    for (const [key, value] of Object.entries(patch)) {
      if (value == null || value === '') delete extra[key];
      else extra[key] = value;
    }
    this.db
      .query(`UPDATE plans SET extra = ?, updated_at = ? WHERE slug = ?`)
      .run(JSON.stringify(extra), Date.now(), slug);
  }

  /** 写入一批新窗口快照（每窗口一行） */
  insertWindows(planId: string, windows: QuotaWindow[], fetchedAt: number): void {
    const stmt = this.db.query(
      `INSERT INTO snapshots (plan_id, window, label, used, total, unit, percentage, reset_at, fetched_at, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const w of windows) {
      stmt.run(
        planId,
        w.window,
        w.label,
        w.used,
        w.total,
        w.unit,
        w.percentage,
        w.resetAt,
        fetchedAt,
        w.note,
      );
    }
  }

  /** 每个稳定窗口（或额外模型车道）的最新一条；标签变化不应制造重复窗口。 */
  latestByPlan(planId: string, latestBatchOnly = false): QuotaWindow[] {
    const latestFetchedAt = latestBatchOnly
      ? (this.db.query(`SELECT MAX(fetched_at) AS fetchedAt FROM snapshots WHERE plan_id = ?`).get(planId) as { fetchedAt?: number | null } | null)?.fetchedAt ?? null
      : null;
    if (latestBatchOnly && latestFetchedAt == null) return [];
    const batchFilter = latestBatchOnly ? ' AND s.fetched_at = ?' : '';
    const rows = this.db
      .query(
        `SELECT * FROM (
           SELECT s.*, ROW_NUMBER() OVER (
             PARTITION BY plan_id,
               CASE
                 WHEN window IN ('rolling_5h', 'weekly', 'monthly', 'requests', 'credits_period') THEN window
                 ELSE window || '|' || COALESCE(label, '')
               END
             ORDER BY fetched_at DESC, id DESC
           ) rn
           FROM snapshots s WHERE plan_id = ?${batchFilter}
         ) WHERE rn = 1 ORDER BY ${SNAPSHOT_WINDOW_ORDER_SQL}`,
      )
      .all(...(latestBatchOnly ? [planId, latestFetchedAt] : [planId])) as SnapshotRow[];
    return rows.map(rowToWindow);
  }

  /**
   * 粘性窗口视图（多源独立 adapter 专用，见 PlanAdapter.stickyWindows）：
   * 以最新一批为底，批内缺失的稳定窗口跨批取各自最新一条成功快照。
   * 与 latestByPlan(plan, true) 的整批替换不同，kimi 的周/月单源失败时
   * 不会让对应进度条从 UI 消失（INV-1242）。
   */
  latestStickyByPlan(planId: string): QuotaWindow[] {
    const merged = [...this.latestByPlan(planId, true)];
    const present = new Set(merged.map((w) => w.window));
    for (const key of STABLE_SNAPSHOT_WINDOWS) {
      if (present.has(key)) continue;
      const row = this.db
        .query('SELECT * FROM snapshots WHERE plan_id = ? AND window = ? ORDER BY fetched_at DESC, id DESC LIMIT 1')
        .get(planId, key) as SnapshotRow | null;
      if (row) merged.push(rowToWindow(row));
    }
    // 与 latestByPlan 的稳定窗口排序一致：5h → 周 → 月 → requests → credits；
    // 自定义车道排最后，sort 稳定，保持批内相对顺序。
    const rank = (w: QuotaWindow): number => {
      const index = STABLE_SNAPSHOT_WINDOWS.indexOf(w.window as (typeof STABLE_SNAPSHOT_WINDOWS)[number]);
      return index === -1 ? STABLE_SNAPSHOT_WINDOWS.length : index;
    };
    return merged.sort((a, b) => rank(a) - rank(b));
  }

  latestAll(): Map<string, QuotaWindow[]> {
    const rows = this.db
      .query(
        `SELECT * FROM (
           SELECT s.*, ROW_NUMBER() OVER (
             PARTITION BY plan_id,
               CASE
                 WHEN window IN ('rolling_5h', 'weekly', 'monthly', 'requests', 'credits_period') THEN window
                 ELSE window || '|' || COALESCE(label, '')
               END
             ORDER BY fetched_at DESC, id DESC
           ) rn
           FROM snapshots s
         ) WHERE rn = 1 ORDER BY
           plan_id, ${SNAPSHOT_WINDOW_ORDER_SQL}`,
      )
      .all() as SnapshotRow[];
    const map = new Map<string, QuotaWindow[]>();
    for (const r of rows) {
      const arr = map.get(r.plan_id) ?? [];
      arr.push(rowToWindow(r));
      map.set(r.plan_id, arr);
    }
    return map;
  }

  history(planId: string, window: string, since: number): Array<Record<string, unknown>> {
    const rows = this.db
      .query(
        `SELECT window, label, used, total, unit, percentage, reset_at AS resetAt, fetched_at AS fetchedAt
         FROM snapshots WHERE plan_id = ? AND window = ? AND fetched_at >= ?
         ORDER BY fetched_at ASC`,
      )
      .all(planId, window, since) as Array<Record<string, unknown>>;
    return rows;
  }

  /** 预测专用的有界历史；自定义窗口按 window+label 分区，与 latestByPlan 一致。 */
  recentHistory(planId: string, window: string, label: string | null, since: number, limit = 2_000): QuotaWindow[] {
    const stable = (STABLE_SNAPSHOT_WINDOWS as readonly string[]).includes(window);
    const labelFilter = stable ? '' : label == null ? 'AND label IS NULL' : 'AND label = ?';
    const params: Array<string | number> = [planId, window, since];
    if (!stable && label != null) params.push(label);
    params.push(Math.max(1, Math.floor(limit)));
    const rows = this.db
      .query(
        `SELECT * FROM snapshots
         WHERE plan_id = ? AND window = ? AND fetched_at >= ? ${labelFilter}
         ORDER BY fetched_at DESC, id DESC LIMIT ?`,
      )
      .all(...params) as SnapshotRow[];
    return rows.reverse().map(rowToWindow);
  }

  /**
   * 配额历史（INV-3564）：一个 plan 在库里有快照的窗口名，按卡片展示顺序排列。
   * 只扫 idx_snapshots_latest（plan_id, window 就在索引里），不回表；限定了时间范围的
   * 聚合查询是逐窗口发的（见 quotaHistorySeriesForWindow），这里先给出有哪些窗口。
   */
  snapshotWindows(planId: string): string[] {
    const rows = this.db
      .query(`SELECT window FROM snapshots WHERE plan_id = ? GROUP BY window ORDER BY ${SNAPSHOT_WINDOW_RANK_SQL}, window`)
      .all(planId) as Array<{ window: string }>;
    return rows.map((row) => row.window);
  }

  /**
   * 配额历史（INV-3564）：一个窗口在 [since, until) 内 percentage 非空的快照，按桶聚合。
   * 桶按绝对时间对齐（桶起点是 bucketMs 的整数倍），同一桶在不同请求里始终装同样的样本。
   * 序列分区同 latestByPlan：稳定窗口合成一条，自定义窗口按 label 各成一条。
   * 返回的序列不带 gapMs——那取决于 plan 的轮询间隔，由调用方补（见 quota-history.ts）。
   *
   * 一次只查一个窗口是有意的：bun:sqlite 是同步的，90 天范围在 10 万行级的窗口上要几百毫秒，
   * 按 plan 合成一条大查询会让 daemon 的事件循环一次停住两秒以上；逐窗口查，调用方才能在
   * 两次查询之间让出事件循环。
   */
  quotaHistorySeriesForWindow(
    planId: string,
    window: string,
    since: number,
    until: number,
    bucketMs: number,
  ): Array<Omit<QuotaHistorySeries, 'gapMs'>> {
    // 稳定窗口只按桶分组：标签换过不该把一条线拆成两截，同一个桶也不能出两个点；
    // 自定义窗口才按 label 各成一条序列。
    const stable = (STABLE_SNAPSHOT_WINDOWS as readonly string[]).includes(window);
    const rows = this.db
      .query(
        `SELECT ${stable ? 'MAX(label)' : 'label'} AS label, MAX(unit) AS unit,
                CAST(fetched_at / CAST(? AS INTEGER) AS INTEGER) AS bucket,
                AVG(percentage) AS avg, MIN(percentage) AS min, MAX(percentage) AS max,
                COUNT(*) AS samples
         FROM snapshots
         WHERE plan_id = ? AND window = ? AND fetched_at >= ? AND fetched_at < ? AND percentage IS NOT NULL
         GROUP BY ${stable ? 'bucket' : 'label, bucket'}
         ORDER BY ${stable ? 'bucket ASC' : 'label ASC, bucket ASC'}`,
      )
      .all(bucketMs, planId, window, since, until) as Array<{
      label: string | null;
      unit: string;
      bucket: number;
      avg: number;
      min: number;
      max: number;
      samples: number;
    }>;
    const series: Array<Omit<QuotaHistorySeries, 'gapMs'>> = [];
    let current: Omit<QuotaHistorySeries, 'gapMs'> | null = null;
    for (const row of rows) {
      if (!current || (!stable && row.label !== current.label)) {
        current = { plan: planId, window, label: row.label, unit: row.unit, points: [] };
        series.push(current);
      }
      if (stable) current.label = row.label; // 取最新一个桶的标签，与卡片当前显示一致
      current.points.push([
        row.bucket * bucketMs,
        round2(row.avg),
        round2(row.min),
        round2(row.max),
        row.samples,
      ]);
    }
    return series;
  }

  getState(slug: string): PlanStateRow | null {
    const row = this.db.query(`SELECT * FROM plan_state WHERE plan_id = ?`).get(slug) as
      | PlanStateRow
      | null;
    return row ?? null;
  }

  setState(slug: string, patch: Partial<PlanStateRow>): void {
    const cur = this.getState(slug);
    const next: PlanStateRow = {
      plan_id: slug,
      last_success_at: patch.last_success_at ?? cur?.last_success_at ?? null,
      last_attempt_at: patch.last_attempt_at ?? cur?.last_attempt_at ?? null,
      last_error: patch.last_error !== undefined ? patch.last_error : (cur?.last_error ?? null),
      consecutive_failures: patch.consecutive_failures ?? cur?.consecutive_failures ?? 0,
      paused_until: patch.paused_until !== undefined ? patch.paused_until : (cur?.paused_until ?? null),
      auth_status: patch.auth_status ?? cur?.auth_status ?? 'unknown',
    };
    this.db
      .query(
        `INSERT INTO plan_state (plan_id, last_success_at, last_attempt_at, last_error, consecutive_failures, paused_until, auth_status)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(plan_id) DO UPDATE SET
           last_success_at = excluded.last_success_at,
           last_attempt_at = excluded.last_attempt_at,
           last_error = excluded.last_error,
           consecutive_failures = excluded.consecutive_failures,
           paused_until = excluded.paused_until,
           auth_status = excluded.auth_status`,
      )
      .run(
        next.plan_id,
        next.last_success_at,
        next.last_attempt_at,
        next.last_error,
        next.consecutive_failures,
        next.paused_until,
        next.auth_status,
      );
  }

  /** 清理早于保留期的快照；返回删除行数 */
  prune(retentionMs: number): number {
    const cutoff = Date.now() - retentionMs;
    const r = this.db
      .query(`DELETE FROM snapshots WHERE fetched_at < ?`)
      .run(cutoff);
    this.db.query(`DELETE FROM usage_records WHERE timestamp < ?`).run(cutoff);
    return Number(r.changes);
  }

  /** 只清配额快照(不动 usage_records:/api/usage 对外承诺 365 天窗口)。
   *  迁移回填与调度器日清共用。分批删除:百万行级存量一次性 DELETE 会长占
   *  写锁,与 serve 的轮询写入互相 BUSY(INV-1329)。 */
  pruneSnapshotsBefore(cutoffMs: number, batchSize = 5_000): number {
    let total = 0;
    for (;;) {
      const r = this.db.query(
        `DELETE FROM snapshots WHERE id IN (
           SELECT id FROM snapshots WHERE fetched_at < ? LIMIT ?)`,
      ).run(cutoffMs, batchSize);
      const deleted = Number(r.changes);
      total += deleted;
      if (deleted < batchSize) return total;
    }
  }

  /** 库维护状态读取(maintenance_state 键值表)。 */
  getMaintenanceState(key: string): string | null {
    const row = this.db.query('SELECT value FROM maintenance_state WHERE key = ?').get(key) as
      | { value: string }
      | null;
    return row?.value ?? null;
  }

  setMaintenanceState(key: string, value: string): void {
    this.db
      .query('INSERT INTO maintenance_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  /** 空闲页字节数:freelist_count × page_size。 */
  freelistBytes(): number {
    const freelist = (this.db.query('PRAGMA freelist_count').get() as { freelist_count: number }).freelist_count;
    const pageSize = (this.db.query('PRAGMA page_size').get() as { page_size: number }).page_size;
    return freelist * pageSize;
  }

  /** 截断 WAL 的 checkpoint(TRUNCATE)。库忙时返回 false,不抛错。 */
  walCheckpoint(): boolean {
    try {
      const r = this.db.query('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number };
      return r.busy === 0;
    } catch {
      return false;
    }
  }

  /** 空间回收(INV-1329):空闲页超阈值才动手——未激活的老库一次性
   *  `PRAGMA auto_vacuum=INCREMENTAL` + VACUUM(重建文件,回收全部空闲页
   *  并激活增量模式);已激活的库走 `PRAGMA incremental_vacuum` 增量回收。
   *  激活标记存 maintenance_state,不信 PRAGMA 读数:auto_vacuum 在 VACUUM
   *  前后读数语义含混(设了 pragma 但未生效也报 2)。必须在事务外调用;
   *  VACUUM 需要独占访问,库忙(BUSY)时抛错由调用方下轮重试。 */
  reclaimDbSpace(thresholdBytes = SPACE_RECLAIM_THRESHOLD_BYTES): { skipped: boolean; beforeBytes: number; afterBytes: number } {
    const beforeBytes = this.freelistBytes();
    if (beforeBytes <= thresholdBytes) return { skipped: true, beforeBytes, afterBytes: beforeBytes };
    const activated = this.getMaintenanceState('db.autovacuum') === 'incremental';
    if (!activated) {
      this.db.exec('PRAGMA auto_vacuum = INCREMENTAL');
      this.db.exec('VACUUM');
      this.setMaintenanceState('db.autovacuum', 'incremental');
    } else {
      this.db.exec('PRAGMA incremental_vacuum');
    }
    return { skipped: false, beforeBytes, afterBytes: this.freelistBytes() };
  }

  /** FTS5 死段合并:外部内容表的 delete+insert churn 会积累死 segment,
   *  只有 'optimize' 能原地回收。调度器低频调用,失败不阻塞。 */
  optimizeSearchIndex(): void {
    try {
      this.db.exec(`INSERT INTO session_messages_fts(session_messages_fts, 'optimize')`);
    } catch {
      /* 索引尚未建/库忙时跳过,下轮再试 */
    }
  }

  upsertUsageRecords(records: UsageRecord[]): void {
    if (records.length === 0) return;
    this.withTransaction(() => this.writeUsageRecords(records, Date.now()));
  }

  /** INV-3968: 原地修正用量归属,不重读文件,历史用量和文件已删除的记录都保留。 */
  migrateCodexUsageAttribution(): void {
    const key = 'codex_usage_filename_attribution_v1';
    if (this.getMaintenanceState(key)) return;
    this.withTransaction(() => {
      const rows = this.db.query(
        `SELECT DISTINCT source_file, session_id FROM usage_records
         WHERE source = 'local' AND provider = 'codex'
           AND source_file IS NOT NULL AND substr(id, 1, 12) = 'local:codex:'`,
      ).all() as Array<{ source_file: string; session_id: string | null }>;
      const update = this.db.query(
        `UPDATE usage_records SET session_id = ?
         WHERE source = 'local' AND provider = 'codex' AND source_file = ?
           AND session_id IS ? AND substr(id, 1, 12) = 'local:codex:'`,
      );
      const affected = new Set<string>();
      for (const row of rows) {
        const id = codexThreadFromPath(row.source_file);
        if (id === null || id === row.session_id) continue;
        update.run(id, row.source_file, row.session_id);
        if (row.session_id) affected.add(`codex:${row.session_id}`);
        affected.add(`codex:${id}`);
      }
      const cursors = this.db.query(
        "SELECT path, cursor_json FROM usage_scan_files WHERE provider = 'codex' AND cursor_json IS NOT NULL",
      ).all() as Array<{ path: string; cursor_json: string }>;
      const updateCursor = this.db.query('UPDATE usage_scan_files SET cursor_json = ? WHERE path = ?');
      for (const row of cursors) {
        const id = codexThreadFromPath(row.path);
        if (id === null) continue;
        try {
          const cursor = JSON.parse(row.cursor_json);
          if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) continue;
          if (cursor.sessionId !== id) {
            cursor.sessionId = id;
            updateCursor.run(JSON.stringify(cursor), row.path);
          }
        } catch { /* 无效游标由原有扫描逻辑重建 */ }
      }
      // 下次目录扫描应用用量时清除不再有用量的旧汇总。
      if (affected.size > 0) {
        this.setMaintenanceState('codex_usage_attribution_sessions', JSON.stringify([...affected]));
      }
      this.setMaintenanceState(key, '1');
    });
  }

  private writeUsageRecords(records: UsageRecord[], updatedAt: number): void {
    const stmt = this.db.query(
      `INSERT INTO usage_records (
         id, day, timestamp, provider, model, session_id, project,
         source_file,
         input_tokens, cached_input_tokens, cache_creation_input_tokens,
         output_tokens, reasoning_output_tokens, total_tokens,
         billable_tokens, estimated_cost_usd, source, confidence, fetched_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         day = excluded.day,
         timestamp = excluded.timestamp,
         provider = excluded.provider,
         model = excluded.model,
         session_id = excluded.session_id,
         project = excluded.project,
         source_file = excluded.source_file,
         input_tokens = excluded.input_tokens,
         cached_input_tokens = excluded.cached_input_tokens,
         cache_creation_input_tokens = excluded.cache_creation_input_tokens,
         output_tokens = excluded.output_tokens,
         reasoning_output_tokens = excluded.reasoning_output_tokens,
         total_tokens = excluded.total_tokens,
         billable_tokens = excluded.billable_tokens,
         estimated_cost_usd = excluded.estimated_cost_usd,
         source = excluded.source,
         confidence = excluded.confidence,
         fetched_at = excluded.fetched_at,
         updated_at = excluded.updated_at`,
    );
    for (const record of records) {
      const codexId = record.source === 'local' && record.provider === 'codex' && record.id.startsWith('local:codex:')
        ? codexThreadFromPath(record.sourceFile) : null;
      stmt.run(
        record.id,
        record.day,
        record.timestamp,
        record.provider,
        record.model,
        codexId ?? record.sessionId ?? null,
        record.project ?? null,
        record.sourceFile ?? null,
        record.inputTokens,
        record.cachedInputTokens,
        record.cacheCreationInputTokens,
        record.outputTokens,
        record.reasoningOutputTokens,
        record.totalTokens,
        record.billableTokens,
        record.estimatedCostUsd,
        record.source,
        record.confidence,
        record.fetchedAt ?? null,
        updatedAt,
      );
    }
  }

  hasUnattributedLocalUsageRecords(): boolean {
    const row = this.db.query(
      `SELECT 1 AS present FROM usage_records WHERE source = 'local' AND source_file IS NULL LIMIT 1`,
    ).get() as { present?: number } | null;
    return row?.present === 1;
  }

  oldestUnattributedLocalUsageTimestamp(): number | null {
    const row = this.db.query(
      `SELECT MIN(timestamp) AS timestamp
       FROM usage_records
       WHERE source = 'local' AND source_file IS NULL`,
    ).get() as { timestamp?: number | null } | null;
    return row?.timestamp == null ? null : Number(row.timestamp);
  }

  clearLocalUsageRecords(): void {
    this.withTransaction(() => {
      this.db.exec(`DELETE FROM usage_records WHERE source = 'local'`);
      this.db.exec(`DELETE FROM usage_scan_files`);
    });
  }

  /**
   * zcode 旧行自愈(INV-3629):拆缓存修正之前入库的行,input_tokens 仍是含缓存的 prompt
   * 总量(cached 与 cache_creation 都 ⊆ input,total = input + output)。zcode 的 model-io
   * 日志随会话结束被删,重扫回填不了,只能就地改写 input_tokens 与成本两列,其余列不动。
   * 修正后 total = 四段之和,不再命中筛选条件,重复执行是幂等的。价格由调用方给
   * (costFor 在 usage.ts)。筛选与改写在同一个事务里:写回的值出自同一次读,并发重扫
   * 同一行时不会用旧快照覆盖它。返回改写的行数。
   */
  healZcodeUnsplitCache(
    price: (
      model: string,
      usage: Pick<UsageRecord, 'inputTokens' | 'cachedInputTokens' | 'cacheCreationInputTokens' | 'outputTokens'>,
    ) => number | null,
  ): number {
    return this.withTransaction(() => {
      const rows = this.db.query(
        `SELECT id, model, input_tokens, cached_input_tokens, cache_creation_input_tokens, output_tokens
         FROM usage_records
         WHERE source = 'local' AND provider = 'zcode'
           AND cached_input_tokens + cache_creation_input_tokens > 0
           AND cached_input_tokens + cache_creation_input_tokens <= input_tokens
           AND total_tokens = input_tokens + output_tokens`,
      ).all() as Array<{
        id: string;
        model: string;
        input_tokens: number;
        cached_input_tokens: number;
        cache_creation_input_tokens: number;
        output_tokens: number;
      }>;
      if (rows.length === 0) return 0;
      const update = this.db.query(
        `UPDATE usage_records SET input_tokens = ?, estimated_cost_usd = ?, updated_at = ? WHERE id = ?`,
      );
      const updatedAt = Date.now();
      for (const row of rows) {
        const usage = {
          inputTokens: row.input_tokens - row.cached_input_tokens - row.cache_creation_input_tokens,
          cachedInputTokens: row.cached_input_tokens,
          cacheCreationInputTokens: row.cache_creation_input_tokens,
          outputTokens: row.output_tokens,
        };
        update.run(usage.inputTokens, price(row.model, usage), updatedAt, row.id);
      }
      return rows.length;
    });
  }

  getUsageScanFiles(provider?: string): UsageScanFile[] {
    const rows = provider
      ? this.db.query(
        `SELECT path, provider, size, mtime_ms, scanned_at, scanned_since, parsed_bytes, cursor_json
         FROM usage_scan_files WHERE provider = ?`,
      ).all(provider)
      : this.db.query(
        `SELECT path, provider, size, mtime_ms, scanned_at, scanned_since, parsed_bytes, cursor_json
         FROM usage_scan_files`,
      ).all() as Array<{
        path: string;
        provider: string;
        size: number;
        mtime_ms: number;
        scanned_at: number;
      }>;
    return (rows as Array<{
      path: string;
      provider: string;
      size: number;
      mtime_ms: number;
      scanned_at: number;
      scanned_since: number;
      parsed_bytes: number;
      cursor_json: string | null;
    }>).map((row) => ({
      path: row.path,
      provider: row.provider,
      size: row.size,
      mtimeMs: row.mtime_ms,
      scannedAt: row.scanned_at,
      scannedSince: row.scanned_since,
      parsedBytes: row.parsed_bytes,
      cursorJson: row.cursor_json,
    }));
  }

  replaceUsageRecordsForFiles(
    files: Array<{
      file: Pick<UsageScanFile, 'path' | 'provider' | 'size' | 'mtimeMs'>;
      records: UsageRecord[];
      scannedSince: number;
      parsedBytes?: number;
      cursorJson?: string | null;
    }>,
  ): void {
    if (files.length === 0) return;
    this.withTransaction(() => {
      // 只删本次扫描窗口内的记录：轻量扫描（如启动时 3 天窗口）不应抹掉
      // 该文件更早的历史记录。
      const deleteRecords = this.db.query(
        `DELETE FROM usage_records WHERE source = 'local' AND source_file = ? AND timestamp >= ?`,
      );
      const updateScan = this.db.query(
        `INSERT INTO usage_scan_files (
           path, provider, size, mtime_ms, scanned_at, scanned_since, parsed_bytes, cursor_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           provider = excluded.provider,
           size = excluded.size,
           mtime_ms = excluded.mtime_ms,
           scanned_at = excluded.scanned_at,
           scanned_since = excluded.scanned_since,
           parsed_bytes = excluded.parsed_bytes,
           cursor_json = excluded.cursor_json`,
      );
      const scannedAt = Date.now();
      for (const item of files) {
        // zcode 不删(INV-3630):它的 model-io 日志只在会话存活期间存在,还会被原地重写、丢掉
        // 较早的记录,索引里的行比 L0 活得久——按文件删除会把再也读不回来的历史行删掉。
        // zcode 的 id 是「文件 + requestId」,重扫只命中同一批行,只做 upsert 就不会重复。
        // 其它 provider 的日志只增不减,保留「删后重写」。
        if (item.file.provider !== 'zcode') deleteRecords.run(item.file.path, item.scannedSince);
        this.writeUsageRecords(item.records, scannedAt);
        updateScan.run(
          item.file.path,
          item.file.provider,
          item.file.size,
          item.file.mtimeMs,
          scannedAt,
          item.scannedSince,
          item.parsedBytes ?? item.file.size,
          item.cursorJson ?? null,
        );
      }
    });
  }

  replaceUsageRecordsForFile(
    file: Pick<UsageScanFile, 'path' | 'provider' | 'size' | 'mtimeMs'>,
    records: UsageRecord[],
    scannedSince = 0,
  ): void {
    this.replaceUsageRecordsForFiles([{ file, records, scannedSince, parsedBytes: file.size }]);
  }

  appendUsageRecordsForFile(
    file: Pick<UsageScanFile, 'path' | 'provider' | 'size' | 'mtimeMs'>,
    records: UsageRecord[],
    scannedSince: number,
    parsedBytes: number,
    cursorJson: string,
  ): void {
    this.withTransaction(() => {
      if (records.length > 0) this.writeUsageRecords(records, Date.now());
      this.db.query(
        `INSERT INTO usage_scan_files (
           path, provider, size, mtime_ms, scanned_at, scanned_since, parsed_bytes, cursor_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           provider = excluded.provider,
           size = excluded.size,
           mtime_ms = excluded.mtime_ms,
           scanned_at = excluded.scanned_at,
           scanned_since = excluded.scanned_since,
           parsed_bytes = excluded.parsed_bytes,
           cursor_json = excluded.cursor_json`,
      ).run(
        file.path,
        file.provider,
        file.size,
        file.mtimeMs,
        Date.now(),
        scannedSince,
        parsedBytes,
        cursorJson,
      );
    });
  }

  quotaAlertKeys(): string[] {
    return (this.db.query('SELECT key FROM quota_alerts ORDER BY key').all() as Array<{ key: string }>).map((row) => row.key);
  }

  insertQuotaAlerts(rows: QuotaAlertRecord[]): void {
    if (rows.length === 0) return;
    const insert = this.db.query(`INSERT OR IGNORE INTO quota_alerts
      (key, plan_slug, window, kind, value, threshold, message, created_at, delivered_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`);
    this.withTransaction(() => {
      for (const row of rows) {
        insert.run(row.key, row.planSlug, row.window, row.kind, row.value, row.threshold, row.message, row.createdAt);
      }
    });
  }

  deleteQuotaAlerts(keys: string[]): void {
    if (keys.length === 0) return;
    const del = this.db.query('DELETE FROM quota_alerts WHERE key = ?');
    this.withTransaction(() => { for (const key of keys) del.run(key); });
  }

  pendingQuotaAlerts(): QuotaAlertRecord[] {
    return this.db.query(`SELECT key, plan_slug AS planSlug, window, kind, value, threshold, message,
      created_at AS createdAt, delivered_at AS deliveredAt FROM quota_alerts WHERE delivered_at IS NULL ORDER BY created_at, key`)
      .all() as QuotaAlertRecord[];
  }

  recentQuotaAlerts(limit = 20): QuotaAlertRecord[] {
    return this.db.query(`SELECT key, plan_slug AS planSlug, window, kind, value, threshold, message,
      created_at AS createdAt, delivered_at AS deliveredAt FROM quota_alerts ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as QuotaAlertRecord[];
  }

  ackQuotaAlerts(keys: string[], now: number): void {
    if (keys.length === 0) return;
    const ack = this.db.query('UPDATE quota_alerts SET delivered_at = ? WHERE key = ? AND delivered_at IS NULL');
    this.withTransaction(() => { for (const key of keys) ack.run(now, key); });
  }

  close(): void {
    this.db.close();
  }

  getUsageRecords(since: number, until: number): UsageRecord[] {
    const rows = this.db
      .query(
        `SELECT id, day, timestamp, provider, model, session_id, project, source_file,
                input_tokens, cached_input_tokens, cache_creation_input_tokens,
                output_tokens, reasoning_output_tokens, total_tokens,
                billable_tokens, estimated_cost_usd, source, confidence
                , fetched_at
         FROM usage_records
         WHERE timestamp >= ? AND timestamp < ?
         ORDER BY timestamp ASC, id ASC`,
      )
      .all(since, until) as Array<{
      id: string;
      day: string;
      timestamp: number;
      provider: string;
      model: string;
      session_id: string | null;
      project: string | null;
      source_file: string | null;
      input_tokens: number;
      cached_input_tokens: number;
      cache_creation_input_tokens: number;
      output_tokens: number;
      reasoning_output_tokens: number;
      total_tokens: number;
      billable_tokens: number | null;
      estimated_cost_usd: number | null;
      source: UsageRecord['source'];
      confidence: UsageRecord['confidence'];
      fetched_at: number | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      day: row.day,
      timestamp: row.timestamp,
      provider: row.provider,
      model: row.model,
      sessionId: row.session_id,
      project: row.project,
      sourceFile: row.source_file,
      inputTokens: row.input_tokens,
      cachedInputTokens: row.cached_input_tokens,
      cacheCreationInputTokens: row.cache_creation_input_tokens,
      outputTokens: row.output_tokens,
      reasoningOutputTokens: row.reasoning_output_tokens,
      totalTokens: row.total_tokens,
      billableTokens: row.billable_tokens,
      estimatedCostUsd: row.estimated_cost_usd,
      source: row.source,
      confidence: row.confidence,
      fetchedAt: row.fetched_at ?? undefined,
    }));
  }

  /** getUsageRecords 的流式版(INV-1329):大窗口聚合(applySessionUsage /
   *  stub 回填)不再把整段数组物化进内存。迭代完成前不要在同连接上写——
   *  语句游标未释放时写库会 BUSY/失效。 */
  *iterateUsageRecords(since: number, until: number): Generator<UsageRecord> {
    const stmt = this.db.query(
      `SELECT id, day, timestamp, provider, model, session_id, project, source_file,
              input_tokens, cached_input_tokens, cache_creation_input_tokens,
              output_tokens, reasoning_output_tokens, total_tokens,
              billable_tokens, estimated_cost_usd, source, confidence
              , fetched_at
       FROM usage_records
       WHERE timestamp >= ? AND timestamp < ?
       ORDER BY timestamp ASC, id ASC`,
    );
    for (const row of stmt.iterate(since, until) as Generator<{
      id: string;
      day: string;
      timestamp: number;
      provider: string;
      model: string;
      session_id: string | null;
      project: string | null;
      source_file: string | null;
      input_tokens: number;
      cached_input_tokens: number;
      cache_creation_input_tokens: number;
      output_tokens: number;
      reasoning_output_tokens: number;
      total_tokens: number;
      billable_tokens: number | null;
      estimated_cost_usd: number | null;
      source: UsageRecord['source'];
      confidence: UsageRecord['confidence'];
      fetched_at: number | null;
    }>) {
      yield {
        id: row.id,
        day: row.day,
        timestamp: row.timestamp,
        provider: row.provider,
        model: row.model,
        sessionId: row.session_id,
        project: row.project,
        sourceFile: row.source_file,
        inputTokens: row.input_tokens,
        cachedInputTokens: row.cached_input_tokens,
        cacheCreationInputTokens: row.cache_creation_input_tokens,
        outputTokens: row.output_tokens,
        reasoningOutputTokens: row.reasoning_output_tokens,
        totalTokens: row.total_tokens,
        billableTokens: row.billable_tokens,
        estimatedCostUsd: row.estimated_cost_usd,
        source: row.source,
        confidence: row.confidence,
        fetchedAt: row.fetched_at ?? undefined,
      };
    }
  }

  getUsageReport(since: number, until: number): UsageReport {
    return buildUsageReport(this.getUsageRecords(since, until), {
      since,
      until,
      generatedAt: Date.now(),
    });
  }

  /**
   * 指定 provider/model 最近一次在本地会话里被使用的 epoch ms；null 表示从未用过。
   * 走 idx_usage_records_provider_model(provider, model, timestamp)，单 MAX 查询。
   */
  /** 模型家族前缀匹配（如 'claude-fable' 覆盖 claude-fable-5 / claude-fable-5-1 等版本演进）。 */
  lastModelUsed(provider: string, modelPrefix: string): number | null {
    // LIKE 通配符转义，前缀按字面量匹配
    const escaped = modelPrefix.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    const row = this.db
      .query(
        `SELECT MAX(timestamp) AS last
         FROM usage_records
         WHERE provider = ? AND model LIKE ? ESCAPE '\\'`,
      )
      .get(provider, `${escaped}%`) as { last: number | null } | undefined;
    return row?.last ?? null;
  }

  upsertSessions(input: SessionRecord[]): void {
    if (input.length === 0) return;
    // 标题常取自首条用户消息,与消息同样脱敏(INV-898)
    const rows = input.map((row) => ({ ...row, title: redactNullable(row.title) }));
    // 注意:excluded.* 引用的是 VALUES 的最终值,VALUES 里的 COALESCE(?, 'user')
    // 会让 excluded.origin 永远非空,导致冲突更新把已有 origin 重置回 'user'
    //(线上实测:subagent 被 stub 重扫洗掉)。所以 UPDATE 分支必须用独立的
    // 原始参数(SET 子句里的 ?),VALUES 里的 COALESCE 只服务新插入。
    const stmt = this.db.query(
      `INSERT INTO sessions (
         id, provider, native_id, cwd, title, source_file, started_at, updated_at,
         input_tokens, output_tokens, total_tokens, estimated_cost_usd, seen_at,
         git_root, git_url, git_name, origin, parent_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 'user'), ?)
       ON CONFLICT(id) DO UPDATE SET
         cwd = COALESCE(excluded.cwd, sessions.cwd),
         title = COALESCE(excluded.title, sessions.title),
         source_file = COALESCE(excluded.source_file, sessions.source_file),
         -- 合并语义(参照 obelisk persist 层):started_at 取 MIN、updated_at 取
         -- MAX——codex 同一 session 的多个 rollout 续写文件先后入库,时间界
         -- 不能被后扫的文件回退;任一侧为 null 时退化为 fill-if-null
         started_at = CASE
           WHEN sessions.started_at IS NULL OR excluded.started_at IS NULL
             THEN COALESCE(sessions.started_at, excluded.started_at)
           ELSE MIN(sessions.started_at, excluded.started_at) END,
         git_root = COALESCE(excluded.git_root, sessions.git_root),
         git_url = COALESCE(excluded.git_url, sessions.git_url),
         git_name = COALESCE(excluded.git_name, sessions.git_name),
         -- origin 只在明确知道时覆盖:extract/stub 给 null(plain user)时保留
         -- 既有值(例如 herdr 升级),backfill/专用 pass 负责修正
         origin = COALESCE(?, sessions.origin),
         parent_id = COALESCE(?, sessions.parent_id),
         updated_at = CASE
           WHEN sessions.updated_at IS NULL OR excluded.updated_at IS NULL
             THEN COALESCE(sessions.updated_at, excluded.updated_at)
           ELSE MAX(sessions.updated_at, excluded.updated_at) END,
         seen_at = excluded.seen_at`,
    );
    this.withTransaction(() => {
      for (const row of rows) {
        stmt.run(
          row.id,
          row.provider,
          row.nativeId,
          row.cwd,
          row.title,
          row.sourceFile,
          row.startedAt,
          row.updatedAt,
          row.inputTokens,
          row.outputTokens,
          row.totalTokens,
          row.estimatedCostUsd,
          row.seenAt,
          row.gitRoot ?? null,
          row.gitUrl ?? null,
          row.gitName ?? null,
          row.origin ?? null,
          row.parentId ?? null,
          row.origin ?? null,
          row.parentId ?? null,
        );
      }
    });
  }

  /** origin 修正入口:backfill / herdr 升级 / Launch 补链专用,不走 upsert 的 COALESCE 语义。 */
  updateSessionOrigins(patches: Array<{
    id: string;
    origin?: string | null;
    parentId?: string | null;
    originDetail?: string | null;
  }>): void {
    if (patches.length === 0) return;
    const stmt = this.db.query(
      `UPDATE sessions SET
         origin = COALESCE(?, origin),
         parent_id = COALESCE(?, parent_id),
         origin_detail = COALESCE(?, origin_detail)
       WHERE id = ?`,
    );
    this.withTransaction(() => {
      for (const patch of patches) {
        stmt.run(patch.origin ?? null, patch.parentId ?? null, patch.originDetail ?? null, patch.id);
      }
    });
  }

  upsertSessionLinks(rows: SessionLink[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.query(
      `INSERT INTO session_links (from_session, to_session, kind, evidence_kind, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(from_session, to_session, kind) DO UPDATE SET
         evidence_kind = excluded.evidence_kind`,
    );
    this.withTransaction(() => {
      for (const row of rows) {
        stmt.run(row.fromSession, row.toSession, row.kind, row.evidenceKind, row.createdAt);
      }
    });
  }

  /** 全量 Launch 边(物化/图构建用;行数小,内存过滤)。 */
  listSessionLinks(kind = 'spawned-by'): SessionLink[] {
    const rows = this.db.query(
      'SELECT from_session, to_session, kind, evidence_kind, created_at FROM session_links WHERE kind = ?',
    ).all(kind) as Array<{
      from_session: string;
      to_session: string;
      kind: string;
      evidence_kind: string;
      created_at: number;
    }>;
    return rows.map((row) => ({
      fromSession: row.from_session,
      toSession: row.to_session,
      kind: row.kind,
      evidenceKind: row.evidence_kind === 'declared' ? 'declared' : row.evidence_kind === 'observed' ? 'observed' : 'candidate',
      createdAt: row.created_at,
    }));
  }

  /**
   * 双向查 Launch 边:spawnedBy(谁发起了它)/ spawned(它发起了谁)。
   * 对端不在库里的悬空边照常返回,dangling=true。
   */
  linksForSession(id: string): { spawnedBy: SessionLinkView[]; spawned: SessionLinkView[] } {
    const out = this.db.query(
      `SELECT l.to_session AS sessionId, l.evidence_kind AS evidenceKind,
              s.provider AS provider, s.title AS title
       FROM session_links l LEFT JOIN sessions s ON s.id = l.to_session
       WHERE l.from_session = ? AND l.kind = 'spawned-by'
       ORDER BY l.created_at DESC`,
    ).all(id) as Array<{ sessionId: string; evidenceKind: string; provider: string | null; title: string | null }>;
    const into = this.db.query(
      `SELECT l.from_session AS sessionId, l.evidence_kind AS evidenceKind,
              s.provider AS provider, s.title AS title
       FROM session_links l LEFT JOIN sessions s ON s.id = l.from_session
       WHERE l.to_session = ? AND l.kind = 'spawned-by'
       ORDER BY l.created_at DESC`,
    ).all(id) as Array<{ sessionId: string; evidenceKind: string; provider: string | null; title: string | null }>;
    const map = (row: { sessionId: string; evidenceKind: string; provider: string | null; title: string | null }): SessionLinkView => ({
      sessionId: row.sessionId,
      evidenceKind: row.evidenceKind === 'declared' ? 'declared' : row.evidenceKind === 'observed' ? 'observed' : 'candidate',
      provider: row.provider,
      title: row.title,
      dangling: row.provider === null,
    });
    return { spawnedBy: out.map(map), spawned: into.map(map) };
  }

  /**
   * plugin 回链的 declared 匹配:claude 的 tool 消息(role=tool,含命令行/
   * Task 入参 JSON)里出现过这段 prompt 片段。按消息行返回(带消息时间
   * 戳),调用方自己做时间窗过滤 —— 长寿命 claude 会话的 updated_at 可以
   * 比拉起时刻晚好几天,不能当 spawn 时刻用。
   */
  claudeSessionsWithToolText(needle: string, limit = 40): Array<{ sessionId: string; ts: number | null; updatedAt: number }> {
    const pattern = `%${needle.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    return this.db.query(
      `SELECT s.id AS sessionId, m.timestamp AS ts, s.updated_at AS updatedAt
       FROM session_messages m
       JOIN sessions s ON s.id = m.session_id
       WHERE s.provider = 'claude' AND m.role = 'tool' AND m.text LIKE ? ESCAPE '\\'
       ORDER BY m.timestamp DESC
       LIMIT ?`,
    ).all(pattern, limit) as Array<{ sessionId: string; ts: number | null; updatedAt: number }>;
  }

  /**
   * session 首条真实用户 prompt(plugin 回链的原料)。跳过
   * <recommended_plugins> 等已知注入信封(isKnownEnvelope);<task> 包裹是
   * companion 插件的任务正文,剥掉首行取 body(正文可能被逐字传进
   * claude 的命令行,匹配要拿到裸正文)。
   */
  firstUserText(sessionId: string): string | null {
    const rows = this.db.query(
      `SELECT text FROM session_messages
       WHERE session_id = ? AND role = 'user' AND kind = 'text'
       ORDER BY seq LIMIT 20`,
    ).all(sessionId) as Array<{ text: string | null }>;
    for (const row of rows) {
      const text = row.text?.trim();
      if (!text || isKnownEnvelope(text)) continue;
      const task = /^<task[^>]*>[^\S\n]*/.exec(text);
      if (task) return text.slice(task[0].length).trim() || null;
      return text;
    }
    return null;
  }

  updateSessionTokens(patches: Array<{
    id: string;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostUsd: number | null;
  }>): void {
    if (patches.length === 0) return;
    const stmt = this.db.query(
      `UPDATE sessions
       SET input_tokens = ?, output_tokens = ?, total_tokens = ?, estimated_cost_usd = ?
       WHERE id = ?`,
    );
    this.withTransaction(() => {
      for (const patch of patches) {
        stmt.run(patch.inputTokens, patch.outputTokens, patch.totalTokens, patch.estimatedCostUsd, patch.id);
      }
    });
  }

  listSessionRows(): SessionRecord[] {
    const rows = this.db.query(
      `SELECT id, provider, native_id, cwd, title, source_file, started_at, updated_at,
              input_tokens, output_tokens, total_tokens, estimated_cost_usd, seen_at,
              git_root, git_url, git_name, origin, parent_id, origin_detail
       FROM sessions`,
    ).all() as Array<{
      id: string;
      provider: string;
      native_id: string;
      cwd: string | null;
      title: string | null;
      source_file: string | null;
      started_at: number | null;
      updated_at: number;
      input_tokens: number;
      output_tokens: number;
      total_tokens: number;
      estimated_cost_usd: number | null;
      seen_at: number;
      git_root: string | null;
      git_url: string | null;
      git_name: string | null;
      origin: string | null;
      parent_id: string | null;
      origin_detail: string | null;
    }>;
    return this.attachSessionRepos(rows.map(sessionFromRow));
  }

  getSession(id: string): SessionRecord | null {
    const row = this.db.query(
      `SELECT id, provider, native_id, cwd, title, source_file, started_at, updated_at,
              input_tokens, output_tokens, total_tokens, estimated_cost_usd, seen_at,
              git_root, git_url, git_name, origin, parent_id, origin_detail
       FROM sessions WHERE id = ?`,
    ).get(id) as {
      id: string;
      provider: string;
      native_id: string;
      cwd: string | null;
      title: string | null;
      source_file: string | null;
      started_at: number | null;
      updated_at: number;
      input_tokens: number;
      output_tokens: number;
      total_tokens: number;
      estimated_cost_usd: number | null;
      seen_at: number;
      git_root: string | null;
      git_url: string | null;
      git_name: string | null;
      origin: string | null;
      parent_id: string | null;
      origin_detail: string | null;
    } | null;
    if (!row) return null;
    return this.attachSessionRepos([sessionFromRow(row)])[0] ?? null;
  }

  replaceSessionRepos(sessionId: string, repos: SessionRepo[]): void {
    this.withTransaction(() => {
      this.db.query('DELETE FROM session_repos WHERE session_id = ?').run(sessionId);
      const stmt = this.db.query(
        `INSERT INTO session_repos (session_id, role, url, root, name, evidence_kind, first_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const repo of repos) {
        stmt.run(
          sessionId,
          repo.role,
          repo.url,
          repo.root,
          repo.name,
          repo.evidenceKind,
          repo.firstSeq ?? null,
        );
      }
    });
  }

  listSessionRepos(sessionId?: string): SessionRepo[] {
    const rows = sessionId
      ? this.db.query(
          `SELECT session_id, role, url, root, name, evidence_kind, first_seq
           FROM session_repos WHERE session_id = ?`,
        ).all(sessionId) as Array<{
          session_id: string;
          role: SessionRepo['role'];
          url: string;
          root: string | null;
          name: string;
          evidence_kind: SessionRepo['evidenceKind'];
          first_seq: number | null;
        }>
      : this.db.query(
          `SELECT session_id, role, url, root, name, evidence_kind, first_seq
           FROM session_repos`,
        ).all() as Array<{
          session_id: string;
          role: SessionRepo['role'];
          url: string;
          root: string | null;
          name: string;
          evidence_kind: SessionRepo['evidenceKind'];
          first_seq: number | null;
        }>;
    return rows.map((row) => ({
      sessionId: row.session_id,
      role: row.role,
      url: row.url,
      root: row.root ?? '',
      name: row.name,
      evidenceKind: row.evidence_kind,
      firstSeq: row.first_seq,
    }));
  }

  private attachSessionRepos(sessions: SessionRecord[]): SessionRecord[] {
    if (sessions.length === 0) return sessions;
    const grouped = new Map<string, SessionRepo[]>();
    for (const repo of this.listSessionRepos()) {
      const list = grouped.get(repo.sessionId) ?? [];
      list.push(repo);
      grouped.set(repo.sessionId, list);
    }
    return sessions.map((session) => ({
      ...session,
      repos: grouped.get(session.id) ?? session.repos ?? [],
    }));
  }

  /** 写入消息行。返回实际执行的 INSERT/UPDATE 行数:内容未变的重扫行
   *  直接跳过(零写),调用方可据此观测 churn。 */
  upsertSessionMessages(input: SessionMessageRow[]): number {
    if (input.length === 0) return 0;
    // 入库漏斗:全部 provider 的消息都经这里,脱敏放在指纹比对之前,
    // 否则已入库的明文行会被当成「未变」而保留(INV-898)
    const rows = input.map((row) => ({ ...row, text: redactNullable(row.text), fullText: redactNullable(row.fullText) }));
    const stmt = this.db.query(
      `INSERT INTO session_messages (
         id, session_id, seq, role, kind, tool_name, text, timestamp, model, input_tokens, output_tokens, full_text, parser_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         seq = excluded.seq,
         role = excluded.role,
         kind = excluded.kind,
         tool_name = excluded.tool_name,
         text = excluded.text,
         timestamp = excluded.timestamp,
         model = excluded.model,
         input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens,
         full_text = excluded.full_text,
         parser_version = excluded.parser_version`,
    );
    // 挑出内容真有变化的行:DO UPDATE 即便值相同也会执行,每次重扫都会
    // 触发一轮 UPDATE(连带 FTS delete+insert churn、WAL 噪音)。未变行直接
    // 跳过,重扫趋近零写。
    const unchanged = this.unchangedMessageIds(rows);
    const changed = rows.filter((row) => !unchanged.has(row.id));
    if (changed.length === 0) return 0;
    this.withTransaction(() => {
      for (const row of changed) {
        stmt.run(
          row.id,
          row.sessionId,
          row.seq,
          row.role,
          row.kind,
          row.toolName,
          row.text,
          row.timestamp,
          row.model,
          row.inputTokens,
          row.outputTokens,
          row.fullText ?? null,
          row.parserVersion ?? null,
        );
      }
    });
    return changed.length;
  }

  /** 库内已有行的内容比对(id+全部业务列),供重扫去 churn。逐行主键点查,
   *  绑定参数在 SQLite 侧用 IS 逐列比较——NULL 与空串判异,与旧指纹口径
   *  一致。存量 full_text 不再整串拉回 JS 堆(实测重扫堆峰值 470MB→
   *  ~200MB,INV-1329)。 */
  private unchangedMessageIds(rows: SessionMessageRow[]): Set<string> {
    const unchanged = new Set<string>();
    const stmt = this.db.query(
      `SELECT id FROM session_messages
       WHERE id = ? AND seq IS ? AND role IS ? AND kind IS ?
         AND tool_name IS ? AND text IS ? AND timestamp IS ? AND model IS ?
         AND input_tokens IS ? AND output_tokens IS ? AND full_text IS ? AND parser_version IS ?`,
    );
    for (const row of rows) {
      const hit = stmt.get(
        row.id, row.seq, row.role, row.kind, row.toolName ?? null, row.text ?? null,
        row.timestamp ?? null, row.model ?? null, row.inputTokens ?? null, row.outputTokens ?? null,
        row.fullText ?? null, row.parserVersion ?? null,
      );
      if (hit != null) unchanged.add(row.id);
    }
    return unchanged;
  }

  deleteSessionMessages(sessionId: string): void {
    this.db.query('DELETE FROM session_messages WHERE session_id = ?').run(sessionId);
  }

  /**
   * read_session 工具的分页读:按 seq 升序返回该会话的消息行(信封过滤
   * 已在入库时完成)。offset 是 1 起的行序(不是源文件 seq——各 provider
   * 的 seq 是稀疏行号,行序才是模型能机械续读的契约),与返回体里的 #n
   * 对齐:下一页永远 offset = 上一页最后 n + 1。role 过滤时 total 也是
   * 同过滤口径的计数,保证 X-Y of Z 自洽。
   */
  listSessionMessagePage(
    sessionId: string,
    offset: number,
    limit: number,
    role?: 'user' | 'assistant',
  ): { rows: SessionMessageRow[]; total: number } {
    const filter = role ? 'AND role = ?' : '';
    const total = (this.db.query(
      `SELECT COUNT(*) AS c FROM session_messages WHERE session_id = ? ${filter}`,
    ).get(...(role ? [sessionId, role] : [sessionId])) as { c: number }).c;
    const rows = this.db.query(
      `SELECT id, session_id, seq, role, kind, tool_name, text, timestamp, model, input_tokens, output_tokens
       FROM session_messages
       WHERE session_id = ? ${filter}
       ORDER BY seq
       LIMIT ? OFFSET ?`,
    ).all(...(role ? [sessionId, role, limit, offset - 1] : [sessionId, limit, offset - 1])) as Array<{
      id: string;
      session_id: string;
      seq: number;
      role: SessionMessageRow['role'];
      kind: SessionMessageRow['kind'];
      tool_name: string | null;
      text: string | null;
      timestamp: number | null;
      model: string | null;
      input_tokens: number | null;
      output_tokens: number | null;
    }>;
    return {
      total,
      rows: rows.map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        seq: row.seq,
        role: row.role,
        kind: row.kind,
        toolName: row.tool_name,
        text: row.text ?? '',
        timestamp: row.timestamp,
        model: row.model,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
      })),
    };
  }

  // ── 库维护:孤儿水位清理 + 消息保留期 ─────────────────────────────

  listSessionIndexStatePaths(): string[] {
    return (this.db.query('SELECT path FROM session_index_state').all() as Array<{ path: string }>)
      .map((row) => row.path);
  }

  deleteSessionIndexStates(paths: string[]): void {
    this.deleteByPaths('DELETE FROM session_index_state WHERE path IN', paths);
  }

  listUsageScanFilePaths(): string[] {
    return (this.db.query('SELECT path FROM usage_scan_files').all() as Array<{ path: string }>)
      .map((row) => row.path);
  }

  upsertSessionCommitWitnesses(rows: Array<{ sessionId: string; sha: string; ts: number | null }>): void {
    if (rows.length === 0) return;
    const stmt = this.db.query(
      `INSERT OR IGNORE INTO session_commit_witnesses (session_id, sha, ts) VALUES (?, ?, ?)`,
    );
    for (const row of rows) stmt.run(row.sessionId, row.sha, row.ts);
  }

  listCommitWitnesses(): Array<{ sessionId: string; sha: string; ts: number | null }> {
    return this.db.query(
      'SELECT session_id AS sessionId, sha, ts FROM session_commit_witnesses',
    ).all() as Array<{ sessionId: string; sha: string; ts: number | null }>;
  }

  upsertSessionCommitMessageWitnesses(rows: Array<{ sessionId: string; subject: string; body: string; ts: number }>): void {
    if (rows.length === 0) return;
    const stmt = this.db.query(
      `INSERT OR IGNORE INTO session_commit_message_witnesses (session_id, subject, body, ts) VALUES (?, ?, ?, ?)`,
    );
    for (const row of rows) stmt.run(row.sessionId, row.subject, row.body, row.ts);
  }

  listCommitMessageWitnesses(): Array<{ sessionId: string; subject: string; body: string; ts: number }> {
    return this.db.query(
      'SELECT session_id AS sessionId, subject, body, ts FROM session_commit_message_witnesses',
    ).all() as Array<{ sessionId: string; subject: string; body: string; ts: number }>;
  }

  /**
   * 最近被 agent 改动的文件(recent-edits feed):按 file_path 聚合 touch,
   * 附最近碰过它的 session(最多 perFile 个)。hiddenIds 由调用方注入
   * (用户隐藏的 session 不进 feed);已删 session 的 touch 已随级联消失。
   */
  recentFileEdits(sinceMs: number, limit: number, hiddenIds: Set<string>, perFile = 4): Array<{
    path: string; lastTs: number | null; sessionCount: number;
    sessions: Array<{ id: string; provider: string; title: string | null }>;
  }> {
    const groups = (this.db.query(
      `SELECT file_path AS path, MAX(ts) AS lastTs, COUNT(DISTINCT session_id) AS n
       FROM session_file_touches WHERE ts >= ?
       GROUP BY file_path ORDER BY lastTs DESC LIMIT ?`,
    ).all(sinceMs, limit) as Array<{ path: string; lastTs: number | null; n: number }>);
    if (groups.length === 0) return [];
    const paths = groups.map((g) => g.path);
    const touchRows: Array<{ file_path: string; session_id: string }> = [];
    for (let i = 0; i < paths.length; i += 100) {
      const chunk = paths.slice(i, i + 100);
      touchRows.push(...(this.db.query(
        `SELECT DISTINCT file_path, session_id FROM session_file_touches
         WHERE file_path IN (${chunk.map(() => '?').join(',')})`,
      ).all(...chunk) as Array<{ file_path: string; session_id: string }>));
    }
    const byPath = new Map<string, string[]>();
    for (const row of touchRows) {
      if (hiddenIds.has(row.session_id)) continue;
      const list = byPath.get(row.file_path) ?? [];
      list.push(row.session_id);
      byPath.set(row.file_path, list);
    }
    const metaById = new Map(this.listSessionRows().map((row) => [row.id, row]));
    // 只剩隐藏 session 的文件不出现在 feed 里(尊重用户隐藏意图)
    return groups
      .flatMap((group) => {
        const sessionIds = (byPath.get(group.path) ?? []).slice(0, perFile);
        if (sessionIds.length === 0) return [];
        return [{
          path: group.path,
          lastTs: group.lastTs,
          sessionCount: group.n,
          sessions: sessionIds
            .map((id) => metaById.get(id))
            .filter((row): row is NonNullable<typeof row> => row != null)
            .map((row) => ({ id: row.id, provider: row.provider, title: row.title })),
        }];
      });
  }

  deleteUsageScanFiles(paths: string[]): void {
    this.deleteByPaths('DELETE FROM usage_scan_files WHERE path IN', paths);
  }

  private deleteByPaths(sql: string, paths: string[]): void {
    // SQLite 绑定参数上限 999,分块删
    for (let i = 0; i < paths.length; i += 500) {
      const chunk = paths.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(',');
      this.db.query(`${sql} (${placeholders})`).run(...chunk);
    }
  }

  /**
   * 消息保留期清理:窗口外的 session 删消息/touch/水位,目录行保留(元数据便宜,
   * 图谱/谱系还要用)。水位必须同步删——否则 session 恢复续写时按水位追加会
   * 以为旧行还在索引里。返回清理的 session 数。
   *
   * commit 目击(sha / 消息)不在这里裁(INV-3331):它们是从 L0 派生的小表,随目录行
   * 保留,只有 deleteSession 级联删除。此前跟着消息一起按 60 天裁,而 daemon 启动
   * 扫描按 90 天重算——60–90 天前会话的目击先被删、行再被清掉重算,witnessed 每次
   * 重启都降成 candidate。
   */
  pruneSessionDataBefore(cutoffMs: number): number {
    const stale = (this.db.query(
      'SELECT id, source_file FROM sessions WHERE updated_at < ? AND source_file IS NOT NULL',
    ).all(cutoffMs) as Array<{ id: string; source_file: string }>);
    if (stale.length === 0) return 0;
    this.withTransaction(() => {
      for (const row of stale) {
        this.deleteSessionMessages(row.id);
        this.deleteSessionTouches(row.id);
      }
      this.deleteByPaths('DELETE FROM session_index_state WHERE path IN', stale.map((r) => r.source_file));
    });
    return stale.length;
  }

  /** 级联删除：session 本体 + repo 归属 + 消息索引 + 文件 touch + commit 归因 + Launch 边(FTS 由触发器同步）。 */
  deleteSession(id: string): void {
    this.withTransaction(() => {
      this.db.query('DELETE FROM session_messages WHERE session_id = ?').run(id);
      this.db.query('DELETE FROM session_file_touches WHERE session_id = ?').run(id);
      this.db.query('DELETE FROM session_commits WHERE session_id = ?').run(id);
      this.db.query('DELETE FROM session_commit_witnesses WHERE session_id = ?').run(id);
      this.db.query('DELETE FROM session_commit_message_witnesses WHERE session_id = ?').run(id);
      this.db.query('DELETE FROM session_links WHERE from_session = ? OR to_session = ?').run(id, id);
      this.db.query('DELETE FROM requirement_repos WHERE requirement_id IN (SELECT id FROM requirements WHERE session_id = ?)').run(id);
      this.db.query('DELETE FROM requirements WHERE session_id = ?').run(id);
      this.db.query('DELETE FROM todo_snapshots WHERE session_id = ?').run(id);
      this.db.query('DELETE FROM progress_notes WHERE session_id = ?').run(id);
      this.db.query('DELETE FROM session_repos WHERE session_id = ?').run(id);
      this.db.query('DELETE FROM session_memory_cites WHERE session_id = ?').run(id);
      this.db.query('DELETE FROM sessions WHERE id = ?').run(id);
      // zcode 的变更信号跟着会话走:会话删了,信号没有意义
      if (id.startsWith('zcode:')) this.db.query('DELETE FROM zcode_session_state WHERE native_id = ?').run(id.slice('zcode:'.length));
    });
  }

  // ── 用户数据层:星标/隐藏/墓碑 ──────────────────────────────────────
  // 独立于可重建的 L1:catalog 扫描按这里的墓碑过滤,重建不复活被删 session。

  getSessionUserMetaMap(): Map<string, { starred: boolean; hidden: boolean; deletedAt: number | null; filePath: string | null }> {
    const rows = this.db.query(
      'SELECT session_id, file_path, starred, hidden, deleted_at FROM session_user_meta',
    ).all() as Array<{ session_id: string; file_path: string | null; starred: number; hidden: number; deleted_at: number | null }>;
    return new Map(rows.map((row) => [row.session_id, {
      starred: row.starred === 1,
      hidden: row.hidden === 1,
      deletedAt: row.deleted_at,
      filePath: row.file_path,
    }]));
  }

  private upsertSessionUserMeta(id: string, patch: { starred?: boolean; hidden?: boolean; filePath?: string | null }): void {
    const now = Date.now();
    const starred = patch.starred == null ? null : patch.starred ? 1 : 0;
    const hidden = patch.hidden == null ? null : patch.hidden ? 1 : 0;
    // 先按部分更新(COALESCE 只覆盖显式给出的字段);行不存在再整行插入
    const updated = this.db.query(
      `UPDATE session_user_meta SET
         starred = COALESCE(?, starred),
         hidden = COALESCE(?, hidden),
         file_path = COALESCE(?, file_path),
         updated_at = ?
       WHERE session_id = ?`,
    ).run(starred, hidden, patch.filePath ?? null, now, id);
    if (updated.changes === 0) {
      this.db.query(
        `INSERT INTO session_user_meta (session_id, file_path, starred, hidden, deleted_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?)`,
      ).run(id, patch.filePath ?? null, starred ?? 0, hidden ?? 0, now);
    }
  }

  setSessionStar(id: string, on: boolean): void {
    this.upsertSessionUserMeta(id, { starred: on });
  }

  setSessionHidden(id: string, on: boolean): void {
    this.upsertSessionUserMeta(id, { hidden: on });
  }

  /** 删除 = 墓碑 + 级联清掉 L1 行:源文件不动(L0 只读),重建后靠墓碑拦回归。 */
  tombstoneSession(id: string, filePath: string | null): void {
    this.withTransaction(() => {
      this.db.query(
        `INSERT INTO session_user_meta (session_id, file_path, starred, hidden, deleted_at, updated_at)
         VALUES (?, ?, 0, 0, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET deleted_at = excluded.deleted_at, updated_at = excluded.updated_at,
           file_path = COALESCE(excluded.file_path, session_user_meta.file_path)`,
      ).run(id, filePath, Date.now(), Date.now());
      this.deleteSession(id);
    });
  }

  /** 恢复:清墓碑(下一轮扫描自然把 session 扫回来)。 */
  restoreSession(id: string): void {
    this.db.query(
      'UPDATE session_user_meta SET deleted_at = NULL, hidden = 0, updated_at = ? WHERE session_id = ?',
    ).run(Date.now(), id);
  }

  /** 墓碑双键视图:id 集合(拦 session 行)+ file_path 集合(拦扫描发现)。 */
  tombstonedSessionInfo(): { ids: Set<string>; paths: Set<string> } {
    const rows = this.db.query(
      'SELECT session_id, file_path FROM session_user_meta WHERE deleted_at IS NOT NULL',
    ).all() as Array<{ session_id: string; file_path: string | null }>;
    const ids = new Set<string>();
    const paths = new Set<string>();
    for (const row of rows) {
      ids.add(row.session_id);
      if (row.file_path) paths.add(row.file_path);
    }
    return { ids, paths };
  }

  /** 已删除列表(恢复入口用):只给元数据,正文已随墓碑清掉。 */
  listTombstonedSessions(): Array<{ sessionId: string; filePath: string | null; deletedAt: number }> {
    return (this.db.query(
      'SELECT session_id, file_path, deleted_at FROM session_user_meta WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC',
    ).all() as Array<{ session_id: string; file_path: string | null; deleted_at: number }>).map((row) => ({
      sessionId: row.session_id,
      filePath: row.file_path,
      deletedAt: row.deleted_at,
    }));
  }

  countSessionMessages(sessionId?: string): number {
    const row = sessionId
      ? this.db.query('SELECT COUNT(*) AS n FROM session_messages WHERE session_id = ?').get(sessionId) as { n: number }
      : this.db.query('SELECT COUNT(*) AS n FROM session_messages').get() as { n: number };
    return row.n;
  }

  /** 该会话在索引里是否已有消息行(保留期内却没有 = 被裁过,要重抽一次)。 */
  hasSessionMessages(sessionId: string): boolean {
    return this.db.query('SELECT 1 AS one FROM session_messages WHERE session_id = ? LIMIT 1').get(sessionId) != null;
  }

  // ── zcode 按会话变更信号(INV-4021) ───────────────────────────────

  listZcodeSessionStates(): Map<string, ZcodeSessionState> {
    const rows = this.db.query(
      'SELECT native_id, parts, part_updated, session_updated, parser_version, checked_at FROM zcode_session_state',
    ).all() as Array<{ native_id: string; parts: number; part_updated: number; session_updated: number; parser_version: number; checked_at: number }>;
    return new Map(rows.map((row) => [row.native_id, {
      parts: row.parts, partUpdated: row.part_updated, sessionUpdated: row.session_updated,
      parserVersion: row.parser_version, checkedAt: row.checked_at,
    }]));
  }

  /** 记下抽取完整走完时的信号;checked_at 同时记为现在。 */
  upsertZcodeSessionState(nativeId: string, signal: { parts: number; partUpdated: number; sessionUpdated: number }, parserVersion: number): void {
    this.db.query(
      `INSERT INTO zcode_session_state (native_id, parts, part_updated, session_updated, parser_version, checked_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(native_id) DO UPDATE SET parts = excluded.parts, part_updated = excluded.part_updated,
         session_updated = excluded.session_updated, parser_version = excluded.parser_version, checked_at = excluded.checked_at`,
    ).run(nativeId, signal.parts, signal.partUpdated, signal.sessionUpdated, parserVersion, Date.now());
  }

  markZcodeSessionStateChecked(nativeId: string, partUpdated: number): void {
    this.db.query('UPDATE zcode_session_state SET part_updated = ?, checked_at = ? WHERE native_id = ?').run(partUpdated, Date.now(), nativeId);
  }

  deleteZcodeSessionStates(nativeIds: string[]): void {
    this.deleteByPaths('DELETE FROM zcode_session_state WHERE native_id IN', nativeIds);
  }

  /** 全部 session 的有序用户文本(seq 升序),供动机抽取。66k 行量级,内存分组。 */
  listSessionUserTexts(): Map<string, string[]> {
    const rows = this.db.query(
      `SELECT session_id, text FROM session_messages
       WHERE role = 'user' AND kind = 'text'
       ORDER BY session_id, seq`,
    ).all() as Array<{ session_id: string; text: string | null }>;
    const map = new Map<string, string[]>();
    for (const row of rows) {
      if (!row.text) continue;
      const list = map.get(row.session_id) ?? [];
      list.push(row.text);
      map.set(row.session_id, list);
    }
    return map;
  }

  /**
   * 指定 session 的有序用户文本:列表兜底按需取,空集直接返回。
   * IN 分块走既有 (session_id, seq) 索引,避免全表扫描(session_messages
   * 十万行量级时全量版每次要数秒,列表接口高频轮询下即常驻 CPU)。
   */
  listSessionUserTextsFor(sessionIds: string[]): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (let i = 0; i < sessionIds.length; i += 500) {
      const chunk = sessionIds.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db.query(
        `SELECT session_id, text FROM session_messages
         WHERE session_id IN (${placeholders}) AND role = 'user' AND kind = 'text'
         ORDER BY seq`,
      ).all(...chunk) as Array<{ session_id: string; text: string | null }>;
      for (const row of rows) {
        if (!row.text) continue;
        const list = map.get(row.session_id) ?? [];
        list.push(row.text);
        map.set(row.session_id, list);
      }
    }
    return map;
  }

  /** 全部用户消息行(seq 升序,带时间戳),需求实体推导的原料。 */
  listUserMessageRows(): Array<{ sessionId: string; seq: number; ts: number | null; text: string }> {
    return this.db.query(
      `SELECT session_id AS sessionId, seq, timestamp AS ts, text
       FROM session_messages
       WHERE role = 'user' AND kind = 'text' AND text IS NOT NULL
       ORDER BY session_id, seq`,
    ).all() as Array<{ sessionId: string; seq: number; ts: number | null; text: string }>;
  }

  /** listUserMessageRows 的流式版(INV-1329):需求物化按 session 分组消费,
   *  组内派生完即弃,不再把全量消息文本物化成数组。ORDER BY session_id 保证
   *  分组连续,调用方据此切片。迭代完成前不要在同连接上写。 */
  *iterateUserMessageRows(): Generator<{ sessionId: string; seq: number; ts: number | null; text: string }> {
    const stmt = this.db.query(
      `SELECT session_id AS sessionId, seq, timestamp AS ts, text
       FROM session_messages
       WHERE role = 'user' AND kind = 'text' AND text IS NOT NULL
       ORDER BY session_id, seq`,
    );
    yield* stmt.iterate() as Generator<{ sessionId: string; seq: number; ts: number | null; text: string }>;
  }

  /** 需求物化专用:全量替换(确定性 id,重导即幂等)。 */
  replaceAllRequirements(rows: RequirementRecord[]): void {
    this.withTransaction(() => {
      this.db.query('DELETE FROM requirement_repos').run();
      this.db.query('DELETE FROM requirements').run();
      const req = this.db.query(
        `INSERT INTO requirements (id, session_id, seq, text, origin_level, ts, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const repo = this.db.query('INSERT INTO requirement_repos (requirement_id, url) VALUES (?, ?)');
      const now = Date.now();
      for (const row of rows) {
        req.run(row.id, row.sessionId, row.seq, row.text, row.originLevel, row.ts, now);
        for (const url of row.repos) repo.run(row.id, url);
      }
    });
  }

  /** 精炼层候选:未尝试过、窗口内 session 的需求,每轮限量。 */
  requirementsAwaitingRefinement(limit: number, sinceMs: number): Array<{ id: string; sessionId: string; seq: number; text: string }> {
    return (this.db.query(
      `SELECT r.id, r.session_id, r.seq, r.text FROM requirements r
       JOIN sessions s ON s.id = r.session_id
       WHERE r.refined_at IS NULL AND s.updated_at >= ?
       ORDER BY s.updated_at DESC LIMIT ?`,
    ).all(sinceMs, limit) as Array<{ id: string; session_id: string; seq: number; text: string }>)
      .map((row) => ({ id: row.id, sessionId: row.session_id, seq: row.seq, text: row.text }));
  }

  /** 精炼回写:text 为 null 表示"尝试过但无更优陈述",同样标记不重试。 */
  setRequirementRefined(id: string, text: string | null): void {
    this.db.query('UPDATE requirements SET refined_text = ?, refined_at = ? WHERE id = ?')
      .run(text, Date.now(), id);
  }

  listRequirements(): RequirementRecord[] {
    const rows = this.db.query(
      `SELECT r.id, r.session_id, r.seq, r.text, r.origin_level, r.ts, r.refined_text, r.refined_at
       FROM requirements r
       ORDER BY r.session_id, r.seq`,
    ).all() as Array<{ id: string; session_id: string; seq: number; text: string; origin_level: string; ts: number | null; refined_text: string | null; refined_at: number | null }>;
    if (rows.length === 0) return [];
    const repoRows = this.db.query('SELECT requirement_id, url FROM requirement_repos').all() as Array<{
      requirement_id: string;
      url: string;
    }>;
    const repos = new Map<string, string[]>();
    for (const row of repoRows) {
      const list = repos.get(row.requirement_id) ?? [];
      list.push(row.url);
      repos.set(row.requirement_id, list);
    }
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      seq: row.seq,
      text: row.text,
      originLevel: row.origin_level === 'user_explicit' ? 'user_explicit' : 'system_inferred',
      ts: row.ts,
      repos: repos.get(row.id) ?? [],
      refinedText: row.refined_text,
      refinedAt: row.refined_at,
    }));
  }

  /** 按单个仓库 URL 查关联需求(INV-2197):避免 GET /api/projects/:id 全库扫描 requirements。 */
  listRequirementsForRepo(url: string): RequirementRecord[] {
    return this.listRequirementsForRepos([url]);
  }

  /** 按合并后的多别名仓库 URL 查关联需求(按 requirement.id 去重)。 */
  listRequirementsForRepos(urls: string[]): RequirementRecord[] {
    const uniq = [...new Set(urls.filter(Boolean))];
    if (uniq.length === 0) return [];
    const placeholders = uniq.map(() => '?').join(', ');
    const rows = this.db.query(
      `SELECT DISTINCT r.id, r.session_id, r.seq, r.text, r.origin_level, r.ts, r.refined_text, r.refined_at
       FROM requirements r
       JOIN requirement_repos rr ON rr.requirement_id = r.id
       WHERE rr.url IN (${placeholders})
       ORDER BY r.session_id, r.seq`,
    ).all(...uniq) as Array<{ id: string; session_id: string; seq: number; text: string; origin_level: string; ts: number | null; refined_text: string | null; refined_at: number | null }>;
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      seq: row.seq,
      text: row.text,
      originLevel: row.origin_level === 'user_explicit' ? 'user_explicit' : 'system_inferred',
      ts: row.ts,
      repos: uniq,
      refinedText: row.refined_text,
      refinedAt: row.refined_at,
    }));
  }

  /** 需求→repo url 列表(纱线图项目归属用)。 */
  requirementRepoUrls(): Map<string, string[]> {
    const rows = this.db.query('SELECT requirement_id, url FROM requirement_repos').all() as Array<{
      requirement_id: string; url: string;
    }>;
    const map = new Map<string, string[]>();
    for (const row of rows) {
      const list = map.get(row.requirement_id) ?? [];
      list.push(row.url);
      map.set(row.requirement_id, list);
    }
    return map;
  }

  /** 会话→work repo url(纱线图的兜底项目归属)。 */
  sessionWorkRepoUrls(): Array<{ sid: string; url: string }> {
    return this.db.query(
      `SELECT session_id AS sid, url FROM session_repos WHERE role = 'work'`,
    ).all() as Array<{ sid: string; url: string }>;
  }

  requirementById(id: string): RequirementRecord | null {
    return this.listRequirements().find((row) => row.id === id) ?? null;
  }

  /** 每 session 的首条需求(显式优先):/api/sessions requirement 字段的数据源。 */
  firstRequirementBySession(): Map<string, RequirementRecord> {
    const map = new Map<string, RequirementRecord>();
    for (const row of this.listRequirements()) {
      if (!map.has(row.sessionId)) {
        // 展示偏好:有精炼用精炼,无则原话(原话永不丢失,refinedText 留档)
        map.set(row.sessionId, row.refinedText
          ? { ...row, text: row.refinedText }
          : row);
      }
    }
    return map;
  }

  /** 项目 → 窗口内需求数(去重,按 span 归因的 repo url 聚合;since=null 表示全量)。 */
  projectRequirementCounts(since: number | null): Map<string, number> {
    const rows = since != null
      ? this.db.query(
        `SELECT rr.url AS url, COUNT(DISTINCT r.id) AS n
         FROM requirement_repos rr
         JOIN requirements r ON r.id = rr.requirement_id
         WHERE COALESCE(r.ts, r.created_at) >= ?
         GROUP BY rr.url`,
      ).all(since) as Array<{ url: string; n: number }>
      : this.db.query(
        `SELECT rr.url AS url, COUNT(DISTINCT r.id) AS n
         FROM requirement_repos rr
         JOIN requirements r ON r.id = rr.requirement_id
         GROUP BY rr.url`,
      ).all() as Array<{ url: string; n: number }>;
    return new Map(rows.map((row) => [row.url, row.n]));
  }

  /** span 内的 touch 行(需求详情的证据窗口)。ordinal 与消息 seq 同空间。 */
  spanTouches(sessionId: string, fromSeq: number, toSeqExclusive: number | null): Array<{    filePath: string;
    toolName: string;
    op: string;
    ts: number | null;
    ordinal: number;
  }> {
    const from = fromSeq * 1000;
    const to = toSeqExclusive == null ? Number.POSITIVE_INFINITY : toSeqExclusive * 1000;
    const rows = toSeqExclusive == null
      ? this.db.query(
        `SELECT file_path, tool_name, op, ts, ordinal FROM session_file_touches
         WHERE session_id = ? AND ordinal >= ? ORDER BY ordinal`,
      ).all(sessionId, from)
      : this.db.query(
        `SELECT file_path, tool_name, op, ts, ordinal FROM session_file_touches
         WHERE session_id = ? AND ordinal >= ? AND ordinal < ? ORDER BY ordinal`,
      ).all(sessionId, from, to);
    return (rows as Array<{ file_path: string; tool_name: string; op: string; ts: number | null; ordinal: number }>).map((row) => ({
      filePath: row.file_path,
      toolName: row.tool_name,
      op: row.op,
      ts: row.ts,
      ordinal: row.ordinal,
    }));
  }

  // ── 计划态实体(v8:PlanFile / 快照 / TodoWrite)──────────────────

  /** plan 文件发现根:session cwd ∪ project root。 */
  sessionCwds(): string[] {
    const rows = this.db.query('SELECT DISTINCT cwd FROM sessions WHERE cwd IS NOT NULL').all() as Array<{ cwd: string }>;
    return rows.map((row) => row.cwd);
  }

  projectRoots(): string[] {
    const rows = this.db.query('SELECT DISTINCT root FROM projects WHERE root IS NOT NULL').all() as Array<{ root: string }>;
    return rows.map((row) => row.root);
  }

  /** 消息层 todo 快照原料(role=tool 且 tool_name 含 todo)。 */
  todoToolRows(): Array<{ sessionId: string; seq: number; ts: number | null; text: string }> {
    return this.db.query(
      `SELECT session_id AS sessionId, seq, timestamp AS ts, text
       FROM session_messages
       WHERE role = 'tool' AND lower(tool_name) LIKE '%todo%' AND text LIKE '{%'
       ORDER BY session_id, seq`,
    ).all() as Array<{ sessionId: string; seq: number; ts: number | null; text: string }>;
  }

  replaceAllTodoSnapshots(rows: TodoSnapshotRecord[]): void {
    this.withTransaction(() => {
      this.db.query('DELETE FROM todo_snapshots').run();
      const stmt = this.db.query(
        `INSERT INTO todo_snapshots (id, session_id, seq, ts, items_json) VALUES (?, ?, ?, ?, ?)`,
      );
      for (const row of rows) stmt.run(row.id, row.sessionId, row.seq, row.ts, JSON.stringify(row.items));
    });
  }

  /** ④ 尾总结候选行(SQL 预筛强前缀,JS 再精判,别全量拉 assistant)。 */
  assistantSummaryRows(): Array<{ sessionId: string; seq: number; ts: number | null; text: string }> {
    const prefixes = ['已完成%', '这一步%', '本轮%', '这一轮%', '下一步%', '总结:%', '总结：%', 'Summary:%'];
    const where = prefixes.map(() => "text LIKE ?").join(' OR ');
    return this.db.query(
      `SELECT session_id AS sessionId, seq, timestamp AS ts, text
       FROM session_messages
       WHERE role = 'assistant' AND length(text) >= 40 AND (${where})
       ORDER BY session_id, seq`,
    ).all(...prefixes) as Array<{ sessionId: string; seq: number; ts: number | null; text: string }>;
  }

  replaceAllProgressNotes(rows: ProgressNoteRecord[]): void {
    this.withTransaction(() => {
      this.db.query('DELETE FROM progress_notes').run();
      const stmt = this.db.query(
        `INSERT INTO progress_notes (id, session_id, seq, ts, text) VALUES (?, ?, ?, ?, ?)`,
      );
      for (const row of rows) stmt.run(row.id, row.sessionId, row.seq, row.ts, row.text);
    });
  }

  progressNotesForSession(sessionId: string): ProgressNoteRecord[] {
    const rows = this.db.query(
      `SELECT id, session_id, seq, ts, text FROM progress_notes WHERE session_id = ? ORDER BY seq`,
    ).all(sessionId) as Array<{ id: string; session_id: string; seq: number; ts: number | null; text: string }>;
    return rows.map((row) => ({ id: row.id, sessionId: row.session_id, seq: row.seq, ts: row.ts, text: row.text }));
  }

  insertHandoff(row: {
    sourceType: string; sourceId: string; mode: string; provider: string | null;
    targetDir: string; packagePath: string; ok: boolean;
  }): void {
    this.db.query(
      `INSERT INTO handoffs (source_type, source_id, mode, provider, target_dir, package_path, ok, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.sourceType, row.sourceId, row.mode, row.provider, row.targetDir, row.packagePath, row.ok ? 1 : 0, Date.now());
  }

  handoffsFor(sourceType: string, sourceId: string): Array<{
    mode: string; provider: string | null; targetDir: string; packagePath: string; ok: boolean; createdAt: number;
    targetSessionId: string | null; linkedAt: number | null;
  }> {
    const rows = this.db.query(
      `SELECT mode, provider, target_dir, package_path, ok, created_at, target_session_id, linked_at
       FROM handoffs WHERE source_type = ? AND source_id = ? ORDER BY created_at DESC LIMIT 10`,
    ).all(sourceType, sourceId) as Array<{
      mode: string; provider: string | null; target_dir: string; package_path: string; ok: number; created_at: number;
      target_session_id: string | null; linked_at: number | null;
    }>;
    return rows.map((row) => ({
      mode: row.mode,
      provider: row.provider,
      targetDir: row.target_dir,
      packagePath: row.package_path,
      ok: row.ok !== 0,
      createdAt: row.created_at,
      targetSessionId: row.target_session_id,
      linkedAt: row.linked_at,
    }));
  }

  // ── 交接回链(INV-1427)──────────────────────────────────────────

  /** 近期待回链的 agent 交付(mode=agent 且 ok):created_at 在 since 之后。 */
  handoffsPendingLink(since: number): Array<{
    id: number; provider: string | null; targetDir: string; createdAt: number;
  }> {
    const rows = this.db.query(
      `SELECT id, provider, target_dir, created_at FROM handoffs
       WHERE mode = 'agent' AND ok = 1 AND target_session_id IS NULL AND created_at >= ?
       ORDER BY created_at`,
    ).all(since) as Array<{ id: number; provider: string | null; target_dir: string; created_at: number }>;
    return rows
      .filter((row) => row.provider != null)
      .map((row) => ({ id: row.id, provider: row.provider!, targetDir: row.target_dir, createdAt: row.created_at }));
  }

  linkHandoffTarget(handoffId: number, sessionId: string): boolean {
    const result = this.db.query(
      'UPDATE handoffs SET target_session_id = ?, linked_at = ? WHERE id = ? AND target_session_id IS NULL',
    ).run(sessionId, Date.now(), handoffId);
    return result.changes > 0;
  }

  // ── 经验卡(INV-485)──────────────────────────────────────────────

  private knowledgeCardRowToRecord(row: {
    id: string; kind: string; problem: string; action: string; preconditions: string | null;
    repo: string | null; scope_paths: string; repo_revision: string | null; version_range: string | null;
    source_refs: string; counterexamples: string; status: string; reviewer: string | null;
    reviewed_at: number | null; expires_at: number | null; created_at: number; updated_at: number;
    source_class: string | null;
  }): KnowledgeCardRecord {
    return {
      id: row.id,
      kind: row.kind as KnowledgeCardRecord['kind'],
      sourceClass: (row.source_class as KnowledgeCardRecord['sourceClass']) ?? null,
      problem: row.problem,
      action: row.action,
      preconditions: row.preconditions,
      repo: row.repo,
      scopePaths: JSON.parse(row.scope_paths || '[]') as string[],
      repoRevision: row.repo_revision,
      versionRange: row.version_range,
      sourceRefs: JSON.parse(row.source_refs || '[]') as KnowledgeCardRecord['sourceRefs'],
      counterexamples: JSON.parse(row.counterexamples || '[]') as KnowledgeCardRecord['counterexamples'],
      status: row.status as KnowledgeCardRecord['status'],
      reviewer: row.reviewer,
      reviewedAt: row.reviewed_at,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private static readonly KNOWLEDGE_CARD_COLUMNS = 'id, kind, problem, action, preconditions, repo, scope_paths, repo_revision, version_range, source_refs, counterexamples, status, source_class, reviewer, reviewed_at, expires_at, created_at, updated_at';

  upsertKnowledgeCard(card: KnowledgeCardRecord): KnowledgeCardRecord {
    const now = Date.now();
    const id = card.id || `kc_${Math.random().toString(36).slice(2, 10)}${now.toString(36)}`;
    this.db.query(
      `INSERT INTO knowledge_cards (id, kind, problem, action, preconditions, repo, scope_paths, repo_revision, version_range, source_refs, counterexamples, status, source_class, reviewer, reviewed_at, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         kind = excluded.kind, problem = excluded.problem, action = excluded.action,
         preconditions = excluded.preconditions, repo = excluded.repo, scope_paths = excluded.scope_paths,
         repo_revision = excluded.repo_revision, version_range = excluded.version_range,
         source_refs = excluded.source_refs, counterexamples = excluded.counterexamples,
         status = excluded.status, source_class = excluded.source_class,
         reviewer = excluded.reviewer, reviewed_at = excluded.reviewed_at,
         expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
    ).run(
      id, card.kind, card.problem, card.action, card.preconditions, card.repo,
      JSON.stringify(card.scopePaths ?? []), card.repoRevision, card.versionRange,
      JSON.stringify(card.sourceRefs ?? []), JSON.stringify(card.counterexamples ?? []),
      card.status, card.sourceClass ?? null, card.reviewer, card.reviewedAt, card.expiresAt, card.createdAt || now, now,
    );
    return this.knowledgeCardById(id)!;
  }

  knowledgeCardById(id: string): KnowledgeCardRecord | null {
    const row = this.db.query(
      `SELECT ${Store.KNOWLEDGE_CARD_COLUMNS} FROM knowledge_cards WHERE id = ?`,
    ).get(id) as Parameters<Store['knowledgeCardRowToRecord']>[0] | undefined;
    return row ? this.knowledgeCardRowToRecord(row) : null;
  }

  /**
   * 查询经验卡。`effective` 视图 = reviewed 且未过期(INV-485 默认返回面);
   * candidate/rejected/expired 只有显式指定才可见,未审核卡绝不混入默认结果。
   * 过期是推导属性:expires_at 已过的 reviewed 卡在 effective 视图中按 expired 排除。
   */
  listKnowledgeCards(filter: {
    view?: 'effective' | 'candidate' | 'reviewed' | 'rejected' | 'all';
    repo?: string;
    q?: string;
    limit?: number;
  } = {}): KnowledgeCardRecord[] {
    const view = filter.view ?? 'effective';
    const now = Date.now();
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (view === 'effective') {
      where.push(`status = 'reviewed' AND (expires_at IS NULL OR expires_at > ?)`);
      params.push(now);
    } else if (view !== 'all') {
      where.push('status = ?');
      params.push(view);
    }
    if (filter.repo) {
      where.push('(repo IS NULL OR repo = ? OR instr(repo, ?) > 0 OR ? LIKE \'%\' || repo || \'%\')');
      params.push(filter.repo, filter.repo, filter.repo);
    }
    if (filter.q) {
      const needle = `%${filter.q}%`;
      where.push('(problem LIKE ? OR action LIKE ? OR preconditions LIKE ? OR version_range LIKE ?)');
      params.push(needle, needle, needle, needle);
    }
    const sql = `SELECT ${Store.KNOWLEDGE_CARD_COLUMNS} FROM knowledge_cards`
      + (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '')
      + ' ORDER BY updated_at DESC LIMIT ?';
    params.push(Math.min(200, Math.max(1, filter.limit ?? 50)));
    const rows = this.db.query(sql).all(...params) as Array<Parameters<Store['knowledgeCardRowToRecord']>[0]>;
    return rows.map((row) => this.knowledgeCardRowToRecord(row));
  }

  /** 人工审核动作:reviewed 需 reviewer;状态与 INV 任务状态完全独立。 */
  updateKnowledgeCardStatus(
    id: string,
    status: KnowledgeCardRecord['status'],
    reviewer: string | null,
  ): KnowledgeCardRecord | null {
    const now = Date.now();
    const result = this.db.query(
      `UPDATE knowledge_cards SET status = ?, reviewer = ?, reviewed_at = ?, updated_at = ? WHERE id = ?`,
    ).run(status, reviewer, status === 'reviewed' ? now : null, now, id);
    if (result.changes === 0) return null;
    return this.knowledgeCardById(id);
  }

  addKnowledgeCardCounterexample(
    id: string,
    entry: { text: string; source?: string },
  ): KnowledgeCardRecord | null {
    const card = this.knowledgeCardById(id);
    if (!card) return null;
    card.counterexamples.push({ text: entry.text, source: entry.source, at: Date.now() });
    this.db.query(
      'UPDATE knowledge_cards SET counterexamples = ?, updated_at = ? WHERE id = ?',
    ).run(JSON.stringify(card.counterexamples), Date.now(), id);
    return this.knowledgeCardById(id);
  }

  /** 统计待审核候选数,供管理面提示(不进默认建议)。 */
  knowledgeCardCounts(): { candidate: number; reviewed: number; rejected: number; expired: number } {
    const rows = this.db.query(
      'SELECT status, expires_at FROM knowledge_cards',
    ).all() as Array<{ status: string; expires_at: number | null }>;
    const counts = { candidate: 0, reviewed: 0, rejected: 0, expired: 0 };
    const now = Date.now();
    for (const row of rows) {
      if (row.status === 'reviewed' && row.expires_at != null && row.expires_at <= now) counts.expired += 1;
      else if (row.status === 'candidate') counts.candidate += 1;
      else if (row.status === 'reviewed') counts.reviewed += 1;
      else if (row.status === 'rejected') counts.rejected += 1;
    }
    return counts;
  }

  // ── 经验图谱节点(INV-2169)──────────────────────────────────────
  // 幂等落库协议:id 是内容指纹(调用方算好传入)。同 id 已 active → unchanged;
  // 同 id 曾存在但 superseded → 复活并接管 active 位;新 id → 当前的 active
  // 同键行标记 superseded(不删除)后插入。断言的证据校验在 experience-graph.ts
  // 的 saveExperienceNode(入库前唯一入口),Store 层信任已校验的入参。

  private static readonly EXPERIENCE_NODE_COLUMNS = 'id, node_kind, repo, path, parent_id, summary, summary_refined, interface, invariants, side_effects, sources, status, superseded_by, created_at, updated_at';

  private experienceNodeRowToRecord(row: {
    id: string; node_kind: string; repo: string; path: string; parent_id: string | null;
    summary: string; summary_refined: string | null; interface: string; invariants: string;
    side_effects: string; sources: string; status: string; superseded_by: string | null;
    created_at: number; updated_at: number;
  }): ExperienceNodeRecord {
    return {
      id: row.id,
      nodeKind: row.node_kind === 'index' ? 'index' : 'leaf',
      repo: row.repo,
      path: row.path,
      parentId: row.parent_id,
      summary: row.summary,
      summaryRefined: row.summary_refined,
      interface: JSON.parse(row.interface) as string[],
      invariants: JSON.parse(row.invariants) as ExperienceNodeRecord['invariants'],
      sideEffects: JSON.parse(row.side_effects) as string[],
      sources: JSON.parse(row.sources) as Record<string, unknown>,
      status: row.status === 'superseded' ? 'superseded' : 'active',
      supersededBy: row.superseded_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  saveExperienceNode(node: Omit<ExperienceNodeRecord, 'createdAt' | 'updatedAt' | 'status' | 'supersededBy'>): ExperienceNodeSaveResult {
    const now = Date.now();
    const existing = this.db.query('SELECT status FROM experience_nodes WHERE id = ?').get(node.id) as { status: string } | undefined;
    if (existing?.status === 'active') return { action: 'unchanged', id: node.id };
    this.withTransaction(() => {
      // 先让位:同自然键(含 repo 维度,INV-2186:跨仓需求各仓一行)的当前
      // active 行标 superseded(superseded 不删除)。必须先让位再激活/插入
      // ——部分唯一索引逐语句生效,顺序反了会撞唯一约束。
      this.db.query(
        `UPDATE experience_nodes SET status = 'superseded', superseded_by = ?, updated_at = ?
         WHERE node_kind = ? AND repo = ? AND path = ? AND status = 'active' AND id != ?`,
      ).run(node.id, now, node.nodeKind, node.repo, node.path, node.id);
      if (existing?.status === 'superseded') {
        // 复活:同 id 的 superseded 行翻回 active(id=内容指纹,内容必相同;
        // summary_refined 等派生列保留)
        this.db.query('UPDATE experience_nodes SET status = \'active\', superseded_by = NULL, parent_id = ?, updated_at = ? WHERE id = ?')
          .run(node.parentId, now, node.id);
      } else {
        this.db.query(
          `INSERT INTO experience_nodes (id, node_kind, repo, path, parent_id, summary, summary_refined, interface, invariants, side_effects, sources, status, superseded_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)`,
        ).run(
          node.id, node.nodeKind, node.repo, node.path, node.parentId, node.summary, node.summaryRefined,
          JSON.stringify(node.interface ?? []), JSON.stringify(node.invariants ?? []),
          JSON.stringify(node.sideEffects ?? []), JSON.stringify(node.sources ?? {}), now, now,
        );
      }
    });
    const wasDisplaced = this.db.query(
      'SELECT id FROM experience_nodes WHERE superseded_by = ? AND id != ?',
    ).get(node.id, node.id) as { id: string } | undefined;
    if (existing?.status === 'superseded') return { action: 'resurrected', id: node.id };
    return { action: wasDisplaced ? 'superseded' : 'created', id: node.id };
  }

  listExperienceNodes(filter: {
    repo?: string;
    nodeKind?: 'leaf' | 'index';
    includeSuperseded?: boolean;
    limit?: number;
  } = {}): ExperienceNodeRecord[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (!filter.includeSuperseded) where.push(`status = 'active'`);
    if (filter.repo) {
      where.push('repo = ?');
      params.push(filter.repo);
    }
    if (filter.nodeKind) {
      where.push('node_kind = ?');
      params.push(filter.nodeKind);
    }
    const sql = `SELECT ${Store.EXPERIENCE_NODE_COLUMNS} FROM experience_nodes`
      + (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '')
      + ' ORDER BY updated_at DESC LIMIT ?';
    params.push(Math.min(200, Math.max(1, filter.limit ?? 50)));
    const rows = this.db.query(sql).all(...params) as Parameters<Store['experienceNodeRowToRecord']>[0][];
    return rows.map((row) => this.experienceNodeRowToRecord(row));
  }

  experienceNodeById(id: string): ExperienceNodeRecord | null {
    const row = this.db.query(`SELECT ${Store.EXPERIENCE_NODE_COLUMNS} FROM experience_nodes WHERE id = ?`)
      .get(id) as Parameters<Store['experienceNodeRowToRecord']>[0] | undefined;
    return row ? this.experienceNodeRowToRecord(row) : null;
  }

  /** LLM 精炼落库(''=已尝试无精炼,null 由 SQL 置 NULL 表示未尝试→重试)。 */
  setExperienceSummaryRefined(id: string, text: string): boolean {
    const result = this.db.query('UPDATE experience_nodes SET summary_refined = ?, updated_at = ? WHERE id = ?')
      .run(text, Date.now(), id);
    return result.changes > 0;
  }

  todoSnapshotsForSession(sessionId: string): TodoSnapshotRecord[] {
    const rows = this.db.query(
      `SELECT id, session_id, seq, ts, items_json FROM todo_snapshots
       WHERE session_id = ? ORDER BY seq`,
    ).all(sessionId) as Array<{ id: string; session_id: string; seq: number; ts: number | null; items_json: string }>;
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      seq: row.seq,
      ts: row.ts,
      items: JSON.parse(row.items_json) as TodoSnapshotRecord['items'],
    }));
  }

  listPlanFiles(): PlanFileRecord[] {
    const rows = this.db.query(
      `SELECT id, path, kind, title, goal, current_phase, repo, first_seen_at, last_seen_at,
              missing_since, last_snapshot_id, last_snapshot_mtime_ms, last_snapshot_hash
       FROM plan_files`,
    ).all() as Array<{
      id: string; path: string; kind: string; title: string | null; goal: string | null;
      current_phase: string | null; repo: string | null; first_seen_at: number; last_seen_at: number;
      missing_since: number | null; last_snapshot_id: string | null;
      last_snapshot_mtime_ms: number | null; last_snapshot_hash: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      path: row.path,
      kind: row.kind,
      title: row.title,
      goal: row.goal,
      currentPhase: row.current_phase,
      repo: row.repo,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
      missingSince: row.missing_since,
      lastSnapshotId: row.last_snapshot_id,
      lastSnapshotMtimeMs: row.last_snapshot_mtime_ms,
      lastSnapshotHash: row.last_snapshot_hash,
    }));
  }

  /**
   * 窗口内计划文件摘要(单次联查最新快照与快照计数,消除 /api/planfiles 的 2×N+1 查询,INV-2208)。
   * filter.repo(仓库短名)/filter.kind 先于 limit 生效,total 按筛选后计;byRepo/byKind 按整个
   * 时间窗口算,不受 limit 影响,且互不吃对方的选择(INV-2320)。
   */
  listPlanFilesSummary(
    since: number,
    limit: number | null = 300,
    filter: { repo?: string | null; kind?: string | null } = {},
  ): {
    total: number;
    byRepo: Array<{ name: string; count: number }>;
    byKind: Array<{ name: string; count: number }>;
    plans: Array<PlanFileRecord & {
      repoName: string;
      activeAt: number;
      checkboxChecked: number;
      checkboxTotal: number;
      snapshotCount: number;
    }>;
  } {
    const repoFilter = filter.repo?.trim() || null;
    const kindFilter = filter.kind?.trim() || null;
    // 窗口内 (repo, kind) 分布:一次分组查询同时给出筛选后的 total 与两份 facet
    const facetRows = this.db.query(
      `SELECT p.repo, p.kind, COUNT(*) AS n
       FROM plan_files p
       LEFT JOIN plan_snapshots s ON s.id = p.last_snapshot_id
       WHERE COALESCE(p.last_snapshot_mtime_ms, s.mtime_ms, p.last_seen_at) >= ?
       GROUP BY p.repo, p.kind`,
    ).all(since) as Array<{ repo: string | null; kind: string; n: number }>;
    const repoCounts = new Map<string, number>();
    const kindCounts = new Map<string, number>();
    const repoUrls: string[] = [];
    let matchNoRepo = false;
    let total = 0;
    for (const row of facetRows) {
      const name = planRepoNameOf(row.repo);
      const repoHit = !repoFilter || name === repoFilter;
      const kindHit = !kindFilter || row.kind === kindFilter;
      if (repoHit) kindCounts.set(row.kind, (kindCounts.get(row.kind) ?? 0) + row.n);
      if (kindHit) repoCounts.set(name, (repoCounts.get(name) ?? 0) + row.n);
      if (!repoHit || !kindHit) continue;
      total += row.n;
      if (row.repo) repoUrls.push(row.repo);
      else matchNoRepo = true;
    }
    const where = ['COALESCE(p.last_snapshot_mtime_ms, s.mtime_ms, p.last_seen_at) >= ?'];
    const args: Array<string | number> = [since];
    if (kindFilter) {
      where.push('p.kind = ?');
      args.push(kindFilter);
    }
    if (repoFilter) {
      const hits: string[] = [];
      if (matchNoRepo) hits.push(`p.repo IS NULL OR p.repo = ''`);
      if (repoUrls.length > 0) {
        hits.push(`p.repo IN (${repoUrls.map(() => '?').join(', ')})`);
        args.push(...repoUrls);
      }
      where.push(hits.length > 0 ? `(${hits.join(' OR ')})` : '0 = 1');
    }
    const baseSql = `
      WITH snap_counts AS (
        SELECT plan_file_id, COUNT(*) AS cnt FROM plan_snapshots GROUP BY plan_file_id
      )
      SELECT p.id, p.path, p.kind, p.title, p.goal, p.current_phase, p.repo,
             p.first_seen_at, p.last_seen_at, p.missing_since,
             p.last_snapshot_id, p.last_snapshot_mtime_ms, p.last_snapshot_hash,
             COALESCE(p.last_snapshot_mtime_ms, s.mtime_ms, p.last_seen_at) AS active_at,
             COALESCE(s.checkbox_checked, 0) AS checkbox_checked,
             COALESCE(s.checkbox_total, 0) AS checkbox_total,
             COALESCE(sc.cnt, 0) AS snapshot_count
      FROM plan_files p
      LEFT JOIN plan_snapshots s ON s.id = p.last_snapshot_id
      LEFT JOIN snap_counts sc ON sc.plan_file_id = p.id
      WHERE ${where.join(' AND ')}
      ORDER BY active_at DESC`;
    const rows = (limit != null && limit > 0
      ? this.db.query(`${baseSql} LIMIT ?`).all(...args, limit)
      : this.db.query(baseSql).all(...args)) as Array<{
      id: string; path: string; kind: string; title: string | null; goal: string | null;
      current_phase: string | null; repo: string | null; first_seen_at: number; last_seen_at: number;
      missing_since: number | null; last_snapshot_id: string | null;
      last_snapshot_mtime_ms: number | null; last_snapshot_hash: string | null;
      active_at: number; checkbox_checked: number; checkbox_total: number; snapshot_count: number;
    }>;
    const sortDesc = (a: [string, number], b: [string, number]) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]));
    return {
      total,
      byRepo: [...repoCounts.entries()].sort(sortDesc).map(([name, count]) => ({ name, count })),
      byKind: [...kindCounts.entries()].sort(sortDesc).map(([name, count]) => ({ name, count })),
      plans: rows.map((row) => ({
        id: row.id,
        path: row.path,
        kind: row.kind,
        title: row.title,
        goal: row.goal,
        currentPhase: row.current_phase,
        repo: row.repo,
        repoName: planRepoNameOf(row.repo),
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
        missingSince: row.missing_since,
        lastSnapshotId: row.last_snapshot_id,
        lastSnapshotMtimeMs: row.last_snapshot_mtime_ms,
        lastSnapshotHash: row.last_snapshot_hash,
        activeAt: row.active_at,
        checkboxChecked: row.checkbox_checked,
        checkboxTotal: row.checkbox_total,
        snapshotCount: row.snapshot_count,
      })),
    };
  }

  /** upsert 文件行 + 捕获快照(确定性 id,同内容重捕幂等)。 */
  upsertPlanFileWithSnapshot(row: {
    id: string; path: string; kind: string; title: string | null; goal: string | null;
    currentPhase: string | null; repo: string | null; mtimeMs: number; rawHash: string;
    sections: PlanSection[]; checkboxChecked: number; checkboxTotal: number;
    commitSha: string | null; now: number;
  }): void {
    const snapshotId = `${row.id}:${row.rawHash.slice(0, 12)}`;
    this.withTransaction(() => {
      this.db.query(
        `INSERT INTO plan_files (id, path, kind, title, goal, current_phase, repo,
           first_seen_at, last_seen_at, missing_since, last_snapshot_id, last_snapshot_mtime_ms, last_snapshot_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           kind = excluded.kind,
           title = COALESCE(excluded.title, plan_files.title),
           goal = excluded.goal,
           current_phase = excluded.current_phase,
           repo = excluded.repo,
           last_seen_at = excluded.last_seen_at,
           missing_since = NULL,
           last_snapshot_id = excluded.last_snapshot_id,
           last_snapshot_mtime_ms = excluded.last_snapshot_mtime_ms,
           last_snapshot_hash = excluded.last_snapshot_hash`,
      ).run(row.id, row.path, row.kind, row.title, row.goal, row.currentPhase, row.repo,
        row.now, row.now, snapshotId, row.mtimeMs, row.rawHash);
      this.db.query(
        `INSERT INTO plan_snapshots (id, plan_file_id, raw_hash, mtime_ms, commit_sha,
           sections_json, checkbox_checked, checkbox_total, current_phase, captured_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      ).run(snapshotId, row.id, row.rawHash, row.mtimeMs, row.commitSha,
        JSON.stringify(row.sections), row.checkboxChecked, row.checkboxTotal, row.currentPhase, row.now);
    });
  }

  touchPlanFile(id: string, now: number): void {
    this.db.query(
      'UPDATE plan_files SET last_seen_at = ?, missing_since = NULL WHERE id = ?',
    ).run(now, id);
  }

  markPlanFileMissing(id: string, since: number): void {
    this.db.query('UPDATE plan_files SET missing_since = ? WHERE id = ?').run(since, id);
  }

  planSnapshots(planFileId: string, limit = 60): PlanSnapshotRecord[] {
    const rows = this.db.query(
      `SELECT id, plan_file_id, raw_hash, mtime_ms, commit_sha, sections_json,
              checkbox_checked, checkbox_total, current_phase, captured_at
       FROM plan_snapshots WHERE plan_file_id = ?
       ORDER BY captured_at DESC LIMIT ?`,
    ).all(planFileId, limit) as Array<{
      id: string; plan_file_id: string; raw_hash: string; mtime_ms: number; commit_sha: string | null;
      sections_json: string; checkbox_checked: number; checkbox_total: number;
      current_phase: string | null; captured_at: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      planFileId: row.plan_file_id,
      rawHash: row.raw_hash,
      mtimeMs: row.mtime_ms,
      commitSha: row.commit_sha,
      sections: JSON.parse(row.sections_json) as PlanSection[],
      checkboxChecked: row.checkbox_checked,
      checkboxTotal: row.checkbox_total,
      currentPhase: row.current_phase,
      capturedAt: row.captured_at,
    }));
  }

  planSnapshotCount(planFileId: string): number {
    return (this.db.query('SELECT COUNT(*) AS n FROM plan_snapshots WHERE plan_file_id = ?').get(planFileId) as { n: number }).n;
  }

  /** 归因桥:碰过该文件的 session(PlanFile ← file_touches → session)。 */
  sessionsTouchingPath(path: string): Array<{ id: string; provider: string; title: string | null; updatedAt: number }> {
    const rows = this.db.query(
      `SELECT DISTINCT s.id, s.provider, s.title, s.updated_at
       FROM session_file_touches t JOIN sessions s ON s.id = t.session_id
       WHERE t.file_path = ?
       ORDER BY s.updated_at DESC`,
    ).all(path) as Array<{ id: string; provider: string; title: string | null; updated_at: number }>;
    return rows.map((row) => ({ id: row.id, provider: row.provider, title: row.title, updatedAt: row.updated_at }));
  }

  // ── 跨实体关联(计划↔对话↔需求↔项目↔commit 的导航层)──────────

  planFilesByPaths(paths: string[]): PlanFileRecord[] {
    const uniq = [...new Set(paths.filter(Boolean))];
    if (uniq.length === 0) return [];
    const out: PlanFileRecord[] = [];
    for (let i = 0; i < uniq.length; i += 400) {
      const chunk = uniq.slice(i, i + 400);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db.query(
        `SELECT id, path, kind, title, goal, current_phase, repo, first_seen_at, last_seen_at,
                missing_since, last_snapshot_id, last_snapshot_mtime_ms, last_snapshot_hash
         FROM plan_files WHERE path IN (${placeholders})`,
      ).all(...chunk) as Array<{
        id: string; path: string; kind: string; title: string | null; goal: string | null;
        current_phase: string | null; repo: string | null; first_seen_at: number; last_seen_at: number;
        missing_since: number | null; last_snapshot_id: string | null;
        last_snapshot_mtime_ms: number | null; last_snapshot_hash: string | null;
      }>;
      for (const row of rows) {
        out.push({
          id: row.id, path: row.path, kind: row.kind, title: row.title, goal: row.goal,
          currentPhase: row.current_phase, repo: row.repo, firstSeenAt: row.first_seen_at,
          lastSeenAt: row.last_seen_at, missingSince: row.missing_since,
          lastSnapshotId: row.last_snapshot_id, lastSnapshotMtimeMs: row.last_snapshot_mtime_ms,
          lastSnapshotHash: row.last_snapshot_hash,
        });
      }
    }
    return out;
  }

  /** session 碰过的计划文件(session → plan 导航)。 */
  planFilesForSession(sessionId: string): PlanFileRecord[] {
    const rows = this.db.query(
      'SELECT DISTINCT file_path FROM session_file_touches WHERE session_id = ?',
    ).all(sessionId) as Array<{ file_path: string }>;
    return this.planFilesByPaths(rows.map((row) => row.file_path));
  }

  /** 需求 span 内触碰的计划文件(requirement → plan;span 语义同需求详情)。 */
  planFilesForRequirement(sessionId: string, fromSeq: number, toSeqExclusive: number | null): PlanFileRecord[] {
    return this.planFilesByPaths(this.spanTouches(sessionId, fromSeq, toSeqExclusive).map((touch) => touch.filePath));
  }

  /** 项目下的计划文件(project → plan;repo url 对齐 projects 身份)。 */
  planFilesForRepo(repoUrl: string): PlanFileRecord[] {
    return this.planFilesForRepos([repoUrl]);
  }

  /** 多别名合并项目的计划文件列表(直查 SQL,避免全表扫描 13k 行,INV-2208)。 */
  planFilesForRepos(repoUrls: string[]): PlanFileRecord[] {
    const uniq = [...new Set(repoUrls.filter(Boolean))];
    if (uniq.length === 0) return [];
    const placeholders = uniq.map(() => '?').join(', ');
    const rows = this.db.query(
      `SELECT id, path, kind, title, goal, current_phase, repo, first_seen_at, last_seen_at,
              missing_since, last_snapshot_id, last_snapshot_mtime_ms, last_snapshot_hash
       FROM plan_files WHERE repo IN (${placeholders})
       ORDER BY last_seen_at DESC`,
    ).all(...uniq) as Array<{
      id: string; path: string; kind: string; title: string | null; goal: string | null;
      current_phase: string | null; repo: string | null; first_seen_at: number; last_seen_at: number;
      missing_since: number | null; last_snapshot_id: string | null;
      last_snapshot_mtime_ms: number | null; last_snapshot_hash: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      path: row.path,
      kind: row.kind,
      title: row.title,
      goal: row.goal,
      currentPhase: row.current_phase,
      repo: row.repo,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
      missingSince: row.missing_since,
      lastSnapshotId: row.last_snapshot_id,
      lastSnapshotMtimeMs: row.last_snapshot_mtime_ms,
      lastSnapshotHash: row.last_snapshot_hash,
    }));
  }

  /** 计划文件关联的需求(plan → requirement:触碰 session 的全部需求,不只首条)。 */
  requirementsForPath(path: string): Array<RequirementRecord & { provider: string; updatedAt: number }> {
    const rows = this.db.query(
      `SELECT r.id, r.session_id, r.seq, r.text, r.origin_level, r.ts,
              s.provider, s.updated_at
       FROM requirements r
       JOIN sessions s ON s.id = r.session_id
       WHERE r.session_id IN (SELECT DISTINCT session_id FROM session_file_touches WHERE file_path = ?)
       ORDER BY s.updated_at DESC, r.seq`,
    ).all(path) as Array<{
      id: string; session_id: string; seq: number; text: string; origin_level: string;
      ts: number | null; provider: string; updated_at: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      seq: row.seq,
      text: row.text,
      originLevel: row.origin_level === 'user_explicit' ? 'user_explicit' : 'system_inferred',
      ts: row.ts,
      repos: [],
      provider: row.provider,
      updatedAt: row.updated_at,
    }));
  }

  /** 计划文件关联的 commit(plan → commit:触碰 session 的归因 commit,按 sha 去重)。 */
  commitsForPath(path: string): SessionCommit[] {
    const rows = this.db.query(
      `SELECT c.session_id, c.repo, c.sha, c.kind, c.ts, c.summary, c.file_overlap, c.pushed
       FROM session_commits c
       WHERE c.session_id IN (SELECT DISTINCT session_id FROM session_file_touches WHERE file_path = ?)
       ORDER BY c.ts DESC`,
    ).all(path) as Array<{
      session_id: string; repo: string; sha: string; kind: string; ts: number | null;
      summary: string | null; file_overlap: number; pushed: number; evidence: string | null;
    }>;
    const seen = new Set<string>();
    const commits: SessionCommit[] = [];
    for (const row of rows) {
      if (seen.has(row.sha)) continue;
      seen.add(row.sha);
      commits.push({
        sessionId: row.session_id,
        repo: row.repo,
        sha: row.sha,
        kind: row.kind === 'declared' || row.kind === 'witnessed' ? row.kind : 'candidate',
        ts: row.ts,
        summary: row.summary ?? '',
        fileOverlap: !!row.file_overlap,
        pushed: row.pushed !== 0,
        evidence: commitEvidenceOf(row),
      });
    }
    return commits;
  }

  /** repo url → 项目实体(跨页跳转要 project id)。 */
  projectByRepo(repoUrl: string): { id: string; name: string } | null {
    const row = this.db.query('SELECT id, name FROM projects WHERE url = ? LIMIT 1').get(repoUrl) as
      | { id: string; name: string }
      | null;
    return row ?? null;
  }

  upsertSessionTouches(rows: SessionFileTouch[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.query(
      `INSERT INTO session_file_touches (id, session_id, provider, file_path, tool_name, op, ts, ordinal)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         file_path = excluded.file_path,
         tool_name = excluded.tool_name,
         op = excluded.op,
         ts = excluded.ts,
         ordinal = excluded.ordinal`,
    );
    this.withTransaction(() => {
      for (const row of rows) {
        stmt.run(row.id, row.sessionId, row.provider, row.filePath, row.toolName, row.op, row.ts, row.ordinal);
      }
    });
  }

  deleteSessionTouches(sessionId: string): void {
    this.db.query('DELETE FROM session_file_touches WHERE session_id = ?').run(sessionId);
  }

  /** 一个 session 的文件 touch 时间线(按 ordinal 排序,即源文件出现顺序)。 */
  listSessionTouches(sessionId: string): SessionFileTouch[] {
    const rows = this.db.query(
      `SELECT id, session_id, provider, file_path, tool_name, op, ts, ordinal
       FROM session_file_touches WHERE session_id = ? ORDER BY ordinal`,
    ).all(sessionId) as Array<{
      id: string;
      session_id: string;
      provider: string;
      file_path: string;
      tool_name: string;
      op: string;
      ts: number | null;
      ordinal: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      provider: row.provider,
      filePath: row.file_path,
      toolName: row.tool_name,
      op: row.op,
      ts: row.ts,
      ordinal: row.ordinal,
    }));
  }

  /**
   * 文件 → 碰过它的 session 列表(fileHistory)。精确匹配 ∪ 后缀匹配
   * (用户可能传相对路径),按最近触碰倒排。
   */fileTouchSessions(path: string, limit = 50): FileTouchSession[] {
    const p = path.trim();
    if (!p) return [];
    const suffix = `%${p.replace(/[\\%_]/g, (ch) => `\\${ch}`)}`;
    const rows = this.db.query(
      `SELECT t.session_id AS sessionId,
              MAX(t.ts) AS lastTs,
              COUNT(*) AS touches,
              GROUP_CONCAT(DISTINCT t.op) AS ops
       FROM session_file_touches t
       WHERE t.file_path = ? OR t.file_path LIKE ? ESCAPE '\\'
       GROUP BY t.session_id
       ORDER BY lastTs DESC
       LIMIT ?`,
    ).all(p, suffix, limit) as Array<{
      sessionId: string;
      lastTs: number | null;
      touches: number;
      ops: string | null;
    }>;
    return rows.map((row) => {
      const session = this.getSession(row.sessionId);
      return {
        sessionId: row.sessionId,
        provider: session?.provider ?? 'unknown',
        title: session?.title ?? null,
        lastTs: row.lastTs,
        touches: row.touches,
        ops: (row.ops ?? '').split(',').filter(Boolean).sort(),
      };
    });
  }

  /** 某 repo 根目录下的全部 touch(归因时换算成 repo 相对路径)。 */
  listTouchesUnderRoot(root: string): Array<{ sessionId: string; filePath: string }> {
    const prefix = root.endsWith('/') ? root : `${root}/`;
    return this.db.query(
      `SELECT session_id AS sessionId, file_path AS filePath
       FROM session_file_touches
       WHERE file_path LIKE ? ESCAPE '\\'`,
    ).all(`${prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`) as Array<{ sessionId: string; filePath: string }>;
  }

  /** 有任何 touch 数据的 session 集合(commit 归因的分档依据)。 */
  listTouchedSessionIds(): Set<string> {
    const rows = this.db.query('SELECT DISTINCT session_id FROM session_file_touches').all() as Array<{ session_id: string }>;
    return new Set(rows.map((row) => row.session_id));
  }

  upsertSessionCommits(rows: SessionCommit[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.query(
      `INSERT INTO session_commits (session_id, repo, sha, kind, ts, summary, file_overlap, pushed, evidence)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, sha) DO UPDATE SET
         repo = excluded.repo,
         kind = excluded.kind,
         ts = excluded.ts,
         summary = excluded.summary,
         file_overlap = excluded.file_overlap,
         pushed = excluded.pushed,
         evidence = excluded.evidence`,
    );
    this.withTransaction(() => {
      for (const row of rows) {
        // pushed 未知(null)按已推送存(1),维持渲染链接的旧行为
        stmt.run(
          row.sessionId, row.repo, row.sha, row.kind, row.ts, row.summary, row.fileOverlap ? 1 : 0,
          row.pushed === false ? 0 : 1, row.evidence ?? null,
        );
      }
    });
  }

  /** 重算前清掉指定 session 的旧归因(分块避免超长 IN)。 */
  deleteSessionCommitsFor(sessionIds: string[]): void {
    for (let i = 0; i < sessionIds.length; i += 500) {
      const chunk = sessionIds.slice(i, i + 500);
      this.db.query(
        `DELETE FROM session_commits WHERE session_id IN (${chunk.map(() => '?').join(',')})`,
      ).run(...chunk);
    }
  }

  /**
   * 已落表的 declared / witnessed 行(session, sha):窗口外目击补落据此判断哪些目击
   * 还没落地(INV-3297)。declared 也算已落地——补落写的是 witnessed,不能把更高档的
   * 声明覆盖掉;candidate 不算,补落会把它们升到 witnessed。
   */
  listNonCandidateSessionCommitShas(): Array<{ sessionId: string; sha: string }> {
    return this.db.query("SELECT session_id AS sessionId, sha FROM session_commits WHERE kind <> 'candidate'")
      .all() as Array<{ sessionId: string; sha: string }>;
  }

  listSessionCommits(sessionId?: string): SessionCommit[] {
    const rows = sessionId
      ? this.db.query(
          `SELECT session_id, repo, sha, kind, ts, summary, file_overlap, pushed, evidence
           FROM session_commits WHERE session_id = ? ORDER BY ts`,
        ).all(sessionId)
      : this.db.query(
          `SELECT session_id, repo, sha, kind, ts, summary, file_overlap, pushed, evidence
           FROM session_commits ORDER BY ts`,
        ).all();
    return (rows as Array<{
      session_id: string;
      repo: string;
      sha: string;
      kind: string;
      ts: number | null;
      summary: string | null;
      file_overlap: number;
      pushed: number;
      evidence: string | null;
    }>).map(sessionCommitFromRow);
  }

  /** commit → 关联 session 反查(支持短 sha 前缀)。 */
  sessionsForCommit(sha: string): SessionCommit[] {
    const rows = this.db.query(
      `SELECT session_id, repo, sha, kind, ts, summary, file_overlap, pushed, evidence
       FROM session_commits WHERE sha = ? OR sha LIKE ? ORDER BY ts`,
    ).all(sha, `${sha}%`) as Array<{
      session_id: string;
      repo: string;
      sha: string;
      kind: string;
      ts: number | null;
      summary: string | null;
      file_overlap: number;
      pushed: number;
      evidence: string | null;
    }>;
    return rows.map(sessionCommitFromRow);
  }

  getSessionIndexState(path: string): SessionIndexState | null {
    const row = this.db.query(
      'SELECT path, mtime_ms, size, parsed_bytes, lines, parser_version FROM session_index_state WHERE path = ?',
    ).get(path) as {
      path: string;
      mtime_ms: number;
      size: number;
      parsed_bytes: number;
      lines: number;
      parser_version: number;
    } | null;
    if (!row) return null;
    return {
      path: row.path,
      mtimeMs: row.mtime_ms,
      size: row.size,
      parsedBytes: row.parsed_bytes,
      lines: row.lines,
      parserVersion: row.parser_version,
    };
  }

  upsertSessionIndexState(state: SessionIndexState): void {
    this.db.query(
      `INSERT INTO session_index_state (path, mtime_ms, size, parsed_bytes, lines, parser_version)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         mtime_ms = excluded.mtime_ms,
         size = excluded.size,
         parsed_bytes = excluded.parsed_bytes,
         lines = excluded.lines,
         parser_version = excluded.parser_version`,
    ).run(state.path, state.mtimeMs, state.size, state.parsedBytes, state.lines, state.parserVersion);
  }

  /**
   * 内容级搜索：trigram FTS5 命中按 session 聚合（count + 最佳片段）。
   * trigram 最少 3 个字符，更短的查询回退 LIKE 子串扫描。
   * snippet 里用 \u0001/\u0002 包住命中词，由展示层转高亮标签。
   */
  searchSessionMessages(query: string, limit = 80): SessionMessageHit[] {
    const plan = planMessageQuery(query);
    if (plan.terms.length === 0) return [];
    // Every term is required (INV-899, message-query.ts): long terms through FTS,
    // short ones as LIKE in the same statement; all-short queries are LIKE only.
    if (plan.match == null) return this.searchSessionMessagesLike(plan.likes, plan.terms, limit);
    const shortTerms = plan.likes.length > 0 ? ` AND ${likeClauses('m.text', plan.likes.length)}` : '';
    try {
      const rows = this.db.query(
        `SELECT m.session_id AS sessionId,
                snippet(session_messages_fts, 0, char(1), char(2), '…', 24) AS snippet,
                bm25(session_messages_fts) AS rank
         FROM session_messages_fts
         JOIN session_messages m ON m.rowid = session_messages_fts.rowid
         WHERE session_messages_fts MATCH ?${shortTerms}
         ORDER BY rank
         LIMIT ?`,
      ).all(plan.match, ...plan.likes, limit) as Array<{ sessionId: string; snippet: string; rank: number }>;
      return aggregateMessageHits(rows.map((row) => ({ sessionId: row.sessionId, snippet: row.snippet })));
    } catch (error) {
      // 只有 FTS 拒绝查询本身才兜底到 LIKE;库锁/损坏等错误照常抛出(INV-904)
      if (!isFtsQueryError(error)) throw error;
      return this.searchSessionMessagesLike(likeAllTerms(plan), plan.terms, limit);
    }
  }

  private searchSessionMessagesLike(patterns: string[], terms: string[], limit: number): SessionMessageHit[] {
    const rows = this.db.query(
      `SELECT session_id AS sessionId, text
       FROM session_messages m
       WHERE ${searchableRowSql('m')} AND ${likeClauses('m.text', patterns.length)}
       ORDER BY timestamp DESC
       LIMIT ?`,
    ).all(...patterns, limit) as Array<{ sessionId: string; text: string | null }>;
    return aggregateMessageHits(rows.map((row) => ({ sessionId: row.sessionId, snippet: likeSnippet(row.text ?? '', terms) })));
  }

  // ── Agent 记忆(INV-3747) ──────────────────────────────────────────
  // 发现、解析与水位在 agent-memory.ts;这里只管存取。记忆恒为 agent 自报:
  // 隐藏/墓碑会话关联的条目由读取面(同文件)过滤,不在这里删行。

  private agentMemoryRowToRecord(row: AgentMemoryRow): AgentMemoryRecord {
    return {
      id: row.id,
      provider: row.provider as AgentMemoryProvider,
      path: row.path,
      contentHash: row.content_hash,
      originNativeId: row.origin_native_id,
      originSession: row.origin_session,
      repo: row.repo,
      title: row.title,
      description: row.description,
      sections: parseJsonArray<AgentMemorySection>(row.sections),
      cwd: row.cwd,
      gitBranch: row.git_branch,
      rolloutPath: row.rollout_path,
      name: row.name,
      nodeType: row.node_type,
      type: row.type,
      updatedAt: row.updated_at,
      mtime: row.mtime,
      size: row.size,
      firstSeenAt: row.first_seen_at,
    };
  }

  /** 按 path 幂等落库;first_seen_at 不被重写刷新(水位与去重由调用方按 content_hash 判定)。 */
  upsertAgentMemories(rows: AgentMemoryRecord[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.query(
      `INSERT INTO agent_memories (
        id, provider, path, content_hash, origin_native_id, origin_session, repo, title, description,
        sections, cwd, git_branch, rollout_path, name, node_type, type, updated_at, mtime, size,
        first_seen_at, search_text
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        content_hash = excluded.content_hash,
        origin_native_id = excluded.origin_native_id,
        origin_session = excluded.origin_session,
        repo = excluded.repo,
        title = excluded.title,
        description = excluded.description,
        sections = excluded.sections,
        cwd = excluded.cwd,
        git_branch = excluded.git_branch,
        rollout_path = excluded.rollout_path,
        name = excluded.name,
        node_type = excluded.node_type,
        type = excluded.type,
        updated_at = excluded.updated_at,
        mtime = excluded.mtime,
        size = excluded.size`,
    );
    this.withTransaction(() => {
      for (const r of rows) {
        stmt.run(
          r.id, r.provider, r.path, r.contentHash, r.originNativeId, r.originSession, r.repo, r.title, r.description,
          JSON.stringify(r.sections), r.cwd, r.gitBranch, r.rolloutPath, r.name, r.nodeType, r.type, r.updatedAt,
          r.mtime, r.size, r.firstSeenAt, agentMemorySearchText(r),
        );
      }
    });
  }

  deleteAgentMemories(paths: string[]): number {
    if (paths.length === 0) return 0;
    // AFTER DELETE 触发器会同步 agent_memories_fts。StatementResult.changes 在 Bun 1.4.2 里
    // 把触发器的影子表写入也计入(删 1 行报 7),1.4.4 不计;按 RETURNING 的行数计数,不依赖这个差异。
    const stmt = this.db.query('DELETE FROM agent_memories WHERE path = ? RETURNING 1');
    let removed = 0;
    this.withTransaction(() => {
      for (const path of paths) removed += stmt.all(path).length;
    });
    return removed;
  }

  agentMemoryByPath(path: string): AgentMemoryRecord | null {
    const row = this.db.query('SELECT * FROM agent_memories WHERE path = ?').get(path) as AgentMemoryRow | null;
    return row ? this.agentMemoryRowToRecord(row) : null;
  }

  agentMemoryById(id: string): AgentMemoryRecord | null {
    const row = this.db.query('SELECT * FROM agent_memories WHERE id = ?').get(id) as AgentMemoryRow | null;
    return row ? this.agentMemoryRowToRecord(row) : null;
  }

  /** id 或文件路径都行(CLI / MCP 的入参约定)。 */
  agentMemoryByIdOrPath(idOrPath: string): AgentMemoryRecord | null {
    return this.agentMemoryById(idOrPath) ?? this.agentMemoryByPath(idOrPath);
  }

  listAgentMemories(): AgentMemoryRecord[] {
    return (this.db.query('SELECT * FROM agent_memories ORDER BY updated_at DESC, path').all() as AgentMemoryRow[])
      .map((row) => this.agentMemoryRowToRecord(row));
  }

  countAgentMemories(): number {
    return (this.db.query('SELECT count(*) AS n FROM agent_memories').get() as { n: number }).n;
  }

  /**
   * 记忆正文检索:与 searchSessionMessages 同一套查询规划(≥3 字符走 FTS trigram,
   * 更短的词 LIKE,同一语句里全部必含;全是短词时纯 LIKE)。隐藏/墓碑过滤在
   * agent-memory.ts(要联 session_user_meta),这里只按相关度返回,调用方多取再滤。
   */
  searchAgentMemories(query: string, limit = 30): Array<AgentMemoryRecord & { snippet: string }> {
    const plan = planMessageQuery(query);
    if (plan.terms.length === 0) return [];
    if (plan.match == null) return this.searchAgentMemoriesLike(plan.likes, plan.terms, limit);
    const shortTerms = plan.likes.length > 0 ? ` AND ${likeClauses('m.search_text', plan.likes.length)}` : '';
    try {
      const rows = this.db.query(
        `SELECT m.*,
                snippet(agent_memories_fts, 0, char(1), char(2), '…', 24) AS snippet,
                bm25(agent_memories_fts) AS rank
         FROM agent_memories_fts
         JOIN agent_memories m ON m.rowid = agent_memories_fts.rowid
         WHERE agent_memories_fts MATCH ?${shortTerms}
         ORDER BY rank
         LIMIT ?`,
      ).all(plan.match, ...plan.likes, limit) as Array<AgentMemoryRow & { snippet: string; rank: number }>;
      return rows.map((row) => ({ ...this.agentMemoryRowToRecord(row), snippet: row.snippet }));
    } catch (error) {
      // 只有 FTS 拒绝查询本身才兜底到 LIKE;库锁/损坏等错误照常抛出(INV-904)
      if (!isFtsQueryError(error)) throw error;
      return this.searchAgentMemoriesLike(likeAllTerms(plan), plan.terms, limit);
    }
  }

  private searchAgentMemoriesLike(patterns: string[], terms: string[], limit: number): Array<AgentMemoryRecord & { snippet: string }> {
    const rows = this.db.query(
      `SELECT m.*, m.search_text AS text
       FROM agent_memories m
       WHERE ${likeClauses('m.search_text', patterns.length)}
       ORDER BY updated_at DESC, path
       LIMIT ?`,
    ).all(...patterns, limit) as Array<AgentMemoryRow & { text: string }>;
    return rows.map((row) => ({ ...this.agentMemoryRowToRecord(row), snippet: likeSnippet(row.text ?? '', terms) }));
  }

  /** 某会话某一来源的引用边整体替换(消息索引全量/续扫后调用;合并逻辑在 agent-memory.ts)。 */
  replaceSessionMemoryCites(sessionId: string, source: AgentMemoryCite['source'], rows: Omit<AgentMemoryCite, 'sessionId' | 'source'>[]): void {
    this.withTransaction(() => {
      this.db.query('DELETE FROM session_memory_cites WHERE session_id = ? AND source = ?').run(sessionId, source);
      const stmt = this.db.query(
        `INSERT OR REPLACE INTO session_memory_cites (session_id, memory_path, source, lines, message_id, rollout_ids)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const row of rows) stmt.run(sessionId, row.memoryPath, source, row.lines, row.messageId, JSON.stringify(row.rolloutIds));
    });
  }

/** 某一来源的引用边整体替换(origin 边每轮索引后按 agent_memories 重建)。 */
  replaceMemoryCitesBySource(source: AgentMemoryCite['source'], rows: AgentMemoryCite[]): void {
    this.withTransaction(() => {
      this.db.query('DELETE FROM session_memory_cites WHERE source = ?').run(source);
      const stmt = this.db.query(
        `INSERT OR REPLACE INTO session_memory_cites (session_id, memory_path, source, lines, message_id, rollout_ids)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const row of rows) stmt.run(row.sessionId, row.memoryPath, source, row.lines, row.messageId, JSON.stringify(row.rolloutIds));
    });
  }

  listSessionMemoryCites(sessionId?: string, source?: AgentMemoryCite['source']): AgentMemoryCite[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (sessionId != null) { clauses.push('session_id = ?'); params.push(sessionId); }
    if (source != null) { clauses.push('source = ?'); params.push(source); }
    const rows = this.db.query(
      `SELECT session_id, memory_path, source, lines, message_id, rollout_ids FROM session_memory_cites
       ${clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''}
       ORDER BY session_id, memory_path`,
    ).all(...params) as Array<{ session_id: string; memory_path: string; source: string; lines: string | null; message_id: string | null; rollout_ids: string }>;
    return rows.map((row) => ({
      sessionId: row.session_id,
      memoryPath: row.memory_path,
      source: row.source as AgentMemoryCite['source'],
      lines: row.lines,
      messageId: row.message_id,
      rolloutIds: parseJsonArray<string>(row.rollout_ids),
    }));
  }

  /** provider + native_id → 会话 id(记忆的来源会话反查);不在索引里为 null。 */
  sessionIdByNativeId(provider: string, nativeId: string): string | null {
    const row = this.db.query('SELECT id FROM sessions WHERE provider = ? AND native_id = ?').get(provider, nativeId) as { id: string } | null;
    return row?.id ?? null;
  }

  // ── 仓库 Commit 级多 Agent 与模型归因缓存(INV-2195) ────────────────

  upsertCommitProvenance(rows: CommitProvenanceRecord[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.query(
      `INSERT INTO commit_provenance (
        repo_url, sha, pr_number, committed_at, author_name, subject,
        tier, primary_provider, primary_model, total_dist_lines, matched_dist_lines,
        relay_kind, files_count, evidence_json, analyzer_version, analyzed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repo_url, sha) DO UPDATE SET
        pr_number = excluded.pr_number,
        committed_at = excluded.committed_at,
        author_name = excluded.author_name,
        subject = excluded.subject,
        tier = excluded.tier,
        primary_provider = excluded.primary_provider,
        primary_model = excluded.primary_model,
        total_dist_lines = excluded.total_dist_lines,
        matched_dist_lines = excluded.matched_dist_lines,
        relay_kind = excluded.relay_kind,
        files_count = excluded.files_count,
        evidence_json = excluded.evidence_json,
        analyzer_version = excluded.analyzer_version,
        analyzed_at = excluded.analyzed_at`,
    );
    this.withTransaction(() => {
      for (const r of rows) {
        const evidenceJson = JSON.stringify({
          files: r.files,
          authors: r.authors,
          declared: r.declared,
          witnessedAuthor: r.witnessedAuthor,
          mergedBy: r.mergedBy,
          reviewers: r.reviewers,
          sessions: r.sessions,
        });
        stmt.run(
          r.repoUrl,
          r.sha,
          r.prNumber,
          r.committedAt,
          r.authorName,
          r.subject,
          r.tier,
          r.primaryProvider,
          r.primaryModel,
          r.totalDistLines,
          r.matchedDistLines,
          r.relayKind,
          r.filesCount,
          evidenceJson,
          r.analyzerVersion,
          r.analyzedAt,
        );
      }
    });
  }

  getCachedProvenanceShas(repoUrl: string, analyzerVersion: number): Set<string> {
    const rows = this.db.query(
      `SELECT sha FROM commit_provenance WHERE repo_url = ? AND analyzer_version = ?`,
    ).all(repoUrl, analyzerVersion) as Array<{ sha: string }>;
    return new Set(rows.map((r) => r.sha));
  }

  listCommitProvenance(repoUrl: string, sinceMs?: number | null): CommitProvenanceRecord[] {
    return this.listCommitProvenanceForUrls([repoUrl], sinceMs);
  }

  listCommitProvenanceForUrls(repoUrls: string[], sinceMs?: number | null): CommitProvenanceRecord[] {
    const uniq = [...new Set(repoUrls.filter(Boolean))];
    if (uniq.length === 0) return [];
    const placeholders = uniq.map(() => '?').join(', ');
    const rows = sinceMs != null
      ? this.db.query(
        `SELECT * FROM commit_provenance WHERE repo_url IN (${placeholders}) AND committed_at >= ? ORDER BY committed_at DESC, analyzed_at DESC`,
      ).all(...uniq, sinceMs)
      : this.db.query(
        `SELECT * FROM commit_provenance WHERE repo_url IN (${placeholders}) ORDER BY committed_at DESC, analyzed_at DESC`,
      ).all(...uniq);
    const seenSha = new Set<string>();
    const out: CommitProvenanceRecord[] = [];
    for (const row of rows as Array<{
      repo_url: string;
      sha: string;
      pr_number: number | null;
      committed_at: number;
      author_name: string;
      subject: string;
      tier: string;
      primary_provider: string | null;
      primary_model: string | null;
      total_dist_lines: number;
      matched_dist_lines: number;
      relay_kind: string;
      files_count: number;
      evidence_json: string;
      analyzer_version: number;
      analyzed_at: number;
    }>) {
      if (seenSha.has(row.sha)) continue;
      seenSha.add(row.sha);
      let ev: {
        files?: string[];
        authors?: CommitProvenanceAuthor[];
        declared?: string[];
        witnessedAuthor?: string[];
        mergedBy?: string[];
        reviewers?: string[];
        sessions?: CommitProvenanceSessionHit[];
      } = {};
      try {
        ev = JSON.parse(row.evidence_json) as typeof ev;
      } catch {
        ev = {};
      }
      out.push({
        repoUrl: row.repo_url,
        sha: row.sha,
        prNumber: row.pr_number,
        committedAt: row.committed_at,
        authorName: row.author_name,
        subject: row.subject,
        tier: row.tier as CommitProvenanceTier,
        primaryProvider: row.primary_provider,
        primaryModel: row.primary_model,
        totalDistLines: row.total_dist_lines,
        matchedDistLines: row.matched_dist_lines,
        relayKind: (row.relay_kind || '') as CommitRelayKind,
        filesCount: row.files_count,
        files: Array.isArray(ev.files) ? ev.files : [],
        authors: Array.isArray(ev.authors) ? ev.authors : [],
        declared: Array.isArray(ev.declared) ? ev.declared : [],
        witnessedAuthor: Array.isArray(ev.witnessedAuthor) ? ev.witnessedAuthor : [],
        mergedBy: Array.isArray(ev.mergedBy) ? ev.mergedBy : [],
        reviewers: Array.isArray(ev.reviewers) ? ev.reviewers : [],
        sessions: Array.isArray(ev.sessions) ? ev.sessions : [],
        analyzerVersion: row.analyzer_version,
        analyzedAt: row.analyzed_at,
      });
    }
    return out;
  }

  deleteCommitProvenanceForRepo(repoUrl: string): number {
    const res = this.db.query(`DELETE FROM commit_provenance WHERE repo_url = ?`).run(repoUrl);
    return Number(res.changes ?? 0);
  }

  commitProvenanceStats(repoUrl?: string): { count: number; latestAnalyzedAt: number | null } {
    const row = (repoUrl
      ? this.db.query(`SELECT COUNT(*) AS cnt, MAX(analyzed_at) AS latest FROM commit_provenance WHERE repo_url = ?`).get(repoUrl)
      : this.db.query(`SELECT COUNT(*) AS cnt, MAX(analyzed_at) AS latest FROM commit_provenance`).get()) as { cnt: number; latest: number | null };
    return { count: row?.cnt ?? 0, latestAnalyzedAt: row?.latest ?? null };
  }

  /** SQLite 文件路径;内存库返回 ':memory:' 或空串,供 server 决定是否派发子进程。 */
  get dbFilename(): string {
    return this.db.filename ?? '';
  }
}

function sessionCommitFromRow(row: {
  session_id: string;
  repo: string;
  sha: string;
  kind: string;
  ts: number | null;
  summary: string | null;
  file_overlap: number;
  pushed: number;
  evidence: string | null;
}): SessionCommit {
  return {
    sessionId: row.session_id,
    repo: row.repo,
    sha: row.sha,
    kind: row.kind === 'declared' || row.kind === 'witnessed' ? row.kind : 'candidate',
    ts: row.ts,
    summary: row.summary ?? '',
    fileOverlap: row.file_overlap === 1,
    pushed: row.pushed !== 0,
    evidence: commitEvidenceOf(row),
  };
}

/**
 * evidence 列的读法:列里有的用它;升级前落的旧行(列为 NULL)按 kind 推——
 * declared 只可能来自 trailer,witnessed 只可能来自输出里的 sha。
 */
function commitEvidenceOf(row: { kind: string; evidence: string | null }): SessionCommit['evidence'] {
  if (row.evidence === 'trailer' || row.evidence === 'sha' || row.evidence === 'message') return row.evidence;
  if (row.kind === 'declared') return 'trailer';
  if (row.kind === 'witnessed') return 'sha';
  return undefined;
}

/** 命中行聚合成每 session 一条：保留最好（最靠前）的片段，统计命中条数。 */
function aggregateMessageHits(rows: Array<{ sessionId: string; snippet: string }>): SessionMessageHit[] {  const bySession = new Map<string, SessionMessageHit>();
  for (const row of rows) {
    const hit = bySession.get(row.sessionId);
    if (hit) {
      hit.count += 1;
    } else {
      bySession.set(row.sessionId, { sessionId: row.sessionId, count: 1, snippet: row.snippet });
    }
  }
  return [...bySession.values()];
}

function stripGlmRegion(extra: Record<string, string>): Record<string, string> {
  const { region: _region, ...rest } = extra ?? {};
  return rest;
}

function planFromRow(row: {
  slug: string;
  name: string;
  adapter: string;
  enabled: number;
  poll_interval_sec: number;
  cred_ref: string | null;
  extra: string;
}): PlanConfig {
  let extra: Record<string, string> = {};
  try {
    extra = JSON.parse(row.extra) as Record<string, string>;
  } catch {
    extra = {};
  }
  return {
    slug: row.slug,
    name: row.name,
    adapter: row.adapter,
    enabled: row.enabled === 1,
    pollIntervalSec: row.poll_interval_sec,
    credRef: row.cred_ref ?? null,
    extra,
  };
}

function sessionFromRow(row: {
  id: string;
  provider: string;
  native_id: string;
  cwd: string | null;
  title: string | null;
  source_file: string | null;
  started_at: number | null;
  updated_at: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  estimated_cost_usd: number | null;
  seen_at: number;
  git_root?: string | null;
  git_url?: string | null;
  git_name?: string | null;
  origin?: string | null;
  parent_id?: string | null;
  origin_detail?: string | null;
}): SessionRecord {
  return {
    id: row.id,
    provider: row.provider,
    nativeId: row.native_id,
    cwd: row.cwd,
    title: row.title,
    sourceFile: row.source_file,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    totalTokens: row.total_tokens,
    estimatedCostUsd: row.estimated_cost_usd,
    seenAt: row.seen_at,
    gitRoot: row.git_root ?? null,
    gitUrl: row.git_url ?? null,
    gitName: row.git_name ?? null,
    origin: (row.origin ?? 'user') as SessionRecord['origin'],
    parentId: row.parent_id ?? null,
    originDetail: row.origin_detail ?? null,
  };
}

export function openDb(path: string): Store {
  const db = new Database(path, { strict: true });
  db.exec(`PRAGMA journal_mode = WAL;`);
  // 多写者共存:daemon 内(调度器/启动扫描)与扫描子进程会并发写同一 DB。
  // WAL 只串行化写事务,不给 busy_timeout 时第二个写者立刻 SQLITE_BUSY
  // 直接把未捕获异常抛到顶层。5s 实测仍不够跨过 housekeeping 批量删除/
  // 启动扫描的长写事务(INV-2010:BUSY 打断 ROLLBACK 后残留事务,连接报错
  // 风暴直到进程重启),提到 15s 让写者排队等过事务串。
  db.exec(`PRAGMA busy_timeout = 15000;`);
  return new Store(db);
}

export function openMemoryDb(): Store {
  const db = new Database(':memory:', { strict: true });
  return new Store(db);
}
