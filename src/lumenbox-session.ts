/**
 * LumenBox(AgentBox)会话源(INV-3624)。
 *
 * L0 布局(实测 2026-12-27,FORMAT 3;对照 LumenBox 的 src/host/usage.ts、
 * src/agents/registry.ts、docs/05-data.md):
 * - `<home>/FORMAT`:home 的格式号,一个整数;没有文件是 0。比本版本读过的新就整体不读。
 * - `<home>/usage.jsonl`:用量台账,一次模型调用一行,`seq` 单调递增、跨重启与压缩保留。
 *   四段 token 本来就不重叠(inputTokens 不含缓存),带 `kind`(用途)与 `metering`。
 *   解析与续扫在 usage.ts(scanLumenBoxUsageLedger)。
 * - `<home>/agents/<agentId>/profile.json`:agent 身份(名字)。
 * - `<home>/agents/<agentId>/conversation.jsonl`:主会话 transcript;其余会话在
 *   `conversations/<id>.jsonl`(fork 在 `conversations/fork/`)。一行一个 JSON 对象:
 *   `{role, text, at}`(纯文本)、`{role:'assistant', kind:'blocks', blocks, at}`(正文 + tool_use)、
 *   `{role:'user', kind:'results', blocks, at}`(tool_result)、`{role:'user', kind:'summary', covers, text, at}`
 *   (压缩摘要)。只追加,不改写。
 * - `/new` 之后 transcript 分上下文 epoch:`<transcript>.epochs/<n>/<transcript 文件名>`,
 *   当前 epoch 记在 `<transcript>.epochs/state.json`。
 *
 * user 角色不等于用户原话:同事的唤醒(`[agent]` 开头)、定时器与 webhook 的提示、host 的续跑
 * 提示(`host: true` 或 `[from the host (…)]` 开头)都以 user 角色落盘,只有用户开启的回合带
 * `fromPerson`。与 zcode 的运行时注入(INV-3672)同一处理:这些不入 user 行。
 *
 * 这些文件不是 LumenBox 的稳定契约(它只把 audit export 与 ATIF 2.0 列为契约),所以处处防御:
 * 读不到、认不出就跳过,不抛。
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SessionMessageRow, SessionRecord } from './types.ts';
import { wholeMtimeMs } from './mtime.ts';
import { titleify } from './sessions.ts';
import { MESSAGE_PARSER_VERSION, MESSAGE_TEXT_MAX, textRow, toolRow } from './transcript.ts';

const DAY_MS = 86_400_000;
const HEAD_BYTES = 256 * 1024;

/** 本版本读过并核对过布局的最高 home 格式号。更高的整体跳过,等升级后再读。 */
export const LUMENBOX_HOME_FORMAT_MAX = 3;

export function lumenboxHome(): string {
  return process.env.AGENTBOX_HOME ?? join(homedir(), '.agentbox');
}

export function lumenboxAgentsRoot(root?: string): string {
  return process.env.AGENTBOX_AGENTS_DIR ?? join(root ?? lumenboxHome(), 'agents');
}

/** LumenBox 自己也认 AGENTBOX_USAGE_LOG 这个覆盖;显式传根时不认,测试靠根定位。 */
export function lumenboxUsagePath(root?: string): string {
  if (root == null && process.env.AGENTBOX_USAGE_LOG) return process.env.AGENTBOX_USAGE_LOG;
  return join(root ?? lumenboxHome(), 'usage.jsonl');
}

/** FORMAT 文件里的整数;没有文件是 0(LumenBox 的规定);不是整数返回 null。 */
export function readLumenBoxHomeFormat(root?: string): number | null {
  let text: string;
  try {
    text = readFileSync(join(root ?? lumenboxHome(), 'FORMAT'), 'utf8');
  } catch {
    return 0;
  }
  const trimmed = text.trim();
  if (!/^\d{1,9}$/.test(trimmed)) return null;
  return Number(trimmed);
}

export function lumenboxHomeReadable(root?: string): boolean {
  const format = readLumenBoxHomeFormat(root);
  return format != null && format <= LUMENBOX_HOME_FORMAT_MAX;
}

let warnedUnreadable = false;

/** 来源可读时 true;不可读(格式更新 / 不是整数)时只在进程里提醒一次并返回 false。 */
export function lumenboxSourceAvailable(root?: string): boolean {
  if (lumenboxHomeReadable(root)) return true;
  if (!warnedUnreadable) {
    warnedUnreadable = true;
    const format = readLumenBoxHomeFormat(root);
    console.error(format == null
      ? `[lumenbox] ${join(root ?? lumenboxHome(), 'FORMAT')} is not a whole number; skipping LumenBox usage and conversations`
      : `[lumenbox] home format ${format} is newer than this build reads (${LUMENBOX_HOME_FORMAT_MAX}); skipping LumenBox usage and conversations`);
  }
  return false;
}

