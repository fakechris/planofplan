import { describe, expect, test } from 'bun:test';
import {
  assembleSessionTrace,
  modelCallAttributes,
  planIndexTrace,
  toolCallAttributes,
  traceIdFor,
  usageFromLedger,
  usageFromNative,
} from '../src/trace-model.ts';
import type { SourceRef } from '../src/message-evidence.ts';
import type {
  LedgerUsageParts,
  TraceCallSource,
  TraceIndexRow,
  TraceLedgerSource,
} from '../src/trace-model.ts';

const ref = (n: number): SourceRef => ({
  provider: 'p', session_id: 's', message_id: `m${n}`, source_seq: n, source_revision: `sha256:${n}`, parser_version: 16,
});
const user = (order: number, at: number | null) => ({ type: 'user' as const, order, at, sourceRef: ref(order) });
const compaction = (order: number, at: number | null) => ({ type: 'compaction' as const, order, at, sourceRef: ref(order) });

const call = (init: Partial<TraceCallSource> & { endAt: number }): TraceCallSource => ({
  order: null, startAt: null, ledgerWindow: null, nativeEnd: false,
  model: 'model-a', status: 'unknown', error: null, nativeUsage: null, segments: [],
  ...init,
});
const ledgerRow = (endAt: number, parts: Partial<LedgerUsageParts> = {}): TraceLedgerSource => ({
  endAt, model: 'model-a', inputTokens: 100, cachedInputTokens: 20, cacheCreationInputTokens: 5, outputTokens: 30,
  reasoningOutputTokens: 0, ...parts,
});
const tool = (name: string, isError: boolean | null = null) => ({
  kind: 'tool_use' as const, sourceRef: null, tool: { name, isError, error: null, startAt: null, endAt: null },
});
const assemble = (events: Parameters<typeof assembleSessionTrace>[0]['events'], calls: TraceCallSource[], ledger: TraceLedgerSource[] = []) =>
  assembleSessionTrace({ sessionId: 'p:s', provider: 'p', parserVersion: 16, events, calls, ledger });

const row = (init: Partial<TraceIndexRow> & { seq: number }): TraceIndexRow => ({
  role: 'assistant', kind: 'text', toolName: null, timestamp: null, model: null, inputTokens: null, outputTokens: null,
  sourceRef: ref(init.seq), ...init,
});

describe('用量口径 (INV-3625)', () => {
  test('台账的用量逐字段一致,input_tokens 是四段相加得到的含缓存总数', () => {
    const usage = usageFromLedger({ inputTokens: 100, cachedInputTokens: 20, cacheCreationInputTokens: 5, outputTokens: 30, reasoningOutputTokens: 7 });
    expect(usage).toEqual({
      state: 'complete', source: 'ledger', inputTokens: 125, cacheReadInputTokens: 20,
      cacheCreationInputTokens: 5, outputTokens: 30, reasoningOutputTokens: 7,
    });
  });

  test('没上报的量是 Unknown(null),不是 0,也不做部分求和', () => {
    expect(usageFromLedger({ inputTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null, outputTokens: null, reasoningOutputTokens: null }))
      .toMatchObject({ state: 'missing', inputTokens: null, outputTokens: null });
    // 只知道未缓存输入:含缓存的总数未知,不拿 100 冒充
    expect(usageFromLedger({ inputTokens: 100, cachedInputTokens: null, cacheCreationInputTokens: null, outputTokens: 30, reasoningOutputTokens: 0 }))
      .toMatchObject({ state: 'cache_unknown', inputTokens: null, outputTokens: 30 });
    // 原生日志给了含缓存的 input,缓存读写未知
    expect(usageFromNative({ inputTokens: 70, cacheReadInputTokens: null, cacheCreationInputTokens: null, outputTokens: 20, reasoningOutputTokens: null }))
      .toMatchObject({ state: 'cache_unknown', source: 'native', inputTokens: 70, cacheReadInputTokens: null });
    // 负数不是用量
    expect(usageFromLedger({ inputTokens: -1, cachedInputTokens: 20, cacheCreationInputTokens: 5, outputTokens: 30, reasoningOutputTokens: 0 }))
      .toEqual({ state: 'invalid', source: 'ledger', inputTokens: null, cacheReadInputTokens: null, cacheCreationInputTokens: null, outputTokens: null, reasoningOutputTokens: null });
    expect(usageFromNative(null)).toMatchObject({ state: 'missing', inputTokens: null });
  });
});

