/**
 * Session catalog — WG-M3.
 *
 * Discovers local agent session files, reads only the file head for cwd/title,
 * and upserts `sessions` rows. Token totals are filled from usage_records.
 * L0 files are never copied. See docs/work-graph-design.md.
 */
import { REDACT_BACKFILL_STATE_PATH } from './db.ts';
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Database } from 'bun:sqlite';
import type { Store } from './db.ts';
import { buildWorkGraph } from './graph.ts';
import { CODEX_ROLLOUT_RE, codexThreadFromPath } from './codex-rollout.ts';
import { repoRefOf, sessionProjectNames } from './repos.ts';
import { attachRepos, extractSessionRepos, TOUCH_BYTES } from './session-repos.ts';
import { messagesFromRecord, messagesFromZcodeDb, isClaudeMetaRecord, isClaudeCompactSummary, isCodexMetaUserText, MESSAGE_PARSER_VERSION } from './transcript.ts';
import { touchesFromRecord } from './file-touches.ts';
import { indexAgentMemories, memoryCitesFromRecord, mergeMemoryCite } from './agent-memory.ts';
import {
  commitMessageWitnessesFromRecord,
  commitWitnessesFromRecord,
  commitWitnessesFromZcodeDb,
  shellCommandsFromRecord,
  type CommitMessageWitness,
  type CommitWitness as CommitWitnessType,
  type WitnessPairing,
} from './commit-witness.ts';
import { collectSessionCommits } from './commit-attribution.ts';
import { linkHandoffTargets } from './handoff.ts';
import {
  ORIGIN_BACKFILL_STATE_PATHS,
  applyHerdrOrigin,
  backfillDshFactoryOrigins,
  backfillSessionOrigins,
  classifyCodexMeta,
  classifyDshHeader,
  classifyFactoryStart,
  classifySessionPath,
} from './session-origin.ts';
import { claudeParentOfPath, materializeSessionLinks } from './session-links.ts';
import { materializeRequirements } from './requirements.ts';
import { extractZcodeSessionStreaming, zcodePartCounts, zcodePartStamp } from './zcode-index.ts';
import { refineRequirements } from './requirement-llm.ts';
import { forEachJsonlLine } from './jsonl-stream.ts';
import { readZstdLines, zstdDecompressedSize, zstdPrefix, ZSTD_INLINE_MAX_BYTES } from './zstd-stream.ts';
import { execFileSync } from 'node:child_process';
import { loadConfig } from './config.ts';
import { materializePlanFiles, materializeProgressNotes, materializeTodoSnapshots } from './plans.ts';
import type {
  AgentMemoryCite, SessionCommit, SessionIndexState, SessionList, SessionRecord, SessionRepo } from './types.ts';
import { extractAntigravitySession, antigravityTranscriptPath } from './antigravity-session.ts';
import { extractOpencodeDb, touchesFromOpencodeDb } from './opencode-session.ts';
import { extractOpencodeSessionStreaming } from './opencode-index.ts';
import { touchReposFromRefs } from './session-repos.ts';
import {
  extractAmpThread,
  messagesFromAmpThread,
  touchesFromAmpThread,
  commitWitnessesFromAmpThread,
  recordsFromAmpThread,
} from './amp-session.ts';
import { wholeMtimeMs } from './mtime.ts';
import { extractWorkBuddySession, isWorkBuddySessionFile, workbuddyProjectsRoot } from './workbuddy-session.ts';
import { collectDoubaoSnapshotTouches, doubaoChatLdbDir, doubaoSnapshotRoot, extractDoubaoSessions } from './doubao-session.ts';
import { extractMinimaxCodeSession, isMinimaxCodeSessionFile, minimaxCodeSessionsRoot } from './minimax-code-session.ts';
import { devinAcpMessagesRoot, extractDevinSessionFile, openDevinSqlite, parseDevinMessages } from './devin-session.ts';

/** Subset of usage collect options — kept here to avoid a usage.ts cycle. */
export interface SessionCollectOptions {
  since?: number;
  until?: number;
  codexRoot?: string;
  claudeRoots?: string[];
  droidRoot?: string;
  zcodeRoot?: string;
  kimiRoot?: string;
  grokRoot?: string;
  dshRoot?: string;
  antigravityRoot?: string;
  opencodeRoot?: string;
  ampRoot?: string;
  workbuddyRoot?: string;
  doubaoRoot?: string;
  minimaxCodeRoot?: string;
  /** Devin Desktop 应用数据根（默认 ~/Library/Application Support/Devin）。 */
  devinRoot?: string;
  /**
   * Agent 记忆根(INV-3747):默认 CLAUDE_CONFIG_DIR 或 ~/.claude(其下 projects/)、
   * CODEX_HOME 或 ~/.codex(其下 memories{,_v2}/);null = 不扫。测试与隔离环境显式传。
   */
  claudeMemoryRoot?: string | null;
  codexMemoryRoot?: string | null;
  /** 消息/touch/水位保留天数(目录行永久保留);0 = 关闭清理。默认取 PLANOFPLAN_MESSAGE_RETENTION_DAYS 或 60。 */
  messageRetentionDays?: number;
  /**
   * commit 归因的 git runner 注入口(INV-2194):默认 boundedGitRunner(5s
   * timeout);传 null 完全关掉归因。水位/入库语义与归因无关,单测不需要
   * 真跑 git——fixture 的临时目录在系统忙时会吃满 5s 超时,污染测试时序。
   */
  git?: import('./session-repos.ts').GitRunner | null;
}

const DAY_MS = 86_400_000;
const HEAD_BYTES = 256 * 1024;
const SHORT_ACK_MAX = 12;
const TITLE_MAX = 80;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// claude subagent transcript:<proj>/<uuid>/subagents/agent-*.jsonl(文件名不是
// UUID,所以早期发现和标题提取把它们漏了,只能靠 usage stub 入库、无标题)
const CLAUDE_SUBAGENT_RE = /^agent-[\w-]+\.jsonl$/i;

/** claude 文件名是否可入目录:主会话 UUID 或 subagents/ 下的 agent-*.jsonl。 */
function isClaudeSessionFile(name: string, path: string): boolean {
  if (!name.endsWith('.jsonl')) return false;
  if (UUID_RE.test(name.replace(/\.jsonl$/i, ''))) return true;
  return CLAUDE_SUBAGENT_RE.test(name) && path.includes('/subagents/');
}

const USAGE_PROVIDER_ALIAS: Record<string, string> = {
  'grok-cli': 'grok',
  'kimi-cli': 'kimi',
};

export const CATALOG_PROVIDERS = ['claude', 'codex', 'grok', 'dsh', 'kimi', 'zcode', 'factory', 'antigravity', 'opencode', 'amp', 'workbuddy', 'doubao', 'minimax-code', 'devin'] as const;
export type CatalogProvider = (typeof CATALOG_PROVIDERS)[number];

export function sessionKey(provider: string, nativeId: string): string {
  return `${provider}:${nativeId}`;
}

export function catalogProviderOf(usageProvider: string): string {
  return USAGE_PROVIDER_ALIAS[usageProvider] ?? usageProvider;
}

export function isShortAck(text: string): boolean {
  if (text.length >= SHORT_ACK_MAX) return false;
  return !/[。？！?!]$/.test(text);
}

export function titleify(text: string, maxLen = TITLE_MAX): string {
  const cleaned = text
    .replace(/^\s*(?:\d{1,3}[.)、]\s*|\d{1,2}\s+|[-*•]\s*)/u, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

export { sessionProject } from './repos.ts';

export function attachGit(session: SessionRecord): SessionRecord {
  if (!session.cwd) {
    return { ...session, gitRoot: session.gitRoot ?? null, gitUrl: session.gitUrl ?? null, gitName: session.gitName ?? null };
  }
  const repo = repoRefOf(session.cwd);
  return {
    ...session,
    gitRoot: repo?.root ?? session.gitRoot ?? null,
    gitUrl: repo?.url ?? session.gitUrl ?? null,
    gitName: repo?.name ?? session.gitName ?? null,
  };
}

export function searchSessions(sessions: SessionRecord[], query: string): SessionRecord[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return sessions;
  return sessions.filter((session) => {
    const hay = [
      session.title,
      session.cwd,
      session.gitName,
      session.gitRoot,
      session.gitUrl,
      session.provider,
      session.nativeId,
      ...(session.repos ?? []).flatMap((repo) => [repo.name, repo.root, repo.url, repo.role]),
    ].filter(Boolean).join('\n').toLowerCase();
    return tokens.every((token) => hay.includes(token));
  });
}

function parseTimestamp(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
          return (block as { text: string }).text;
        }
        return '';
      })
      .join('\n');
  }
  if (content && typeof content === 'object' && typeof (content as { text?: unknown }).text === 'string') {
    return (content as { text: string }).text;
  }
  return '';
}

function readHeadText(path: string): string {
  if (path.endsWith('.jsonl.zstd') || path.endsWith('.jsonl.zst')) return readZstdHead(path);
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd != null) closeSync(fd);
  }
}

function readZstdHead(path: string): string {
  return zstdPrefix(path, HEAD_BYTES);
}

function parseJsonlHead(path: string): Record<string, unknown>[] {
  const raw = readHeadText(path);
  if (!raw) return [];
  const lines = raw.split(/\r?\n/);
  if (!raw.endsWith('\n') && lines.length > 0) lines.pop();
  const records: Record<string, unknown>[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (value && typeof value === 'object') records.push(value as Record<string, unknown>);
    } catch {
      /* truncated or malformed head line */
    }
  }
  return records;
}

function walkFiles(root: string, since: number, match: (name: string, path: string) => boolean): string[] {
  if (!existsSync(root)) return [];
  try {
    if (statSync(root).isFile()) return match(basename(root), root) ? [root] : [];
  } catch {
    return [];
  }
  const files: string[] = [];
  const visit = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(path);
      } else if (entry.isFile() && match(entry.name, path)) {
        try {
          if (wholeMtimeMs(statSync(path)) >= since - 2 * DAY_MS) files.push(path);
        } catch {
          /* rotated */
        }
      }
    }
  };
  visit(root);
  return files.sort();
}

function claudeTitle(records: Record<string, unknown>[]): string | null {
  // 官方 AI 标题最优先:claude 自己起的 slug,比首条用户消息启发式准
  for (const record of records) {
    if (record.type !== 'ai-title') continue;
    const aiTitle = typeof record.aiTitle === 'string' ? record.aiTitle.trim() : '';
    if (aiTitle) return titleify(aiTitle);
  }
  for (const record of records) {
    if (record.type !== 'user') continue;
    if (isClaudeMetaRecord(record)) continue;
    // compact 续跑摘要当标题 = 截断的英文摘要,比无标题更糟
    if (isClaudeCompactSummary(record)) continue;
    const message = record.message && typeof record.message === 'object'
      ? record.message as Record<string, unknown>
      : record;
    const text = textOf(message.content).trim();
    if (!text || isShortAck(text)) continue;
    if (text.startsWith('<command-') || text.startsWith('<local-command') || text.startsWith('[')) continue;
    const titled = titleify(text);
    if (titled) return titled;
  }
  return null;
}

function claudeCwd(records: Record<string, unknown>[]): string | null {
  for (const record of records) {
    for (const key of ['cwd', 'workspaceDir', 'gitRoot']) {
      const value = record[key];
      if (typeof value === 'string' && value.startsWith('/')) return value;
    }
    const git = record.gitBranch ?? record.git;
    if (git && typeof git === 'object') {
      const cwd = (git as { cwd?: unknown }).cwd;
      if (typeof cwd === 'string' && cwd.startsWith('/')) return cwd;
    }
  }
  return null;
}

/**
 * 当 Claude JSONL 尾部被非对话元事件(如 cost-state / permission-mode / pr-link /
 * session-owner / file-history-snapshot)顶高文件 mtime 时,回溯尾部 64KB 寻找最后一条
 * 真实 user/assistant 消息的时间戳(INV-2200),防止休眠老会话复活为「刚刚活跃」。
 * 若尾部最后一行本身就是 user/assistant 消息,原样返回 fallbackMs(保留既有语义)。
 */
