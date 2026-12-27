import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryDb } from '../src/db.ts';
import { readMessageEvidence } from '../src/message-evidence.ts';
import { handleMcpBody } from '../src/mcp.ts';
import { createServer } from '../src/server.ts';
import { pageTraceTurns, readSessionTrace, TraceReadError, traceChart, traceView } from '../src/trace-reader.ts';
import type { SourceRef } from '../src/message-evidence.ts';
import { messagesFromZcodeDb } from '../src/transcript.ts';
import type { SessionMessageRow, UsageRecord } from '../src/types.ts';

const T = Date.UTC(2026, 11, 20, 8, 0, 0);
const SID = 'claude:t-abc';
const ZID = 'zcode:z-native';

type MemoryStore = ReturnType<typeof openMemoryDb>;

function message(seq: number, role: SessionMessageRow['role'], kind: SessionMessageRow['kind'], at: number, extra: Partial<SessionMessageRow> = {}): SessionMessageRow {
  return {
    id: `${SID}:m${seq}`, sessionId: SID, seq, role, kind, toolName: null, text: `row ${seq}`,
    timestamp: T + at, model: null, inputTokens: null, outputTokens: null, parserVersion: 16, ...extra,
  };
}

function ledger(n: number, at: number, parts: { input: number; cached: number; write: number; output: number; reasoning: number }, sessionId: string | null = 't-abc', provider = 'claude'): UsageRecord {
  return {
    id: `local:test:${n}`, day: '2026-12-20', timestamp: T + at, provider, model: provider === 'claude' ? 'claude-m' : 'z-m',
    sessionId, inputTokens: parts.input, cachedInputTokens: parts.cached, cacheCreationInputTokens: parts.write,
    outputTokens: parts.output, reasoningOutputTokens: parts.reasoning,
    totalTokens: parts.input + parts.cached + parts.write + parts.output,
    billableTokens: null, estimatedCostUsd: null, source: 'local', confidence: 'measured',
  };
}

/** claude:两回合。第一回合的一次响应(文本 + 工具)与台账行同时刻;第二回合的响应晚台账 0ms → 窗口对上,另有一条没有输出的台账行。 */
function claudeFixture() {
  const store = openMemoryDb();
  store.upsertSessions([{ id: SID, provider: 'claude', nativeId: 't-abc', cwd: '/repo', title: 't', sourceFile: null, startedAt: T, updatedAt: T + 40_000, seenAt: T, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null }]);
  store.upsertSessionMessages([
    message(1, 'user', 'text', 0, { text: '把部署脚本改成幂等的\n顺便补测试' }),
    message(2, 'assistant', 'text', 2_000, { model: 'claude-m', inputTokens: 100, outputTokens: 50 }),
    message(3, 'tool', 'tool_use', 2_000, { toolName: 'Edit' }),
    message(4, 'user', 'text', 10_000, { text: '继续' }),
    message(5, 'tool', 'tool_use', 12_000, { toolName: 'Bash' }),
    message(6, 'assistant', 'text', 12_000, { model: 'claude-m', inputTokens: 20, outputTokens: 30 }),
  ]);
  store.upsertUsageRecords([
    ledger(1, 2_000, { input: 10, cached: 80, write: 10, output: 50, reasoning: 0 }),
    ledger(2, 12_500, { input: 20, cached: 0, write: 0, output: 30, reasoning: 5 }),
    ledger(3, 30_000, { input: 1, cached: 0, write: 0, output: 1, reasoning: 0 }),
    // 别的 provider 即使 session id 相同,也不是这个会话的用量。
    ledger(4, 2_100, { input: 999, cached: 0, write: 0, output: 999, reasoning: 0 }, 't-abc', 'codex'),
    // 同一个会话在 grok 目录名与台账名下的对应:目录 grok ↔ 台账 grok-cli。
    ledger(5, 2_200, { input: 7, cached: 0, write: 0, output: 7, reasoning: 0 }, 'g-1', 'grok-cli'),
  ]);
  return store;
}

/** 轨迹里出现的每一个 SourceRef 都要能被 read_message 原样校验。 */
function everySourceRef(trace: ReturnType<typeof readSessionTrace>): SourceRef[] {
  const refs: SourceRef[] = [];
  for (const turn of trace.turns) {
    for (const event of [turn.userMessage, ...turn.priorUserMessages, ...turn.compactions]) if (event?.sourceRef) refs.push(event.sourceRef);
    for (const call of turn.modelCalls) {
      for (const item of [...call.toolCalls, ...call.outputs]) if (item.sourceRef) refs.push(item.sourceRef);
    }
  }
  return refs;
}

