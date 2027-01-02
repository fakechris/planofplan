import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryDb, openDb, type Store } from '../src/db.ts';
import { handleMcpBody } from '../src/mcp.ts';
import { collectSessionCatalog } from '../src/sessions.ts';
import { afterPrefix, identifierTerms } from '../src/message-query.ts';
import { searchSessionsByContent } from '../src/message-evidence.ts';
import type { SessionMessageRow, SessionRecord } from '../src/types.ts';

/**
 * 标识符精确通道与分层排名(INV-1608)。trigram 全文索引只会子串匹配:"INV-1008" 与
 * "INV-10085" 同分,7 位 sha 分不清更长的十六进制串,路径淹没在其它路径的排名里。
 * 标识符词改走实体表精确命中;会话级结果按 (tier, score) 排,每条结果说明为什么命中。
 */
const NOW = Date.now();
const SHA = 'd2741b63fbf6744e258702ac0cd3a4ddde7a929d';
const UUID = '966520b3-936c-468d-9a3d-9906407040d3';

function session(id: string): SessionRecord {
  return { id: `claude:${id}`, provider: 'claude', nativeId: id, cwd: '/tmp/w', title: null, sourceFile: null,
    startedAt: NOW - 1000, updatedAt: NOW, seenAt: NOW, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null };
}

function msg(id: string, sessionId: string, seq: number, text: string, extra: Partial<SessionMessageRow> = {}): SessionMessageRow {
  return { id, sessionId: `claude:${sessionId}`, seq, role: 'user', kind: 'text', toolName: null, text, timestamp: NOW - 100 + seq, model: null, inputTokens: null, outputTokens: null, ...extra } as SessionMessageRow;
}

/** Each entry is its own session with one message, unless the text is an array (several messages). */
function seeded(corpus: Array<[id: string, text: string | string[], extra?: Partial<SessionMessageRow>]>): Store {
  const store = openMemoryDb();
  store.upsertSessions(corpus.map(([id]) => session(id)));
  store.upsertSessionMessages(corpus.flatMap(([id, text, extra]) => (Array.isArray(text) ? text : [text]).map((t, i) => msg(`${id}-m${i}`, id, i, t, extra))));
  return store;
}