export function claudeTailConversationTimestamp(path: string, fallbackMs: number): number {
  if (!path.endsWith('.jsonl')) return fallbackMs;
  let fd: number | null = null;
  try {
    const size = statSync(path).size;
    if (size <= 0) return fallbackMs;
    const TAIL_BYTES = 64 * 1024;
    const offset = Math.max(0, size - TAIL_BYTES);
    const len = size - offset;
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, len, offset);
    const text = buf.subarray(0, n).toString('utf8');
    const lines = text.split('\n');
    const startIdx = offset > 0 ? 1 : 0; // 若从文件中间截断,丢弃首条残缺行
    let sawTailRecord = false;
    for (let i = lines.length - 1; i >= startIdx; i--) {
      const raw = lines[i]?.trim();
      if (!raw || !raw.startsWith('{')) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = typeof obj.type === 'string' ? obj.type : '';
      const isConv = type === 'user' || type === 'assistant';
      if (!sawTailRecord) {
        sawTailRecord = true;
        if (isConv) return fallbackMs; // 尾部本来就是对话消息,直接用 mtimeMs
      }
      if (isConv) {
        const ts = parseTimestamp(obj.timestamp, 0);
        if (ts > 0 && ts <= fallbackMs + 60_000) return ts;
      }
    }
    return fallbackMs;
  } catch {
    return fallbackMs;
  } finally {
    if (fd != null) closeSync(fd);
  }
}

function extractClaude(path: string, mtimeMs: number): SessionRecord | null {
  const nativeId = basename(path).replace(/\.jsonl$/i, '');
  // 主会话文件名是 UUID;subagent 是 subagents/ 下的 agent-*(origin 由路径判定)
  const isSubagent = path.includes('/subagents/') && CLAUDE_SUBAGENT_RE.test(basename(path));
  if (!UUID_RE.test(nativeId) && !isSubagent) return null;
  const records = parseJsonlHead(path);
  const started = records
    .map((record) => parseTimestamp(record.timestamp, 0))
    .filter((value) => value > 0);
  const updatedAt = claudeTailConversationTimestamp(path, mtimeMs);
  return {
    id: sessionKey('claude', nativeId),
    provider: 'claude',
    nativeId,
    cwd: claudeCwd(records),
    title: claudeTitle(records),
    sourceFile: path,
    startedAt: started.length ? Math.min(...started) : null,
    updatedAt,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: null,
    // subagent transcript 布局:<proj>/<uuid>/subagents/agent-*.jsonl
    ...(classifySessionPath('claude', path) ?? {}),
    // Launch 边:父 session id 也在路径上(顶层 subagents/ 形态返回 null)
    parentId: claudeParentOfPath(path),
    seenAt: Date.now(),
  };
}

function extractCodex(path: string, mtimeMs: number): SessionRecord | null {
  const fromName = CODEX_ROLLOUT_RE.exec(basename(path))?.[1] ?? null;
  const records = parseJsonlHead(path);
  let nativeId = fromName;
  let cwd: string | null = null;
  let startedAt: number | null = null;
  let title: string | null = null;
  let origin: SessionRecord['origin'];
  let parentId: string | null = null;
  let sawMeta = false;
  for (const record of records) {
    const payload = record.payload && typeof record.payload === 'object'
      ? record.payload as Record<string, unknown>
      : null;
    if (record.type === 'session_meta' && payload) {
      // 只认首条 session_meta(INV-3968):subagent 的 rollout 第 2 行回放父线程的 meta
      // (本机 503 个文件、67 个父线程)。以前每条都覆盖、最后一条说了算,subagent 线程
      // 就被记到父会话名下,父会话的 source_file 还会指向 subagent 的文件。
      if (!sawMeta) {
        sawMeta = true;
        // 身份以文件名里的线程 id 为准(Codex 自己的目录也是 threads.id = 文件名后缀,
        // 本机 2,356 个文件首条 meta 的 id 无一例外等于它);文件名解析不出 id 时才退回
        // meta 里的。同一线程的多个 rollout 文件名 id 相同,天然归并为一个会话。
        if (fromName === null) {
          const id = payload.id ?? payload.session_id;
          if (typeof id === 'string') nativeId = id;
        }
        if (typeof payload.cwd === 'string') cwd = payload.cwd;
        startedAt = parseTimestamp(payload.timestamp ?? record.timestamp, mtimeMs);
        // originator/source 判定 session 来源;plain user 返回 null 不动既有值
        const tag = classifyCodexMeta(payload);
        if (tag) {
          origin = tag.origin;
          parentId = tag.parentId ?? null;
        }
      }
    }
    if (!title && record.type === 'response_item' && payload) {
      const role = payload.role;
      if (role === 'user') {
        const text = titleify(textOf(payload.content));
        if (text && !isShortAck(text) && !isCodexMetaUserText(textOf(payload.content))) title = text;
      }
    }
  }
  if (!nativeId) return null;
  // 同一 session 拆成多个 rollout 文件时,续写文件的 thread_spawn 可能回指自身 id
  if (parentId && parentId === sessionKey('codex', nativeId)) parentId = null;
  return {
    id: sessionKey('codex', nativeId),
    provider: 'codex',
    nativeId,
    cwd,
    title,
    sourceFile: path,
    startedAt,
    updatedAt: mtimeMs,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: null,
    origin,
    parentId,
    seenAt: Date.now(),
  };
}

/** INV-3968 存量修复的哨兵(session_index_state 里的一行):每个索引库只跑一次。 */
export const CODEX_SUBAGENT_REPAIR_STATE = '__codex_subagent_repair__';

/** 修复前 extractCodex 给这个文件定的线程 id:头部最后一条 session_meta 的 id。 */
function legacyCodexThreadId(path: string): string | null {
  let legacyId: string | null = null;
  for (const record of parseJsonlHead(path)) {
    if (record.type !== 'session_meta' || !record.payload || typeof record.payload !== 'object') continue;
    const payload = record.payload as Record<string, unknown>;
    const id = payload.id ?? payload.session_id;
    if (typeof id === 'string') legacyId = id;
  }
  return legacyId;
}

/**
 * 修复 INV-3968 之前入库的行。那以前 extractCodex 让头部的每条 session_meta 覆盖身份、
 * 最后一条说了算;subagent 的 rollout 第 2 行回放父线程的 meta,于是 subagent 文件被记到
 * 父线程 id 下(本机 503 个文件、67 个父线程)。消息 id 是 codex:<id>:<行号>,几个文件落在
 * 同一个 id 下时同行号的行互相覆盖,父会话的消息索引是几个文件的混合——所以只改抽取器
 * 不够:存量行要整个删掉重建,而没变的文件会走"新鲜"捷径复用旧行,只能在这里处理。
 *
 * 对索引里记过的每个 codex rollout 读文件头:按旧规则会落到别的线程 id 下的文件,就是被
 * 并入的 subagent 文件。每个受影响的父 id:删掉它名下的全部派生行(deleteSession 不碰
 * session_user_meta,星标 / 隐藏 / 墓碑保留),重置它自己的 rollout 与这些 subagent 文件的
 * 水位,再把这些文件交回本轮扫描——它们多半在 mtime 窗口之外,不加进来就没人重扫。
 * 父线程自己的 rollout 不在磁盘上时,父会话行是 subagent 文件拼出来的幻影,删掉即可。
 */
const CODEX_REPAIR_PENDING = 'codex_subagent_repair_pending_v2';
const CODEX_REPAIR_UPGRADED = 'codex_subagent_repair_resumable_v2';

function pendingCodexRepair(store: Store): string[] | null {
  const value = store.getMaintenanceState(CODEX_REPAIR_PENDING);
  if (!value) return null;
  return JSON.parse(value) as string[];
}

function codexRepairPath(path: string): string {
  if (path.endsWith('.jsonl') && pathPresence(path) === 'missing' && pathPresence(`${path}.zst`) === 'present') {
    return `${path}.zst`;
  }
  return path;
}

function codexRepairRemaining(store: Store, paths: string[]): SessionScanFile[] {
  const tombstones = store.tombstonedSessionInfo();
  const ids = new Set((store.db.query("SELECT id FROM sessions WHERE provider = 'codex'").all() as Array<{ id: string }>).map((r) => r.id));
  const remaining: SessionScanFile[] = [];
  const seen = new Set<string>();
  for (const original of paths) {
    const path = codexRepairPath(original);
    if (seen.has(path)) continue;
    seen.add(path);
    const threadId = CODEX_ROLLOUT_RE.exec(basename(path))?.[1];
    if (!threadId) continue;
    const id = sessionKey('codex', threadId);
    if (tombstones.paths.has(path) || tombstones.paths.has(original) || tombstones.ids.has(id)) continue;
    let st;
    try {
      st = statSync(path);
    } catch {
      if (pathPresence(path) !== 'missing') {
        // 暂时读不到(权限、外接卷):保留待办,下次再试。
        remaining.push({ provider: 'codex', path, mtimeMs: 0 });
      }
      continue;
    }
    const state = store.getSessionIndexState(path);
    if (ids.has(id) && (st.size === 0 || state != null)) continue;
    remaining.push({ provider: 'codex', path, mtimeMs: wholeMtimeMs(st) });
  }
  return remaining;
}

function finishCodexRepair(store: Store): void {
  const pending = pendingCodexRepair(store);
  if (!pending) return;
  const remaining = codexRepairRemaining(store, pending);
  store.withTransaction(() => {
    if (remaining.length > 0) {
      store.setMaintenanceState(CODEX_REPAIR_PENDING, JSON.stringify(remaining.map((f) => f.path)));
      return;
    }
    store.upsertSessionIndexState({
      path: CODEX_SUBAGENT_REPAIR_STATE, mtimeMs: Date.now(), size: 0, parsedBytes: 0, lines: 0, parserVersion: 0,
    });
    store.setMaintenanceState(CODEX_REPAIR_PENDING, '');
    store.setMaintenanceState(CODEX_REPAIR_UPGRADED, '1');
  });
}

/** 旧版已经提前写下完成标记的索引:只补回缺失会话,并移除由用量重新生成的幻影父会话。 */
function recoverLegacyCodexRepair(store: Store): void {
  const candidates = new Set<string>();
  for (const path of store.listSessionIndexStatePaths()) {
    if (CODEX_ROLLOUT_RE.test(basename(path))) candidates.add(path);
  }
  const rows = store.listSessionRows().filter((r) => r.provider === 'codex');
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const row of rows) {
    if (row.sourceFile && CODEX_ROLLOUT_RE.test(basename(row.sourceFile))) candidates.add(row.sourceFile);
  }
  const usagePaths = store.db.query(
    `SELECT DISTINCT source_file FROM usage_records
     WHERE provider = 'codex' AND source = 'local' AND source_file IS NOT NULL`,
  ).all() as Array<{ source_file: string }>;
  for (const row of usagePaths) {
    if (CODEX_ROLLOUT_RE.test(basename(row.source_file))) candidates.add(row.source_file);
  }

  const byThread = new Map<string, string[]>();
  const folded = new Map<string, string[]>();
  for (const path of candidates) {
    const threadId = CODEX_ROLLOUT_RE.exec(basename(path))![1]!;
    const key = threadId.toLowerCase();
    (byThread.get(key) ?? byThread.set(key, []).get(key)!).push(path);
    const legacyId = legacyCodexThreadId(path);
    if (legacyId && legacyId.toLowerCase() !== key) {
      (folded.get(legacyId) ?? folded.set(legacyId, []).get(legacyId)!).push(path);
    }
  }

  store.withTransaction(() => {
    const files = new Set<string>();
    for (const [legacyId, children] of folded) {
      const parentId = sessionKey('codex', legacyId);
      const parentFiles = byThread.get(legacyId.toLowerCase()) ?? [];
      const parent = byId.get(parentId);
      if (parent?.sourceFile) {
        const sourceThread = CODEX_ROLLOUT_RE.exec(basename(parent.sourceFile))?.[1];
        const hasOwnUsage = store.db.query(
          "SELECT 1 FROM usage_records WHERE provider = 'codex' AND source = 'local' AND session_id = ? LIMIT 1",
        ).get(legacyId);
        const hasMessages = store.db.query('SELECT 1 FROM session_messages WHERE session_id = ? LIMIT 1').get(parentId);
        // 只删除明显由旧用量重建的空父会话;有正文或自身用量的会话保留。
        if (sourceThread && sourceThread.toLowerCase() !== legacyId.toLowerCase()
            && parent.title == null && !hasOwnUsage && !hasMessages) {
          store.deleteSession(parentId);
          byId.delete(parentId);
        }
      }
      for (const path of [...children, ...parentFiles]) {
        const thread = CODEX_ROLLOUT_RE.exec(basename(path))![1]!;
        if (!byId.has(sessionKey('codex', thread)) && pathPresence(path) !== 'missing') files.add(path);
      }
    }
    if (files.size > 0) {
      const paths = [...files];
      store.deleteSessionIndexStates(paths);
      store.deleteSessionIndexStates([CODEX_SUBAGENT_REPAIR_STATE]);
      store.setMaintenanceState(CODEX_REPAIR_PENDING, JSON.stringify(paths));
    }
    store.setMaintenanceState(CODEX_REPAIR_UPGRADED, '1');
  });
}