describe('轨迹读取:索引 + 台账 (INV-3625)', () => {
  test('claude:usage 与台账逐字段一致,模型调用数等于台账行数', () => {
    const trace = readSessionTrace(claudeFixture(), SID);
    expect(trace.provider).toBe('claude');
    expect(trace.observation).toBe('reconstructed');
    expect(trace.parserVersion).toBe(16);
    expect(trace.turns).toHaveLength(2);
    const [first, second] = trace.turns;
    expect(first!.userMessage?.sourceRef?.message_id).toBe(`${SID}:m1`);
    expect(first!.modelCalls).toHaveLength(1);
    // 含缓存的输入 = 四段相加;其余各段原样来自台账。
    expect(first!.modelCalls[0]!.usage).toEqual({
      state: 'complete', source: 'ledger', inputTokens: 100, cacheReadInputTokens: 80, cacheCreationInputTokens: 10, outputTokens: 50, reasoningOutputTokens: 0,
    });
    expect(first!.modelCalls[0]!.requestModel).toBe('claude-m');
    expect(first!.modelCalls[0]!.ledgerRow).toBe(0);
    // 索引里没有工具结果:成败未知,不是 0。
    expect(first!.modelCalls[0]!.toolCalls.map((tool) => [tool.name, tool.isError, tool.durationKind])).toEqual([['Edit', null, null]]);
    expect(first!.summary).toEqual({ steps: 1, toolCalls: 1, subAgents: 0, failures: null });
    // 日志时间戳推出的时长是上界。
    expect(first!.modelCalls[0]!.durationKind).toBe('bounded');
    // 两次对上台账的调用,用量之和就是台账:没有把同一次响应的行再数一遍。
    expect(trace.turns.flatMap((turn) => turn.modelCalls).reduce((sum, call) => sum + (call.usage.inputTokens ?? 0), 0)).toBe(121);
    // 第二回合:晚 500ms 的那次响应在窗口内对上台账行;之后那条没有输出的台账行自成一个调用。
    expect(second!.userMessage?.sourceRef?.message_id).toBe(`${SID}:m4`);
    // 调用的终点是台账完成时刻(日志里这次响应最后一行的时刻;索引行可早几百毫秒到几秒)。
    expect(second!.modelCalls.map((call) => [call.ledgerRow, call.endAt, call.toolCalls.length, call.outputs.length])).toEqual([
      [1, T + 12_500, 1, 1],
      [2, T + 30_000, 0, 0],
    ]);
    expect(second!.modelCalls[0]!.usage.source).toBe('ledger');
    expect(trace.ledger).toEqual({ rows: 3, matched: 2, ledgerOnly: 1, nativeUsage: 0, unmeasured: 0 });
    const calls = trace.turns.flatMap((turn) => turn.modelCalls);
    expect(calls).toHaveLength(trace.ledger.rows);
    expect(new Set(calls.map((call) => call.spanId)).size).toBe(calls.length);
    expect(new Set(trace.turns.map((turn) => turn.traceId)).size).toBe(2);
  });

  test('轨迹里的 SourceRef 与 read_message 同算法,能原样校验', () => {
    const store = claudeFixture();
    const trace = readSessionTrace(store, SID);
    const refs = everySourceRef(trace);
    expect(refs.length).toBeGreaterThan(4);
    for (const ref of refs) {
      expect(readMessageEvidence(store, { source_ref: ref }).source_ref).toEqual(ref);
    }
  });

  test('默认不带正文;要预览时只给用户消息的开头', () => {
    const store = claudeFixture();
    expect(JSON.stringify(readSessionTrace(store, SID))).not.toContain('幂等');
    // 多余的空白压成一个空格;放不下就截断并加省略号;装得下就原样给。
    expect(readSessionTrace(store, SID, { preview: 6 }).turns[0]!.userMessage?.preview).toBe('把部署脚本改…');
    expect(readSessionTrace(store, SID, { preview: 160 }).turns[0]!.userMessage?.preview).toBe('把部署脚本改成幂等的 顺便补测试');
    expect(readSessionTrace(store, SID, { preview: 160 }).turns[1]!.userMessage?.preview).toBe('继续');
  });

  test('隐藏与墓碑会话被拒绝,未知会话 404', () => {
    const hidden = claudeFixture();
    hidden.setSessionHidden(SID, true);
    try {
      readSessionTrace(hidden, SID);
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(TraceReadError);
      expect((error as TraceReadError).code).toBe('SESSION_HIDDEN');
    }
    const tombstoned = claudeFixture();
    tombstoned.tombstoneSession(SID, null);
    expect(() => readSessionTrace(tombstoned, SID)).toThrow(TraceReadError);
    expect(() => readSessionTrace(tombstoned, 'claude:nope')).toThrow('session not found');
    // 取消隐藏后恢复可见。
    hidden.setSessionHidden(SID, false);
    expect(readSessionTrace(hidden, SID).turns).toHaveLength(2);
  });

  test('没有台账的会话:用量 Unknown 而不是 0;全空会话返回空轨迹', () => {
    const store = openMemoryDb();
    store.upsertSessions([{ id: 'kimi:k1', provider: 'kimi', nativeId: 'k1', cwd: null, title: null, sourceFile: null, startedAt: null, updatedAt: T, seenAt: T, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null }]);
    store.upsertSessionMessages([
      { id: 'kimi:k1:a', sessionId: 'kimi:k1', seq: 1, role: 'user', kind: 'text', toolName: null, text: '你好', timestamp: T, model: null, inputTokens: null, outputTokens: null },
      { id: 'kimi:k1:b', sessionId: 'kimi:k1', seq: 2, role: 'assistant', kind: 'text', toolName: null, text: '你好!', timestamp: T + 900, model: 'kimi-m', inputTokens: null, outputTokens: null },
    ]);
    const call = readSessionTrace(store, 'kimi:k1').turns[0]!.modelCalls[0]!;
    expect(call.usage).toEqual({ state: 'missing', source: null, inputTokens: null, cacheReadInputTokens: null, cacheCreationInputTokens: null, outputTokens: null, reasoningOutputTokens: null });
    expect(call.requestModel).toBe('kimi-m');
    store.upsertSessions([{ id: 'codex:empty', provider: 'codex', nativeId: 'empty', cwd: null, title: null, sourceFile: null, startedAt: null, updatedAt: T, seenAt: T, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null }]);
    expect(readSessionTrace(store, 'codex:empty').turns).toEqual([]);
  });

  test('台账按 session_id 走索引', () => {
    const store = claudeFixture();
    const plan = (store.db.query('EXPLAIN QUERY PLAN SELECT id FROM usage_records WHERE session_id = ?').all('x') as Array<{ detail: string }>)
      .map((row) => row.detail).join(' | ');
    expect(plan).toContain('idx_usage_records_session');
  });
});

// ---- zcode:原生日志 ---------------------------------------------------------------------

interface NativePart { id: string; message: string; sequence: number; data: Record<string, unknown> }

