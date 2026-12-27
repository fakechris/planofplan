/**
 * 会话轨迹投影(INV-3625):与存储无关的纯数据模块。
 *
 * 把一个会话装配为 回合 → 模型调用 → 工具调用。一次模型调用携带 model、usage、起止时间与有序
 * 片段;工具调用挂在发起它的模型调用下。属性词汇沿用 LumenBox 固定的 GenAI semconv 1.37.0
 * (见 modelCallAttributes / toolCallAttributes),为后续 OTLP 导出铺路。
 *
 * 三条口径,见 docs/trace-model-design.md §3.3、§5:
 * - input_tokens 是含缓存的总数,由各段相加得到。
 * - 未知不是零:台账与原生日志都没给的量是 null,不做任何以字符数估算 token 的做法。
 * - 时长三态:原生起止为 measured;由日志时间戳推出的是上界 bounded;都没有为 null。
 */
import { createHash } from 'node:crypto';
import type { SourceRef } from './message-evidence.ts';

/** 计量状态沿用 LumenBox 的五态。cache_unverified 只出现在首方数据里,重建路径不产生它。 */
export type TraceUsageState = 'complete' | 'cache_unverified' | 'cache_unknown' | 'missing' | 'invalid';
/** pop.duration.kind */
export type TraceDurationKind = 'measured' | 'bounded';
/** usage 的出处:台账(usage_records)或原生日志的上报值。 */
export type TraceUsageSource = 'ledger' | 'native';

/** 台账的四段:非重叠,input_tokens 不含缓存。 */
export interface LedgerUsageParts {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
}

/** 原生日志上报的用量:inputTokens 含缓存(zcode 的 tokens.input),缓存读写另列。 */
export interface NativeUsageInput {
  inputTokens: number | null;
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
}

export interface TraceUsage {
  state: TraceUsageState;
  source: TraceUsageSource | null;
  /** gen_ai.usage.input_tokens:含缓存的总数。Unknown 为 null。 */
  inputTokens: number | null;
  /** gen_ai.usage.cache_read.input_tokens */
  cacheReadInputTokens: number | null;
  /** gen_ai.usage.cache_creation.input_tokens */
  cacheCreationInputTokens: number | null;
  /** gen_ai.usage.output_tokens */
  outputTokens: number | null;
  /** gen_ai.usage.reasoning.output_tokens */
  reasoningOutputTokens: number | null;
}

export interface TraceTime {
  startAt: number | null;
  endAt: number | null;
  durationMs: number | null;
  durationKind: TraceDurationKind | null;
}

export interface TraceError {
  name: string | null;
  code: string | null;
  message: string | null;
}

export interface TraceToolCall extends TraceTime {
  spanId: string;
  /** 发起它的模型调用的 spanId。 */
  parentSpanId: string;
  /** gen_ai.tool.name */
  name: string;
  /** pop.tool.result.error:工具结果是否出错。索引里没有工具结果时为 null(Unknown)。 */
  isError: boolean | null;
  error: TraceError | null;
  /** 索引里对应的 tool_use 行;未入索引为 null。 */
  sourceRef: SourceRef | null;
}

/** 一次模型调用产出的非工具片段(助手文本、推理),按顺序。 */
export interface TraceOutput {
  kind: 'text' | 'reasoning';
  sourceRef: SourceRef | null;
}

export interface TraceModelCall extends TraceTime {
  spanId: string;
  /** gen_ai.operation.name */
  operation: 'chat';
  /** gen_ai.request.model 与 gen_ai.response.model:台账与原生日志只给一个模型名,两者相同。 */
  requestModel: string | null;
  responseModel: string | null;
  status: 'ok' | 'error' | 'unknown';
  error: TraceError | null;
  usage: TraceUsage;
  toolCalls: TraceToolCall[];
  outputs: TraceOutput[];
  /** usage 与哪一条台账行对上了;没对上为 null。 */
  ledgerRow: number | null;
}

export interface TraceTurnSummary {
  /** 步数:本回合的模型调用数。 */
  steps: number;
  toolCalls: number;
  /** 子 Agent 数:工具名在派工工具表(SUBAGENT_LAUNCH_TOOLS)里的工具调用数。 */
  subAgents: number;
  /** 失败数:出错的模型调用 + 出错的工具调用。工具结果没入索引、也没有出错的调用时为 null。 */
  failures: number | null;
}