function repairFoldedCodexSubagents(store: Store): SessionScanFile[] {
  const completed = store.getSessionIndexState(CODEX_SUBAGENT_REPAIR_STATE);
  if (completed && !store.getMaintenanceState(CODEX_REPAIR_UPGRADED)) recoverLegacyCodexRepair(store);
  const pending = pendingCodexRepair(store);
  if (pending) return codexRepairRemaining(store, pending);
  if (store.getSessionIndexState(CODEX_SUBAGENT_REPAIR_STATE)) return [];
  const candidates = new Set<string>();
  for (const path of store.listSessionIndexStatePaths()) {
    if (CODEX_ROLLOUT_RE.test(basename(path))) candidates.add(path);
  }
  for (const row of store.listSessionRows()) {
    if (row.provider === 'codex' && row.sourceFile && CODEX_ROLLOUT_RE.test(basename(row.sourceFile))) candidates.add(row.sourceFile);
  }
  const byThread = new Map<string, string[]>();
  const folded = new Map<string, string[]>();
  for (const path of candidates) {
    const threadId = CODEX_ROLLOUT_RE.exec(basename(path))?.[1];
    if (!threadId) continue;
    (byThread.get(threadId.toLowerCase()) ?? byThread.set(threadId.toLowerCase(), []).get(threadId.toLowerCase())!).push(path);
    const legacyId = legacyCodexThreadId(path);
    if (legacyId && legacyId.toLowerCase() !== threadId.toLowerCase()) {
      (folded.get(legacyId) ?? folded.set(legacyId, []).get(legacyId)!).push(path);
    }
  }
  return store.withTransaction(() => {
    const files: SessionScanFile[] = [];
    for (const [legacyId, subagentPaths] of folded) {
      store.deleteSession(sessionKey('codex', legacyId));
      const paths = [...new Set([...subagentPaths, ...(byThread.get(legacyId.toLowerCase()) ?? [])])];
      store.deleteSessionIndexStates(paths);
      for (const path of paths) {
        try {
          files.push({ provider: 'codex', path, mtimeMs: wholeMtimeMs(statSync(path)) });
        } catch {
          // 确认不存在才放弃;暂时读不到的文件保留到下次。
          if (pathPresence(path) !== 'missing') files.push({ provider: 'codex', path, mtimeMs: 0 });
        }
      }
    }
    if (files.length > 0) {
      // 重建完成前不写完成标记;中断后从持久保存的列表继续。
      store.setMaintenanceState(CODEX_REPAIR_PENDING, JSON.stringify([...new Set(files.map((file) => file.path))]));
    } else {
      store.upsertSessionIndexState({
        path: CODEX_SUBAGENT_REPAIR_STATE, mtimeMs: Date.now(), size: 0, parsedBytes: 0, lines: 0, parserVersion: 0,
      });
      store.setMaintenanceState(CODEX_REPAIR_UPGRADED, '1');
    }
    scanTrace(`codex-subagent-repair parents=${folded.size} rescan=${files.length}`);
    return files;
  });
}

function extractDsh(path: string, mtimeMs: number): SessionRecord | null {
  const records = parseJsonlHead(path);
  const header = records.find((record) => record.type === 'session');
  const nativeId = typeof header?.id === 'string'
    ? header.id
    : basename(dirname(path));
  if (!nativeId) return null;
  let title: string | null = null;
  for (const record of records) {
    if (record.type !== 'user/message') continue;
    const data = record.data && typeof record.data === 'object'
      ? record.data as Record<string, unknown>
      : {};
    const source = data.source && typeof data.source === 'object'
      ? data.source as { kind?: unknown }
      : {};
    if (source.kind && source.kind !== 'user') continue;
    const text = titleify(textOf(data.content));
    if (text && !isShortAck(text)) {
      title = text;
      break;
    }
  }
  return {
    id: sessionKey('dsh', nativeId),
    provider: 'dsh',
    nativeId,
    cwd: typeof header?.cwd === 'string' ? header.cwd : null,
    // 头部自带 declared 级标记:origin:'subagent' + parentSession
    ...(classifyDshHeader(header) ?? {}),
    title,
    sourceFile: path,
    startedAt: header ? parseTimestamp(header.createdAt ?? header.time, mtimeMs) : null,
    updatedAt: mtimeMs,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: null,
    seenAt: Date.now(),
  };
}

function extractGrokSummary(path: string, mtimeMs: number): SessionRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const doc = raw as Record<string, unknown>;
  const info = doc.info && typeof doc.info === 'object' ? doc.info as Record<string, unknown> : {};
  const nativeId = typeof info.id === 'string' ? info.id : basename(dirname(path));
  if (!nativeId) return null;
  const titleSource = typeof doc.generated_title === 'string' && doc.generated_title.trim()
    ? doc.generated_title
    : typeof doc.session_summary === 'string' ? doc.session_summary : '';
  return {
    id: sessionKey('grok', nativeId),
    provider: 'grok',
    nativeId,
    cwd: typeof info.cwd === 'string' ? info.cwd : null,
    title: titleify(titleSource) || null,
    sourceFile: path,
    startedAt: parseTimestamp(doc.created_at, mtimeMs),
    updatedAt: parseTimestamp(doc.updated_at ?? doc.last_active_at, mtimeMs),
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: null,
    seenAt: Date.now(),
  };
}

function extractKimiState(path: string, mtimeMs: number): SessionRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const doc = raw as Record<string, unknown>;
  const nativeId = typeof doc.id === 'string' ? doc.id : basename(dirname(path));
  if (!nativeId) return null;
  const titleSource = typeof doc.title === 'string' && doc.title.trim()
    ? doc.title
    : typeof doc.lastPrompt === 'string' ? doc.lastPrompt : '';
  return {
    id: sessionKey('kimi', nativeId),
    provider: 'kimi',
    nativeId,
    cwd: typeof doc.cwd === 'string' ? doc.cwd : null,
    title: titleify(titleSource) || null,
    sourceFile: path,
    startedAt: parseTimestamp(doc.createdAt, mtimeMs),
    updatedAt: parseTimestamp(doc.updatedAt, mtimeMs),
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: null,
    seenAt: Date.now(),
  };
}

function extractFactory(path: string, mtimeMs: number): SessionRecord | null {
  if (path.endsWith('.settings.json') || path.endsWith('.bak')) return null;
  const records = parseJsonlHead(path);
  const start = records.find((record) => record.type === 'session_start');
  const nativeId = typeof start?.id === 'string' ? start.id : basename(path).replace(/\.jsonl$/i, '');
  if (!nativeId) return null;
  return {
    id: sessionKey('factory', nativeId),
    provider: 'factory',
    nativeId,
    cwd: typeof start?.cwd === 'string' ? start.cwd : null,
    // Worker 子会话:callingSessionId = 发起它的 droid session
    ...(classifyFactoryStart(start) ?? {}),
    title: typeof start?.title === 'string' ? titleify(start.title) || null : null,
    sourceFile: path,
    startedAt: parseTimestamp(start?.timestamp, mtimeMs),
    updatedAt: mtimeMs,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: null,
    seenAt: Date.now(),
  };
}

function extractZcodeDb(path: string, mtimeMs: number): SessionRecord[] {
  if (!existsSync(path)) return [];
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    const rows = db.query(
      `SELECT id, title, directory, path, time_created, time_updated, parent_id
       FROM session
       WHERE parent_id IS NULL OR parent_id = ''`,
    ).all() as Array<{
      id: string;
      title: string | null;
      directory: string | null;
      path: string | null;
      time_created: number;
      time_updated: number;
      parent_id: string | null;
    }>;
    return rows.map((row) => ({
      id: sessionKey('zcode', row.id),
      provider: 'zcode',
      nativeId: row.id,
      cwd: row.directory || row.path || null,
      title: titleify(row.title ?? '') || null,
      sourceFile: path,
      startedAt: row.time_created || null,
      updatedAt: row.time_updated || mtimeMs,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: null,
      seenAt: Date.now(),
    }));
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

export function extractSessionFile(provider: string, path: string, mtimeMs: number): SessionRecord | null {
  switch (provider) {
    case 'claude':
      return extractClaude(path, mtimeMs);
    case 'codex':
      return extractCodex(path, mtimeMs);
    case 'dsh':
      return extractDsh(path, mtimeMs);
    case 'grok':
      return extractGrokSummary(path, mtimeMs);
    case 'kimi':
      return extractKimiState(path, mtimeMs);
    case 'factory':
      return extractFactory(path, mtimeMs);
    case 'workbuddy':
      return extractWorkBuddySession(path, mtimeMs);
    case 'minimax-code':
      return extractMinimaxCodeSession(path, mtimeMs);
    default:
      return null;
  }
}

export function extractSessionRecords(provider: string, path: string, mtimeMs: number): SessionRecord[] {
  if (provider === 'zcode') return extractZcodeDb(path, mtimeMs);
  if (provider === 'doubao') return extractDoubaoSessions(path, mtimeMs);
  if (provider === 'opencode') return extractOpencodeDb(path, mtimeMs);
  if (provider === 'devin') return extractDevinSessionFile(path, mtimeMs);
  if (provider === 'amp') {
    const row = extractAmpThread(path, mtimeMs);
    return row ? [row] : [];
  }
  if (provider === 'antigravity') {
    const transcript = antigravityTranscriptPath(path, dirname(path));
    const row = extractAntigravitySession(path, transcript, mtimeMs);
    return row ? [row] : [];
  }
  const row = extractSessionFile(provider, path, mtimeMs);
  return row ? [row] : [];
}

export interface SessionScanFile {
  provider: string;
  path: string;
  mtimeMs: number;
}

export function discoverSessionFiles(options: SessionCollectOptions, since: number): SessionScanFile[] {
  const home = homedir();
  const claudeRoots = options.claudeRoots ?? [
    process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, 'projects') : '',
    join(home, '.config', 'claude', 'projects'),
    join(home, '.claude', 'projects'),
  ].filter(Boolean);
  const grokHome = options.grokRoot ?? process.env.GROK_HOME ?? join(home, '.grok');
  const groups: Array<{ provider: string; files: string[] }> = [
    {
      provider: 'codex',
      files: walkFiles(
        options.codexRoot ?? process.env.CODEX_HOME ?? join(home, '.codex', 'sessions'),
        since,
        (name) => CODEX_ROLLOUT_RE.test(name),
      ),
    },
    ...claudeRoots.map((root) => ({
      provider: 'claude',
      files: walkFiles(root, since, (name, path) => isClaudeSessionFile(name, path)),
    })),
    {
      provider: 'dsh',
      files: walkFiles(
        options.dshRoot ?? process.env.DSH_HOME ?? join(home, '.dsh', 'sessions'),
        since,
        (name) => name === 'session.jsonl.zstd' || name === 'session.jsonl' || name.endsWith('.jsonl.zstd'),
      ),
    },
    {
      provider: 'grok',
      files: walkFiles(join(grokHome, 'sessions'), since, (name, path) => (
        name === 'summary.json' && UUID_RE.test(basename(dirname(path)))
      )),
    },
    {
      provider: 'kimi',
      files: walkFiles(
        options.kimiRoot ?? process.env.KIMI_CODE_HOME ?? join(home, '.kimi-code', 'sessions'),
        since,
        (name) => name === 'state.json',
      ),
    },
    {
      provider: 'factory',
      files: walkFiles(
        options.droidRoot ?? join(home, '.factory', 'sessions'),
        since,
        (name) => name.endsWith('.jsonl') && !name.includes('.settings.'),
      ),
    },
    {
      provider: 'zcode',
      files: (() => {
        const root = options.zcodeRoot ?? process.env.ZCODE_HOME ?? join(home, '.zcode', 'cli');
        return [join(root, 'db', 'db.sqlite'), join(root, 'db.sqlite')].filter((path) => existsSync(path));
      })(),
    },
    {
      provider: 'opencode',
      files: (() => {
        const root = options.opencodeRoot ?? process.env.OPENCODE_HOME ?? join(home, '.local', 'share', 'opencode');
        return [join(root, 'opencode.db'), join(root, 'opencode-next.db')].filter((path) => existsSync(path));
      })(),
    },
    {
      provider: 'amp',
      files: walkFiles(
        options.ampRoot ?? process.env.AMP_HOME ?? join(home, '.local', 'share', 'amp', 'threads'),
        since,
        (name) => name.startsWith('T-') && name.endsWith('.json'),
      ),
    },
    {
      provider: 'antigravity',
      files: walkFiles(
        options.antigravityRoot ?? process.env.ANTIGRAVITY_HOME ?? join(home, '.gemini', 'antigravity', 'conversations'),
        since,
        (name) => UUID_RE.test(name.replace(/\.db$/i, '')),
      ),
    },
    {
      provider: 'workbuddy',
      files: walkFiles(
        workbuddyProjectsRoot(options.workbuddyRoot),
        since,
        isWorkBuddySessionFile,
      ),
    },
    {
      provider: 'minimax-code',
      files: walkFiles(
        minimaxCodeSessionsRoot(options.minimaxCodeRoot),
        since,
        isMinimaxCodeSessionFile,
      ),
    },
    {
      // Devin:一个发现单元 = acp-messages/<uuid>.db(每会话一库,WAL 侧文件
      // 不以 .db 结尾,天然被过滤器排除;mtime 复合水位见扫描分支)
      provider: 'devin',
      files: walkFiles(
        devinAcpMessagesRoot(options.devinRoot),
        since,
        (name) => name.endsWith('.db'),
      ),
    },
    {
      // 豆包:一个发现单元 = chat leveldb 目录(SSTable+WAL 都在里面);
      // mtime 由目录 stat 提供,无论 WAL 追加还是 compaction 都会变
      provider: 'doubao',
      files: (() => {
        const dir = options.doubaoRoot ?? doubaoChatLdbDir();
        return existsSync(dir) ? [dir] : [];
      })(),
    },
  ];
  return groups.flatMap(({ provider, files }) => files.flatMap((path) => {
    try {
      return [{ provider, path, mtimeMs: wholeMtimeMs(statSync(path)) }];
    } catch {
      return [];
    }
  }));
}

