import { describe, expect, test } from 'bun:test';
import { createServer } from '../src/server.ts';
import { openMemoryDb } from '../src/db.ts';
import { DEFAULT_PLANS } from '../src/config.ts';
import type { SessionMessageRow } from '../src/types.ts';

// INV-1609:session_scope——按时间窗完整、不排序列出会话,每条带首条用户提问与最后一条
// 用户消息,响应带 total / offset / complete。"这周做了什么"这类综合问题要的是窗内
// 全部会话,不是排序检索(session_search)的前几名。

const scheduler = { refreshPlan: async () => ({ ok: true, slug: 'kimi', windows: [] }) };
const NOW = Date.now();
const S = NOW - 3 * 86_400_000; // 窗口起点
const U = NOW - 2 * 86_400_000; // 窗口终点(不含)
const MIN = 60_000;

function msg(sessionId: string, seq: number, role: 'user' | 'assistant', text: string, timestamp: number): SessionMessageRow {
  return { id: `${sessionId}:m${seq}`, sessionId, seq, role, kind: 'text', toolName: null, text, timestamp, model: null, inputTokens: null, outputTokens: null };
}

function session(id: string, provider: string, startedAt: number, updatedAt: number, extra: Partial<Parameters<ReturnType<typeof openMemoryDb>['upsertSessions']>[0][number]> = {}) {
  return {
    id, provider, nativeId: id.split(':')[1]!, cwd: '/repo/demo', title: null, sourceFile: `/tmp/${id}.jsonl`,
    startedAt, updatedAt, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null, seenAt: NOW,
    ...extra,
  };
}

function app() {
  const store = openMemoryDb();
  for (const plan of DEFAULT_PLANS) store.syncPlan(plan);
  store.upsertSessions([
    // A:窗口开始前就开着、窗内还在动 → 在窗内
    session('claude:a', 'claude', S - 2 * 60 * MIN, S + 30 * MIN, { cwd: '/repo/other' }),
    session('codex:b', 'codex', S + 10 * MIN, S + 20 * MIN),
    session('claude:c', 'claude', S + 30 * MIN, S + 40 * MIN),
    // D:最后一次活动在窗口开始前一毫秒 → 不在窗内(since 含端点)
    session('claude:d', 'claude', S - 60 * MIN, S - 1),
    // E:恰在窗口终点开始 → 不在窗内(until 不含)
    session('claude:e', 'claude', U, U + 5 * MIN),
    // F:在窗内但被用户隐藏 → 不列
    session('claude:f', 'claude', S + 15 * MIN, S + 25 * MIN),
    // H:子 agent 会话 → 默认不列
    session('claude:h', 'claude', S + 12 * MIN, S + 18 * MIN, { origin: 'subagent', parentId: 'claude:a' }),
  ]);
  store.setSessionHidden('claude:f', true);
  store.upsertSessionMessages([
    // A:窗前就开始(S-2h,首句带 <task> 包装),窗内有两句用户原话
    msg('claude:a', 1, 'user', '<task>\n清理 daemon 的 sqlite busy 问题\n</task>', S - 2 * 60 * MIN),
    msg('claude:a', 2, 'assistant', '好', S - 60 * MIN),
    msg('claude:a', 3, 'user', '窗内第一句 A', S + 5 * MIN),
    msg('claude:a', 4, 'user', '最后一句 A', S + 30 * MIN),
    // B:首句带 <task> 包装(在窗内),最后一句很长
    msg('codex:b', 1, 'user', '<task>\n第一句 B\n</task>', S + 10 * MIN),
    msg('codex:b', 2, 'assistant', '收到', S + 12 * MIN),
    msg('codex:b', 3, 'assistant', '正在改', S + 13 * MIN),
    msg('codex:b', 4, 'user', 'y'.repeat(600), S + 20 * MIN),
    // C:窗内只有模型的话;用户在窗前说过一句
    msg('claude:c', 1, 'user', '窗前说过的话', S - 5 * MIN),
    msg('claude:c', 2, 'assistant', '只有模型的话', S + 30 * MIN),
    msg('claude:f', 1, 'user', '被隐藏的会话', S + 15 * MIN),
    msg('claude:h', 1, 'user', '子 agent 的派工', S + 12 * MIN),
  ]);
  return createServer(store, scheduler as never, { port: 9291, plans: DEFAULT_PLANS });
}

