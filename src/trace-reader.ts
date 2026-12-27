/**
 * 会话轨迹的读取层(INV-3625):L1 索引 + 用量台账 + 原生日志 → trace-model 装配。
 *
 * web 的 GET /api/sessions/:id/trace 与 MCP 的 read_session(view=trace)都走 readSessionTrace,
 * 所以两处拿到的是同一份投影;隐藏与墓碑会话在这里一并拒绝。全部只读。
 *
 * 读取方式:
 * - 索引行逐行流式读取,算完 SourceRef 就丢掉正文,内存里只留元数据;不重新解析 L0 文件。
 * - 台账按 session_id 取(idx_usage_records_session)。
 * - zcode 的原生日志是一个 sqlite(全部 session 同库):按 session 索引只取这个会话自己的 message
 *   与 part,拿到消息边界、原生起止与工具结果。读不到(文件不在、库损坏)就退回索引 + 台账。
 */
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import type { Store } from './db.ts';
import { iterateMessageEvidenceRows, sourceRef } from './message-evidence.ts';
import type { SessionRecord } from './types.ts';
import {
  assembleSessionTrace,
  planIndexTrace,
  type SessionTrace,
  type TraceAttachRule,
  type TraceBoundaryEvent,
  type TraceCallSource,
  type TraceError,
  type TraceIndexRow,
  type TraceLedgerSource,
  type TraceTurn,
} from './trace-model.ts';

export type TraceReadCode = 'SESSION_NOT_FOUND' | 'SESSION_HIDDEN' | 'INVALID_ARGUMENT';

export class TraceReadError extends Error {
  constructor(public readonly code: TraceReadCode, message: string, public readonly status: 400 | 404 = 404) {
    super(message);
  }
}

/** 轨迹出口对隐藏与墓碑会话不可见:HTTP 与 MCP 共用这一个判定。 */
export function sessionForTrace(store: Store, sessionId: string): SessionRecord {
  const session = store.getSession(sessionId);
  if (!session) {
    throw new TraceReadError('SESSION_NOT_FOUND', `session not found: ${sessionId} (use session_search to find the id first)`);
  }
  const meta = store.getSessionUserMetaMap().get(sessionId);
  if (meta?.hidden || meta?.deletedAt != null) {
    throw new TraceReadError('SESSION_HIDDEN', `session is hidden by the user: ${sessionId}`);
  }
  return session;
}

/** 用户消息预览的长度上限:只是给回合起个标题,不是正文出口(正文走 read_message)。 */
export const TRACE_PREVIEW_MAX = 160;
/** 一页最多多少个回合。 */
export const TRACE_LIMIT_MAX = 100;

/**
 * 索引行怎样归到一次调用上:所有走索引的 provider 同一条规则——台账行是骨干,两次完成之间的输出行归给
 * 后一次完成。依据见 trace-model.ts 的 planIndexTrace(claude 一次响应写成多行、各行时刻不同)。
 */
const INDEX_RULE: TraceAttachRule = { match: 'next-completion', groupBy: 'timestamp' };

// ---- 台账 --------------------------------------------------------------------------------

interface LedgerRow {
  provider: string;
  model: string;
  timestamp: number;
  input_tokens: number;
  cached_input_tokens: number;
  cache_creation_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
}

function readLedger(store: Store, session: SessionRecord): TraceLedgerSource[] {
  const rows = store.db.query(
    `SELECT provider, model, timestamp, input_tokens, cached_input_tokens, cache_creation_input_tokens,
            output_tokens, reasoning_output_tokens
     FROM usage_records WHERE session_id = ? ORDER BY timestamp, id`,
  ).all(session.nativeId) as LedgerRow[];
  // 台账里的 provider 名可与目录里的差一个后缀(grok ↔ grok-cli、kimi ↔ kimi-cli);别的 provider
  // 即使 session id 撞上也不是这个会话的用量。
  return rows
    .filter((row) => row.provider === session.provider || row.provider.startsWith(`${session.provider}-`))
    .map((row) => ({
      inputTokens: row.input_tokens,
      cachedInputTokens: row.cached_input_tokens,
      cacheCreationInputTokens: row.cache_creation_input_tokens,
      outputTokens: row.output_tokens,
      reasoningOutputTokens: row.reasoning_output_tokens,
      endAt: row.timestamp,
      model: row.model,
    }));
}

// ---- 索引行 ------------------------------------------------------------------------------

