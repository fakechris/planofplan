import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { openMemoryDb, type Store } from '../src/db.ts';
import { deriveSessionRequirements, materializeRequirements } from '../src/requirements.ts';
import { collectSessionCatalog, OPENCODE_V1_ROWS_PURGE_STATE } from '../src/sessions.ts';
import type { SessionMessageRow, SessionRecord } from '../src/types.ts';

/**
 * 存量索引上的需求物化(INV-4019)。本机真实索引里,opencode 从 v1(message + part,
 * 行 id `<session>:prt_…`)迁到 v2(session_message,`<session>:msg_…`)之后,旧构建按
 * v1 写的用户消息行没人删,与 v2 行共用 (session_id, seq);requirements 有
 * UNIQUE (session_id, seq),整轮物化抛错,又被收尾的 catch 静默吞掉——requirements
 * 表停在 517 行,没人知道。
 */
const T0 = Date.now() - 60_000;

function session(partial: Partial<SessionRecord> & Pick<SessionRecord, 'id' | 'provider' | 'nativeId'>): SessionRecord {
  return {
    cwd: null, title: null, sourceFile: null, startedAt: null, updatedAt: Date.now(),
    inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null, seenAt: Date.now(),
    ...partial,
  };
}

function msg(partial: Partial<SessionMessageRow> & Pick<SessionMessageRow, 'id' | 'sessionId' | 'seq' | 'role' | 'text'>): SessionMessageRow {
  return { ts: T0, kind: 'text', toolName: null, ...partial } as SessionMessageRow;
}

const requirementCount = (store: Store): number => (store.db.query('SELECT COUNT(*) AS n FROM requirements').get() as { n: number }).n;

describe('需求物化容忍重复的 (session_id, seq) (INV-4019)', () => {
  test('deriveSessionRequirements:同一 seq 的第二条不派生,其余照常', () => {
    const row = session({ id: 'opencode:s1', provider: 'opencode', nativeId: 's1' });
    const derived = deriveSessionRequirements(row, [
      { seq: 1, ts: T0, text: '把入口页改成列表布局,这是第一条' },
      { seq: 1, ts: T0, text: '把入口页改成列表布局,这是第一条' }, // 旧 v1 行:同一个 seq
      { seq: 2, ts: T0, text: '再把详情页补上测试。' },
      { seq: 2, ts: T0, text: '继续' }, // 重复 seq 里的 directive 也被跳过,不会顶掉上一条
    ]);
    expect(derived.map((item) => [item.seq, item.text])).toEqual([
      [1, '把入口页改成列表布局,这是第一条'],
      [2, '再把详情页补上测试。'],
    ]);
  });

  test('materializeRequirements:两行同 seq 的用户消息只落一条需求,不撞 UNIQUE 约束', () => {
    const store = openMemoryDb();
    store.upsertSessions([session({ id: 'opencode:s1', provider: 'opencode', nativeId: 's1' })]);
    store.upsertSessionMessages([
      msg({ id: 'opencode:s1:prt_229f19611001l2ETDagxJuYbq4', sessionId: 'opencode:s1', seq: 1, role: 'user', text: 'how to connect opencode go' }),
      msg({ id: 'opencode:s1:msg_229f1960e001vai3CQwxCPdFlR', sessionId: 'opencode:s1', seq: 1, role: 'user', text: 'how to connect opencode go' }),
    ]);
    expect(() => materializeRequirements(store)).not.toThrow();
    expect(requirementCount(store)).toBe(1);
    expect(store.db.query('SELECT session_id, seq, text FROM requirements').all()).toEqual([
      { session_id: 'opencode:s1', seq: 1, text: 'how to connect opencode go' },
    ]);
    store.db.close();
  });
});

