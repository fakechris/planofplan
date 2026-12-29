/**
 * Orbital 工作区只读源(INV-1254)。
 *
 * Orbital(zqiren,GPL-3.0)把一个项目的全部状态落在工作区的 plain files 里
 * (钉定提交 bc206f7a;这里只借协议事实,不复制代码):
 * - `<workspace>/orbital/` 是标志目录(agent/project_paths.py:60-70);
 * - `sessions/<session_uuid>.jsonl`:append-only,一行一 JSON,首行固定
 *   `role:"meta" / event:"session_start"` 身份头(agent/session.py:378-389)。
 *   其后 role = user / assistant / system / tool,assistant 的 tool_calls 是
 *   OpenAI 形态({id, type:"function", function:{name, arguments}});
 *   `role:"meta"` 行(model_swap / sub_agent_thread …)是取证元数据,不是对话
 *   (session.py:704-723);会话名落在 session_start 记录的 name 字段上,由首条
 *   用户输入截断而来(session.py:539-548)。timestamp 是 UTC ISO 8601
 *   (session.py:27-29),Python isoformat 可能带 6 位小数秒。
 * - `queue.json`:QueueState{version, state: running|paused|idle, items[],
 *   paused_until, pause_reason}(queue/models.py:90-111);ItemRecord /
 *   AttemptRecord 见 models.py:55-87。
 * - `ASKS.md`:append-only 事件日志,一行一事件(agent/asks.py:19-32):
 *   `- open <id> <YYYY-MM-DD> [due:…] <text>` /
 *   `- done|dropped|reopen <id> <date> by:<who> <note>`;
 *   一个 ask 的状态 = 它的最后一个事件(asks.py:288-317)。没有 id 的 open 行
 *   按与 Orbital 相同的办法得到确定性 id(asks.py:257-266),Orbital 下次落盘
 *   盖的 id 与这里看到的一致。
 * - `DECISIONS.md` 以 `## ` 分条、`LESSONS.md` 以 `N.` 分条,标题行尾带
 *   `<!--mem id:… created:… touched:… tag:…-->`(memory_entries.py:98-101、364-410)。
 * - 项目注册表 `<data_dir>/projects.json`(daemon_v2/project_store.py:95),记录的
 *   `workspace` 键是工作区路径(api/routes/agents_v2.py:674)。记录里可能有别的
 *   字段(含历史遗留的敏感键),这里只取 workspace / name,不读、不存、不打日志。
 *
 * 两边都没有版本化的公共契约(models.py:7-9 只承诺"新字段加在尾部"),所以全部
 * 宽容解析:坏文件只丢该文件,不阻塞扫描。
 *
 * 只读:本模块对 orbital/ 零写入,只用 readFileSync / statSync / readdirSync,
 * 读文件头也只用只读方式打开 fd。
 */
import { createHash } from 'node:crypto';
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import type { AgentView } from './agent-status.ts';
import type { SessionMessageRow, SessionRecord } from './types.ts';
import { titleify } from './sessions.ts';
import { textRow, toolRow } from './transcript.ts';

const HEAD_BYTES = 256 * 1024;
/** 状态面读取的单文件上限:记忆文件有 Orbital 自己的预算,超过说明不是它写的。 */
const MAX_STATUS_FILE_BYTES = 2 * 1024 * 1024;
const ORBITAL_DIR = 'orbital';
/** 标志目录里至少要有其中一个,才算 Orbital 工作区(避免同名的无关目录)。 */
const MARKER_NAMES = new Set([
  'sessions', 'queue.json', 'ASKS.md', 'PROJECT_STATE.md', 'DECISIONS.md', 'LESSONS.md', 'INDEX.md',
  'ledger', 'sub_agents', 'skills',
]);

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** ISO 8601(可带 6 位小数秒)或秒 / 毫秒时间戳 → 毫秒;超出 Date 范围按未知。 */
function tsOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return Number.isFinite(new Date(ms).getTime()) ? ms : null;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  // JS 的日期解析只认毫秒:把 .123456 截成 .123
  const parsed = Date.parse(value.trim().replace(/(\.\d{3})\d+/, '$1'));
  return Number.isFinite(parsed) ? parsed : null;
}