/** watcher 用:catalog 扫描涉及的全部根目录(去重)。根的推导必须与 discoverSessionFiles 保持同源。 */
export function sessionWatchRoots(): string[] {
  const home = homedir();
  const claudeRoots = [
    process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, 'projects') : '',
    join(home, '.config', 'claude', 'projects'),
    join(home, '.claude', 'projects'),
  ].filter(Boolean);
  const grokHome = process.env.GROK_HOME ?? join(home, '.grok');
  return [...new Set([
    process.env.CODEX_HOME ? join(process.env.CODEX_HOME, 'sessions') : join(home, '.codex', 'sessions'),
    ...claudeRoots,
    process.env.DSH_HOME ? join(process.env.DSH_HOME, 'sessions') : join(home, '.dsh', 'sessions'),
    join(grokHome, 'sessions'),
    process.env.KIMI_CODE_HOME ? join(process.env.KIMI_CODE_HOME, 'sessions') : join(home, '.kimi-code', 'sessions'),
    join(home, '.factory', 'sessions'),
    process.env.ZCODE_HOME ?? join(home, '.zcode', 'cli'),
    process.env.ANTIGRAVITY_HOME ?? join(home, '.gemini', 'antigravity', 'conversations'),
    process.env.OPENCODE_HOME ?? join(home, '.local', 'share', 'opencode'),
    process.env.AMP_HOME ?? join(home, '.local', 'share', 'amp', 'threads'),
    workbuddyProjectsRoot(),
    doubaoChatLdbDir(),
    doubaoSnapshotRoot(),
    minimaxCodeSessionsRoot(),
    devinAcpMessagesRoot(),
  ])];
}

// ── 标题补充源(官方优先于启发式) ────────────────────────────────────
// codex 的 session_index.jsonl 与 claude 的 history.jsonl 都是 harness 自己
// 落盘的轻量元数据:不读 rollout 正文就能拿到官方线程名/首条用户输入。

/** codex 官方线程名(<codex home>/session_index.jsonl):id → thread_name。百行量级,整读。 */
function readCodexIndexTitles(options: SessionCollectOptions): Map<string, string> {
  const sessionsRoot = options.codexRoot ?? process.env.CODEX_HOME ?? join(homedir(), '.codex', 'sessions');
  const map = new Map<string, string>();
  try {
    const raw = readFileSync(join(dirname(sessionsRoot), 'session_index.jsonl'), 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
        if (typeof entry.id !== 'string' || typeof entry.thread_name !== 'string') continue;
        const title = titleify(entry.thread_name);
        if (title) map.set(entry.id, title);
      } catch {
        /* 脏行跳过 */
      }
    }
  } catch {
    /* 无索引文件:标题走启发式 */
  }
  return map;
}

/**
 * claude history.jsonl(<config>/history.jsonl):sessionId → 首条真实用户输入。
 * 只兜底无标题 session;信封/斜杠命令/短确认与 claudeTitle 同规则过滤。
 * 2MB 量级整读,每轮 catalog 一次,几十毫秒内。
 */
function readClaudeHistoryTitles(options: SessionCollectOptions): Map<string, string> {
  const claudeRoots = options.claudeRoots ?? [
    process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, 'projects') : '',
    join(homedir(), '.config', 'claude', 'projects'),
    join(homedir(), '.claude', 'projects'),
  ].filter(Boolean);
  const map = new Map<string, string>();
  for (const root of claudeRoots) {
    try {
      const raw = readFileSync(join(dirname(root), 'history.jsonl'), 'utf8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as { sessionId?: unknown; display?: unknown };
          if (typeof entry.sessionId !== 'string' || map.has(entry.sessionId)) continue;
          const text = typeof entry.display === 'string' ? entry.display.trim() : '';
          if (!text || isShortAck(text) || text.startsWith('/')) continue;
          if (text.startsWith('<command-') || text.startsWith('<local-command') || text.startsWith('[')) continue;
          const title = titleify(text);
          if (title) map.set(entry.sessionId, title);
        } catch {
          /* 脏行跳过 */
        }
      }
    } catch {
      /* 无 history 文件:跳过该根 */
    }
  }
  return map;
}

const CATALOG_YIELD_BATCH = 4;

async function yieldEventLoop(): Promise<void> {
  // A scan can decode gigabytes without going idle. Collect between file groups
  // after the previous synchronous frames have unwound, including native Buffer
  // and decompressor allocations that otherwise survive until scanner exit.
  await new Promise<void>((resolve) => setImmediate(resolve));
  Bun.gc(true);
}

// ── 消息级索引:行级续扫 ─────────────────────────────────────────
// 水位存 session_index_state(path → mtime/parsedBytes/lines/parserVersion)。
// 文件只在尾部增长时从字节偏移续读;压缩文件(zstd)无法按字节续扫,整量重解。

/** 消息抽取规则版本:改 messagesFromX / 加 touch 行为层时 +1,老水位自动失效触发全量重扫。 */
// v3:claude isMeta 记录与 codex 系统信封不再进消息索引;标题来源多元化
// (ai-title / history.jsonl / session_index.jsonl),全量重扫顺带刷新全部标题。
// v4:claude isCompactSummary 续跑摘要重分类为 kind='summary'/role='system'
// (可搜、不进需求抽取与标题),需求物化在下一轮 collect 自动自愈。
// v5:commit witness 提取(git commit 的 tool_result sha 目击)——全量重扫
// 把历史存量的目击证据一次性挖出来(回溯红利是这层的核心价值)。
// v6:witness 命令识别修多行 -m 与包装词,重扫补齐 v5 漏掉的目击。
// v7:witness 覆盖 codex custom_tool_call(exec)形态;zcode 走独立路径随扫随提。
// v8 retains complete normalized visible message text alongside the bounded FTS excerpt.
export { MESSAGE_PARSER_VERSION } from './transcript.ts';
const MSG_BATCH = 400;

interface StreamedLine {
  record: Record<string, unknown>;
  /** 绝对行号(1 起,跨续扫段连续)。 */
  line: number;
  /** 该行(含换行)结束处的绝对字节偏移。 */
  end: number;
}

function isCompressedLog(path: string): boolean {
  return path.endsWith('.jsonl.zstd') || path.endsWith('.jsonl.zst');
}

/** 消息索引实际读的路径:kimi/grok 的目录文件重定向到正文日志。 */
function messageReadPath(provider: string, path: string): string {
  if (provider === 'antigravity' && path.endsWith('.db')) {
    const transcript = antigravityTranscriptPath(path, dirname(path));
    if (existsSync(transcript)) return transcript;
  }
  if (provider === 'grok' && path.endsWith('summary.json')) {
    const chat = join(dirname(path), 'chat_history.jsonl');
    if (existsSync(chat)) return chat;
  }
  if (provider === 'kimi' && path.endsWith('state.json')) {
    const wire = join(dirname(path), 'agents', 'main', 'wire.jsonl');
    if (existsSync(wire)) return wire;
  }
  return path;
}

/**
 * 从 fromBytes(必须落在行边界,水位由本函数产出保证)流式读 JSONL,
 * 只消费以 \n 结尾的完整行;末尾残行留给下次。批回调里写库。
 */
function streamJsonlFrom(
  path: string,
  fromBytes: number,
  baseLines: number,
  onBatch: (lines: StreamedLine[]) => void,
): { parsedBytes: number; lines: number } {
  if (isCompressedLog(path)) {
    let lines = 0;
    // 累计偏移充当 end:压缩行的 repoRecords 截断与未压缩同语义
    //(只保留头部 TOUCH_BYTES 内的记录),不再整文件持有全部解析对象。
    // 按字符串长度累计,与改动前逐值一致
    let offset = 0;
    let batch: StreamedLine[] = [];
    let batchChars = 0;
    // 解压失败(ZstdError)直接抛出:整个文件的事务回滚、水位不前进,下一轮重试。
    // 以前 catch 成空串,解压后超过 8MB 的 rollout 被记成"已解析"却零消息(INV-4000)
    readZstdLines(path, (line) => {
      // 与未压缩路径一样有字节阈值:放开 8MB 上限后一个文件可达几百 MB,
      // 单行就可到十几 MB(工具输出),只按条数分批会把一整批原文同时握在手里。
      // 入批前判断,一批最多是阈值加一行
      if (batch.length >= MSG_BATCH || batchChars >= 2 * 1024 * 1024) {
        onBatch(batch);
        batch = [];
        batchChars = 0;
      }
      offset += line.length + 1;
      batchChars += line.length + 1;
      if (!line.trim()) return;
      lines += 1;
      try {
        const value = JSON.parse(line) as unknown;
        if (value && typeof value === 'object') {
          batch.push({ record: value as Record<string, unknown>, line: baseLines + lines, end: offset });
        }
      } catch {
        /* truncated or malformed line */
      }
    });
    if (batch.length > 0) onBatch(batch);
    let size = 0;
    try {
      size = statSync(path).size;
    } catch {
      /* rotated */
    }
    // 压缩文件的字节水位没有意义:记成文件大小,后续只要 mtime 变就整量重扫
    return { parsedBytes: size, lines };
  }

  let parsedBytes = fromBytes;
  let lines = 0;
  // 只吞读文件的错误;onBatch(入库)的错误必须抛出,否则调用方会把已越过的
  // parsedBytes 当水位写下,失败批次的消息永久缺失(INV-903)
  let batchError: { error: unknown } | null = null;
  const flush = (batch: StreamedLine[]): void => {
    try {
      onBatch(batch);
    } catch (error) {
      batchError = { error };
      throw error;
    }
  };
  try {
    const size = statSync(path).size;
    let batch: StreamedLine[] = [];
    let batchBytes = 0;
    parsedBytes = Math.min(fromBytes, size);
    forEachJsonlLine(path, parsedBytes, (line, end) => {
      batchBytes += end - parsedBytes;
      parsedBytes = end;
      lines += 1;
      if (line.trim()) {
        try {
          const value = JSON.parse(line) as unknown;
          if (value && typeof value === 'object') batch.push({ record: value as Record<string, unknown>, line: baseLines + lines, end });
        } catch {
          /* malformed line */
        }
      }
      if (batch.length >= MSG_BATCH || batchBytes >= 2 * 1024 * 1024) {
        flush(batch);
        batch = [];
        batchBytes = 0;
      }
    });
    if (batch.length > 0) flush(batch);
  } catch {
    if (batchError) throw (batchError as { error: unknown }).error;
    /* unreadable */
  }
  return { parsedBytes, lines };
}

/** 增量合并:已有 repo 优先,新发现的 touch/commit 追加(按 role+url 去重)。 */
function mergeSessionRepos(existing: SessionRepo[], fresh: SessionRepo[]): SessionRepo[] {
  const seen = new Set(existing.map((repo) => `${repo.role} ${repo.url}`));
  const merged = [...existing];
  for (const repo of fresh) {
    const key = `${repo.role} ${repo.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(repo);
  }
  return merged;
}

/**
 * 变动文件的消息级索引:一次流式 parse 同时喂消息行(写 session_messages)
 * 和 repo touch 提取(records 保留前 TOUCH_BYTES,与旧行为一致)。
 * 返回该 session 最终的 repos。
 */
/** 单个源文件的索引写入失败:事务已回滚、水位未前进,记录后继续扫其余文件。 */
function logIndexFailure(path: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[sessions] index failed for ${path}: ${message} (will retry next scan)`);
}

