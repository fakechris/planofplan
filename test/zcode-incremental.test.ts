import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryDb, type Store } from '../src/db.ts';
import { collectSessionCatalog } from '../src/sessions.ts';
import { zcodePartCounts, zcodePartStamp } from '../src/zcode-index.ts';
import { MESSAGE_PARSER_VERSION } from '../src/transcript.ts';

/**
 * zcode 的会话按变更信号增量抽取(INV-4021)。zcode 的全部会话在同一个 WAL 库里,
 * 主文件 mtime 不可信,此前每一轮都整库重抽(117 个会话 42 秒,是稳态一轮扫描
 * 几乎全部的耗时)。现在每个会话记 part 行数(索引-only 的计数)与 zcode 自己的
 * session.time_updated,上一轮之后没变的会话不重抽。原地更新(工具调用
 * pending → completed)不加行,在 zcode 里会抬 session.time_updated;每轮再用
 * 精确聚合核对一个最久没核对的会话,万一有就地更新没碰 session 行,也会被找回来。
 */
const DAY = 86_400_000;

/** Each session's commits report a hex sha built from this prefix, so a completed call leaves a sha witness. */
const SHA_PREFIX: Record<string, string> = { s1: 'a1', s2: 'b2', s3: 'c3', old: 'd4', new: 'e5' };