describe('回合切分 (INV-3625)', () => {
  test('每回合至多一条当前用户消息;调用之前的后续用户消息是前文;调用之后的用户消息开新回合', () => {
    const trace = assemble(
      [user(1, 1000), user(2, 1001), user(3, 5000)],
      [call({ endAt: 2000 }), call({ endAt: 3000 }), call({ endAt: 6000 })],
    );
    expect(trace.turns).toHaveLength(2);
    expect(trace.turns[0]?.userMessage?.sourceRef?.message_id).toBe('m1');
    expect(trace.turns[0]?.priorUserMessages.map((message) => message.sourceRef?.message_id)).toEqual(['m2']);
    expect(trace.turns[0]?.modelCalls.map((item) => item.endAt)).toEqual([2000, 3000]);
    expect(trace.turns[0]?.summary.steps).toBe(2);
    expect(trace.turns[1]?.userMessage?.sourceRef?.message_id).toBe('m3');
    expect(trace.turns[1]?.modelCalls.map((item) => item.endAt)).toEqual([6000]);
    for (const turn of trace.turns) expect(turn.userMessage === null || turn.priorUserMessages.every((m) => m !== turn.userMessage)).toBe(true);
  });

  test('第一条用户消息之前的调用归入一个没有用户消息的开头回合', () => {
    const trace = assemble([user(5, 5000)], [call({ endAt: 1000 }), call({ endAt: 6000 })]);
    expect(trace.turns).toHaveLength(2);
    expect(trace.turns[0]?.userMessage).toBeNull();
    expect(trace.turns[0]?.modelCalls).toHaveLength(1);
    expect(trace.turns[1]?.modelCalls).toHaveLength(1);
  });

  test('compaction 标在它所在的回合里', () => {
    const trace = assemble([user(1, 1000), compaction(4, 2500)], [call({ endAt: 2000 }), call({ endAt: 3000 })]);
    expect(trace.turns).toHaveLength(1);
    expect(trace.turns[0]?.compactions).toHaveLength(1);
    expect(trace.turns[0]?.compactions[0]?.at).toBe(2500);
  });

  test('traceId 由(会话 id,回合序号)确定性地导出', () => {
    const events = [user(1, 1000)];
    const first = assemble(events, [call({ endAt: 2000 })]);
    const again = assemble(events, [call({ endAt: 2000 })]);
    expect(first.turns[0]?.traceId).toBe(again.turns[0]?.traceId);
    expect(first.turns[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(traceIdFor('p:s', 1)).not.toBe(traceIdFor('p:s', 2));
    expect(traceIdFor('p:s', 1)).not.toBe(traceIdFor('p:t', 1));
    expect(first.turns[0]?.modelCalls[0]?.spanId).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('台账对齐 (INV-3625)', () => {
  test('每条台账行对应且只对应一次调用;输出没入索引的台账行自成一个调用', () => {
    const trace = assemble([user(1, 1000)], [call({ endAt: 2000, segments: [tool('Bash')] })], [
      ledgerRow(2000, { outputTokens: 11 }),
      ledgerRow(3000, { outputTokens: 22 }),
      ledgerRow(4000, { outputTokens: 33 }),
    ]);
    const calls = trace.turns.flatMap((turn) => turn.modelCalls);
    expect(calls).toHaveLength(3);
    expect(calls.map((item) => item.usage.outputTokens)).toEqual([11, 22, 33]);
    expect(calls.map((item) => item.ledgerRow)).toEqual([0, 1, 2]);
    // matched 只数有片段的调用;对照关系:rows = matched + ledgerOnly,调用数 = 四项之和。
    expect(trace.ledger).toEqual({ rows: 3, matched: 1, ledgerOnly: 2, nativeUsage: 0, unmeasured: 0 });
  });

  test('对照不变量:台账行数 = matched + ledgerOnly;模型调用数 = 台账行数 + 原生有用量 + 未计量的调用', () => {
    const mixed = assemble([user(1, 1000), user(2, 60_000)], [
      call({ endAt: 2000, segments: [tool('Bash')] }),                       // 对上台账行 0
      call({ endAt: 9000, nativeUsage: { inputTokens: 70, cacheReadInputTokens: null, cacheCreationInputTokens: null, outputTokens: 9, reasoningOutputTokens: null } }), // 台账没有,原生有
      call({ endAt: 20_000, segments: [tool('Read')] }),                     // 台账没有,原生也没有
      call({ endAt: 65_000, nativeEnd: true, startAt: 61_000, ledgerWindow: { from: 61_000, to: 70_000 }, segments: [tool('Edit')] }), // 区间对上台账行 2
    ], [ledgerRow(2000), ledgerRow(40_000), ledgerRow(64_000)]);             // 台账行 1 没有片段
    const calls = mixed.turns.flatMap((turn) => turn.modelCalls);
    expect(calls).toHaveLength(5);
    expect(calls.map((item) => item.ledgerRow)).toEqual([0, null, null, 1, 2]);
    expect(mixed.ledger).toEqual({ rows: 3, matched: 2, ledgerOnly: 1, nativeUsage: 1, unmeasured: 1 });
    expect(mixed.ledger.rows).toBe(mixed.ledger.matched + mixed.ledger.ledgerOnly);
    expect(calls.length).toBe(mixed.ledger.matched + mixed.ledger.ledgerOnly + mixed.ledger.nativeUsage + mixed.ledger.unmeasured);
  });

  test('台账时刻落在调用的原生区间里也算对上(zcode:step 开始 → 工具跑完)', () => {
    const trace = assemble([user(1, 1000)], [
      call({ endAt: 9000, startAt: 2000, nativeEnd: true, ledgerWindow: { from: 2000, to: 9000 } }),
    ], [ledgerRow(5000)]);
    const item = trace.turns[0]?.modelCalls[0];
    expect(item?.ledgerRow).toBe(0);
    expect(item?.usage.source).toBe('ledger');
  });

  test('对不上台账的调用:有原生用量就用原生(标明出处),否则 Unknown;两种都不凭空计 0', () => {
    const trace = assemble([user(1, 1000)], [
      call({ endAt: 2000, nativeUsage: { inputTokens: 70, cacheReadInputTokens: 10, cacheCreationInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 0 } }),
      call({ endAt: 3000 }),
    ]);
    const [native, missing] = trace.turns[0]!.modelCalls;
    expect(native?.usage).toMatchObject({ state: 'complete', source: 'native', inputTokens: 70 });
    expect(native?.ledgerRow).toBeNull();
    expect(missing?.usage).toMatchObject({ state: 'missing', inputTokens: null, outputTokens: null });
    expect(trace.ledger).toEqual({ rows: 0, matched: 0, ledgerOnly: 0, nativeUsage: 1, unmeasured: 1 });
  });
});

describe('时长三态 (INV-3625)', () => {
  test('原生起止为 measured;由时间戳推出的是上界 bounded;都没有为 null', () => {
    const trace = assemble([user(1, 1000)], [
      // 原生起点 1000,原生完成时刻(台账)5000;message 的 completed 9000 含工具执行,不用作终点
      call({ endAt: 9000, startAt: 1000, nativeEnd: true, ledgerWindow: { from: 1000, to: 9000 } }),
      // 没有原生起点:上界从时间线上前一个事件(上一次调用的完成)量起
      call({ endAt: 8000 }),
    ], [ledgerRow(5000), ledgerRow(8000)]);
    const [measured, bounded] = trace.turns[0]!.modelCalls;
    expect(measured).toMatchObject({ startAt: 1000, endAt: 5000, durationMs: 4000, durationKind: 'measured' });
    expect(bounded).toMatchObject({ startAt: 5000, endAt: 8000, durationMs: 3000, durationKind: 'bounded' });
  });

  test('前面没有任何事件可参照时,时长是未知而不是 0', () => {
    const trace = assemble([], [call({ endAt: 4000 })], [ledgerRow(4000)]);
    expect(trace.turns[0]?.modelCalls[0]).toMatchObject({ startAt: null, endAt: 4000, durationMs: null, durationKind: null });
  });

  test('工具调用:原生的 state.time 是 measured;索引里没有起止的就是未知', () => {
    const trace = assemble([user(1, 1000)], [call({
      endAt: 9000, startAt: 1000, nativeEnd: true, ledgerWindow: { from: 1000, to: 9000 },
      segments: [
        { kind: 'tool_use', sourceRef: null, tool: { name: 'Bash', isError: false, error: null, startAt: 2000, endAt: 2700 } },
        tool('Read'),
      ],
    })], [ledgerRow(5000)]);
    const [bash, read] = trace.turns[0]!.modelCalls[0]!.toolCalls;
    expect(bash).toMatchObject({ name: 'Bash', durationMs: 700, durationKind: 'measured', isError: false });
    expect(bash?.parentSpanId).toBe(trace.turns[0]?.modelCalls[0]?.spanId);
    expect(read).toMatchObject({ name: 'Read', startAt: null, endAt: null, durationMs: null, durationKind: null, isError: null });
  });
});

describe('回合摘要 (INV-3625)', () => {
  test('步数、子 Agent 数;工具结果没入索引时失败数是未知,不是 0', () => {
    const trace = assemble([user(1, 1000)], [
      call({ endAt: 2000, segments: [tool('Bash'), tool('Agent')] }),
      call({ endAt: 3000, segments: [tool('TaskOutput')] }),
    ]);
    expect(trace.turns[0]?.summary).toEqual({ steps: 2, toolCalls: 3, subAgents: 1, failures: null });
  });

  test('结果有下落时:失败数 = 出错的工具调用 + 出错的模型调用', () => {
    const trace = assemble([user(1, 1000)], [
      call({ endAt: 2000, segments: [tool('Bash', false), tool('spawn_agent', true)] }),
      call({ endAt: 3000, status: 'error', error: { name: 'RateLimited', code: 'model_rate_limited', message: null }, segments: [tool('Read', false)] }),
    ]);
    expect(trace.turns[0]?.summary).toEqual({ steps: 2, toolCalls: 3, subAgents: 1, failures: 2 });
    expect(trace.turns[0]?.modelCalls[1]?.status).toBe('error');
  });

  test('没有工具调用的回合,失败数是确定的 0', () => {
    const trace = assemble([user(1, 1000)], [call({ endAt: 2000 })]);
    expect(trace.turns[0]?.summary.failures).toBe(0);
  });
});

describe('索引行 → 调用 (INV-3625)', () => {
  test('claude:相同时刻的行是同一次响应;带用量的助手行给出原生用量', () => {
    const { events, calls } = planIndexTrace([
      row({ seq: 1, role: 'user', timestamp: 1000 }),
      row({ seq: 2, timestamp: 2000, model: 'm-1', inputTokens: 80, outputTokens: 9 }),
      row({ seq: 3, kind: 'tool_use', toolName: 'Bash', timestamp: 2000 }),
      row({ seq: 4, kind: 'tool_use', toolName: 'Read', timestamp: 2400 }),
    ], [], { match: 'exact', groupBy: 'timestamp' });
    expect(events).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ order: 2, endAt: 2000, model: 'm-1' });
    expect(calls[0]?.segments.map((segment) => segment.kind)).toEqual(['text', 'tool_use']);
    expect(calls[0]?.nativeUsage).toMatchObject({ inputTokens: 80, outputTokens: 9, cacheReadInputTokens: null });
    expect(calls[1]).toMatchObject({ order: 4, endAt: 2400, nativeUsage: null });
  });

  test('claude:晚几百毫秒的组在窗口内对上台账行;对不上的成为没有台账行的调用', () => {
    const { events, calls } = planIndexTrace([
      row({ seq: 1, role: 'user', timestamp: 1000 }),
      row({ seq: 2, kind: 'tool_use', toolName: 'Bash', timestamp: 2400 }),
      row({ seq: 3, kind: 'tool_use', toolName: 'Read', timestamp: 9000 }),
    ], [], { match: 'exact', groupBy: 'timestamp' });
    const trace = assemble(events, calls, [ledgerRow(2700), ledgerRow(12000)]);
    const items = trace.turns[0]!.modelCalls;
    // 2400 的组对上 2700 的台账行;9000 的组离 12000 太远,是没有台账行的调用;12000 的台账行自成一个调用。
    expect(items.map((item) => item.ledgerRow)).toEqual([0, null, 1]);
    expect(trace.ledger).toEqual({ rows: 2, matched: 1, ledgerOnly: 1, nativeUsage: 0, unmeasured: 1 });
  });

  test('codex:两条相邻完成时刻之间的输出行归给后一次完成,调用数等于台账行数', () => {
    const { events, calls } = planIndexTrace([
      row({ seq: 1, role: 'user', timestamp: 500 }),
      row({ seq: 2, kind: 'tool_use', toolName: 'shell', timestamp: 900 }),
      row({ seq: 3, kind: 'tool_use', toolName: 'shell', timestamp: 1100 }),
      row({ seq: 4, kind: 'tool_use', toolName: 'shell', timestamp: 1500 }),
      // 最后一条台账行之后 500ms 的行:同一次调用(台账时刻是完成时刻,行在完成前后落库)
      row({ seq: 5, kind: 'tool_use', toolName: 'shell', timestamp: 2500 }),
    ], [{ endAt: 1000 }, { endAt: 2000 }], { match: 'next-completion', groupBy: 'row' });
    const trace = assemble(events, calls, [ledgerRow(1000), ledgerRow(2000)]);
    const items = trace.turns[0]!.modelCalls;
    expect(items.map((item) => item.endAt)).toEqual([1000, 2000]);
    expect(items.map((item) => item.toolCalls.length)).toEqual([1, 3]);
    expect(trace.ledger).toEqual({ rows: 2, matched: 2, ledgerOnly: 0, nativeUsage: 0, unmeasured: 0 });
  });

  test('claude:一次响应写成多行、各行时刻不同(台账时刻是最后一行)——归成一次调用,用量不重复', () => {
    const usageOfRow = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens });
    const { events, calls } = planIndexTrace([
      row({ seq: 1, role: 'user', timestamp: 1000 }),
      row({ seq: 2, timestamp: 8000, model: 'm-1', ...usageOfRow(80, 9) }),
      row({ seq: 3, kind: 'tool_use', toolName: 'Bash', timestamp: 9900 }),
      row({ seq: 4, timestamp: 15_000, model: 'm-1', ...usageOfRow(90, 11) }),
      row({ seq: 5, kind: 'tool_use', toolName: 'Read', timestamp: 16_900 }),
    ], [{ endAt: 10_000 }, { endAt: 17_000 }], { match: 'next-completion', groupBy: 'timestamp' });
    const ledger = [
      { ...ledgerRow(10_000), inputTokens: 60, cachedInputTokens: 15, cacheCreationInputTokens: 5, outputTokens: 9 },
      { ...ledgerRow(17_000), inputTokens: 70, cachedInputTokens: 15, cacheCreationInputTokens: 5, outputTokens: 11 },
    ];
    const trace = assemble(events, calls, ledger);
    const items = trace.turns[0]!.modelCalls;
    expect(items.map((item) => [item.endAt, item.ledgerRow, item.toolCalls.length, item.outputs.length])).toEqual([
      [10_000, 0, 1, 1],
      [17_000, 1, 1, 1],
    ]);
    // 两次调用的用量之和就是台账之和:没有多出带重复用量的调用。
    expect(items.map((item) => item.usage.inputTokens)).toEqual([80, 90]);
    expect(trace.ledger).toEqual({ rows: 2, matched: 2, ledgerOnly: 0, nativeUsage: 0, unmeasured: 0 });
  });

  test('台账开始得晚、索引比台账新:离首尾超过边缘间隔的输出没有骨干,按用户消息与用量签名切成自己的调用', () => {
    const usageOfRow = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens });
    const { events, calls } = planIndexTrace([
      row({ seq: 1, role: 'user', timestamp: 0 }),
      row({ seq: 2, timestamp: 1000, ...usageOfRow(10, 1) }),
      row({ seq: 3, kind: 'tool_use', toolName: 'Bash', timestamp: 1500 }),
      row({ seq: 4, timestamp: 30_000, ...usageOfRow(20, 2) }),
      row({ seq: 5, role: 'user', timestamp: 100_000 }),
      row({ seq: 6, timestamp: 101_000, ...usageOfRow(30, 3) }),
      row({ seq: 7, kind: 'tool_use', toolName: 'Read', timestamp: 101_500 }),
    ], [{ endAt: 2_000_000 }], { match: 'next-completion', groupBy: 'timestamp' });
    const trace = assemble(events, calls, [ledgerRow(2_000_000)]);
    const items = trace.turns.flatMap((turn) => turn.modelCalls);
    // 1000 与 1500 是一次响应(用量签名相同,工具行没有用量);30000 是新的一次;用户消息之后又是一次。
    expect(items.map((item) => [item.endAt, item.ledgerRow, item.toolCalls.length, item.usage.inputTokens, item.usage.source])).toEqual([
      [1500, null, 1, 10, 'native'],
      [30_000, null, 0, 20, 'native'],
      [101_500, null, 1, 30, 'native'],
      [2_000_000, 0, 0, 125, 'ledger'],
    ]);
    expect(trace.ledger).toEqual({ rows: 1, matched: 0, ledgerOnly: 1, nativeUsage: 3, unmeasured: 0 });

    const ahead = planIndexTrace([
      row({ seq: 1, role: 'user', timestamp: 0 }),
      row({ seq: 2, timestamp: 1000, ...usageOfRow(50, 5) }),
      row({ seq: 3, kind: 'tool_use', toolName: 'Bash', timestamp: 1500 }),
      row({ seq: 4, timestamp: 2_001_000, ...usageOfRow(60, 6) }),
      row({ seq: 5, timestamp: 2_100_000, ...usageOfRow(70, 7) }),
    ], [{ endAt: 1000 }], { match: 'next-completion', groupBy: 'timestamp' });
    const aheadTrace = assemble(ahead.events, ahead.calls, [ledgerRow(1000)]);
    // 1500 的工具行离台账行很近,并进同一次调用;两分钟之后的两次响应各成一次调用,用量取原生。
    expect(aheadTrace.turns[0]!.modelCalls.map((item) => [item.endAt, item.ledgerRow, item.usage.inputTokens, item.toolCalls.length])).toEqual([
      [1000, 0, 125, 1],
      [2_001_000, null, 60, 0],
      [2_100_000, null, 70, 0],
    ]);
    expect(aheadTrace.ledger).toEqual({ rows: 1, matched: 1, ledgerOnly: 0, nativeUsage: 2, unmeasured: 0 });
  });

  test('完全没有台账的会话:按用户消息与用量签名切,每个用户回合至少一次调用', () => {
    const usageOfRow = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens });
    const { calls } = planIndexTrace([
      row({ seq: 1, role: 'user', timestamp: 0 }),
      row({ seq: 2, timestamp: 1000, ...usageOfRow(1, 1) }),
      row({ seq: 3, kind: 'tool_use', toolName: 'Bash', timestamp: 1100 }),
      row({ seq: 4, timestamp: 2000, ...usageOfRow(2, 2) }),
      row({ seq: 5, role: 'user', timestamp: 3000 }),
      row({ seq: 6, timestamp: 4000, ...usageOfRow(3, 3) }),
    ], [], { match: 'next-completion', groupBy: 'timestamp' });
    expect(calls.map((call) => [call.order, call.endAt, call.segments.length, call.nativeUsage?.inputTokens])).toEqual([
      [2, 1100, 2, 1],
      [4, 2000, 1, 2],
      [6, 4000, 1, 3],
    ]);
  });

  test('system/summary 行是 compaction,不进输出', () => {
    const { events, calls } = planIndexTrace([
      row({ seq: 1, role: 'system', kind: 'summary', timestamp: 1000 }),
    ], [], { match: 'exact', groupBy: 'timestamp' });
    expect(events).toEqual([{ type: 'compaction', order: 1, at: 1000, sourceRef: ref(1) }]);
    expect(calls).toHaveLength(0);
  });
});