export interface TraceTurn extends TraceTime {
  /** 由(会话 id,回合序号)确定性导出,与 LumenBox 的回合同一 trace。 */
  traceId: string;
  /** 1 起。 */
  index: number;
  /** 每回合至多一条当前用户消息;开头就没有用户消息的回合为 null。 */
  userMessage: { at: number | null; sourceRef: SourceRef | null; preview: string | null } | null;
  /** 回合开始后才出现、但不是本轮指令的用户消息(排队的前文、注入的上下文)。 */
  priorUserMessages: Array<{ at: number | null; sourceRef: SourceRef | null; preview: string | null }>;
  modelCalls: TraceModelCall[];
  /** 回合内的 compaction 位置。 */
  compactions: Array<{ at: number | null; sourceRef: SourceRef | null }>;
  summary: TraceTurnSummary;
}

/** 台账与投影的对照:模型调用数应当等于台账行数,差额在这里一目了然。 */
export interface TraceLedgerCoverage {
  /** usage_records 里这个会话的行数。 */
  rows: number;
  /** 对上了台账行、且有输出片段的模型调用数。rows = matched + ledgerOnly。 */
  matched: number;
  /** 台账里有、但没有任何片段的调用(输出没入索引)。 */
  ledgerOnly: number;
  /** 原生日志里有用量、台账里没有的调用。 */
  nativeUsage: number;
  /** 既没有台账行、也没有原生用量的调用。 */
  unmeasured: number;
}

export interface SessionTrace {
  sessionId: string;
  /** gen_ai.provider.name */
  provider: string;
  /** 重建的轨迹一律带 pop.observation=reconstructed,不和首方 span 混淆。 */
  observation: 'reconstructed';
  /** pop.parser.version:消息索引的解析器版本。 */
  parserVersion: number | null;
  turns: TraceTurn[];
  ledger: TraceLedgerCoverage;
}

// ---- 输入 ------------------------------------------------------------------------------

/** 回合边界上的事件,按 order 升序。preview 是用户消息的开头几个字,由读取层按需附上;默认不带正文。 */
export type TraceBoundaryEvent =
  | { type: 'user'; order: number; at: number | null; sourceRef: SourceRef | null; preview?: string | null }
  | { type: 'compaction'; order: number; at: number | null; sourceRef: SourceRef | null };
type UserEvent = Extract<TraceBoundaryEvent, { type: 'user' }>;

export interface TraceSegmentSource {
  kind: 'text' | 'reasoning' | 'tool_use';
  sourceRef: SourceRef | null;
  /** 只有 tool_use 有。 */
  tool?: {
    name: string;
    isError: boolean | null;
    error: TraceError | null;
    startAt: number | null;
    endAt: number | null;
  };
}

export interface TraceCallSource {
  /** 在会话消息顺序里的位置;没有对应片段的调用(只有台账行)为 null。 */
  order: number | null;
  /** 调用的完成时刻(响应到达)。台账行按它与调用对齐。 */
  endAt: number | null;
  /** 原生起始时刻:只有原生日志给出时才有。 */
  startAt: number | null;
  /** 台账时刻会落在这个区间里的调用(如 zcode:step 开始 → 工具跑完),用于容纳式对齐。 */
  ledgerWindow: { from: number; to: number } | null;
  /** endAt 与 startAt 都是原生时刻时为 true:时长记为 measured。否则由起止推出的时长是上界。 */
  nativeEnd: boolean;
  model: string | null;
  status: 'ok' | 'error' | 'unknown';
  error: TraceError | null;
  nativeUsage: NativeUsageInput | null;
  segments: TraceSegmentSource[];
}

export interface TraceLedgerSource extends LedgerUsageParts {
  endAt: number;
  model: string | null;
}

export interface AssembleTraceInput {
  sessionId: string;
  provider: string;
  parserVersion: number | null;
  events: TraceBoundaryEvent[];
  calls: TraceCallSource[];
  ledger: TraceLedgerSource[];
  /** 台账时刻落在调用完成时刻之后、这个窗口之内也算同一次调用(claude 的后续行会晚几百毫秒)。 */
  ledgerWindowMs?: number;
}

// ---- 用量 ------------------------------------------------------------------------------

const DEFAULT_LEDGER_WINDOW_MS = 2_000;
const MISSING_USAGE: TraceUsage = {
  state: 'missing', source: null, inputTokens: null, cacheReadInputTokens: null,
  cacheCreationInputTokens: null, outputTokens: null, reasoningOutputTokens: null,
};

