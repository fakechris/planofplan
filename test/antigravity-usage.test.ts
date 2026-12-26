import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { extractAntigravityUsage, antigravityConversationId } from '../src/antigravity-usage.ts';
import { openMemoryDb } from '../src/db.ts';
import { collectUsageReport } from '../src/usage.ts';
import type { UsageRecord } from '../src/types.ts';

// ---- 测试用 proto 编码器:构造 gen_metadata blob ----
function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  do {
    let b = v & 0x7f;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    out.push(b);
  } while (v > 0);
  return out;
}
function field(num: number, payload: number[] | string): number[] {
  const bytes = typeof payload === 'string' ? [...Buffer.from(payload, 'utf8')] : payload;
  return [...varint((num << 3) | 2), ...varint(bytes.length), ...bytes];
}
function varintField(num: number, value: number): number[] {
  return [...varint((num << 3) | 0), ...varint(value)];
}
/** chat_model{usage{model,input,output,cacheRead}, display_name} */
function genMetadataBlob(model: string, input: number, output: number, cacheRead?: number): Uint8Array {
  const usage = [
    ...varintField(1, 2000),
    ...varintField(2, input),
    ...varintField(3, output),
    ...(cacheRead ? varintField(5, cacheRead) : []),
  ];
  const chatModel = [
    ...field(4, usage),
    ...field(21, model),
  ];
  return Uint8Array.from([...field(1, chatModel)]);
}

function fixtureDb(rows: Array<{ idx: number; blob: Uint8Array }>): string {
  const dir = mkdtempSync(join(tmpdir(), 'pop-agy-'));
  const path = join(dir, '11111111-2222-3333-4444-555555555555.db');
  const db = new Database(path);
  db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB, size INTEGER)');
  for (const row of rows) {
    db.query('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(row.idx, row.blob, row.blob.length);
  }
  db.close();
  return path;
}

describe('antigravity gen_metadata 解码', () => {
  test('usage 块 + 模型名 + 可选 cacheRead', () => {
    const path = fixtureDb([
      { idx: 0, blob: genMetadataBlob('gemini-3.7-flash', 100, 20, 5000) },
      { idx: 1, blob: genMetadataBlob('gemini-3-pro', 7, 3) },
    ]);
    const rows = extractAntigravityUsage(path);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ idx: 0, model: 'gemini-3.7-flash', inputTokens: 100, outputTokens: 20, cacheReadTokens: 5000 });
    expect(rows[1]).toMatchObject({ idx: 1, model: 'gemini-3-pro', cacheReadTokens: 0 });
    expect(antigravityConversationId(path)).toBe('11111111-2222-3333-4444-555555555555');
    rmSync(join(path, '..'), { recursive: true, force: true });
  });

  test('decoy 块被校验拒绝;无表/损坏返回空', () => {
    const path = fixtureDb([
      { idx: 0, blob: genMetadataBlob('x', 100, 20) }, // model 枚举改在域外
    ]);
    // model=2000 在域内——再造一个域外的
    const bad = Uint8Array.from([
      ...field(1, [
        ...field(4, [...varintField(1, 100), ...varintField(2, 5), ...varintField(3, 5)]),
      ]),
    ]);
    const db = new Database(path);
    db.query('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(9, bad, bad.length);
    db.close();
    const rows = extractAntigravityUsage(path);
    expect(rows).toHaveLength(1); // 只有域内的那条
    expect(rows[0].idx).toBe(0);

    const empty = join(mkdtempSync(join(tmpdir(), 'pop-agy2-')), 'none.db');
    const db2 = new Database(empty);
    db2.exec('CREATE TABLE other (x INTEGER)');
    db2.close();
    expect(extractAntigravityUsage(empty)).toEqual([]);
    rmSync(join(path, '..'), { recursive: true, force: true });
  });
});