async function rpc(server: ReturnType<typeof app>, method: string, params?: unknown) {
  const res = await server.request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return res.json() as Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }>;
}

async function callTool(server: ReturnType<typeof app>, args: Record<string, unknown>): Promise<string> {
  const body = await rpc(server, 'tools/call', { name: 'session_scope', arguments: args });
  const result = body.result as { content?: Array<{ type: string; text: string }>; isError?: boolean } | undefined;
  expect(body.error).toBeUndefined();
  expect(result?.isError ?? false).toBe(false);
  return (result?.content ?? []).map((block) => block.text).join('\n');
}

const ids = (text: string): string[] => [...text.matchAll(/\(([a-z-]+:[a-z0-9-]+)\)/g)].map((match) => match[1]!);

describe('session_scope(INV-1609)', () => {
  test('窗边界:按活动落在窗内判定,since 含、until 不含;窗前开始窗内还在动的也算', async () => {
    const text = await callTool(app(), { since: S, until: U });
    expect(text).toContain('3 session(s)');
    expect(ids(text)).toEqual(['claude:a', 'codex:b', 'claude:c']);
    expect(text).not.toContain('claude:d');
    expect(text).not.toContain('claude:e');
    expect(text).toContain('complete=true');
  });

  test('按开始时间升序、不打分;每条带 provider、起止、消息数、窗内首末用户原话与 session id', async () => {
    const text = await callTool(app(), { since: S, until: U });
    const lines = text.split('\n');
    const a = lines.findIndex((line) => line.includes('(claude:a)'));
    const b = lines.findIndex((line) => line.includes('(codex:b)'));
    const c = lines.findIndex((line) => line.includes('(claude:c)'));
    expect(a).toBeGreaterThan(-1);
    expect(a).toBeLessThan(b!);
    expect(b!).toBeLessThan(c!);
    expect(lines[a]!).toContain('[claude]');
    expect(lines[a]!).toContain('4 msg');
    // 首末取的是**窗内**的用户原话:窗前那句(<task> 包装)不出现
    expect(lines[a!]).toContain('窗内第一句 A');
    expect(lines[a!]).not.toContain('清理 daemon');
    expect(lines[a! + 1]).toContain('last: 最后一句 A');
    expect(lines[b!]).toContain('[codex]');
    // <task> 包装首尾标签都剥掉,取正文
    expect(lines[b!]).toContain('第一句 B');
    expect(lines[b!]).not.toContain('</task>');
    // 最后一条用户消息截断(不超过 200 字符),并如实标注截断
    expect(lines[b! + 1]).toContain(`last: ${'y'.repeat(200)}…(line truncated to 200 chars)`);
    // 窗内只有模型的话:退回生命周期首末,并标出它在窗口之前,不冒充窗内的话
    expect(lines[c!]).toContain('2 msg');
    expect(lines[c!]).toContain('窗前说过的话 [before window]');
    expect(lines[c! + 1]).toContain('last: 窗前说过的话 [before window]');
    // 不是排名:标题行写明排序依据
    expect(lines[0]).toContain('sorted by start time, not ranked');
  });

  test('一条消息都没有的会话:两处都写 No user message,不编造', async () => {
    const store = openMemoryDb();
    store.upsertSessions([session('kimi:k', 'kimi', S + 60 * MIN, S + 61 * MIN)]);
    const server = createServer(store, scheduler as never, { port: 9291, plans: [] });
    const text = await callTool(server, { since: S, until: U });
    const lines = text.split('\n');
    expect(lines[1]).toContain('0 msg');
    expect(lines[1]).toContain('No user message (kimi:k)');
    expect(lines[2]).toBe('    last: No user message');
  });

  test('分页:total / offset / complete 语义——没列完时页尾给 offset,列完时明确写 complete', async () => {
    const server = app();
    const first = await callTool(server, { since: S, until: U, limit: 2 });
    expect(first).toContain('3 session(s)');
    expect(first).toContain('offset 0');
    expect(first).toContain('complete=false');
    expect(ids(first)).toEqual(['claude:a', 'codex:b']);
    expect(first).toContain('offset=2');
    const second = await callTool(server, { since: S, until: U, limit: 2, offset: 2 });
    expect(second).toContain('offset 2');
    expect(second).toContain('complete=true');
    expect(ids(second)).toEqual(['claude:c']);
    expect(second).toContain('End of window');
    // 超出范围的 offset:空页但仍是 complete
    const beyond = await callTool(server, { since: S, until: U, offset: 50 });
    expect(beyond).toContain('showing 0 of 3');
    expect(beyond).toContain('complete=true');
  });

  test('provider / project / exclude 过滤', async () => {
    const server = app();
    expect(ids(await callTool(server, { since: S, until: U, provider: 'claude' }))).toEqual(['claude:a', 'claude:c']);
    // project 用会话的项目名(cwd / repo 名),与 /api/sessions 的 project= 同一口径
    expect(ids(await callTool(server, { since: S, until: U, project: 'demo' }))).toEqual(['codex:b', 'claude:c']);
    expect(ids(await callTool(server, { since: S, until: U, exclude: 'claude:a' }))).toEqual(['codex:b', 'claude:c']);
    expect(ids(await callTool(server, { since: S, until: U, provider: 'codex', project: 'demo' }))).toEqual(['codex:b']);
  });

  test('子 agent 会话默认不列,include_subagents=true 才列;隐藏的会话不列', async () => {
    const server = app();
    expect(ids(await callTool(server, { since: S, until: U }))).not.toContain('claude:h');
    expect(ids(await callTool(server, { since: S, until: U, include_subagents: true }))).toContain('claude:h');
    expect(ids(await callTool(server, { since: S, until: U, include_subagents: true }))).not.toContain('claude:f');
  });

  test('空窗:0 条也带 complete=true', async () => {
    const text = await callTool(app(), { since: NOW + 86_400_000, until: NOW + 2 * 86_400_000 });
    expect(text).toContain('0 session(s)');
    expect(text).toContain('complete=true');
  });

  test('时间参数收 ISO 日期与毫秒;limit 封顶 100;参数不合法时返回工具错误', async () => {
    const server = app();
    const iso = await callTool(server, { since: new Date(S).toISOString(), until: new Date(U).toISOString() });
    expect(iso).toContain('3 session(s)');
    expect(await callTool(server, { since: S, until: U, limit: 5_000 })).toContain('limit 100');
    const missing = await rpc(server, 'tools/call', { name: 'session_scope', arguments: { until: U } });
    expect((missing.result as { isError?: boolean; content?: Array<{ text: string }> })?.content?.[0]?.text).toContain('since and until are required');
    const reversed = await rpc(server, 'tools/call', { name: 'session_scope', arguments: { since: S, until: S } });
    expect((reversed.result as { isError?: boolean })?.isError).toBe(true);
    expect((reversed.result as { content?: Array<{ text: string }> })?.content?.[0]?.text).toContain('until must be later than since');
    const garbage = await rpc(server, 'tools/call', { name: 'session_scope', arguments: { since: 'yesterday', until: U } });
    expect((garbage.result as { content?: Array<{ text: string }> })?.content?.[0]?.text).toContain('since must be epoch milliseconds or an ISO date');
  });

  test('tools/list 暴露 session_scope,带只读注解', async () => {
    const body = await rpc(app(), 'tools/list', {});
    const tools = ((body.result as { tools?: Array<{ name: string; annotations?: Record<string, unknown>; description?: string }> }).tools) ?? [];
    const tool = tools.find((item) => item.name === 'session_scope');
    expect(tool).toBeDefined();
    expect(tool?.annotations).toEqual({ readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false });
    // 说明里把分工写清楚:综合类问题先 scope,找单次事件才用 search
    expect(tool?.description).toContain('session_search');
  });
});
