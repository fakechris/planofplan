import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openMemoryDb } from '../src/db.ts';
import { collectUsageReport, scanCodexLogs } from '../src/usage.ts';
import type { UsageRecord } from '../src/types.ts';

// INV-3952:codex 在上下文压缩之后发一条**不是用量**的 token_count 事件——last_token_usage 四段全 0,
// total_tokens 是压缩后的上下文长度,total_token_usage 与上一条相同。旧扫描器因为 hasTokens() 把
// totalTokens > 0 也算有量,把它记成了一行只有总量的"幻影"用量(2026-12-29 真实库只读快照:487 行,
// 合计 27,456,572 token)。
//
// 夹具照本机 rollout 的真实形态构造(数值取自
// ~/.codex/sessions/2026/12/25/rollout-2026-12-25T19-32-35-01a2b068-….jsonl,只取数字)。

interface Tok { input_tokens: number; cached_input_tokens: number; cache_write_input_tokens: number; output_tokens: number; reasoning_output_tokens: number; total_tokens: number }

const tok = (input: number, cached: number, output: number, extra: Partial<Tok> = {}): Tok => ({
  input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output,
  reasoning_output_tokens: 0, total_tokens: input + output, ...extra,
});

const NORMAL_1 = tok(20423, 0, 177, { total_tokens: 20600 });
const NORMAL_2 = tok(244508, 244235, 302, { reasoning_output_tokens: 79, total_tokens: 244810 });
// 压缩后那条:四段全 0,只有 total_tokens(压缩后的上下文长度)
const PHANTOM: Tok = { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 30600 };
const NORMAL_3 = tok(30500, 30000, 120, { total_tokens: 30620 });

const line = (timestamp: string, type: string, payload: Record<string, unknown>): string => JSON.stringify({ timestamp, type, payload });
const tokenCount = (timestamp: string, last: Tok, total: Tok): string =>
  line(timestamp, 'event_msg', { type: 'token_count', info: { last_token_usage: last, total_token_usage: total, last_usage_includes_reasoning: true, model_context_window: 272000 } });

