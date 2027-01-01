import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { openMemoryDb } from '../src/db.ts';
import {
  commitWitnessesFromOpencodeDb,
  messagesFromOpencodeDb,
  recordsFromOpencodeDb,
  touchesFromOpencodeDb,
} from '../src/opencode-session.ts';
import { extractOpencodeSessionStreaming } from '../src/opencode-index.ts';
import { collectSessionCatalog } from '../src/sessions.ts';
import { reposOfRecords } from '../src/repos.ts';

/**
 * opencode 单趟流式抽取与旧四函数的等价性(INV-1334)。
 * 夹具覆盖:同一消息内多个 part(靠 id 定序)、tool / name 两种工具名字段与 ?? 语义、
 * patch 展开与未 trim 的路径、bash 提交目击(sha 与 message 两条通道、time 的两种形态)、
 * 无效 JSON、part 为 null、孤儿 part(不进消息与 touch,但进仓库引用的原料)、
 * 以及 v2 的 session_message 形态。
 */
const T0 = Date.now() - 60_000;
const SESSION = 's1';
const SESSION_ID = 'opencode:s1';

const LEGACY_TABLES = `
  CREATE TABLE session (
    id text primary key, title text, directory text, path text,
    parent_id text, time_created integer, time_updated integer
  );
  CREATE TABLE message (id text primary key, session_id text, time_created integer, data text);
  CREATE TABLE part (
    id text primary key, message_id text, session_id text,
    time_created integer, time_updated integer, data text, sequence integer
  );
`;

function buildV1(path: string): void {
  const db = new Database(path);
  db.exec(LEGACY_TABLES);
  db.query('INSERT INTO session VALUES (?, ?, ?, ?, NULL, ?, ?)').run(SESSION, '标题', '/tmp/w', '/tmp/w', T0, T0 + 400);
  const message = (id: string, at: number, role: string): void => {
    db.query('INSERT INTO message VALUES (?, ?, ?, ?)').run(id, SESSION, at, JSON.stringify({ role }));
  };
  const part = (id: string, messageId: string, at: number, data: string): void => {
    db.query('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?, 0)').run(id, messageId, SESSION, at, at, data);
  };
  message('m1', T0, 'user');
  message('m2', T0 + 100, 'assistant');
  message('m3', T0 + 300, 'assistant');
  // 同一消息内的 part 时间相同,顺序由 part id 决定
  part('p1', 'm1', T0, JSON.stringify({ type: 'text', text: '帮我重构扫描引擎,这是一个足够长的用户消息' }));
  part('p2', 'm2', T0 + 100, JSON.stringify({ type: 'tool', tool: 'Edit', state: { input: { file_path: '/tmp/w/a.ts' }, workdir: '/tmp/w' } }));
  part('p3', 'm2', T0 + 100, JSON.stringify({ type: 'tool', tool: 'bash', state: { input: { command: 'git commit -m "fix: x"' }, output: '[main abc1234def] fix: x', time: T0 + 100 } }));
  part('p4', 'm2', T0 + 100, JSON.stringify({ type: 'tool', tool: 'bash', state: { input: { command: 'git commit -q -m "chore: silent"' } } }));
  part('p5', 'm3', T0 + 300, JSON.stringify({ type: 'patch', files: ['/tmp/w/b.ts', ' /tmp/w/c.ts '] }));
  part('p6', 'm3', T0 + 300, JSON.stringify({ type: 'reasoning', text: '想一想' }));
  part('p7', 'm3', T0 + 300, JSON.stringify({ type: 'text', text: '改好了,两个文件都更新了' }));
  part('p8', 'm3', T0 + 300, JSON.stringify({ type: 'tool', name: 'Read', state: { input: { path: '/tmp/w/d.ts' } } }));
  // 孤儿 part:消息不存在
  part('p9', 'missing', T0 + 300, JSON.stringify({ type: 'tool', tool: 'Edit', state: { input: { file_path: '/tmp/w/orphan.ts' } } }));
  part('p11', 'm3', T0 + 300, 'null');
  // tool 为空串:旧路径用 ?? ,空串不会落到 name
  part('p12', 'm3', T0 + 300, JSON.stringify({ type: 'tool', tool: '', name: 'Write', state: { input: { file_path: '/tmp/w/e.ts' } } }));
  part('p13', 'm3', T0 + 300, JSON.stringify({ type: 'tool', tool: 'bash', state: { input: { command: 'git commit -m "feat: y"' }, output: '[main 0123456789a] feat: y', time: { start: T0 + 300 } } }));
  part('p14', 'm3', T0 + 300, JSON.stringify({ type: 'tool', tool: 'bash', state: { input: { command: 'ls -la' }, output: 'total 0' } }));
  // 另一个会话:一条 JSON 损坏的 part 加一条正常的提交目击
  db.query('INSERT INTO session VALUES (?, ?, ?, ?, NULL, ?, ?)').run('s2', '坏 JSON', '/tmp/w', '/tmp/w', T0, T0 + 400);
  db.query('INSERT INTO message VALUES (?, ?, ?, ?)').run('m9', 's2', T0, JSON.stringify({ role: 'assistant' }));
  const partOf = (id: string, data: string): void => {
    db.query('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?, 0)').run(id, 'm9', 's2', T0, T0, data);
  };
  partOf('q1', JSON.stringify({ type: 'tool', tool: 'bash', state: { input: { command: 'git commit -m "good: x"' }, output: '[main fedcba98765] good: x' } }));
  partOf('q2', '{not json');
  partOf('q3', JSON.stringify({ type: 'text', text: '坏 part 之后的正文照常入索引,这一条足够长' }));
  db.close();
}

