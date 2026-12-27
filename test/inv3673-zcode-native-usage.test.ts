import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryDb } from '../src/db.ts';
import { collectUsageReport } from '../src/usage.ts';
import { readZcodeNativeUsage, supersededZcodeModelIo, zcodeNativeDbPath } from '../src/zcode-usage.ts';
import type { UsageRecord } from '../src/types.ts';

// zcode 的用量台账原先只读 model-io 日志,而那种日志随会话结束被删,刷新时读不到的调用就此
// 缺失(INV-3673)。zcode 自己的 sqlite 里每次模型请求都有记录:0.15.0 起在 model_usage 表,
// 更早的历史只在 assistant 消息的 tokens 里。本文件锁定「原生库入库、增量续扫、与 model-io
// 两源不重复、L0 只读」。

const DAY = '2026-08-18';
const SINCE = Date.parse(`${DAY}T00:00:00.000Z`);
const UNTIL = Date.parse('2026-08-19T00:00:00.000Z');
const T0 = Date.parse(`${DAY}T10:00:00.000Z`);
const SESSION = 'sess_native';
const MODEL = 'glm-5-test-zcode';
// glm-5 家族价(美元/MTok):输入 0.6、缓存读 0.06、缓存写 0.75、输出 2.2
const price = (input: number, cached: number, write: number, output: number) =>
  (input * 0.6 + cached * 0.06 + write * 0.75 + output * 2.2) / 1e6;

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'planofplan-inv3673-'));
}

interface Tokens {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
}

interface AssistantMessage {
  id: string;
  sessionId?: string;
  created?: number;
  completed?: number | null;
  tokens?: Tokens | null;
  /** semantics.origin:'system' 是时间线事件,不是模型调用。 */
  origin?: string;
  modelId?: string;
}

