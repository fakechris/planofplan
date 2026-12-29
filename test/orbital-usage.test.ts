import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryDb } from '../src/db.ts';
import { collectUsageReport, parseOrbitalLedgerCursor, scanOrbitalLedgerFile, usagePlanFor } from '../src/usage.ts';
import { createServer } from '../src/server.ts';

// INV-3948:Orbital 的 token 台账 `{workspace}/orbital/ledger/usage.jsonl` 进 usage_records。
// 行格式按 Orbital 钉定提交 bc206f7a 的源码事实构造(agent_os/budget/ledger.py:104-117
// 的 to_record、:194 的 ISO8601 UTC 时间戳、:81-99 normalize.py 的四段不相交 token)。

const SESSION_UUID = '3f1c9a2e-7b4d-4c1e-9a11-aaaaaaaaaaaa';

function ledgerRow(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ts: '2026-12-20T10:00:00.123456+00:00',
    session_id: SESSION_UUID,
    source: 'management',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5-20250929',
    uncached_input: 1200,
    cache_read: 8000,
    cache_write: 600,
    output: 350,
    ...overrides,
  });
}

/** 子 Agent 行:Orbital 转述的上游 provider、带「原样记录、从不重算」的 reported_cost。 */
const SUBAGENT_ROW = ledgerRow({
  ts: '2026-12-20T10:05:00+00:00',
  session_id: 'sdk-session-77',
  source: 'subagent:claude-code',
  model: 'quokka-parse-v1',
  uncached_input: 50,
  cache_read: 0,
  cache_write: 0,
  output: 20,
  reported_cost: 0.0123,
  reported_cost_currency: 'USD',
});
const CODEX_ROW = ledgerRow({
  ts: '2026-12-21T08:00:00+00:00',
  session_id: 'thread-abc',
  source: 'subagent:codex',
  provider: 'openai',
  model: 'gpt-5-codex',
  uncached_input: 900,
  cache_read: 4100,
  cache_write: 0,
  output: 120,
});

let root: string;
let ws: string;
let ledger: string;

function isolatedOptions(extra: Record<string, unknown> = {}) {
  const none = join(root, 'none');
  return {
    since: 0,
    until: Date.now() + 60_000,
    includeOfficial: false,
    codexRoot: none,
    claudeRoots: [none],
    zcodeRoot: none,
    kimiRoot: none,
    grokRoot: none,
    dshRoot: none,
    droidRoot: none,
    antigravityRoot: none,
    opencodeRoot: none,
    ampRoot: none,
    workbuddyRoot: none,
    doubaoRoot: none,
    minimaxCodeRoot: none,
    devinRoot: none,
    // 只认 fixture 根;关掉注册表,测试不去读 ~/.orbital/projects.json
    orbitalRoots: [root],
    orbitalDataDir: null,
    ...extra,
  };
}

