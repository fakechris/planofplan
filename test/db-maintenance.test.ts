import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, openMemoryDb , SCHEMA_VERSION } from '../src/db.ts';
import { collectSessionCatalog, pathPresence } from '../src/sessions.ts';
import type { SessionMessageRow } from '../src/types.ts';

const UUID = 'abcdef01-2345-6789-abcd-ef0123456789';
const SESSION_ID = `claude:${UUID}`;

function msg(partial: Partial<SessionMessageRow> & Pick<SessionMessageRow, 'id' | 'sessionId' | 'text'>): SessionMessageRow {
  return {
    seq: 1, role: 'user', kind: 'text', toolName: null, timestamp: null,
    model: null, inputTokens: null, outputTokens: null,
    ...partial,
  };
}

describe('FTS 只索引用户可见文本', () => {
  test('tool_use 行不进索引,text 行照常可搜', () => {
    const store = openMemoryDb();
    store.upsertSessionMessages([
      msg({ id: 'm1', sessionId: SESSION_ID, seq: 1, text: '幂等化部署脚本的正文' }),
      msg({ id: 'm2', sessionId: SESSION_ID, seq: 2, role: 'tool', kind: 'tool_use', toolName: 'Edit', text: '{"file_path":"/tmp/幂等化参数.json","command":"ls"}' }),
    ]);
    const hits = store.searchSessionMessages('幂等化部署');
    expect(hits).toHaveLength(1);
    expect(hits[0].sessionId).toBe(SESSION_ID);
    // 工具入参里的 JSON 噪音不再是命中源
    expect(store.searchSessionMessages('file_path')).toHaveLength(0);
  });

  test('删除 tool_use 行不触发 FTS delete(未索引的 rowid),索引不腐化', () => {
    const store = openMemoryDb();
    store.upsertSessionMessages([
      msg({ id: 't1', sessionId: SESSION_ID, seq: 1, role: 'tool', kind: 'tool_use', toolName: 'Bash', text: '{"command":"echo hi"}' }),
      msg({ id: 'm1', sessionId: SESSION_ID, seq: 2, text: '正文锚点' }),
    ]);
    store.deleteSessionMessages(SESSION_ID);
    store.upsertSessionMessages([msg({ id: 'm2', sessionId: SESSION_ID, seq: 3, text: '重建后的正文' })]);
    expect(store.searchSessionMessages('重建后的正文')).toHaveLength(1);
    expect(store.searchSessionMessages('echo')).toHaveLength(0);
  });
});

