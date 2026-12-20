import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Database } from 'bun:sqlite';
import { openMemoryDb } from '../src/db.ts';
import { collectSessionCatalog } from '../src/sessions.ts';
import type { UsageRecord } from '../src/types.ts';

type MemoryStore = ReturnType<typeof openMemoryDb>;
const count = (store: MemoryStore, sql: string, ...params: unknown[]): number => (
  store.db.query(`SELECT COUNT(*) AS n FROM ${sql}`).all(...params as never[])[0] as { n: number }
).n;

const USAGE: UsageRecord = {
  id: 'u1', day: '2026-12-19', timestamp: Date.now(), provider: 'claude', model: 'claude-opus',
  inputTokens: 1, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0,
  totalTokens: 2, billableTokens: null, estimatedCostUsd: null, source: 'local', confidence: 'measured',
};
const usageFile = (name: string) => ({ path: `/tmp/usage/${name}.jsonl`, provider: 'claude', size: 10, mtimeMs: 1 });

/** 曾用原生 BEGIN 的七个方法:各给两次可区分的调用,与「落了多少」的读法。 */
const CASES: Array<{
  name: string;
  /** 调用前库里已有的行数(clear 类的用例要先有东西可删)。 */
  seeded: number;
  call: (store: MemoryStore, variant: 'a' | 'b') => void;
  rows: (store: MemoryStore) => number;
}> = [
  {
    name: 'replaceSessionRepos', seeded: 0,
    call: (store, variant) => store.replaceSessionRepos(`claude:${variant}`, [{
      sessionId: `claude:${variant}`, role: 'work', url: 'https://x/repo.git', root: '/repo', name: 'repo', evidenceKind: 'observed',
    }]),
    rows: (store) => count(store, 'session_repos'),
  },
  {
    name: 'updateSessionTokens', seeded: 0,
    call: (store, variant) => store.updateSessionTokens([{
      id: 'claude:seed', inputTokens: 1, outputTokens: 2, totalTokens: variant === 'a' ? 9 : 90, estimatedCostUsd: null,
    }]),
    rows: (store) => (store.db.query('SELECT total_tokens AS n FROM sessions WHERE id = ?').get('claude:seed') as { n: number }).n,
  },
  {
    name: 'upsertUsageRecords', seeded: 0,
    call: (store, variant) => store.upsertUsageRecords([{ ...USAGE, id: `usage-${variant}` }]),
    rows: (store) => count(store, 'usage_records'),
  },
  {
    name: 'clearLocalUsageRecords', seeded: 1,
    call: (store) => store.clearLocalUsageRecords(),
    rows: (store) => count(store, 'usage_records'),
  },
  {
    name: 'replaceUsageRecordsForFiles', seeded: 0,
    call: (store, variant) => store.replaceUsageRecordsForFiles([{
      file: usageFile(variant), records: [{ ...USAGE, id: `usage-${variant}`, sourceFile: usageFile(variant).path }], scannedSince: 0,
    }]),
    rows: (store) => count(store, 'usage_scan_files'),
  },
  {
    name: 'appendUsageRecordsForFile', seeded: 0,
    call: (store, variant) => store.appendUsageRecordsForFile(usageFile(variant), [{ ...USAGE, id: `usage-${variant}` }], 0, 10, '{}'),
    rows: (store) => count(store, 'usage_scan_files'),
  },
  {
    name: 'saveExperienceNode', seeded: 0,
    call: (store, variant) => store.saveExperienceNode({
      id: `expv:${variant}`, nodeKind: 'index', repo: 'org/repo', path: 'org/repo', parentId: null,
      summary: `嵌套事务里的经验节点 ${variant}`, summaryRefined: null, interface: [], invariants: [], sideEffects: [], sources: {},
    }),
    rows: (store) => count(store, 'experience_nodes'),
  },
];

describe('Store 的事务一律可重入(INV-3309)', () => {
  for (const item of CASES) {
    test(`${item.name}:在外层 withTransaction 里调用不抛错,并随外层一起提交 / 回滚`, () => {
      const store = openMemoryDb();
      const now = Date.now();
      store.upsertSessions([{
        id: 'claude:seed', nativeId: 'seed', provider: 'claude', cwd: '/repo', title: 'seed', sourceFile: '/tmp/seed.jsonl',
        startedAt: now, updatedAt: now, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null, seenAt: now,
      }]);
      if (item.seeded > 0) store.upsertUsageRecords([USAGE]);
      expect(item.rows(store)).toBe(item.seeded);
      expect(store.inTransaction).toBe(false);

      // 外层提交:内层没有自己开事务,效果随外层可见
      store.withTransaction(() => {
        expect(store.inTransaction).toBe(true);
        item.call(store, 'a');
      });
      const committed = item.rows(store);
      expect(committed).not.toBe(item.seeded);

      // 外层回滚:内层是外层事务的一部分,没有独立提交,效果一并撤销
      expect(() => store.withTransaction(() => {
        item.call(store, 'b');
        throw new Error('outer rollback');
      })).toThrow('outer rollback');
      expect(item.rows(store)).toBe(committed);
      // 出错之后 withTransaction 仍可用(没有残留的事务状态):再嵌套调用一次照常生效
      if (item.seeded > 0) store.upsertUsageRecords([USAGE]);
      store.withTransaction(() => item.call(store, 'b'));
      if (item.seeded > 0) expect(item.rows(store)).toBe(committed);
      else expect(item.rows(store)).not.toBe(committed);
    });
  }
});