/** 目录快照:相对路径 → 类型 / 大小 / mtime / 内容摘要。只读断言用。 */
function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name);
      const rel = full.slice(dir.length);
      if (entry.isDirectory()) {
        out[rel] = `dir:${statSync(full).mtimeMs}`;
        visit(full);
      } else {
        const st = statSync(full);
        out[rel] = `file:${st.size}:${st.mtimeMs}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`;
      }
    }
  };
  visit(dir);
  return out;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'pop-orbital-usage-'));
  ws = join(root, 'ws-a');
  mkdirSync(join(ws, 'orbital', 'ledger'), { recursive: true });
  mkdirSync(join(ws, 'orbital', 'sessions'), { recursive: true });
  ledger = join(ws, 'orbital', 'ledger', 'usage.jsonl');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('台账行 → usage_records(INV-3948)', () => {
  test('四段 token 原样入库、provider 记为 orbital、带 model 与 session_id;稳定 id = 文件 + 行号', async () => {
    writeFileSync(ledger, [ledgerRow(), SUBAGENT_ROW, CODEX_ROW].map((line) => `${line}\n`).join(''));
    const store = openMemoryDb();
    try {
      const report = await collectUsageReport(store, isolatedOptions());
      const rows = store.getUsageRecords(0, Date.now() + 60_000).filter((row) => row.provider === 'orbital');
      expect(rows).toHaveLength(3);
      const [management, subagent, codex] = rows;
      expect(management).toMatchObject({
        id: `local:orbital:${ledger}:1`,
        provider: 'orbital',
        model: 'claude-sonnet-4-5-20250929',
        sessionId: SESSION_UUID,
        project: ws,
        sourceFile: ledger,
        inputTokens: 1200,
        cachedInputTokens: 8000,
        cacheCreationInputTokens: 600,
        outputTokens: 350,
        reasoningOutputTokens: 0,
        totalTokens: 10150,
        source: 'local',
        confidence: 'measured',
      });
      // 微秒 ISO 时间戳可解析;day 用本地时区分桶
      expect(management!.timestamp).toBe(Date.parse('2026-12-20T10:00:00.123Z'));
      const local = new Date(management!.timestamp);
      expect(management!.day).toBe(`${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`);
      expect(subagent).toMatchObject({
        id: `local:orbital:${ledger}:2`,
        model: 'quokka-parse-v1',
        sessionId: 'sdk-session-77',
        inputTokens: 50,
        outputTokens: 20,
        totalTokens: 70,
      });
      expect(codex).toMatchObject({
        id: `local:orbital:${ledger}:3`,
        model: 'gpt-5-codex',
        sessionId: 'thread-abc',
        inputTokens: 900,
        cachedInputTokens: 4100,
        totalTokens: 5120,
      });
      // 报表按 provider 聚合;四段合计与对台账直接求和一致
      const orbital = report.providers.find((entry) => entry.provider === 'orbital');
      expect(orbital?.recordCount).toBe(3);
      expect(orbital?.totalTokens).toBe(10150 + 70 + 5120);
      expect(orbital?.inputTokens).toBe(1200 + 50 + 900);
      expect(orbital?.cachedInputTokens).toBe(8000 + 0 + 4100);
      expect(orbital?.cacheCreationInputTokens).toBe(600);
      expect(orbital?.outputTokens).toBe(350 + 20 + 120);
      expect(report.totals.totalTokens).toBe(10150 + 70 + 5120);
    } finally { store.close(); }
  });

  test('美元只是派生视图:价格表有的模型按价格表算,没有的显示 Unknown;台账里的 reported_cost 不入库', async () => {
    const store = openMemoryDb();
    try {
      const report = await collectUsageReport(store, isolatedOptions());
      const rows = store.getUsageRecords(0, Date.now() + 60_000).filter((row) => row.provider === 'orbital');
      const subagent = rows.find((row) => row.model === 'quokka-parse-v1')!;
      // Orbital 原样记录的 0.0123 USD 不能当成我们的成本:价格表没有这个模型 → Unknown
      expect(subagent.estimatedCostUsd).toBeNull();
      const management = rows.find((row) => row.model === 'claude-sonnet-4-5-20250929')!;
      expect(management.estimatedCostUsd).not.toBeNull();
      expect(management.estimatedCostUsd).not.toBe(0.0123);
      const unknownModel = report.models.find((entry) => entry.provider === 'orbital' && entry.model === 'quokka-parse-v1');
      expect(unknownModel?.estimatedCostUsd).toBeNull();
      expect(unknownModel?.totalTokens).toBe(70);
      // Orbital 是多家 provider 的编排壳:台账里看不出订阅还是 API key,不归入任何 plan
      expect(usagePlanFor('orbital', 'kimi-k2.5')).toBeNull();
      expect(usagePlanFor('orbital', 'gpt-5-codex')).toBeNull();
      expect(report.byPlan).toEqual([]);
    } finally { store.close(); }
  });

  test('usage API 出现 provider=orbital 的条目', async () => {
    const store = openMemoryDb();
    try {
      await collectUsageReport(store, isolatedOptions());
      const response = await createServer(store, {} as never, { port: 9291, plans: [] })
        .request('http://localhost/api/usage?days=3650&official=0');
      expect(response.status).toBe(200);
      const body = await response.json() as {
        recordCount: number;
        providers: Array<{ provider: string; recordCount: number; totalTokens: number }>;
        models: Array<{ provider: string; model: string; estimatedCostUsd: number | null }>;
      };
      expect(body.providers.find((entry) => entry.provider === 'orbital')).toMatchObject({ recordCount: 3, totalTokens: 10150 + 70 + 5120 });
      expect(body.models.find((entry) => entry.provider === 'orbital' && entry.model === 'quokka-parse-v1')?.estimatedCostUsd).toBeNull();
      expect(body.recordCount).toBe(3);
    } finally { store.close(); }
  });

  test('会话目录里的 Orbital 会话拿到 token 合计(台账 session_id 与会话 session_uuid 相同)', async () => {
    writeFileSync(
      join(ws, 'orbital', 'sessions', `${SESSION_UUID}.jsonl`),
      [
        { role: 'meta', event: 'session_start', session_id: SESSION_UUID, session_uuid: SESSION_UUID, origin: 'cli', provider: 'anthropic', model: 'claude-sonnet-4-5-20250929', sdk: 'claude-code', timestamp: '2026-12-20T09:59:00+00:00' },
        { role: 'user', content: 'ship the ledger ingestion', timestamp: '2026-12-20T10:00:00+00:00' },
      ].map((line) => JSON.stringify(line)).join('\n') + '\n',
    );
    const store = openMemoryDb();
    try {
      await collectUsageReport(store, isolatedOptions());
      const row = store.listSessionRows().find((item) => item.id === `orbital:${SESSION_UUID}`);
      expect(row).toBeDefined();
      expect(row).toMatchObject({ inputTokens: 1200, outputTokens: 350, totalTokens: 10150 });
    } finally { store.close(); }
  });
});