function normDir(path: string): string {
  return path.replace(/\/+$/, '') || '/';
}

// ── 工作区识别 ──────────────────────────────────────────────────────

/** Orbital 的数据目录:显式 null 关闭;缺省取 AGENT_OS_DATA_DIR,再退回 ~/.orbital。 */
export function orbitalDataDir(override?: string | null): string | null {
  if (override === null) return null;
  if (override != null && override.trim()) return override;
  return process.env.AGENT_OS_DATA_DIR?.trim() || join(homedir(), '.orbital');
}

/** PLANOFPLAN_ORBITAL_ROOTS:路径分隔符隔开的候选根(本身是工作区,或其直接子目录里有)。 */
export function orbitalRootsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.PLANOFPLAN_ORBITAL_ROOTS ?? '').split(delimiter).map((s) => s.trim()).filter(Boolean);
}

export interface OrbitalWorkspace {
  workspace: string;
  orbitalDir: string;
  /** 注册表里的项目名;来自候选根时为 null。 */
  name: string | null;
  via: 'registry' | 'roots';
}

function isOrbitalDir(dir: string): boolean {
  try {
    if (!statSync(dir).isDirectory()) return false;
    return readdirSync(dir).some((name) => MARKER_NAMES.has(name));
  } catch {
    return false;
  }
}

/** 注册表记录里只取 workspace / name;目录已不存在的项目不收。 */
function registryProjects(dataDir: string): Array<{ workspace: string; name: string | null }> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dataDir, 'projects.json'), 'utf8'));
  } catch {
    return [];
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const out: Array<{ workspace: string; name: string | null }> = [];
  for (const value of Object.values(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const record = value as Record<string, unknown>;
    const workspace = str(record.workspace);
    if (!workspace || !isOrbitalDir(join(workspace, ORBITAL_DIR))) continue;
    out.push({ workspace, name: str(record.name) });
  }
  return out;
}

/**
 * 发现 Orbital 工作区:先读 Orbital 自己的项目注册表,再看候选根(候选根本身带
 * orbital/,或它的直接子目录带)。不去盲扫磁盘——Orbital 知道自己的项目在哪。
 * 不传 roots 时取 PLANOFPLAN_ORBITAL_ROOTS。
 */
export function discoverOrbitalWorkspaces(
  options: { roots?: string[] | null; dataDir?: string | null } = {},
): OrbitalWorkspace[] {
  const out: OrbitalWorkspace[] = [];
  const seen = new Set<string>();
  const add = (workspace: string, name: string | null, via: OrbitalWorkspace['via']): void => {
    const normalized = normDir(workspace);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    out.push({ workspace: normalized, orbitalDir: join(normalized, ORBITAL_DIR), name, via });
  };

  const dataDir = orbitalDataDir(options.dataDir);
  if (dataDir) {
    for (const project of registryProjects(dataDir)) add(project.workspace, project.name, 'registry');
  }

  for (const root of options.roots ?? orbitalRootsFromEnv()) {
    const base = normDir(root);
    if (isOrbitalDir(join(base, ORBITAL_DIR))) {
      add(base, null, 'roots');
      continue;
    }
    let entries;
    try {
      entries = readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const child = join(base, entry.name);
      if (isOrbitalDir(join(child, ORBITAL_DIR))) add(child, null, 'roots');
    }
  }
  return out;
}

export function isOrbitalSessionFile(name: string): boolean {
  return name.endsWith('.jsonl') && !name.startsWith('.');
}

// ── 会话文件 ────────────────────────────────────────────────────────

export interface OrbitalHead {
  /** meta 身份头的 session_uuid;没有身份头时为 null(由调用方退回文件名)。 */
  nativeId: string | null;
  /** session_start 行上的会话名(由首条用户输入截断而来),否则第一条用户输入。 */
  title: string | null;
  startedAt: number | null;
  model: string | null;
  provider: string | null;
  origin: string | null;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (
      block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
        ? (block as { text: string }).text : ''
    ))
    .join('\n');
}