describe('属性词汇 (INV-3625)', () => {
  test('共有键与 LumenBox 逐字一致;Unknown 的量不出现在属性里', () => {
    const trace = assemble([user(1, 1000)], [call({ endAt: 2000 }), call({ endAt: 4000 })], [ledgerRow(2000)]);
    const [known, unknown] = trace.turns[0]!.modelCalls;
    expect(modelCallAttributes(trace, trace.turns[0]!, known!)).toEqual({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'p',
      'gen_ai.system': 'p',
      'gen_ai.request.model': 'model-a',
      'gen_ai.response.model': 'model-a',
      'gen_ai.usage.input_tokens': 125,
      'gen_ai.usage.output_tokens': 30,
      'gen_ai.usage.cache_read.input_tokens': 20,
      'gen_ai.usage.cache_creation.input_tokens': 5,
      'gen_ai.usage.reasoning.output_tokens': 0,
      'pop.observation': 'reconstructed',
      'pop.session.id': 'p:s',
      'pop.turn.index': 1,
      'pop.usage.state': 'complete',
      'pop.usage.source': 'ledger',
      'pop.duration.kind': 'bounded',
      'pop.time.start': 1000,
      'pop.time.end': 2000,
    });
    const attrs = modelCallAttributes(trace, trace.turns[0]!, unknown!);
    expect(attrs).not.toHaveProperty('gen_ai.usage.input_tokens');
    expect(attrs).not.toHaveProperty('pop.duration.kind');
    expect(attrs['pop.usage.state']).toBe('missing');
  });

  test('工具调用的属性', () => {
    const trace = assemble([user(1, 1000)], [call({ endAt: 2000, segments: [tool('Bash', true)] })]);
    const toolCall = trace.turns[0]!.modelCalls[0]!.toolCalls[0]!;
    expect(toolCallAttributes(trace, toolCall)).toMatchObject({
      'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'Bash', 'pop.tool.result.error': 'true',
    });
    const unknownTool = toolCallAttributes(trace, { ...toolCall, isError: null });
    expect(unknownTool).not.toHaveProperty('pop.tool.result.error');
  });
});
