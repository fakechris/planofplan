import { describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryDb } from '../src/db.ts';
import {
  buildUsageReport,
  collectUsageReport,
  healZcodeCachedInput,
  scanClaudeLogs,
  scanCodexLogs,
  scanDroidLogs,
  scanDshLogs,
  scanGrokLogs,
  scanKimiCliLogs,
  scanZcodeLogs,
  priceSourceFor,
  type PriceSource,
} from '../src/usage.ts';
import { refreshPricingSnapshot } from '../src/pricing.ts';
import type { UsageAggregate, UsageRecord } from '../src/types.ts';

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'planofplan-usage-'));
}

function jsonl(rows: unknown[]): string {
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\nnot-json\n';
}

const DAY = '2026-08-18';
const SINCE = Date.parse(`${DAY}T00:00:00.000Z`);
const UNTIL = Date.parse('2026-08-19T00:00:00.000Z');

describe('local token usage scanners', () => {
  test('ZCode model-io records split the inclusive prompt into fresh input and cache (INV-3629)', () => {
    const root = tempRoot();
    try {
      // zcode 的 inputTokens 是含缓存的 prompt 总量(OpenAI 语义,与 codex 相同):2026-12 本机
      // 实测带缓存的 zcode 行全部 total = input + output、cached ⊆ input。入库前要拆成非缓存
      // 输入 + cached,否则 costFor 把缓存再按输入价计一遍。
      writeFileSync(join(root, 'model-io-sess-1.jsonl'), jsonl([{
        type: 'model_io',
        startedAt: `${DAY}T09:00:00.000Z`,
        sessionId: 'z-session',
        model: { modelId: 'glm-5-test-zcode', providerId: 'zhipu' },
        response: {
          modelId: 'glm-5-test-zcode',
          usage: {
            inputTokens: 100,
            cacheReadTokens: 20,
            cacheWriteTokens: 5,
            outputTokens: 30,
            reasoningTokens: 4,
            totalTokens: 130,
          },
        },
      }]), 'utf8');

      const records = scanZcodeLogs(root, SINCE, UNTIL);

      expect(records).toHaveLength(1);
      const record = records[0];
      expect(record).toMatchObject({
        provider: 'zcode',
        model: 'glm-5-test-zcode',
        inputTokens: 75,
        cachedInputTokens: 20,
        cacheCreationInputTokens: 5,
        outputTokens: 30,
        reasoningOutputTokens: 4,
        totalTokens: 130,
        sessionId: 'z-session',
      });
      // 存储口径不变量:INPUT + CACHE READ + CACHE WRITE + OUTPUT = TOTAL,总数仍是来源给的值
      expect(record.inputTokens + record.cachedInputTokens + record.cacheCreationInputTokens + record.outputTokens)
        .toBe(record.totalTokens);
      // glm-5 家族价 $0.6 / $0.06 / $0.75 / $2.2 每百万:缓存只按 cached 价计一次。
      // 不拆的话同一行是 100×0.6 + 20×0.06 + 5×0.75 + 30×2.2 = $0.00013095。
      expect(record.estimatedCostUsd).toBeCloseTo((75 * 0.6 + 20 * 0.06 + 5 * 0.75 + 30 * 2.2) / 1e6, 12);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('ZCode records without a source total get one from the split parts (INV-3629)', () => {
    const root = tempRoot();
    try {
      // 来源没给 totalTokens 时,usageFromCamelCase 按拆分前的四段合成(100+20+5+30=155),
      // 缓存被算了两遍。拆分后按拆分后的四段重新合成,才是 zcode 的口径(input + output)。
      writeFileSync(join(root, 'model-io-sess-1.jsonl'), jsonl([{
        type: 'model_io',
        startedAt: `${DAY}T09:00:00.000Z`,
        model: { modelId: 'glm-5-test-zcode', providerId: 'zhipu' },
        response: {
          modelId: 'glm-5-test-zcode',
          usage: { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 30 },
        },
      }]), 'utf8');

      const records = scanZcodeLogs(root, SINCE, UNTIL);

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ inputTokens: 75, cachedInputTokens: 20, cacheCreationInputTokens: 5, outputTokens: 30, totalTokens: 130 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Kimi CLI usage.record maps input cache dimensions', () => {
    const root = tempRoot();
    try {
      writeFileSync(join(root, 'wire.jsonl'), jsonl([{
        type: 'usage.record',
        time: Date.parse(`${DAY}T09:30:00.000Z`),
        model: 'kimi-k2',
        usageScope: 'turn',
        usage: {
          inputOther: 40,
          inputCacheRead: 10,
          inputCacheCreation: 2,
          output: 8,
        },
      }]), 'utf8');

      const records = scanKimiCliLogs(root, SINCE, UNTIL);

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        provider: 'kimi-cli',
        model: 'kimi-k2',
        inputTokens: 40,
        cachedInputTokens: 10,
        cacheCreationInputTokens: 2,
        outputTokens: 8,
        totalTokens: 60,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Grok CLI unified events normalize ctx token counters', () => {
    const root = tempRoot();
    try {
      const file = join(root, 'unified.jsonl');
      writeFileSync(file, jsonl([{
        ts: `${DAY}T10:00:00.000Z`,
        sid: 'grok-session',
        ctx: {
          prompt_tokens: 70,
          cached_prompt_tokens: 15,
          completion_tokens: 20,
          reasoning_tokens: 5,
        },
      }]), 'utf8');

      const records = scanGrokLogs(file, SINCE, UNTIL);

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        provider: 'grok-cli',
        cachedInputTokens: 15,
        // prompt_tokens(70)是含 cached 的全量,入库前拆列:非缓存输入 55
        inputTokens: 55,
        outputTokens: 20,
        reasoningOutputTokens: 5,
        totalTokens: 90,
        sessionId: 'grok-session',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Grok CLI 模型回填:catalog 事件就近 + 全文件唯一模型作默认', () => {
    const root = tempRoot();
    try {
      const file = join(root, 'unified.jsonl');
      writeFileSync(file, jsonl([
        // 首条 usage 在任何 catalog 事件之前:默认模型由全文件唯一 current_model_id 回填
        { ts: `${DAY}T10:00:00.000Z`, ctx: { prompt_tokens: 10, completion_tokens: 2 } },
        { ts: `${DAY}T10:00:01.000Z`, ctx: { current_model_id: 'grok-4.7', model_count: 4 } },
        { ts: `${DAY}T10:00:02.000Z`, ctx: { prompt_tokens: 20, completion_tokens: 3 } },
      ]), 'utf8');
      const records = scanGrokLogs(file, SINCE, UNTIL);
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({ model: 'grok-4.7' });
      expect(records[1]).toMatchObject({ model: 'grok-4.7' });
      // 无 catalog 事件的文件保持 unknown(不虚构)
      const other = join(root, 'other.jsonl');
      writeFileSync(other, jsonl([{ ts: `${DAY}T10:00:03.000Z`, ctx: { prompt_tokens: 5, completion_tokens: 1 } }]), 'utf8');
      const lone = scanGrokLogs(other, SINCE, UNTIL);
      expect(lone[0]).toMatchObject({ model: 'unknown' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('DSH assistant/message records normalize usage from JSONL', () => {
    const root = tempRoot();
    try {
      writeFileSync(join(root, 'session.jsonl'), jsonl([{
        type: 'assistant/message',
        time: Date.parse(`${DAY}T10:30:00.000Z`),
        data: {
          message: { source: { provider: 'deepseek', model: 'deepseek-v3' } },
          usage: {
            inputTokens: 80,
            cacheReadTokens: 10,
            outputTokens: 12,
            reasoningTokens: 3,
          },
        },
      }]), 'utf8');

      const records = scanDshLogs(root, SINCE, UNTIL);

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        provider: 'dsh',
        model: 'deepseek-v3',
        inputTokens: 80,
        cachedInputTokens: 10,
        outputTokens: 12,
        reasoningOutputTokens: 3,
        totalTokens: 102,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Droid session metadata does not become fake token usage', () => {
    const root = tempRoot();
    try {
      writeFileSync(join(root, 'session.jsonl'), jsonl([
        { type: 'session_start', sessionId: 'droid-session' },
        { type: 'message', message: { modelId: 'factory-model' } },
        { type: 'compaction_state', summaryTokens: 999999 },
      ]), 'utf8');

      expect(scanDroidLogs(root, SINCE, UNTIL)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Codex last 直加不受 resume 链 total 延续影响;subagent 重放段被跳过', () => {
    const root = tempRoot();
    try {
      const dir = join(root, '2026', '08', '19');
      mkdirSync(dir, { recursive: true });
      const subagentFile = join(dir, 'rollout-sub.jsonl');
      writeFileSync(subagentFile, jsonl([
        // subagent:session_meta 带 thread_spawn;创建分钟 10:05
        { type: 'session_meta', timestamp: `${DAY}T10:05:00.000Z`, payload: { source: { subagent: { thread_spawn: { parent_thread_id: 'p', depth: 1 } } } } },
        // 重放段(与创建同分钟):父历史 last 会被双计,必须跳过
        { type: 'event_msg', timestamp: `${DAY}T10:05:00.000Z`, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 900, cached_input_tokens: 0, output_tokens: 90, total_tokens: 990 } } } },
        // 边界后:subagent 自己的量,正常入账
        { type: 'turn_context', timestamp: `${DAY}T10:06:00.000Z`, payload: { model: 'gpt-5' } },
        { type: 'event_msg', timestamp: `${DAY}T10:06:30.000Z`, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 2, total_tokens: 22 } } } },
      ]), 'utf8');
      // resume 文件:total 从父终值 990 延续(990→992),但 last 是本 turn 真实值
      const resumeFile = join(dir, 'rollout-resume.jsonl');
      writeFileSync(resumeFile, jsonl([
        { type: 'session_meta', payload: { session_id: 's-resume' } },
        { type: 'turn_context', timestamp: `${DAY}T10:07:00.000Z`, payload: { model: 'gpt-5' } },
        { type: 'event_msg', timestamp: `${DAY}T10:07:01.000Z`, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 992, output_tokens: 95, total_tokens: 1087 }, last_token_usage: { input_tokens: 2, cached_input_tokens: 1, output_tokens: 5, total_tokens: 7 } } } },
      ]), 'utf8');

      const records = scanCodexLogs(root, SINCE, UNTIL);
      // 重放的 990M 被跳过;只留 resume 1 条 + subagent 自己 1 条
      // (文件名字典序 rollout-resume 先于 rollout-sub)
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({ inputTokens: 1, cachedInputTokens: 1, outputTokens: 5 });
      expect(records[1]).toMatchObject({ inputTokens: 15, cachedInputTokens: 5, outputTokens: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('jsonlFiles 收跨天常驻文件(路径日期早但 mtime 新)', () => {
    const root = tempRoot();
    try {
      // 老日期目录里的文件,mtime 设为现在(codex resume 常驻会话形态)
      const dir = join(root, '2026', '07', '01');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'rollout-old.jsonl');
      // 事件时间戳用动态时刻(窗口也是动态 7 天)
      const eventTs = new Date(Date.now() - 3_600_000).toISOString();
      writeFileSync(file, jsonl([
        { type: 'turn_context', timestamp: eventTs, payload: { model: 'gpt-5' } },
        { type: 'event_msg', timestamp: eventTs, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } } },
      ]), 'utf8');
      const now = Date.now() / 1000;
      utimesSync(file, now, now);
      const records = scanCodexLogs(root, Date.now() - 7 * 86_400_000, Date.now());
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ inputTokens: 10, outputTokens: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Codex cumulative token_count records are emitted as deltas', () => {
    const root = tempRoot();
    try {
      const file = join(root, '2026', '08', '19', 'rollout.jsonl');
      mkdirSync(join(root, '2026', '08', '19'), { recursive: true });
      const session = [
        { type: 'session_meta', payload: { session_id: 'session-1' } },
        { type: 'turn_context', timestamp: `${DAY}T10:00:00.000Z`, payload: { model: 'gpt-5', turn_id: 'turn-1' } },
        {
          type: 'event_msg',
          timestamp: `${DAY}T10:01:00.000Z`,
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 8,
                cached_input_tokens: 2,
                output_tokens: 2,
                reasoning_output_tokens: 1,
                total_tokens: 10,
              },
              last_token_usage: {
                input_tokens: 8,
                cached_input_tokens: 2,
                output_tokens: 2,
                reasoning_output_tokens: 1,
                total_tokens: 10,
              },
            },
          },
        },
        {
          type: 'event_msg',
          timestamp: `${DAY}T10:01:01.000Z`,
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 8,
                cached_input_tokens: 2,
                output_tokens: 2,
                reasoning_output_tokens: 1,
                total_tokens: 10,
              },
              last_token_usage: {
                input_tokens: 8,
                cached_input_tokens: 2,
                output_tokens: 2,
                reasoning_output_tokens: 1,
                total_tokens: 10,
              },
            },
          },
        },
        {
          type: 'event_msg',
          timestamp: `${DAY}T10:02:00.000Z`,
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 15,
                cached_input_tokens: 4,
                output_tokens: 5,
                reasoning_output_tokens: 2,
                total_tokens: 20,
              },
              last_token_usage: {
                input_tokens: 7,
                cached_input_tokens: 2,
                output_tokens: 3,
                reasoning_output_tokens: 1,
                total_tokens: 10,
              },
            },
          },
        },
        { type: 'turn_context', timestamp: `${DAY}T10:03:00.000Z`, payload: { model: 'gpt-5', turn_id: 'turn-2' } },
        {
          type: 'event_msg',
          timestamp: `${DAY}T10:03:01.000Z`,
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 20,
                cached_input_tokens: 4,
                output_tokens: 6,
                reasoning_output_tokens: 2,
                total_tokens: 26,
              },
              last_token_usage: {
                input_tokens: 5,
                cached_input_tokens: 0,
                output_tokens: 1,
                reasoning_output_tokens: 0,
                total_tokens: 6,
              },
            },
          },
        },
      ];
      writeFileSync(file, jsonl(session), 'utf8');

      const records = scanCodexLogs(root, SINCE, UNTIL);

      expect(records).toHaveLength(4);
      // v3(INV-1789 后续对账 ccusage):last_token_usage 优先直加(每 turn 完整值,
      // 不受 resume 链 total 延续影响);OpenAI 语义 input 含 cached,入库前拆列。
      // 4 条 last: (8-2)+(8-2)+(7-2)+(5-0) = 6+6+5+5 = 22
      expect(records.reduce((sum, record) => sum + record.inputTokens, 0)).toBe(22);
      expect(records.reduce((sum, record) => sum + record.outputTokens, 0)).toBe(8);
      expect(records[1]).toMatchObject({
        provider: 'codex',
        model: 'gpt-5',
        inputTokens: 6,
        cachedInputTokens: 2,
        outputTokens: 2,
        reasoningOutputTokens: 1,
        totalTokens: 10,
        source: 'local',
        confidence: 'measured',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Claude streaming assistant records are deduplicated by message and request', () => {
    const root = tempRoot();
    try {
      const file = join(root, 'project.jsonl');
      writeFileSync(
        file,
        jsonl([
          {
            type: 'assistant',
            timestamp: `${DAY}T11:00:00.000Z`,
            requestId: 'request-1',
            message: {
              id: 'message-1',
              model: 'claude-sonnet-4-20250514',
              usage: {
                input_tokens: 10,
                cache_read_input_tokens: 2,
                cache_creation_input_tokens: 1,
                output_tokens: 3,
              },
            },
          },
          {
            type: 'assistant',
            timestamp: `${DAY}T11:00:01.000Z`,
            requestId: 'request-1',
            message: {
              id: 'message-1',
              model: 'claude-sonnet-4-20250514',
              usage: {
                input_tokens: 10,
                cache_read_input_tokens: 2,
                cache_creation_input_tokens: 1,
                output_tokens: 8,
              },
            },
          },
          {
            type: 'assistant',
            timestamp: `${DAY}T11:01:00.000Z`,
            requestId: 'request-2',
            message: {
              id: 'message-2',
              model: 'claude-haiku-4-5-20251001',
              usage: { input_tokens: 4, output_tokens: 2 },
            },
          },
        ]),
        'utf8',
      );

      const records = scanClaudeLogs(root, SINCE, UNTIL);

      expect(records).toHaveLength(2);
      expect(records.find((record) => record.model.includes('sonnet'))).toMatchObject({
        inputTokens: 10,
        cachedInputTokens: 2,
        cacheCreationInputTokens: 1,
        outputTokens: 8,
        totalTokens: 21,
        source: 'local',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('usage report', () => {
  // 删后重写是日志只增不减的 provider 的语义;zcode 是例外,见下面 INV-3630 的用例。
  test('incremental collection replaces changed files without duplicating old rows', async () => {
    const root = tempRoot();
    const claudeRoot = join(root, 'claude');
    mkdirSync(claudeRoot, { recursive: true });
    const file = join(claudeRoot, 'project.jsonl');
    const row = (requestId: string, messageId: string, outputTokens: number) => ({
      type: 'assistant',
      timestamp: `${DAY}T10:00:00.000Z`,
      requestId,
      message: {
        id: messageId,
        model: 'claude-sonnet-4-20250514',
        usage: { input_tokens: 10, output_tokens: outputTokens },
      },
    });

    try {
      writeFileSync(file, jsonl([row('request-1', 'message-1', 2), row('request-2', 'message-2', 3)]), 'utf8');
      const store = openMemoryDb();
      const options = {
        since: SINCE,
        until: UNTIL,
        includeOfficial: false,
        codexRoot: join(root, 'codex'),
        claudeRoots: [claudeRoot],
        zcodeRoot: join(root, 'zcode'),
        kimiRoot: join(root, 'kimi'),
        grokRoot: join(root, 'grok'),
        dshRoot: join(root, 'dsh'),
        droidRoot: join(root, 'droid'),
        antigravityRoot: join(root, 'antigravity'),
        opencodeRoot: join(root, 'opencode'),
        ampRoot: join(root, 'amp'),
        workbuddyRoot: join(root, 'workbuddy'),
        doubaoRoot: join(root, 'doubao'),
        minimaxCodeRoot: join(root, 'minimax-code'),
        devinRoot: join(root, 'missing-devin'),
      };

      await collectUsageReport(store, options);
      expect(store.getUsageRecords(SINCE, UNTIL)).toHaveLength(2);

      writeFileSync(file, jsonl([row('request-2', 'message-2', 3)]), 'utf8');
      await collectUsageReport(store, options);

      const records = store.getUsageRecords(SINCE, UNTIL);
      expect(records).toHaveLength(1);
      expect(records[0]?.id).toContain('request-2');
      expect(records[0]?.totalTokens).toBe(13);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('ZCode history rows survive a refresh after the source log is truncated in place (INV-3630)', async () => {
    const root = tempRoot();
    const zcodeRoot = join(root, 'zcode');
    mkdirSync(zcodeRoot, { recursive: true });
    const file = join(zcodeRoot, 'model-io-sess-b.jsonl');
    const row = (requestId: string, outputTokens: number) => ({
      type: 'model_io',
      requestId,
      completedAt: `${DAY}T10:00:00.000Z`,
      model: { modelId: 'glm-5.3' },
      response: { usage: { inputTokens: 10, outputTokens, totalTokens: 10 + outputTokens } },
    });
    const requestIds = (store: ReturnType<typeof openMemoryDb>) =>
      store.getUsageRecords(SINCE, UNTIL).map((record) => record.id.split(':').pop());

    try {
      writeFileSync(file, jsonl([row('b1', 1), row('b2', 2), row('b3', 3)]), 'utf8');
      const store = openMemoryDb();
      const options = {
        since: SINCE,
        until: UNTIL,
        includeOfficial: false,
        codexRoot: join(root, 'codex'),
        claudeRoots: [join(root, 'claude')],
        zcodeRoot,
        kimiRoot: join(root, 'kimi'),
        grokRoot: join(root, 'grok'),
        dshRoot: join(root, 'dsh'),
        droidRoot: join(root, 'droid'),
        antigravityRoot: join(root, 'antigravity'),
        opencodeRoot: join(root, 'opencode'),
        ampRoot: join(root, 'amp'),
        workbuddyRoot: join(root, 'workbuddy'),
        doubaoRoot: join(root, 'doubao'),
        minimaxCodeRoot: join(root, 'minimax-code'),
        devinRoot: join(root, 'missing-devin'),
      };

      await collectUsageReport(store, options);
      expect(requestIds(store)).toEqual(['b1', 'b2', 'b3']);

      // ZCode 会原地重写会话的 model-io 日志,丢掉较早的记录,只剩最新的。被丢掉的内容磁盘上
      // 已无副本(2026-12 本机实测 127 个源文件里 124 个已被删除),索引是它唯一的记录。
      writeFileSync(file, jsonl([row('b3', 3)]), 'utf8');
      await collectUsageReport(store, options);
      expect(requestIds(store)).toEqual(['b1', 'b2', 'b3']);

      // 日志继续增长:新增的行照常入库,重扫到的旧行不重复。
      writeFileSync(file, jsonl([row('b3', 3), row('b4', 4)]), 'utf8');
      await collectUsageReport(store, options);
      expect(requestIds(store)).toEqual(['b1', 'b2', 'b3', 'b4']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('removing a ZCode source log keeps its stored rows', async () => {
    const root = tempRoot();
    const zcodeRoot = join(root, 'zcode');
    mkdirSync(zcodeRoot, { recursive: true });
    const file = join(zcodeRoot, 'model-io-sess-gone.jsonl');
    const row = (requestId: string) => ({
      type: 'model_io',
      requestId,
      completedAt: `${DAY}T10:00:00.000Z`,
      model: { modelId: 'glm-5.3' },
      response: { usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
    });

    try {
      writeFileSync(file, jsonl([row('c1'), row('c2')]), 'utf8');
      const store = openMemoryDb();
      const options = {
        since: SINCE,
        until: UNTIL,
        includeOfficial: false,
        codexRoot: join(root, 'codex'),
        claudeRoots: [join(root, 'claude')],
        zcodeRoot,
        kimiRoot: join(root, 'kimi'),
        grokRoot: join(root, 'grok'),
        dshRoot: join(root, 'dsh'),
        droidRoot: join(root, 'droid'),
        antigravityRoot: join(root, 'antigravity'),
        opencodeRoot: join(root, 'opencode'),
        ampRoot: join(root, 'amp'),
        workbuddyRoot: join(root, 'workbuddy'),
        doubaoRoot: join(root, 'doubao'),
        minimaxCodeRoot: join(root, 'minimax-code'),
        devinRoot: join(root, 'missing-devin'),
      };

      await collectUsageReport(store, options);
      expect(store.getUsageRecords(SINCE, UNTIL)).toHaveLength(2);

      rmSync(file);
      await collectUsageReport(store, options);
      expect(store.getUsageRecords(SINCE, UNTIL)).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('ZCode rows stored before the cache split heal in place, even after the source log is gone (INV-3629)', async () => {
    const root = tempRoot();
    const zcodeRoot = join(root, 'zcode');
    mkdirSync(zcodeRoot, { recursive: true });
    const file = join(zcodeRoot, 'model-io-sess-gone.jsonl');
    try {
      writeFileSync(file, jsonl([{
        type: 'model_io',
        requestId: 'request-1',
        completedAt: `${DAY}T10:00:00.000Z`,
        model: { modelId: 'glm-5-test-zcode' },
        response: { usage: { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 30, totalTokens: 130 } },
      }]), 'utf8');
      const store = openMemoryDb();
      const options = {
        since: SINCE,
        until: UNTIL,
        includeOfficial: false,
        codexRoot: join(root, 'codex'),
        claudeRoots: [join(root, 'claude')],
        zcodeRoot,
        kimiRoot: join(root, 'kimi'),
        grokRoot: join(root, 'grok'),
        dshRoot: join(root, 'dsh'),
        droidRoot: join(root, 'droid'),
        antigravityRoot: join(root, 'antigravity'),
        opencodeRoot: join(root, 'opencode'),
        ampRoot: join(root, 'amp'),
        workbuddyRoot: join(root, 'workbuddy'),
        doubaoRoot: join(root, 'doubao'),
        minimaxCodeRoot: join(root, 'minimax-code'),
        devinRoot: join(root, 'missing-devin'),
      };

      // 修复前入库的样子:input 仍是含缓存的总量,成本已按这份 input 计过价。
      const stat = statSync(file);
      const legacy = scanZcodeLogs(file, SINCE, UNTIL).map((row) => ({
        ...row,
        inputTokens: 100,
        estimatedCostUsd: (100 * 0.6 + 20 * 0.06 + 5 * 0.75 + 30 * 2.2) / 1e6,
      }));
      expect(legacy).toHaveLength(1);
      store.replaceUsageRecordsForFile(
        { path: file, provider: 'zcode', size: stat.size, mtimeMs: stat.mtimeMs },
        legacy,
        SINCE,
      );
      expect(store.getUsageRecords(SINCE, UNTIL)[0]?.inputTokens).toBe(100);
      // zcode 的 model-io 日志随会话结束被删(2026-12 本机实测 127 个源文件里 124 个已不在
      // 磁盘上):源文件没了,重扫回填不了,旧行只能就地改写。
      rmSync(file);

      await collectUsageReport(store, options);

      const records = store.getUsageRecords(SINCE, UNTIL);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        inputTokens: 75,
        cachedInputTokens: 20,
        cacheCreationInputTokens: 5,
        outputTokens: 30,
        totalTokens: 130,
      });
      expect(records[0]?.estimatedCostUsd).toBeCloseTo((75 * 0.6 + 20 * 0.06 + 5 * 0.75 + 30 * 2.2) / 1e6, 12);
      // 修正后的行 total = 四段之和,不再命中旧口径的签名:没有东西可以再改。
      expect(healZcodeCachedInput(store)).toBe(0);
      expect(store.getUsageRecords(SINCE, UNTIL)[0]?.inputTokens).toBe(75);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the in-place heal touches only zcode rows whose input still includes the cache (INV-3629)', () => {
    const row = (
      provider: string,
      id: string,
      tokens: Pick<UsageRecord, 'inputTokens' | 'cachedInputTokens' | 'cacheCreationInputTokens' | 'outputTokens' | 'totalTokens'>,
    ): UsageRecord => ({
      id,
      day: DAY,
      timestamp: Date.parse(`${DAY}T10:00:00.000Z`),
      provider,
      model: 'glm-5-test-zcode',
      ...tokens,
      reasoningOutputTokens: 0,
      billableTokens: null,
      // 哨兵成本:没被改写的行必须原样保留。
      estimatedCostUsd: 7,
      source: 'local',
      confidence: 'measured',
    });
    const store = openMemoryDb();
    store.upsertUsageRecords([
      row('zcode', 'legacy', { inputTokens: 100, cachedInputTokens: 20, cacheCreationInputTokens: 0, outputTokens: 30, totalTokens: 130 }),
      row('zcode', 'legacy-with-write', { inputTokens: 100, cachedInputTokens: 20, cacheCreationInputTokens: 5, outputTokens: 30, totalTokens: 130 }),
      // 已拆开的行:total = 四段之和。
      row('zcode', 'split', { inputTokens: 80, cachedInputTokens: 20, cacheCreationInputTokens: 0, outputTokens: 30, totalTokens: 130 }),
      row('zcode', 'no-cache', { inputTokens: 100, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 30, totalTokens: 130 }),
      // 缓存比 input 还多:不是"input 含缓存"的形状,不知道该怎么拆,不动。
      row('zcode', 'cache-over-input', { inputTokens: 15, cachedInputTokens: 20, cacheCreationInputTokens: 0, outputTokens: 30, totalTokens: 45 }),
      // 同样的数字出现在别的 provider 下不在此列(claude 的 input 天然不含缓存)。
      row('claude', 'other-provider', { inputTokens: 100, cachedInputTokens: 20, cacheCreationInputTokens: 0, outputTokens: 30, totalTokens: 130 }),
    ]);

    expect(healZcodeCachedInput(store)).toBe(2);
    const byId = new Map(store.getUsageRecords(SINCE, UNTIL).map((record) => [record.id, record]));
    // glm-5 家族价重算;其余行的哨兵成本原样保留。
    expect(Object.fromEntries([...byId].map(([id, record]) => [id, [
      record.inputTokens,
      record.cachedInputTokens,
      record.cacheCreationInputTokens,
      record.outputTokens,
      record.totalTokens,
      record.estimatedCostUsd,
    ]]))).toEqual({
      legacy: [80, 20, 0, 30, 130, (80 * 0.6 + 20 * 0.06 + 30 * 2.2) / 1e6],
      'legacy-with-write': [75, 20, 5, 30, 130, (75 * 0.6 + 20 * 0.06 + 5 * 0.75 + 30 * 2.2) / 1e6],
      split: [80, 20, 0, 30, 130, 7],
      'no-cache': [100, 0, 0, 30, 130, 7],
      'cache-over-input': [15, 20, 0, 30, 45, 7],
      'other-provider': [100, 20, 0, 30, 130, 7],
    });
    expect(healZcodeCachedInput(store)).toBe(0);
  });

  test('Codex append collection resumes from the persisted byte cursor', async () => {
    const root = tempRoot();
    const codexRoot = join(root, 'codex');
    const codexDay = join(codexRoot, '2026', '08', '18');
    mkdirSync(codexDay, { recursive: true });
    const file = join(codexDay, 'rollout.jsonl');
    const event = (inputTokens: number, outputTokens: number) => JSON.stringify({
      type: 'event_msg',
      timestamp: `${DAY}T10:00:00.000Z`,
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens } },
      },
    }) + '\n';

    try {
      writeFileSync(file, JSON.stringify({
        type: 'turn_context',
        payload: { model: 'gpt-5', turn_id: 'turn-1' },
      }) + '\n' + event(10, 1), 'utf8');
      const store = openMemoryDb();
      const options = {
        since: SINCE,
        until: UNTIL,
        includeOfficial: false,
        codexRoot,
        claudeRoots: [],
        zcodeRoot: join(root, 'zcode'),
        kimiRoot: join(root, 'kimi'),
        grokRoot: join(root, 'grok'),
        dshRoot: join(root, 'dsh'),
        droidRoot: join(root, 'droid'),
        antigravityRoot: join(root, 'antigravity'),
        opencodeRoot: join(root, 'opencode'),
        ampRoot: join(root, 'amp'),
        workbuddyRoot: join(root, 'workbuddy'),
        doubaoRoot: join(root, 'doubao'),
        minimaxCodeRoot: join(root, 'minimax-code'),
      };

      await collectUsageReport(store, options);
      const cursor = store.getUsageScanFiles('codex')[0];
      expect(cursor?.parsedBytes).toBeGreaterThan(0);
      expect(cursor?.cursorJson).toContain('"eventIndex":1');

      appendFileSync(file, event(15, 2), 'utf8');
      await collectUsageReport(store, options);

      const records = store.getUsageRecords(SINCE, UNTIL);
      expect(records).toHaveLength(2);
      expect(records.map((record) => record.totalTokens)).toEqual([11, 6]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('aggregates local and official records without merging their provenance', () => {
    const records: UsageRecord[] = [
      {
        id: 'local-1',
        day: DAY,
        timestamp: Date.parse(`${DAY}T10:00:00.000Z`),
        provider: 'codex',
        model: 'gpt-5',
        inputTokens: 100,
        cachedInputTokens: 20,
        cacheCreationInputTokens: 0,
        outputTokens: 30,
        reasoningOutputTokens: 10,
        totalTokens: 130,
        billableTokens: null,
        estimatedCostUsd: 0.5,
        source: 'local',
        confidence: 'measured',
      },
      {
        id: 'official-1',
        day: DAY,
        timestamp: SINCE + 12 * 60 * 60 * 1000,
        provider: 'factory',
        model: 'all',
        inputTokens: 200,
        cachedInputTokens: 50,
        cacheCreationInputTokens: 5,
        outputTokens: 40,
        reasoningOutputTokens: 0,
        totalTokens: 240,
        billableTokens: 240,
        estimatedCostUsd: null,
        source: 'official',
        confidence: 'official',
      },
    ];

    const report = buildUsageReport(records, {
      since: SINCE,
      until: UNTIL,
      generatedAt: UNTIL,
    });

    expect(report.totals).toMatchObject({
      inputTokens: 300,
      outputTokens: 70,
      totalTokens: 370,
      estimatedCostUsd: 0.5,
    });
    expect(report.daily).toHaveLength(1);
    expect(report.models.map((model) => `${model.provider}:${model.model}`)).toEqual([
      'codex:gpt-5',
      'factory:all',
    ]);
      expect(report.sources.map((source) => source.source)).toEqual(['official', 'local']);
  });

  test('Store persists records and returns an aggregated report', () => {
    const store = openMemoryDb();
    const record: UsageRecord = {
      id: 'local-1',
      day: DAY,
      timestamp: Date.parse(`${DAY}T10:00:00.000Z`),
      provider: 'claude',
      model: 'claude-sonnet-4',
      inputTokens: 100,
      cachedInputTokens: 10,
      cacheCreationInputTokens: 5,
      outputTokens: 20,
      reasoningOutputTokens: 0,
      totalTokens: 125,
      billableTokens: null,
      estimatedCostUsd: 0.2,
      source: 'local',
      confidence: 'measured',
    };

    store.upsertUsageRecords([record]);
    expect(store.getUsageReport(SINCE, UNTIL).totals)
      .toMatchObject({ totalTokens: 125, outputTokens: 20 });
    store.upsertUsageRecords([{ ...record, outputTokens: 25, totalTokens: 130 }]);
    expect(store.getUsageReport(SINCE, UNTIL).totals.totalTokens)
      .toBe(130);
  });
});

describe('2026-11 价格家族补录(gpt-6.1-sol / grok-4.7 / 混元 hy4)', () => {
  test('三家官方牌价命中,单位 USD/MTok,来源见 usage.ts 注释', () => {
    const mk = (model: string, input: number, cached: number, output: number) =>
      scanRecordsFor(model, input, cached, output);
    // gpt-6.1-sol: $2 / $0.10 / $10 → (1M 输入 + 1M cached + 1M 输出) = $12.10
    expect(mk('gpt-6.1-sol', 1e6, 1e6, 1e6)!.estimatedCostUsd).toBeCloseTo(12.1, 6);
    // gpt-6-astra: $10 / $1.00 / $50 → $61(官方同页)
    expect(mk('gpt-6-astra', 1e6, 1e6, 1e6)!.estimatedCostUsd).toBeCloseTo(61, 6);
    // claude-opus-5-5 走 opus 5 系现价 $4/$0.20/$5/$20(与 2026-11 快照同步);
    // claude 是 Anthropic 语义(input 天然不含 cache read,不拆列): 4+0.2+20 = $24.2
    // (旧 /opus/ 兜底是 Opus 3 价 $15/$1.5/$18.75/$75 = $92.25,虚高近 4 倍)
    expect(mk('claude-opus-5-5', 1e6, 1e6, 1e6)!.estimatedCostUsd).toBeCloseTo(24.2, 6);
    // fable 是旗舰档 $10/$0.25/$12.5/$50(此前误按 sonnet 档,偏低 3 倍): 10+0.25+50 = $60.25
    expect(mk('claude-fable-5-1', 1e6, 1e6, 1e6)!.estimatedCostUsd).toBeCloseTo(60.25, 6);
    // 初代 opus-4 仍是 $15/$75 老价(未降价型号):15+1.5+75 = $91.5
    expect(mk('claude-opus-4-20250514', 1e6, 1e6, 1e6)!.estimatedCostUsd).toBeCloseTo(91.5, 6);
    // grok-4.7(<200K 档): $2.20 / $0.55 / $6.60 → $9.35
    expect(mk('grok-4.7', 1e6, 1e6, 1e6)!.estimatedCostUsd).toBeCloseTo(9.35, 6);
    // 混元 hy4(hy4free):¥6/¥0.3/¥18 ≈ $0.83/$0.04/$2.50 → $3.37
    expect(mk('hy4free', 1e6, 1e6, 1e6)!.estimatedCostUsd).toBeCloseTo(3.37, 6);
    // 无价格家族仍为 null(不虚构)
    expect(mk('mystery-model', 1e6, 0, 1e6)!.estimatedCostUsd).toBeNull();
  });

  function scanRecordsFor(model: string, input: number, cached: number, output: number) {
    const root = tempRoot();
    try {
      const file = join(root, 'session.jsonl');
      writeFileSync(file, jsonl([{
        type: 'assistant',
        timestamp: `${DAY}T10:00:00.000Z`,
        message: { id: `m-${model}`, model, usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } },
      }]), 'utf8');
      return scanClaudeLogs(root, SINCE, UNTIL)[0] ?? null;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

describe('usage byPlan 归属', () => {
  test('claude provider 下的 glm/MiniMax 模型归入对应 plan，top models 按量排序', () => {
    const base = { day: '2026-08-19', source: 'local' as const, confidence: 'measured' as const,
      inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0,
      reasoningOutputTokens: 0, billableTokens: null, estimatedCostUsd: null, sourceFile: null };
    const now = Date.now();
    const records = [
      { ...base, id: 'a', timestamp: now, provider: 'claude', model: 'claude-opus-5', totalTokens: 100 },
      { ...base, id: 'b', timestamp: now, provider: 'claude', model: 'claude-fable-5', totalTokens: 50 },
      { ...base, id: 'c', timestamp: now, provider: 'claude', model: 'glm-5.2', totalTokens: 30 },
      { ...base, id: 'd', timestamp: now, provider: 'zcode', model: 'GLM-5.3', totalTokens: 20 },
      { ...base, id: 'e', timestamp: now, provider: 'claude', model: 'MiniMax-M3', totalTokens: 10 },
      { ...base, id: 'f', timestamp: now, provider: 'codex', model: 'kimi-k3', totalTokens: 5 },
      { ...base, id: 'g', timestamp: now, provider: 'dsh', model: 'deepseek-v4-flash', totalTokens: 200 },
      { ...base, id: 'h', timestamp: now, provider: 'claude', model: 'qwen-max', totalTokens: 7 },
      { ...base, id: 'i', timestamp: now, provider: 'claude', model: 'claude-fable-5', totalTokens: 40 },
    ];
    const report = buildUsageReport(records, { since: now - 1000, until: now + 1000 });
    const plans = Object.fromEntries(report.byPlan.map((row) => [row.plan, row]));
    expect(plans.claude.totalTokens).toBe(190);           // claude 壳下只认 Anthropic 家族（fable 50+40）
    expect(plans.claude.topModels.map((m) => m.model)).toContain('claude-fable-5');
    expect(report.byPlan.some((row) => row.topModels.some((m) => m.model === 'qwen-max'))).toBeFalse(); // 未识别第三方不归属
    expect(plans.claude.topModels.map((m) => m.model)).toEqual(['claude-opus-5', 'claude-fable-5']);
    expect(plans.glm.totalTokens).toBe(50);          // claude/glm-5.2 + zcode/GLM-5.3
    expect(plans.minimax.totalTokens).toBe(10);
    expect(plans.kimi.totalTokens).toBe(5);           // codex provider 下的 kimi 模型
    expect(plans.deepseek.totalTokens).toBe(200);
    expect(report.byPlan[0]!.plan).toBe('deepseek');  // 按总量降序
    expect(plans.factory).toBeUndefined();            // 无归属数据不计入
  });

  test('antigravity IDE 用量（model 为枚举号）归入 antigravity plan；dsh 上的 MiniMax 按模型名归 minimax', () => {
    const base = { day: '2026-08-19', source: 'local' as const, confidence: 'measured' as const,
      inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0,
      reasoningOutputTokens: 0, billableTokens: null, estimatedCostUsd: null, sourceFile: null };
    const now = Date.now();
    const records = [
      { ...base, id: 'ag1', timestamp: now, provider: 'antigravity', model: '1423', totalTokens: 80 },
      { ...base, id: 'ag2', timestamp: now, provider: 'antigravity', model: '2101', totalTokens: 40 },
      { ...base, id: 'ds1', timestamp: now, provider: 'dsh', model: 'MiniMax-M3.1-Flash', totalTokens: 15 },
    ];
    const report = buildUsageReport(records, { since: now - 1000, until: now + 1000 });
    const plans = Object.fromEntries(report.byPlan.map((row) => [row.plan, row]));
    expect(plans.antigravity.totalTokens).toBe(120);
    expect(plans.antigravity.topModels.map((row) => row.model)).toEqual(['1423', '2101']);
    expect(plans.minimax.totalTokens).toBe(15);   // 模型名优先于 dsh 的 deepseek 兜底
    expect(plans.deepseek).toBeUndefined();
  });
});

describe('byPlan recentSessions 与 dsh 深链', () => {
  test('dsh 会话生成 /s/<sessionId> 深链，claude 会话无 url，按时间降序取 3', () => {
    const base = { day: '2026-08-20', source: 'local' as const, confidence: 'measured' as const,
      inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0,
      reasoningOutputTokens: 0, billableTokens: null, estimatedCostUsd: null, sourceFile: null, project: null };
    const now = Date.now();
    const records = [
      { ...base, id: '1', timestamp: now - 1000, provider: 'dsh', model: 'deepseek-v4-flash', totalTokens: 10, sessionId: 'session-aaa' },
      { ...base, id: '2', timestamp: now - 2000, provider: 'dsh', model: 'deepseek-v4-flash', totalTokens: 10, sessionId: 'session-aaa' },
      { ...base, id: '3', timestamp: now - 3000, provider: 'dsh', model: 'deepseek-v4-flash', totalTokens: 10, sessionId: 'session-bbb' },
      { ...base, id: '4', timestamp: now - 4000, provider: 'dsh', model: 'deepseek-v4-flash', totalTokens: 10, sessionId: 'session-ccc' },
      { ...base, id: '5', timestamp: now - 4000, provider: 'dsh', model: 'deepseek-v4-flash', totalTokens: 10, sessionId: 'session-ddd' },
      { ...base, id: '6', timestamp: now, provider: 'claude', model: 'claude-opus-5', totalTokens: 10, sessionId: '739f0942' },
    ];
    const { byPlan } = buildUsageReport(records, { since: now - 10_000, until: now + 1000 });
    const dsh = byPlan.find((row) => row.plan === 'deepseek')!;
    expect(dsh.recentSessions.map((s) => s.sessionId)).toEqual(['session-aaa', 'session-bbb', 'session-ccc']);
    expect(dsh.recentSessions[0]!.url).toMatch(/\/s\/session-aaa$/);
    expect(dsh.recentSessions[0]!.timestamp).toBe(now - 1000);
    const claude = byPlan.find((row) => row.plan === 'claude')!;
    expect(claude.recentSessions[0]!.url).toBeNull();
    const raw = buildUsageReport(
      [{ ...base, id: '9', timestamp: now, provider: 'dsh', model: 'deepseek-v4-flash', totalTokens: 1, sessionId: '739f0942' }],
      { since: now - 1000, until: now + 1000 },
    );
    expect(raw.byPlan[0]!.recentSessions[0]!.url).toBeNull(); // 缺 session- 前缀不生成深链
  });
});

describe('用量聚合披露无价部分 (INV-3954)', () => {
  const DAY_FIXED = '2026-12-15';
  const at = Date.parse(`${DAY_FIXED}T10:00:00.000Z`);
  const base = {
    day: DAY_FIXED, timestamp: at, source: 'local' as const, confidence: 'measured' as const,
    inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0,
    reasoningOutputTokens: 0, billableTokens: null, sourceFile: null,
  };
  const priced = (id: string, provider: string, model: string, totalTokens: number, estimatedCostUsd: number): UsageRecord =>
    ({ ...base, id, provider, model, totalTokens, estimatedCostUsd });
  const unpriced = (id: string, provider: string, model: string, totalTokens: number): UsageRecord =>
    ({ ...base, id, provider, model, totalTokens, estimatedCostUsd: null });
  const reportFor = (records: UsageRecord[]) => buildUsageReport(records, { since: at - 1000, until: at + 1000, generatedAt: at + 1000 });
  const rowFor = (rows: Array<{ provider: string; model: string }>, provider: string, model?: string) =>
    rows.find((row) => row.provider === provider && (!model || row.model === model))!;

  test('混合有价 / 无价:totals、providers、models、byPlan 与 daily 带无价记录数与 token 数,既有字段不变', () => {
    const report = reportFor([
      priced('p1', 'codex', 'gpt-6.1-sol', 1_000, 1.5),
      unpriced('u1', 'codex', 'gpt-6.3-astra', 8_000),
      unpriced('u2', 'codex', 'codex-auto-review', 500),
      priced('p2', 'claude', 'claude-sonnet-4', 2_000, 0.2),
      unpriced('u3', 'factory', 'all', 300), // 不归属任何 plan,只进 totals
    ]);
    expect(report.totals).toMatchObject({
      recordCount: 5, totalTokens: 11_800, costUnknownRecords: 3, costUnknownTokens: 8_800,
    });
    expect(report.totals.estimatedCostUsd).toBeCloseTo(1.7, 12);
    expect(rowFor(report.providers, 'codex')).toMatchObject({ totalTokens: 9_500, estimatedCostUsd: 1.5, costUnknownRecords: 2, costUnknownTokens: 8_500 });
    expect(rowFor(report.providers, 'claude')).toMatchObject({ estimatedCostUsd: 0.2, costUnknownRecords: 0, costUnknownTokens: 0 });
    expect(rowFor(report.models, 'codex', 'gpt-6.3-astra')).toMatchObject({ estimatedCostUsd: null, costUnknownRecords: 1, costUnknownTokens: 8_000 });
    expect(rowFor(report.models, 'codex', 'gpt-6.1-sol')).toMatchObject({ estimatedCostUsd: 1.5, costUnknownRecords: 0, costUnknownTokens: 0 });
    const plans = Object.fromEntries(report.byPlan.map((row) => [row.plan, row]));
    expect(plans.codex).toMatchObject({ totalTokens: 9_500, estimatedCostUsd: 1.5, costUnknownRecords: 2, costUnknownTokens: 8_500 });
    expect(plans.claude).toMatchObject({ estimatedCostUsd: 0.2, costUnknownRecords: 0, costUnknownTokens: 0 });
    expect(report.daily).toHaveLength(1);
    expect(report.daily[0]).toMatchObject({ day: DAY_FIXED, totalTokens: 11_800, costUnknownRecords: 3, costUnknownTokens: 8_800 });
    // 既有排序(美元降序,无价的按 token 数)与归属不变
    expect(report.models.map((model) => `${model.provider}:${model.model}`)).toEqual([
      'codex:gpt-6.1-sol', 'claude:claude-sonnet-4', 'codex:gpt-6.3-astra', 'codex:codex-auto-review', 'factory:all',
    ]);
    expect(report.byPlan.map((row) => row.plan)).toEqual(['codex', 'claude']);
  });

  test('全部有价:两个字段为 0,其余字段与之前一致', () => {
    const report = reportFor([priced('p1', 'codex', 'gpt-6.1-sol', 1_000, 1.5), priced('p2', 'claude', 'claude-sonnet-4', 2_000, 0.2)]);
    const { costUnknownRecords, costUnknownTokens, ...rest } = report.totals;
    expect([costUnknownRecords, costUnknownTokens]).toEqual([0, 0]);
    // 价格来源的三个字段(INV-3955)另有一组用例;这里只看既有字段
    const { costFamilyRecords, costFamilyTokens, costFamilyUsd, ...existing } = rest;
    expect(existing).toEqual({
      recordCount: 2, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0,
      reasoningOutputTokens: 0, totalTokens: 3_000, billableTokens: null, estimatedCostUsd: 1.7,
    });
    expect(report.providers.every((row) => row.costUnknownRecords === 0 && row.costUnknownTokens === 0)).toBeTrue();
    expect(report.models.every((row) => row.costUnknownRecords === 0 && row.costUnknownTokens === 0)).toBeTrue();
    expect(report.daily.every((row) => row.costUnknownRecords === 0 && row.costUnknownTokens === 0)).toBeTrue();
    expect(report.byPlan.every((row) => row.costUnknownRecords === 0 && row.costUnknownTokens === 0)).toBeTrue();
  });

  test('全部无价:estimatedCostUsd 仍为 null,无价计数覆盖全部记录', () => {
    const report = reportFor([unpriced('u1', 'codex', 'gpt-6.3-astra', 8_000), unpriced('u2', 'factory', 'all', 300)]);
    expect(report.totals).toMatchObject({ estimatedCostUsd: null, costUnknownRecords: 2, costUnknownTokens: 8_300 });
    expect(report.providers.every((row) => row.estimatedCostUsd === null && row.costUnknownRecords === 1)).toBeTrue();
    expect(report.byPlan).toHaveLength(1);
    expect(report.byPlan[0]).toMatchObject({ plan: 'codex', estimatedCostUsd: null, costUnknownRecords: 1, costUnknownTokens: 8_000 });
  });
});

describe('估算成本标出价格来源 (INV-3955)', () => {
  const DAY_FIXED = '2026-12-15';
  const at = Date.parse(`${DAY_FIXED}T10:00:00.000Z`);
  const base = {
    day: DAY_FIXED, timestamp: at, source: 'local' as const, confidence: 'measured' as const,
    inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0,
    reasoningOutputTokens: 0, billableTokens: null, sourceFile: null,
  };
  const priced = (id: string, provider: string, model: string, totalTokens: number, estimatedCostUsd: number | null): UsageRecord =>
    ({ ...base, id, provider, model, totalTokens, estimatedCostUsd });
  const window = { since: at - 1000, until: at + 1000, generatedAt: at + 1000 };
  /** 显式分层器:按模型名前缀指定来源,不依赖价格表。 */
  const classify = (model: string): PriceSource | null =>
    (model.startsWith('snap-') ? 'snapshot' : model.startsWith('fam-') ? 'family' : null);
  const rowFor = (rows: UsageAggregate[], provider: string, model: string): UsageAggregate =>
    rows.find((row) => row.provider === provider && row.model === model)!;
  const none = { costFamilyRecords: 0, costFamilyTokens: 0, costFamilyUsd: null };
  /** 往测试 home 写一份只含一个模型的快照,让默认回退链三条分支都走得通。 */
  const writeSnapshot = () => refreshPricingSnapshot('https://example.test/prices', async () => ({
    ok: true, status: 200,
    json: async () => ({ 'zz-snapshot-only-model': { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 } }),
  }));

  test('同一 provider 下快照价与兜底价并存:分层落在 totals、providers、models、byPlan 与 daily,既有字段不变', () => {
    const report = buildUsageReport([
      priced('s1', 'codex', 'snap-a', 1_000, 1.5),
      priced('f1', 'codex', 'fam-b', 500, 0.5),
      priced('f2', 'codex', 'fam-b', 300, 0.3),
      priced('u1', 'codex', 'mystery', 200, null),
    ], { ...window, priceSourceOf: classify });
    expect(report.totals).toMatchObject({
      recordCount: 4, totalTokens: 2_000, costFamilyRecords: 2, costFamilyTokens: 800,
      costUnknownRecords: 1, costUnknownTokens: 200,
    });
    expect(report.totals.estimatedCostUsd).toBeCloseTo(2.3, 12);
    expect(report.totals.costFamilyUsd).toBeCloseTo(0.8, 12);
    expect(rowFor(report.providers, 'codex', 'all')).toMatchObject({ totalTokens: 2_000, costFamilyRecords: 2, costFamilyTokens: 800 });
    expect(rowFor(report.models, 'codex', 'snap-a')).toMatchObject({ estimatedCostUsd: 1.5, ...none });
    expect(rowFor(report.models, 'codex', 'fam-b')).toMatchObject({ costFamilyRecords: 2, costFamilyTokens: 800 });
    expect(rowFor(report.models, 'codex', 'fam-b')!.costFamilyUsd).toBeCloseTo(0.8, 12);
    expect(rowFor(report.models, 'codex', 'mystery')).toMatchObject({ estimatedCostUsd: null, ...none, costUnknownRecords: 1 });
    expect(report.byPlan).toHaveLength(1);
    expect(report.byPlan[0]).toMatchObject({ plan: 'codex', costFamilyRecords: 2, costFamilyTokens: 800 });
    expect(report.byPlan[0]!.costFamilyUsd).toBeCloseTo(0.8, 12);
    expect(report.daily[0]).toMatchObject({ costFamilyRecords: 2, costFamilyTokens: 800 });
    // 既有排序不变:美元降序,无价的排最后
    expect(report.models.map((model) => model.model)).toEqual(['snap-a', 'fam-b', 'mystery']);
  });

  test('全部来自快照:三个字段为 0 / null,其余字段与之前一致', () => {
    const report = buildUsageReport([priced('s1', 'codex', 'snap-a', 1_000, 1.5), priced('s2', 'claude', 'snap-c', 2_000, 0.2)], { ...window, priceSourceOf: classify });
    const { costFamilyRecords, costFamilyTokens, costFamilyUsd, costUnknownRecords, costUnknownTokens, ...rest } = report.totals;
    expect([costFamilyRecords, costFamilyTokens, costFamilyUsd]).toEqual([0, 0, null]);
    expect(rest).toEqual({
      recordCount: 2, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0,
      reasoningOutputTokens: 0, totalTokens: 3_000, billableTokens: null, estimatedCostUsd: 1.7,
    });
    for (const row of [...report.providers, ...report.models, ...report.daily]) expect(row).toMatchObject(none);
    expect(report.byPlan.every((row) => row.costFamilyRecords === 0 && row.costFamilyUsd === null)).toBeTrue();
  });

  test('两者都没有的模型带着显式美元:不进任何一层,美元照常进合计', () => {
    const report = buildUsageReport([priced('s1', 'codex', 'snap-a', 1_000, 1.5), priced('o1', 'factory', 'all', 100, 7)], { ...window, priceSourceOf: classify });
    expect(report.totals).toMatchObject({ estimatedCostUsd: 8.5, costFamilyRecords: 0, costFamilyTokens: 0, costFamilyUsd: null, costUnknownRecords: 0 });
  });

  test('默认按模型名与当前价格表重算:与 costFor 同一条回退链(快照 → 家族 → null)', async () => {
    expect((await writeSnapshot()).ok).toBe(true);
    expect(priceSourceFor('zz-snapshot-only-model')).toBe('snapshot');
    expect(priceSourceFor('kimi-k2-fallback')).toBe('family');
    expect(priceSourceFor('mystery-model')).toBeNull();
    const report = buildUsageReport([
      priced('s1', 'codex', 'zz-snapshot-only-model', 1_000, 1.5),
      priced('f1', 'codex', 'kimi-k2-fallback', 500, 0.5),
    ], window);
    expect(report.totals).toMatchObject({ estimatedCostUsd: 2, costFamilyRecords: 1, costFamilyTokens: 500, costFamilyUsd: 0.5 });
  });

  test('与 costFor 一致:scan 出来的记录有成本 ⟺ 价格来源非 null', async () => {
    expect((await writeSnapshot()).ok).toBe(true);
    const root = tempRoot();
    try {
      const usage = { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 1000 };
      writeFileSync(join(root, 'session.jsonl'), jsonl([
        { type: 'assistant', timestamp: `${DAY_FIXED}T10:00:00.000Z`, message: { id: 'm1', model: 'zz-snapshot-only-model', usage } },
        { type: 'assistant', timestamp: `${DAY_FIXED}T10:00:01.000Z`, message: { id: 'm2', model: 'kimi-k2-fallback', usage } },
        { type: 'assistant', timestamp: `${DAY_FIXED}T10:00:02.000Z`, message: { id: 'm3', model: 'mystery-model', usage } },
      ]), 'utf8');
      // 三条消息的时间戳相隔 1–2 s,窗口开到 +10 s
      const byModel = Object.fromEntries(scanClaudeLogs(root, at - 1000, at + 10_000).map((row) => [row.model, row]));
      // 快照价 $1 / $2 → (1000 × 1 + 1000 × 2) / 1e6
      expect(byModel['zz-snapshot-only-model']!.estimatedCostUsd).toBeCloseTo(0.003, 12);
      // 家族兜底价 kimi $0.6 / $2.2 → (1000 × 0.6 + 1000 × 2.2) / 1e6
      expect(byModel['kimi-k2-fallback']!.estimatedCostUsd).toBeCloseTo(0.0028, 12);
      expect(byModel['mystery-model']!.estimatedCostUsd).toBeNull(); // 无价:入库但成本为 null
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