function buildV2(path: string): void {
  const db = new Database(path);
  db.exec(`${LEGACY_TABLES}
    CREATE TABLE session_v2 (
      id text primary key, title text, directory text, path text,
      parent_id text, time_created integer, time_updated integer
    );
    CREATE TABLE session_message (
      id text primary key, session_id text, type text, seq integer, time_created integer, data text
    );
  `);
  db.query('INSERT INTO session_v2 VALUES (?, ?, ?, ?, NULL, ?, ?)').run(SESSION, 'v2 标题', '/tmp/w', '/tmp/w', T0, T0 + 400);
  const row = (id: string, seq: number, type: string, data: string): void => {
    db.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run(id, SESSION, type, seq, T0 + seq, data);
  };
  row('r1', 1, 'user', JSON.stringify({ text: '把 v2 的会话也索引进来,这是一条足够长的用户消息' }));
  row('r2', 2, 'shell', JSON.stringify({ command: 'ls /tmp/w' }));
  row('r3', 3, 'assistant', JSON.stringify({
    content: [
      { type: 'text', text: '先看目录' },
      'not an object',
      null,
      { type: 'tool', name: 'Edit', state: { input: { filePath: '/tmp/w/f.ts' } } },
      { type: 'tool', state: { input: { file_path: '/tmp/w/g.ts' } } },
      { type: 'tool', name: 'bash', state: { input: { command: 'ls' } } },
      { type: 'text', text: '' },
    ],
  }));
  row('r4', 4, 'system', JSON.stringify({ text: '注入文本不入索引' }));
  row('r5', 5, 'user', '{not json');
  row('r6', 6, 'assistant', JSON.stringify({ content: [{ type: 'tool', name: 'Write', state: { input: { filePath: ' /tmp/w/h.ts ' } } }] }));
  db.close();
}

function streamingOf(path: string, nativeId: string, sessionId: string): { batches: number; maxBatch: number } & Record<string, unknown> {
  const db = new Database(path, { readonly: true });
  try {
    const messages: unknown[] = [];
    let batches = 0;
    let maxBatch = 0;
    const extracted = extractOpencodeSessionStreaming(db, nativeId, sessionId, '/tmp/w', (rows) => {
      batches += 1;
      maxBatch = Math.max(maxBatch, rows.length);
      messages.push(...rows);
    });
    return {
      batches,
      maxBatch,
      messages,
      touches: extracted.touches,
      witnesses: extracted.witnesses,
      repoRefs: extracted.repoRefs,
    };
  } finally {
    db.close();
  }
}

function legacyOf(path: string, nativeId: string, sessionId: string): Record<string, unknown> {
  const shared = new Database(path, { readonly: true });
  try {
    return {
      messages: messagesFromOpencodeDb(path, nativeId, sessionId, shared),
      touches: touchesFromOpencodeDb(path, nativeId, sessionId, '/tmp/w', shared),
      witnesses: commitWitnessesFromOpencodeDb(path, nativeId, sessionId, shared),
      repoRefs: reposOfRecords(recordsFromOpencodeDb(path, nativeId, shared)),
    };
  } finally {
    shared.close();
  }
}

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
    git: null,
    messageRetentionDays: 0,
  };
}