interface ModelUsageRow {
  id: string;
  sessionId?: string;
  assistantMessageId?: string | null;
  querySource?: string;
  startedAt: number;
  completedAt?: number | null;
  modelId?: string;
  status?: string;
  /** input_tokens 与消息表的 tokens.input 同义:含缓存的 prompt 总量。 */
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

interface ZcodeNativeFixture {
  root: string;
  dbPath: string;
  assistant(message: AssistantMessage): void;
  user(id: string): void;
  usage(row: ModelUsageRow): void;
  /** 模拟 zcode 自己改写它的库(请求完成、数字被改写、会话被清理)。 */
  dbExecute(sql: string, params: unknown[]): void;
  setWalMode(): void;
  close(): void;
}

/** 重新打开已有的夹具库(模拟下一轮刷新时 zcode 已经写过它)。 */
function openZcodeNativeDb(root: string): ZcodeNativeFixture {
  const dbPath = join(root, 'db', 'db.sqlite');
  const db = new Database(dbPath);
  let sequence = (db.query('SELECT COALESCE(MAX(sequence), 0) AS n FROM message').get() as { n: number }).n;
  const insertMessage = (id: string, sessionId: string, created: number, data: unknown) => {
    sequence += 1;
    db.query('INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, sessionId, created, created, JSON.stringify(data), sequence);
  };
  return {
    root,
    dbPath,
    assistant: (message) => insertMessage(message.id, message.sessionId ?? SESSION, message.created ?? T0, {
      role: 'assistant',
      modelId: message.modelId ?? MODEL,
      providerId: 'account:test-plan',
      time: { created: message.created ?? T0, completed: message.completed === undefined ? T0 + 1_000 : message.completed },
      tokens: message.tokens === undefined ? { input: 0, output: 0 } : message.tokens,
      finish: message.tokens ? 'stop' : undefined,
      semantics: message.origin ? { origin: message.origin } : { origin: 'agent_runtime' },
    }),
    user: (id) => insertMessage(id, SESSION, T0 - 500, { role: 'user', time: { created: T0 - 500, completed: T0 - 500 } }),
    usage: (row) => {
      db.query(
        `INSERT INTO model_usage (id, session_id, assistant_message_id, query_source, provider_id, model_id, status,
           started_at, completed_at, input_tokens, output_tokens, reasoning_tokens,
           cache_creation_input_tokens, cache_read_input_tokens)
         VALUES (?, ?, ?, ?, 'account:test-plan', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.id,
        row.sessionId ?? SESSION,
        row.assistantMessageId ?? null,
        row.querySource ?? 'main_turn',
        row.modelId ?? MODEL,
        row.status ?? 'completed',
        row.startedAt,
        row.completedAt === undefined ? row.startedAt + 800 : row.completedAt,
        row.input ?? 0,
        row.output ?? 0,
        row.reasoning ?? 0,
        row.cacheWrite ?? 0,
        row.cacheRead ?? 0,
      );
    },
    dbExecute: (sql, params) => {
      db.query(sql).run(...params as never[]);
    },
    setWalMode: () => {
      db.exec('PRAGMA journal_mode = WAL');
    },
    close: () => db.close(),
  };
}

/** 最小化的 zcode 原生库:表名与列名照原生 schema,只留本项用得到的列。 */
function createZcodeNativeDb(root: string, options: { modelUsage?: boolean } = {}): ZcodeNativeFixture {
  const dir = join(root, 'db');
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, 'db.sqlite');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE session (
    id text primary key, title text, directory text, path text,
    time_created integer, time_updated integer, parent_id text)`);
  db.exec(`CREATE TABLE message (
    id text primary key, session_id text, time_created integer, time_updated integer,
    data text, sequence integer)`);
  db.exec(`CREATE TABLE part (
    id text primary key, message_id text, session_id text, time_created integer,
    time_updated integer, data text, sequence integer)`);
  if (options.modelUsage !== false) {
    db.exec(`CREATE TABLE model_usage (
      id text primary key, session_id text, turn_id text, assistant_message_id text,
      query_source text, provider_id text, model_id text, status text,
      started_at integer, completed_at integer,
      input_tokens integer not null default 0, output_tokens integer not null default 0,
      reasoning_tokens integer not null default 0,
      cache_creation_input_tokens integer not null default 0,
      cache_read_input_tokens integer not null default 0)`);
  }
  db.query('INSERT INTO session (id, time_created, time_updated, parent_id) VALUES (?, ?, ?, NULL)')
    .run(SESSION, T0 - 3_600_000, T0 + 3_600_000);
  db.close();
  return openZcodeNativeDb(root);
}

function optionsFor(root: string) {
  return {
    since: SINCE,
    until: UNTIL,
    includeOfficial: false,
    codexRoot: join(root, 'codex'),
    claudeRoots: [join(root, 'claude')],
    zcodeRoot: root,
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
}

type Store = ReturnType<typeof openMemoryDb>;

function zcodeRows(store: Store): UsageRecord[] {
  return store.getUsageRecords(SINCE, UNTIL).filter((record) => record.provider === 'zcode');
}

function brief(records: UsageRecord[]) {
  return Object.fromEntries(records.map((record) => [record.id, [
    record.timestamp,
    record.sessionId,
    record.inputTokens,
    record.cachedInputTokens,
    record.cacheCreationInputTokens,
    record.outputTokens,
    record.reasoningOutputTokens,
    record.totalTokens,
  ]]));
}

const modelIoRow = (requestId: string, at: number, input: number, cacheRead: number, output: number) => ({
  type: 'model_io',
  requestId,
  sessionId: SESSION,
  completedAt: new Date(at).toISOString(),
  model: { modelId: MODEL },
  response: { usage: { inputTokens: input, cacheReadTokens: cacheRead, outputTokens: output, totalTokens: input + output } },
});

describe('zcode 用量以原生 sqlite 为准 (INV-3673)', () => {
  test('没有 model_usage 表的旧版库:每条带 tokens 的 assistant 消息一行,拆缓存口径与 INV-3629 一致', async () => {
    const root = tempRoot();
    try {
      const fixture = createZcodeNativeDb(root, { modelUsage: false });
      fixture.user('user-1');
      // input 含缓存(1000 里有 900 是缓存读):入库前拆成非缓存输入 + 缓存读。
      fixture.assistant({ id: 'a-1', completed: T0 + 2_000, tokens: { input: 1000, output: 50, reasoning: 5, cache: { read: 900, write: 0 } } });
      fixture.assistant({ id: 'a-2', created: T0 + 10_000, completed: T0 + 11_000, tokens: { input: 200, output: 20, cache: { read: 0, write: 10 } } });
      // 出错的零用量消息、时间线事件(origin=system)都不是要计量的调用。
      fixture.assistant({ id: 'a-error', created: T0 + 20_000, completed: null, tokens: { input: 0, output: 0 } });
      fixture.assistant({ id: 'a-timeline', created: T0 + 30_000, completed: T0 + 30_000, tokens: { input: 9999, output: 99 }, origin: 'system' });
      fixture.assistant({ id: 'a-broken', created: T0 + 40_000, completed: T0 + 40_000, tokens: null });
      fixture.close();

      const store = openMemoryDb();
      await collectUsageReport(store, optionsFor(root));

      const records = zcodeRows(store);
      expect(records.map((record) => record.id)).toEqual(['local:zcode-db:m:a-1', 'local:zcode-db:m:a-2']);
      expect(brief(records)).toEqual({
        'local:zcode-db:m:a-1': [T0 + 2_000, SESSION, 100, 900, 0, 50, 5, 1050],
        'local:zcode-db:m:a-2': [T0 + 11_000, SESSION, 190, 0, 10, 20, 0, 220],
      });
      // 行上带来源:没有 source_file 的本地行会被当成旧 schema 的遗留,触发迁移清理(#165)。
      expect(records.every((record) => record.sourceFile === fixture.dbPath)).toBe(true);
      expect(records.every((record) => record.source === 'local' && record.confidence === 'measured')).toBe(true);
      expect(records[0]?.model).toBe(MODEL);
      expect(records[0]?.estimatedCostUsd).toBeCloseTo(price(100, 900, 0, 50), 12);
      expect(records[1]?.estimatedCostUsd).toBeCloseTo(price(190, 0, 10, 20), 12);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('有 model_usage 表:一次模型请求一行;有消息的按消息认,没消息的(标题/压缩/被丢弃的响应)按请求认', async () => {
    const root = tempRoot();
    try {
      const fixture = createZcodeNativeDb(root);
      // 同一次调用消息表与 model_usage 各有一份:只入一行,数字取 model_usage。
      fixture.assistant({ id: 'a-3', tokens: { input: 1000, output: 40, cache: { read: 700, write: 0 } } });
      fixture.usage({ id: 'mu-3', assistantMessageId: 'a-3', startedAt: T0, completedAt: T0 + 1_200, input: 1000, cacheRead: 700, output: 40 });
      // 标题生成没有 assistant 消息,但确实花了 token。
      // input 同样含缓存(242 里有 192 是缓存读)。
      fixture.usage({ id: 'mu-title', assistantMessageId: null, querySource: 'session_title', startedAt: T0 + 10_000, input: 242, cacheRead: 192, output: 12 });
      // 出错、取消、进行中的请求没有用量。
      fixture.usage({ id: 'mu-error', startedAt: T0 + 20_000, status: 'error', completedAt: T0 + 20_500 });
      fixture.usage({ id: 'mu-cancelled', startedAt: T0 + 21_000, status: 'cancelled', completedAt: T0 + 21_500 });
      fixture.usage({ id: 'mu-running', startedAt: T0 + 22_000, completedAt: null, status: 'running' });
      // model_usage 出现之前的历史:消息表是唯一的记录。
      fixture.assistant({ id: 'a-old', created: T0 - 1_700_000, completed: T0 - 1_699_000, tokens: { input: 500, output: 30, cache: { read: 100, write: 0 } } });
      fixture.close();

      const store = openMemoryDb();
      await collectUsageReport(store, optionsFor(root));

      const records = zcodeRows(store);
      expect([...records].sort((a, b) => a.timestamp - b.timestamp).map((record) => record.id)).toEqual([
        'local:zcode-db:m:a-old',
        'local:zcode-db:m:a-3',
        'local:zcode-db:u:mu-title',
      ]);
      expect(brief(records)).toEqual({
        'local:zcode-db:m:a-3': [T0 + 1_200, SESSION, 300, 700, 0, 40, 0, 1040],
        'local:zcode-db:u:mu-title': [T0 + 10_800, SESSION, 50, 192, 0, 12, 0, 254],
        'local:zcode-db:m:a-old': [T0 - 1_699_000, SESSION, 400, 100, 0, 30, 0, 530],
      });
      expect(records.find((record) => record.id === 'local:zcode-db:u:mu-title')?.estimatedCostUsd)
        .toBeCloseTo(price(50, 192, 0, 12), 12);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('model_usage.input_tokens 与消息表一样含缓存:入库前拆成非缓存输入 + 缓存读,缓存不按输入价再计一遍', async () => {
    const root = tempRoot();
    try {
      // 2026-12 本机实测:5,631 行 model-io 记录按「同会话 + 同缓存 + 同输出」对到 model_usage 行,
      // input 全部等于 model-io 的 input + cached。把 input_tokens 当成"不含缓存"会把缓存算两遍。
      const fixture = createZcodeNativeDb(root);
      fixture.usage({ id: 'mu-only', assistantMessageId: null, querySource: 'compact', startedAt: T0, input: 1_000, cacheRead: 900, cacheWrite: 50, output: 50, reasoning: 5 });
      fixture.close();

      const store = openMemoryDb();
      await collectUsageReport(store, optionsFor(root));

      const [record] = zcodeRows(store);
      expect(brief([record!])).toEqual({
        'local:zcode-db:u:mu-only': [T0 + 800, SESSION, 50, 900, 50, 50, 5, 1050],
      });
      expect(record?.estimatedCostUsd).toBeCloseTo(price(50, 900, 50, 50), 12);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('重复刷新不重复、不丢行;新调用增量入库,进行中的请求完成后补上,被改写的行就地更新', async () => {
    const root = tempRoot();
    try {
      const fixture = createZcodeNativeDb(root);
      fixture.assistant({ id: 'a-1', tokens: { input: 1000, output: 50, cache: { read: 900, write: 0 } } });
      fixture.usage({ id: 'mu-1', assistantMessageId: 'a-1', startedAt: T0, input: 1000, cacheRead: 900, output: 50 });
      fixture.usage({ id: 'mu-running', startedAt: T0 + 5_000, completedAt: null, status: 'running' });
      fixture.close();

      const store = openMemoryDb();
      await collectUsageReport(store, optionsFor(root));
      expect(zcodeRows(store).map((record) => record.id)).toEqual(['local:zcode-db:m:a-1']);

      // 没有变化:再来一轮还是这些行。
      await collectUsageReport(store, optionsFor(root));
      expect(zcodeRows(store).map((record) => record.id)).toEqual(['local:zcode-db:m:a-1']);

      const again = openZcodeNativeDb(root);
      // 进行中的请求完成了;新来了一次没有消息的请求;历史里补了一条消息。
      again.dbExecute(
        "UPDATE model_usage SET status = 'completed', completed_at = ?, input_tokens = 100, cache_read_input_tokens = 60, output_tokens = 7 WHERE id = 'mu-running'",
        [T0 + 9_000],
      );
      again.usage({ id: 'mu-new', assistantMessageId: null, querySource: 'compact', startedAt: T0 + 60_000, input: 10_000, cacheRead: 8_000, output: 100 });
      again.close();

      await collectUsageReport(store, optionsFor(root));
      let records = zcodeRows(store);
      expect(records.map((record) => record.id)).toEqual([
        'local:zcode-db:m:a-1',
        'local:zcode-db:u:mu-running',
        'local:zcode-db:u:mu-new',
      ]);
      expect(brief(records)['local:zcode-db:u:mu-running']).toEqual([T0 + 9_000, SESSION, 40, 60, 0, 7, 0, 107]);
      expect(brief(records)['local:zcode-db:u:mu-new']).toEqual([T0 + 60_800, SESSION, 2_000, 8_000, 0, 100, 0, 10_100]);

      // 原生库里一次请求的数字被改写(重试后的终值):行就地更新,不多出一行。
      const edited = openZcodeNativeDb(root);
      edited.dbExecute("UPDATE model_usage SET output_tokens = 55 WHERE id = 'mu-1'", []);
      edited.close();
      await collectUsageReport(store, optionsFor(root));
      records = zcodeRows(store);
      expect(records).toHaveLength(3);
      expect(brief(records)['local:zcode-db:m:a-1']).toEqual([T0 + 800, SESSION, 100, 900, 0, 55, 0, 1055]);
      // 原生库里被删掉的行不跟着删:台账是它唯一的记录(INV-3630 的同一取舍)。
      const pruned = openZcodeNativeDb(root);
      pruned.dbExecute("DELETE FROM model_usage WHERE id = 'mu-new'", []);
      pruned.close();
      await collectUsageReport(store, optionsFor(root));
      expect(zcodeRows(store)).toHaveLength(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('续扫只写有变化的行:窗口里重读到的旧行原样不动,没有新东西时一行都不写', async () => {
    const root = tempRoot();
    try {
      const fixture = createZcodeNativeDb(root);
      fixture.assistant({ id: 'a-1', tokens: { input: 1000, output: 50, cache: { read: 900, write: 0 } } });
      fixture.usage({ id: 'mu-1', assistantMessageId: 'a-1', startedAt: T0, input: 1000, cacheRead: 900, output: 50 });
      fixture.close();

      const store = openMemoryDb();
      await collectUsageReport(store, optionsFor(root));
      const updatedAt = () => Object.fromEntries(
        (store.db.query('SELECT id, updated_at FROM usage_records').all() as Array<{ id: string; updated_at: number }>).map((row) => [row.id, row.updated_at]),
      );
      const first = updatedAt();

      // 没有变化:续扫窗口把这一行重读了一遍,但不重写。
      await collectUsageReport(store, optionsFor(root));
      expect(updatedAt()).toEqual(first);

      // 新来一次调用:只有它是新写的。
      const later = openZcodeNativeDb(root);
      later.usage({ id: 'mu-2', assistantMessageId: null, querySource: 'session_title', startedAt: T0 + 120_000, input: 500, cacheRead: 100, output: 20 });
      later.close();
      await collectUsageReport(store, optionsFor(root));
      expect(updatedAt()).toEqual({
        'local:zcode-db:m:a-1': first['local:zcode-db:m:a-1'],
        'local:zcode-db:u:mu-2': expect.any(Number),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('旧版库(没有 model_usage 表)也按新消息增量续扫;还在生成中的消息完成后补上', async () => {
    const root = tempRoot();
    try {
      const fixture = createZcodeNativeDb(root, { modelUsage: false });
      fixture.assistant({ id: 'a-1', tokens: { input: 1000, output: 50, cache: { read: 900, write: 0 } } });
      // 写入时还没有用量(进行中)。
      fixture.assistant({ id: 'a-inflight', created: T0 + 5_000, completed: null, tokens: { input: 0, output: 0 } });
      fixture.close();

      const store = openMemoryDb();
      await collectUsageReport(store, optionsFor(root));
      expect(zcodeRows(store).map((record) => record.id)).toEqual(['local:zcode-db:m:a-1']);

      const later = openZcodeNativeDb(root);
      later.dbExecute(
        "UPDATE message SET time_updated = ?, data = json_set(data, '$.time.completed', ?, '$.tokens', json('{\"input\":300,\"output\":9}')) WHERE id = 'a-inflight'",
        [T0 + 9_000, T0 + 9_000],
      );
      later.assistant({ id: 'a-2', created: T0 + 30_000, completed: T0 + 30_500, tokens: { input: 100, output: 1, cache: { read: 0, write: 0 } } });
      later.close();

      await collectUsageReport(store, optionsFor(root));
      expect(Object.keys(brief(zcodeRows(store))).sort()).toEqual([
        'local:zcode-db:m:a-1',
        'local:zcode-db:m:a-2',
        'local:zcode-db:m:a-inflight',
      ]);
      expect(brief(zcodeRows(store))['local:zcode-db:m:a-inflight']).toEqual([T0 + 9_000, SESSION, 300, 0, 0, 9, 0, 309]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('两源去重:同一次调用 model-io 与原生库各记一份时只留原生那一行;只有 model-io 有的调用照常入库', async () => {
    const root = tempRoot();
    try {
      // 调用 X:原生库与 model-io 日志各有一份(完成时刻差 1 秒)。
      // 调用 Y:只有 model-io 日志有(原生库不记的辅助请求)。
      // 调用 Z:只有原生库有。
      const fixture = createZcodeNativeDb(root);
      fixture.assistant({ id: 'a-x', completed: T0, tokens: { input: 1000, output: 50, cache: { read: 900, write: 0 } } });
      fixture.usage({ id: 'mu-x', assistantMessageId: 'a-x', startedAt: T0 - 800, completedAt: T0, input: 1000, cacheRead: 900, output: 50 });
      fixture.assistant({ id: 'a-z', created: T0 + 120_000, completed: T0 + 120_000, tokens: { input: 300, output: 10, cache: { read: 0, write: 0 } } });
      fixture.close();
      const log = join(root, `model-io-${SESSION}.jsonl`);
      const lines = [
        modelIoRow('request-x', T0 + 1_000, 1000, 900, 50),
        modelIoRow('request-y', T0 + 60_000, 500, 100, 20),
      ];
      writeFileSync(log, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');

      const store = openMemoryDb();
      await collectUsageReport(store, optionsFor(root));

      const records = zcodeRows(store);
      expect(records.map((record) => record.id)).toEqual([
        'local:zcode-db:m:a-x',
        `local:zcode:${log}:request-y`,
        'local:zcode-db:m:a-z',
      ]);
      const tokens = (list: UsageRecord[]) => list.reduce((sum, record) => sum + record.totalTokens, 0);
      // X + Y + Z 各算一次。
      expect(tokens(records)).toBe(1050 + 520 + 310);
      expect(records.find((record) => record.id === 'local:zcode-db:m:a-x')?.sourceFile).toBe(fixture.dbPath);

      // 再刷一轮:日志没变,不会把 X 的 model-io 行加回来。
      await collectUsageReport(store, optionsFor(root));
      expect(zcodeRows(store)).toHaveLength(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('两源去重与发现的先后无关:model-io 先入库、原生库后来才有,那一行被原生行取代', async () => {
    const root = tempRoot();
    try {
      const log = join(root, `model-io-${SESSION}.jsonl`);
      writeFileSync(log, [modelIoRow('request-x', T0 + 1_000, 1000, 900, 50), modelIoRow('request-y', T0 + 60_000, 500, 100, 20)]
        .map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');

      const store = openMemoryDb();
      // 第一轮:原生库还不存在(旧版 zcode,或库被挪走),只有 model-io。
      await collectUsageReport(store, optionsFor(root));
      expect(zcodeRows(store).map((record) => record.id.split(':').pop())).toEqual(['request-x', 'request-y']);

      const fixture = createZcodeNativeDb(root);
      fixture.assistant({ id: 'a-x', completed: T0, tokens: { input: 1000, output: 50, cache: { read: 900, write: 0 } } });
      fixture.usage({ id: 'mu-x', assistantMessageId: 'a-x', startedAt: T0 - 800, completedAt: T0, input: 1000, cacheRead: 900, output: 50 });
      fixture.close();

      // 第二轮:原生库出现了。X 只留原生行,Y 是 model-io 独有的,保留。
      await collectUsageReport(store, optionsFor(root));
      const records = zcodeRows(store);
      expect(records.map((record) => record.id)).toEqual([
        'local:zcode-db:m:a-x',
        `local:zcode:${log}:request-y`,
      ]);
      expect(records.reduce((sum, record) => sum + record.totalTokens, 0)).toBe(1050 + 520);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('两源去重与发现的先后无关:原生行先入库、model-io 日志后来才被扫到,那条记录被丢弃', async () => {
    const root = tempRoot();
    try {
      const fixture = createZcodeNativeDb(root);
      fixture.assistant({ id: 'a-x', completed: T0, tokens: { input: 1000, output: 50, cache: { read: 900, write: 0 } } });
      fixture.usage({ id: 'mu-x', assistantMessageId: 'a-x', startedAt: T0 - 800, completedAt: T0, input: 1000, cacheRead: 900, output: 50 });
      fixture.close();

      const store = openMemoryDb();
      await collectUsageReport(store, optionsFor(root));
      expect(zcodeRows(store).map((record) => record.id)).toEqual(['local:zcode-db:m:a-x']);

      const log = join(root, `model-io-${SESSION}.jsonl`);
      writeFileSync(log, [
        modelIoRow('request-x', T0 + 1_000, 1000, 900, 50),
        modelIoRow('request-y', T0 + 60_000, 500, 100, 20),
        // 出错的请求:model-io 记了零用量,原生库不记,照旧保留。
        modelIoRow('request-error', T0 + 61_000, 0, 0, 0),
      ].map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');

      await collectUsageReport(store, optionsFor(root));
      const records = zcodeRows(store);
      expect(records.map((record) => record.id)).toEqual([
        'local:zcode-db:m:a-x',
        `local:zcode:${log}:request-y`,
        `local:zcode:${log}:request-error`,
      ]);
      expect(records.reduce((sum, record) => sum + record.totalTokens, 0)).toBe(1050 + 520);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('原生库读不到(不是 sqlite / 被锁)时静默跳过,其它 provider 照常入库且数字不变', async () => {
    const root = tempRoot();
    try {
      mkdirSync(join(root, 'db'), { recursive: true });
      writeFileSync(join(root, 'db', 'db.sqlite'), 'this is not a sqlite database at all\n', 'utf8');
      const claudeRoot = join(root, 'claude');
      mkdirSync(claudeRoot, { recursive: true });
      writeFileSync(join(claudeRoot, 'project.jsonl'), `${JSON.stringify({
        type: 'assistant',
        timestamp: `${DAY}T10:00:00.000Z`,
        requestId: 'claude-1',
        message: { id: 'msg_1', model: 'claude-sonnet-4-20250514', usage: { input_tokens: 10, output_tokens: 2 } },
      })}\n`, 'utf8');

      const store = openMemoryDb();
      await collectUsageReport(store, { ...optionsFor(root), claudeRoots: [claudeRoot] });
      const before = brief(store.getUsageRecords(SINCE, UNTIL));
      expect(Object.keys(before)).toEqual(['local:claude:msg_1:claude-1']);
      expect(zcodeRows(store)).toEqual([]);

      await collectUsageReport(store, { ...optionsFor(root), claudeRoots: [claudeRoot] });
      expect(brief(store.getUsageRecords(SINCE, UNTIL))).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('全量重扫(clearLocalUsageRecords)之后原生行回得来', async () => {
    const root = tempRoot();
    try {
      const fixture = createZcodeNativeDb(root);
      fixture.assistant({ id: 'a-1', tokens: { input: 1000, output: 50, cache: { read: 900, write: 0 } } });
      fixture.usage({ id: 'mu-1', assistantMessageId: 'a-1', startedAt: T0, input: 1000, cacheRead: 900, output: 50 });
      fixture.close();

      const store = openMemoryDb();
      await collectUsageReport(store, optionsFor(root));
      expect(zcodeRows(store)).toHaveLength(1);
      store.clearLocalUsageRecords();
      expect(zcodeRows(store)).toHaveLength(0);
      await collectUsageReport(store, optionsFor(root));
      expect(zcodeRows(store).map((record) => record.id)).toEqual(['local:zcode-db:m:a-1']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('L0 只读:ZCode 在运行时(WAL 库带 -wal/-shm)读取前后字节不变,也不多出文件', async () => {
    const root = tempRoot();
    // 写连接保持打开:zcode 运行时就是这幅样子。
    const fixture = createZcodeNativeDb(root);
    try {
      // -wal / -shm 在 WAL 模式下的第一次写入时才出现。
      fixture.setWalMode();
      fixture.assistant({ id: 'a-1', tokens: { input: 1000, output: 50, cache: { read: 900, write: 0 } } });
      fixture.usage({ id: 'mu-1', assistantMessageId: 'a-1', startedAt: T0, input: 1000, cacheRead: 900, output: 50 });
      const dir = join(root, 'db');
      const listing = readdirSync(dir).sort();
      expect(listing).toEqual(['db.sqlite', 'db.sqlite-shm', 'db.sqlite-wal']);
      // -shm 是读写双方共用的共享内存索引,读者也会更新里面的读标记;它不是数据。
      const digest = (name: string) => createHash('sha256').update(readFileSync(join(dir, name))).digest('hex');
      const before = [digest('db.sqlite'), digest('db.sqlite-wal')];

      const store = openMemoryDb();
      await collectUsageReport(store, optionsFor(root));
      await collectUsageReport(store, optionsFor(root));
      expect(zcodeRows(store).map((record) => record.id)).toEqual(['local:zcode-db:m:a-1']);

      expect([digest('db.sqlite'), digest('db.sqlite-wal')]).toEqual(before);
      expect(readdirSync(dir).sort()).toEqual(listing);
    } finally {
      fixture.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('L0 只读:ZCode 退出的库(干净关闭的 WAL 库,-wal/-shm 不在)只读连接打不开,这一轮跳过且不留痕迹;它再运行时补上', async () => {
    const root = tempRoot();
    try {
      const fixture = createZcodeNativeDb(root);
      fixture.assistant({ id: 'a-1', tokens: { input: 1000, output: 50, cache: { read: 900, write: 0 } } });
      fixture.usage({ id: 'mu-1', assistantMessageId: 'a-1', startedAt: T0, input: 1000, cacheRead: 900, output: 50 });
      fixture.setWalMode();
      fixture.close();
      const dir = join(root, 'db');
      expect(readdirSync(dir)).toEqual(['db.sqlite']);
      const before = createHash('sha256').update(readFileSync(fixture.dbPath)).digest('hex');

      // 不以读写方式打开去"凑"出 -shm:读写的连接在关闭时可能把 WAL 检查点写回主库,那是改 L0。
      expect(readZcodeNativeUsage(fixture.dbPath, null)).toBeNull();
      const store = openMemoryDb();
      await collectUsageReport(store, optionsFor(root));
      expect(zcodeRows(store)).toEqual([]);
      expect(readdirSync(dir)).toEqual(['db.sqlite']);
      expect(createHash('sha256').update(readFileSync(fixture.dbPath)).digest('hex')).toBe(before);

      // zcode 再次运行:写连接把 -wal/-shm 带回来,游标没动过,全量照常读到。
      const running = openZcodeNativeDb(root);
      try {
        await collectUsageReport(store, optionsFor(root));
        expect(zcodeRows(store).map((record) => record.id)).toEqual(['local:zcode-db:m:a-1']);
      } finally {
        running.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('zcodeNativeDbPath 认 <root>/db/db.sqlite 与 <root>/db.sqlite,都不在时为 null', () => {
    const root = tempRoot();
    try {
      expect(zcodeNativeDbPath(root)).toBeNull();
      mkdirSync(join(root, 'db'), { recursive: true });
      writeFileSync(join(root, 'db', 'db.sqlite'), '', 'utf8');
      expect(zcodeNativeDbPath(root)).toBe(join(root, 'db', 'db.sqlite'));
      rmSync(join(root, 'db', 'db.sqlite'));
      expect(zcodeNativeDbPath(root)).toBeNull();
      writeFileSync(join(root, 'db.sqlite'), '', 'utf8');
      expect(zcodeNativeDbPath(root)).toBe(join(root, 'db.sqlite'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('model-io 行被原生行取代的判定 (INV-3673)', () => {
  const row = (
    id: string,
    timestamp: number,
    tokens: [input: number, cached: number, write: number, output: number],
    sessionId: string | null = SESSION,
  ) => ({ id, sessionId, timestamp, inputTokens: tokens[0], cachedInputTokens: tokens[1], cacheCreationInputTokens: tokens[2], outputTokens: tokens[3] });

  test('同一会话里含缓存输入与输出都相同、完成时刻相近的行是同一次调用;多对多按时刻就近配对', () => {
    const native = [
      row('n-1', T0, [100, 900, 0, 50]),
      row('n-2', T0 + 30_000, [100, 900, 0, 50]),
      row('n-3', T0 + 90_000, [7, 3, 0, 9]),
    ];
    const modelIo = [
      row('m-1', T0 + 1_000, [100, 900, 0, 50]),
      row('m-2', T0 + 31_000, [100, 900, 0, 50]),
      row('m-3', T0 + 61_000, [100, 900, 0, 50]),
      row('m-4', T0 + 95_000, [7, 3, 0, 9]),
      // 输出不同、会话不同、没有会话、零用量:都不是同一次调用。
      row('m-5', T0 + 1_000, [100, 900, 0, 51]),
      row('m-6', T0 + 1_000, [100, 900, 0, 50], 'sess_other'),
      row('m-7', T0 + 1_000, [100, 900, 0, 50], null),
      row('m-8', T0 + 1_000, [0, 0, 0, 0]),
    ];
    expect(supersededZcodeModelIo(native, modelIo).map((row) => row.id).sort()).toEqual(['m-1', 'm-2', 'm-4']);
    // 反过来用:已入库的原生行 vs 新扫到的 model-io 记录。
    expect(supersededZcodeModelIo(native, modelIo.slice(0, 2)).map((row) => row.id).sort()).toEqual(['m-1', 'm-2']);
  });

  test('完成时刻差得太多的不算同一次调用(实测真匹配都在 1 小时内)', () => {
    const near = row('m-near', T0 + 3_500_000, [100, 900, 0, 50]);
    const far = row('m-far', T0 + 3_700_000, [100, 900, 0, 50]);
    expect(supersededZcodeModelIo([row('n-1', T0, [100, 900, 0, 50])], [near, far]).map((r) => r.id)).toEqual(['m-near']);
    // 一条原生行只取代一条 model-io 行。
    expect(supersededZcodeModelIo([row('n-1', T0, [100, 900, 0, 50])], [row('a', T0 + 1_000, [100, 900, 0, 50]), row('b', T0 + 2_000, [100, 900, 0, 50])]).map((r) => r.id)).toEqual(['a']);
  });
});