describe('opencode 遗留的 v1 消息行 (INV-4019)', () => {
  test('deleteSessionMessagesWithIdPrefix 只删该会话、该前缀的行,返回删掉的行数', () => {
    const store = openMemoryDb();
    store.upsertSessions([
      session({ id: 'opencode:s_1', provider: 'opencode', nativeId: 's_1' }),
      session({ id: 'opencode:sx1', provider: 'opencode', nativeId: 'sx1' }), // 下划线不是通配符
    ]);
    store.upsertSessionMessages([
      msg({ id: 'opencode:s_1:prt_a', sessionId: 'opencode:s_1', seq: 1, role: 'user', text: '旧 v1 行' }),
      msg({ id: 'opencode:s_1:msg_b', sessionId: 'opencode:s_1', seq: 1, role: 'user', text: '新 v2 行' }),
      msg({ id: 'opencode:sx1:prt_c', sessionId: 'opencode:sx1', seq: 1, role: 'user', text: '别的会话' }),
    ]);
    expect(store.deleteSessionMessagesWithIdPrefix('opencode:s_1', 'opencode:s_1:prt_')).toBe(1);
    expect(store.db.query('SELECT id FROM session_messages ORDER BY id').all()).toEqual([
      { id: 'opencode:s_1:msg_b' },
      { id: 'opencode:sx1:prt_c' },
    ]);
    expect(store.deleteSessionMessagesWithIdPrefix('opencode:s_1', 'opencode:s_1:prt_')).toBe(0);
    store.db.close();
  });

  test('一次性清理:有 v2 行的会话里的 <session>:prt_ 行被清掉,纯 v1 会话的不动;只做一次', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planofplan-inv4019-'));
    try {
      const opencodeRoot = join(root, 'opencode');
      mkdirSync(opencodeRoot);
      buildV2(join(opencodeRoot, 'opencode.db'));
      const store = openMemoryDb();
      // 存量索引的样子:v2 会话下有旧构建按 v1 写的行;另有一个纯 v1 的会话(现在也还这样入索引)
      store.upsertSessions([
        session({ id: 'opencode:s1', provider: 'opencode', nativeId: 's1' }),
        session({ id: 'opencode:old', provider: 'opencode', nativeId: 'old' }),
      ]);
      store.upsertSessionMessages([
        msg({ id: 'opencode:s1:msg_229f1960e001vai3CQwxCPdFlR', sessionId: 'opencode:s1', seq: 1, role: 'user', text: 'how to connect opencode go' }),
        msg({ id: 'opencode:s1:prt_229f19611001l2ETDagxJuYbq4', sessionId: 'opencode:s1', seq: 1, role: 'user', text: 'how to connect opencode go' }),
        msg({ id: 'opencode:old:prt_1', sessionId: 'opencode:old', seq: 1, role: 'user', text: '纯 v1 会话的用户消息' }),
      ]);
      await collectSessionCatalog(store, isolatedOptions(root, opencodeRoot));
      const rows = (sessionId: string): string[] => (store.db.query('SELECT id FROM session_messages WHERE session_id = ? ORDER BY id').all(sessionId) as Array<{ id: string }>).map((row) => row.id);
      // 扫描把夹具里的 v2 会话也索引进来(msg_1),遗留的 prt_ 行没了;纯 v1 会话的行还在
      expect(rows('opencode:s1')).toEqual(['opencode:s1:msg_1', 'opencode:s1:msg_229f1960e001vai3CQwxCPdFlR']);
      expect(rows('opencode:old')).toEqual(['opencode:old:prt_1']);
      expect(requirementCount(store)).toBe(2); // s1 的 seq 1(两条同文本的 v2 行只算一条)+ old 的 seq 1
      expect(store.getSessionIndexState(OPENCODE_V1_ROWS_PURGE_STATE)).toMatchObject({ lines: 1, parserVersion: 0 });

      // 重扫(opencode.db 没变)不再清理:哨兵在,孤儿水位清理也不会把它删掉
      store.upsertSessionMessages([
        msg({ id: 'opencode:s1:prt_229f19611001l2ETDagxJuYbq4', sessionId: 'opencode:s1', seq: 1, role: 'user', text: 'how to connect opencode go' }),
      ]);
      await collectSessionCatalog(store, isolatedOptions(root, opencodeRoot));
      expect(rows('opencode:s1')).toHaveLength(3);
      expect(store.getSessionIndexState(OPENCODE_V1_ROWS_PURGE_STATE)).not.toBeNull();
      store.db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('重扫:走 v2 的会话清掉遗留的 <session>:prt_ 行,需求物化不受影响', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planofplan-inv4019-'));
    try {
      const opencodeRoot = join(root, 'opencode');
      mkdirSync(opencodeRoot);
      const path = join(opencodeRoot, 'opencode.db');
      buildV2(path);
      const store = openMemoryDb();
      await collectSessionCatalog(store, isolatedOptions(root, opencodeRoot));
      const ids = (): string[] => (store.db.query('SELECT id FROM session_messages WHERE session_id = ? ORDER BY id').all('opencode:s1') as Array<{ id: string }>).map((row) => row.id);
      expect(ids()).toEqual(['opencode:s1:msg_1']);
      expect(requirementCount(store)).toBe(1);

      // 一次性清理已经跑过;此后会话从 v1 迁到 v2 时,旧行靠重扫来清
      store.upsertSessionMessages([
        msg({ id: 'opencode:s1:prt_229f19611001l2ETDagxJuYbq4', sessionId: 'opencode:s1', seq: 1, role: 'user', text: 'how to connect opencode go' }),
      ]);
      expect(ids()).toHaveLength(2);
      // opencode.db 有变化(WAL 的 mtime / 大小算进新鲜度)才会重扫
      touchOpencodeDb(path);
      const errors = spyOn(console, 'error').mockImplementation(() => {});
      try {
        await collectSessionCatalog(store, isolatedOptions(root, opencodeRoot));
        expect(ids()).toEqual(['opencode:s1:msg_1', 'opencode:s1:msg_2']); // 遗留的 prt_ 行清掉,新消息进来
        expect(requirementCount(store)).toBe(2);
        expect(errors.mock.calls.flat().join('\n')).not.toContain('requirement materialization failed');
      } finally {
        errors.mockRestore();
      }
      store.db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('收尾的 best-effort 阶段失败时留日志 (INV-4019)', () => {
  afterEach(() => {
    (console.error as unknown as { mockRestore?: () => void }).mockRestore?.();
  });

  test('需求物化抛错:扫描照常返回、后面的阶段照常、stderr 有一条带阶段名的日志', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planofplan-inv4019-tail-'));
    try {
      writeFileSync(join(root, 'task_plan.md'), '# Task Plan: 收尾日志\n\n- [ ] 步骤\n');
      const store = openMemoryDb();
      store.upsertSessions([session({ id: 'claude:p1', provider: 'claude', nativeId: 'p1', cwd: root })]);
      // 用户消息的游标只有需求物化用:让这一个阶段失败
      store.iterateUserMessageRows = (() => { throw new Error('session_messages 读不动了'); }) as never;
      const errors = spyOn(console, 'error').mockImplementation(() => {});
      try {
        const scanned = await collectSessionCatalog(store, isolatedOptions(root, join(root, 'missing-opencode')));
        expect(typeof scanned).toBe('number');
        const lines = errors.mock.calls.map((call) => String(call[0]));
        expect(lines.some((line) => line === '[sessions] requirement materialization failed: session_messages 读不动了')).toBe(true);
        expect(lines.filter((line) => line.startsWith('[sessions] ')).length).toBeGreaterThanOrEqual(1);
        // 后面的阶段照常:cwd 下的计划文件物化进来了
        expect(store.listPlanFiles().map((file) => file.path)).toEqual([join(root, 'task_plan.md')]);
      } finally {
        errors.mockRestore();
      }
      store.db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** 与 opencode-index.test.ts 的 v2 夹具同构:一张 session_message 表、一条用户消息。 */
function buildV2(path: string): void {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE session (id text primary key, title text, directory text, path text, parent_id text, time_created integer, time_updated integer);
    CREATE TABLE message (id text primary key, session_id text, time_created integer, data text);
    CREATE TABLE part (
      id text primary key, message_id text, session_id text, time_created integer, time_updated integer, data text, sequence integer
    );
    CREATE TABLE session_v2 (id text primary key, title text, directory text, path text, parent_id text, time_created integer, time_updated integer);
    CREATE TABLE session_message (id text primary key, session_id text, type text, seq integer, time_created integer, data text);
  `);
  db.query('INSERT INTO session_v2 VALUES (?, ?, ?, ?, NULL, ?, ?)').run('s1', 'v2 标题', '/tmp/w', '/tmp/w', T0, T0 + 400);
  db.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run('msg_1', 's1', 'user', 1, T0, JSON.stringify({ text: 'how to connect opencode go' }));
  db.close();
}

/** 每个 provider 根与记忆根都指向不存在的目录:不碰真实 L0。 */
function isolatedOptions(root: string, opencodeRoot: string) {
  const now = Date.now();
  const missing = (name: string): string => join(root, `missing-${name}`);
  return {
    since: now - 86_400_000,
    until: now + 86_400_000,
    claudeRoots: [missing('claude')],
    codexRoot: missing('codex'),
    grokRoot: missing('grok'),
    dshRoot: missing('dsh'),
    kimiRoot: missing('kimi'),
    droidRoot: missing('factory'),
    zcodeRoot: missing('zcode'),
    antigravityRoot: missing('antigravity'),
    opencodeRoot,
    ampRoot: missing('amp'),
    workbuddyRoot: missing('workbuddy'),
    doubaoRoot: missing('doubao'),
    minimaxCodeRoot: missing('minimax-code'),
    devinRoot: missing('devin'),
    claudeMemoryRoot: missing('claude-memory'),
    codexMemoryRoot: missing('codex-memory'),
    git: null,
    messageRetentionDays: 0,
  };
}

/** 往 opencode.db 里再写一条消息并把 mtime 推后:让扫描认为文件变了。 */
function touchOpencodeDb(path: string): void {
  const db = new Database(path);
  db.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run('msg_2', 's1', 'user', 2, T0 + 10, JSON.stringify({ text: '再来一句足够长的用户消息,让新鲜度失效' }));
  db.close();
  const later = new Date(Date.now() + 5_000);
  utimesSync(path, later, later);
}