describe('opencode 单趟流式抽取与旧四函数等价 (INV-1334)', () => {
  // v2 会话没有 part 行,commit 目击按旧函数的口径就是空的
  for (const [label, build, hasWitnesses] of [
    ['v1 message + part', buildV1, true],
    ['v2 session_message', buildV2, false],
  ] as const) {
    test(`${label}:消息、touch、commit 目击、仓库引用与旧四函数逐字节一致`, () => {
      const dir = mkdtempSync(join(tmpdir(), 'pop-opencode-index-'));
      const path = join(dir, 'opencode.db');
      try {
        build(path);
        const streaming = streamingOf(path, SESSION, SESSION_ID);
        const legacy = legacyOf(path, SESSION, SESSION_ID);
        const { batches: _batches, maxBatch: _maxBatch, ...outputs } = streaming;
        expect(JSON.stringify(outputs)).toBe(JSON.stringify(legacy));
        // 夹具确实覆盖到了关键分支(避免"两边都空"的假等价)
        const messages = legacy.messages as Array<{ role: string; kind: string; toolName: string | null }>;
        expect(messages.length).toBeGreaterThanOrEqual(5);
        expect(messages.some((row) => row.role === 'tool')).toBe(true);
        expect(messages.some((row) => row.role === 'user')).toBe(true);
        expect((legacy.touches as unknown[]).length).toBeGreaterThanOrEqual(2);
        const witnesses = legacy.witnesses as { sha: unknown[]; message: unknown[] };
        expect(witnesses.sha.length > 0).toBe(hasWitnesses);
        expect(witnesses.message.length > 0).toBe(hasWitnesses);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test('某个 part 的 JSON 损坏:整个会话的 commit 目击为空(与旧函数一致),消息与 touch 不受影响', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pop-opencode-index-'));
    const path = join(dir, 'opencode.db');
    try {
      buildV1(path);
      const streaming = streamingOf(path, 's2', 'opencode:s2');
      const legacy = legacyOf(path, 's2', 'opencode:s2');
      const { batches: _batches, maxBatch: _maxBatch, ...outputs } = streaming;
      expect(JSON.stringify(outputs)).toBe(JSON.stringify(legacy));
      expect(legacy.witnesses).toEqual({ sha: [], message: [] });
      expect((legacy.messages as unknown[]).length).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('该会话没有 session_message 行时走 v1;有行但全被过滤时不回退', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pop-opencode-index-'));
    const path = join(dir, 'opencode.db');
    try {
      buildV1(path);
      const db = new Database(path);
      db.exec(`CREATE TABLE session_message (
        id text primary key, session_id text, type text, seq integer, time_created integer, data text
      )`);
      // 只有别的会话的行:s1 仍走 v1
      db.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run('x1', 'other', 'user', 1, T0, JSON.stringify({ text: '别的会话' }));
      db.close();
      const v1Only = streamingOf(path, SESSION, SESSION_ID);
      const { batches: _b1, maxBatch: _m1, ...v1Outputs } = v1Only;
      expect(JSON.stringify(v1Outputs)).toBe(JSON.stringify(legacyOf(path, SESSION, SESSION_ID)));

      const db2 = new Database(path);
      // s1 有行但全被过滤(reasoning / 无效 JSON):消息为空,不回退到 v1 的 part
      db2.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run('r1', SESSION, 'reasoning', 1, T0, JSON.stringify({ text: 'x' }));
      db2.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run('r2', SESSION, 'user', 2, T0, '{not json');
      db2.close();
      const filtered = streamingOf(path, SESSION, SESSION_ID);
      const { batches: _b2, maxBatch: _m2, ...filteredOutputs } = filtered;
      expect(filteredOutputs.messages).toEqual([]);
      expect(filteredOutputs.touches).toEqual([]);
      expect(JSON.stringify(filteredOutputs)).toBe(JSON.stringify(legacyOf(path, SESSION, SESSION_ID)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('消息按批回调:每批不超过 400 行,拼起来与旧函数一致', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pop-opencode-index-'));
    const path = join(dir, 'opencode.db');
    try {
      const db = new Database(path);
      db.exec(LEGACY_TABLES);
      db.query('INSERT INTO session VALUES (?, ?, ?, ?, NULL, ?, ?)').run(SESSION, '标题', '/tmp/w', '/tmp/w', T0, T0 + 400);
      db.query('INSERT INTO message VALUES (?, ?, ?, ?)').run('m1', SESSION, T0, JSON.stringify({ role: 'assistant' }));
      const insert = db.query('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?, 0)');
      for (let i = 0; i < 1_003; i += 1) {
        insert.run(`prt_${String(i).padStart(5, '0')}`, 'm1', SESSION, T0, T0, JSON.stringify({ type: 'text', text: `第 ${i} 段正文` }));
      }
      db.close();
      const streaming = streamingOf(path, SESSION, SESSION_ID);
      const legacy = legacyOf(path, SESSION, SESSION_ID);
      expect(streaming.batches).toBe(3);
      expect(streaming.maxBatch).toBe(400);
      expect(JSON.stringify(streaming.messages)).toBe(JSON.stringify(legacy.messages));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('消息回调中途抛错(写库失败)不会让同一连接上的后续抽取失效', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pop-opencode-index-'));
    const path = join(dir, 'opencode.db');
    try {
      // 1,003 个 part:第一批 400 行在游标走到一半时就回调,抛错时循环还没完
      const db = new Database(path);
      db.exec(LEGACY_TABLES);
      db.query('INSERT INTO session VALUES (?, ?, ?, ?, NULL, ?, ?)').run(SESSION, '标题', '/tmp/w', '/tmp/w', T0, T0 + 400);
      db.query('INSERT INTO message VALUES (?, ?, ?, ?)').run('m1', SESSION, T0, JSON.stringify({ role: 'assistant' }));
      const insert = db.query('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?, 0)');
      for (let i = 0; i < 1_003; i += 1) {
        insert.run(`prt_${String(i).padStart(5, '0')}`, 'm1', SESSION, T0, T0, JSON.stringify({ type: 'text', text: `第 ${i} 段正文` }));
      }
      db.close();
      const reader = new Database(path, { readonly: true });
      try {
        // 异常原样冒出去,由调用方决定事务回滚
        expect(() => extractOpencodeSessionStreaming(reader, SESSION, SESSION_ID, '/tmp/w', () => { throw new Error('disk full'); })).toThrow('disk full');
        // 同一连接上的重试照常:Bun 1.4.2 的缓存语句在 iterate 中途退出后会一直报错,
        // 这里逐语句 prepare + finalize,不受影响
        const messages: unknown[] = [];
        extractOpencodeSessionStreaming(reader, SESSION, SESSION_ID, '/tmp/w', (rows) => messages.push(...rows));
        expect(messages).toHaveLength(1_003);
        expect(JSON.stringify(messages)).toBe(JSON.stringify(legacyOf(path, SESSION, SESSION_ID).messages));
      } finally {
        reader.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('目录扫描走流式抽取后,库里落的消息 / touch / 目击与旧四函数的输出一致', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-opencode-scan-'));
    const opencodeRoot = join(root, 'opencode');
    mkdirSync(opencodeRoot, { recursive: true });
    const path = join(opencodeRoot, 'opencode.db');
    const store = openMemoryDb();
    try {
      buildV1(path);
      await collectSessionCatalog(store, isolatedOptions(root, opencodeRoot));
      const legacy = legacyOf(path, SESSION, SESSION_ID);
      const storedMessages = store.db.query(
        'SELECT seq, role, kind, tool_name, text FROM session_messages WHERE session_id = ? ORDER BY seq',
      ).all(SESSION_ID) as Array<{ seq: number; role: string; kind: string; tool_name: string | null; text: string }>;
      expect(storedMessages).toEqual((legacy.messages as Array<{ seq: number; role: string; kind: string; toolName: string | null; text: string }>)
        .map((row) => ({ seq: row.seq, role: row.role, kind: row.kind, tool_name: row.toolName, text: row.text })));
      expect(store.db.query(
        'SELECT file_path, tool_name, op, ts, ordinal FROM session_file_touches WHERE session_id = ? ORDER BY ordinal',
      ).all(SESSION_ID)).toEqual((legacy.touches as Array<{ filePath: string; toolName: string; op: string; ts: number | null; ordinal: number }>)
        .map((row) => ({ file_path: row.filePath, tool_name: row.toolName, op: row.op, ts: row.ts, ordinal: row.ordinal })));
      const witnesses = legacy.witnesses as { sha: unknown[]; message: unknown[] };
      expect(store.db.query('SELECT COUNT(*) AS n FROM session_commit_witnesses WHERE session_id = ?').get(SESSION_ID)).toEqual({ n: witnesses.sha.length });
      expect(store.db.query('SELECT COUNT(*) AS n FROM session_commit_message_witnesses WHERE session_id = ?').get(SESSION_ID)).toEqual({ n: witnesses.message.length });
      // opencode 自己带标题,目录行用它的
      expect(store.getSession(SESSION_ID)?.title).toBe('标题');
    } finally {
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
