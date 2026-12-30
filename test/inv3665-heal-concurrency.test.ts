import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { openDb } from '../src/db.ts';
import { healZcodeCachedInput } from '../src/usage.ts';
import type { UsageRecord } from '../src/types.ts';

const ID = 'local:zcode:/gone/model-io-sess-a.jsonl:r1';
const usageFile = { path: '/gone/model-io-sess-a.jsonl', provider: 'zcode', size: 1, mtimeMs: 1 };

/** 旧口径的 zcode 行(INV-3629 之前入库的样子):input 是含缓存的 prompt 总量,total = input + output。 */
function unsplitRow(inputTokens: number, cachedInputTokens: number): UsageRecord {
  return {
    id: ID,
    day: '2026-12-26',
    timestamp: Date.UTC(2026, 11, 26),
    provider: 'zcode',
    model: 'glm-5-test-zcode',
    sessionId: null,
    project: null,
    sourceFile: usageFile.path,
    inputTokens,
    cachedInputTokens,
    cacheCreationInputTokens: 0,
    outputTokens: 30,
    reasoningOutputTokens: 0,
    totalTokens: inputTokens + 30,
    billableTokens: null,
    estimatedCostUsd: 0,
    source: 'local',
    confidence: 'measured',
  };
}

/** 扫描子进程与 daemon 各自打开同一个库(openDb:WAL + busy_timeout 15s)。 */
function openTwoWriters() {
  const dir = mkdtempSync(join(tmpdir(), 'pop-heal-race-'));
  const path = join(dir, 'planofplan.db');
  const scanner = openDb(path);
  const daemon = new Database(path);
  daemon.exec('PRAGMA busy_timeout = 15000');
  const row = () => scanner.db
    .query('SELECT input_tokens, updated_at FROM usage_records WHERE id = ?')
    .get(ID) as { input_tokens: number; updated_at: number };
  return {
    scanner,
    daemon,
    row,
    close: () => {
      scanner.db.close();
      daemon.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * 让 daemon 的那一次提交落在「候选行已读出、UPDATE 还没执行」之间:候选行读出的瞬间
 * 由另一个连接提交。生产上这个窗口是 daemon 与扫描子进程并发写同一个库时自然出现的。
 * bun:sqlite 按 SQL 文本缓存预编译语句,所以包装要自己拆掉,只触发一次。
 */
function commitRightAfterCandidatesWereRead(scanner: ReturnType<typeof openDb>, daemon: Database, sql: string): () => void {
  const query = scanner.db.query.bind(scanner.db);
  scanner.db.query = ((text: string) => {
    const statement = query(text);
    if (!text.includes("provider IN ('zcode', 'codex', 'grok-cli')")) return statement;
    const all = statement.all.bind(statement) as () => unknown[];
    statement.all = (() => {
      statement.all = all as typeof statement.all;
      const rows = all();
      daemon.exec(sql);
      return rows;
    }) as typeof statement.all;
    return statement;
  }) as typeof scanner.db.query;
  return () => { scanner.db.query = query; };
}

describe('zcode 旧行就地修正在并发写入下 (INV-3665)', () => {
  test('a row another connection rewrote after the candidates were read is left alone, and the refresh does not fail', () => {
    const { scanner, daemon, row, close } = openTwoWriters();
    try {
      scanner.replaceUsageRecordsForFile(usageFile, [unsplitRow(100, 20)], 0);
      const restore = commitRightAfterCandidatesWereRead(
        scanner,
        daemon,
        `UPDATE usage_records SET input_tokens = 75, updated_at = 42 WHERE id = '${ID}'`,
      );

      // 修复前:读在 deferred 事务里,daemon 提交之后再写会得到 SQLITE_BUSY_SNAPSHOT,整次刷新失败。
      expect(healZcodeCachedInput(scanner)).toBe(0);
      restore();
      expect(row()).toEqual({ input_tokens: 75, updated_at: 42 });

      // 跳过不是永久的:daemon 写入的如果仍是旧口径的行,下次刷新按签名重新判断,照常修正。
      daemon.exec(`UPDATE usage_records SET input_tokens = 200, cached_input_tokens = 50, total_tokens = 230 WHERE id = '${ID}'`);
      expect(healZcodeCachedInput(scanner)).toBe(1);
      expect(row().input_tokens).toBe(150);
    } finally {
      close();
    }
  });

  test('with no candidate rows the heal does not need the write lock', () => {
    const { scanner, daemon, close } = openTwoWriters();
    try {
      // 已经是拆分后的口径:没有候选行。
      scanner.replaceUsageRecordsForFile(usageFile, [{ ...unsplitRow(75, 20), totalTokens: 125 }], 0);
      // 另一个写者正占着写锁;空跑的修正是只读的,不该去排队等它。
      daemon.exec('BEGIN IMMEDIATE');
      try {
        expect(healZcodeCachedInput(scanner)).toBe(0);
      } finally {
        daemon.exec('COMMIT');
      }
    } finally {
      close();
    }
  });
});