function clean(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 由「含缓存的输入、缓存读、缓存写、输出、推理」得出用量与计量状态。已知的值原样保留。
 * 任何一个是负数 → invalid,全部记 Unknown;五个都有 → complete;含缓存的输入或输出至少一个未知、
 * 但缓存段缺失(所以凑不出含缓存总数)→ cache_unknown;输入与输出都没有 → missing。
 */
function usageOf(
  source: TraceUsageSource,
  promptTokens: number | null,
  cacheRead: number | null,
  cacheWrite: number | null,
  output: number | null,
  reasoning: number | null,
): TraceUsage {
  const parts = [promptTokens, cacheRead, cacheWrite, output, reasoning].map(clean);
  if (parts.some((part) => part != null && part < 0)) {
    return { ...MISSING_USAGE, state: 'invalid', source };
  }
  const [input, read, write, out, reason] = parts as [number | null, number | null, number | null, number | null, number | null];
  if (input == null && out == null) return { ...MISSING_USAGE, source };
  return {
    state: input != null && read != null && write != null && reason != null ? 'complete' : 'cache_unknown',
    source,
    inputTokens: input,
    cacheReadInputTokens: read,
    cacheCreationInputTokens: write,
    outputTokens: out,
    reasoningOutputTokens: reason,
  };
}

/** 台账四段 → 用量。input_tokens 由四段相加得到含缓存总数;任何一段缺失就不相加(不做部分求和)。 */
export function usageFromLedger(parts: LedgerUsageParts): TraceUsage {
  const input = clean(parts.inputTokens);
  const cached = clean(parts.cachedInputTokens);
  const write = clean(parts.cacheCreationInputTokens);
  // 先逐段查负数:四段相加会把某一段的负数掩盖掉。
  if ([input, cached, write, parts.outputTokens, parts.reasoningOutputTokens].some((part) => part != null && Number(part) < 0)) {
    return { ...MISSING_USAGE, state: 'invalid', source: 'ledger' };
  }
  if (input != null && cached != null && write != null) {
    return usageOf('ledger', input + cached + write, cached, write, parts.outputTokens, parts.reasoningOutputTokens);
  }
  // 台账行缺段:只有确认缓存为零口径未知时才能把 input 当作含缓存总数,这里不猜。
  return usageOf('ledger', null, cached, write, parts.outputTokens, parts.reasoningOutputTokens);
}

/** 原生日志的用量(input 含缓存)→ 用量。 */
export function usageFromNative(usage: NativeUsageInput | null): TraceUsage {
  if (!usage) return MISSING_USAGE;
  return usageOf(
    'native',
    usage.inputTokens,
    usage.cacheReadInputTokens,
    usage.cacheCreationInputTokens,
    usage.outputTokens,
    usage.reasoningOutputTokens,
  );
}

// ---- 标识 ------------------------------------------------------------------------------

function digest(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** traceId:由(会话 id,回合序号)确定性导出,取 128 位。 */
export function traceIdFor(sessionId: string, turnIndex: number): string {
  return digest('trace', sessionId, turnIndex).slice(0, 32);
}

// ---- 派工工具表 ------------------------------------------------------------------------

/**
 * 子 Agent 由一次工具调用派出。本机索引里实际出现的派工工具名只有这两个(claude / zcode / kimi
 * 的 Agent,codex 的 spawn_agent);精确匹配,不做模糊猜测。TaskOutput、TaskStop、wait_agent 是
 * 与已派出 Agent 的交互,不算派出。
 */
export const SUBAGENT_LAUNCH_TOOLS: ReadonlySet<string> = new Set(['Agent', 'spawn_agent']);

// ---- 装配 ------------------------------------------------------------------------------

interface Draft {
  source: TraceCallSource;
  ledger: TraceLedgerSource | null;
  ledgerIndex: number | null;
  time: TraceTime;
}

const NEVER = Number.POSITIVE_INFINITY;

/**
 * 调用在时间线上的位置。有原生终点且已对上台账行时取台账时刻(zcode 的原生终点在工具跑完之后,
 * 比模型响应完成晚得多,模型调用本身结束于台账时刻);否则取它自己的完成时刻,再次是台账时刻。
 */
function effectiveEnd(source: TraceCallSource, ledger: TraceLedgerSource | null): number | null {
  if (ledger && source.nativeEnd) return ledger.endAt;
  return source.endAt ?? ledger?.endAt ?? null;
}

/**
 * 调用的起止与时长。原生日志同时给了起点与完成时刻 → measured。否则有完成时刻、且知道时间线上
 * 它之前最近的一个事件 → bounded(时长是上界,含排队与工具执行)。再否则时长未知。
 */
function timeOf(call: TraceCallSource, ledger: TraceLedgerSource | null, boundStart: number | null): TraceTime {
  if (ledger && call.nativeEnd && call.startAt != null) {
    return span(call.startAt, ledger.endAt, 'measured');
  }
  const endAt = effectiveEnd(call, ledger);
  const startAt = call.startAt ?? boundStart;
  if (startAt != null && endAt != null) return span(startAt, endAt, 'bounded');
  return { startAt, endAt, durationMs: null, durationKind: null };
}

function span(startAt: number, endAt: number, kind: TraceDurationKind): TraceTime {
  return { startAt, endAt, durationMs: Math.max(0, endAt - startAt), durationKind: kind };
}

/**
 * 台账行 → 调用。三步,前一步对上的调用与台账行不再参与后一步:
 * 1. 台账时刻等于调用完成时刻;
 * 2. 台账时刻落在调用的原生区间里(ledgerWindow,如 zcode:step 开始 → 工具跑完);
 * 3. 调用完成时刻在台账时刻之前、且相距不超过窗口(claude 的后续行会晚几百毫秒)。
 * 都对不上的台账行自成一个调用(没有片段):台账里的每一次调用在投影里都有且只有一次。
 */
function alignLedger(calls: TraceCallSource[], ledger: TraceLedgerSource[], windowMs: number): Draft[] {
  const takenCalls = new Set<number>();
  const drafts: Draft[] = calls.map((source) => ({ source, ledger: null, ledgerIndex: null, time: timeOf(source, null, null) }));
  const byEnd = new Map<number, number[]>();
  calls.forEach((call, index) => {
    if (call.endAt != null) byEnd.set(call.endAt, [...(byEnd.get(call.endAt) ?? []), index]);
  });
  const unused = (candidates: number[]): number | undefined => candidates.find((index) => !takenCalls.has(index));
  const take = (index: number, row: TraceLedgerSource, ledgerIndex: number) => {
    takenCalls.add(index);
    const source = calls[index]!;
    drafts[index] = { source, ledger: row, ledgerIndex, time: timeOf(source, row, null) };
  };

  const pending: number[] = [];
  ledger.forEach((row, ledgerIndex) => {
    const exact = unused(byEnd.get(row.endAt) ?? []);
    if (exact != null) take(exact, row, ledgerIndex);
    else pending.push(ledgerIndex);
  });
  const deferred: number[] = [];
  for (const ledgerIndex of pending) {
    const at = ledger[ledgerIndex]!.endAt;
    const containing = calls.findIndex((call, index) => !takenCalls.has(index)
      && call.ledgerWindow != null && call.ledgerWindow.from <= at && at <= call.ledgerWindow.to);
    if (containing >= 0) take(containing, ledger[ledgerIndex]!, ledgerIndex);
    else deferred.push(ledgerIndex);
  }
  for (const ledgerIndex of deferred) {
    const row = ledger[ledgerIndex]!;
    let best = -1;
    let bestGap = Number.POSITIVE_INFINITY;
    calls.forEach((call, index) => {
      if (takenCalls.has(index) || call.endAt == null) return;
      const gap = row.endAt - call.endAt!;
      if (gap >= 0 && gap <= windowMs && gap < bestGap) {
        best = index;
        bestGap = gap;
      }
    });
    if (best >= 0) {
      take(best, row, ledgerIndex);
    } else {
      drafts.push({
        source: {
          order: null, endAt: row.endAt, startAt: null, ledgerWindow: null, nativeEnd: false,
          model: row.model, status: 'unknown', error: null, nativeUsage: null, segments: [],
        },
        ledger: row,
        ledgerIndex,
        time: timeOf({ order: null, endAt: row.endAt, startAt: null, ledgerWindow: null, nativeEnd: false,
          model: null, status: 'unknown', error: null, nativeUsage: null, segments: [] }, row, null),
      });
    }
  }
  return drafts;
}

/** 装配一个会话的轨迹。输入的 events 按 order 升序;calls 与 ledger 的顺序不要求(内部会排)。 */
export function assembleSessionTrace(input: AssembleTraceInput): SessionTrace {
  const windowMs = input.ledgerWindowMs ?? DEFAULT_LEDGER_WINDOW_MS;
  const events = [...input.events].sort((a, b) => a.order - b.order);
  const ledger = [...input.ledger].sort((a, b) => a.endAt - b.endAt);
  const drafts = alignLedger(input.calls, ledger, windowMs).sort((a, b) => {
    const ea = effectiveEnd(a.source, a.ledger) ?? NEVER;
    const eb = effectiveEnd(b.source, b.ledger) ?? NEVER;
    return ea - eb || (a.source.order ?? NEVER) - (b.source.order ?? NEVER);
  });

  // 时间线上它之前最近的事件时刻:没有原生起点的调用,时长上界从这里量起。
  const boundaryTimes = events.map((event) => event.at).filter((at): at is number => at != null).sort((x, y) => x - y);
  let previousEnd: number | null = null;
  for (const draft of drafts) {
    const endAt = effectiveEnd(draft.source, draft.ledger);
    let boundStart = previousEnd != null && endAt != null && previousEnd < endAt ? previousEnd : null;
    if (endAt != null) {
      let low = 0;
      let high = boundaryTimes.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (boundaryTimes[mid]! < endAt) low = mid + 1;
        else high = mid;
      }
      const before = low > 0 ? boundaryTimes[low - 1]! : null;
      if (before != null && (boundStart == null || before > boundStart)) boundStart = before;
    }
    draft.time = timeOf(draft.source, draft.ledger, boundStart);
    if (endAt != null) previousEnd = endAt;
  }

  interface TurnDraft {
    index: number;
    user: UserEvent | null;
    prior: UserEvent[];
    calls: Draft[];
    compactions: TraceBoundaryEvent[];
  }
  const turns: TurnDraft[] = [];
  let current: TurnDraft | null = null;
  let cursor = 0;
  const startTurn = (user: UserEvent | null): TurnDraft => {
    current = { index: turns.length + 1, user, prior: [], calls: [], compactions: [] };
    turns.push(current);
    return current;
  };
  /** 把确定落在「这个事件之前」的调用收进当前回合:按时刻,或按它在消息顺序里的位置。 */
  const flush = (order: number, at: number | null) => {
    const turn = current ?? startTurn(null);
    while (cursor < drafts.length) {
      const draft = drafts[cursor]!;
      const endAt = effectiveEnd(draft.source, draft.ledger);
      const byOrder = draft.source.order != null && draft.source.order < order;
      const byTime = endAt != null && at != null && endAt <= at;
      if (!byOrder && !byTime) break;
      turn.calls.push(draft);
      cursor += 1;
    }
  };

  for (const event of events) {
    flush(event.order, event.at);
    if (event.type === 'compaction') {
      (current ?? startTurn(null)).compactions.push(event);
    } else if (!current) {
      startTurn(event);
    } else {
      const turn: TurnDraft = current;
      if (turn.calls.length === 0 && turn.compactions.length === 0 && !turn.user) {
        turn.user = event;
      } else if (turn.calls.length === 0 && turn.user != null) {
        // 本回合还没有任何调用:又来一条用户消息,它是场上的前文,不是新的指令。
        turn.prior.push(event);
      } else {
        startTurn(event);
      }
    }
  }
  // 收尾:剩下的调用都属于当前回合(它们在最后一条用户消息之后,没有更晚的边界可参照)。
  // 没有剩余调用就不新开回合:空会话的轨迹是空的。
  if (cursor < drafts.length) (current ?? startTurn(null)).calls.push(...drafts.slice(cursor));

  let matched = 0;
  let nativeUsage = 0;
  let unmeasured = 0;
  const traceTurns: TraceTurn[] = turns.map((turn) => {
    const traceId = traceIdFor(input.sessionId, turn.index);
    const modelCalls = turn.calls.map((entry, callIndex): TraceModelCall => {
      const { source, ledger: ledgerRow, time } = entry;
      const usage = ledgerRow ? usageFromLedger(ledgerRow) : usageFromNative(source.nativeUsage);
      // matched 只数有片段的调用;只有台账行的调用记在 ledgerOnly 里。所以
      // rows = matched + ledgerOnly,调用数 = matched + ledgerOnly + nativeUsage + unmeasured。
      if (ledgerRow && source.segments.length > 0) matched += 1;
      else if (!ledgerRow) {
        if (usage.state === 'missing' || usage.state === 'invalid') unmeasured += 1;
        else nativeUsage += 1;
      }
      const spanId = digest('call', traceId, callIndex).slice(0, 16);
      const toolCalls: TraceToolCall[] = [];
      const outputs: TraceOutput[] = [];
      source.segments.forEach((segment, segmentIndex) => {
        if (segment.kind === 'tool_use' && segment.tool) {
          const { startAt, endAt } = segment.tool;
          toolCalls.push({
            spanId: digest('tool', spanId, segmentIndex).slice(0, 16),
            parentSpanId: spanId,
            name: segment.tool.name,
            isError: segment.tool.isError,
            error: segment.tool.error,
            sourceRef: segment.sourceRef,
            ...(startAt != null && endAt != null ? span(startAt, endAt, 'measured') : { startAt, endAt, durationMs: null, durationKind: null }),
          });
        } else {
          outputs.push({ kind: segment.kind === 'reasoning' ? 'reasoning' : 'text', sourceRef: segment.sourceRef });
        }
      });
      return {
        spanId,
        operation: 'chat',
        requestModel: source.model,
        responseModel: source.model,
        status: source.status,
        error: source.error,
        usage,
        toolCalls,
        outputs,
        ledgerRow: entry.ledgerIndex,
        ...time,
      };
    });
    const first = modelCalls[0];
    const last = modelCalls[modelCalls.length - 1];
    const startAt = turn.user?.at ?? first?.startAt ?? null;
    const endAt = last?.endAt ?? null;
    const toolCalls = modelCalls.flatMap((call) => call.toolCalls);
    const failedCalls = modelCalls.filter((call) => call.status === 'error').length;
    const failedTools = toolCalls.filter((tool) => tool.isError === true).length;
    // 工具结果没入索引(isError 全是 null)时失败数是未知,不是 0;没有工具调用、或每个工具调用的
    // 结果都有下落时才给出数字。
    const failuresKnown = toolCalls.every((tool) => tool.isError != null);
    return {
      traceId,
      index: turn.index,
      userMessage: turn.user ? { at: turn.user.at, sourceRef: turn.user.sourceRef, preview: turn.user.preview ?? null } : null,
      priorUserMessages: turn.prior.map((event) => ({ at: event.at, sourceRef: event.sourceRef, preview: event.preview ?? null })),
      modelCalls,
      compactions: turn.compactions.map((event) => ({ at: event.at, sourceRef: event.sourceRef })),
      summary: {
        steps: modelCalls.length,
        toolCalls: toolCalls.length,
        subAgents: toolCalls.filter((tool) => SUBAGENT_LAUNCH_TOOLS.has(tool.name)).length,
        failures: failuresKnown ? failedCalls + failedTools : null,
      },
      ...(startAt != null && endAt != null ? span(startAt, endAt, 'bounded') : { startAt, endAt, durationMs: null, durationKind: null }),
    };
  });

  return {
    sessionId: input.sessionId,
    provider: input.provider,
    observation: 'reconstructed',
    parserVersion: input.parserVersion,
    turns: traceTurns,
    ledger: {
      rows: ledger.length,
      matched,
      ledgerOnly: drafts.filter((draft) => draft.ledger && draft.source.segments.length === 0).length,
      nativeUsage,
      unmeasured,
    },
  };
}

// ---- 属性词汇 --------------------------------------------------------------------------

/** 共有键里只放有值的项:Unknown 的量不出现在属性里(不是 0)。 */
export function modelCallAttributes(trace: SessionTrace, turn: TraceTurn, call: TraceModelCall): Record<string, string | number> {
  const attrs: Record<string, string | number> = {
    'gen_ai.operation.name': call.operation,
    'gen_ai.provider.name': trace.provider,
    // 并列旧名,LumenBox 同样两个都写
    'gen_ai.system': trace.provider,
    'pop.observation': trace.observation,
    'pop.session.id': trace.sessionId,
    'pop.turn.index': turn.index,
    'pop.usage.state': call.usage.state,
  };
  if (call.requestModel != null) attrs['gen_ai.request.model'] = call.requestModel;
  if (call.responseModel != null) attrs['gen_ai.response.model'] = call.responseModel;
  if (call.usage.source != null) attrs['pop.usage.source'] = call.usage.source;
  if (call.usage.inputTokens != null) attrs['gen_ai.usage.input_tokens'] = call.usage.inputTokens;
  if (call.usage.outputTokens != null) attrs['gen_ai.usage.output_tokens'] = call.usage.outputTokens;
  if (call.usage.cacheReadInputTokens != null) attrs['gen_ai.usage.cache_read.input_tokens'] = call.usage.cacheReadInputTokens;
  if (call.usage.cacheCreationInputTokens != null) attrs['gen_ai.usage.cache_creation.input_tokens'] = call.usage.cacheCreationInputTokens;
  if (call.usage.reasoningOutputTokens != null) attrs['gen_ai.usage.reasoning.output_tokens'] = call.usage.reasoningOutputTokens;
  if (call.durationKind != null) attrs['pop.duration.kind'] = call.durationKind;
  if (call.startAt != null) attrs['pop.time.start'] = call.startAt;
  if (call.endAt != null) attrs['pop.time.end'] = call.endAt;
  return attrs;
}

export function toolCallAttributes(trace: SessionTrace, tool: TraceToolCall): Record<string, string | number> {
  const attrs: Record<string, string | number> = {
    'gen_ai.operation.name': 'execute_tool',
    'gen_ai.provider.name': trace.provider,
    'gen_ai.system': trace.provider,
    'gen_ai.tool.name': tool.name,
    'pop.observation': trace.observation,
    'pop.session.id': trace.sessionId,
    'pop.parent.span_id': tool.parentSpanId,
  };
  if (tool.isError != null) attrs['pop.tool.result.error'] = tool.isError ? 'true' : 'false';
  if (tool.durationKind != null) attrs['pop.duration.kind'] = tool.durationKind;
  if (tool.startAt != null) attrs['pop.time.start'] = tool.startAt;
  if (tool.endAt != null) attrs['pop.time.end'] = tool.endAt;
  return attrs;
}

// ---- 索引行 → 调用(给原生日志里没有消息边界的 provider 用) --------------------------------

export interface TraceIndexRow {
  seq: number;
  role: string;
  kind: string;
  toolName: string | null;
  timestamp: number | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  sourceRef: SourceRef;
}

/**
 * 索引里的输出行怎样归到一次调用上。
 *
 * - next-completion(日志型 provider 的默认):台账行是骨干。两条相邻台账完成时刻之间的输出行归给后一次
 *   完成——台账里有的一次调用就是一次调用,不多不少,也不会把同一次响应的用量数两遍。
 *   实测(claude,一个会话 77,691 行 / 8,770 次响应,按 message.id 数):一次响应写成两行以上,各行的
 *   时刻不同(中位相差 2 秒,p90 12 秒),台账时刻是最后一行的时刻;同一响应各行的 usage 相同。所以
 *   「相同时刻的行是一次响应」只对三分之一的响应成立,按它切会把一次响应拆成带重复用量的多个调用。
 *   codex 的输出行比台账行早一两百毫秒到几秒,同样适用。
 * - exact:没有台账可依靠时的语义——每个组自成一个调用,时刻就是组的时刻,台账对齐交给 assembleSessionTrace。
 *
 * 台账首尾之外、离首尾超过 LEDGER_EDGE_GAP_MS 的两段没有骨干(台账开始得晚,或索引比台账新)。这两段
 * 按边界切:用户消息与 compaction 是硬边界,边界内助手行的 (input, output) 变了也是新的一次调用。
 */
export interface TraceAttachRule {
  match: 'exact' | 'next-completion';
  /** 相同时刻的行是否属于同一组。 */
  groupBy: 'timestamp' | 'row';
}

/** 离第一条(最后一条)台账行超过这个时长的输出,不并进首尾的调用。 */
export const LEDGER_EDGE_GAP_MS = 5 * 60_000;

interface Group {
  at: number | null;
  order: number;
  /** 第几个回合边界之后(用户消息 / compaction 计数)。 */
  segment: number;
  rows: TraceIndexRow[];
}

function callFromGroups(groups: Group[], endAt: number | null): TraceCallSource {
  const rows = groups.flatMap((group) => group.rows);
  const reported = rows.find((row) => row.role === 'assistant' && (row.inputTokens != null || row.outputTokens != null));
  return {
    order: groups.length > 0 ? Math.min(...groups.map((group) => group.order)) : null,
    endAt,
    startAt: null,
    ledgerWindow: null,
    nativeEnd: false,
    model: rows.find((row) => row.model)?.model ?? null,
    status: 'unknown',
    error: null,
    // 索引里的助手行只带原生日志的 input / output,缓存读写没入索引 → cache_unknown。
    nativeUsage: reported
      ? {
        inputTokens: reported.inputTokens,
        cacheReadInputTokens: null,
        cacheCreationInputTokens: null,
        outputTokens: reported.outputTokens,
        reasoningOutputTokens: null,
      }
      : null,
    segments: rows.map((row): TraceSegmentSource => ({
      kind: row.kind === 'tool_use' ? 'tool_use' : 'text',
      sourceRef: row.sourceRef,
      // 索引里没有工具结果,也没有工具的起止:成败与时长都是 Unknown,不拿行时刻冒充工具起点。
      ...(row.kind === 'tool_use'
        ? { tool: { name: row.toolName ?? 'tool', isError: null, error: null, startAt: null, endAt: null } }
        : {}),
    })),
  };
}

/** 没有台账骨干的一段:边界变了,或助手行的 (input, output) 变了,就是新的一次调用。 */
function callsWithoutLedger(groups: Group[]): TraceCallSource[] {
  const calls: TraceCallSource[] = [];
  let current: Group[] = [];
  let signature: string | null = null;
  const flush = () => {
    if (current.length > 0) calls.push(callFromGroups(current, current[current.length - 1]!.at));
    current = [];
  };
  for (const group of groups) {
    const reported = group.rows.find((row) => row.role === 'assistant' && (row.inputTokens != null || row.outputTokens != null));
    if (reported) {
      const next = `${reported.inputTokens}|${reported.outputTokens}`;
      // 这一段里还没见过用量:并入当前调用;见过且变了:新的调用。
      if (signature != null && next !== signature) flush();
      signature = next;
    }
    if (current.length > 0 && current[0]!.segment !== group.segment) {
      flush();
      signature = null;
    }
    current.push(group);
  }
  flush();
  return calls;
}

/** 把索引行切成 回合边界事件 + 调用(尚未与台账对齐;ledger 只用来切区间)。 */
export function planIndexTrace(
  rows: TraceIndexRow[],
  ledger: Array<{ endAt: number }>,
  rule: TraceAttachRule,
): { events: TraceBoundaryEvent[]; calls: TraceCallSource[] } {
  const events: TraceBoundaryEvent[] = [];
  const groups: Group[] = [];
  // 相同时刻的行是同一组,只在同一个边界段内合并(索引按 seq, id 排序,读取层已排好;这里再排一次防调用方乱序)
  const byTime = new Map<number, Group>();
  let segment = 0;
  for (const row of [...rows].sort((a, b) => a.seq - b.seq || a.sourceRef.message_id.localeCompare(b.sourceRef.message_id))) {
    if (row.kind === 'summary' || row.role === 'system') {
      events.push({ type: 'compaction', order: row.seq, at: row.timestamp, sourceRef: row.sourceRef });
      segment += 1;
      byTime.clear();
      continue;
    }
    if (row.role === 'user') {
      events.push({ type: 'user', order: row.seq, at: row.timestamp, sourceRef: row.sourceRef });
      segment += 1;
      byTime.clear();
      continue;
    }
    if (row.role !== 'assistant' && row.kind !== 'tool_use') continue;
    const existing = rule.groupBy === 'timestamp' && row.timestamp != null ? byTime.get(row.timestamp) : undefined;
    if (existing) existing.rows.push(row);
    else {
      const group: Group = { at: row.timestamp, order: row.seq, segment, rows: [row] };
      groups.push(group);
      if (row.timestamp != null) byTime.set(row.timestamp, group);
    }
  }

  if (rule.match === 'exact' || ledger.length === 0) {
    const calls = rule.match === 'exact'
      ? groups.map((group) => callFromGroups([group], group.at))
      : callsWithoutLedger(groups);
    return { events, calls };
  }

  // next-completion:组归给它之后的第一次完成(时刻相等的也算)。离首尾不远的组并进首尾的调用,
  // 离得远的(台账开始得晚、索引比台账新)没有骨干,按边界与用量签名切。
  const completions = [...ledger].sort((a, b) => a.endAt - b.endAt);
  const buckets: Group[][] = completions.map(() => []);
  const before: Group[] = [];
  const after: Group[] = [];
  let cursor = 0;
  for (const group of groups) {
    if (group.at != null) {
      while (cursor < completions.length && completions[cursor]!.endAt < group.at) cursor += 1;
    }
    if (cursor >= completions.length) {
      (group.at != null && group.at > completions[completions.length - 1]!.endAt + LEDGER_EDGE_GAP_MS ? after : buckets[buckets.length - 1])
        .push(group);
    } else if (cursor === 0 && group.at != null && group.at < completions[0]!.endAt - LEDGER_EDGE_GAP_MS) {
      before.push(group);
    } else {
      buckets[cursor]!.push(group);
    }
  }
  const backed = completions.flatMap((completion, index) => buckets[index]!.length > 0 ? [callFromGroups(buckets[index]!, completion.endAt)] : []);
  return { events, calls: [...callsWithoutLedger(before), ...backed, ...callsWithoutLedger(after)] };
}