/** 一个 zcode 原生库的最小复刻:message / part 两张表,列名与真实库一致。文件名故意不以 .sqlite 结尾:靠 provider 认,不靠后缀。 */
function writeZcodeDb(dir: string, messages: Array<{ id: string; at: number; data: Record<string, unknown> }>, parts: NativePart[]): string {
  const path = join(dir, 'zcode-store.db');
  const db = new Database(path);
  db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER, time_updated INTEGER, data TEXT, sequence INTEGER);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER, time_updated INTEGER, data TEXT, sequence INTEGER)`);
  for (const [index, item] of messages.entries()) {
    db.query('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run(item.id, 'z-native', item.at, item.at, JSON.stringify(item.data), index);
  }
  for (const item of parts) {
    db.query('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?, ?)').run(item.id, item.message, 'z-native', 0, 0, JSON.stringify(item.data), item.sequence);
  }
  db.close();
  return path;
}

function zcodeFixture(options: { nativeFile?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pop-trace-zcode-'));
  const path = writeZcodeDb(dir, [
    { id: 'u1', at: T, data: { role: 'user', time: { created: T } } },
    { id: 'a1', at: T + 1_000, data: {
      role: 'assistant', time: { created: T + 1_000, completed: T + 9_000 }, modelId: 'glm-5', providerId: 'zhipu', finish: 'tool-calls',
      tokens: { total: 1_280, input: 1_200, output: 80, reasoning: 20, cache: { read: 1_000, write: 100 } },
    } },
    { id: 'a2', at: T + 9_500, data: {
      role: 'assistant', time: { created: T + 9_500, completed: T + 20_000 }, modelId: 'glm-5', providerId: 'zhipu', finish: 'tool-calls',
      tokens: { total: 210, input: 200, output: 10, reasoning: 0, cache: { read: 180, write: 0 } },
    } },
    { id: 'a3', at: T + 20_500, data: {
      role: 'assistant', time: { created: T + 20_500, completed: T + 24_000 }, modelId: 'glm-5', providerId: 'zhipu', finish: 'stop',
      tokens: { total: 940, input: 900, output: 40, reasoning: 0, cache: { read: 800, write: 0 } },
    } },
    { id: 'u2', at: T + 30_000, data: { role: 'user', time: { created: T + 30_000 } } },
  ], [
    { id: 'pu1', message: 'u1', sequence: 0, data: { type: 'text', text: '修一下测试' } },
    { id: 'pa1-r', message: 'a1', sequence: 0, data: { type: 'reasoning', text: '先看看', time: { start: T + 1_100, end: T + 1_900 } } },
    { id: 'pa1-t', message: 'a1', sequence: 1, data: { type: 'tool', callID: 'c1', tool: 'Bash', state: { status: 'completed', input: { cmd: 'ls' }, output: 'ok', time: { start: T + 2_500, end: T + 6_000 } } } },
    { id: 'pa1-x', message: 'a1', sequence: 2, data: { type: 'text', text: '好的' } },
    { id: 'pa2-a', message: 'a2', sequence: 0, data: { type: 'tool', callID: 'c2', tool: 'Agent', state: { status: 'error', error: 'spawn failed: quota', time: { start: T + 11_000, end: T + 15_000 } } } },
    { id: 'pa3-x', message: 'a3', sequence: 0, data: { type: 'text', text: '完成' } },
    { id: 'pu2', message: 'u2', sequence: 0, data: { type: 'text', text: '谢谢' } },
  ]);
  const store = openMemoryDb();
  const sourceFile = options.nativeFile ?? path;
  store.upsertSessions([{ id: ZID, provider: 'zcode', nativeId: 'z-native', cwd: '/repo', title: 'z', sourceFile, startedAt: T, updatedAt: T + 30_000, seenAt: T, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null }]);
  // 索引行由真实的 zcode 解析器生成:id = `<session id>:<part id>`。
  store.upsertSessionMessages(messagesFromZcodeDb(path, 'z-native', ZID));
  store.upsertUsageRecords([
    ledger(1, 8_000, { input: 100, cached: 1_000, write: 100, output: 80, reasoning: 20 }, 'z-native', 'zcode'),
    ledger(2, 10_000, { input: 20, cached: 180, write: 0, output: 10, reasoning: 0 }, 'z-native', 'zcode'),
    ledger(3, 23_500, { input: 100, cached: 800, write: 0, output: 40, reasoning: 0 }, 'z-native', 'zcode'),
  ]);
  return { store, path, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

describe('轨迹读取:zcode 原生日志 (INV-3625)', () => {
  test('一步 = 一次模型调用:原生起点 + 台账完成为 measured;工具起止与成败是原生事实', () => {
    const { store, cleanup } = zcodeFixture();
    try {
      const trace = readSessionTrace(store, ZID, { preview: 40 });
      expect(trace.turns).toHaveLength(2);
      const turn = trace.turns[0]!;
      expect(turn.userMessage?.preview).toBe('修一下测试');
      expect(turn.userMessage?.sourceRef?.message_id).toBe(`${ZID}:pu1`);
      expect(turn.modelCalls.map((call) => [call.requestModel, call.status, call.startAt, call.endAt, call.durationMs, call.durationKind, call.ledgerRow])).toEqual([
        ['glm-5', 'ok', T + 1_000, T + 8_000, 7_000, 'measured', 0],
        ['glm-5', 'ok', T + 9_500, T + 10_000, 500, 'measured', 1],
        ['glm-5', 'ok', T + 20_500, T + 23_500, 3_000, 'measured', 2],
      ]);
      // usage 取台账(与原生上报一致):input 含缓存。
      expect(turn.modelCalls[0]!.usage).toEqual({ state: 'complete', source: 'ledger', inputTokens: 1_200, cacheReadInputTokens: 1_000, cacheCreationInputTokens: 100, outputTokens: 80, reasoningOutputTokens: 20 });
      const [bash] = turn.modelCalls[0]!.toolCalls;
      expect(bash).toMatchObject({ name: 'Bash', isError: false, startAt: T + 2_500, endAt: T + 6_000, durationKind: 'measured', sourceRef: { message_id: `${ZID}:pa1-t` } });
      // 推理片段没入索引(SourceRef 为 null),文本片段入索引。
      expect(turn.modelCalls[0]!.outputs.map((item) => [item.kind, item.sourceRef?.message_id ?? null])).toEqual([['reasoning', null], ['text', `${ZID}:pa1-x`]]);
      expect(turn.modelCalls[1]!.toolCalls[0]).toMatchObject({ name: 'Agent', isError: true, error: { name: null, code: null, message: 'spawn failed: quota' } });
      expect(turn.summary).toEqual({ steps: 3, toolCalls: 2, subAgents: 1, failures: 1 });
      expect(turn.durationKind).toBe('bounded');
      // 第二回合只有一条用户消息,没有调用。
      expect(trace.turns[1]).toMatchObject({ modelCalls: [], summary: { steps: 0, toolCalls: 0, subAgents: 0, failures: 0 } });
      expect(trace.ledger).toEqual({ rows: 3, matched: 3, ledgerOnly: 0, nativeUsage: 0, unmeasured: 0 });
      expect(trace.turns.flatMap((item) => item.modelCalls)).toHaveLength(trace.ledger.rows);
      for (const ref of everySourceRef(trace)) {
        expect(readMessageEvidence(store, { source_ref: ref }).source_ref).toEqual(ref);
      }
      expect(everySourceRef(trace).length).toBeGreaterThanOrEqual(4);
    } finally {
      cleanup();
    }
  });

  test('回合边界取自原生的来源标注:运行时注入不是回合,compact_summary 是压缩事件,时间线事件不是调用', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pop-trace-zcode-inject-'));
    const ok = (created: number, completed: number, extra: Record<string, unknown> = {}) => ({
      role: 'assistant', time: { created: T + created, completed: T + completed }, modelId: 'glm-5', providerId: 'zhipu', finish: 'tool-calls',
      tokens: { total: 210, input: 200, output: 10, reasoning: 0, cache: { read: 180, write: 0 } }, ...extra,
    });
    const tool = (name: string, status: 'completed' | 'error', start: number, end: number) => ({ type: 'tool', callID: `c-${name}`, tool: name, state: { status, input: {}, output: 'ok', time: { start: T + start, end: T + end } } });
    const path = writeZcodeDb(dir, [
      { id: 'u1', at: T, data: { role: 'user', time: { created: T }, semantics: { origin: 'real_user', kind: 'user_prompt' } } },
      { id: 'a1', at: T + 1_000, data: ok(1_000, 5_000) },
      // 用户在工具运行期间排队的消息:创建时刻早于上一步的完成时刻
      { id: 'uq', at: T + 2_000, data: { role: 'user', time: { created: T + 2_000 }, semantics: { origin: 'real_user', kind: 'user_prompt' } } },
      { id: 'r1', at: T + 5_500, data: { role: 'user', time: { created: T + 5_500 }, semantics: { origin: 'agent_runtime', kind: 'todo_reminder' } } },
      { id: 'a2', at: T + 6_000, data: ok(6_000, 9_000) },
      { id: 'c1', at: T + 9_500, data: { role: 'user', time: { created: T + 9_500 }, semantics: { origin: 'agent_runtime', kind: 'compact_summary' } } },
      { id: 'a3', at: T + 10_000, data: ok(10_000, 12_000, { finish: 'stop' }) },
      { id: 't1', at: T + 12_500, data: { ...ok(12_500, 12_600), semantics: { origin: 'system', kind: 'timeline_event' } } },
      { id: 'u2', at: T + 13_000, data: { role: 'user', time: { created: T + 13_000 }, semantics: { origin: 'real_user', kind: 'user_prompt' } } },
      { id: 'a4', at: T + 13_500, data: { ...ok(13_500, 14_000), finish: null, error: { name: 'AiSdkModelAdapterError', data: 'rate limited' } } },
    ], [
      { id: 'pu1', message: 'u1', sequence: 0, data: { type: 'text', text: '修一下' } },
      { id: 'pa1-r', message: 'a1', sequence: 0, data: { type: 'reasoning', text: '想想' } },
      { id: 'pa1-t', message: 'a1', sequence: 1, data: tool('Bash', 'completed', 2_000, 4_500) },
      { id: 'puq', message: 'uq', sequence: 0, data: { type: 'text', text: '顺便加个测试' } },
      { id: 'pr1', message: 'r1', sequence: 0, data: { type: 'text', text: '提醒:记得更新 todo' } },
      { id: 'pa2-t', message: 'a2', sequence: 0, data: tool('Read', 'completed', 6_500, 8_000) },
      { id: 'pc1', message: 'c1', sequence: 0, data: { type: 'text', text: '此前的工作摘要…' } },
      { id: 'pa3-x', message: 'a3', sequence: 0, data: { type: 'text', text: '完成' } },
      { id: 'pt1', message: 't1', sequence: 0, data: { type: 'text', text: '系统提示' } },
      { id: 'pu2', message: 'u2', sequence: 0, data: { type: 'text', text: '继续' } },
      { id: 'pa4-x', message: 'a4', sequence: 0, data: { type: 'text', text: '' } },
    ]);
    const store = openMemoryDb();
    try {
      store.upsertSessions([{ id: ZID, provider: 'zcode', nativeId: 'z-native', cwd: null, title: null, sourceFile: path, startedAt: T, updatedAt: T, seenAt: T, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null }]);
      // planofplan 的索引把 5 条 user 角色的文本都当成 user 行,包括运行时注入的提醒与压缩摘要:轨迹不能跟着它们切回合
      store.upsertSessionMessages(messagesFromZcodeDb(path, 'z-native', ZID));
      expect(store.db.query("SELECT count(*) AS n FROM session_messages WHERE session_id = ? AND role = 'user'").get(ZID)).toEqual({ n: 5 });
      store.upsertUsageRecords([
        ledger(1, 4_000, { input: 20, cached: 180, write: 0, output: 10, reasoning: 0 }, 'z-native', 'zcode'),
        ledger(2, 8_000, { input: 20, cached: 180, write: 0, output: 10, reasoning: 0 }, 'z-native', 'zcode'),
        ledger(3, 11_000, { input: 20, cached: 180, write: 0, output: 10, reasoning: 0 }, 'z-native', 'zcode'),
        ledger(4, 13_800, { input: 20, cached: 180, write: 0, output: 10, reasoning: 0 }, 'z-native', 'zcode'),
      ]);
      const trace = readSessionTrace(store, ZID, { preview: 40 });
      // 三个回合:u1 → uq(排队消息,不是前文) → u2。提醒与压缩摘要都不开回合。
      expect(trace.turns.map((turn) => [turn.userMessage?.sourceRef?.message_id, turn.userMessage?.preview, turn.modelCalls.length, turn.compactions.length, turn.priorUserMessages.length])).toEqual([
        [`${ZID}:pu1`, '修一下', 1, 0, 0],
        [`${ZID}:puq`, '顺便加个测试', 2, 1, 0],
        [`${ZID}:pu2`, '继续', 1, 0, 0],
      ]);
      // a1 归第一回合:按位置(它在排队消息之前),不按时间(它的完成时刻晚于排队消息的创建时刻)
      expect(trace.turns[0]!.modelCalls[0]!.toolCalls[0]!.name).toBe('Bash');
      // 时间线事件(t1)不是模型调用;压缩事件挂在被压缩的回合上
      expect(trace.turns[1]!.modelCalls.map((call) => call.toolCalls[0]?.name ?? call.outputs[0]?.sourceRef?.message_id)).toEqual(['Read', `${ZID}:pa3-x`]);
      expect(trace.turns[1]!.compactions[0]!.sourceRef?.message_id).toBe(`${ZID}:pc1`);
      // 出错的一步
      expect(trace.turns[2]!.modelCalls[0]).toMatchObject({ status: 'error', error: { name: 'AiSdkModelAdapterError', message: 'rate limited' } });
      expect(trace.turns[2]!.summary.failures).toBe(1);
      expect(trace.ledger).toEqual({ rows: 4, matched: 4, ledgerOnly: 0, nativeUsage: 0, unmeasured: 0 });
      expect(trace.turns.flatMap((turn) => turn.modelCalls)).toHaveLength(trace.ledger.rows);
      for (const ref of everySourceRef(trace)) {
        expect(readMessageEvidence(store, { source_ref: ref }).source_ref).toEqual(ref);
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('原生日志没有台账行时用原生上报的用量;出错的一步记为 error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pop-trace-zcode-err-'));
    const file = writeZcodeDb(dir, [
      { id: 'a1', at: T + 1_000, data: { role: 'assistant', time: { created: T + 1_000, completed: T + 3_000 }, modelId: 'glm-5', error: { name: 'ProviderError', data: 'rate limited' }, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } },
    ], [{ id: 'p1', message: 'a1', sequence: 0, data: { type: 'text', text: '' } }]);
    const store = openMemoryDb();
    try {
      store.upsertSessions([{ id: ZID, provider: 'zcode', nativeId: 'z-native', cwd: null, title: null, sourceFile: file, startedAt: T, updatedAt: T, seenAt: T, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null }]);
      const [call] = readSessionTrace(store, ZID).turns[0]!.modelCalls;
      expect(call!.status).toBe('error');
      expect(call!.error).toEqual({ name: 'ProviderError', code: null, message: 'rate limited' });
      // 原生上报的就是 0:如实保留,是 0 不是 Unknown。
      expect(call!.usage).toEqual({ state: 'complete', source: 'native', inputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 });
      // 没有台账行佐证终点:时长是原生起止,但记为上界。
      expect(call!).toMatchObject({ startAt: T + 1_000, endAt: T + 3_000, durationKind: 'bounded', ledgerRow: null });
      expect(readSessionTrace(store, ZID).ledger).toEqual({ rows: 0, matched: 0, ledgerOnly: 0, nativeUsage: 1, unmeasured: 0 });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('原生日志读不到时退回索引 + 台账,调用数仍等于台账行数', () => {
    const { store, cleanup } = zcodeFixture({ nativeFile: '/nonexistent/db.sqlite' });
    try {
      const trace = readSessionTrace(store, ZID);
      const calls = trace.turns.flatMap((turn) => turn.modelCalls);
      expect(calls).toHaveLength(3);
      expect(trace.ledger).toEqual({ rows: 3, matched: 3, ledgerOnly: 0, nativeUsage: 0, unmeasured: 0 });
      expect(calls.every((call) => call.durationKind !== 'measured')).toBe(true);
      // 索引里没有工具结果:失败数未知。
      expect(trace.turns[0]!.summary.failures).toBeNull();
      expect(trace.turns[0]!.modelCalls[0]!.toolCalls[0]!.name).toBe('Bash');
    } finally {
      cleanup();
    }
  });
});

// ---- 视图:概览、曲线、分页 ---------------------------------------------------------------

describe('轨迹视图 (INV-3625)', () => {
  const args = { offset: 1, limit: 20, callLimit: 500 };

  test('概览是聚合读数:未知量是 null;缓存命中率只统计两者都已知的调用', () => {
    const view = traceView(readSessionTrace(claudeFixture(), SID), args);
    expect(view.overview).toEqual({
      turns: 2, modelCalls: 3, toolCalls: 2, subAgents: 0, failures: null, compactions: 0,
      cacheHitRate: 80 / 121, modelTimeMs: null, spanMs: 22_000,
      ledger: { rows: 3, matched: 2, ledgerOnly: 1, nativeUsage: 0, unmeasured: 0 },
      usage: { complete: 3, cacheUnknown: 0, missing: 0, invalid: 0 },
      duration: { measured: 0, bounded: 3, none: 0 },
    });
    expect(view).toMatchObject({ sessionId: SID, provider: 'claude', observation: 'reconstructed', parserVersion: 16, ledger: view.overview.ledger });
    expect(view.turns.items).toHaveLength(2);
    expect(view.turns).toMatchObject({ total: 2, offset: 1, call_offset: 1, limit: 20, call_limit: 500, next_offset: null, next_call_offset: null, note: null });
    expect(view.warnings.join(' ')).toContain('failure counts are Unknown (null), not 0');
    expect(view.warnings.join(' ')).toContain('"bounded" are upper bounds');

    const empty = openMemoryDb();
    empty.upsertSessions([{ id: 'codex:empty', provider: 'codex', nativeId: 'empty', cwd: null, title: null, sourceFile: null, startedAt: null, updatedAt: T, seenAt: T, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null }]);
    const emptyView = traceView(readSessionTrace(empty, 'codex:empty'), { ...args, chart: true });
    expect(emptyView.overview).toEqual({
      turns: 0, modelCalls: 0, toolCalls: 0, subAgents: 0, failures: 0, compactions: 0, cacheHitRate: null, modelTimeMs: null, spanMs: null,
      ledger: { rows: 0, matched: 0, ledgerOnly: 0, nativeUsage: 0, unmeasured: 0 },
      usage: { complete: 0, cacheUnknown: 0, missing: 0, invalid: 0 }, duration: { measured: 0, bounded: 0, none: 0 },
    });
    expect(emptyView.chart).toEqual([]);
    expect(emptyView.turns.items).toEqual([]);
    expect(emptyView.warnings.some((warning) => warning.includes('failure counts'))).toBe(false);
    empty.close();
  });

  test('曲线:不超过上限时一柱一次调用;超过时把相邻调用合并求和,未知照旧是未知', () => {
    const view = traceView(readSessionTrace(claudeFixture(), SID), { ...args, chart: true });
    expect(view.chart).toEqual([
      { turn: 1, calls: 1, kind: 'split', inputTokens: 100, cacheReadInputTokens: 80, cacheCreationInputTokens: 10, compacted: false },
      { turn: 2, calls: 1, kind: 'split', inputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, compacted: false },
      { turn: 2, calls: 1, kind: 'split', inputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, compacted: false },
    ]);

    // 7 次调用(索引行只有 input / output → 缓存拆分未知);第 4 次之后压缩过,随后用户又发了一条消息
    const store = openMemoryDb();
    store.upsertSessions([{ id: SID, provider: 'claude', nativeId: 't-abc', cwd: null, title: null, sourceFile: null, startedAt: T, updatedAt: T, seenAt: T, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null }]);
    const rows: SessionMessageRow[] = [message(1, 'user', 'text', 0)];
    let seq = 1;
    for (let n = 0; n < 7; n += 1) {
      if (n === 4) {
        seq += 1;
        rows.push(message(seq, 'system', 'summary', 45_000));
        seq += 1;
        rows.push(message(seq, 'user', 'text', 46_000));
      }
      seq += 1;
      rows.push(message(seq, 'assistant', 'text', 10_000 * (n + 1), { inputTokens: 10 * (n + 1), outputTokens: 1 }));
    }
    store.upsertSessionMessages(rows);
    const trace = readSessionTrace(store, SID);
    expect(trace.turns).toHaveLength(2);
    expect(trace.turns.map((turn) => turn.modelCalls.length)).toEqual([4, 3]);
    // 压缩发生在第一回合最后一次调用之后、下一条用户消息之前:记在被压缩的那个回合上
    expect(trace.turns.map((turn) => turn.compactions.length)).toEqual([1, 0]);
    const bucket = (turn: number, inputTokens: number, compacted: boolean) => ({ turn, calls: 1, kind: 'cache-unknown' as const, inputTokens, cacheReadInputTokens: null, cacheCreationInputTokens: null, compacted });
    expect(traceChart(trace)).toEqual([
      bucket(1, 10, true), bucket(1, 20, true), bucket(1, 30, true), bucket(1, 40, true),
      bucket(2, 50, false), bucket(2, 60, false), bucket(2, 70, false),
    ]);
    // 上限 3 根:每根最多 3 次调用,求和;桶跨过发生压缩的回合就标注
    expect(traceChart(trace, 3)).toEqual([
      { turn: 1, calls: 3, kind: 'cache-unknown', inputTokens: 60, cacheReadInputTokens: null, cacheCreationInputTokens: null, compacted: true },
      { turn: 1, calls: 3, kind: 'cache-unknown', inputTokens: 150, cacheReadInputTokens: null, cacheCreationInputTokens: null, compacted: true },
      { turn: 2, calls: 1, kind: 'cache-unknown', inputTokens: 70, cacheReadInputTokens: null, cacheCreationInputTokens: null, compacted: false },
    ]);
    // 一次用量未知的调用并进哪根柱,哪根柱的和就是未知
    const mixed = traceChart(claudeFixture() && readSessionTrace(claudeFixture(), SID), 2);
    expect(mixed.map((bucket) => [bucket.calls, bucket.kind, bucket.inputTokens])).toEqual([[2, 'split', 120], [1, 'split', 1]]);
    store.close();
  });

  test('分页:offset 越界给重启说明;回合内的调用也按 call_limit 截断,next_call_offset 指向续读处', () => {
    const store = openMemoryDb();
    store.upsertSessions([{ id: SID, provider: 'claude', nativeId: 't-abc', cwd: null, title: null, sourceFile: null, startedAt: T, updatedAt: T, seenAt: T, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null }]);
    const rows: SessionMessageRow[] = [message(1, 'user', 'text', 0)];
    // 第一回合 5 次调用(用量签名各不相同),第二回合 1 次
    for (let n = 0; n < 5; n += 1) rows.push(message(2 + n, 'assistant', 'text', 10_000 * (n + 1), { inputTokens: 10 * (n + 1), outputTokens: 1 }));
    rows.push(message(10, 'user', 'text', 100_000));
    rows.push(message(11, 'assistant', 'text', 110_000, { inputTokens: 99, outputTokens: 1 }));
    store.upsertSessionMessages(rows);
    const trace = readSessionTrace(store, SID);
    expect(trace.turns.map((turn) => turn.modelCalls.length)).toEqual([5, 1]);

    expect(pageTraceTurns(trace, { offset: 1, limit: 20, callLimit: 500 }).items.map((item) => [item.index, item.calls_from, item.calls_total, item.modelCalls.length])).toEqual([[1, 1, 5, 5], [2, 1, 1, 1]]);
    expect(pageTraceTurns(trace, { offset: 9, limit: 5, callLimit: 500 })).toMatchObject({ items: [], next_offset: null, next_call_offset: null, note: 'No turns at offset 9 (this trace has 2 turn(s)). Use offset=1 to restart from the beginning.' });

    const page1 = pageTraceTurns(trace, { offset: 1, limit: 20, callLimit: 2 });
    expect(page1).toMatchObject({ total: 2, offset: 1, call_offset: 1, call_limit: 2, next_offset: 1, next_call_offset: 3, note: null });
    expect(page1.items.map((item) => [item.index, item.calls_from, item.modelCalls.length])).toEqual([[1, 1, 2]]);
    const page2 = pageTraceTurns(trace, { offset: 1, callOffset: page1.next_call_offset!, limit: 20, callLimit: 2 });
    expect(page2).toMatchObject({ offset: 1, call_offset: 3, next_offset: 1, next_call_offset: 5 });
    expect(page2.items[0]!.modelCalls.map((call) => call.usage.inputTokens)).toEqual([30, 40]);
    // 续读完这一回合的剩余调用后,页内还有名额就接着带后面的回合
    const page3 = pageTraceTurns(trace, { offset: 1, callOffset: 5, limit: 20, callLimit: 2 });
    expect(page3).toMatchObject({ next_offset: null, next_call_offset: null });
    expect(page3.items.map((item) => [item.index, item.calls_from, item.modelCalls.map((call) => call.usage.inputTokens)])).toEqual([[1, 5, [50]], [2, 1, [99]]]);
    // limit 限的是回合数:续读的那一个回合也占一个名额
    const page4 = pageTraceTurns(trace, { offset: 1, callOffset: 5, limit: 1, callLimit: 2 });
    expect(page4).toMatchObject({ next_offset: 2, next_call_offset: null });
    expect(pageTraceTurns(trace, { offset: 2, limit: 1, callLimit: 2 })).toMatchObject({ next_offset: null, next_call_offset: null });
    // 视图对未显示的调用给出续读说明
    expect(traceView(trace, { offset: 1, limit: 1, callLimit: 2 }).warnings.join(' ')).toContain('continue with offset=1 and call_offset=3');
    store.close();
  });
});

// ---- 出口:HTTP 与 MCP -------------------------------------------------------------------

function http(store: MemoryStore, path: string) {
  const app = createServer(store, {} as never, { port: 9291, plans: [] });
  return app.request(`http://localhost${path}`);
}

