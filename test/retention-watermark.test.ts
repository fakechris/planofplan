import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { openMemoryDb, type Store } from '../src/db.ts';
import { collectSessionCatalog } from '../src/sessions.ts';
import { MESSAGE_PARSER_VERSION } from '../src/transcript.ts';

/**
 * 保留期裁剪与水位(INV-4004)。daemon 启动扫描用 90 天窗口,消息保留期默认 60 天:
 * 61–90 天前更新过的会话每轮都没有水位(裁剪连水位一起删了),于是整文件重读、入库,
 * 收尾又被裁掉,下一轮重来。裁剪改为只清零水位的位置:文件没变照常跳过,文件变了
 * (续写)位置为 0 不能续扫,整文件重读——裁剪"水位必须失效"的原意不变。
 */
const DAY = 86_400_000;
const NOW = Date.now();
const OLD = NOW - 75 * DAY; // 60 天 < OLD < 90 天:在启动窗口内、在保留期外
const UUID = 'abcdef01-2345-6789-abcd-ef0123456789';
const SESSION_ID = `claude:${UUID}`;

function claudeLine(uuid: string, text: string, at: number): string {
  return `${JSON.stringify({ type: 'user', uuid, timestamp: new Date(at).toISOString(), message: { content: [{ type: 'text', text }] } })}\n`;
}

