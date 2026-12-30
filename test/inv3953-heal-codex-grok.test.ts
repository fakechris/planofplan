import { describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openMemoryDb } from '../src/db.ts';
import { collectUsageReport, healZcodeCachedInput } from '../src/usage.ts';
import type { UsageRecord } from '../src/types.ts';

// INV-3953:codex 与 grok-cli 在 INV-1815 之前入库的旧行 input 仍含缓存(total = input + output)。
// 重扫只覆盖扫描窗口内、还在磁盘上的文件,窗口外或文件已不在的旧行原样留在库里。zcode 的同类
// 旧行有就地自愈(INV-3629),筛选条件对这两家同样精确命中,只是 WHERE 里写死了 provider = 'zcode'
// (2026-12-29 真实库只读快照:codex 42,170 行、grok-cli 318 行)。现在三家共用这一条自愈,
// 函数名保持不变。

const DAY = '2026-10-01';
const SINCE = Date.parse(`${DAY}T00:00:00.000Z`) - 86_400_000;
const UNTIL = Date.parse(`${DAY}T23:00:00.000Z`) + 86_400_000;

type Tokens = Pick<UsageRecord, 'inputTokens' | 'cachedInputTokens' | 'cacheCreationInputTokens' | 'outputTokens' | 'totalTokens'>;
/** 拆分修复之前的旧行:input 含缓存,total = input + output。 */
const legacy = (input: number, cached: number, output: number, creation = 0): Tokens =>
  ({ inputTokens: input, cachedInputTokens: cached, cacheCreationInputTokens: creation, outputTokens: output, totalTokens: input + output });
/** 已经拆开的行:total = 四段之和。 */
const split = (input: number, cached: number, output: number, creation = 0): Tokens =>
  ({ inputTokens: input, cachedInputTokens: cached, cacheCreationInputTokens: creation, outputTokens: output, totalTokens: input + cached + creation + output });

const row = (provider: string, model: string, id: string, tokens: Tokens): UsageRecord => ({
  id,
  day: DAY,
  timestamp: Date.parse(`${DAY}T10:00:00.000Z`),
  provider,
  model,
  // 带上来源:没有 source_file 的本地行会被当成旧 schema 的遗留,刷新一开始就被清掉
  sourceFile: `/gone/${id}.jsonl`,
  ...tokens,
  reasoningOutputTokens: 0,
  billableTokens: null,
  // 哨兵成本:没被改写的行必须原样保留。
  estimatedCostUsd: 7,
  source: 'local',
  confidence: 'measured',
});

const shape = (record: UsageRecord): (number | null)[] => [
  record.inputTokens,
  record.cachedInputTokens,
  record.cacheCreationInputTokens,
  record.outputTokens,
  record.totalTokens,
  record.estimatedCostUsd,
];

// 家族兜底价(测试环境没有价格快照):gpt-5 $1.25 / $0.125 / $1.25 / $10;grok-4.7 $2.20 / $0.55 / 无 / $6.60
const GPT5 = { input: 1.25, cached: 0.125, creation: 1.25, output: 10 };
const GROK = { input: 2.2, cached: 0.55, creation: 0, output: 6.6 };
const cost = (p: typeof GPT5, t: Tokens): number =>
  (t.inputTokens * p.input + t.cachedInputTokens * p.cached + t.cacheCreationInputTokens * p.creation + t.outputTokens * p.output) / 1e6;