/** 旧读取器遗留水位的作废标记(session_index_state 哨兵行,非真实路径)。 */
export const ZSTD_OVER_CAP_REINDEX_STATE_PATH = '__zstd_over_cap_reindex__';

/**
 * INV-4000 迁移:旧读取器解压后超过 8MB 的压缩文件读不出头部,却按"全量已解析"
 * 记了水位(零消息、目录行没有 cwd)。水位本身是新鲜的,增量短路会让这些文件
 * 永远不被重读——修复部署后第一轮按 zstd 头部声明的解压大小作废这些水位,随后的
 * 扫描循环照常重读。哨兵行保证只做一次;窗口外的文件等覆盖到它的那一轮再重读。
 */
function invalidateStaleZstdWatermarks(store: Store): void {
  if (store.getSessionIndexState(ZSTD_OVER_CAP_REINDEX_STATE_PATH)) return;
  const stale = store.listSessionIndexStatePaths().filter((path) => (
    isCompressedLog(path) && (zstdDecompressedSize(path) ?? 0) > ZSTD_INLINE_MAX_BYTES
  ));
  if (stale.length > 0) store.deleteSessionIndexStates(stale);
  store.upsertSessionIndexState({
    path: ZSTD_OVER_CAP_REINDEX_STATE_PATH,
    mtimeMs: Date.now(),
    size: 0,
    parsedBytes: 0,
    lines: stale.length,
    parserVersion: 0,
  });
}

function indexSessionFileMessages(
  store: Store,
  session: SessionRecord,
  readPath: string,
  readMtimeMs: number,
  readSize: number,
  state: SessionIndexState | null,
): { repos: SessionRepo[]; aiTitle: string | null } {
  const canAppend = state != null
    && state.parserVersion === MESSAGE_PARSER_VERSION
    && !isCompressedLog(readPath)
    && state.parsedBytes > 0
    && state.parsedBytes <= state.size
    && readSize >= state.size
    && readSize > state.parsedBytes;
  const baseLines = canAppend && state ? state.lines : 0;
  const repoRecords: unknown[] = [];
  // claude 的 ai-title 记录位置不固定(可深至数千行),头部解析常漏;
  // 消息索引的全量/续扫流式读必然路过它,顺手捕获最后一条
  let aiTitle: string | null = null;
  // commit witness 的配对状态(文件级):tool_use 与 tool_result 可能跨批次
  const witnessPairing: WitnessPairing = new Map();
  // 整个文件的消息/touch 写入包在一个事务里:WAL 下每次 COMMIT 都是一次 fsync,
  // 按批提交会把活跃 session 的续扫拖慢一个数量级
  // 大文件(>20MB)在批间插入 Bun.gc(true):batch callback 的局部数组
  // (messages/touches/witnesses)每轮迭代后即不可达,但 JSC 在事务内的
  // 紧循环里不触发自动回收,198MB 文件实测累积 300–500MB 瞬态;
  // 显式 GC 每 8 批一次,不影响 fsync 语义(事务仍是一个)。
  // 压缩文件的解压后大小才是它真正的体量
  const isLargeFile = readSize > 20 * 1024 * 1024
    || (isCompressedLog(readPath) && (zstdDecompressedSize(readPath) ?? 0) > 20 * 1024 * 1024);
  let batchesSinceGc = 0;
  // Codex 回答里的 <oai-mem-citation> → 记忆引用边(INV-3747):与消息同趟解析。
  // 续扫时先装上该会话已有的边,同一记忆文件多次引用取行区间并集
  const memoryCites = new Map<string, AgentMemoryCite>();
  if (session.provider === 'codex' && canAppend) {
    for (const cite of store.listSessionMemoryCites(session.id, 'oai-mem-citation')) memoryCites.set(cite.memoryPath, cite);
  }
  store.withTransaction(() => {
    if (!canAppend) {
      store.deleteSessionMessages(session.id);
      store.deleteSessionTouches(session.id);
    }
    const r = streamJsonlFrom(readPath, canAppend && state ? state.parsedBytes : 0, baseLines, (lines) => {
      const messages = lines.flatMap(({ record, line }) => (
        messagesFromRecord(session.provider, session.id, record, line)
      ));
      // 同趟 parse 顺手产出文件 touch(从原始入参对象取,不受 text 截断影响)
      const touches = lines.flatMap(({ record, line }) => (
        touchesFromRecord(session.provider, session.id, record, line, session.cwd)
      ));
      // 同趟顺手产出 commit 目击:git commit 的 tool_result 里印着 sha;命令里写明的
      // commit message 是另一条通道(-q 提交没有 sha 也能对上,INV-3296)。命令只解析一次;
      // 输出记录没有命令,但 sha 目击要从它取,所以每条记录都过一遍
      const witnesses: CommitWitnessType[] = [];
      const messageWitnesses: CommitMessageWitness[] = [];
      for (const { record } of lines) {
        const commands = shellCommandsFromRecord(session.provider, record);
        witnesses.push(...commitWitnessesFromRecord(session.provider, session.id, record, witnessPairing, commands));
        if (commands.length > 0) {
          messageWitnesses.push(...commitMessageWitnessesFromRecord(session.provider, session.id, record, commands));
        }
      }
      if (session.provider === 'codex') {
        for (const { record, line } of lines) {
          for (const cite of memoryCitesFromRecord(session.id, record, line)) {
            memoryCites.set(cite.memoryPath, mergeMemoryCite(memoryCites.get(cite.memoryPath), cite));
          }
        }
      }
      // 写入失败直接抛出:整个文件的事务回滚,水位不前进,下一轮重试(INV-903)
      store.upsertSessionMessages(messages);
      store.upsertSessionTouches(touches);
      store.upsertSessionCommitWitnesses(witnesses);
      store.upsertSessionCommitMessageWitnesses(messageWitnesses);
      for (const { record, end } of lines) {
        if (session.provider === 'claude'
          && record.type === 'ai-title'
          && typeof record.aiTitle === 'string'
          && record.aiTitle.trim()) {
          aiTitle = record.aiTitle.trim();
        }
        // 压缩路径现在也带累计字节偏移:头部截断对两种形态统一生效
        if (end > TOUCH_BYTES) continue;
        repoRecords.push(record);
      }
      // 大文件批间 GC:回收上一批 flatMap 产出的中间数组(messages/touches/
      // witnesses 局部变量已不可达);事务仍是同一个,不多 fsync。
      if (isLargeFile) {
        batchesSinceGc += 1;
        if (batchesSinceGc >= 8) {
          Bun.gc(true);
          batchesSinceGc = 0;
        }
      }
    });
    if (session.provider === 'codex') {
      store.replaceSessionMemoryCites(session.id, 'oai-mem-citation', [...memoryCites.values()]);
    }
    store.upsertSessionIndexState({
      path: readPath,
      mtimeMs: readMtimeMs,
      size: readSize,
      parsedBytes: r.parsedBytes,
      lines: baseLines + r.lines,
      parserVersion: MESSAGE_PARSER_VERSION,
    });
    return r;
  });
  const fresh = extractSessionRepos(session, { records: repoRecords });
  const repos = canAppend
    ? mergeSessionRepos(store.listSessionRepos(session.id), fresh)
    : fresh;
  return { repos, aiTitle };
}

/**
 * 清理用的存在性探针。existsSync 对 EACCES/EPERM 也返回 false,会把"暂时读不到"
 * (TCC 权限、launchd 权限上下文、外置卷未挂载)当成"已删除",连消息索引一起删掉。
 * 只有 ENOENT/ENOTDIR 才算 missing;其它错误是 unknown,清理时保留。
 */
export function pathPresence(path: string): 'present' | 'missing' | 'unknown' {
  try {
    statSync(path);
    return 'present';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unknown';
  }
}

/** 只读打开一个外部 sqlite;不可读(权限/不存在/TCC)返回 null,调用方走
 *  抽取器自带的自开路径或跳过。zcode/opencode 的整库单连接复用入口(INV-1329)。
 *  cache_size 收紧到 256 页(≈1 MB):默认 2000 页在 960 MB 的 zcode 库上
 *  白白多占缓存(页命中率由顺序扫描主导,不靠随机命中),降低扫描峰值 RSS。 */
function openReadonlySqlite(path: string): Database | null {
  try {
    const db = new Database(path, { readonly: true });
    db.exec('PRAGMA cache_size = 256');
    return db;
  } catch {
    return null;
  }
}

/** 扫描相位追踪(运维排障用):PLANOFPLAN_SCAN_TRACE=1 时向 stderr 打相位
 * 耗时与 RSS 水位,平时零成本。定位重扫内存/耗时回归(INV-1329)用。 */
const SCAN_TRACE = process.env.PLANOFPLAN_SCAN_TRACE === '1';
let scanTraceStartedAt = Date.now();
let scanTraceFootprint: { at: number; mb: number } | null = null;
/** macOS 的 phys_footprint:RSS 里大半是已释放、尚未归还内核的可回收页,驻留要看这个数。 */
function readFootprintMb(): number | null {
  try {
    const out = execFileSync('/usr/bin/footprint', ['-p', String(process.pid)], { encoding: 'utf8' });
    const match = out.match(/Footprint:\s*([\d.]+)\s*(KB|MB|GB)/);
    if (!match) return null;
    return Math.round(Number(match[1]) * (match[2] === 'GB' ? 1024 : match[2] === 'KB' ? 1 / 1024 : 1));
  } catch {
    return null; // 没有 footprint 工具(非 macOS)
  }
}
function scanTrace(phase: string): void {
  if (!SCAN_TRACE) return;
  const elapsedS = ((Date.now() - scanTraceStartedAt) / 1000).toFixed(1);
  const mb = (bytes: number): number => Math.round(bytes / 1_048_576);
  // heap(已用/总量)与 external(字符串存储、ArrayBuffer 等)一起打:单看 RSS 分不清驻留与碎片。
  // footprint 要起子进程,最多 5 秒采一次,其余时候沿用上一次的值(带 ≈)
  const memory = process.memoryUsage();
  const now = Date.now();
  if (!scanTraceFootprint || now - scanTraceFootprint.at >= 5_000) {
    const value = readFootprintMb();
    if (value !== null) scanTraceFootprint = { at: now, mb: value };
  }
  const footprint = scanTraceFootprint ? ` footprint${now - scanTraceFootprint.at >= 1_000 ? '≈' : '='}${scanTraceFootprint.mb}MB` : '';
  console.error(`[scan-trace] +${elapsedS}s ${phase} rss=${mb(memory.rss)}MB heap=${mb(memory.heapUsed)}/${mb(memory.heapTotal)}MB ext=${mb(memory.external ?? 0)}MB${footprint}`);
  scanTraceStartedAt = Date.now();
}

