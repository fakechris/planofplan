import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { openMemoryDb } from '../src/db.ts';
import { messagesFromRecords } from '../src/transcript.ts';
import {
  collectSessionCatalog,
  extractSessionFile,
  extractSessionRecords,
  isShortAck,
  MESSAGE_PARSER_VERSION,
  sessionKey,
  titleify,
} from '../src/sessions.ts';

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'planofplan-sessions-'));
}

function jsonl(rows: unknown[]): string {
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

describe('session catalog extractors', () => {
  test('titleify skips list markers and caps length', () => {
    expect(titleify('1. 先扫 session 目录')).toBe('先扫 session 目录');
    expect(isShortAck('可以')).toBe(true);
    expect(isShortAck('把额度页接到 session 目录')).toBe(false);
  });

  test('Claude jsonl uses filename UUID and first user text', () => {
    const root = tempRoot();
    const id = '23e499d0-0689-45b7-9a69-11f6543e430f';
    const file = join(root, `${id}.jsonl`);
    try {
      writeFileSync(file, jsonl([
        { type: 'mode', mode: 'normal', sessionId: id },
        { type: 'user', message: { content: [{ type: 'text', text: 'ok' }] } },
        { type: 'user', timestamp: '2026-08-19T01:00:00.000Z', message: { content: [{ type: 'text', text: '看一下 dsh-track 的实现' }] }, cwd: '/Users/chris/source/dsh-involute' },
      ]), 'utf8');
      const row = extractSessionFile('claude', file, Date.parse('2026-08-19T02:00:00.000Z'));
      expect(row).toMatchObject({
        id: sessionKey('claude', id),
        provider: 'claude',
        nativeId: id,
        cwd: '/Users/chris/source/dsh-involute',
        title: '看一下 dsh-track 的实现',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Codex rollout head provides id and cwd without reading the rest of the file', () => {
    const root = tempRoot();
    const id = '01a01cbe-aa74-7060-b5ca-459e22f1f284';
    const file = join(root, `rollout-2026-08-19T18-17-32-${id}.jsonl`);
    try {
      writeFileSync(file, jsonl([
        { type: 'session_meta', payload: { id, cwd: '/Users/chris/workspace/planofplan', timestamp: '2026-08-19T18:17:32.000Z' } },
        { type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '列出本机 session' }] } },
      ]), 'utf8');
      const row = extractSessionFile('codex', file, Date.parse('2026-08-19T18:20:00.000Z'));
      expect(row).toMatchObject({
        id: `codex:${id}`,
        cwd: '/Users/chris/workspace/planofplan',
        title: '列出本机 session',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Grok summary.json is the catalog source', () => {
    const root = tempRoot();
    const id = '01a01dca-bbc8-7101-b5ae-4bca7f34c894';
    const file = join(root, 'sessions', encodeURIComponent('/Users/chris/source/dsh-involute'), id, 'summary.json');
    try {
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, JSON.stringify({
        info: { id, cwd: '/Users/chris/source/dsh-involute' },
        generated_title: 'Extend dsh-track to other agent sessions',
        created_at: '2026-08-20T06:10:20.872Z',
        updated_at: '2026-08-20T06:14:14.559Z',
      }), 'utf8');
      const row = extractSessionFile('grok', file, Date.parse('2026-08-20T06:14:14.559Z'));
      expect(row).toMatchObject({
        id: `grok:${id}`,
        cwd: '/Users/chris/source/dsh-involute',
        title: 'Extend dsh-track to other agent sessions',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('DSH session header supplies cwd and first user request', () => {
    const root = tempRoot();
    const id = 'session-76764e4b-b4d9-4962-83d2-215ce6e89ccb';
    const file = join(root, '--Users-chris-source-dsh-involute--', id, 'session.jsonl');
    try {
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, jsonl([
        { type: 'session', id, cwd: '/Users/chris/source/dsh-involute', createdAt: 1787137376282 },
        { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '先落设计文档，再开 m3' }] } },
      ]), 'utf8');
      const row = extractSessionFile('dsh', file, 1787137376282);
      expect(row).toMatchObject({
        id: `dsh:${id}`,
        cwd: '/Users/chris/source/dsh-involute',
        title: '先落设计文档，再开 m3',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('DSH subagent 头部(origin + parentSession)标记 subagent 并带父 id', () => {
    const root = tempRoot();
    const parentId = 'session-c56c015a-8009-4d8d-9b03-a77423e06eeb';
    const file = join(root, '--Users-chris-source-dsh-explorer--', '004f77e4-55b2-4128-8b5b-824fbab89176', 'session.jsonl');
    try {
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, jsonl([
        { type: 'session', id: '004f77e4-55b2-4128-8b5b-824fbab89176', cwd: '/Users/chris/source/dsh/explorer', createdAt: 1786440969796, origin: 'subagent', parentSession: parentId, delegationDepth: 1 },
        { type: 'subagent/descriptor', seq: 0, data: { label: 'Deep-dive', agentProvider: 'deepseek-official' } },
      ]), 'utf8');
      const row = extractSessionFile('dsh', file, 1786440969796);
      expect(row).toMatchObject({
        origin: 'subagent',
        parentId: `dsh:${parentId}`,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('factory Worker 会话(callingSessionId)标记 subagent 并带父 id;普通会话不动', () => {
    const root = tempRoot();
    const dir = join(root, '-Users-chris-workspace-planofplan');
    try {
      mkdirSync(dir, { recursive: true });
      const worker = join(dir, '71129b6f-bc0d-46b5-b686-9d8f9f550014.jsonl');
      writeFileSync(worker, jsonl([
        { type: 'session_start', id: '71129b6f-bc0d-46b5-b686-9d8f9f550014', title: 'Worker: Research CodexBar providers', owner: 'chris', callingSessionId: '7e73b9de-b025-4bb5-94f2-a39e774dfb49', callingToolUseId: 'call_v2v5', version: 2, cwd: '/Users/chris/workspace/planofplan' },
      ]), 'utf8');
      const workerRow = extractSessionFile('factory', worker, Date.now());
      expect(workerRow).toMatchObject({
        origin: 'subagent',
        parentId: 'factory:7e73b9de-b025-4bb5-94f2-a39e774dfb49',
      });
      const plain = join(dir, '31a94f5a-23e7-409a-b228-bd7e2097befd.jsonl');
      writeFileSync(plain, jsonl([
        { type: 'session_start', id: '31a94f5a-23e7-409a-b228-bd7e2097befd', title: 'New Session', owner: 'chris', version: 2, cwd: '/Users/chris/Documents/baolijinjian' },
      ]), 'utf8');
      const plainRow = extractSessionFile('factory', plain, Date.now());
      expect(plainRow?.origin ?? 'user').toBe('user');
      expect(plainRow?.parentId ?? null).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('collectSessionCatalog upserts four providers and fills tokens from usage_records', async () => {
    const root = tempRoot();
    const store = openMemoryDb();
    const claudeId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const codexId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const grokId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const dshId = 'session-dddddddd-dddd-dddd-dddd-dddddddddddd';
    const since = Date.parse('2026-08-19T00:00:00.000Z');
    const until = Date.parse('2026-08-21T00:00:00.000Z');
    try {
      mkdirSync(join(root, 'claude'), { recursive: true });
      writeFileSync(join(root, 'claude', `${claudeId}.jsonl`), jsonl([
        { type: 'user', timestamp: '2026-08-19T12:00:00.000Z', message: { content: [{ type: 'text', text: 'Claude session' }] }, cwd: '/tmp/claude' },
      ]));
      mkdirSync(join(root, 'codex'), { recursive: true });
      writeFileSync(join(root, 'codex', `rollout-2026-08-19T12-00-00-${codexId}.jsonl`), jsonl([
        { type: 'session_meta', payload: { id: codexId, cwd: '/tmp/codex', timestamp: '2026-08-19T12:00:00.000Z' } },
      ]));
      mkdirSync(join(root, 'grok', 'sessions', 'tmp', grokId), { recursive: true });
      writeFileSync(join(root, 'grok', 'sessions', 'tmp', grokId, 'summary.json'), JSON.stringify({
        info: { id: grokId, cwd: '/tmp/grok' },
        generated_title: 'Grok session',
        created_at: '2026-08-19T12:00:00.000Z',
        updated_at: '2026-08-19T13:00:00.000Z',
      }));
      mkdirSync(join(root, 'dsh', 'ws', dshId), { recursive: true });
      writeFileSync(join(root, 'dsh', 'ws', dshId, 'session.jsonl'), jsonl([
        { type: 'session', id: dshId, cwd: '/tmp/dsh', createdAt: since + 1000 },
        { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '先落设计文档再开 session 目录' }] } },
      ]));

      store.upsertUsageRecords([{
        id: 'local:codex:1',
        day: '2026-08-19',
        timestamp: since + 2000,
        provider: 'codex',
        model: 'gpt-5',
        sessionId: codexId,
        sourceFile: join(root, 'codex', `rollout-2026-08-19T12-00-00-${codexId}.jsonl`),
        inputTokens: 10,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        outputTokens: 5,
        reasoningOutputTokens: 0,
        totalTokens: 15,
        billableTokens: null,
        estimatedCostUsd: 0.01,
        source: 'local',
        confidence: 'measured',
      }]);

      const count = await collectSessionCatalog(store, {
        since,
        until,
        claudeRoots: [join(root, 'claude')],
        codexRoot: join(root, 'codex'),
        grokRoot: join(root, 'grok'),
        dshRoot: join(root, 'dsh'),
        kimiRoot: join(root, 'missing-kimi'),
        droidRoot: join(root, 'missing-factory'),
        zcodeRoot: join(root, 'missing-zcode'),
        antigravityRoot: join(root, 'missing-antigravity'),
        opencodeRoot: join(root, 'missing-opencode'),
        ampRoot: join(root, 'missing-amp'),
        workbuddyRoot: join(root, 'missing-workbuddy'),
        doubaoRoot: join(root, 'missing-doubao'),
        minimaxCodeRoot: join(root, 'missing-minimax-code'),
        devinRoot: join(root, 'missing-devin'),
      });
      expect(count).toBeGreaterThanOrEqual(4);
      const claude = store.getSession(`claude:${claudeId}`);
      const codex = store.getSession(`codex:${codexId}`);
      const grok = store.getSession(`grok:${grokId}`);
      const dsh = store.getSession(`dsh:${dshId}`);
      expect(claude?.title).toBe('Claude session');
      expect(codex?.cwd).toBe('/tmp/codex');
      expect(codex?.totalTokens).toBe(15);
      expect(grok?.title).toBe('Grok session');
      expect(dsh?.title).toBe('先落设计文档再开 session 目录');
      expect(store.getSession('zcode:should-not-exist')).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('ZCode GUI sessions come from cli/db sqlite, not Application Support Chromium cookies', () => {
    const root = tempRoot();
    const dbPath = join(root, 'db', 'db.sqlite');
    try {
      mkdirSync(join(root, 'db'), { recursive: true });
      const db = new Database(dbPath);
      db.exec(`
        CREATE TABLE session (
          id text primary key,
          title text,
          directory text,
          path text,
          parent_id text,
          time_created integer,
          time_updated integer
        );
      `);
      db.query(`INSERT INTO session (id, title, directory, path, parent_id, time_created, time_updated)
                VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        'sess_top',
        '排查 GLM 高峰 pill',
        '/Users/chris/workspace/planofplan',
        '/Users/chris/workspace/planofplan',
        null,
        1,
        2,
      );
      db.query(`INSERT INTO session (id, title, directory, path, parent_id, time_created, time_updated)
                VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        'sess_subagent_agent_1',
        '子代理',
        '/tmp',
        '/tmp',
        'sess_top',
        1,
        2,
      );
      db.close();
      const rows = extractSessionRecords('zcode', dbPath, 3);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: 'zcode:sess_top',
        cwd: '/Users/chris/workspace/planofplan',
        title: '排查 GLM 高峰 pill',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('claude subagent discovery', () => {
  test('subagents/agent-*.jsonl 也入目录:标题取第一条用户派发消息,origin=subagent', async () => {
    const root = tempRoot();
    const store = openMemoryDb();
    const parentId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    const dir = join(root, 'claude', '-proj', parentId, 'subagents');
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'agent-a3192a0f.jsonl'), jsonl([
        { type: 'user', uuid: 'u1', timestamp: '2026-08-20T10:00:00.000Z', message: { content: [{ type: 'text', text: '请审查以下改动,重点看鉴权边界和事务完整性' }] }, cwd: '/tmp/demo' },
        { type: 'assistant', uuid: 'u2', message: { content: [{ type: 'text', text: '先看 diff' }] } },
      ]));
      await collectSessionCatalog(store, {
        since: Date.now() - 86_400_000,
        until: Date.now() + 1000,
        claudeRoots: [join(root, 'claude')],
        codexRoot: join(root, 'm1'),
        grokRoot: join(root, 'm2'),
        dshRoot: join(root, 'm3'),
        kimiRoot: join(root, 'm4'),
        droidRoot: join(root, 'm5'),
        zcodeRoot: join(root, 'm6'),
        antigravityRoot: join(root, 'm7'),
        opencodeRoot: join(root, 'm8'),
        ampRoot: join(root, 'm9'),
        workbuddyRoot: join(root, 'm9'),
        doubaoRoot: join(root, 'm9'),
        minimaxCodeRoot: join(root, 'm9'),
      });
      const row = store.getSession('claude:agent-a3192a0f');
      expect(row).not.toBeNull();
      expect(row?.title).toBe('请审查以下改动,重点看鉴权边界和事务完整性');
      expect(row?.origin).toBe('subagent');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('无 git cwd 的项目身份(目录即项目)', () => {
  test('workRepoOf:非 git cwd 兜底为路径身份;junk cwd 跳过', async () => {
    const { workRepoOf } = await import('../src/session-repos.ts');
    const home = await import('node:os').then((m) => m.homedir());
    const s = (cwd: string | null) => ({
      id: 'claude:x', provider: 'claude', nativeId: 'x', cwd, title: null, sourceFile: null,
      startedAt: null, updatedAt: Date.now(), inputTokens: 0, outputTokens: 0, totalTokens: 0,
      estimatedCostUsd: null, seenAt: Date.now(), gitRoot: null, gitUrl: null, gitName: null,
    }) as never;
    const repo = workRepoOf(s('/tmp/research-note-xyz' + ''), home);
    // /tmp 子目录是合法工作目录(只有 /tmp 本体算 junk)
    expect(repo).toMatchObject({ role: 'work', url: '/tmp/research-note-xyz', root: '/tmp/research-note-xyz', name: 'research-note-xyz' });
    expect(workRepoOf(s(home), home)).toBeNull();
    expect(workRepoOf(s('/tmp'), home)).toBeNull();
    expect(workRepoOf(s('/var/folders/ab/xyz'), home)).toBeNull();
  });

  test('存量 backfill:无 work 行的会话补路径身份,projects 物化能看见', () => {
    const store = openMemoryDb();
    store.upsertSessions([{
      id: 'claude:research1', provider: 'claude', nativeId: 'r1', cwd: '/Users/x/source/research/cabinet',
      title: '研究', sourceFile: null, startedAt: null, updatedAt: Date.now(),
      inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: null, seenAt: Date.now(),
    }]);
    expect(store.listSessionRows()[0]!.repos?.filter((r) => r.role === 'work')).toHaveLength(0);
    // 模拟 collect 的 backfill 段
    const withWork = store.sessionIdsWithWorkRepo();
    expect(withWork.size).toBe(0);
    store.appendSessionRepo({ sessionId: 'claude:research1', role: 'work', url: '/Users/x/source/research/cabinet', root: '/Users/x/source/research/cabinet', name: 'cabinet', evidenceKind: 'observed' });
    expect(store.sessionIdsWithWorkRepo().has('claude:research1')).toBe(true);
    // 幂等
    store.appendSessionRepo({ sessionId: 'claude:research1', role: 'work', url: '/Users/x/source/research/cabinet', root: '/Users/x/source/research/cabinet', name: 'cabinet', evidenceKind: 'observed' });
    const count = store.listSessionRows()[0]!.repos!.filter((r) => r.role === 'work').length;
    expect(count).toBe(1);
  });

  test('INV-2200: Claude JSONL 尾部追加无时间戳 cost-state/permission-mode/pr-link 不顶高 updatedAt', () => {
    const root = tempRoot();
    const id = 'cb755c09-d0d3-40dd-9a75-b044f6d7e5e5';
    const file = join(root, `${id}.jsonl`);
    const realMsgTs = Date.parse('2026-10-25T18:15:55.000Z');
    const bumpedMtime = Date.parse('2026-11-27T00:45:51.000Z');
    try {
      writeFileSync(file, jsonl([
        { type: 'user', timestamp: '2026-10-07T18:31:36.000Z', message: { content: [{ type: 'text', text: '对比 mreviewer' }] }, cwd: '/Users/chris/workspace/mreviewer' },
        { type: 'assistant', timestamp: '2026-10-25T18:15:55.000Z', message: { content: [{ type: 'text', text: '分析完成' }] } },
        { type: 'cost-state', sessionId: id, totalCostUSD: 1.2 },
        { type: 'permission-mode', sessionId: id, permissionMode: 'default' },
        { type: 'pr-link', timestamp: '2026-11-27T00:45:51.000Z', sessionId: id },
      ]), 'utf8');
      const row = extractSessionFile('claude', file, bumpedMtime);
      expect(row?.updatedAt).toBe(realMsgTs);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('codex rollout 的身份:文件名线程 id 与首条 session_meta (INV-3968)', () => {
  const CHILD = '0198aaaa-0000-7000-8000-000000000001';
  const PARENT = '0198bbbb-0000-7000-8000-000000000002';
  // 本机 503 个 subagent rollout 的真实形态:第 1 行是线程自己的 meta,第 2 行回放父线程的 meta
  const ownMeta = {
    type: 'session_meta',
    payload: {
      id: CHILD, cwd: '/repo/child', timestamp: '2026-12-20T10:00:00.000Z',
      source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1 } } },
    },
  };
  const parentMeta = { type: 'session_meta', payload: { id: PARENT, cwd: '/repo/parent', timestamp: '2026-12-20T09:00:00.000Z' } };
  const mtime = Date.parse('2026-12-20T10:30:00.000Z');

  test('subagent 的 rollout 以自己的线程 id 入目录、指向父会话,不被第 2 行回放的父线程 meta 覆盖', () => {
    const root = tempRoot();
    try {
      const file = join(root, `rollout-2026-12-20T10-00-00-${CHILD}.jsonl`);
      writeFileSync(file, jsonl([
        ownMeta,
        parentMeta,
        { type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '检查子任务的结果并汇总成一份报告' }] } },
      ]), 'utf8');
      const rows = extractSessionRecords('codex', file, mtime);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: `codex:${CHILD}`, nativeId: CHILD, sourceFile: file, cwd: '/repo/child',
        origin: 'subagent', parentId: `codex:${PARENT}`, title: '检查子任务的结果并汇总成一份报告',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('普通 rollout:首条 meta 与文件名一致,行为不变;文件名解析不出 id 时才退回 meta 里的 id', () => {
    const root = tempRoot();
    try {
      const file = join(root, `rollout-2026-12-20T09-00-00-${PARENT}.jsonl`);
      writeFileSync(file, jsonl([parentMeta]), 'utf8');
      const [row] = extractSessionRecords('codex', file, mtime);
      expect(row).toMatchObject({ id: `codex:${PARENT}`, nativeId: PARENT, sourceFile: file, cwd: '/repo/parent', parentId: null });
      const legacy = join(root, 'rollout.jsonl');
      writeFileSync(legacy, jsonl([{ type: 'session_meta', payload: { id: 'legacy-id', cwd: '/repo/legacy' } }]), 'utf8');
      expect(extractSessionRecords('codex', legacy, mtime)[0]).toMatchObject({ id: 'codex:legacy-id', nativeId: 'legacy-id', cwd: '/repo/legacy' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('同一线程的多个 rollout 文件(文件名 id 相同)仍归并为一个会话', () => {
    const root = tempRoot();
    try {
      mkdirSync(join(root, 'a')); mkdirSync(join(root, 'b'));
      const first = join(root, 'a', `rollout-2026-12-20T09-00-00-${PARENT}.jsonl`);
      const second = join(root, 'b', `rollout-2026-12-21T09-00-00-${PARENT}.jsonl`);
      writeFileSync(first, jsonl([parentMeta]), 'utf8');
      writeFileSync(second, jsonl([parentMeta]), 'utf8');
      const ids = [first, second].flatMap((file) => extractSessionRecords('codex', file, mtime).map((row) => row.id));
      expect(ids).toEqual([`codex:${PARENT}`, `codex:${PARENT}`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe('存量修复:旧规则入库的行整个重建 (INV-3968)', () => {
    const CHILD1 = '0198cccc-0000-7000-8000-000000000011';
    const CHILD2 = '0198cccc-0000-7000-8000-000000000012';
    const user = (text: string) => ({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text }] } });
    const assistant = (text: string) => ({ type: 'response_item', payload: { role: 'assistant', content: [{ type: 'output_text', text }] } });
    const DAY = 86_400_000;
    /** 每个provider的根都指到临时目录下:不传的根会回落到真实 home(INV-3233)。 */
    const isolatedCatalogRoots = (root: string, codexRoot: string) => ({
      codexRoot, claudeRoots: [join(root, 'claude')], droidRoot: join(root, 'droid'), zcodeRoot: join(root, 'zcode'),
      kimiRoot: join(root, 'kimi'), grokRoot: join(root, 'grok'), dshRoot: join(root, 'dsh'),
      antigravityRoot: join(root, 'antigravity'), opencodeRoot: join(root, 'opencode'), ampRoot: join(root, 'amp'),
      workbuddyRoot: join(root, 'workbuddy'), doubaoRoot: join(root, 'doubao'), minimaxCodeRoot: join(root, 'minimax'),
      devinRoot: join(root, 'devin'),
    });
    const textsOf = (store: ReturnType<typeof openMemoryDb>, sessionId: string): string[] =>
      (store.db.query('SELECT text FROM session_messages WHERE session_id = ? ORDER BY id').all(sessionId) as Array<{ text: string }>).map((row) => row.text);

    test('父会话名下的混合行删掉重建,subagent 文件各自成会话;窗口外的文件也进本轮扫描;只跑一次', async () => {
      const root = tempRoot();
      const codexRoot = join(root, 'codex');
      try {
        const dir = join(codexRoot, 'sessions', '2026', '12', '20');
        mkdirSync(dir, { recursive: true });
        const pFile = join(dir, `rollout-2026-12-20T09-00-00-${PARENT}.jsonl`);
        const f1 = join(dir, `rollout-2026-12-20T10-00-00-${CHILD1}.jsonl`);
        const f2 = join(dir, `rollout-2026-12-20T10-05-00-${CHILD2}.jsonl`);
        const pRecords = [parentMeta, user('父会话自己的提问:整理这份周报'), assistant('好的,先看数据')];
        const f1Records = [ownMeta, parentMeta, user('子任务一的提问:核对数字并给出结论'), assistant('核对完成')];
        const f2Records = [{ ...ownMeta, payload: { ...ownMeta.payload, id: CHILD2 } }, parentMeta, user('子任务二的提问:检查格式并汇总成报告'), assistant('检查完成')];
        writeFileSync(pFile, jsonl(pRecords));
        writeFileSync(f1, jsonl(f1Records));
        writeFileSync(f2, jsonl(f2Records));
        const old = Date.parse('2026-12-20T12:00:00.000Z');
        for (const file of [pFile, f1, f2]) utimesSync(file, old / 1000, old / 1000);

        const store = openMemoryDb();
        const parentId = `codex:${PARENT}`;
        // 旧规则的落库结果:三个文件都记到父 id 下,消息 id 同为 codex:<父id>:<行号>,后处理的
        // 文件覆盖先处理的;父会话行的 source_file 指向最后一个文件;三个文件的水位都是新鲜的
        store.upsertSessions([{ ...extractSessionRecords('codex', pFile, old)[0]!, sourceFile: f2 }]);
        store.upsertSessionMessages([
          ...messagesFromRecords('codex', parentId, pRecords, 1),
          ...messagesFromRecords('codex', parentId, f2Records, 1),
        ]);
        for (const [file, records] of [[pFile, pRecords], [f1, f1Records], [f2, f2Records]] as Array<[string, unknown[]]>) {
          const size = statSync(file).size;
          store.upsertSessionIndexState({ path: file, mtimeMs: old, size, parsedBytes: size, lines: records.length, parserVersion: MESSAGE_PARSER_VERSION });
        }
        const deletes: string[] = [];
        const realDelete = store.deleteSession.bind(store);
        store.deleteSession = (id: string) => { deletes.push(id); realDelete(id); };

        const since = Date.parse('2026-12-30T00:00:00.000Z'); // 窗口不含这三个文件
        const options = { ...isolatedCatalogRoots(root, codexRoot), since, until: Date.now() + DAY, git: null, messageRetentionDays: 0 };
        await collectSessionCatalog(store, options);

        const byId = Object.fromEntries(store.listSessionRows().map((row) => [row.id, row]));
        expect(byId[parentId]?.sourceFile).toBe(pFile);
        expect(byId[`codex:${CHILD1}`]).toMatchObject({ sourceFile: f1, origin: 'subagent', parentId });
        expect(byId[`codex:${CHILD2}`]?.sourceFile).toBe(f2);
        expect(textsOf(store, parentId)).toEqual(['父会话自己的提问:整理这份周报', '好的,先看数据']);
        expect(textsOf(store, `codex:${CHILD1}`)).toEqual(['子任务一的提问:核对数字并给出结论', '核对完成']);
        expect(textsOf(store, `codex:${CHILD2}`)).toEqual(['子任务二的提问:检查格式并汇总成报告', '检查完成']);
        expect(deletes).toEqual([parentId]);

        // 哨兵已落:下一轮不再删、不再重建
        await collectSessionCatalog(store, options);
        expect(deletes).toEqual([parentId]);
        expect(textsOf(store, parentId)).toHaveLength(2);
        expect(store.countSessionMessages()).toBe(6);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('父线程自己的 rollout 不在磁盘上:父会话行是 subagent 文件拼出来的幻影,删掉后不重建', async () => {
      const root = tempRoot();
      const codexRoot = join(root, 'codex');
      try {
        const dir = join(codexRoot, 'sessions', '2026', '12', '20');
        mkdirSync(dir, { recursive: true });
        const f1 = join(dir, `rollout-2026-12-20T10-00-00-${CHILD1}.jsonl`);
        const f1Records = [ownMeta, parentMeta, user('子任务一的提问:核对数字并给出结论'), assistant('核对完成')];
        writeFileSync(f1, jsonl(f1Records));
        const old = Date.parse('2026-12-20T12:00:00.000Z');
        utimesSync(f1, old / 1000, old / 1000);
        const store = openMemoryDb();
        const parentId = `codex:${PARENT}`;
        store.upsertSessions([{ ...extractSessionRecords('codex', f1, old)[0]!, id: parentId, nativeId: PARENT, origin: undefined, parentId: null }]);
        store.upsertSessionMessages(messagesFromRecords('codex', parentId, f1Records, 1));
        const size = statSync(f1).size;
        store.upsertSessionIndexState({ path: f1, mtimeMs: old, size, parsedBytes: size, lines: f1Records.length, parserVersion: MESSAGE_PARSER_VERSION });

        const since = Date.parse('2026-12-30T00:00:00.000Z');
        await collectSessionCatalog(store, { ...isolatedCatalogRoots(root, codexRoot), since, until: Date.now() + DAY, git: null, messageRetentionDays: 0 });

        const ids = store.listSessionRows().map((row) => row.id);
        expect(ids).toEqual([`codex:${CHILD1}`]);
        expect(textsOf(store, `codex:${CHILD1}`)).toEqual(['子任务一的提问:核对数字并给出结论', '核对完成']);
        expect(store.countSessionMessages()).toBe(2);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