/** 只读文件头:身份头(session_start 行,带会话名)+ 第一条用户输入(标题)。坏行跳过。 */
export function parseOrbitalHead(path: string): OrbitalHead {
  const head: OrbitalHead = { nativeId: null, title: null, startedAt: null, model: null, provider: null, origin: null };
  let titleFromName = false;
  let titleFromUser = false;
  let raw = '';
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = readSync(fd, buf, 0, HEAD_BYTES, 0);
    raw = buf.subarray(0, n).toString('utf8');
  } catch {
    return head;
  } finally {
    if (fd != null) closeSync(fd);
  }
  const lines = raw.split(/\r?\n/);
  if (!raw.endsWith('\n') && lines.length > 0) lines.pop(); // 尾部截断行
  for (const line of lines) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!value || typeof value !== 'object') continue;
    const record = value as Record<string, unknown>;
    if (head.startedAt == null) head.startedAt = tsOf(record.timestamp);
    if (record.role === 'meta') {
      // 身份字段只在 session_start 里;早于 event 字段的老文件,首条 meta 行就是它
      if (record.event === 'session_start' || record.event === undefined) {
        if (head.nativeId == null) head.nativeId = str(record.session_uuid) ?? str(record.session_id);
        if (head.model == null) head.model = str(record.model);
        if (head.provider == null) head.provider = str(record.provider);
        if (head.origin == null) head.origin = str(record.origin);
        // 会话名由首条用户消息截断而来,落在这条记录上(session.py:539-548)
        if (!titleFromName) {
          const name = str(record.name);
          if (name) {
            head.title = name;
            titleFromName = true;
          }
        }
      }
      continue;
    }
    if (record.role === 'user' && !titleFromName && !titleFromUser) {
      const text = contentText(record.content).trim();
      if (text) {
        head.title = text;
        titleFromUser = true;
      }
    }
    if (titleFromName && head.nativeId != null && head.startedAt != null) break;
  }
  return head;
}

export function extractOrbitalSession(path: string, mtimeMs: number): SessionRecord | null {
  let size: number;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return null;
    size = stat.size;
  } catch {
    return null;
  }
  if (size === 0) return null; // 延迟创建:没有第一条消息就不落盘
  const head = parseOrbitalHead(path);
  const nativeId = head.nativeId ?? basename(path).replace(/\.jsonl$/i, '');
  if (!nativeId) return null;
  // <workspace>/orbital/sessions/<file> → 工作区根
  const orbitalDir = dirname(dirname(path));
  const cwd = basename(orbitalDir) === ORBITAL_DIR ? dirname(orbitalDir) : null;
  return {
    id: `orbital:${nativeId}`,
    provider: 'orbital',
    nativeId,
    cwd,
    title: titleify(head.title ?? '') || null,
    sourceFile: path,
    startedAt: head.startedAt,
    updatedAt: mtimeMs,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: null,
    seenAt: Date.now(),
  };
}

/** 一行 record → 消息行。user / assistant 文本入索引,assistant 的 tool_calls 出工具行;
 *  system(注入的记忆块)、tool(工具结果正文)与 meta 行刻意不入索引。 */