export async function collectSessionCatalog(store: Store, options: SessionCollectOptions = {}): Promise<number> {
  store.migrateCodexUsageAttribution();
  const since = options.since ?? Date.now() - 30 * DAY_MS;
  const until = options.until ?? Date.now();
  // 墓碑过滤(参照 Wake 的双键设计):用户删除的 session 不能在重建后复活。
  // 三道闸:发现层拦 file_path、行层拦 session id、stub 层拦 usage 回填;
  // 收尾再把墓碑期间漏进库的存量行清掉。
  const tombstones = store.tombstonedSessionInfo();
  const discoveredPaths = new Set<string>();
  const discovered = [
    ...discoverSessionFiles(options, since),
    // INV-3968 之前入库的行要整个重建:相关文件加进本轮扫描(它们多半在 mtime 窗口之外)
    ...repairFoldedCodexSubagents(store),
  ].filter((file) => {
    if (tombstones.paths.has(file.path) || discoveredPaths.has(file.path)) return false;
    discoveredPaths.add(file.path);
    return true;
  });

  // 增量两道闸:目录行按 seenAt 复用(跳过 head 解析);消息级按
  // session_index_state 水位,mtime 未变整体跳过,文件尾部增长则从字节偏移
  // 续扫(只 parse 新增行),截断/轮换/解析器版本变了才全量重扫。
  // zcode 的 db.sqlite 有 WAL,主文件 mtime 不可信,水位用不上:靠按会话的
  // 变更信号判断要不要重抽(INV-4021)。
  // 目录行全程只加载这一次(INV-1329):此前的墓碑清理、cwd 回填各自再拉
  // 一次全表;现在三处共用同一快照——本轮新入库的行不在这份快照里,但它们
  // 既未被墓碑标记、源文件又刚被发现存在,清理语义不受影响。
  let allRows: SessionRecord[] | null = store.listSessionRows();
  let existingByFile: Map<string, SessionRecord[]> | null = new Map<string, SessionRecord[]>();
  for (const row of allRows) {
    if (!row.sourceFile) continue;
    const list = existingByFile.get(row.sourceFile) ?? [];
    list.push(row);
    existingByFile.set(row.sourceFile, list);
  }
  invalidateStaleZstdWatermarks(store);

  // 标题补充源提前加载(codex 官方线程名覆盖启发式;claude history 兜底
  // 无标题 session——信封开头的会话头部解析抽不出标题):在行入列时即时
  // 应用,对复用行同样生效,配合分块落库不再需要扫描后的整批回写。
  const codexIndexTitles = readCodexIndexTitles(options);
  const claudeHistoryTitles = readClaudeHistoryTitles(options);
  const applySupplementalTitles = (row: SessionRecord): void => {
    if (row.provider === 'codex') {
      const official = codexIndexTitles.get(row.nativeId);
      if (official) row.title = official;
    } else if (row.provider === 'claude' && !row.title) {
      const fallback = claudeHistoryTitles.get(row.nativeId);
      if (fallback) row.title = fallback;
    }
  };

  // 分块落库(INV-1329):90 天窗口的全量目录行不再整程驻留,攒满一批就
  // upsert + repo 替换后释放。seenIds 供 usage stub 去重(替代整程持有 rows)。
  const CATALOG_FLUSH_ROWS = 256;
  const seenIds = new Set<string>();
  let pendingRows: SessionRecord[] = [];
  const flushRows = (): void => {
    if (pendingRows.length === 0) return;
    store.upsertSessions(pendingRows);
    for (const row of pendingRows) store.replaceSessionRepos(row.id, row.repos ?? []);
    pendingRows = [];
  };
  // flush 只在事务外执行(INV-3309):zcode 的分块事务里也会 pushRow。目录行攒满
  // 256 条的点落进事务内时,此前直接撞上 replaceSessionRepos 原生 BEGIN 的嵌套报错,
  // 整块消息索引回滚、pendingRows 没清、后面的批次连撞到底。事务内先攒着不 flush
  //(否则这一批回滚时已清空的目录行就丢了),由分块事务的调用方在事务外 flush
  //(zcode 每块之后),或等下一个事务外的 pushRow / 收尾。
  const pushRow = (row: SessionRecord): void => {
    applySupplementalTitles(row);
    seenIds.add(row.id);
    pendingRows.push(row);
    if (pendingRows.length >= CATALOG_FLUSH_ROWS && !store.inTransaction) flushRows();
  };

  scanTrace(`catalog-scan files=${discovered.length}`);
  let processed = 0;
  let bytesSinceYield = 0;
  let scanned = 0;
  for (const file of discovered) {
    const existingRows = existingByFile!.get(file.path);
    const latestSeen = existingRows?.reduce((max, row) => Math.max(max, row.seenAt), 0) ?? 0;
    // 消息级水位:kimi/grok 的正文在重定向文件里,mtime 以实际读取路径为准
    const readPath = messageReadPath(file.provider, file.path);
    let readMtimeMs = file.mtimeMs;
    let readSize = 0;
    try {
      const readStat = statSync(readPath);
      readMtimeMs = wholeMtimeMs(readStat);
      readSize = readStat.size;
    } catch {
      /* 正文文件不存在(如 kimi 尚无 wire.jsonl):只落目录元数据 */
    }
    let compositeMtimeMs = readMtimeMs;
    let compositeSize = readSize;
    if (file.provider === 'opencode' || file.provider === 'zcode' || file.provider === 'devin') {
      try {
        const walStat = statSync(`${readPath}-wal`);
        if (walStat.size > 32) {
          compositeMtimeMs = Math.max(compositeMtimeMs, wholeMtimeMs(walStat));
          compositeSize += walStat.size;
        }
      } catch {
        /* no wal */
      }
    }
    const state = file.provider === 'zcode' ? null : store.getSessionIndexState(readPath);
    // mtime 同毫秒可能撞车（测试和快速重写都撞过），新鲜度必须 mtime + size 双等
    const indexFresh = state != null
      && state.parserVersion === MESSAGE_PARSER_VERSION
      && state.mtimeMs >= compositeMtimeMs
      && state.size === compositeSize
      && state.parsedBytes <= state.size
      && compositeSize > 0;
    if (file.provider !== 'zcode' && existingRows && latestSeen >= compositeMtimeMs && indexFresh) {
      for (const row of existingRows) pushRow(row);
      continue;
    }
    if (file.provider === 'opencode') {
      scanned += 1;
      const dbRows = extractSessionRecords(file.provider, file.path, file.mtimeMs);
      const opencodeRows: SessionRecord[] = [];
      // 整个文件一个只读连接(INV-1329):此前每个 session 各自开库,
      // 数百个 session 一轮要开关上千次同一文件。
      const conn = openReadonlySqlite(file.path);
      try {
        store.withTransaction(() => {
          let opencodeDone = 0;
          for (const row of dbRows) {
            if (tombstones.ids.has(row.id)) continue;
            const withWork = attachGit(row);
            // 单趟流式抽取(INV-1334):消息按批回调落库,touch / commit 目击 / 仓库引用
            // 同趟产出,不再四个抽取器各自 .all() 整份物化。库打不开时什么都抽不到
            //(旧路径各自开库同样开不了),只落目录行
            const extracted = conn
              ? extractOpencodeSessionStreaming(conn, row.nativeId, row.id, row.cwd, (messages) => store.upsertSessionMessages(messages))
              : { touches: [], witnesses: { sha: [], message: [] }, repoRefs: [] };
            store.upsertSessionTouches(extracted.touches);
            store.upsertSessionCommitWitnesses(extracted.witnesses.sha);
            store.upsertSessionCommitMessageWitnesses(extracted.witnesses.message);
            const repos = [
              ...extractSessionRepos(withWork, { records: [] }),
              ...touchReposFromRefs(row.id, extracted.repoRefs),
            ];
            opencodeRows.push(attachRepos(withWork, repos));
            opencodeDone += 1;
            // 数百 session 的紧循环里 JSC 不一定自动回收;每 8 个 session 强制回收(INV-1329)
            if (opencodeDone % 8 === 0) Bun.gc(true);
          }
          store.upsertSessionIndexState({
            path: readPath,
            mtimeMs: compositeMtimeMs,
            size: compositeSize,
            parsedBytes: compositeSize,
            lines: dbRows.length,
            parserVersion: MESSAGE_PARSER_VERSION,
          });
        });
        for (const row of opencodeRows) pushRow(row);
        scanTrace(`opencode-file sessions=${dbRows.length}`);
      } catch (error) {
        // 整库回滚、水位不前进;目录行沿用上一轮的,下一轮重试(INV-903)
        logIndexFailure(readPath, error);
        if (existingRows) for (const row of existingRows) pushRow(row);
      } finally {
        conn?.close();
      }
      processed += 1;
      bytesSinceYield += readSize;
      if (processed % CATALOG_YIELD_BATCH === 0 || bytesSinceYield >= 8 * 1024 * 1024) {
        bytesSinceYield = 0;
        await yieldEventLoop();
      }
      continue;
    }
    if (file.provider === 'devin') {
      scanned += 1;
      const devinRows = extractSessionRecords('devin', file.path, file.mtimeMs);
      // schema_version 不认识/库打不开：extractor fail-soft 返回空并已记录，
      // 这里不推水位，下一轮自动重试（版本支持或锁释放后补上）
      if (devinRows.length === 0) {
        processed += 1;
        continue;
      }
      const devinRow = devinRows[0]!;
      if (tombstones.ids.has(devinRow.id)) {
        processed += 1;
        continue;
      }
      const withWork = attachGit(devinRow);
      // 行级水位：session_index_state.lines 存最大 position（append-only、
      // 单调递增），只解析新增行；parser 版本变化或库截断回退全量重扫。
      // 消息 id = sessionId:eventId（云端事件 id 稳定），upsert 幂等。
      const devinState = store.getSessionIndexState(readPath);
      const devinSincePos = devinState != null
        && devinState.parserVersion === MESSAGE_PARSER_VERSION
        && devinState.size <= compositeSize
        ? devinState.lines
        : -1;
      const devinHandle = openDevinSqlite(file.path);
      if (devinHandle == null) {
        logIndexFailure(readPath, new Error('devin acp-messages open failed (readonly and copy fallback both failed)'));
        if (existingRows) for (const r of existingRows) pushRow(r);
        processed += 1;
        continue;
      }
      try {
        const parsed = parseDevinMessages(devinHandle.db, devinRow.id, devinSincePos);
        const maxPosition = parsed.maxPosition ?? devinSincePos;
        store.withTransaction(() => {
          store.upsertSessionMessages(parsed.rows);
          store.upsertSessionIndexState({
            path: readPath,
            mtimeMs: compositeMtimeMs,
            size: compositeSize,
            parsedBytes: compositeSize,
            lines: maxPosition,
            parserVersion: MESSAGE_PARSER_VERSION,
          });
        });
        pushRow(attachRepos(withWork, extractSessionRepos(withWork)));
        scanTrace(`devin-file pos>${devinSincePos} messages=${parsed.rows.length}`);
      } catch (error) {
        // 整库回滚、水位不前进；目录行沿用上一轮的,下一轮重试(与 opencode 同语义)
        logIndexFailure(readPath, error);
        if (existingRows) for (const r of existingRows) pushRow(r);
      } finally {
        devinHandle.cleanup?.();
        devinHandle.db.close();
      }
      processed += 1;
      bytesSinceYield += readSize;
      if (processed % CATALOG_YIELD_BATCH === 0 || bytesSinceYield >= 8 * 1024 * 1024) {
        bytesSinceYield = 0;
        await yieldEventLoop();
      }
      continue;
    }
    if (file.provider === 'zcode') {
      scanned += 1;
      const dbRows = extractSessionRecords(file.provider, file.path, file.mtimeMs);
      // zcode 专项(INV-1329):全部 session 同在一个 db.sqlite,单只读连接
      // 走完(此前每 session 消息/touch/witness 三次独立开库,68 session 一轮
      // 开关 200+ 次);入库按 session 分块包事务——此前逐语句自动提交,
      // 4.7 万行每行一次 fsync,WAL 与耗时被放大一个数量级。块内先备料后
      // 写库,JSON 解析留在事务外,缩短写锁持有窗口;单 session 抽取失败
      // 只丢该 session 的消息(与此前逐语句提交的可见语义一致),写库失败
      // 整块回滚、目录行照常保留;失败的会话不记变更信号,下一轮自动重试。
      const conn = openReadonlySqlite(file.path);
      // 按会话的变更信号(INV-4021):上一轮记下的 part 行数与 zcode 自己的
      // session.time_updated 都没变的会话不重抽,消息 / touch / 目击沿用上一轮落的;
      // 此前每轮整库重抽,117 个会话 42 秒,是稳态一轮扫描几乎全部的耗时。行数是
      // 索引-only 的计数(约 90 毫秒);原地更新不加行,靠 session.time_updated 抓
      // (本机快照里没有一次 part 更新比它新)。信号在抽取完整走完后、同一个事务里记,
      // 中途失败或整块回滚的会话照旧下一轮重抽。
      const counts = conn ? zcodePartCounts(conn) : null;
      const known = counts ? store.listZcodeSessionStates() : null;
      const retentionDays = options.messageRetentionDays
        ?? Number(process.env.PLANOFPLAN_MESSAGE_RETENTION_DAYS ?? 60);
      const retentionCutoffMs = Number.isFinite(retentionDays) && retentionDays > 0 ? Date.now() - retentionDays * DAY_MS : null;
      let zcodeUnchanged = 0;
      /** 抽取一个会话并记信号;返回是否完整走完。 */
      const extractZcodeRow = (row: SessionRecord): boolean => {
        // conn 正常时由抽取器同趟产出的 headRecords 推导(省掉
        // recordsFromZcodeDb 的第三趟全量解析);兜底路径才退回旧语义
        let sessionRepos: ReturnType<typeof extractSessionRepos> | null = null;
        let extracted = false;
        let partUpdated = 0;
        try {
          if (conn) {
            // 单趟合并抽取:消息/touch/witness 一条流式游标出全;
            // 消息按 400 行分批回调落库,巨型会话不再整程驻留(INV-1329)
            let zcodeBatches = 0;
            const result = extractZcodeSessionStreaming(conn, row.nativeId, row.id, row.cwd, (messages) => {
              store.upsertSessionMessages(messages);
              // 巨型会话(数万条消息)的批间瞬态在没有 GC 点时会堆出
              // 高水位;每 4 批强制回收一次(INV-1329)
              zcodeBatches += 1;
              if (zcodeBatches % 4 === 0) Bun.gc(true);
            });
            store.upsertSessionTouches(result.touches);
            store.upsertSessionCommitWitnesses(result.witnesses);
            store.upsertSessionCommitMessageWitnesses(result.messageWitnesses);
            sessionRepos = extractSessionRepos(row, { records: result.headRecords });
            partUpdated = result.partUpdated;
          } else {
            const fallback = commitWitnessesFromZcodeDb(file.path, row.nativeId, row.id);
            store.upsertSessionMessages(messagesFromZcodeDb(file.path, row.nativeId, row.id));
            store.upsertSessionCommitWitnesses(fallback.sha);
            store.upsertSessionCommitMessageWitnesses(fallback.message);
            store.upsertSessionTouches(touchesFromOpencodeDb(file.path, row.nativeId, row.id, row.cwd));
          }
          extracted = true;
        } catch {
          /* 单个 session 的消息抽取失败不拖垮目录 */
        }
        if (counts && extracted) {
          const signal = { parts: counts.get(row.nativeId) ?? 0, partUpdated, sessionUpdated: row.updatedAt };
          store.upsertZcodeSessionState(row.nativeId, signal, MESSAGE_PARSER_VERSION);
          // 本轮的核对看的是这份内存快照:刚重抽过的会话别再被当成久未核对
          known?.set(row.nativeId, { ...signal, parserVersion: MESSAGE_PARSER_VERSION, checkedAt: Date.now() });
        }
        pushRow(attachRepos(row, sessionRepos ?? extractSessionRepos(row)));
        return extracted;
      };
      const ZCODE_TX_SESSIONS = 8;
      try {
        for (let i = 0; i < dbRows.length; i += ZCODE_TX_SESSIONS) {
          const batch = dbRows.slice(i, i + ZCODE_TX_SESSIONS)
            .filter((row) => !tombstones.ids.has(row.id));
          try {
            store.withTransaction(() => {
              for (const row of batch) {
                const stored = counts && known ? known.get(row.nativeId) : undefined;
                // 保留期内却一条消息都没有 = 在保留期外时被裁过(之后保留期调大了):
                // 信号没变也要重抽一次,否则它一直空着
                const prunedBack = retentionCutoffMs != null && row.updatedAt >= retentionCutoffMs && !store.hasSessionMessages(row.id);
                if (stored && stored.parserVersion === MESSAGE_PARSER_VERSION
                  && stored.parts === (counts!.get(row.nativeId) ?? 0) && stored.sessionUpdated === row.updatedAt && !prunedBack) {
                  zcodeUnchanged += 1;
                  pushRow(attachRepos(attachGit(row), store.listSessionRepos(row.id)));
                  continue;
                }
                extractZcodeRow(attachGit(row));
              }
            });
          } catch (error) {
            logIndexFailure(readPath, error);
          }
          // 块内 pushRow 攒下的目录行在事务外落库(见 pushRow 的说明,INV-3309)
          flushRows();
          // 原生 JSON 解析的海量临时对象在紧循环里不会触发 JSC 主动回收,
          // 实测把 RSS 推到 1.2GB;每块收尾强制回收,压住高水位(INV-1329)
          Bun.gc(true);
        }
        // 核对(INV-4021):便宜信号假定原地更新会抬 session.time_updated。每轮挑最久
        // 没核对的一个会话,用精确聚合比 max(part.time_updated):变了而信号没变的
        // (就地更新没碰 session 行)当场重抽。全部会话轮一遍要会话数那么多轮。
        if (conn && known && known.size > 0) {
          const [nativeId, oldest] = [...known.entries()].sort((a, b) => a[1].checkedAt - b[1].checkedAt)[0]!;
          let stamp: { parts: number; partUpdated: number } | null = null;
          try { stamp = zcodePartStamp(conn, nativeId); } catch { /* 更老的库没有可用的列:这一轮不核对 */ }
          const current = counts!.get(nativeId) ?? 0;
          const row = dbRows.find((candidate) => candidate.nativeId === nativeId);
          if (stamp && row && !tombstones.ids.has(row.id) && (stamp.parts !== current || stamp.partUpdated !== oldest.partUpdated)) {
            // 便宜信号没看见的变化(就地更新没碰 session 行):重抽,信号重记
            zcodeUnchanged = Math.max(0, zcodeUnchanged - 1);
            try {
              store.withTransaction(() => { extractZcodeRow(attachGit(row)); });
            } catch (error) {
              logIndexFailure(readPath, error);
            }
            flushRows();
          } else if (stamp && stamp.parts === current) {
            store.markZcodeSessionStateChecked(nativeId, stamp.partUpdated);
          }
        }
        // zcode 库里已经没有的会话(删掉 / 清理过),信号跟着删
        if (counts && known) {
          const gone = [...known.keys()].filter((nativeId) => !counts.has(nativeId) && !dbRows.some((row) => row.nativeId === nativeId));
          if (gone.length > 0) store.deleteZcodeSessionStates(gone);
        }
      } finally {
        conn?.close();
      }
      processed += 1;
      bytesSinceYield += readSize;
      scanTrace(`zcode-file sessions=${dbRows.length} unchanged=${zcodeUnchanged}`);
      if (processed % CATALOG_YIELD_BATCH === 0 || bytesSinceYield >= 8 * 1024 * 1024) {
        bytesSinceYield = 0;
        await yieldEventLoop();
      }
      continue;
    }
    scanned += 1;
    if (file.provider === 'doubao') {
      // 豆包:无消息 jsonl 正文(消息在 V8 value 里,本期不入消息索引);
      // 文件触碰来自 coding/snapshot(独立根,一轮一次全量收集,幂等 id)。
      // 任何一步失败只丢 touches,目录行照常入;leveldb 解析失败在
      // extractDoubaoSessions 内部按文件容错。
      const snapshotTouches = collectDoubaoSnapshotTouches();
      for (const row of extractSessionRecords(file.provider, file.path, file.mtimeMs)) {
        if (tombstones.ids.has(row.id)) continue;
        const withWork = attachGit(row);
        try {
          store.withTransaction(() => {
            store.deleteSessionTouches(row.id);
            store.upsertSessionTouches(snapshotTouches.get(row.id) ?? []);
          });
        } catch (error) {
          logIndexFailure(file.path, error);
        }
        pushRow(attachRepos(withWork, extractSessionRepos(withWork)));
      }
      processed += 1;
      continue;
    }
    for (const row of extractSessionRecords(file.provider, file.path, file.mtimeMs)) {
      if (tombstones.ids.has(row.id)) continue;
      const withWork = attachGit(row);
      let repos: SessionRepo[];
      if (file.provider === 'zcode') {
        // zcode 正文在其自有 sqlite:part id 稳定,upsert 幂等,维持"总是重扫"
        try {
          store.upsertSessionMessages(messagesFromZcodeDb(file.path, row.nativeId, row.id));
          const zcodeWitnesses = commitWitnessesFromZcodeDb(file.path, row.nativeId, row.id);
          store.upsertSessionCommitWitnesses(zcodeWitnesses.sha);
          store.upsertSessionCommitMessageWitnesses(zcodeWitnesses.message);
          // part/message 表与 opencode 同构,文件触碰沿用同一抽取(INV-902)
          store.upsertSessionTouches(touchesFromOpencodeDb(file.path, row.nativeId, row.id, row.cwd));
        } catch {
          /* 单个 session 的消息抽取失败不拖垮目录 */
        }
        repos = extractSessionRepos(withWork);
      } else if (file.provider === 'amp') {
        scanTrace(`amp-file ${Math.round(readSize / 1024)}KB`);
        if (!indexFresh && readSize > 0) {
          try {
            store.withTransaction(() => {
              store.deleteSessionMessages(row.id);
              store.deleteSessionTouches(row.id);
              store.upsertSessionMessages(messagesFromAmpThread(file.path, row.nativeId, row.id));
              store.upsertSessionTouches(touchesFromAmpThread(file.path, row.nativeId, row.id, row.cwd));
              const ampWitnesses = commitWitnessesFromAmpThread(file.path, row.nativeId, row.id);
              store.upsertSessionCommitWitnesses(ampWitnesses.sha);
              store.upsertSessionCommitMessageWitnesses(ampWitnesses.message);
              store.upsertSessionIndexState({
                path: readPath,
                mtimeMs: readMtimeMs,
                size: readSize,
                parsedBytes: readSize,
                lines: 1,
                parserVersion: MESSAGE_PARSER_VERSION,
              });
            });
          } catch (error) {
            logIndexFailure(readPath, error);
          }
        }
        repos = extractSessionRepos(withWork, { records: recordsFromAmpThread(file.path) });
      } else if (indexFresh) {
        // 文件级水位新鲜但目录行没命中(典型:codex 同一 session 续写出多个
        // rollout 文件,source_file 只能指一个)。消息已按水位索引过,目录行
        // 照常 upsert,repos 复用已存的,不做全量重扫。
        repos = store.listSessionRepos(row.id);
      } else if (readSize > 0) {
        try {
          const indexed = indexSessionFileMessages(store, withWork, readPath, readMtimeMs, readSize, state);
          repos = indexed.repos;
          if (indexed.aiTitle) withWork.title = titleify(indexed.aiTitle);
          scanTrace(`file ${file.provider} ${Math.round(readSize / 1024)}KB compressed=${isCompressedLog(readPath) ? 1 : 0}`);
          // 压缩日志的解压瞬态(≤8MB 字符串 + split 行数组 + 解析对象)远超
          // 其压缩体积,yield 的字节阈值按压缩体积计数会漏掉它们——逐文件回收
          if (isCompressedLog(readPath)) Bun.gc(true);
        } catch (error) {
          logIndexFailure(readPath, error);
          repos = store.listSessionRepos(row.id);
        }
      } else {
        repos = extractSessionRepos(withWork);
      }
      pushRow(attachRepos(withWork, repos));
    }
    processed += 1;
    bytesSinceYield += readSize;
    if (processed % CATALOG_YIELD_BATCH === 0 || bytesSinceYield >= 8 * 1024 * 1024) {
      bytesSinceYield = 0;
      // JSON.parse/解压的海量临时对象在紧循环里不触发 JSC 主动回收,
      // 数百个压缩文件实测把 RSS 推到 600MB+;yield 点同步强制回收压水位
      Bun.gc(true);
      await yieldEventLoop();
    }
  }
  scanTrace(`catalog-done scanned=${scanned}`);
  // 扫描循环结束,existingByFile 不再使用(只在循环内查 file.path);
  // 提前释放 Map 结构(Map 本身有 slot 数组开销),allRows 仍需保留到
  // cleanup + cwd backfill 阶段。
  existingByFile = null;
  flushRows();
  store.upsertSessions(
    sessionStubsFromUsage(store, since, until, seenIds)
      .filter((stub) => !tombstones.ids.has(stub.id)),
  );
  // 清理:墓碑期间漏进库的行先删;源文件确认已被删除/轮换(ENOENT)的 session,
  // 连同消息索引和 repo 归属一起删;读不到(权限等)的保留。
  // 复用开头的 allRows 快照(INV-1329):本轮新入库的行源文件刚被发现存在,
  // 不存在"新行即失效"的清理场景。
  for (const row of allRows!) {
    if (tombstones.ids.has(row.id)) {
      store.deleteSession(row.id);
      continue;
    }
    if (!row.sourceFile) continue;
    if (!(CATALOG_PROVIDERS as readonly string[]).includes(row.provider)) continue;
    if (pathPresence(row.sourceFile) === 'missing') store.deleteSession(row.id);
  }
  // 无 git cwd 的存量会话补目录身份(新扫描由 workRepoOf 兜底;这里覆盖
  // 修复前的老行)。必须在 projects/requirements 物化之前跑。复用 allRows
  // 快照(INV-1329):本轮新行已由 workRepoOf 兜底,快照只服务"老行"。
  // 提前到此处:allRows 在此之后不再使用,尽早释放引用以降低后续阶段峰值。
  try {
    const home = homedir();
    const withWork = store.sessionIdsWithWorkRepo();
    const patches: Array<{ sessionId: string; role: 'work'; url: string; root: string; name: string; evidenceKind: 'observed' }> = [];
    for (const row of allRows!) {
      if (withWork.has(row.id)) continue;
      if (!row.cwd || !row.cwd.startsWith('/') || row.cwd === home || row.cwd === '/' || row.cwd === '/tmp' || row.cwd === '/private/tmp' || row.cwd.startsWith('/var/folders/') || row.cwd.startsWith('/private/var/folders/')) continue;
      patches.push({ sessionId: row.id, role: 'work', url: row.cwd, root: row.cwd, name: basename(row.cwd), evidenceKind: 'observed' });
    }
    for (const patch of patches) store.appendSessionRepo(patch);
  } catch {
    /* cwd backfill is best-effort */
  }
  // ── 释放扫描阶段的大体量中间变量 ───────────────────────────────
  // allRows(2,861+ 行 × 15 字段)和 existingByFile(同一组对象的 Map 视图)
  // 在扫描循环、清理循环和 cwd 回填三处使用后到此不再需要。显式置空让 GC
  // 在后续 materialize/commit 归因等阶段有机会回收,否则它们作为闭包变量
  // 被 async 函数的 generator frame 持有到函数返回(实测减 ~5–10 MB 峰值
  // 叠加效应,更重要的是消除与 applySessionUsage 内部 listSessionRows 的重叠)。
  allRows = null;
  existingByFile = null;
  Bun.gc(true);
  scanTrace('release-scan-vars');
  // 目录和消息都已写入;必须在保留期清理删除旧水位之前确认修复状态。
  finishCodexRepair(store);

  // 库维护(有界,失败不拖垮扫描):磁盘上已不存在的孤儿水位(实测积累过
  // 359/1920 行)按存在性清理;消息按保留期裁剪,目录行永久保留。
  try {
    const statePaths = store.listSessionIndexStatePaths();
    const migrationMarkers = new Set<string>([
      ...ORIGIN_BACKFILL_STATE_PATHS,
      REDACT_BACKFILL_STATE_PATH,
      CODEX_SUBAGENT_REPAIR_STATE,
      ZSTD_OVER_CAP_REINDEX_STATE_PATH,
    ]);
    const deadStates = statePaths.filter((path) => !migrationMarkers.has(path) && pathPresence(path) === 'missing');
    if (deadStates.length > 0) store.deleteSessionIndexStates(deadStates);
    const scanPaths = store.listUsageScanFilePaths();
    const deadScans = scanPaths.filter((path) => pathPresence(path) === 'missing');
    if (deadScans.length > 0) store.deleteUsageScanFiles(deadScans);
    const retentionDays = options.messageRetentionDays
      ?? Number(process.env.PLANOFPLAN_MESSAGE_RETENTION_DAYS ?? 60);
    if (Number.isFinite(retentionDays) && retentionDays > 0) {
      store.pruneSessionDataBefore(Date.now() - retentionDays * DAY_MS);
    }
    // 库空间治理(INV-1329):空闲页超阈值才动手(未激活的老库一次性
    // auto_vacuum=INCREMENTAL + VACUUM,已激活的增量回收),并截断 WAL。
    // 均为 best-effort:库忙(BUSY)时留给下一轮扫描。
    const reclaimed = store.reclaimDbSpace();
    if (!reclaimed.skipped && reclaimed.afterBytes < reclaimed.beforeBytes) {
      console.error(`[maintenance] reclaimed ${Math.round((reclaimed.beforeBytes - reclaimed.afterBytes) / 1_048_576)}MB free pages (vacuum)`);
    }
    store.walCheckpoint();
  } catch {
    /* maintenance is best-effort */
  }
  scanTrace('maintenance-prune');
  applySessionUsage(store, since, until);
  scanTrace('usage-apply');
  // commit 归因(第二环):有界 git 调用(每 repo 一次 git log + timeout),
  // 失败不拖垮目录扫描。git 注入口透传(INV-2194):测试可传 null 关掉归因,
  // 不为 fixture 的非 git 临时目录付真 git 的时序抖动。
  try {
    await collectSessionCommits(store, { since, until, git: options.git === undefined ? undefined : options.git });
  } catch {
    /* commit attribution is best-effort */
  }
  // 交接回链(INV-1427):把 agent 交付后新起的接手会话链回 handoff 行。
  // 纯本地 join,失败不拖垮目录扫描
  try {
    linkHandoffTargets(store);
  } catch {
    /* handoff linking is best-effort */
  }
  // origin 归因:一次性 backfill(user_version <4 时跑,重读 codex 文件头 +
  // claude 路径判断;dsh/factory 是独立哨兵的二次 pass)+ 每轮 herdr 升级。
  // 单文件读、有界,失败不拖垮目录扫描
  try {
    backfillSessionOrigins(store);
    backfillDshFactoryOrigins(store);
    applyHerdrOrigin(store);
  } catch {
    /* origin attribution is best-effort */
  }
  // projects 实体物化(IA 第一步):从 session_repos 增量 upsert,幂等
  try {
    store.materializeProjects();
  } catch {
    /* project materialization is best-effort */
  }
  // Agent 记忆只读索引(INV-3747):Claude auto-memory 与 Codex learned memory。
  // 来源会话靠 sessions 行反查,所以放在会话扫描之后;失败不拖垮目录扫描
  scanTrace('agent-memory');
  try {
    indexAgentMemories(store, { claudeRoot: options.claudeMemoryRoot, codexRoot: options.codexMemoryRoot });
  } catch {
    /* agent memory indexing is best-effort */
  }
  // Launch 边物化(IA 第二步):claude parent 补链 + parent_id → 边 +
  // plugin:claude 回链,幂等
  try {
    materializeSessionLinks(store);
  } catch {
    /* launch link materialization is best-effort */
  }
  // 需求实体物化(IA 第三步):user 消息流规则抽取 + span 级项目归因,
  // 全量重导,确定性 id,幂等
  scanTrace('origin-attr');
  try {
    materializeRequirements(store);
    // 需求 LLM 精炼(显式 opt-in + 已配置 LLM 才生效;每轮限量,best-effort)
    try {
      const llmCfg = loadConfig().llm ?? { provider: null as never, model: null as never };
      await refineRequirements(store, llmCfg);
    } catch {
      /* refinement is best-effort */
    }
  } catch {
    /* requirement materialization is best-effort */
  }
  // 计划态物化(计划研究 §5.3):TodoWrite 消息快照(纯库内)+ plan 文件
  // 扫盘(mtime 门控,增量快照)
  scanTrace('launch-links');
  try {
    materializeTodoSnapshots(store);
    materializeProgressNotes(store);
  } catch {
    /* todo snapshot materialization is best-effort */
  }
  try {
    materializePlanFiles(store, { spotlight: false });
  } catch {
    /* plan file materialization is best-effort */
  }
  scanTrace('plan-files');
  return scanned;
}