function seedClaude(root: string): { file: string } {
  const dir = join(root, 'claude', 'projects', '-Users-test-demo');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${UUID}.jsonl`);
  writeFileSync(file, claudeLine('u1', '七十五天前的那句话', OLD));
  utimesSync(file, OLD / 1000, OLD / 1000);
  return { file };
}

/** 每个 provider 根与记忆根都指向不存在的目录,再按需覆盖:不碰真实 L0。 */
function isolatedOptions(root: string, overrides: Record<string, unknown> = {}) {
  const missing = (name: string): string => join(root, `missing-${name}`);
  return {
    since: NOW - 90 * DAY,
    until: NOW + DAY,
    claudeRoots: [missing('claude')],
    codexRoot: missing('codex'),
    grokRoot: missing('grok'),
    dshRoot: missing('dsh'),
    kimiRoot: missing('kimi'),
    droidRoot: missing('factory'),
    zcodeRoot: missing('zcode'),
    antigravityRoot: missing('antigravity'),
    opencodeRoot: missing('opencode'),
    ampRoot: missing('amp'),
    workbuddyRoot: missing('workbuddy'),
    doubaoRoot: missing('doubao'),
    minimaxCodeRoot: missing('minimax-code'),
    devinRoot: missing('devin'),
    claudeMemoryRoot: missing('claude-memory'),
    codexMemoryRoot: missing('codex-memory'),
    git: null,
    messageRetentionDays: 60,
    ...overrides,
  };
}

/** 数一数扫描往 session_messages 写了几次、几行:重读过的文件一定会经过这里。 */
function spyOnMessageWrites(store: Store): { calls(): number; rows(): number; restore(): void } {
  const original = store.upsertSessionMessages.bind(store);
  let calls = 0;
  let rows = 0;
  store.upsertSessionMessages = (params) => {
    calls += 1;
    rows += params.length;
    return original(params);
  };
  return { calls: () => calls, rows: () => rows, restore: () => { store.upsertSessionMessages = original; } };
}

const messagesOf = (store: Store, sessionId: string): Array<{ seq: number; text: string }> => store.db.query(
  'SELECT seq, text FROM session_messages WHERE session_id = ? ORDER BY seq',
).all(sessionId) as Array<{ seq: number; text: string }>;

describe('保留期裁剪保留水位、只清零位置 (INV-4004)', () => {
  test('75 天前的会话:第一轮读一次后被裁,第二轮不再重读', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-retention-'));
    const store = openMemoryDb();
    const spy = spyOnMessageWrites(store);
    try {
      const { file } = seedClaude(root);
      const options = isolatedOptions(root, { claudeRoots: [join(root, 'claude', 'projects')] });
      await collectSessionCatalog(store, options);
      expect(spy.calls()).toBeGreaterThan(0);
      expect(store.getSession(SESSION_ID)).not.toBeNull(); // 目录行保留
      expect(store.countSessionMessages(SESSION_ID)).toBe(0); // 消息按保留期裁掉
      // 水位还在:文件没变时新鲜度判断照常跳过;位置清零:文件变了不能按水位续扫
      expect(store.getSessionIndexState(file)).toMatchObject({
        size: statSync(file).size,
        parsedBytes: 0,
        lines: 0,
        parserVersion: MESSAGE_PARSER_VERSION,
      });

      spy.restore();
      const second = spyOnMessageWrites(store);
      await collectSessionCatalog(store, options);
      expect(second.calls()).toBe(0);
      expect(store.getSession(SESSION_ID)).not.toBeNull();
      expect(store.countSessionMessages(SESSION_ID)).toBe(0);
      expect(store.getSessionIndexState(file)).toMatchObject({ parsedBytes: 0 });
    } finally {
      spy.restore();
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('续写后整文件重读:被裁掉的旧消息回来,新消息也在,会话回到保留期内不再被裁', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-retention-resume-'));
    const store = openMemoryDb();
    const spy = spyOnMessageWrites(store);
    try {
      const { file } = seedClaude(root);
      const options = isolatedOptions(root, { claudeRoots: [join(root, 'claude', 'projects')] });
      await collectSessionCatalog(store, options);
      expect(store.countSessionMessages(SESSION_ID)).toBe(0);

      // 会话恢复续写:文件尾部追加、mtime 变成现在
      appendFileSync(file, claudeLine('u2', '续写之后的新消息', Date.now()));
      utimesSync(file, Date.now() / 1000, Date.now() / 1000);
      spy.restore();
      const resumed = spyOnMessageWrites(store);
      await collectSessionCatalog(store, options);
      expect(resumed.calls()).toBeGreaterThan(0);
      expect(messagesOf(store, SESSION_ID).map((row) => row.text)).toEqual(['七十五天前的那句话', '续写之后的新消息']);
      expect(store.getSessionIndexState(file)).toMatchObject({ size: statSync(file).size, parsedBytes: statSync(file).size });
    } finally {
      spy.restore();
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('保留期调大:位置为 0 的会话回到保留期内,重读一次把消息补回来,之后不再重读', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-retention-extend-'));
    const store = openMemoryDb();
    const spy = spyOnMessageWrites(store);
    try {
      seedClaude(root);
      const options = isolatedOptions(root, { claudeRoots: [join(root, 'claude', 'projects')] });
      await collectSessionCatalog(store, options);
      expect(store.countSessionMessages(SESSION_ID)).toBe(0);

      spy.restore();
      const extended = spyOnMessageWrites(store);
      await collectSessionCatalog(store, { ...options, messageRetentionDays: 90 });
      expect(extended.calls()).toBeGreaterThan(0);
      expect(messagesOf(store, SESSION_ID).map((row) => row.text)).toEqual(['七十五天前的那句话']);

      const again = spyOnMessageWrites(store);
      await collectSessionCatalog(store, { ...options, messageRetentionDays: 90 });
      expect(again.calls()).toBe(0);
      expect(store.countSessionMessages(SESSION_ID)).toBe(1);
    } finally {
      spy.restore();
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('关掉保留期清理:已裁掉的会话同样重读一次', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-retention-off-'));
    const store = openMemoryDb();
    const spy = spyOnMessageWrites(store);
    try {
      seedClaude(root);
      const options = isolatedOptions(root, { claudeRoots: [join(root, 'claude', 'projects')] });
      await collectSessionCatalog(store, options);
      expect(store.countSessionMessages(SESSION_ID)).toBe(0);
      spy.restore();
      await collectSessionCatalog(store, { ...options, messageRetentionDays: 0 });
      expect(messagesOf(store, SESSION_ID).map((row) => row.text)).toEqual(['七十五天前的那句话']);
    } finally {
      spy.restore();
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('60 天前会话的目录行、commit 目击、仓库归属不受裁剪影响;源文件删掉后水位作为孤儿清掉', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-retention-keep-'));
    const store = openMemoryDb();
    const spy = spyOnMessageWrites(store);
    try {
      const { file } = seedClaude(root);
      const url = 'git@example.com:org/repo.git';
      store.upsertSessionCommitWitnesses([{ sessionId: SESSION_ID, sha: 'ab'.repeat(4), ts: OLD }]);
      store.upsertSessionCommitMessageWitnesses([{ sessionId: SESSION_ID, subject: 'feat: old work', body: '', ts: OLD }]);
      const options = isolatedOptions(root, { claudeRoots: [join(root, 'claude', 'projects')] });
      await collectSessionCatalog(store, options);
      await collectSessionCatalog(store, options);
      spy.restore();
      expect(store.getSession(SESSION_ID)).not.toBeNull();
      expect(store.listCommitWitnesses().filter((w) => w.sessionId === SESSION_ID)).toHaveLength(1);
      expect(store.listCommitMessageWitnesses().filter((w) => w.sessionId === SESSION_ID)).toHaveLength(1);
      expect(store.getSessionIndexState(file)).not.toBeNull();

      store.replaceSessionRepos(SESSION_ID, [{ sessionId: SESSION_ID, role: 'work', url, root: '/repo', name: 'repo', evidenceKind: 'observed' }]);
      await collectSessionCatalog(store, options);
      expect(store.listSessionRepos(SESSION_ID).map((repo) => repo.url)).toEqual([url]);

      rmSync(file);
      await collectSessionCatalog(store, options);
      expect(store.getSessionIndexState(file)).toBeNull();
    } finally {
      spy.restore();
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('多会话库与重定向的读取路径', () => {
  test('opencode 库里有保留期外的会话:整库抽一次,库没变就不再抽;库变了整库重抽,续写的会话消息回来', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-retention-opencode-'));
    const store = openMemoryDb();
    const spy = spyOnMessageWrites(store);
    try {
      const opencodeRoot = join(root, 'opencode');
      mkdirSync(opencodeRoot);
      const dbPath = join(opencodeRoot, 'opencode.db');
      buildOpencodeV2(dbPath);
      const options = isolatedOptions(root, { opencodeRoot });
      await collectSessionCatalog(store, options);
      expect(spy.calls()).toBeGreaterThan(0);
      expect(store.countSessionMessages('opencode:fresh')).toBe(1);
      expect(store.countSessionMessages('opencode:old')).toBe(0); // 保留期外,裁掉
      expect(store.getSession('opencode:old')).not.toBeNull();
      expect(store.getSessionIndexState(dbPath)).toMatchObject({ size: statSync(dbPath).size, parsedBytes: 0 });

      spy.restore();
      const second = spyOnMessageWrites(store);
      await collectSessionCatalog(store, options);
      expect(second.calls()).toBe(0); // 库没变:保留期内的会话也不必重抽
      expect(store.countSessionMessages('opencode:fresh')).toBe(1);

      // 旧会话续写:库变了(或 WAL 变了),整库重抽
      const db = new Database(dbPath);
      db.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run('msg_old_2', 'old', 'user', 2, Date.now(), JSON.stringify({ text: '旧会话续写的新消息' }));
      db.query('UPDATE session_v2 SET time_updated = ? WHERE id = ?').run(Date.now(), 'old');
      db.close();
      const later = new Date(Date.now() + 5_000);
      utimesSync(dbPath, later, later);
      const third = spyOnMessageWrites(store);
      await collectSessionCatalog(store, options);
      expect(third.calls()).toBeGreaterThan(0);
      expect(messagesOf(store, 'opencode:old').map((row) => row.text)).toEqual(['旧会话的第一句话', '旧会话续写的新消息']);
      expect(store.countSessionMessages('opencode:fresh')).toBe(1);
      expect(store.getSessionIndexState(dbPath)).toMatchObject({ parsedBytes: statSync(dbPath).size });
    } finally {
      spy.restore();
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('kimi 的水位在 wire.jsonl 上:裁剪后位置清零,续写后整文件重读而不是只追加', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-retention-kimi-'));
    const store = openMemoryDb();
    const spy = spyOnMessageWrites(store);
    try {
      const kimiRoot = join(root, 'kimi');
      const dir = join(kimiRoot, UUID, 'agents', 'main');
      mkdirSync(dir, { recursive: true });
      const statePath = join(kimiRoot, UUID, 'state.json');
      const wirePath = join(dir, 'wire.jsonl');
      writeFileSync(statePath, JSON.stringify({ id: UUID, title: 'kimi 保留期', cwd: '/Users/test/demo', createdAt: new Date(OLD).toISOString(), updatedAt: new Date(OLD).toISOString() }));
      utimesSync(statePath, OLD / 1000, OLD / 1000);
      writeFileSync(wirePath, kimiLine('七十天前的提问'));
      utimesSync(wirePath, OLD / 1000, OLD / 1000);
      const options = isolatedOptions(root, { kimiRoot });
      await collectSessionCatalog(store, options);
      expect(spy.rows()).toBeGreaterThan(0);
      expect(store.countSessionMessages(`kimi:${UUID}`)).toBe(0);
      // 水位在正文文件上,裁剪清零的也得是它:留着完整位置的话,续写会按水位追加,旧行就永远回不来
      expect(store.getSessionIndexState(wirePath)).toMatchObject({ size: statSync(wirePath).size, parsedBytes: 0 });
      expect(store.getSessionIndexState(statePath)).toBeNull();

      appendFileSync(wirePath, kimiLine('续写之后的提问'));
      utimesSync(wirePath, Date.now() / 1000, Date.now() / 1000);
      writeFileSync(statePath, JSON.stringify({ id: UUID, title: 'kimi 保留期', cwd: '/Users/test/demo', createdAt: new Date(OLD).toISOString(), updatedAt: new Date().toISOString() }));
      utimesSync(statePath, Date.now() / 1000, Date.now() / 1000);
      spy.restore();
      await collectSessionCatalog(store, options);
      expect(messagesOf(store, `kimi:${UUID}`).map((row) => row.text)).toEqual(['七十天前的提问', '续写之后的提问']);
    } finally {
      spy.restore();
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

afterEach(() => {
  (console.error as unknown as { mockRestore?: () => void }).mockRestore?.();
});

const kimiLine = (text: string): string => `${JSON.stringify({ type: 'context.append_message', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`;

/** 与 opencode-index.test.ts 的 v2 夹具同构,两个会话:一个 75 天前,一个现在。 */
function buildOpencodeV2(path: string): void {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE session (id text primary key, title text, directory text, path text, parent_id text, time_created integer, time_updated integer);
    CREATE TABLE session_v2 (id text primary key, title text, directory text, path text, parent_id text, time_created integer, time_updated integer);
    CREATE TABLE session_message (id text primary key, session_id text, type text, seq integer, time_created integer, data text);
  `);
  db.query('INSERT INTO session_v2 VALUES (?, ?, ?, ?, NULL, ?, ?)').run('old', '旧会话', '/tmp/w', '/tmp/w', OLD, OLD);
  db.query('INSERT INTO session_v2 VALUES (?, ?, ?, ?, NULL, ?, ?)').run('fresh', '新会话', '/tmp/w', '/tmp/w', NOW, NOW);
  db.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run('msg_old_1', 'old', 'user', 1, OLD, JSON.stringify({ text: '旧会话的第一句话' }));
  db.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run('msg_fresh_1', 'fresh', 'user', 1, NOW, JSON.stringify({ text: '新会话的第一句话' }));
  db.close();
}