// ── transcript 的发现与身份 ─────────────────────────────────────────

export interface LumenBoxTranscriptRef {
  agentId: string;
  /** `main` 是每个 agent 都有的那个会话;其余是会话 id(fork 是 `fork/<id>`)。 */
  conversation: string;
  /** `/new` 之后 transcript 分 epoch;没有 `.epochs` 目录时为 null。 */
  epoch: number | null;
}

/**
 * 路径 → transcript 身份。只看路径的结构,不需要知道根在哪:
 * `<agentId>/conversation.jsonl`、`<agentId>/conversations/…/<id>.jsonl`,
 * 以及它们各自的 `<文件名>.epochs/<n>/<文件名>`。heard / memory / 其它文件返回 null。
 */
interface LocatedTranscript {
  segments: string[];
  /** transcript 本身在 segments 里的下标(分 epoch 时是它的 `.epochs` 目录)。 */
  transcriptAt: number;
  epoch: number | null;
}

/** 按路径结构定位 transcript;不是 transcript 返回 null。 */
function locateTranscript(path: string): LocatedTranscript | null {
  if (!path.endsWith('.jsonl') || path.endsWith('.heard.jsonl')) return null;
  const segments = path.split('/');
  const fileIndex = segments.length - 1;
  let transcriptAt = fileIndex;
  let epoch: number | null = null;
  const epochDir = segments[fileIndex - 2];
  if (epochDir != null && epochDir.endsWith('.epochs') && /^\d+$/.test(segments[fileIndex - 1] ?? '')) {
    // `<transcript>.epochs/<n>/<transcript 的文件名>`:三层缺一不可。
    if (epochDir !== `${segments[fileIndex]}.epochs`) return null;
    epoch = Number(segments[fileIndex - 1]);
    transcriptAt = fileIndex - 2;
  }
  return { segments, transcriptAt, epoch };
}

export function lumenboxTranscriptIdentity(path: string): LumenBoxTranscriptRef | null {
  const located = locateTranscript(path);
  if (!located) return null;
  const { segments, transcriptAt, epoch } = located;
  const transcriptName = segments[transcriptAt]!.replace(/\.epochs$/, '');
  const conversationsAt = segments.lastIndexOf('conversations');
  if (conversationsAt >= 1 && conversationsAt < transcriptAt) {
    const conversation = segments.slice(conversationsAt + 1, transcriptAt + 1).join('/').replace(/\.jsonl$/, '');
    if (!conversation || conversation.endsWith('/')) return null;
    return { agentId: segments[conversationsAt - 1]!, conversation, epoch };
  }
  if (transcriptName !== 'conversation.jsonl' || transcriptAt < 1) return null;
  return { agentId: segments[transcriptAt - 1]!, conversation: 'main', epoch };
}

/** agents 根下的全部 transcript,mtime 在窗口附近的才收(与其它 provider 同规则)。 */
export function lumenboxTranscriptFiles(agentsRoot: string, since: number): string[] {
  if (!existsSync(agentsRoot)) return [];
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
      } else if (entry.isFile() && entry.name.endsWith('.jsonl') && lumenboxTranscriptIdentity(path) != null) {
        try {
          if (wholeMtimeMs(statSync(path)) >= since - 2 * DAY_MS) files.push(path);
        } catch {
          /* rotated */
        }
      }
    }
  };
  visit(agentsRoot);
  return files.sort();
}

/** watcher 用:agents 根下只有 transcript 的追加才值得重扫,memory / 配置版本 / 站立文件不算。 */
export function lumenboxWatchRelevant(path: string): boolean {
  const root = lumenboxAgentsRoot();
  if (!path.startsWith(`${root}/`)) return true;
  return lumenboxTranscriptIdentity(path) != null;
}

function agentNameOf(agentDir: string): string | null {
  try {
    const profile = JSON.parse(readFileSync(join(agentDir, 'profile.json'), 'utf8')) as { name?: unknown };
    return typeof profile.name === 'string' && profile.name.trim() ? profile.name.trim() : null;
  } catch {
    return null;
  }
}