export function messagesFromOrbitalRecord(
  sessionId: string,
  record: Record<string, unknown>,
  seq: number,
): SessionMessageRow[] {
  if (!record || typeof record !== 'object') return [];
  const role = record.role;
  if (role !== 'user' && role !== 'assistant') return [];
  const ts = tsOf(record.timestamp);
  const id = `${sessionId}:${seq}`;
  if (role === 'user') {
    const row = textRow(sessionId, id, seq, 'user', contentText(record.content), ts);
    return row ? [row] : [];
  }
  const rows: SessionMessageRow[] = [];
  const text = contentText(record.content);
  if (text.trim()) {
    const row = textRow(sessionId, `${id}:t`, seq, 'assistant', text, ts, str(record.model));
    if (row) rows.push(row);
  }
  const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
  calls.forEach((call, index) => {
    if (!call || typeof call !== 'object') return;
    const source = call as { function?: unknown; name?: unknown; arguments?: unknown; input?: unknown };
    // OpenAI 形态 {function:{name, arguments}};扁平的 {name, arguments} 也接
    const fn = source.function && typeof source.function === 'object'
      ? source.function as { name?: unknown; arguments?: unknown; input?: unknown }
      : source;
    const name = str(fn.name);
    if (!name) return;
    let input: unknown = fn.arguments ?? fn.input;
    if (typeof input === 'string') {
      try {
        input = JSON.parse(input);
      } catch {
        /* 非 JSON 入参(如 shell 命令)按原文本入行 */
      }
    }
    rows.push(toolRow(sessionId, `${id}:c${index}`, seq, name, input, ts));
  });
  return rows;
}

// ── queue.json ──────────────────────────────────────────────────────

export interface OrbitalQueueItem {
  id: string | null;
  content: string;
  /** queued / running / done / blocked;未知值原样保留,不猜。 */
  state: string | null;
  priority: number | null;
  agent: string | null;
  createdAt: string | null;
  attempts: number;
  /** 末次尝试的结局:completed / blocked / interrupted / cancelled;没结束为 null。 */
  lastOutcome: string | null;
  blockReason: string | null;
  blockReasonCode: string | null;
  summary: string | null;
  lastEndedAt: string | null;
  interruptedCount: number | null;
  reviewBeforeAdvance: boolean | null;
}

export interface OrbitalQueue {
  version: number | null;
  /** running / paused / idle。 */
  state: string | null;
  pausedUntil: string | null;
  pauseReason: string | null;
  items: OrbitalQueueItem[];
}

export function parseOrbitalQueue(raw: unknown): OrbitalQueue | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const queue = raw as Record<string, unknown>;
  const items = Array.isArray(queue.items) ? queue.items : [];
  return {
    version: num(queue.version),
    state: str(queue.state),
    pausedUntil: str(queue.paused_until),
    pauseReason: str(queue.pause_reason),
    items: items.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const record = item as Record<string, unknown>;
      const attempts = (Array.isArray(record.attempts) ? record.attempts : [])
        .filter((attempt): attempt is Record<string, unknown> => Boolean(attempt) && typeof attempt === 'object');
      const last = attempts[attempts.length - 1];
      return [{
        id: str(record.id),
        content: typeof record.content === 'string' ? record.content : '',
        state: str(record.state),
        priority: num(record.priority),
        agent: str(record.agent),
        createdAt: str(record.created_at),
        attempts: attempts.length,
        lastOutcome: last ? str(last.outcome) : null,
        blockReason: last ? str(last.block_reason) : null,
        blockReasonCode: last ? str(last.block_reason_code) : null,
        summary: last ? str(last.summary) : null,
        lastEndedAt: last ? str(last.ended_at) : null,
        interruptedCount: num(record.interrupted_count),
        reviewBeforeAdvance: typeof record.review_before_advance === 'boolean' ? record.review_before_advance : null,
      }];
    }),
  };
}

// ── ASKS.md ─────────────────────────────────────────────────────────

export interface OrbitalAsk {
  id: string;
  text: string;
  due: string | null;
  opened: string | null;
  state: 'open' | 'done' | 'dropped';
  updated: string | null;
  closedBy: string | null;
  note: string;
}

interface AskEvent {
  kind: 'open' | 'done' | 'dropped' | 'reopen';
  id: string | null;
  date: string | null;
  by: string | null;
  text: string;
  due: string | null;
}