function sessionStubsFromUsage(
  store: Store,
  since: number,
  until: number,
  knownIds: Set<string>,
): SessionRecord[] {
  const stubs = new Map<string, SessionRecord>();
  for (const record of store.iterateUsageRecords(since, until)) {
    if (record.source !== 'local' || !record.sessionId) continue;
    // subagents/ 来源的消耗(如 workbuddy agent-*.jsonl)不建目录 stub:
    // 行内 sessionId 是子 agent 运行 id,建了只会得到无标题孤儿行;
    // token 仍进全局/按日/provider 聚合。claude 的 subagent 有目录正式行,
    // knownIds 已过滤,不走这里。
    if (record.sourceFile?.includes('/subagents/')) continue;
    const provider = catalogProviderOf(record.provider);
    const id = sessionKey(provider, record.sessionId);
    if (knownIds.has(id)) continue;
    const existing = stubs.get(id);
    const updatedAt = Math.max(existing?.updatedAt ?? 0, record.timestamp);
    const startedAt = Math.min(existing?.startedAt ?? record.timestamp, record.timestamp);
    stubs.set(id, attachGit({
      id,
      provider,
      nativeId: record.sessionId,
      cwd: existing?.cwd ?? record.project ?? null,
      title: existing?.title ?? null,
      sourceFile: existing?.sourceFile ?? record.sourceFile ?? null,
      startedAt,
      updatedAt,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: null,
      seenAt: Date.now(),
    }));
  }
  return [...stubs.values()];
}