interface IndexRead {
  rows: TraceIndexRow[];
  /** 用户消息 id → 预览;preview 为 0 时是空表。 */
  previews: Map<string, string>;
  parserVersion: number | null;
}

function readIndex(store: Store, sessionId: string, previewMax: number): IndexRead {
  const rows: TraceIndexRow[] = [];
  const previews = new Map<string, string>();
  let parserVersion: number | null = null;
  for (const row of iterateMessageEvidenceRows(store, sessionId)) {
    const ref = sourceRef(row);
    if (row.parserVersion != null && (parserVersion == null || row.parserVersion > parserVersion)) {
      parserVersion = row.parserVersion;
    }
    if (previewMax > 0 && row.role === 'user') {
      const text = (row.fullText ?? row.text ?? '').replace(/\s+/g, ' ').trim();
      if (text) previews.set(row.id, text.length > previewMax ? `${text.slice(0, previewMax)}…` : text);
    }
    rows.push({
      seq: row.seq,
      role: row.role,
      kind: row.kind,
      toolName: row.toolName,
      timestamp: row.timestamp,
      model: row.model,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      sourceRef: ref,
    });
  }
  return { rows, previews, parserVersion };
}

// ---- zcode 原生日志 ----------------------------------------------------------------------

/** 从 zcode 原生 JSON 里由 SQLite 抽出的消息字段(不把整条 data 读进 JS:工具输入输出很大)。 */
interface ZcodeMessageRow {
  id: string;
  role: unknown;
  created: unknown;
  completed: unknown;
  model: unknown;
  finish: unknown;
  error_name: unknown;
  error_data: unknown;
  input: unknown;
  output: unknown;
  reasoning: unknown;
  cache_read: unknown;
  cache_write: unknown;
  origin: unknown;
  kind: unknown;
}

interface ZcodePartRow {
  id: string;
  message_id: string;
  type: unknown;
  tool: unknown;
  status: unknown;
  error: unknown;
  start: unknown;
  end: unknown;
}

/** zcode 报告的完成原因里,这三个是一次成功的调用(stop = 最终答复,其余 = 请求工具)。 */
const ZCODE_OK_FINISH: ReadonlySet<string> = new Set(['tool-calls', 'stop', 'completed']);
/** 还没完成的消息(工具还在跑)给台账对齐留的窗口上限。 */
const IN_FLIGHT_WINDOW_MS = 10 * 60_000;
const ERROR_TEXT_MAX = 500;

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clip(text: string, max = ERROR_TEXT_MAX): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function errorOf(name: unknown, data: unknown): TraceError {
  return {
    name: typeof name === 'string' ? clip(name) : null,
    code: null,
    message: typeof data === 'string' ? clip(data) : data != null ? clip(JSON.stringify(data)) : null,
  };
}

/**
 * 给原生 part 一个与索引 seq 同一尺度的位置:入了索引的 part 用它的 seq;没入索引的(推理、step 标记、
 * 被过滤的文本)按它在前后两个已索引 part 之间的次序均匀插值。位置沿原生顺序严格递增,所以调用与
 * 用户消息可以直接比位置,不必依赖时间(用户在工具运行期间排队的消息,其创建时刻可早于上一步的完成)。
 */
function positionsFor(ids: string[], indexed: ReadonlyMap<string, TraceIndexRow>): number[] {
  const seqs = ids.map((id) => indexed.get(id)?.seq ?? null);
  const positions = new Array<number>(ids.length);
  let i = 0;
  while (i < ids.length) {
    if (seqs[i] != null) {
      positions[i] = seqs[i]!;
      i += 1;
      continue;
    }
    let j = i;
    while (j < ids.length && seqs[j] == null) j += 1;
    const last = i > 0 ? positions[i - 1]! : 0;
    const next = j < ids.length ? seqs[j]! : last + 1;
    for (let k = 0; k < j - i; k += 1) positions[i + k] = last + ((next - last) * (k + 1)) / (j - i + 1);
    i = j;
  }
  return positions;
}

export interface ZcodeNativeTrace {
  calls: TraceCallSource[];
  events: TraceBoundaryEvent[];
  /** 原生里现有的 part id:索引里有、这里没有的用户消息由调用方补成边界。 */
  partIds: Set<string>;
}