describe('v11 FTS 瘦身迁移(模拟旧库)', () => {
  test('旧库(全量索引)升级后:消息清空、user_version=11、新写入只索 text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pop-v11-'));
    const dbPath = join(dir, 'planofplan.db');
    try {
      // 构造旧库:v10 + 无条件触发器 + 已有消息
      const old = openDb(dbPath);
      old.db.exec('DROP TRIGGER session_messages_fts_ai');
      old.db.exec('DROP TRIGGER session_messages_fts_ad');
      old.db.exec('DROP TRIGGER session_messages_fts_au');
      old.db.exec(`CREATE TRIGGER session_messages_fts_ai AFTER INSERT ON session_messages BEGIN
        INSERT INTO session_messages_fts(rowid, text) VALUES (new.rowid, new.text);
      END`);
      old.upsertSessionMessages([
        msg({ id: 'm1', sessionId: SESSION_ID, seq: 1, text: '旧库正文' }),
        // 非命令类工具:INV-900 起 shell 命令可搜,其余工具入参仍退出索引
        msg({ id: 't1', sessionId: SESSION_ID, seq: 2, role: 'tool', kind: 'tool_use', toolName: 'Edit', text: '{"file_path":"旧库工具"}' }),
      ]);
      expect(old.searchSessionMessages('旧库工具')).toHaveLength(1); // 旧行为:工具入参可搜
      old.db.exec('PRAGMA user_version = 10');
      old.db.close();

      // 重开:迁移 v11 执行——消息保留,索引只含 text 行
      const upgraded = openDb(dbPath);
      const version = (upgraded.db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
      expect(version).toBe(SCHEMA_VERSION);
      expect(upgraded.countSessionMessages()).toBe(2); // 消息不清,免重扫
      expect(upgraded.searchSessionMessages('旧库正文')).toHaveLength(1);
      expect(upgraded.searchSessionMessages('旧库工具')).toHaveLength(0); // 工具入参退出索引
      upgraded.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('库维护:孤儿水位与保留期', () => {
  function seed(root: string): { store: ReturnType<typeof openMemoryDb>; file: string } {
    const dir = join(root, 'claude', 'projects', '-Users-test-demo');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${UUID}.jsonl`);
    writeFileSync(file, `${JSON.stringify({ type: 'user', uuid: 'u1', timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: '保留期测试的正文内容' }] } })}\n`);
    return { store: openMemoryDb(), file };
  }

  function makeRoots(root: string, extra: Record<string, unknown> = {}) {
    return {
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
      devinRoot: join(root, 'missing-devin'),
      since: Date.now() - 86_400_000,
      until: Date.now() + 86_400_000,
      ...extra,
    };
  }

  test('磁盘上不存在的孤儿水位被清理', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-orphans-'));
    try {
      const { store, file } = seed(root);
      await collectSessionCatalog(store, makeRoots(root));
      expect(store.getSessionIndexState(file)).not.toBeNull();
      store.upsertSessionIndexState({
        path: '/nonexistent/gone.jsonl', mtimeMs: Date.now(), size: 10,
        parsedBytes: 10, lines: 1, parserVersion: 99,
      });
      await collectSessionCatalog(store, makeRoots(root));
      expect(store.getSessionIndexState('/nonexistent/gone.jsonl')).toBeNull();
      expect(store.getSessionIndexState(file)).not.toBeNull(); // 真文件的水位不动
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('pathPresence 只把 ENOENT/ENOTDIR 当作不存在,权限错误是 unknown', () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-presence-'));
    const locked = join(root, 'locked');
    try {
      mkdirSync(locked);
      writeFileSync(join(locked, 'f.jsonl'), 'x');
      writeFileSync(join(root, 'plain'), 'x');
      expect(pathPresence(join(locked, 'f.jsonl'))).toBe('present');
      expect(pathPresence(join(root, 'nope.jsonl'))).toBe('missing');
      expect(pathPresence(join(root, 'plain', 'child'))).toBe('missing'); // ENOTDIR
      chmodSync(locked, 0o000);
      expect(pathPresence(join(locked, 'f.jsonl'))).toBe('unknown');
    } finally {
      chmodSync(locked, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('源目录暂时无权限读取时不删会话与水位;文件真被删除才删', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-eacces-'));
    const { store, file } = seed(root);
    const dir = join(file, '..');
    try {
      await collectSessionCatalog(store, makeRoots(root));
      expect(store.getSession(SESSION_ID)).not.toBeNull();

      chmodSync(dir, 0o000);
      await collectSessionCatalog(store, makeRoots(root));
      chmodSync(dir, 0o755);
      expect(store.getSession(SESSION_ID)).not.toBeNull();
      expect(store.getSessionIndexState(file)).not.toBeNull();
      expect(store.countSessionMessages(SESSION_ID)).toBeGreaterThan(0);

      rmSync(file);
      await collectSessionCatalog(store, makeRoots(root));
      expect(store.getSession(SESSION_ID)).toBeNull();
      expect(store.getSessionIndexState(file)).toBeNull();
    } finally {
      chmodSync(dir, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('扫描对 L0 只读:fixture home 下每个文件的内容与 mtime 扫描前后不变', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-readonly-'));
    const fingerprint = (): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const entry of readdirSync(root, { recursive: true }) as string[]) {
        const path = join(root, entry);
        const st = statSync(path);
        if (!st.isFile()) continue;
        out[entry] = `${st.size}:${st.mtimeMs}:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
      }
      return out;
    };
    try {
      const { store } = seed(root);
      const before = fingerprint();
      await collectSessionCatalog(store, makeRoots(root));
      await collectSessionCatalog(store, makeRoots(root));
      expect(store.getSession(SESSION_ID)).not.toBeNull();
      expect(fingerprint()).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('保留期外的消息/touch 被裁,目录行保留,水位只清零位置(INV-4004)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-prune-'));
    try {
      const { store, file } = seed(root);
      await collectSessionCatalog(store, makeRoots(root));
      expect(store.countSessionMessages(SESSION_ID)).toBeGreaterThan(0);
      const before = store.getSessionIndexState(file)!;
      expect(before).not.toBeNull();
      // 模拟 session 变旧(复用路径不会用旧 mtime 回写 updated_at,直接老化目录行)
      store.db.exec('UPDATE sessions SET updated_at = ? WHERE id = ?', [Date.now() - 100 * 86_400_000, SESSION_ID]);
      await collectSessionCatalog(store, makeRoots(root, { messageRetentionDays: 30 }));
      expect(store.countSessionMessages(SESSION_ID)).toBe(0);
      expect(store.getSession(SESSION_ID)).not.toBeNull(); // 目录行保留
      // 水位留着只清零位置:文件没变时下一轮照常跳过,变了(续写)不能按位置续扫
      expect(store.getSessionIndexState(file)).toEqual({ ...before, parsedBytes: 0, lines: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('messageRetentionDays=0 关闭清理', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-noprune-'));
    try {
      const { store } = seed(root);
      await collectSessionCatalog(store, makeRoots(root));
      store.db.exec('UPDATE sessions SET updated_at = ? WHERE id = ?', [Date.now() - 100 * 86_400_000, SESSION_ID]);
      await collectSessionCatalog(store, makeRoots(root, { messageRetentionDays: 0 }));
      expect(store.countSessionMessages(SESSION_ID)).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('保留期外的 commit 目击不被裁剪:目击随目录行保留,deleteSession 才级联删除(INV-3331)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-prune-witness-'));
    try {
      const { store } = seed(root);
      await collectSessionCatalog(store, makeRoots(root));
      const at = Date.now() - 100 * 86_400_000;
      store.upsertSessionCommitWitnesses([{ sessionId: SESSION_ID, sha: 'ab'.repeat(4), ts: at }]);
      store.upsertSessionCommitMessageWitnesses([{ sessionId: SESSION_ID, subject: 'feat: old work', body: '', ts: at }]);
      store.db.exec('UPDATE sessions SET updated_at = ? WHERE id = ?', [at, SESSION_ID]);
      await collectSessionCatalog(store, makeRoots(root, { messageRetentionDays: 30 }));
      expect(store.countSessionMessages(SESSION_ID)).toBe(0); // 消息照旧按保留期裁
      expect(store.listCommitWitnesses().filter((w) => w.sessionId === SESSION_ID)).toHaveLength(1);
      expect(store.listCommitMessageWitnesses().filter((w) => w.sessionId === SESSION_ID)).toHaveLength(1);
      store.deleteSession(SESSION_ID);
      expect(store.listCommitWitnesses().filter((w) => w.sessionId === SESSION_ID)).toHaveLength(0);
      expect(store.listCommitMessageWitnesses().filter((w) => w.sessionId === SESSION_ID)).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('60–90 天前更新过、有 witnessed 行的会话:经 90 天启动窗口重算后仍是 witnessed(INV-3331)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-prune-recompute-'));
    const SHA_X = 'ab'.repeat(20);
    const SHA_Y = 'cd'.repeat(20);
    const SUBJECT = 'feat: old quiet work';
    const url = 'git@example.com:org/repo.git';
    try {
      const { store } = seed(root);
      await collectSessionCatalog(store, makeRoots(root));
      // 会话 75 天前活跃:当时算好的强证据行与对应的目击(sha 目击 + commit message 目击)
      const at = Date.now() - 75 * 86_400_000;
      const commitAt = new Date(at - 1_800_000).toISOString();
      store.db.exec('UPDATE sessions SET started_at = ?, updated_at = ? WHERE id = ?', [at - 3_600_000, at, SESSION_ID]);
      store.replaceSessionRepos(SESSION_ID, [{
        sessionId: SESSION_ID, role: 'work', url, root: '/repo', name: 'repo', evidenceKind: 'observed',
      }]);
      store.upsertSessionCommitWitnesses([{ sessionId: SESSION_ID, sha: SHA_X.slice(0, 8), ts: at - 1_800_000 }]);
      store.upsertSessionCommitMessageWitnesses([{ sessionId: SESSION_ID, subject: SUBJECT, body: '', ts: at - 1_800_000 }]);
      store.upsertSessionCommits([
        { sessionId: SESSION_ID, repo: url, sha: SHA_X, kind: 'witnessed', ts: at - 1_800_000, summary: 'feat: old work', fileOverlap: false, evidence: 'sha' },
        { sessionId: SESSION_ID, repo: url, sha: SHA_Y, kind: 'witnessed', ts: at - 1_800_000, summary: SUBJECT, fileOverlap: false, evidence: 'message' },
      ]);
      const commit = (sha: string, subject: string): string => [sha, commitAt, commitAt, subject, ''].join('\0') + '\0';
      const git = (args: string[]): string => {
        if (args.includes('show')) return `${SHA_X}\n${commitAt}\nfeat: old work`;
        if (args.includes('--fixed-strings')) return commit(SHA_Y, SUBJECT);
        if (args.includes('--no-walk=unsorted')) return commit(SHA_Y, SUBJECT);
        if (args.includes('log')) return `${commit(SHA_X, 'feat: old work')}${commit(SHA_Y, SUBJECT)}`;
        if (args.includes('branch')) return '';
        throw new Error(`unexpected git call: ${args.join(' ')}`);
      };
      // daemon 重启:启动扫描按 90 天窗口重算(大于 60 天的默认保留期)
      await collectSessionCatalog(store, makeRoots(root, { since: Date.now() - 90 * 86_400_000, git }));
      expect(store.listSessionCommits(SESSION_ID).map((row) => [row.sha, row.kind, row.evidence ?? null]).sort()).toEqual([
        [SHA_X, 'witnessed', 'sha'], [SHA_Y, 'witnessed', 'message'],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('写入失败不推进水位(INV-903)', () => {
  test('一个文件的消息写入失败:水位不前进、其余文件照常入库,下一轮补齐', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-writefail-'));
    try {
      const dir = join(root, 'claude', 'projects', '-Users-test-demo');
      mkdirSync(dir, { recursive: true });
      const write = (uuid: string, text: string): string => {
        const file = join(dir, `${uuid}.jsonl`);
        writeFileSync(file, `${JSON.stringify({ type: 'user', uuid: `${uuid}-u1`, timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text }] } })}\n`);
        return file;
      };
      const failing = '11111111-1111-4111-8111-111111111111';
      const healthy = '22222222-2222-4222-8222-222222222222';
      const failingFile = write(failing, '写入会失败的会话');
      const healthyFile = write(healthy, '正常入库的会话');
      const store = openMemoryDb();
      const roots = {
        claudeRoots: [join(root, 'claude', 'projects')],
        codexRoot: join(root, 'codex'), grokRoot: join(root, 'grok'), dshRoot: join(root, 'dsh'),
        kimiRoot: join(root, 'kimi'), droidRoot: join(root, 'factory'), zcodeRoot: join(root, 'zcode'),
        antigravityRoot: join(root, 'antigravity'), opencodeRoot: join(root, 'opencode'), ampRoot: join(root, 'amp'),
        since: Date.now() - 86_400_000, until: Date.now() + 86_400_000,
      };

      const upsert = store.upsertSessionMessages.bind(store);
      let failOnce = true;
      store.upsertSessionMessages = (rows) => {
        if (failOnce && rows.some((row) => row.sessionId === `claude:${failing}`)) {
          failOnce = false;
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return upsert(rows);
      };
      const errors: string[] = [];
      const consoleError = console.error;
      console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
      try {
        // git: null 关掉 commit 归因(INV-2194):本用例只测水位不变量,与归因
        // 无关;fixture 的临时目录不是 git repo,真跑 git log 在系统忙时吃满
        // 5s 超时(boundedGitRunner 的 GIT_TIMEOUT_MS),是本用例 5000.3x ms
        // 偶发失败的根因。
        await collectSessionCatalog(store, { ...roots, git: null });
      } finally {
        console.error = consoleError;
      }

      expect(store.getSessionIndexState(failingFile)).toBeNull();
      expect(store.countSessionMessages(`claude:${failing}`)).toBe(0);
      expect(store.countSessionMessages(`claude:${healthy}`)).toBeGreaterThan(0);
      expect(store.getSessionIndexState(healthyFile)).not.toBeNull();
      expect(errors.some((line) => line.includes(failingFile) && line.includes('SQLITE_BUSY'))).toBe(true);

      await collectSessionCatalog(store, { ...roots, git: null });
      expect(store.countSessionMessages(`claude:${failing}`)).toBeGreaterThan(0);
      expect(store.getSessionIndexState(failingFile)).not.toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