/** A small zcode database: the columns the extractor and the signal read. */
function buildZcodeFixture(path: string): Database {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE session (
      id text primary key, title text, directory text, path text,
      parent_id text, time_created integer, time_updated integer
    );
    CREATE TABLE message (
      id text primary key, session_id text, time_created integer, time_updated integer, data text, sequence integer
    );
    CREATE TABLE part (
      id text primary key, message_id text, session_id text,
      time_created integer, time_updated integer, data text, sequence integer
    );
    CREATE INDEX part_session_idx ON part(session_id);
  `);
  return db;
}

function addSession(db: Database, session: string, at: number): void {
  db.query('INSERT INTO session VALUES (?, ?, ?, ?, NULL, ?, ?)').run(session, `${session} 标题`, '/tmp/w', '/tmp/w', at, at);
}

function addTurn(db: Database, session: string, index: number, at: number, pending = false): void {
  db.query('INSERT INTO message VALUES (?, ?, ?, ?, ?, 0)').run(`m-${session}-${index}`, session, at, at, JSON.stringify({ role: index % 2 === 0 ? 'user' : 'assistant' }));
  if (index % 2 === 0) {
    db.query('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?, 0)').run(`p-${session}-${index}`, `m-${session}-${index}`, session, at, at,
      JSON.stringify({ type: 'text', text: `${session} 的第 ${index} 句话` }));
    return;
  }
  db.query('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?, 0)').run(`p-${session}-${index}`, `m-${session}-${index}`, session, at, at,
    JSON.stringify({ type: 'tool', tool: 'Edit', state: { input: { file_path: `/tmp/w/${session}-${index}.ts` } } }));
  // a git commit tool call: the sha comes back when the call completes, an in-place update
  db.query('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?, 1)').run(`c-${session}-${index}`, `m-${session}-${index}`, session, at, at,
    JSON.stringify(pending
      ? { type: 'tool', tool: 'bash', state: { input: { command: `git commit -m "${session} ${index}"` }, time: at } }
      : { type: 'tool', tool: 'bash', state: { input: { command: `git commit -m "${session} ${index}"` }, time: at, output: `[main ${SHA_PREFIX[session]}${index}c0ffee1] ${session} ${index}` } }));
}

/**
 * pending → completed: the same row, data rewritten, only time_updated moves.
 * zcode also touches the session row when it writes a part; `touchSession` says whether
 * this database does (the verification pass exists for the case where it does not).
 */
function completeCommit(db: Database, session: string, index: number, at: number, touchSession = true): void {
  db.query('UPDATE part SET time_updated = ?, data = ? WHERE id = ?').run(at,
    JSON.stringify({ type: 'tool', tool: 'bash', state: { input: { command: `git commit -m "${session} ${index}"` }, time: at - 5, output: `[main ${SHA_PREFIX[session]}${index}c0ffee1] ${session} ${index}` } }),
    `c-${session}-${index}`);
  if (touchSession) db.query('UPDATE session SET time_updated = ? WHERE id = ?').run(at, session);
}

describe('zcode sessions are re-extracted only when their change signal moved (INV-4021)', () => {
  function setup(): {
    dir: string; dbPath: string; db: Database; store: Store;
    scan: (extra?: Record<string, unknown>) => Promise<void>; options: (extra?: Record<string, unknown>) => Record<string, unknown>;
    writes: Map<string, number>;
  } {
    const dir = mkdtempSync(join(tmpdir(), 'pop-zcode-signal-'));
    mkdirSync(join(dir, 'db'), { recursive: true });
    const dbPath = join(dir, 'db', 'db.sqlite');
    const db = buildZcodeFixture(dbPath);
    const store = openMemoryDb();
    // which sessions a round wrote messages for
    const writes = new Map<string, number>();
    const upsert = store.upsertSessionMessages.bind(store);
    store.upsertSessionMessages = (rows) => {
      for (const row of rows) writes.set(row.sessionId, (writes.get(row.sessionId) ?? 0) + 1);
      return upsert(rows);
    };
    const options = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      since: Date.now() - 100 * DAY, until: Date.now() + 1000,
      claudeRoots: [join(dir, 'none-c')], codexRoot: join(dir, 'none-x'), grokRoot: join(dir, 'none-g'), dshRoot: join(dir, 'none-d'),
      kimiRoot: join(dir, 'none-k'), droidRoot: join(dir, 'none-f'), zcodeRoot: join(dir), antigravityRoot: join(dir, 'none-a'),
      opencodeRoot: join(dir, 'none-o'), ampRoot: join(dir, 'none-m'), workbuddyRoot: join(dir, 'none-m'), doubaoRoot: join(dir, 'none-m'),
      minimaxCodeRoot: join(dir, 'none-m'), devinRoot: join(dir, 'none-m'), claudeMemoryRoot: join(dir, 'none-cm'), codexMemoryRoot: join(dir, 'none-xm'),
      git: null, messageRetentionDays: 0, ...extra,
    });
    const scan = async (extra: Record<string, unknown> = {}): Promise<void> => {
      writes.clear();
      await collectSessionCatalog(store, options(extra));
    };
    return { dir, dbPath, db, store, scan, options, writes };
  }

  /** Everything the scan stored for one session, as comparable rows. */
  function dump(store: Store, session: string): Record<string, unknown> {
    return {
      messages: store.db.query('SELECT id, seq, role, kind, tool_name, text, timestamp FROM session_messages WHERE session_id = ? ORDER BY seq').all(session),
      touches: store.db.query('SELECT id, file_path, tool_name, op, ordinal, ts FROM session_file_touches WHERE session_id = ? ORDER BY id').all(session),
      witnesses: store.db.query('SELECT sha, ts FROM session_commit_witnesses WHERE session_id = ? ORDER BY sha').all(session),
      messageWitnesses: store.db.query('SELECT subject, body, ts FROM session_commit_message_witnesses WHERE session_id = ? ORDER BY subject, ts').all(session),
      repos: store.db.query('SELECT role, url, root, name FROM session_repos WHERE session_id = ? ORDER BY role, url').all(session),
    };
  }

  test('the cheap signal counts parts through the index; the exact stamp of one session also carries max(time_updated)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pop-zcode-sig-'));
    try {
      const db = buildZcodeFixture(join(dir, 'db.sqlite'));
      addTurn(db, 's1', 0, 1000);
      addTurn(db, 's1', 1, 2000, true);
      completeCommit(db, 's1', 1, 3000);
      addTurn(db, 's2', 0, 1500);
      expect(Object.fromEntries(zcodePartCounts(db))).toEqual({ s1: 3, s2: 1 });
      expect(zcodePartStamp(db, 's1')).toEqual({ parts: 3, partUpdated: 3000 });
      expect(zcodePartStamp(db, 's2')).toEqual({ parts: 1, partUpdated: 1500 });
      expect(zcodePartStamp(db, 'nobody')).toEqual({ parts: 0, partUpdated: 0 });
      // an older database without the column: the stamp keeps the row count, extraction still runs
      db.exec('ALTER TABLE part DROP COLUMN time_updated');
      expect(zcodePartStamp(db, 's1')).toEqual({ parts: 3, partUpdated: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the first round extracts everything and records the signal; a round where nothing moved writes nothing', async () => {
    const { db, store, scan, writes, dir } = setup();
    try {
      const now = Date.now() - 60_000;
      for (const session of ['s1', 's2']) {
        addSession(db, session, now);
        for (let i = 0; i < 4; i++) addTurn(db, session, i, now + i * 10, i % 2 === 1);
      }
      await scan();
      expect([...writes.keys()].sort()).toEqual(['zcode:s1', 'zcode:s2']);
      const states = Object.fromEntries(store.listZcodeSessionStates());
      expect(Object.keys(states).sort()).toEqual(['s1', 's2']);
      for (const state of Object.values(states)) {
        expect(state).toMatchObject({ parts: 6, partUpdated: now + 30, sessionUpdated: now, parserVersion: MESSAGE_PARSER_VERSION });
        expect(state.checkedAt).toBeGreaterThan(0);
      }
      const before = { s1: dump(store, 'zcode:s1'), s2: dump(store, 'zcode:s2') };
      expect((before.s1.messages as unknown[]).length).toBe(6);

      await scan();
      // nothing moved: no extraction; the one verification each round does finds the stamps unchanged
      expect(writes.size).toBe(0);
      expect({ s1: dump(store, 'zcode:s1'), s2: dump(store, 'zcode:s2') }).toEqual(before);
      // the catalog row is still refreshed every round
      expect(store.getSession('zcode:s1')?.title).toBe('s1 标题');
    } finally {
      store.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a new part, or an in-place update that moves time_updated and the session row, gets that session re-extracted; the result equals always re-extracting', async () => {
    const { db, store, scan, writes, options, dir } = setup();
    // the behaviour this replaces: every round re-extracts every session (its signal rows are cleared first)
    const reference = openMemoryDb();
    const fullScan = async (): Promise<void> => {
      reference.db.exec('DELETE FROM zcode_session_state');
      await collectSessionCatalog(reference, options());
    };
    try {
      const now = Date.now() - 60_000;
      for (const session of ['s1', 's2', 's3']) {
        addSession(db, session, now);
        for (let i = 0; i < 4; i++) addTurn(db, session, i, now + i * 10, i % 2 === 1);
      }
      await scan();
      await fullScan();
      expect((dump(store, 'zcode:s1').witnesses as unknown[]).length).toBe(0); // both commits still pending: no sha seen yet

      // s1 gains a turn, s2's pending commit completes in place (same rows, time_updated and session row move), s3 is untouched
      addTurn(db, 's1', 4, now + 100);
      completeCommit(db, 's2', 1, now + 200);
      await scan();
      await fullScan();
      expect([...writes.keys()].sort()).toEqual(['zcode:s1', 'zcode:s2']);
      expect(store.listZcodeSessionStates().get('s2')).toMatchObject({ parts: 6, partUpdated: now + 200, sessionUpdated: now + 200 });
      // the sha witness only exists once the call's output arrived, which is exactly the in-place update
      expect((dump(store, 'zcode:s2').witnesses as Array<{ sha: string }>).map((row) => row.sha)).toEqual(['b21c0ffee1']);
      expect((dump(store, 'zcode:s1').messages as unknown[]).length).toBe(7);

      // same rounds, always re-extracting: every table must come out the same
      for (const session of ['zcode:s1', 'zcode:s2', 'zcode:s3']) {
        expect(dump(store, session)).toEqual(dump(reference, session));
      }
      expect((dump(reference, 'zcode:s2').witnesses as unknown[]).length).toBe(1);
    } finally {
      reference.close();
      store.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an in-place update that never touches the session row is missed by the cheap signal and caught by the verification', async () => {
    const { db, store, scan, writes, dir } = setup();
    try {
      const now = Date.now() - 60_000;
      for (const session of ['s1', 's2']) {
        addSession(db, session, now);
        for (let i = 0; i < 4; i++) addTurn(db, session, i, now + i * 10, i % 2 === 1);
      }
      await scan();
      // s2's commit completes without the session row moving (not what zcode does today; the reason the check exists)
      completeCommit(db, 's2', 1, now + 200, false);
      store.db.exec("UPDATE zcode_session_state SET checked_at = 100 WHERE native_id = 's2'"); // the least recently verified
      await scan();
      expect(writes.has('zcode:s2')).toBe(true);
      expect((dump(store, 'zcode:s2').witnesses as Array<{ sha: string }>).map((row) => row.sha)).toEqual(['b21c0ffee1']);
      expect(store.listZcodeSessionStates().get('s2')).toMatchObject({ parts: 6, partUpdated: now + 200 });
      // found and re-extracted: the next round is quiet again, and the stamp now matches
      await scan();
      expect(writes.size).toBe(0);
    } finally {
      store.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the verification takes one session per round, the least recently verified first, and only stamps it when nothing moved', async () => {
    const { db, store, scan, writes, dir } = setup();
    try {
      const now = Date.now() - 60_000;
      for (const session of ['s1', 's2', 's3']) {
        addSession(db, session, now);
        addTurn(db, session, 0, now);
      }
      await scan();
      store.db.exec("UPDATE zcode_session_state SET checked_at = CASE native_id WHEN 's1' THEN 10 WHEN 's2' THEN 20 ELSE 30 END");
      const before = store.listZcodeSessionStates();
      expect([...before.values()].every((state) => state.checkedAt <= 30)).toBe(true);
      await scan();
      const after = store.listZcodeSessionStates();
      expect(writes.size).toBe(0);
      expect(after.get('s1')!.checkedAt).toBeGreaterThan(30);
      expect(after.get('s2')!.checkedAt).toBe(20);
      expect(after.get('s3')!.checkedAt).toBe(30);
    } finally {
      store.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a session whose extraction fails midway records no signal and is taken again next round', async () => {
    const { db, store, scan, writes, dir } = setup();
    const original = store.upsertSessionTouches.bind(store);
    try {
      const now = Date.now() - 60_000;
      for (const session of ['s1', 's2']) {
        addSession(db, session, now);
        for (let i = 0; i < 4; i++) addTurn(db, session, i, now + i * 10, i % 2 === 1);
      }
      await scan();
      addTurn(db, 's2', 4, now + 100);
      let failing = true;
      store.upsertSessionTouches = (touches) => {
        if (failing && touches.some((touch) => touch.sessionId === 'zcode:s2')) throw new Error('disk full');
        return original(touches);
      };
      await scan();
      // the round wrote s2's new message before it failed, but the signal stays at the previous round's value
      expect(store.listZcodeSessionStates().get('s2')?.parts).toBe(6);
      failing = false;
      await scan();
      expect(writes.get('zcode:s2')).toBeGreaterThan(0);
      expect(store.listZcodeSessionStates().get('s2')?.parts).toBe(7);
      store.upsertSessionTouches = original;
      await scan();
      expect(writes.size).toBe(0);
    } finally {
      store.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a parser version change takes every session again', async () => {
    const { db, store, scan, writes, dir } = setup();
    try {
      const now = Date.now() - 60_000;
      for (const session of ['s1', 's2']) {
        addSession(db, session, now);
        for (let i = 0; i < 2; i++) addTurn(db, session, i, now + i * 10);
      }
      await scan();
      store.db.exec('UPDATE zcode_session_state SET parser_version = 1');
      await scan();
      expect([...writes.keys()].sort()).toEqual(['zcode:s1', 'zcode:s2']);
      expect([...store.listZcodeSessionStates().values()].every((state) => state.parserVersion === MESSAGE_PARSER_VERSION)).toBe(true);
    } finally {
      store.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a session pruned outside the retention window is left alone until the window widens, then taken once', async () => {
    const { db, store, scan, writes, dir } = setup();
    try {
      const now = Date.now();
      const old = now - 70 * DAY;
      addSession(db, 'old', old);
      addSession(db, 'new', now - 1000);
      for (let i = 0; i < 2; i++) addTurn(db, 'old', i, old + i * 10);
      for (let i = 0; i < 2; i++) addTurn(db, 'new', i, now - 1000 + i * 10);

      await scan({ messageRetentionDays: 60 });
      expect(store.hasSessionMessages('zcode:old')).toBe(false); // pruned by the tail
      expect(store.hasSessionMessages('zcode:new')).toBe(true);
      await scan({ messageRetentionDays: 60 });
      expect(writes.has('zcode:old')).toBe(false);
      expect(store.hasSessionMessages('zcode:old')).toBe(false);

      await scan({ messageRetentionDays: 90 });
      expect(writes.has('zcode:old')).toBe(true);
      expect(store.hasSessionMessages('zcode:old')).toBe(true);
      await scan({ messageRetentionDays: 90 });
      expect(writes.size).toBe(0);
      expect(store.hasSessionMessages('zcode:old')).toBe(true);
    } finally {
      store.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the signal follows the session: gone from the zcode database, or deleted here, its row goes too', async () => {
    const { db, store, scan, dir } = setup();
    try {
      const now = Date.now() - 60_000;
      for (const session of ['s1', 's2', 's3']) {
        addSession(db, session, now);
        addTurn(db, session, 0, now);
      }
      await scan();
      expect([...store.listZcodeSessionStates().keys()].sort()).toEqual(['s1', 's2', 's3']);
      db.query("DELETE FROM part WHERE session_id = 's2'").run();
      db.query("DELETE FROM message WHERE session_id = 's2'").run();
      db.query("DELETE FROM session WHERE id = 's2'").run();
      await scan();
      expect([...store.listZcodeSessionStates().keys()].sort()).toEqual(['s1', 's3']);
      store.deleteSession('zcode:s1');
      expect([...store.listZcodeSessionStates().keys()].sort()).toEqual(['s3']);
    } finally {
      store.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