const ASK_EVENT_RE = /^\s*[-*]\s+(open|done|dropped|reopen)(?=\s|$)(.*)$/;
// 规范形态的 open:id 与日期一起才算数——"- open facade redesign" 里的 facade 也是 6 位十六进制
const ASK_OPEN_HEAD_RE = /^\s*\[?([0-9a-fA-F]{6})\]?\s+(\d{4}-\d{2}-\d{2})(?=\s|$)/;
const ASK_CLOSE_ID_RE = /^\s*\[?([0-9a-fA-F]{6})\]?(?=\s|$)/;
const ASK_LEADING_DATE_RE = /^\s*(\d{4}-\d{2}-\d{2})(?=\s|$)/;
const ASK_LEADING_BY_RE = /^\s*by:(\S+)/;
const ASK_DUE_RE = /(?<!\S)\[?due:(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?)\]?(?!\S)/;

function oneLine(text: string | null | undefined): string {
  return (text ?? '').split(/\s+/).filter(Boolean).join(' ');
}

function validDate(value: string | null | undefined): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value ? value : null;
}

function parseAskEvent(line: string): AskEvent | null {
  const match = ASK_EVENT_RE.exec(line);
  if (!match) return null;
  const kind = match[1] as AskEvent['kind'];
  let rest = match[2] ?? '';
  if (kind === 'open') {
    let id: string | null = null;
    let date: string | null = null;
    const head = ASK_OPEN_HEAD_RE.exec(rest);
    if (head) {
      id = head[1]!.toLowerCase();
      date = validDate(head[2]);
      rest = rest.slice(head[0].length);
    }
    let due: string | null = null;
    const dueMatch = ASK_DUE_RE.exec(rest);
    if (dueMatch) {
      due = dueMatch[1] ?? null;
      rest = `${rest.slice(0, dueMatch.index)} ${rest.slice(dueMatch.index + dueMatch[0].length)}`;
    }
    return { kind, id, date, by: null, text: oneLine(rest), due };
  }
  const idMatch = ASK_CLOSE_ID_RE.exec(rest);
  if (!idMatch) return { kind, id: null, date: null, by: null, text: oneLine(rest), due: null };
  const id = idMatch[1]!.toLowerCase();
  rest = rest.slice(idMatch[0].length);
  let date: string | null = null;
  let by: string | null = null;
  for (;;) {
    const dateMatch = ASK_LEADING_DATE_RE.exec(rest);
    if (dateMatch && date === null) {
      date = validDate(dateMatch[1]);
      rest = rest.slice(dateMatch[0].length);
      continue;
    }
    const byMatch = ASK_LEADING_BY_RE.exec(rest);
    if (byMatch && by === null) {
      by = byMatch[1]!.toLowerCase();
      rest = rest.slice(byMatch[0].length);
      continue;
    }
    break;
  }
  return { kind, id, date, by, text: oneLine(rest), due: null };
}

/** 没有 id 的 open 行:按文本得到确定性 id(与 Orbital 落盘时盖的 id 一致),避开已占用的 id。 */
function syntheticAskId(text: string, taken: Set<string>): string {
  const base = oneLine(text).toLowerCase();
  for (let n = 0; ; n += 1) {
    const seed = n === 0 ? base : `${base}#${n}`;
    const candidate = createHash('sha1').update(`ask:${seed}`, 'utf8').digest('hex').slice(0, 6);
    if (!taken.has(candidate)) return candidate;
  }
}

function askEvents(content: string): AskEvent[] {
  const defined = new Set<string>();
  const events: AskEvent[] = [];
  const pending: Array<{ index: number; text: string }> = [];
  content.split('\n').forEach((rawLine) => {
    const event = parseAskEvent(rawLine.replace(/\r$/, ''));
    if (!event) return;
    if (event.kind === 'open' && event.id) defined.add(event.id);
    if (event.kind === 'open' && event.id === null && event.text) pending.push({ index: events.length, text: event.text });
    events.push(event);
  });
  for (const { index, text } of pending) {
    const id = syntheticAskId(text, defined);
    defined.add(id);
    events[index] = { ...events[index]!, id };
  }
  return events;
}