describe('antigravity 用量入库与未归属行迁移 (INV-3664)', () => {
  const DAY_MS = 86_400_000;

  /** 其余 provider 的根目录都指向空目录;时间窗是「最近一天」。 */
  function optionsFor(root: string, antigravityRoot: string, now: number) {
    const empty = (name: string) => join(root, name);
    return {
      since: now - DAY_MS,
      until: now + 60_000,
      includeOfficial: false,
      codexRoot: empty('codex'),
      claudeRoots: [empty('claude')],
      zcodeRoot: join(root, 'zcode'),
      kimiRoot: empty('kimi'),
      grokRoot: empty('grok'),
      dshRoot: empty('dsh'),
      droidRoot: empty('droid'),
      antigravityRoot,
      opencodeRoot: empty('opencode'),
      ampRoot: empty('amp'),
      workbuddyRoot: empty('workbuddy'),
      doubaoRoot: empty('doubao'),
      minimaxCodeRoot: empty('minimax-code'),
      devinRoot: empty('devin'),
    };
  }

  function localRow(id: string, provider: string, timestamp: number, sourceFile: string | null): UsageRecord {
    return {
      id,
      day: new Date(timestamp).toISOString().slice(0, 10),
      timestamp,
      provider,
      model: 'gemini-3.7-flash',
      sessionId: null,
      project: null,
      sourceFile,
      inputTokens: 100,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      outputTokens: 20,
      reasoningOutputTokens: 0,
      totalTokens: 120,
      billableTokens: null,
      estimatedCostUsd: null,
      source: 'local',
      confidence: 'measured',
    };
  }

  test('an antigravity row carries its database path and no longer makes every refresh wipe local usage', async () => {
    const agyDb = fixtureDb([{ idx: 0, blob: genMetadataBlob('gemini-3.7-flash', 100, 20) }]);
    const agyRoot = join(agyDb, '..');
    const root = mkdtempSync(join(tmpdir(), 'pop-agy-wipe-'));
    const zcodeRoot = join(root, 'zcode');
    mkdirSync(zcodeRoot);
    const zcodeFile = join(zcodeRoot, 'model-io-sess-gone.jsonl');
    const now = Date.now();
    writeFileSync(zcodeFile, `${JSON.stringify({
      type: 'model_io',
      requestId: 'z1',
      completedAt: new Date(now - 1000).toISOString(),
      model: { modelId: 'glm-5.3' },
      response: { usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 } },
    })}\n`);
    const store = openMemoryDb();
    const options = optionsFor(root, agyRoot, now);
    const rows = () => store
      .getUsageRecords(0, now + 60_000)
      .map((record) => `${record.provider}:${record.sourceFile ? 'file' : 'NULL'}`)
      .sort();

    try {
      await collectUsageReport(store, options);
      expect(rows()).toEqual(['antigravity:file', 'zcode:file']);
      expect(store.getUsageRecords(0, now + 60_000).find((record) => record.provider === 'antigravity')?.sourceFile).toBe(agyDb);
      expect(store.hasUnattributedLocalUsageRecords()).toBe(false);

      // 会话结束,ZCode 删掉了日志;索引里的那一行是它唯一的记录。输入不再有任何变化。
      rmSync(zcodeFile);
      await collectUsageReport(store, options);
      await collectUsageReport(store, options);
      expect(rows()).toEqual(['antigravity:file', 'zcode:file']);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(agyRoot, { recursive: true, force: true });
    }
  });

  test('the unattributed-row migration drops only the unattributed rows', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-agy-migrate-'));
    const now = Date.now();
    const store = openMemoryDb();
    // 修复之前入库的样子:antigravity 行没有 source_file;zcode 行已归属,但源日志早已不在。
    const legacyAntigravity = localRow('local:antigravity:00000000-0000-0000-0000-000000000000:0', 'antigravity', now - 2000, null);
    const attributedZcode = localRow('local:zcode:/gone/model-io-sess-old.jsonl:z9', 'zcode', now - 1000, '/gone/model-io-sess-old.jsonl');
    const goneLog = { path: '/gone/model-io-sess-old.jsonl', provider: 'zcode', size: 1, mtimeMs: 1 };
    store.replaceUsageRecordsForFile(goneLog, [legacyAntigravity, attributedZcode], 0);
    expect(store.hasUnattributedLocalUsageRecords()).toBe(true);

    try {
      await collectUsageReport(store, optionsFor(root, join(root, 'antigravity'), now));

      expect(store.hasUnattributedLocalUsageRecords()).toBe(false);
      expect(store.getUsageRecords(0, now + 60_000).map((record) => record.id)).toEqual([attributedZcode.id]);
      // 扫描状态一并清掉,被发现的文件在迁移窗口内重扫一遍。
      expect(store.getUsageScanFiles()).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('clearLocalUsageRecords still clears every local row for --rescan', () => {
    const store = openMemoryDb();
    const now = Date.now();
    store.replaceUsageRecordsForFile(
      { path: '/gone/log.jsonl', provider: 'zcode', size: 1, mtimeMs: 1 },
      [
        localRow('local:antigravity:c:1', 'antigravity', now, null),
        localRow('local:zcode:/gone/log.jsonl:z1', 'zcode', now, '/gone/log.jsonl'),
      ],
      0,
    );

    store.clearLocalUsageRecords();

    expect(store.getUsageRecords(0, now + 60_000)).toHaveLength(0);
    expect(store.getUsageScanFiles()).toHaveLength(0);
  });
});