interface TokenAgg {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
}

function addAgg(map: Map<string, TokenAgg>, key: string, record: {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
}): void {
  const cur = map.get(key) ?? {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: null,
  };
  cur.inputTokens += record.inputTokens;
  cur.outputTokens += record.outputTokens;
  cur.totalTokens += record.totalTokens;
  if (record.estimatedCostUsd != null) {
    cur.estimatedCostUsd = (cur.estimatedCostUsd ?? 0) + record.estimatedCostUsd;
  }
  map.set(key, cur);
}

function applySessionUsage(store: Store, since: number, until: number, sessions?: SessionRecord[]): void {
  const byId = new Map<string, TokenAgg>();
  const byFile = new Map<string, TokenAgg>();
  // 流式聚合(INV-1329):90 天窗口 ~10 万行不再物化成数组,聚合 map 的
  // 规模由 session 数决定,与窗口长度无关。迭代完成前不写库。
  for (const record of store.iterateUsageRecords(since, until)) {
    if (record.source !== 'local') continue;
    const provider = catalogProviderOf(record.provider);
    if (record.sessionId) addAgg(byId, sessionKey(provider, record.sessionId), record);
    if (record.sourceFile) addAgg(byFile, record.sourceFile, record);
  }
  const patches: Array<{
    id: string;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostUsd: number | null;
  }> = [];
  // 复用调用方已持有的 session 行,避免重复 listSessionRows() 全表加载
  // (2,861+ 行 × 15 字段,与 allRows 同时活在堆上白白多占一份)
  const correctedValue = store.getMaintenanceState('codex_usage_attribution_sessions');
  const corrected = new Set<string>(correctedValue ? JSON.parse(correctedValue) as string[] : []);
  const rows = sessions ?? store.listSessionRows();
  for (const session of rows) {
    const fileThread = session.provider === 'codex' ? codexThreadFromPath(session.sourceFile) : null;
    // 保留下来的旧父会话可能仍指向子线程文件,不能通过文件回退继承子线程的用量。
    const otherCodexThread = fileThread !== null && fileThread.toLowerCase() !== session.nativeId.toLowerCase();
    const agg = byId.get(session.id)
      ?? (session.sourceFile && !otherCodexThread ? byFile.get(session.sourceFile) : undefined);
    if (!agg) {
      if (corrected.has(session.id)) {
        const remaining = store.db.query(
          "SELECT 1 FROM usage_records WHERE provider = 'codex' AND source = 'local' AND session_id = ? LIMIT 1",
        ).get(session.nativeId);
        if (!remaining) patches.push({
          id: session.id, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null,
        });
      }
      continue;
    }
    patches.push({
      id: session.id,
      inputTokens: agg.inputTokens,
      outputTokens: agg.outputTokens,
      totalTokens: agg.totalTokens,
      estimatedCostUsd: agg.estimatedCostUsd,
    });
  }
  store.updateSessionTokens(patches);
  if (correctedValue) store.setMaintenanceState('codex_usage_attribution_sessions', '');
}

export function buildSessionList(
  sessions: SessionRecord[],
  options: {
    since: number;
    until: number;
    generatedAt?: number;
    requirements?: Map<string, string>;
    /** requirement 的 §1.5 origin 分级(图谱节点着色)。 */
    requirementLevels?: Map<string, string>;
    commits?: SessionCommit[];
    /** true 时图谱包含 subagent 派工 session(默认排除,见其「需求」是派工 prompt)。 */
    includeSubagents?: boolean;
    /** false 时跳过 buildWorkGraph(列表接口瘦身,INV-2208);默认 true 保持向后兼容。 */
    includeGraph?: boolean;
  },
): SessionList {
  const inWindow = sessions.filter((session) => (
    session.updatedAt >= options.since && session.updatedAt < options.until
  ));
  const byProvider = new Map<string, number>();
  const byProject = new Map<string, number>();
  for (const session of inWindow) {
    byProvider.set(session.provider, (byProvider.get(session.provider) ?? 0) + 1);
    for (const project of sessionProjectNames(session)) {
      byProject.set(project, (byProject.get(project) ?? 0) + 1);
    }
  }
  const sorted = inWindow.sort((a, b) => b.updatedAt - a.updatedAt);
  let indexedAt: number | null = null;
  for (const session of sessions) {
    if (indexedAt == null || session.seenAt > indexedAt) indexedAt = session.seenAt;
  }
  return {
    generatedAt: options.generatedAt ?? Date.now(),
    since: options.since,
    until: options.until,
    sessions: sorted,
    byProvider: [...byProvider.entries()]
      .map(([provider, count]) => ({ provider, count }))
      .sort((a, b) => b.count - a.count || a.provider.localeCompare(b.provider)),
    byProject: [...byProject.entries()]
      .map(([project, count]) => ({ project, count }))
      .sort((a, b) => b.count - a.count || a.project.localeCompare(b.project)),
    graph: options.includeGraph === false
      ? { projects: [], nodes: [], edges: [] }
      : buildWorkGraph(
        sorted,
        options.requirements,
        options.commits,
        options.includeSubagents ?? false,
        options.requirementLevels,
      ),
    indexedAt,
    indexStatus: 'idle',
  };
}