describe('字节水位续扫与稳定 id', () => {
  test('重复刷新不重复、不丢行;追加后只读新增字节,行号接着数', async () => {
    writeFileSync(ledger, [ledgerRow(), SUBAGENT_ROW].map((line) => `${line}\n`).join(''));
    const store = openMemoryDb();
    try {
      await collectUsageReport(store, isolatedOptions());
      const first = store.getUsageRecords(0, Date.now() + 60_000).map((row) => row.id).sort();
      expect(first).toHaveLength(2);
      const scan = store.getUsageScanFiles('orbital');
      expect(scan).toHaveLength(1);
      expect(scan[0]).toMatchObject({ path: ledger, provider: 'orbital', parsedBytes: statSync(ledger).size });
      const cursor = parseOrbitalLedgerCursor(scan[0]!.cursorJson);
      expect(cursor).toEqual({ v: 1, lines: 2, skipped: 0 });

      // 文件没变:再刷一次,一行不多一行不少
      await collectUsageReport(store, isolatedOptions());
      expect(store.getUsageRecords(0, Date.now() + 60_000).map((row) => row.id).sort()).toEqual(first);

      // 追加两行(一好一坏):直接调扫描器证明只读了新增字节,行号从水位接着数
      const appended = `${CODEX_ROW}\nnot json at all\n`;
      const before = statSync(ledger).size;
      appendFileSync(ledger, appended);
      const resumed = scanOrbitalLedgerFile(ledger, { resume: { parsedBytes: before, cursor: cursor! } });
      expect(resumed.readBytes).toBe(Buffer.byteLength(appended));
      expect(resumed.parsedBytes).toBe(before + Buffer.byteLength(appended));
      expect(resumed.skipped).toBe(1);
      expect(resumed.lines).toBe(4);
      expect(resumed.records.map((row) => [row.id, row.totalTokens])).toEqual([[`local:orbital:${ledger}:3`, 5120]]);

      await collectUsageReport(store, isolatedOptions());
      const after = store.getUsageRecords(0, Date.now() + 60_000).map((row) => row.id).sort();
      expect(after).toEqual([...first, `local:orbital:${ledger}:3`].sort());
      const next = parseOrbitalLedgerCursor(store.getUsageScanFiles('orbital')[0]!.cursorJson);
      expect(next).toEqual({ v: 1, lines: 4, skipped: 1 });
    } finally { store.close(); }
  });

  test('坏行(非 JSON / 非对象 / 字段缺失 / 坏类型 / 坏时间戳)跳过并计数,不阻塞扫描', () => {
    const file = join(root, 'bad.jsonl');
    writeFileSync(file, [
      ledgerRow(),
      'not json',
      '42',
      '"a string"',
      JSON.stringify({ ts: '2026-12-20T10:00:00+00:00', uncached_input: 1, cache_read: 2, cache_write: 3 }), // 缺 output
      ledgerRow({ uncached_input: '1200' }), // 坏类型
      ledgerRow({ output: -5 }), // 负数不是 token 数
      ledgerRow({ ts: 'yesterday' }), // 坏时间戳
      ledgerRow({ ts: 1766224800000, model: '', session_id: 7 }), // 缺省项:数值时间戳可读,model 缺省为 unknown,坏 session_id 记 null
      ledgerRow({ uncached_input: 0, cache_read: 0, cache_write: 0, output: 0 }), // 全零行也是台账里的一行
      '',
    ].join('\n') + '\n');
    const result = scanOrbitalLedgerFile(file, { project: ws });
    // 第 2–8 行坏、第 11 行是文件尾的空行:共跳过 8 行,计 11 行
    expect(result.skipped).toBe(8);
    expect(result.lines).toBe(11);
    expect(result.records.map((row) => [row.id.slice(`local:orbital:${file}:`.length), row.model, row.sessionId, row.totalTokens])).toEqual([
      ['1', 'claude-sonnet-4-5-20250929', SESSION_UUID, 10150],
      ['9', 'unknown', null, 10150],
      ['10', 'claude-sonnet-4-5-20250929', SESSION_UUID, 0],
    ]);
    expect(result.records[1]!.timestamp).toBe(1766224800000);
    // 尾部没写完的半行留在水位后面,下一次续扫再读
    const partial = join(root, 'partial.jsonl');
    writeFileSync(partial, `${ledgerRow()}\n${ledgerRow().slice(0, 40)}`);
    const tail = scanOrbitalLedgerFile(partial, { project: ws });
    expect(tail.records).toHaveLength(1);
    expect(tail.parsedBytes).toBe(Buffer.byteLength(`${ledgerRow()}\n`));
  });

  test('文件被改短(不是 append-only 了):整体重扫,旧行不残留', async () => {
    writeFileSync(ledger, [ledgerRow(), SUBAGENT_ROW, CODEX_ROW].map((line) => `${line}\n`).join(''));
    const store = openMemoryDb();
    try {
      await collectUsageReport(store, isolatedOptions());
      expect(store.getUsageScanFiles('orbital')[0]!.parsedBytes).toBe(statSync(ledger).size);
      // 用只剩一行的小文件覆盖:大小低于水位 → 走整体重扫
      writeFileSync(ledger, `${CODEX_ROW}\n`);
      await collectUsageReport(store, isolatedOptions());
      const rows = store.getUsageRecords(0, Date.now() + 60_000).filter((row) => row.provider === 'orbital');
      expect(rows.map((row) => row.id)).toEqual([`local:orbital:${ledger}:1`]);
      expect(store.getUsageScanFiles('orbital')[0]!.parsedBytes).toBe(statSync(ledger).size);
    } finally { store.close(); }
  });

  test('文件缺失时静默:有 orbital/ 标志目录但没有台账的工作区不报错、不产生行', async () => {
    // 单独一个候选根,里面只有这个没有台账的工作区
    const bareRoot = join(root, 'bare-root');
    const bare = join(bareRoot, 'ws-bare');
    mkdirSync(join(bare, 'orbital', 'sessions'), { recursive: true });
    const store = openMemoryDb();
    try {
      const report = await collectUsageReport(store, isolatedOptions({ orbitalRoots: [bareRoot] }));
      expect(report.providers.some((entry) => entry.provider === 'orbital')).toBe(false);
      expect(report.recordCount).toBe(0);
      expect(store.getUsageScanFiles('orbital')).toEqual([]);
      expect(scanOrbitalLedgerFile(join(bare, 'orbital', 'ledger', 'usage.jsonl'), { project: bare })).toEqual({
        records: [], parsedBytes: 0, readBytes: 0, lines: 0, skipped: 0, cursor: { v: 1, lines: 0, skipped: 0 },
      });
    } finally { store.close(); }
  });
});

describe('只读', () => {
  test('扫描前后 ledger 文件与整个 orbital/ 目录指纹不变', async () => {
    writeFileSync(ledger, [ledgerRow(), SUBAGENT_ROW].map((line) => `${line}\n`).join(''));
    const store = openMemoryDb();
    try {
      const before = snapshotTree(ws);
      await collectUsageReport(store, isolatedOptions());
      // 读操作不改任何东西:路径 / 大小 / mtime / 内容摘要逐项一致
      expect(snapshotTree(ws)).toEqual(before);
      // 测试自己追加一行(模拟 Orbital 续写),再扫一次:除这一行带来的变化外仍然一致,内容没被动过
      appendFileSync(ledger, `${CODEX_ROW}\n`);
      const beforeSecond = snapshotTree(ws);
      await collectUsageReport(store, isolatedOptions());
      expect(snapshotTree(ws)).toEqual(beforeSecond);
      expect(readFileSync(ledger, 'utf8')).toBe([ledgerRow(), SUBAGENT_ROW, CODEX_ROW].map((line) => `${line}\n`).join(''));
    } finally { store.close(); }
  });
});