describe('目录行 flush 与分块事务的配合(INV-3309)', () => {
  function buildZcodeDb(path: string, sessionIds: string[]): void {
    const db = new Database(path);
    db.exec(`
      CREATE TABLE session (
        id text primary key, title text, directory text, path text,
        parent_id text, time_created integer, time_updated integer
      );
      CREATE TABLE message (id text primary key, session_id text, time_created integer, data text);
      CREATE TABLE part (
        id text primary key, message_id text, session_id text,
        time_created integer, time_updated integer, data text, sequence integer
      );
    `);
    // 时间戳用当前纪元毫秒:过老的消息会被扫描收尾的保留期裁剪删掉
    const t0 = Date.now() - 60_000;
    sessionIds.forEach((id, index) => {
      const at = t0 + index * 10_000;
      db.query('INSERT INTO session VALUES (?, ?, ?, ?, NULL, ?, ?)').run(id, `zcode 标题 ${id}`, '/repo', '/repo', at, at + 1);
      db.query('INSERT INTO message VALUES (?, ?, ?, ?)').run(`m-${id}`, id, at, JSON.stringify({ role: 'user' }));
      db.query('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?, 0)').run(
        `p-${id}`, `m-${id}`, id, at, at, JSON.stringify({ type: 'text', text: `zcode 会话 ${id} 的首条消息,足够长` }),
      );
    });
    db.close();
  }

  /** 形如 0000000a-0000-4000-8000-000000000000 的合法 UUID,claude 会话 id 取自文件名。 */
  const uuidOf = (index: number) => `${index.toString(16).padStart(8, '0').slice(-8)}-0000-4000-8000-000000000000`;

  test('flush 点落在 zcode 分块事务内:zcode 会话的消息照常入库,目录行在事务外落库', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-zcode-flush-'));
    try {
      // 255 个 claude 会话:目录行攒到离 256 的 flush 点只差 1 条
      const claudeProjects = join(root, 'claude', 'projects', '-Users-demo-app');
      mkdirSync(claudeProjects, { recursive: true });
      for (let i = 0; i < 255; i += 1) {
        writeFileSync(join(claudeProjects, `${uuidOf(i)}.jsonl`), `${JSON.stringify({
          type: 'user', uuid: `u-${i}`, timestamp: new Date().toISOString(), message: { content: `claude 会话 ${i} 的首条消息,足够长` },
        })}\n`);
      }
      // zcode 库:2 个会话,各自带消息
      const zcodeDb = join(root, 'zcode', 'db', 'db.sqlite');
      mkdirSync(dirname(zcodeDb), { recursive: true });
      buildZcodeDb(zcodeDb, ['s1', 's2']);

      const store = openMemoryDb();
      // 记下每次目录行批量落库时是否在事务里
      const flushes: Array<{ size: number; inTransaction: boolean }> = [];
      const upsertSessions = store.upsertSessions.bind(store);
      store.upsertSessions = (rows) => {
        flushes.push({ size: rows.length, inTransaction: store.inTransaction });
        upsertSessions(rows);
      };

      await collectSessionCatalog(store, {
        claudeRoots: [join(root, 'claude', 'projects')],
        codexRoot: join(root, 'codex'),
        grokRoot: join(root, 'grok'),
        dshRoot: join(root, 'dsh'),
        kimiRoot: join(root, 'kimi'),
        droidRoot: join(root, 'factory'),
        zcodeRoot: join(root, 'zcode'),
        antigravityRoot: join(root, 'antigravity'),
        opencodeRoot: join(root, 'opencode'),
        ampRoot: join(root, 'amp'),
        workbuddyRoot: join(root, 'workbuddy'),
        doubaoRoot: join(root, 'doubao'),
        minimaxCodeRoot: join(root, 'minimax-code'),
        devinRoot: join(root, 'devin'),
        since: Date.now() - 86_400_000,
        until: Date.now() + 86_400_000,
      });

      // 目录行一条不丢
      const ids = store.listSessionRows().map((row) => row.id);
      expect(ids.filter((id) => id.startsWith('claude:'))).toHaveLength(255);
      expect(ids.filter((id) => id.startsWith('zcode:')).sort()).toEqual(['zcode:s1', 'zcode:s2']);
      // 修复前:255 + 1 触发的 flush 落在 zcode 分块事务里,replaceSessionRepos 的原生
      // BEGIN 报错,整批回滚——zcode 会话的消息全部不入库
      for (const id of ['zcode:s1', 'zcode:s2']) {
        expect(count(store, 'session_messages WHERE session_id = ?', id)).toBeGreaterThan(0);
      }
      // 跨过 256 的那次批量落库确实发生了,而且不在任何事务里
      const big = flushes.filter((flush) => flush.size >= 256);
      expect(big.length).toBeGreaterThan(0);
      expect(flushes.every((flush) => !flush.inTransaction)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 25_000);
});