function writeRollout(root: string, lines: string[]): string {
  const dir = join(root, 'sessions', '2026', '12', '26');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-12-26T03-00-00-00000000-0000-0000-0000-000000000001.jsonl');
  writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

const fixtureLines = (): string[] => [
  line('2026-12-26T03:00:00.000Z', 'session_meta', { id: 's1' }),
  line('2026-12-26T03:00:00.100Z', 'turn_context', { model: 'gpt-6-astra', turn_id: 't1', cwd: '/repo/demo' }),
  tokenCount('2026-12-26T03:00:01.000Z', NORMAL_1, NORMAL_1),
  tokenCount('2026-12-26T03:00:02.000Z', NORMAL_2, { ...NORMAL_2, input_tokens: NORMAL_2.input_tokens + NORMAL_1.input_tokens, cached_input_tokens: NORMAL_2.cached_input_tokens, output_tokens: NORMAL_2.output_tokens + NORMAL_1.output_tokens, total_tokens: NORMAL_2.total_tokens + NORMAL_1.total_tokens }),
  // 压缩:前一条 input 24.4 万(窗口上限),这一条四段全 0、累计值不变
  tokenCount('2026-12-26T03:00:03.000Z', PHANTOM, { ...NORMAL_2, input_tokens: NORMAL_2.input_tokens + NORMAL_1.input_tokens, cached_input_tokens: NORMAL_2.cached_input_tokens, output_tokens: NORMAL_2.output_tokens + NORMAL_1.output_tokens, total_tokens: NORMAL_2.total_tokens + NORMAL_1.total_tokens }),
  tokenCount('2026-12-26T03:00:04.000Z', NORMAL_3, { ...NORMAL_3, input_tokens: 30500 + 265222, output_tokens: 599, total_tokens: 30620 + 265410 }),
];

const UNTIL = Date.parse('2026-12-27T00:00:00.000Z');
const componentsAreZero = (r: UsageRecord): boolean => r.inputTokens === 0 && r.cachedInputTokens === 0 && r.cacheCreationInputTokens === 0 && r.outputTokens === 0;

describe('codex 压缩后的非用量 token_count(INV-3952)', () => {
  test('扫描器:四段全 0、只有 total_tokens 的事件不出行;正常事件照常', () => {
    const root = join('/tmp/pop-3952', `scan-${process.pid}`);
    writeRollout(root, fixtureLines());
    const records = scanCodexLogs(root, 0, UNTIL);
    expect(records.map((r) => r.totalTokens)).toEqual([20600, 244810, 30620]);
    expect(records.some(componentsAreZero)).toBe(false);
    // 子集语义照旧拆开:NORMAL_2 的非缓存输入 = 244508 − 244235
    expect(records[1]!.inputTokens).toBe(273);
    expect(records[1]!.cachedInputTokens).toBe(244235);
  });

  test('cache_write_input_tokens 映射到 cache creation,并按子集语义从 input 里扣掉', () => {
    // 样本取自 ccusage #1617 的真实 total_token_usage:input + output = total,
    // cached + cache_write <= input(两者是 input 里互不重叠的两部分)
    const usage = tok(935040, 875306, 11150, { cache_write_input_tokens: 57610, reasoning_output_tokens: 1141, total_tokens: 946190 });
    const root = join('/tmp/pop-3952', `cw-${process.pid}`);
    writeRollout(root, [
      line('2026-12-26T03:00:00.000Z', 'session_meta', { id: 's2' }),
      line('2026-12-26T03:00:00.100Z', 'turn_context', { model: 'gpt-5.6-terra', turn_id: 't1' }),
      tokenCount('2026-12-26T03:00:01.000Z', usage, usage),
    ]);
    const [record] = scanCodexLogs(root, 0, UNTIL);
    expect(record?.inputTokens).toBe(935040 - 875306 - 57610);
    expect(record?.cachedInputTokens).toBe(875306);
    expect(record?.cacheCreationInputTokens).toBe(57610);
    expect(record?.outputTokens).toBe(11150);
    expect(record?.totalTokens).toBe(946190);
    expect(record?.reasoningOutputTokens).toBe(1141);
  });

  test('存量清理:只删 codex 的本地幻影行,幂等;正常行、official 的 codex 总量行、其它 provider 不动', () => {
    const store = openMemoryDb();
    const base = { provider: 'codex', day: '2026-12-26', timestamp: Date.parse('2026-12-26T03:00:03.000Z'), model: 'gpt-6-astra', sessionId: 's1', project: null, sourceFile: '/x/rollout.jsonl', reasoningOutputTokens: 0, billableTokens: null, estimatedCostUsd: null, source: 'local' as const, confidence: 'measured' as const };
    const phantom: UsageRecord = { ...base, id: 'p', inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, totalTokens: 30600 };
    const normal: UsageRecord = { ...base, id: 'n', inputTokens: 273, cachedInputTokens: 244235, cacheCreationInputTokens: 0, outputTokens: 302, totalTokens: 244810 };
    // 官方 codex 桶只有总量,四段全 0——带 source = official,不是幻影
    const official: UsageRecord = { ...base, id: 'o', inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, totalTokens: 5000, source: 'official', confidence: 'official', sourceFile: null };
    // 其它 provider 同样形态的行不在清理范围(条件按 provider 限定)
    const other: UsageRecord = { ...base, provider: 'claude', id: 'c', inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, totalTokens: 999 };
    store.upsertUsageRecords([phantom, normal, official, other]);

    expect(store.deleteCodexPhantomUsageRows()).toBe(1);
    const ids = store.getUsageRecords(0, UNTIL).map((r) => r.id).sort();
    expect(ids).toEqual(['c', 'n', 'o']);
    expect(store.deleteCodexPhantomUsageRows()).toBe(0);
  });

  test('刷新路径:collectUsageReport 跑完后库里没有 codex 幻影行', async () => {
    const root = join('/tmp/pop-3952', `e2e-${process.pid}`);
    writeRollout(root, fixtureLines());
    const store = openMemoryDb();
    store.upsertUsageRecords([{
      id: 'legacy-phantom', day: '2026-12-26', timestamp: Date.parse('2026-12-26T03:00:03.000Z'), provider: 'codex', model: 'gpt-6-astra',
      sessionId: 's1', project: null, sourceFile: '/gone/rollout.jsonl', inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0,
      outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 30600, billableTokens: null, estimatedCostUsd: 0, source: 'local', confidence: 'measured',
    }]);
    const empty = join(root, 'none');
    mkdirSync(empty, { recursive: true });
    await collectUsageReport(store, {
      since: 0, until: UNTIL, includeOfficial: false, codexRoot: root, claudeRoots: [empty], droidRoot: empty, zcodeRoot: empty, kimiRoot: empty,
      grokRoot: empty, dshRoot: empty, antigravityRoot: empty, opencodeRoot: empty, ampRoot: empty, workbuddyRoot: empty, doubaoRoot: empty, minimaxCodeRoot: empty,
    });
    const codex = store.getUsageRecords(0, UNTIL).filter((r) => r.provider === 'codex').sort((a, b) => a.timestamp - b.timestamp);
    // 三条正常事件按时间顺序;重扫出来的幻影行和预先插入的那条旧行都不在
    expect(codex.map((r) => r.totalTokens)).toEqual([20600, 244810, 30620]);
    expect(codex.some(componentsAreZero)).toBe(false);
  });
});
