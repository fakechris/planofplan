import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryDb } from '../src/db.ts';
import { collectSessionCatalog } from '../src/sessions.ts';
import { extractZcodeSession } from '../src/zcode-index.ts';
import { messagesFromZcodeDb, zcodeUserMessageClass } from '../src/transcript.ts';
import type { SessionMessageRow } from '../src/types.ts';

// zcode 会往会话里注入 user 角色的消息:系统提醒、todo 提醒、后台任务与子 agent 通知、压缩摘要。
// 原生库在 message.data.semantics 里标了来源与类别,真实用户输入是 origin=real_user / kind=user_prompt。
// 修复前这些注入全部被写成 role='user' 的索引行(INV-3672)。

// 一小时前:目录扫描末尾按 60 天保留期裁剪消息,夹具不能太旧。
const T0 = Date.now() - 3_600_000;
const SESSION = 'sess_inv3672';

interface UserMessage {
  id: string;
  text: string;
  origin?: string;
  kind?: string;
}

interface ZcodeFixture {
  root: string;
  dbPath: string;
  close(): void;
}

/** 最小化的 zcode 原生库(session / message / part,列名照原生 schema)。 */
function createZcodeDb(messages: Array<UserMessage | { id: string; text: string; assistant: true }>): ZcodeFixture {
  const root = mkdtempSync(join(tmpdir(), 'planofplan-inv3672-'));
  mkdirSync(join(root, 'db'), { recursive: true });
  const dbPath = join(root, 'db', 'db.sqlite');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE session (id text primary key, title text, directory text, path text, time_created integer, time_updated integer, parent_id text)`);
  db.exec(`CREATE TABLE message (id text primary key, session_id text, time_created integer, time_updated integer, data text, sequence integer)`);
  db.exec(`CREATE TABLE part (id text primary key, message_id text, session_id text, time_created integer, time_updated integer, data text, sequence integer)`);
  db.query('INSERT INTO session (id, time_created, time_updated, parent_id) VALUES (?, ?, ?, NULL)').run(SESSION, T0, T0 + 60_000);
  let sequence = 0;
  messages.forEach((message, index) => {
    sequence += 1;
    const created = T0 + index * 1_000;
    const data = 'assistant' in message
      ? { role: 'assistant', modelId: 'glm-5-test', time: { created, completed: created + 100 }, tokens: { input: 10, output: 5 } }
      : { role: 'user', time: { created, completed: created }, semantics: message.origin == null && message.kind == null ? undefined : { origin: message.origin, kind: message.kind } };
    const rowId = `msg-${message.id}`;
    db.query('INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)')
      .run(rowId, SESSION, created, created, JSON.stringify(data), sequence);
    db.query('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, 0)')
      .run(`part-${message.id}`, rowId, SESSION, created, created, JSON.stringify({ type: 'text', text: message.text }));
  });
  db.close();
  return { root, dbPath, close: () => rmSync(root, { recursive: true, force: true }) };
}

const PROMPT = '把 zcode 的运行时注入从用户消息里分出去';
const REMINDER = '<system-reminder>This is a reminder that your todo list is currently empty.</system-reminder>';
const TODO = 'The TodoWrite tool hasn\'t been used recently. Make sure to use it.';
const NOTIFICATION = '<task-notification><task-id>bg-1</task-id><status>completed</status></task-notification>';
const SUMMARY = 'This session is being continued from a previous conversation. The summary is: fixed the parser.';

const catalogOptions = (root: string) => ({
  since: T0 - 86_400_000,
  until: Date.now() + 1_000,
  claudeRoots: [join(root, 'missing-claude')],
  codexRoot: join(root, 'missing-codex'),
  grokRoot: join(root, 'missing-grok'),
  dshRoot: join(root, 'missing-dsh'),
  kimiRoot: join(root, 'missing-kimi'),
  droidRoot: join(root, 'missing-droid'),
  zcodeRoot: root,
  antigravityRoot: join(root, 'missing-antigravity'),
  opencodeRoot: join(root, 'missing-opencode'),
  ampRoot: join(root, 'missing-amp'),
  workbuddyRoot: join(root, 'missing-workbuddy'),
  doubaoRoot: join(root, 'missing-doubao'),
  minimaxCodeRoot: join(root, 'missing-minimax'),
});

const legacyUserRow = (sessionId: string, partId: string, seq: number, text: string): SessionMessageRow => ({
  id: `${sessionId}:${partId}`, sessionId, seq, role: 'user', kind: 'text', toolName: null,
  text, fullText: text, parserVersion: 16, timestamp: T0, model: null, inputTokens: null, outputTokens: null,
});

describe('zcode 的 user 角色消息按 semantics 分类 (INV-3672)', () => {
  test('分类规则:真实输入是 user,压缩摘要是 summary,其余运行时注入不入索引;没有标注的旧记录照旧是 user', () => {
    expect(zcodeUserMessageClass({ semantics: { origin: 'real_user', kind: 'user_prompt' } })).toBe('user');
    expect(zcodeUserMessageClass({ semantics: { origin: 'real_user' } })).toBe('user');
    expect(zcodeUserMessageClass({ semantics: { kind: 'compact_summary', origin: 'agent_runtime' } })).toBe('summary');
    for (const kind of ['system_reminder', 'todo_reminder', 'background_notification', 'subagent_notification']) {
      expect(zcodeUserMessageClass({ semantics: { origin: 'agent_runtime', kind } })).toBeNull();
    }
    // 将来新增的注入类别:只要不是 real_user / user_prompt,就不当用户原话。
    expect(zcodeUserMessageClass({ semantics: { origin: 'agent_runtime', kind: 'something_new' } })).toBeNull();
    // 没有 semantics 的旧记录、两个字段都没有的记录:行为不变。
    expect(zcodeUserMessageClass({})).toBe('user');
    expect(zcodeUserMessageClass({ semantics: null })).toBe('user');
    expect(zcodeUserMessageClass({ semantics: {} })).toBe('user');
    expect(zcodeUserMessageClass({ semantics: { origin: 7, kind: null } })).toBe('user');
  });

  const fixtureMessages = [
    { id: 'prompt', text: PROMPT, origin: 'real_user', kind: 'user_prompt' },
    { id: 'reminder', text: REMINDER, origin: 'agent_runtime', kind: 'system_reminder' },
    { id: 'todo', text: TODO, origin: 'agent_runtime', kind: 'todo_reminder' },
    { id: 'notification', text: NOTIFICATION, origin: 'agent_runtime', kind: 'background_notification' },
    { id: 'summary', text: SUMMARY, origin: 'agent_runtime', kind: 'compact_summary' },
    { id: 'legacy', text: '旧版本写入的一条用户消息' },
    { id: 'answer', text: '先看一下解析器。', assistant: true },
  ] as const;

  test('单趟抽取:只有真实输入进 user 行;压缩摘要是 role=system、kind=summary;提醒与通知不产生任何行', () => {
    const fixture = createZcodeDb([...fixtureMessages]);
    try {
      const db = new Database(fixture.dbPath, { readonly: true });
      const extracted = extractZcodeSession(db, SESSION, `zcode:${SESSION}`, null);
      db.close();

      expect(extracted.messages.map((row) => [row.id.split(':').pop(), row.role, row.kind, row.seq])).toEqual([
        ['part-prompt', 'user', 'text', 1],
        ['part-summary', 'system', 'summary', 5],
        ['part-legacy', 'user', 'text', 6],
        ['part-answer', 'assistant', 'text', 7],
      ]);
      const summary = extracted.messages.find((row) => row.kind === 'summary');
      expect(summary?.text).toBe(SUMMARY);
      expect(summary?.toolName).toBeNull();
      // seq 是 part 的序号,不因为跳过了注入而变化。
      expect(extracted.messages.find((row) => row.role === 'user' && row.text === PROMPT)?.seq).toBe(1);
    } finally {
      fixture.close();
    }
  });

  test('兜底路径 messagesFromZcodeDb 与单趟抽取同口径', () => {
    const fixture = createZcodeDb([...fixtureMessages]);
    try {
      const rows = messagesFromZcodeDb(fixture.dbPath, SESSION, `zcode:${SESSION}`);
      expect(rows.map((row) => [row.id.split(':').pop(), row.role, row.kind, row.seq])).toEqual([
        ['part-prompt', 'user', 'text', 1],
        ['part-summary', 'system', 'summary', 5],
        ['part-legacy', 'user', 'text', 6],
        ['part-answer', 'assistant', 'text', 7],
      ]);
    } finally {
      fixture.close();
    }
  });

  test('存量对账:修复前入过库的注入行被删掉,压缩摘要行改为 summary;只跑一遍;其它 provider 的行不动', async () => {
    const fixture = createZcodeDb([...fixtureMessages]);
    try {
      const store = openMemoryDb();
      const sessionId = `zcode:${SESSION}`;
      // 修复前的索引:全部是 role=user。
      const legacy = [
        legacyUserRow(sessionId, 'part-prompt', 1, PROMPT),
        legacyUserRow(sessionId, 'part-reminder', 2, REMINDER),
        legacyUserRow(sessionId, 'part-todo', 3, TODO),
        legacyUserRow(sessionId, 'part-notification', 4, NOTIFICATION),
        legacyUserRow(sessionId, 'part-summary', 5, SUMMARY),
        legacyUserRow(sessionId, 'part-legacy', 6, '旧版本写入的一条用户消息'),
      ];
      const claudeRow: SessionMessageRow = { ...legacyUserRow('claude:session-1', 'msg_1', 1, '<system-reminder>claude 的信封在入库时已经过滤</system-reminder>'), role: 'user' };
      store.upsertSessionMessages([...legacy, claudeRow]);

      await collectSessionCatalog(store, catalogOptions(fixture.root));

      const zcodeRows = store.listSessionMessagePage(sessionId, 1, 50);
      expect(zcodeRows.rows.map((row) => [row.id.split(':').pop(), row.role, row.kind])).toEqual([
        ['part-prompt', 'user', 'text'],
        ['part-summary', 'system', 'summary'],
        ['part-legacy', 'user', 'text'],
        ['part-answer', 'assistant', 'text'],
      ]);
      // read_session role=user 只剩用户原话。
      expect(store.listSessionMessagePage(sessionId, 1, 50, 'user').rows.map((row) => row.text)).toEqual([PROMPT, '旧版本写入的一条用户消息']);
      expect(store.getMaintenanceState('zcode_user_injection_reconcile_v1')).toBe('done');
      // claude 的行原样保留(本项只动 zcode)。
      expect(store.listSessionMessagePage('claude:session-1', 1, 50, 'user').rows.map((row) => row.text))
        .toEqual(['<system-reminder>claude 的信封在入库时已经过滤</system-reminder>']);

      // 再扫一遍:没有变化,也没有新的写入把删掉的行带回来。
      const before = store.listSessionMessagePage(sessionId, 1, 50).total;
      await collectSessionCatalog(store, catalogOptions(fixture.root));
      expect(store.listSessionMessagePage(sessionId, 1, 50).total).toBe(before);
      expect(store.listSessionMessagePage(sessionId, 1, 50, 'user').total).toBe(2);
    } finally {
      fixture.close();
    }
  });
});