function mcpCall(store: MemoryStore, args: Record<string, unknown>) {
  const response = handleMcpBody(store, { port: 9291, plans: [] }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_session', arguments: args } });
  if (!response || Array.isArray(response)) throw new Error('Expected one response');
  return response.result as { content: Array<{ text: string }>; isError?: boolean };
}

/** 8 个回合,每回合一次调用带 40 个工具调用:一页放不下。 */
function bulkyFixture() {
  const store = openMemoryDb();
  store.upsertSessions([{ id: SID, provider: 'claude', nativeId: 't-abc', cwd: null, title: null, sourceFile: null, startedAt: T, updatedAt: T, seenAt: T, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null }]);
  const rows: SessionMessageRow[] = [];
  for (let turn = 0; turn < 8; turn += 1) {
    const base = turn * 100;
    rows.push(message(base + 1, 'user', 'text', base * 1_000));
    rows.push(message(base + 2, 'assistant', 'text', base * 1_000 + 2_000, { model: 'm' }));
    for (let tool = 0; tool < 40; tool += 1) rows.push(message(base + 3 + tool, 'tool', 'tool_use', base * 1_000 + 2_000, { toolName: `Tool${tool}`, text: 'x'.repeat(300) }));
  }
  store.upsertSessionMessages(rows);
  return store;
}

describe('HTTP 与 MCP 返回同一份投影 (INV-3625)', () => {
  test('GET /api/sessions/:id/trace:概览 + 曲线 + 分页;隐藏与未知都是 404,参数不合法是 400', async () => {
    const store = claudeFixture();
    const response = await http(store, `/api/sessions/${encodeURIComponent(SID)}/trace?limit=1&preview=40`);
    expect(response.status).toBe(200);
    const view = await response.json() as ReturnType<typeof traceView>;
    expect(view).toMatchObject({ sessionId: SID, provider: 'claude', observation: 'reconstructed', ledger: { rows: 3, matched: 2, ledgerOnly: 1 } });
    expect(view.overview).toMatchObject({ turns: 2, modelCalls: 3, toolCalls: 2, failures: null });
    expect(view.turns).toMatchObject({ total: 2, offset: 1, call_offset: 1, limit: 1, next_offset: 2, next_call_offset: null });
    expect(view.turns.items[0]!.userMessage?.preview).toBe('把部署脚本改成幂等的 顺便补测试');
    expect(view.chart).toHaveLength(3);
    const page2 = await (await http(store, `/api/sessions/${encodeURIComponent(SID)}/trace?offset=2&limit=1`)).json() as ReturnType<typeof traceView>;
    expect(page2.turns).toMatchObject({ total: 2, offset: 2, next_offset: null });
    expect(page2.turns.items[0]!.modelCalls).toHaveLength(2);
    expect(JSON.stringify(page2)).not.toContain('幂等');
    const beyond = await (await http(store, `/api/sessions/${encodeURIComponent(SID)}/trace?offset=9`)).json() as ReturnType<typeof traceView>;
    expect(beyond.turns.note).toContain('No turns at offset 9');
    // 参数不合法是 400,不是 404:预览长度有上限,offset 不能是 0。
    for (const query of ['preview=9999', 'offset=0', 'limit=0', 'call_offset=0', 'call_limit=9999', 'limit=abc']) {
      const bad = await http(store, `/api/sessions/${encodeURIComponent(SID)}/trace?${query}`);
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error: { code: string } }).error.code).toBe('INVALID_ARGUMENT');
    }
    const missing = await http(store, '/api/sessions/claude:nope/trace');
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe('SESSION_NOT_FOUND');
    store.setSessionHidden(SID, true);
    const hiddenResponse = await http(store, `/api/sessions/${encodeURIComponent(SID)}/trace`);
    expect(hiddenResponse.status).toBe(404);
    expect(((await hiddenResponse.json()) as { error: { code: string } }).error.code).toBe('SESSION_HIDDEN');
  });

  test('MCP read_session(view=trace):JSON 视图(不带曲线)、回合分页续读;隐藏会话 isError', async () => {
    const store = claudeFixture();
    const result = mcpCall(store, { session_id: SID, view: 'trace', limit: 1 });
    expect(result.isError).not.toBe(true);
    const view = JSON.parse(result.content[0]!.text) as ReturnType<typeof traceView>;
    expect(view).toMatchObject({ sessionId: SID, turns: { total: 2, offset: 1, call_offset: 1, limit: 1, next_offset: 2, next_call_offset: null } });
    expect('chart' in view).toBe(false);
    expect(view.turns.items[0]!.userMessage?.preview).toBeNull();
    const next = JSON.parse(mcpCall(store, { session_id: SID, view: 'trace', offset: 2, limit: 1 }).content[0]!.text) as ReturnType<typeof traceView>;
    expect(next.turns).toMatchObject({ offset: 2, next_offset: null });
    // 与 HTTP 同一份投影:同样的调用、同样的 usage、同样的概览。
    const viaHttp = await (await http(store, `/api/sessions/${encodeURIComponent(SID)}/trace?offset=2&limit=1&preview=0`)).json() as ReturnType<typeof traceView>;
    expect(next.turns.items).toEqual(viaHttp.turns.items);
    expect(next.overview).toEqual(viaHttp.overview);
    expect(next.ledger).toEqual(viaHttp.ledger);
    const withPreview = JSON.parse(mcpCall(store, { session_id: SID, view: 'trace', include_preview: true }).content[0]!.text) as ReturnType<typeof traceView>;
    expect(withPreview.turns.items[0]!.userMessage?.preview).toBe('把部署脚本改成幂等的 顺便补测试');
    store.setSessionHidden(SID, true);
    const hidden = mcpCall(store, { session_id: SID, view: 'trace' });
    expect(hidden.isError).toBe(true);
    expect(hidden.content[0]!.text).toContain('session is hidden by the user');
    const missing = mcpCall(store, { session_id: 'claude:nope', view: 'trace' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]!.text).toContain('session not found');
    const bad = mcpCall(store, { session_id: SID, view: 'trace', limit: 999 });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toContain('limit must be an integer');
  });

  test('MCP view=trace 不能与消息过滤或 tail_chars 同用;view 只认 trace', () => {
    const store = claudeFixture();
    for (const args of [{ role: 'user' }, { tail_chars: 2000 }, { q: 'x' }, { view: 'messages' }]) {
      expect(mcpCall(store, { session_id: SID, view: 'trace', ...args }).isError).toBe(true);
    }
    expect(mcpCall(store, { session_id: SID, view: 'trace', role: 'user' }).content[0]!.text).toContain('cannot be combined');
    expect(mcpCall(store, { session_id: SID, view: 'messages' }).content[0]!.text).toContain('view must be "trace"');
    // 不带 view 时是原来的消息视图。
    expect(mcpCall(store, { session_id: SID }).content[0]!.text).toContain('Showing messages 1-6 of 6');
  });

  test('MCP 视图受字节预算约束:先少给回合,再少给回合内的调用;按续读位置走完,每次调用恰好出现一次', () => {
    const store = bulkyFixture();
    const trace = readSessionTrace(store, SID);
    expect(trace.turns).toHaveLength(8);
    const seen: string[] = [];
    const sizes: number[] = [];
    let offset = 1;
    let callOffset: number | undefined;
    for (let page = 0; page < 100; page += 1) {
      const text = mcpCall(store, { session_id: SID, view: 'trace', limit: 8, ...(callOffset == null ? {} : { call_offset: callOffset }), offset }).content[0]!.text;
      sizes.push(Buffer.byteLength(text, 'utf8'));
      const view = JSON.parse(text) as ReturnType<typeof traceView>;
      expect(view.turns.total).toBe(8);
      expect(view.overview.modelCalls).toBe(8);
      for (const item of view.turns.items) seen.push(...item.modelCalls.map((call) => call.spanId));
      const nextOffset = view.turns.next_offset;
      if (nextOffset == null) break;
      expect(nextOffset).toBeGreaterThanOrEqual(offset);
      offset = nextOffset;
      callOffset = view.turns.next_call_offset ?? undefined;
    }
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(24 * 1024);
    expect(new Set(seen).size).toBe(8);
    expect(seen).toHaveLength(8);
    store.close();

    // 单个回合很长:一页只带出前面几次调用,续读位置落在同一回合内
    const long = openMemoryDb();
    long.upsertSessions([{ id: SID, provider: 'claude', nativeId: 't-abc', cwd: null, title: null, sourceFile: null, startedAt: T, updatedAt: T, seenAt: T, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null }]);
    const rows: SessionMessageRow[] = [message(1, 'user', 'text', 0)];
    for (let n = 0; n < 120; n += 1) rows.push(message(2 + n, 'assistant', 'text', 10_000 * (n + 1), { inputTokens: 10 * (n + 1), outputTokens: 1 }));
    long.upsertSessionMessages(rows);
    const text = mcpCall(long, { session_id: SID, view: 'trace', call_limit: 500 }).content[0]!.text;
    const view = JSON.parse(text) as ReturnType<typeof traceView>;
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(24 * 1024);
    expect(view.turns).toMatchObject({ total: 1, offset: 1, call_offset: 1, next_offset: 1 });
    expect(view.turns.items[0]!.calls_total).toBe(120);
    expect(view.turns.items[0]!.modelCalls.length).toBeGreaterThan(0);
    expect(view.turns.items[0]!.modelCalls.length).toBeLessThan(120);
    expect(view.turns.next_call_offset).toBe(view.turns.items[0]!.modelCalls.length + 1);
    expect(view.warnings.join(' ')).toContain('has more model calls than this page shows');
    const resumeAt = view.turns.next_call_offset!;
    expect(resumeAt).toBeGreaterThan(1);
    const rest = JSON.parse(mcpCall(long, { session_id: SID, view: 'trace', call_offset: resumeAt }).content[0]!.text) as ReturnType<typeof traceView>;
    expect(rest.turns.call_offset).toBe(resumeAt);
    expect(rest.turns.items[0]!.calls_from).toBe(resumeAt);
    long.close();
  });
});