/** 把事件日志折叠成当前 ask 列表(按首次出现的顺序);状态 = 该 id 的最后一个事件。 */
export function foldOrbitalAsks(content: string | null): OrbitalAsk[] {
  if (!content) return [];
  const asks = new Map<string, OrbitalAsk>();
  for (const event of askEvents(content)) {
    if (event.kind === 'open') {
      if (!event.id || !event.text) continue;
      const current = asks.get(event.id);
      if (!current) {
        asks.set(event.id, {
          id: event.id, text: event.text, due: event.due, opened: event.date,
          state: 'open', updated: event.date, closedBy: null, note: '',
        });
      } else {
        // 同一 id 的第二个 open 等同 reopen
        current.state = 'open';
        current.updated = event.date ?? current.updated;
        current.closedBy = null;
        current.note = '';
      }
      continue;
    }
    const current = event.id ? asks.get(event.id) : undefined;
    if (!current) continue; // 关闭一个日志里没打开过的 ask
    if (event.kind === 'reopen') {
      current.state = 'open';
      current.updated = event.date ?? current.updated;
      current.closedBy = null;
      current.note = event.text;
    } else {
      // 没写 by: 的关闭来自 Orbital 之外,按"不是用户"处理
      current.state = event.kind;
      current.updated = event.date ?? current.updated;
      current.closedBy = event.by ?? 'agent';
      current.note = event.text;
    }
  }
  return [...asks.values()];
}

// ── DECISIONS.md / LESSONS.md ────────────────────────────────────────

export interface OrbitalMemoryEntry {
  id: string | null;
  created: string | null;
  touched: string | null;
  tag: string | null;
  title: string;
  body: string;
}

const MEM_META_RE = /\s*<!--\s*mem\s+(.*?)\s*-->\s*$/;
const DECISION_MARKER_RE = /^##\s+/;
const LESSON_MARKER_RE = /^\d+\.\s+/;

/** 标题行尾的 `<!--mem id:… created:… …-->`:取出的键值,与去掉注释的标题。 */
function splitMemMeta(line: string): { title: string; meta: Record<string, string> } {
  const match = MEM_META_RE.exec(line);
  if (!match) return { title: line.trim(), meta: {} };
  const meta: Record<string, string> = {};
  for (const token of (match[1] ?? '').split(/\s+/)) {
    const colon = token.indexOf(':');
    if (colon > 0) meta[token.slice(0, colon)] = token.slice(colon + 1);
  }
  return { title: line.slice(0, match.index).trim(), meta };
}

/** 条目级解析:DECISIONS 以 `## ` 分条,LESSONS 以 `N.` 分条;第一个标志之前的文字是前言。 */
export function parseOrbitalMemoryEntries(
  content: string | null,
  kind: 'decisions' | 'lessons',
): OrbitalMemoryEntry[] {
  if (!content) return [];
  const marker = kind === 'decisions' ? DECISION_MARKER_RE : LESSON_MARKER_RE;
  const entries: string[][] = [];
  let current: string[] | null = null;
  for (const line of content.split('\n')) {
    if (marker.test(line)) {
      current = [line];
      entries.push(current);
    } else if (current) {
      current.push(line);
    }
  }
  return entries.map((lines) => {
    const { title, meta } = splitMemMeta(lines[0]!.replace(marker, ''));
    return {
      id: meta.id ?? null,
      created: meta.created ?? null,
      touched: meta.touched ?? null,
      tag: meta.tag ?? null,
      title,
      body: lines.slice(1).join('\n').trim(),
    };
  });
}

// ── 工作区状态面(INV-184 消费) ─────────────────────────────────────

export interface OrbitalWorkspaceStatus extends OrbitalWorkspace {
  queue: OrbitalQueue | null;
  asks: OrbitalAsk[];
  decisions: OrbitalMemoryEntry[];
  lessons: OrbitalMemoryEntry[];
}