/**
 * zcode:一条 assistant 消息就是一步、一次模型调用。time.created 是发请求的时刻,time.completed 是
 * 这一步(含工具)结束的时刻;台账行记的是模型响应完成的时刻,落在两者之间。工具 part 自带
 * status 与起止,所以工具的成败与时长是原生事实。
 *
 * 回合边界也取自原生:user 角色的消息里只有 semantics.origin=real_user 的是用户原话;todo 提醒、
 * 系统提醒等是运行时注入(实测一个长会话 6,131 条 user 消息里 1,140 条是注入),不是回合边界;
 * compact_summary 是压缩事件。
 *
 * 返回 null 表示原生日志读不到,调用方退回索引。
 */
function readZcodeNative(
  path: string,
  nativeId: string,
  indexed: ReadonlyMap<string, TraceIndexRow>,
  previews: ReadonlyMap<string, string>,
): ZcodeNativeTrace | null {
  if (!existsSync(path)) return null;
  let db: Database | null = null;
  const calls = new Map<string, { source: TraceCallSource; minPosition: number | null }>();
  // 用户消息与压缩摘要:按消息记第一条 part 的位置与 SourceRef(读到 part 时填)
  const boundaries = new Map<string, { type: 'user' | 'compaction'; at: number | null; order: number | null; sourceRef: TraceIndexRow['sourceRef'] | null }>();
  try {
    db = new Database(path, { readonly: true });
    // 只抽出用得上的字段:一条 part 的 data 带着完整的工具入参与输出,整条读进来解析会拖慢大会话。
    const messageJson = "CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END";
    const messageRows = db.query(`SELECT m.id AS id,
      json_extract(${messageJson}, '$.role') AS role,
      json_extract(${messageJson}, '$.time.created') AS created,
      json_extract(${messageJson}, '$.time.completed') AS completed,
      json_extract(${messageJson}, '$.modelId') AS model,
      json_extract(${messageJson}, '$.finish') AS finish,
      json_extract(${messageJson}, '$.error.name') AS error_name,
      json_extract(${messageJson}, '$.error.data') AS error_data,
      json_extract(${messageJson}, '$.tokens.input') AS input,
      json_extract(${messageJson}, '$.tokens.output') AS output,
      json_extract(${messageJson}, '$.tokens.reasoning') AS reasoning,
      json_extract(${messageJson}, '$.tokens.cache.read') AS cache_read,
      json_extract(${messageJson}, '$.tokens.cache.write') AS cache_write,
      json_extract(${messageJson}, '$.semantics.origin') AS origin,
      json_extract(${messageJson}, '$.semantics.kind') AS kind
      FROM message m WHERE m.session_id = ?`);
    for (const row of messageRows.iterate(nativeId) as IterableIterator<ZcodeMessageRow>) {
      if (row.role === 'assistant') {
        // 时间线事件(如系统提示)也记成 assistant 角色,但不是模型调用。
        if (row.origin === 'system') continue;
        const created = num(row.created);
        const completed = num(row.completed);
        const error = row.error_name != null || row.error_data != null ? errorOf(row.error_name, row.error_data) : null;
        calls.set(row.id, {
          minPosition: null,
          source: {
            order: null,
            startAt: created,
            endAt: completed,
            ledgerWindow: created == null ? null : { from: created, to: completed ?? created + IN_FLIGHT_WINDOW_MS },
            nativeEnd: completed != null,
            model: typeof row.model === 'string' && row.model ? row.model : null,
            status: error ? 'error' : typeof row.finish === 'string' && ZCODE_OK_FINISH.has(row.finish) ? 'ok' : 'unknown',
            error,
            // tokens.input 含缓存;total = input + output。
            nativeUsage: row.input != null || row.output != null
              ? {
                inputTokens: num(row.input),
                cacheReadInputTokens: num(row.cache_read),
                cacheCreationInputTokens: num(row.cache_write),
                outputTokens: num(row.output),
                reasoningOutputTokens: num(row.reasoning),
              }
              : null,
            segments: [],
          },
        });
      } else if (row.role === 'user') {
        // 真实用户输入是回合边界;compact_summary 是压缩事件;其余是运行时注入(todo 提醒、系统提醒、后台通知),
        // 不是边界。没有 semantics 标注的旧记录只能按用户消息算。
        const type = row.kind === 'compact_summary' ? 'compaction'
          : row.origin == null && row.kind == null ? 'user'
          : row.origin === 'real_user' ? 'user' : null;
        if (type) boundaries.set(row.id, { type, at: num(row.created), order: null, sourceRef: null });
      }
    }

    const partJson = "CASE WHEN json_valid(p.data) THEN p.data ELSE '{}' END";
    const partRows = db.query(`SELECT p.id AS id, p.message_id AS message_id,
      json_extract(${partJson}, '$.type') AS type,
      json_extract(${partJson}, '$.tool') AS tool,
      json_extract(${partJson}, '$.state.status') AS status,
      json_extract(${partJson}, '$.state.error') AS error,
      json_extract(${partJson}, '$.state.time.start') AS start,
      json_extract(${partJson}, '$.state.time.end') AS end
      FROM part p JOIN message m ON m.id = p.message_id
      WHERE p.session_id = ? ORDER BY m.time_created, m.sequence, p.sequence, p.time_created`);
    const parts = [...partRows.iterate(nativeId) as IterableIterator<ZcodePartRow>];
    const positions = positionsFor(parts.map((part) => part.id), indexed);
    const partIds = new Set(parts.map((part) => part.id));
    for (const [index, part] of parts.entries()) {
      const indexedRow = indexed.get(part.id);
      const position = positions[index]!;
      const boundary = boundaries.get(part.message_id);
      if (boundary && boundary.order == null) {
        boundary.order = position;
        boundary.sourceRef = indexedRow?.sourceRef ?? null;
      }
      const call = calls.get(part.message_id);
      if (!call) continue;
      if (call.minPosition == null || position < call.minPosition) call.minPosition = position;
      if (part.type === 'tool' || part.type === 'tool-call') {
        // 实测只有 completed / error;别的状态(如仍在运行)成败未知。
        const isError = part.status === 'error' ? true : part.status === 'completed' ? false : null;
        call.source.segments.push({
          kind: 'tool_use',
          sourceRef: indexedRow?.sourceRef ?? null,
          tool: {
            name: typeof part.tool === 'string' && part.tool ? part.tool : 'tool',
            isError,
            error: isError ? errorOf(null, part.error) : null,
            startAt: num(part.start),
            endAt: num(part.end),
          },
        });
      } else if (part.type === 'text' || part.type === 'reasoning') {
        call.source.segments.push({
          kind: part.type === 'reasoning' ? 'reasoning' : 'text',
          sourceRef: indexedRow?.sourceRef ?? null,
        });
      }
    }

    const events: TraceBoundaryEvent[] = [];
    for (const boundary of boundaries.values()) {
      // 没有任何 part 的消息没有位置,也就进不了顺序;它同样不会在索引里。
      if (boundary.order == null) continue;
      if (boundary.type === 'compaction') {
        events.push({ type: 'compaction', order: boundary.order, at: boundary.at, sourceRef: boundary.sourceRef });
      } else {
        events.push({
          type: 'user', order: boundary.order, at: boundary.at, sourceRef: boundary.sourceRef,
          preview: boundary.sourceRef ? previews.get(boundary.sourceRef.message_id) ?? null : null,
        });
      }
    }
    events.sort((a, b) => a.order - b.order);
    return { calls: [...calls.values()].map((call) => ({ ...call.source, order: call.minPosition })), events, partIds };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

// ---- 装配 --------------------------------------------------------------------------------

export interface ReadTraceOptions {
  /** 用户消息预览的最大字符数;0(默认)不带任何正文。 */
  preview?: number;
}

export function readSessionTrace(store: Store, sessionId: string, options: ReadTraceOptions = {}): SessionTrace {
  const session = sessionForTrace(store, sessionId);
  const previewMax = Math.max(0, Math.min(TRACE_PREVIEW_MAX, Math.floor(Number(options.preview) || 0)));
  const index = readIndex(store, sessionId, previewMax);
  const ledger = readLedger(store, session);

  let events: TraceBoundaryEvent[];
  let calls: TraceCallSource[];
  // zcode 的 L0 就是它的 sqlite 库,不靠文件后缀认;读不到时 readZcodeNative 返回 null,退回索引。
  if (session.provider === 'zcode' && session.sourceFile) {
    const indexed = new Map<string, TraceIndexRow>();
    for (const row of index.rows) {
      if (row.sourceRef.message_id.startsWith(`${sessionId}:`)) {
        indexed.set(row.sourceRef.message_id.slice(sessionId.length + 1), row);
      }
    }
    const native = readZcodeNative(session.sourceFile, session.nativeId, indexed, index.previews);
    if (native) {
      calls = native.calls;
      // 索引里有、原生里已经没有的用户消息(日志被轮转掉)仍然是边界;原生读不到来源标注时只能按用户消息算。
      events = [...native.events];
      for (const row of index.rows) {
        const partId = row.sourceRef.message_id.slice(sessionId.length + 1);
        if (row.role === 'user' && !native.partIds.has(partId)) {
          events.push({ type: 'user', order: row.seq, at: row.timestamp, sourceRef: row.sourceRef, preview: index.previews.get(row.sourceRef.message_id) ?? null });
        }
      }
      events.sort((a, b) => a.order - b.order);
    } else {
      ({ events, calls } = planIndexTrace(index.rows, ledger, INDEX_RULE));
    }
  } else {
    ({ events, calls } = planIndexTrace(index.rows, ledger, INDEX_RULE));
  }

  return assembleSessionTrace({
    sessionId,
    provider: session.provider,
    parserVersion: index.parserVersion,
    events: events.map((event) => event.type === 'user'
      ? { ...event, preview: event.sourceRef ? index.previews.get(event.sourceRef.message_id) ?? null : null }
      : event),
    calls,
    ledger,
  });
}

// ---- 视图:概览、曲线、分页 ----------------------------------------------------------------

/** 整个会话的聚合读数(与回合成不成页无关)。未知量是 null,不是 0。 */
export interface TraceOverview {
  turns: number;
  modelCalls: number;
  toolCalls: number;
  subAgents: number;
  /** 任一回合的工具结果没入索引时为 null。 */
  failures: number | null;
  compactions: number;
  /** Σ缓存读 / Σ含缓存输入,只统计两者都已知的调用;没有可统计的调用为 null。 */
  cacheHitRate: number | null;
  /** Σ实测(measured)的模型调用时长;一次实测都没有为 null。 */
  modelTimeMs: number | null;
  /** Σ回合时长,是上界;一个都没有为 null。 */
  spanMs: number | null;
  ledger: SessionTrace['ledger'];
  usage: { complete: number; cacheUnknown: number; missing: number; invalid: number };
  duration: { measured: number; bounded: number; none: number };
}

export function traceOverview(trace: SessionTrace): TraceOverview {
  const overview: TraceOverview = {
    turns: trace.turns.length, modelCalls: 0, toolCalls: 0, subAgents: 0, failures: 0, compactions: 0,
    cacheHitRate: null, modelTimeMs: null, spanMs: null, ledger: trace.ledger,
    usage: { complete: 0, cacheUnknown: 0, missing: 0, invalid: 0 },
    duration: { measured: 0, bounded: 0, none: 0 },
  };
  let cacheRead = 0;
  let prompt = 0;
  let rateable = false;
  let modelTime = 0;
  let span = 0;
  for (const turn of trace.turns) {
    overview.toolCalls += turn.summary.toolCalls;
    overview.subAgents += turn.summary.subAgents;
    overview.compactions += turn.compactions.length;
    if (turn.summary.failures == null) overview.failures = null;
    else if (overview.failures != null) overview.failures += turn.summary.failures;
    if (turn.durationMs != null) {
      span += turn.durationMs;
      overview.spanMs = span;
    }
    for (const call of turn.modelCalls) {
      overview.modelCalls += 1;
      if (call.usage.state === 'cache_unknown') overview.usage.cacheUnknown += 1;
      else if (call.usage.state === 'cache_unverified') overview.usage.complete += 1;
      else overview.usage[call.usage.state] += 1;
      overview.duration[call.durationKind == null ? 'none' : call.durationKind] += 1;
      if (call.durationKind === 'measured' && call.durationMs != null) {
        modelTime += call.durationMs;
        overview.modelTimeMs = modelTime;
      }
      if (call.usage.inputTokens != null && call.usage.cacheReadInputTokens != null) {
        prompt += call.usage.inputTokens;
        cacheRead += call.usage.cacheReadInputTokens;
        rateable = true;
      }
    }
  }
  overview.cacheHitRate = rateable && prompt > 0 ? cacheRead / prompt : null;
  return overview;
}

/** 曲线上的一根柱:一次调用,或(调用数超过上限时)相邻几次调用的合并。 */
export interface TraceChartBucket {
  /** 桶内第一次调用所在的回合。 */
  turn: number;
  calls: number;
  /** split:三段都已知;cache-unknown:输入已知、缓存拆分未知;unknown:含缓存输入未知。 */
  kind: 'split' | 'cache-unknown' | 'unknown';
  inputTokens: number | null;
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  /** 桶覆盖的回合里发生过上下文压缩。 */
  compacted: boolean;
}

export const TRACE_CHART_MAX_BUCKETS = 400;

/**
 * 逐调用序列降采样到最多 maxBuckets 根柱(曲线宽度有限,大会话有一万八千次调用)。调用数不超过
 * 上限时一柱一次调用,无损;超过时把相邻调用合并求和,未知照旧:合并后有一段未知,整段的和就是未知。
 */
export function traceChart(trace: SessionTrace, maxBuckets = TRACE_CHART_MAX_BUCKETS): TraceChartBucket[] {
  const calls = trace.turns.flatMap((turn) => turn.modelCalls.map((call) => ({ call, turn: turn.index })));
  const size = Math.max(1, Math.ceil(calls.length / maxBuckets));
  const compactedTurns = new Set(trace.turns.filter((turn) => turn.compactions.length > 0).map((turn) => turn.index));
  const buckets: TraceChartBucket[] = [];
  for (let from = 0; from < calls.length; from += size) {
    const slice = calls.slice(from, from + size);
    let kind: TraceChartBucket['kind'] = 'split';
    let input = 0;
    let read = 0;
    let write = 0;
    for (const { call } of slice) {
      const usage = call.usage;
      if (usage.inputTokens == null) {
        kind = 'unknown';
      } else {
        input += usage.inputTokens;
        if (usage.cacheReadInputTokens == null || usage.cacheCreationInputTokens == null) {
          if (kind !== 'unknown') kind = 'cache-unknown';
        } else {
          read += usage.cacheReadInputTokens;
          write += usage.cacheCreationInputTokens;
        }
      }
    }
    buckets.push({
      turn: slice[0]!.turn,
      calls: slice.length,
      kind,
      inputTokens: kind === 'unknown' ? null : input,
      cacheReadInputTokens: kind === 'split' ? read : null,
      cacheCreationInputTokens: kind === 'split' ? write : null,
      compacted: slice.some((item) => compactedTurns.has(item.turn)),
    });
  }
  return buckets;
}

export interface TraceTurnItem extends TraceTurn {
  /** 这一回合一共多少次模型调用。 */
  calls_total: number;
  /** 本页从第几次调用(1 起)开始显示。 */
  calls_from: number;
}

export interface TraceTurnPage {
  total: number;
  /** 第一条的回合序号(1 起)。 */
  offset: number;
  /** 第一条从回合内的第几次调用开始(1 起)。 */
  call_offset: number;
  limit: number;
  /** 每回合每页最多显示多少次调用。 */
  call_limit: number;
  /** 续读位置:下一页从哪个回合开始;没有下一页为 null。 */
  next_offset: number | null;
  /** 续读位置仍在同一个回合内时,是从第几次调用开始;否则为 null(从下一页回合的第一次开始)。 */
  next_call_offset: number | null;
  /** offset 越界等情况下的一句话说明;正常为 null。 */
  note: string | null;
  items: TraceTurnItem[];
}

export interface TracePageArgs {
  offset: number;
  /** 第一条从回合内的第几次调用开始(1 起)。 */
  callOffset?: number;
  limit: number;
  /** 每回合最多带出多少次调用;回合更长时由 next_call_offset 续读。 */
  callLimit: number;
}

/** 一个回合可能有上万次调用:页以回合计,但回合内的调用也按 callLimit 截断,续读位置由 next_call_offset 指出。 */
export function pageTraceTurns(trace: SessionTrace, args: TracePageArgs): TraceTurnPage {
  const total = trace.turns.length;
  const callOffset = Math.max(1, args.callOffset ?? 1);
  const from = args.offset - 1;
  const items: TraceTurnItem[] = [];
  let nextOffset: number | null = null;
  let nextCallOffset: number | null = null;
  for (let position = from; position < total && items.length < args.limit; position += 1) {
    const turn = trace.turns[position]!;
    const start = (position === from ? callOffset - 1 : 0);
    const shown = turn.modelCalls.slice(start, start + args.callLimit);
    items.push({ ...turn, modelCalls: shown, calls_total: turn.modelCalls.length, calls_from: start + 1 });
    if (start + shown.length < turn.modelCalls.length) {
      nextOffset = turn.index;
      nextCallOffset = start + shown.length + 1;
      break;
    }
  }
  if (nextOffset == null) {
    const last = from + items.length;
    if (last < total) {
      nextOffset = last + 1;
      nextCallOffset = null;
    }
  }
  return {
    total,
    offset: args.offset,
    call_offset: callOffset,
    limit: args.limit,
    call_limit: args.callLimit,
    next_offset: nextOffset,
    next_call_offset: nextCallOffset,
    note: items.length === 0 && total > 0
      ? `No turns at offset ${args.offset} (this trace has ${total} turn(s)). Use offset=1 to restart from the beginning.`
      : null,
    items,
  };
}

export interface TraceView {
  sessionId: string;
  provider: string;
  observation: 'reconstructed';
  parserVersion: number | null;
  ledger: SessionTrace['ledger'];
  overview: TraceOverview;
  /** 逐调用 prompt 曲线的降采样序列;MCP 默认不带(体积)。 */
  chart?: TraceChartBucket[];
  turns: TraceTurnPage;
  warnings: string[];
}

export interface TraceViewOptions extends TracePageArgs {
  /** 是否带曲线序列。 */
  chart?: boolean;
}

/** HTTP 与 MCP 对外返回的同一份视图:聚合概览 + 一页回合明细(回合内调用也截断)。 */
export function traceView(trace: SessionTrace, options: TraceViewOptions): TraceView {
  const turns = pageTraceTurns(trace, options);
  const warnings: string[] = [];
  if (trace.ledger.ledgerOnly > 0) {
    warnings.push(`${trace.ledger.ledgerOnly} ledger row(s) have no indexed output: the index lags behind, or the session's messages were not indexed. They appear as model calls without segments.`);
  }
  if (trace.ledger.unmeasured > 0) {
    warnings.push(`${trace.ledger.unmeasured} model call(s) have neither a ledger row nor native usage; their usage is Unknown (null), not 0.`);
  }
  if (trace.turns.some((turn) => turn.summary.failures == null)) {
    warnings.push('Some tool results are not in the index for this provider; those failure counts are Unknown (null), not 0.');
  }
  if (turns.next_call_offset != null) {
    warnings.push(`Turn ${turns.next_offset} has more model calls than this page shows; continue with offset=${turns.next_offset} and call_offset=${turns.next_call_offset}.`);
  }
  warnings.push('Durations marked "bounded" are upper bounds derived from log timestamps, not measured spans.');
  return {
    sessionId: trace.sessionId,
    provider: trace.provider,
    observation: trace.observation,
    parserVersion: trace.parserVersion,
    ledger: trace.ledger,
    overview: traceOverview(trace),
    ...(options.chart ? { chart: traceChart(trace) } : {}),
    turns,
    warnings,
  };
}

// ---- 参数 --------------------------------------------------------------------------------

function integerArg(args: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const raw = args[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^-?\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new TraceReadError('INVALID_ARGUMENT', `${key} must be an integer between ${min} and ${max}`, 400);
  }
  return n;
}

/** 每回合每页最多带出多少次调用。 */
export const TRACE_CALL_LIMIT_MAX = 500;

/** 视图的分页参数:offset 是回合页序(1 起),limit 是本页回合数;call_offset / call_limit 管回合内的调用。 */
export function traceViewArgs(
  args: Record<string, unknown>,
  defaultLimit: number,
  defaultCallLimit = TRACE_CALL_LIMIT_MAX,
): TracePageArgs {
  return {
    offset: integerArg(args, 'offset', 1, 1, 1_000_000),
    callOffset: integerArg(args, 'call_offset', 1, 1, 1_000_000),
    limit: integerArg(args, 'limit', defaultLimit, 1, TRACE_LIMIT_MAX),
    callLimit: integerArg(args, 'call_limit', defaultCallLimit, 1, TRACE_CALL_LIMIT_MAX),
  };
}

/** 预览长度:0 到 TRACE_PREVIEW_MAX;布尔写法(true / false)也接受。 */
export function tracePreviewArg(args: Record<string, unknown>, key: string, fallback: number): number {
  const raw = args[key];
  if (raw === true || raw === 'true') return TRACE_PREVIEW_MAX;
  if (raw === false || raw === 'false') return 0;
  return integerArg(args, key, fallback, 0, TRACE_PREVIEW_MAX);
}