/** 当前上下文 epoch(state.json 的 epoch);读不了返回 null。 */
function currentEpochOf(transcriptDir: string, file: string): number | null {
  try {
    const state = JSON.parse(readFileSync(join(transcriptDir, `${file}.epochs`, 'state.json'), 'utf8')) as { epoch?: unknown };
    return typeof state.epoch === 'number' && Number.isInteger(state.epoch) ? state.epoch : null;
  } catch {
    return null;
  }
}

// ── user 角色条目的分类 ─────────────────────────────────────────────

// 与 LumenBox model-text.ts 的 HOST_OPENINGS、textChannel 同一套开头。
const HOST_OPENINGS: readonly RegExp[] = [/^<host_notification\b/, /^\[from the host \(/];
const NON_PERSON_CUES = ['[agent]', '[template setup]', '[first run]'];
/** 用户原话与同一回合里同事消息之间的分隔线(LumenBox compaction.ts 的 WAKE_BOUNDARY)。 */
const WAKE_BOUNDARY = '\n\n---\n\n[agent]';

/** 一条 user 角色的纯文本条目是不是用户原话;不是返回 null。没有标注的旧记录照旧算。 */
export function lumenBoxUserClass(entry: Record<string, unknown>): 'user' | null {
  if (entry.host === true) return null;
  const text = entry.text;
  if (typeof text !== 'string') return null;
  if (NON_PERSON_CUES.some((cue) => text.startsWith(cue))) return null;
  if (HOST_OPENINGS.some((pattern) => pattern.test(text))) return null;
  return 'user';
}

function beforeWake(text: string): string {
  const boundary = text.indexOf(WAKE_BOUNDARY);
  return boundary === -1 ? text : text.slice(0, boundary);
}

function entryText(entry: Record<string, unknown>): string {
  if (typeof entry.text === 'string') return entry.text;
  if (!Array.isArray(entry.blocks)) return '';
  // 只取正文块:一个 blocks 条目里正文与 tool_use 交错,工具块不占行。
  return entry.blocks
    .map((block) => (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
      && typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : ''))
    .filter((text) => text.trim() !== '')
    .join('\n');
}

export interface LumenBoxHead {
  startedAt: number | null;
  /** 首条用户原话的第一行。 */
  firstPersonLine: string | null;
  /** 没有用户原话时退回首条助手正文的第一行。 */
  firstAssistantLine: string | null;
}

/** 只读文件头:起止时间与标题用,不碰正文全文。 */
export function parseLumenBoxHead(path: string): LumenBoxHead {
  const head: LumenBoxHead = { startedAt: null, firstPersonLine: null, firstAssistantLine: null };
  let fd: number | null = null;
  let raw = '';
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
  const lines = raw.split('\n');
  if (!raw.endsWith('\n') && lines.length > 0) lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue; // truncated head line
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    if (head.startedAt == null && typeof entry.at === 'string') {
      const parsed = Date.parse(entry.at);
      if (Number.isFinite(parsed)) head.startedAt = parsed;
    }
    if (typeof entry.kind === 'string' && entry.kind !== 'blocks') continue; // 摘要与工具结果不做标题
    const firstLine = entryText(entry).split('\n')[0]?.trim() ?? '';
    if (!firstLine) continue;
    if (entry.role === 'user') {
      if (head.firstPersonLine == null && lumenBoxUserClass(entry) === 'user') head.firstPersonLine = beforeWake(firstLine);
    } else if (entry.role === 'assistant' && head.firstAssistantLine == null) {
      head.firstAssistantLine = firstLine;
    }
  }
  return head;
}

export function extractLumenBoxSession(path: string, mtimeMs: number): SessionRecord | null {
  const located = locateTranscript(path);
  if (!located) return null;
  const ref = lumenboxTranscriptIdentity(path);
  if (!ref) return null;
  const { segments, transcriptAt, epoch } = located;
  const conversationsAt = segments.lastIndexOf('conversations');
  const agentAt = conversationsAt >= 1 && conversationsAt < transcriptAt ? conversationsAt - 1 : transcriptAt - 1;
  const transcriptDir = segments.slice(0, transcriptAt).join('/');
  const transcriptName = segments[transcriptAt]!.replace(/\.epochs$/, '');
  const head = parseLumenBoxHead(path);
  // 当前 epoch 沿用会话 id(用量行按会话挂账);更早的 epoch 各自成会话。
  const base = `${ref.agentId}:${ref.conversation}`;
  const nativeId = epoch != null && currentEpochOf(transcriptDir, transcriptName) !== epoch
    ? `${base}#e${epoch}`
    : base;
  const line = head.firstPersonLine ?? head.firstAssistantLine;
  const agentName = agentNameOf(segments.slice(0, agentAt + 1).join('/'));
  const titleSource = line ? (agentName ? `${agentName} · ${line}` : line) : '';
  return {
    id: `lumenbox:${nativeId}`,
    provider: 'lumenbox',
    nativeId,
    cwd: null,
    title: titleify(titleSource) || null,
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

// ── transcript 条目 → 消息行(sessions.ts 的通用流式路径经 messagesFromRecord 调用) ──

/** 不入索引的条目的计数(不认识的类别、host 写的 user 条目、工具结果),排障用。 */
export const lumenboxTranscriptCounters = { hostAuthored: 0, results: 0, unrecognized: 0 };

export function resetLumenBoxTranscriptCounters(): void {
  lumenboxTranscriptCounters.hostAuthored = 0;
  lumenboxTranscriptCounters.results = 0;
  lumenboxTranscriptCounters.unrecognized = 0;
}

function tsOf(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 一条 transcript 条目 → 消息行。seq 是源文件里的绝对行号(1 起);一个条目里的多个块用
 * 块下标区分(`<seq>:<块下标>`)。tool_result 正文不入库(与其它 provider 一致);
 * 压缩摘要入 role='system' / kind='summary'。
 */
export function messagesFromLumenBoxEntry(sessionId: string, entry: Record<string, unknown>, seq: number): SessionMessageRow[] {
  const role = entry.role === 'user' ? 'user' : entry.role === 'assistant' ? 'assistant' : null;
  const kind = typeof entry.kind === 'string' ? entry.kind : null;
  const ts = tsOf(entry.at);
  const id = `${sessionId}:${seq}`;
  if (kind === 'summary') {
    if (role !== 'user' || typeof entry.text !== 'string') {
      lumenboxTranscriptCounters.unrecognized += 1;
      return [];
    }
    const clipped = entry.text.length > MESSAGE_TEXT_MAX ? `${entry.text.slice(0, MESSAGE_TEXT_MAX)}…` : entry.text;
    const row: SessionMessageRow = {
      id, sessionId, seq, role: 'system', kind: 'summary', toolName: null,
      // 可搜(FTS 含 summary),但不是用户原话——与 claude / zcode 的压缩摘要同口径。
      text: clipped, fullText: entry.text, parserVersion: MESSAGE_PARSER_VERSION,
      timestamp: ts, model: null, inputTokens: null, outputTokens: null,
    };
    return entry.text.trim() ? [row] : [];
  }
  if (kind === 'blocks') {
    if (role !== 'assistant' || !Array.isArray(entry.blocks)) {
      lumenboxTranscriptCounters.unrecognized += 1;
      return [];
    }
    const rows: SessionMessageRow[] = [];
    const text = entryText(entry).trim();
    const textRowValue = text ? textRow(sessionId, id, seq, 'assistant', text, ts) : null;
    if (textRowValue) rows.push(textRowValue);
    entry.blocks.forEach((block, index) => {
      if (!block || typeof block !== 'object') return;
      const item = block as Record<string, unknown>;
      if (item.type !== 'tool_use') return;
      const name = typeof item.name === 'string' && item.name ? item.name : 'tool';
      rows.push(toolRow(sessionId, `${id}:${index}`, seq, name, item.input, ts));
    });
    return rows;
  }
  if (kind === 'results') {
    // tool_result 正文不入库;只留计数。
    if (role === 'user' && Array.isArray(entry.blocks)) lumenboxTranscriptCounters.results += 1;
    else lumenboxTranscriptCounters.unrecognized += 1;
    return [];
  }
  if (kind != null) {
    // 将来新增的条目类别:不猜,跳过并计数。
    lumenboxTranscriptCounters.unrecognized += 1;
    return [];
  }
  if (role === 'assistant') {
    if (typeof entry.text !== 'string') {
      lumenboxTranscriptCounters.unrecognized += 1;
      return [];
    }
    const row = textRow(sessionId, id, seq, 'assistant', entry.text, ts);
    return row ? [row] : [];
  }
  if (role === 'user') {
    if (typeof entry.text !== 'string') {
      lumenboxTranscriptCounters.unrecognized += 1;
      return [];
    }
    if (lumenBoxUserClass(entry) !== 'user') {
      lumenboxTranscriptCounters.hostAuthored += 1;
      return [];
    }
    // 分隔线之后是同一回合里同事的消息,不是用户的。
    const row = textRow(sessionId, id, seq, 'user', beforeWake(entry.text), ts);
    return row ? [row] : [];
  }
  lumenboxTranscriptCounters.unrecognized += 1;
  return [];
}