describe('codex / grok-cli 的旧行就地修正 (INV-3953)', () => {
  test('同样签名的旧行:codex、grok-cli 与 zcode 一起被修正;已拆开的行、其它 provider 的行不动', () => {
    const store = openMemoryDb();
    const codexLegacy = legacy(1000, 800, 50);
    const codexWithWrite = legacy(1000, 700, 50, 100);
    const grokLegacy = legacy(54406, 16384, 433); // 2026-12-29 真实库里的一行 grok-cli
    const zcodeLegacy = legacy(100, 20, 30, 5);
    const rows: UsageRecord[] = [
      row('codex', 'gpt-5', 'codex-legacy', codexLegacy),
      row('codex', 'gpt-5', 'codex-legacy-with-write', codexWithWrite),
      row('codex', 'gpt-5', 'codex-split', split(200, 800, 50)),
      row('grok-cli', 'grok-4.7', 'grok-legacy', grokLegacy),
      row('grok-cli', 'grok-4.7', 'grok-split', split(38022, 16384, 433)),
      // zcode 的既有自愈(INV-3629)行为不变:glm-5 家族价重算
      row('zcode', 'glm-5-test-zcode', 'zcode-legacy', zcodeLegacy),
      // 加性语义的 provider 不在名单里,同样的数字也不动
      row('claude', 'claude-sonnet-5-5', 'claude', legacy(100, 20, 30)),
      row('kimi-cli', 'kimi-for-coding', 'kimi', legacy(100, 20, 30)),
      // 幻影行(codex 压缩后的非用量事件,INV-3952)没有缓存,不命中签名
      row('codex', 'gpt-5', 'phantom', { inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, totalTokens: 30600 }),
    ];
    store.upsertUsageRecords(rows);

    expect(healZcodeCachedInput(store)).toBe(4);
    const byId = new Map(store.getUsageRecords(SINCE, UNTIL).map((record) => [record.id, record]));
    expect(Object.fromEntries([...byId].map(([id, record]) => [id, shape(record)]))).toEqual({
      'codex-legacy': [200, 800, 0, 50, 1050, cost(GPT5, split(200, 800, 50))],
      'codex-legacy-with-write': [200, 700, 100, 50, 1050, cost(GPT5, split(200, 700, 50, 100))],
      'codex-split': shape(rows[2]!),
      'grok-legacy': [38022, 16384, 0, 433, 54839, cost(GROK, split(38022, 16384, 433))],
      'grok-split': shape(rows[4]!),
      'zcode-legacy': [75, 20, 5, 30, 130, (75 * 0.6 + 20 * 0.06 + 5 * 0.75 + 30 * 2.2) / 1e6],
      claude: shape(rows[6]!),
      kimi: shape(rows[7]!),
      phantom: shape(rows[8]!),
    });
    // 修正后 total = 四段之和,不再命中签名:幂等
    expect(healZcodeCachedInput(store)).toBe(0);
  });

  test('刷新路径:collectUsageReport 每次先跑一遍修正,codex / grok-cli 的旧行在刷新后已被改写', async () => {
    const empty = join('/tmp/pop-3953', `e2e-${process.pid}`);
    mkdirSync(empty, { recursive: true });
    const store = openMemoryDb();
    store.upsertUsageRecords([
      row('codex', 'gpt-5', 'codex-legacy', legacy(1000, 800, 50)),
      row('grok-cli', 'grok-4.7', 'grok-legacy', legacy(54406, 16384, 433)),
    ]);
    await collectUsageReport(store, {
      since: 0, until: UNTIL, includeOfficial: false, codexRoot: empty, claudeRoots: [empty], droidRoot: empty, zcodeRoot: empty, kimiRoot: empty,
      grokRoot: empty, dshRoot: empty, antigravityRoot: empty, opencodeRoot: empty, ampRoot: empty, workbuddyRoot: empty, doubaoRoot: empty, minimaxCodeRoot: empty,
    });
    const byId = new Map(store.getUsageRecords(0, UNTIL).map((record) => [record.id, record]));
    expect(byId.get('codex-legacy')?.inputTokens).toBe(200);
    expect(byId.get('grok-legacy')?.inputTokens).toBe(38022);
    for (const record of byId.values()) {
      expect(record.totalTokens).toBe(record.inputTokens + record.cachedInputTokens + record.cacheCreationInputTokens + record.outputTokens);
    }
  });
});