function readSmallFile(path: string): string | null {
  try {
    if (statSync(path).size > MAX_STATUS_FILE_BYTES) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function readJsonFile(path: string): unknown {
  const text = readSmallFile(path);
  if (text == null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 汇总一个工作区的队列 / asks / 记忆条目。文件缺失或损坏时对应部分为空,不报错。 */
export function readOrbitalWorkspaceStatus(workspace: OrbitalWorkspace): OrbitalWorkspaceStatus {
  const dir = workspace.orbitalDir;
  return {
    ...workspace,
    queue: parseOrbitalQueue(readJsonFile(join(dir, 'queue.json'))),
    asks: foldOrbitalAsks(readSmallFile(join(dir, 'ASKS.md'))),
    decisions: parseOrbitalMemoryEntries(readSmallFile(join(dir, 'DECISIONS.md')), 'decisions'),
    lessons: parseOrbitalMemoryEntries(readSmallFile(join(dir, 'LESSONS.md')), 'lessons'),
  };
}

export function orbitalWorkspaceStatuses(
  options: { roots?: string[] | null; dataDir?: string | null } = {},
): OrbitalWorkspaceStatus[] {
  const statuses = discoverOrbitalWorkspaces(options).map(readOrbitalWorkspaceStatus);
  // 桌面宠按 (source, name) 稳定占位:不同父目录下的同名工作区要能区分开,
  // 否则在槽位表里互相顶掉。注册表里的名字由 Orbital 保证唯一,只处理来自候选根的。
  const labelOf = (status: OrbitalWorkspaceStatus): string => status.name ?? basename(status.workspace);
  const counts = new Map<string, number>();
  for (const status of statuses) counts.set(labelOf(status), (counts.get(labelOf(status)) ?? 0) + 1);
  for (const status of statuses) {
    if (status.name != null || (counts.get(labelOf(status)) ?? 0) < 2) continue;
    status.name = `${basename(dirname(status.workspace))}/${labelOf(status)}`;
  }
  return statuses;
}

/** 刚完成的条目这么多毫秒内算"本轮完成待你审"。 */
const DONE_RECENT_MS = 10 * 60_000;

/**
 * 工作区 → 桌面宠 6 态(0 idle / 1 working / 2 needs-you / 3 review / 4 failed / 5 celebrate)。
 * 一个工作区至多一路:暂停 → 等用户;有卡住的条目 → 等用户;在跑 → 工作中;刚完成 → 待审;
 * 只剩 open ask → 等用户;空闲不进槽位(测不到的不瞎猜)。progress 恒为未知(255)。
 */
export function orbitalAgentViews(status: OrbitalWorkspaceStatus, now = Date.now()): AgentView[] {
  const name = (status.name ?? basename(status.workspace) ?? ORBITAL_DIR).slice(0, 16);
  const view = (state: number, text: string): AgentView[] => [{ source: 'orbital', name, state, progress: 255, text: text.slice(0, 32) }];
  const queue = status.queue;
  if (queue) {
    if (queue.state === 'paused') {
      const until = queue.pausedUntil ? `until ${queue.pausedUntil.slice(0, 16).replace('T', ' ')}`.trim() : '';
      return view(2, `paused: ${queue.pauseReason ?? (until ? until : 'user')}`);
    }
    const blocked = queue.items.find((item) => item.state === 'blocked');
    if (blocked) {
      return view(2, `blocked: ${blocked.blockReasonCode ?? blocked.blockReason ?? blocked.content}`.trim());
    }
    const running = queue.items.find((item) => item.state === 'running');
    if (running) return view(1, running.content);
    const needsReview = queue.items.find((item) => item.state === 'done' && item.reviewBeforeAdvance === true);
    if (needsReview) return view(3, `review: ${needsReview.content}`);
    const recent = queue.items
      .filter((item) => item.state === 'done' && item.lastEndedAt != null)
      .map((item) => ({ item, endedAt: tsOf(item.lastEndedAt) }))
      .filter((entry): entry is { item: OrbitalQueueItem; endedAt: number } => entry.endedAt != null && now - entry.endedAt <= DONE_RECENT_MS)
      .sort((a, b) => b.endedAt - a.endedAt)[0];
    if (recent) return view(3, `done: ${recent.item.content}`);
  }
  const open = status.asks.filter((ask) => ask.state === 'open');
  if (open.length > 0) return view(2, `asks: ${open.length} open — ${open[0]!.text}`);
  return [];
}