function call(store: Store, name: string, args: Record<string, unknown>): any {
  const response = handleMcpBody(store, { port: 9291, plans: [] }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const result = (response as any).result;
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

const IDENTIFIERS: Array<[id: string, text: string | string[], extra?: Partial<SessionMessageRow>]> = [
  ['a', '修了 INV-1008 的磁盘清理逻辑'],
  ['b', 'INV-10085 是另一张工单,别搞混'],
  ['c', `git checkout ${SHA} && bun test`, { role: 'tool', kind: 'tool_use', toolName: 'bash' }],
  ['d', '{"file_path":"/secret/path/file.ts","content":"INV-1008"}', { role: 'tool', kind: 'tool_use', toolName: 'Write' }],
  ['e', 'SQLiteError: database is locked'],
  ['f', 'merged PR #198 into main'],
  ['g', '引用 pop:claude:agent-1#m1@r2 作为证据'],
  ['h', '改了 src/sessions.ts:1740 这一行'],
  ['i', 'see /Users/chris/workspace/planofplan/src/db.ts for details'],
  ['j', `thread sess_${UUID} crashed`],
  ['k', 'route through planofplan/web/app.js'],
];

describe('identifier terms go through the entity channel (INV-1608)', () => {
  const sessions = (store: Store, q: string): string[] => call(store, 'message_search', { q, limit: 100 }).items.map((item: any) => item.source_ref.session_id.slice('claude:'.length));
  const first = (store: Store, q: string): any => call(store, 'message_search', { q }).items[0];

  test('INV numbers match exactly: INV-1008 does not land on INV-10085, in any case', () => {
    const store = seeded(IDENTIFIERS);
    expect(sessions(store, 'INV-1008')).toEqual(['a']);
    expect(sessions(store, 'inv-1008')).toEqual(['a']);
    expect(first(store, 'INV-1008').why).toEqual({ tier: 2, channels: ['entity'], terms: ['INV-1008'] });
    expect(call(store, 'message_search', { q: 'INV-1008' }).search_mode).toBe('entity');
    expect(first(store, 'INV-1008').snippet).toContain('«INV-1008»');
  });

  test('a short sha matches its commit by prefix, a full sha exactly; the bare uuid prefix finds the uuid', () => {
    const store = seeded(IDENTIFIERS);
    expect(sessions(store, SHA.slice(0, 7))).toEqual(['c']);
    expect(sessions(store, SHA.toUpperCase())).toEqual(['c']);
    expect(sessions(store, UUID)).toEqual(['j']);
    expect(sessions(store, UUID.slice(0, 8))).toEqual(['j']);
  });

  test('paths match exactly, by prefix (with a line number), and by the tail of an absolute path', () => {
    const store = seeded(IDENTIFIERS);
    expect(sessions(store, 'src/sessions.ts')).toEqual(['h']);
    expect(sessions(store, 'src/sessions.ts:1740')).toEqual(['h']);
    expect(sessions(store, '/Users/chris/workspace/planofplan/src/db.ts')).toEqual(['i']);
    expect(sessions(store, 'planofplan/src/db.ts')).toEqual(['i']);
    expect(sessions(store, 'web/app.js')).toEqual(['k']);
    // a prefix is an index range on the NOCASE column, so the case of the query does not matter
    expect(sessions(store, 'SRC/SESSIONS.TS')).toEqual(['h']);
  });

  test('the upper bound of a prefix range sits right after everything that starts with it', () => {
    expect(afterPrefix('d2741b6')).toBe('d2741b7');
    expect(afterPrefix('src/sessions.t')).toBe('src/sessions.u');
    expect(afterPrefix('abcdefz')).toBe('abcdef{'); // still above "abcdefz" + any text
    expect(afterPrefix('ab~')).toBe('ab\u007f');
    expect(afterPrefix('ab\u{10ffff}')).toBe('ac');
  });

  test('PR numbers, cross-system references and error classes are exact', () => {
    const store = seeded(IDENTIFIERS);
    expect(sessions(store, '#198')).toEqual(['f']);
    expect(sessions(store, 'pop:claude:agent-1#m1@r2')).toEqual(['g']);
    expect(sessions(store, 'sqliteerror')).toEqual(['e']);
  });

  test('tool inputs that are not searchable never enter the entity channel', () => {
    const store = seeded(IDENTIFIERS);
    expect(sessions(store, '/secret/path/file.ts')).toEqual([]);
    expect(store.db.query("SELECT COUNT(*) AS n FROM message_entities WHERE message_id = 'd-m0'").get()).toEqual({ n: 0 });
  });

  test('a mixed query still requires every term and says which channels found the hit', () => {
    const store = seeded(IDENTIFIERS);
    const result = call(store, 'message_search', { q: 'INV-1008 磁盘' });
    expect(result.items.map((item: any) => item.source_ref.session_id)).toEqual(['claude:a']);
    expect(result.search_mode).toBe('like_short_query+entity');
    expect(result.items[0].why).toEqual({ tier: 2, channels: ['entity', 'like'], terms: ['INV-1008', '磁盘'] });
    expect(sessions(store, 'INV-1008 不存在的词')).toEqual([]);
  });

  test('identifier terms are pulled out of the FTS plan; the rest keeps INV-899 semantics', () => {
    expect(identifierTerms('INV-1008 磁盘 #198 d2741b6').map((term) => [term.kinds, term.value, term.prefix])).toEqual([
      [['inv'], 'INV-1008', false],
      [['pr'], '#198', false],
      [['sha'], 'd2741b6', true],
    ]);
    expect(identifierTerms('部署 脚本 git status v0.1.6')).toEqual([]);
  });

  test('the web session search finds exact identifiers too and reports why', () => {
    const store = seeded(IDENTIFIERS);
    const hits = store.searchSessionMessages('INV-1008');
    expect(hits.map((hit) => hit.sessionId)).toEqual(['claude:a']);
    expect(hits[0]).toMatchObject({ count: 1, tier: 2, why: { channels: ['entity'], terms: ['INV-1008'] } });
  });
});

describe('entities follow the message rows', () => {
  test('an updated message gets its entities rewritten; deleted messages take theirs along', () => {
    const store = seeded([['a', 'INV-1008'], ['b', 'INV-1009']]);
    store.upsertSessionMessages([msg('a-m0', 'a', 0, 'now about INV-2000')]);
    expect(store.db.query("SELECT value FROM message_entities WHERE message_id = 'a-m0' ORDER BY value").all()).toEqual([{ value: 'INV-2000' }]);
    store.deleteSessionMessages('claude:b');
    expect(store.db.query("SELECT COUNT(*) AS n FROM message_entities WHERE message_id = 'b-m0'").get()).toEqual({ n: 0 });
    store.upsertSessionMessages([msg('c-m0', 'c', 0, 'INV-3000')]);
    store.upsertSessions([session('c')]);
    store.deleteSession('claude:c');
    expect(store.db.query("SELECT COUNT(*) AS n FROM message_entities WHERE message_id = 'c-m0'").get()).toEqual({ n: 0 });
  });

  test('a row that stops being searchable loses its entities', () => {
    const store = seeded([['a', 'cd /opt/x', { role: 'tool', kind: 'tool_use', toolName: 'bash' }]]);
    expect(store.db.query('SELECT value FROM message_entities').all()).toEqual([{ value: '/opt/x' }]);
    store.upsertSessionMessages([msg('a-m0', 'a', 0, 'cd /opt/x', { role: 'tool', kind: 'tool_use', toolName: 'mcp__x' })]);
    expect(store.db.query('SELECT COUNT(*) AS n FROM message_entities').get()).toEqual({ n: 0 });
  });

  test('messages indexed before the table existed: plain matching until the backfill, exact after it', () => {
    const store = seeded(IDENTIFIERS);
    store.db.exec('DELETE FROM message_entities');
    store.db.exec("DELETE FROM maintenance_state WHERE key = 'message_entities.backfill'");
    // before the backfill the entity table is empty: identifier terms are plain text, as before
    const plain = call(store, 'message_search', { q: 'INV-1008', limit: 100 });
    expect(plain.search_mode).toBe('fts5');
    expect(plain.items.map((item: any) => item.source_ref.session_id).sort()).toEqual(['claude:a', 'claude:b']);
    expect(store.backfillMessageEntities()).toBe(10); // the Write row is not searchable, nothing to extract
    expect(call(store, 'message_search', { q: 'INV-1008', limit: 100 }).items.map((item: any) => item.source_ref.session_id)).toEqual(['claude:a']);
    expect(store.backfillMessageEntities()).toBe(0); // once
  });

  test('the scan backfills legacy rows once and says so in the trace', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-1608-'));
    try {
      const claudeRoots = [join(root, 'claude', 'projects')];
      const dir = join(claudeRoots[0]!, '-tmp-w');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'abcdef01-2345-6789-abcd-ef0123456789.jsonl');
      writeFileSync(file, `${JSON.stringify({ type: 'user', uuid: 'u1', timestamp: new Date(NOW).toISOString(), message: { content: [{ type: 'text', text: 'legacy row about INV-1008' }] } })}\n`);
      utimesSync(file, NOW / 1000, NOW / 1000);
      const store = openDb(join(root, 'planofplan.db'));
      const missing = (name: string): string => join(root, `missing-${name}`);
      const options = {
        since: NOW - 86_400_000, until: NOW + 86_400_000, claudeRoots, codexRoot: missing('codex'), grokRoot: missing('grok'), dshRoot: missing('dsh'),
        kimiRoot: missing('kimi'), droidRoot: missing('factory'), zcodeRoot: missing('zcode'), antigravityRoot: missing('antigravity'),
        opencodeRoot: missing('opencode'), ampRoot: missing('amp'), workbuddyRoot: missing('workbuddy'), doubaoRoot: missing('doubao'),
        minimaxCodeRoot: missing('minimax-code'), devinRoot: missing('devin'), claudeMemoryRoot: missing('claude-memory'), codexMemoryRoot: missing('codex-memory'),
        git: null, messageRetentionDays: 0,
      };
      await collectSessionCatalog(store, options);
      expect(store.messageEntitiesReady()).toBe(true);
      // the scan wrote the row with entities already (it runs on this build); wipe them to look like a legacy row
      store.db.exec('DELETE FROM message_entities');
      store.db.exec("DELETE FROM maintenance_state WHERE key = 'message_entities.backfill'");
      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
      try {
        await collectSessionCatalog(store, options);
      } finally {
        console.error = original;
      }
      expect(store.messageEntitiesReady()).toBe(true);
      expect(store.db.query('SELECT value FROM message_entities').all()).toEqual([{ value: 'INV-1008' }]);
      store.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('session_search ranks by (tier, score) and explains itself', () => {
  // tier tests: every term is two Chinese characters, so each goes through LIKE
  const TIERS: Array<[id: string, text: string | string[]]> = [
    ['m', '磁盘清理 释放 空间'], // all three terms in one message
    ['n', ['磁盘 清理 一下', '空间 释放 出来']], // all three across two messages
    ['k', '磁盘 快满了'], // 磁盘 only
    ['l', '空间 不够'], // 空间 only
  ];
  const lines = (store: Store, q: string): string[] => (handleMcpBody(store, { port: 9291, plans: [] }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session_search', arguments: { q } } }) as any).result.content[0].text.split('\n');
  const listed = (store: Store, q: string): Array<[string, string]> => lines(store, q).filter((line) => line.startsWith('- ')).map((line) => [line.match(/\(claude:(\w+)\)/)![1]!, line.split(' — ')[1]!]);

  test('every term: tier 1, a session with all terms in one message first, each line says what hit', () => {
    const store = seeded(TIERS);
    expect(listed(store, '磁盘 空间 清理')).toEqual([
      ['m', 'tier 1 · every term in 1 message · 磁盘, 空间, 清理 (like)'],
      ['n', 'tier 1 · 磁盘 ×1, 空间 ×1, 清理 ×1 (like)'], // the terms spread over two messages
    ]);
    expect(lines(store, '磁盘 空间 清理').join('\n')).not.toContain('Note:');
  });

  test('only some terms: tier 0 fills a short list when at least two terms hit; one-term sessions are held back and counted', () => {
    const store = seeded(TIERS);
    // three terms each: n has more matching messages, so it leads; k shares two terms and follows; l shares one and is held back
    expect(listed(store, '磁盘 空间 清理 快满')).toEqual([
      ['n', 'tier 0 · 磁盘 ×1, 空间 ×1, 清理 ×1 (like)'],
      ['m', 'tier 0 · 磁盘 ×1, 空间 ×1, 清理 ×1 (like)'],
      ['k', 'tier 0 · 磁盘 ×1, 快满 ×1 (like)'],
    ]);
    const text = lines(store, '磁盘 空间 清理 快满').join('\n');
    expect(text).toContain('3 session(s) listed at tier 0 matched only some terms.');
    expect(text).toContain('1 session(s) matched fewer than the 2 terms a tier-0 match needs');
  });

  test('an identifier query puts exact hits at tier 2, above title matches', () => {
    const store = seeded([...IDENTIFIERS.slice(0, 2), ['t', '随便聊聊']]);
    store.upsertSessions([{ ...session('t'), title: 'INV-1008 相关的标题' }]);
    const text = lines(store, 'INV-1008').join('\n');
    expect(listed(store, 'INV-1008')).toEqual([['a', 'tier 2 · every term in 1 message · INV-1008 (entity)'], ['t', 'title/project match']]);
    expect(text.indexOf('(claude:a)')).toBeLessThan(text.indexOf('(claude:t)'));
    expect(text).not.toContain('(claude:b)');
  });
  test('a session whose terms are spread over messages is listed even when many sessions have them in one message', () => {
    // the Q2 shape: "磁盘 清理" has dozens of same-message sessions, and the sessions about INV-1008
    // mention 磁盘 in one message and 清理 in another
    const corpus: Array<[id: string, text: string | string[]]> = [
      ...Array.from({ length: 25 }, (_, i): [string, string] => [`s${i}`, '磁盘快满了，空间不够']), // not the query verbatim: tier 1, not 2
      ['n', ['磁盘 清理 一下', '空间 释放 出来']],
    ];
    const store = seeded(corpus);
    const result = searchSessionsByContent(store, {}, '磁盘 空间');
    expect(result.ranking).toEqual({ strict: 26, partial: 0, suppressed: 0, minTerms: 2 });
    const spread = result.sessions.find((hit) => hit.sessionId === 'claude:n')!;
    expect(spread).toMatchObject({ tier: 1, allInOneMessage: false, allTermsMessages: null, terms: ['磁盘', '空间'], channels: ['like'], termHits: [{ term: '磁盘', count: 1 }, { term: '空间', count: 1 }] });
    expect(result.sessions[25]).toBe(spread); // after the 25 that carry both terms in one message
    const text = (handleMcpBody(store, { port: 9291, plans: [] }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session_search', arguments: { q: '磁盘 空间', limit: 30 } } }) as any).result.content[0].text;
    expect(text.split('\n').filter((line: string) => line.startsWith('- ')).slice(-2).map((line: string) => line.split(' — ')[1])).toEqual([
      'tier 1 · every term in 1 message · 磁盘, 空间 (like)',
      'tier 1 · 磁盘 ×1, 空间 ×1 (like)',
    ]);
    expect(text).not.toContain('Note:');
  });

  test('partial matches are listed at tier 0 after a long every-term list, not only when that list is short', () => {
    const corpus: Array<[id: string, text: string | string[]]> = [
      ...Array.from({ length: 25 }, (_, i): [string, string] => [`s${i}`, '磁盘 空间 清理 快满']),
      ['k', '磁盘 快满了'], // two of the four terms
      ['l', '空间 不够'], // one term: held back and counted
    ];
    const store = seeded(corpus);
    const result = searchSessionsByContent(store, {}, '磁盘 空间 清理 快满');
    expect(result.ranking).toEqual({ strict: 25, partial: 1, suppressed: 1, minTerms: 2 });
    expect(result.sessions.slice(-1)[0]).toMatchObject({ sessionId: 'claude:k', tier: 0, terms: ['磁盘', '快满'] });
  });

  test('an identifier next to a short term: the scan needs the identifier in the same message for pass 1, anywhere for tier 2', () => {
    const store = seeded([...IDENTIFIERS.slice(0, 2),
      ['y', ['all about INV-1008 here', '磁盘 快满了']], // the identifier in one message, the term in another
      ['z', ['INV-1009 mentioned', '磁盘 清理 一下']], // the term only: held back
    ]);
    const result = searchSessionsByContent(store, {}, 'INV-1008 磁盘');
    expect(result.mode).toBe('like_short_query+entity');
    expect(result.ranking).toEqual({ strict: 2, partial: 0, suppressed: 1, minTerms: 2 });
    expect(result.sessions.map((hit) => [hit.sessionId, hit.tier, hit.allInOneMessage, hit.channels.join('+')])).toEqual([
      ['claude:a', 2, true, 'entity+like'],
      ['claude:y', 2, false, 'entity+like'],
    ]);
  });

  test('a short term next to a long one: FTS finds the long term, the scan for the short one visits only those sessions', () => {
    // enough unrelated sessions that the three with "git" are a small share: the scan is limited to them
    const store = seeded([
      ['q', 'git status and 回滚 in one line'],
      ['p', ['git status first', 'then 回滚 everything']],
      ['r', 'only 回滚 here'],
      ['s', 'only git here'],
      ...Array.from({ length: 30 }, (_, i): [string, string] => [`f${i}`, 'nothing to see here']),
    ]);
    const result = searchSessionsByContent(store, {}, 'git 回滚');
    expect(result.mode).toBe('fts5+like');
    expect(result.ranking).toEqual({ strict: 2, partial: 0, suppressed: 1, minTerms: 2 });
    expect(result.sessions.map((hit) => [hit.sessionId, hit.tier, hit.allInOneMessage, hit.channels.join('+')])).toEqual([
      ['claude:q', 1, true, 'fts5+like'],
      ['claude:p', 1, false, 'fts5+like'],
    ]);
  });
});
