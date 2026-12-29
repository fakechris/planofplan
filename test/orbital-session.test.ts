/**
 * Orbital 工作区只读适配器(INV-1254)。
 *
 * fixture 按 Orbital 钉定提交 bc206f7a 的落盘格式构造(只借协议事实,不复制代码):
 * - sessions/<uuid>.jsonl:首行 role:"meta" / event:"session_start" 身份头
 *   (agent/session.py:378-389),其后一行一消息(role/content/source/timestamp,
 *   assistant 的 tool_calls 是 OpenAI 形态),meta / system / tool 行不是对话;
 * - queue.json:QueueState{version,state,items[],paused_until,pause_reason}
 *   (queue/models.py:90-111),ItemRecord / AttemptRecord(models.py:55-87);
 * - ASKS.md:一行一事件的 append-only 日志(agent/asks.py:19-32);
 * - DECISIONS.md 以 `## ` 分条、LESSONS.md 以 `N.` 分条,标题行尾带
 *   `<!--mem id:… created:… touched:… tag:…-->`(memory_entries.py:98-101,364-410)。
 * 全程只读:适配器对 orbital/ 目录零写入。
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  discoverOrbitalWorkspaces,
  extractOrbitalSession,
  foldOrbitalAsks,
  isOrbitalSessionFile,
  messagesFromOrbitalRecord,
  orbitalAgentViews,
  orbitalDataDir,
  orbitalRootsFromEnv,
  orbitalWorkspaceStatuses,
  parseOrbitalHead,
  parseOrbitalMemoryEntries,
  parseOrbitalQueue,
  readOrbitalWorkspaceStatus,
} from '../src/orbital-session.ts';
import { CATALOG_PROVIDERS, collectSessionCatalog, extractSessionFile, sessionWatchRoots } from '../src/sessions.ts';
import { getAgentStatus, resetAgentStatusCache } from '../src/agent-status.ts';
import { messagesFromRecord } from '../src/transcript.ts';
import { openMemoryDb } from '../src/db.ts';
import { createServer } from '../src/server.ts';

const SESSION_UUID = 'proj_ab12cd34';
const SESSION_FILE = `${SESSION_UUID}.jsonl`;
/** 首行身份头的时间:Python isoformat 带微秒(6 位小数),JS 只认毫秒。 */
const T0 = Date.UTC(2026, 11, 20, 10, 0, 0);
const T1 = Date.UTC(2026, 11, 20, 10, 0, 1);

function sessionLines(): Record<string, unknown>[] {
  return [
    {
      role: 'meta', event: 'session_start', session_id: 'chat-1', session_uuid: SESSION_UUID,
      origin: 'chat', provider: 'minimax', model: 'MiniMax-M3', sdk: 'openai', fallback_models: [],
      timestamp: '2026-12-20T10:00:00.000000+00:00',
    },
    {
      role: 'system', content: '[WORKSPACE MEMORY — Resume Context]\nfocus: indexing', source: 'management',
      timestamp: '2026-12-20T10:00:00.500000+00:00',
    },
    {
      role: 'user', content: 'Refactor the quokkaparse module and add tests', source: 'user',
      timestamp: '2026-12-20T10:00:01+00:00', session_id: 'chat-1', nonce: 'n1',
    },
    {
      role: 'assistant', content: 'I will start by reading the module.', source: 'management',
      timestamp: '2026-12-20T10:00:02+00:00',
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/quokkaparse.ts"}' } },
      ],
    },
    {
      role: 'tool', content: 'export function parse() {}', tool_call_id: 'call_1', source: 'management',
      timestamp: '2026-12-20T10:00:03+00:00',
    },
    {
      role: 'assistant', content: [{ type: 'text', text: 'Done; tests added.' }], source: 'management',
      timestamp: '2026-12-20T10:00:04+00:00',
    },
    { role: 'meta', event: 'model_swap', model: 'MiniMax-M3.1', timestamp: '2026-12-20T10:00:05+00:00' },
    {
      role: 'assistant', content: 'after swap', source: 'management', timestamp: '2026-12-20T10:00:06+00:00',
      tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'bash', arguments: 'ls -la' } }],
    },
  ];
}

function queueState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const attempt = (outcome: string | null, extra: Record<string, unknown> = {}) => ({
    session_id: SESSION_UUID,
    started_at: '2026-12-28T10:00:00+00:00',
    ended_at: outcome ? '2026-12-28T10:05:00+00:00' : null,
    outcome,
    summary: outcome === 'completed' ? 'shipped' : null,
    block_reason: null,
    block_reason_code: null,
    ...extra,
  });
  const item = (n: number, content: string, state: string, attempts: unknown[], extra: Record<string, unknown> = {}) => ({
    id: `item_${String(n).padStart(12, '0')}`,
    content,
    file_refs: [],
    priority: 0,
    review_before_advance: false,
    state,
    source: 'user',
    attempts,
    idempotency_key: null,
    interrupted_count: 0,
    created_at: '2026-12-28T09:00:00+00:00',
    agent: null,
    ...extra,
  });
  return {
    version: 1,
    state: 'running',
    items: [
      item(1, 'Write the migration', 'done', [attempt('completed')]),
      item(2, 'Deploy to staging', 'running', [attempt(null)]),
      item(3, 'Rotate the keys', 'blocked', [
        attempt('blocked', { block_reason: 'need owner approval', block_reason_code: 'approval_required' }),
      ], { interrupted_count: 2, agent: 'codex' }),
      item(4, 'Queued for later', 'queued', [], { priority: 3 }),
    ],
    paused_until: null,
    pause_reason: null,
    ...overrides,
  };
}

const ASKS_MD = [
  '<!--format ASKS is an append-only event log. One event per line.-->',
  '- open a1b2c3 2026-12-20 due:2026-12-30 Decide the retention window',
  '- done a1b2c3 2026-12-21 by:user "keep 90 days"',
  '- open d4e5f6 2026-12-22 Review the billing migration',
  '- dropped d4e5f6 2026-12-23 by:user "not needed"',
  '- reopen d4e5f6 2026-12-24 by:user',
  '- open Decide the logo color',
  '- done ffffff 2026-12-25 by:user "orphan close"',
  'some prose that is not an event',
  '',
].join('\n');

const DECISIONS_MD = [
  '<!--format DECISIONS entries: \'## <slug>\' then Chose / Reason / Rejected.-->',
  '# Decisions',
  '',
  '## Use SQLite for the index <!--mem id:d1 created:2026-10-01 touched:2026-11-02 tag:storage-->',
  'Chose: SQLite over Postgres.',
  'Reason: single-file, zero deps.',
  '',
  '## Ship weekly',
  'Chose: weekly releases.',
  '',
].join('\n');

const LESSONS_MD = [
  '<!--format LESSONS entries: numbered durable heuristics.-->',
  '1. Always read the watermark before rescanning. <!--mem id:l1 created:2026-10-05 touched:2026-10-05 tag:scan-->',
  '   Detail line that belongs to lesson one.',
  '2. Close files in finally blocks.',
  '',
].join('\n');

interface FixtureOptions {
  queue?: Record<string, unknown> | null;
  asks?: string;
  lines?: Record<string, unknown>[];
}

function makeWorkspace(parent: string, name: string, options: FixtureOptions = {}): string {
  const ws = join(parent, name);
  const dir = join(ws, 'orbital');
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  if (options.queue !== null) writeFileSync(join(dir, 'queue.json'), JSON.stringify(options.queue ?? queueState()));
  writeFileSync(join(dir, 'ASKS.md'), options.asks ?? ASKS_MD);
  writeFileSync(join(dir, 'DECISIONS.md'), DECISIONS_MD);
  writeFileSync(join(dir, 'LESSONS.md'), LESSONS_MD);
  const body = (options.lines ?? sessionLines()).map((l) => JSON.stringify(l)).join('\n');
  writeFileSync(join(dir, 'sessions', SESSION_FILE), body ? `${body}\n` : '');
  return ws;
}

/** 目录快照:相对路径 → 类型 / 大小 / mtime / 内容摘要。只读断言用。 */
function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      const rel = full.slice(root.length);
      if (entry.isDirectory()) {
        out[rel] = `dir:${statSync(full).mtimeMs}`;
        visit(full);
      } else {
        const st = statSync(full);
        out[rel] = `file:${st.size}:${st.mtimeMs}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`;
      }
    }
  };
  visit(root);
  return out;
}

describe('工作区识别', () => {
  let root: string;
  beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'pop-orbital-ws-')); });
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  test('根目录自身是工作区,或其直接子目录里有 orbital/ 标志目录', () => {
    const parent = join(root, 'roots');
    const direct = makeWorkspace(parent, 'direct');
    const child = makeWorkspace(parent, 'nested', { queue: null });
    mkdirSync(join(parent, 'plain', 'src'), { recursive: true }); // 没有 orbital/
    mkdirSync(join(parent, 'decoy', 'orbital', 'unrelated'), { recursive: true }); // 同名目录但没有已知文件

    const found = discoverOrbitalWorkspaces({ roots: [direct, parent], dataDir: null })
      .map((ws) => ws.workspace)
      .sort();
    expect(found).toEqual([child, direct].sort());
  });

  test('Orbital 自己的项目注册表 projects.json 给出工作区(只取 workspace / name 字段)', () => {
    const parent = join(root, 'registry');
    const ws = makeWorkspace(parent, 'regproj');
    const dataDir = join(root, 'orbital-data');
    mkdirSync(dataDir, { recursive: true });
    // 注册表记录可能带有别的字段(含历史遗留的敏感键):适配器只读 workspace / name
    writeFileSync(join(dataDir, 'projects.json'), JSON.stringify({
      proj_aaa: { project_id: 'proj_aaa', name: 'Regproj', workspace: ws, api_key: 'sk-should-not-be-read', runtime: { budget_spent_usd: 1.5 } },
      proj_bbb: { project_id: 'proj_bbb', name: 'ghost', workspace: join(parent, 'deleted') }, // 目录已不存在
      proj_ccc: { project_id: 'proj_ccc', name: 42, workspace: 7 }, // 坏类型
    }));

    const found = discoverOrbitalWorkspaces({ roots: [], dataDir });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ workspace: ws, name: 'Regproj', via: 'registry' });
  });

  test('注册表缺失 / 不是 JSON / 不是对象 → 当作没有,不抛错', () => {
    const empty = join(root, 'reg-empty');
    mkdirSync(empty, { recursive: true });
    expect(discoverOrbitalWorkspaces({ roots: [], dataDir: empty })).toEqual([]);
    const broken = join(root, 'reg-broken');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'projects.json'), '{not json');
    expect(discoverOrbitalWorkspaces({ roots: [], dataDir: broken })).toEqual([]);
    writeFileSync(join(broken, 'projects.json'), '[1,2,3]');
    expect(discoverOrbitalWorkspaces({ roots: [], dataDir: broken })).toEqual([]);
  });

  test('显式关闭注册表(dataDir: null)时不读任何默认位置', () => {
    expect(orbitalDataDir(null)).toBeNull();
    expect(orbitalDataDir('/tmp/x')).toBe('/tmp/x');
  });

  test('PLANOFPLAN_ORBITAL_ROOTS 按路径分隔符拆成候选根,空白项丢弃', () => {
    expect(orbitalRootsFromEnv({ PLANOFPLAN_ORBITAL_ROOTS: ` /a/ws :/b/parent:  ` })).toEqual(['/a/ws', '/b/parent']);
    expect(orbitalRootsFromEnv({})).toEqual([]);
  });

  test('会话文件过滤器:只认 sessions/ 下的 .jsonl,隐藏文件与临时文件不算', () => {
    expect(isOrbitalSessionFile('proj_ab12cd34.jsonl')).toBe(true);
    expect(isOrbitalSessionFile('.proj_ab12cd34.jsonl.swp')).toBe(false);
    expect(isOrbitalSessionFile('queue.json')).toBe(false);
  });
});

describe('会话索引:身份头与消息行', () => {
  let root: string;
  let ws: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'pop-orbital-sess-'));
    ws = makeWorkspace(root, 'alpha');
  });
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  test('头部解析:meta 身份头给出 nativeId / 起点时间 / 模型,标题取第一条用户输入', () => {
    const head = parseOrbitalHead(join(ws, 'orbital', 'sessions', SESSION_FILE));
    expect(head).toEqual({
      nativeId: SESSION_UUID,
      title: 'Refactor the quokkaparse module and add tests',
      startedAt: T0,
      model: 'MiniMax-M3',
      provider: 'minimax',
      origin: 'chat',
    });
  });

  test('SessionRecord:provider=orbital,id 以 session_uuid 为原生 id,cwd 是工作区根', () => {
    const row = extractOrbitalSession(join(ws, 'orbital', 'sessions', SESSION_FILE), 1_700_000_000_000)!;
    expect(row).not.toBeNull();
    expect(row).toMatchObject({
      id: `orbital:${SESSION_UUID}`,
      provider: 'orbital',
      nativeId: SESSION_UUID,
      cwd: ws,
      sourceFile: join(ws, 'orbital', 'sessions', SESSION_FILE),
      startedAt: T0,
      updatedAt: 1_700_000_000_000,
      estimatedCostUsd: null,
    });
    expect(row.title).toBe('Refactor the quokkaparse module and add tests');
    expect(extractSessionFile('orbital', join(ws, 'orbital', 'sessions', 'missing.jsonl'), 1)).toBeNull();
  });

  test('session_start 的 name 字段作标题;没有 meta 头时 nativeId 退回文件名;空文件不出会话', () => {
    const named = makeWorkspace(join(root, 'more'), 'named', {
      lines: [
        { role: 'meta', event: 'session_start', session_uuid: SESSION_UUID, name: 'Quokka refactor', timestamp: '2026-12-20T10:00:00+00:00' },
        { role: 'user', content: 'later user text', source: 'user', timestamp: '2026-12-20T10:00:01+00:00' },
      ],
    });
    expect(parseOrbitalHead(join(named, 'orbital', 'sessions', SESSION_FILE))).toMatchObject({ title: 'Quokka refactor' });

    const noMeta = makeWorkspace(join(root, 'more'), 'nometa', {
      lines: [{ role: 'user', content: 'hello without header', source: 'user', timestamp: '2026-12-20T10:00:01+00:00' }],
    });
    const row = extractOrbitalSession(join(noMeta, 'orbital', 'sessions', SESSION_FILE), 5)!;
    expect(row).toMatchObject({ nativeId: SESSION_UUID, title: 'hello without header', startedAt: T1 });

    const empty = makeWorkspace(join(root, 'more'), 'empty', { lines: [] });
    expect(extractOrbitalSession(join(empty, 'orbital', 'sessions', SESSION_FILE), 5)).toBeNull();
  });

  test('消息行:user / assistant 文本入索引,assistant 的 tool_calls 出工具行;system / tool / meta 行不是对话', () => {
    const lines = sessionLines();
    const rows = lines.flatMap((record, seq) => messagesFromRecord('orbital', 'orbital:s1', record, seq));
    expect(rows.map((r) => `${r.seq}:${r.role}:${r.kind}:${r.toolName ?? ''}:${r.text}`)).toEqual([
      '2:user:text::Refactor the quokkaparse module and add tests',
      '3:assistant:text::I will start by reading the module.',
      '3:tool:tool_use:read_file:{"path":"src/quokkaparse.ts"}',
      '5:assistant:text::Done; tests added.',
      '7:assistant:text::after swap',
      '7:tool:tool_use:bash:ls -la',
    ]);
    expect(rows[0]!.id).toBe('orbital:s1:2');
    expect(rows[2]!.id).toBe('orbital:s1:3:c0');
    expect(rows[0]!.timestamp).toBe(T1);
    // 坏行不抛错:非对象 / 缺字段 → 无消息
    expect(messagesFromOrbitalRecord('orbital:s1', {}, 0)).toEqual([]);
    expect(messagesFromOrbitalRecord('orbital:s1', { role: 'assistant', content: 42, tool_calls: 'x' }, 0)).toEqual([]);
    expect(messagesFromOrbitalRecord('orbital:s1', { role: 'assistant', content: '', tool_calls: [{ id: 'c', function: { name: 7 } }] }, 0)).toEqual([]);
  });
});

describe('队列与 ASKS 解析', () => {
  test('queue.json:运行态 + 每个条目的状态 / 尝试次数 / 末次结局 / 阻塞码', () => {
    const queue = parseOrbitalQueue(queueState())!;
    expect(queue).toMatchObject({ version: 1, state: 'running', pausedUntil: null, pauseReason: null });
    expect(queue.items.map((i) => `${i.id}:${i.state}:${i.attempts}:${i.lastOutcome ?? ''}:${i.blockReasonCode ?? ''}:${i.agent ?? ''}`)).toEqual([
      'item_000000000001:done:1:completed::',
      'item_000000000002:running:1:::',
      'item_000000000003:blocked:1:blocked:approval_required:codex',
      'item_000000000004:queued:0:::',
    ]);
    expect(queue.items[2]!.blockReason).toBe('need owner approval');
    expect(queue.items[2]!.interruptedCount).toBe(2);
    expect(queue.items[3]!.priority).toBe(3);
  });

  test('queue.json 宽容解析:非对象 → null;items 不是数组 → 空;未知字段原样忽略,未知状态不猜', () => {
    expect(parseOrbitalQueue(null)).toBeNull();
    expect(parseOrbitalQueue('nope')).toBeNull();
    expect(parseOrbitalQueue({ state: 'paused', items: 'oops', paused_until: '2026-12-29T00:00:00+00:00', pause_reason: 'budget' }))
      .toMatchObject({ state: 'paused', items: [], pausedUntil: '2026-12-29T00:00:00+00:00', pauseReason: 'budget' });
    const odd = parseOrbitalQueue({ state: 'snoozing', items: [null, 3, { content: 'x', state: 'mystery' }] })!;
    expect(odd.state).toBe('snoozing');
    expect(odd.items).toEqual([{ id: null, content: 'x', state: 'mystery', priority: null, agent: null, createdAt: null, attempts: 0, lastOutcome: null, blockReason: null, blockReasonCode: null, summary: null, lastEndedAt: null, interruptedCount: null, reviewBeforeAdvance: null }]);
  });

  test('ASKS.md 折叠:状态 = 该 id 的最后一个事件;孤儿关闭忽略;无 id 的 open 得到确定性 id', () => {
    const asks = foldOrbitalAsks(ASKS_MD);
    const synthetic = createHash('sha1').update('ask:decide the logo color').digest('hex').slice(0, 6);
    expect(asks.map((a) => `${a.id}:${a.state}:${a.text}:${a.due ?? ''}:${a.closedBy ?? ''}:${a.updated ?? ''}`)).toEqual([
      'a1b2c3:done:Decide the retention window:2026-12-30:user:2026-12-21',
      'd4e5f6:open:Review the billing migration:::2026-12-24',
      `${synthetic}:open:Decide the logo color:::`,
    ]);
    expect(asks[0]!.note).toBe('"keep 90 days"');
    expect(asks[0]!.opened).toBe('2026-12-20');
    expect(foldOrbitalAsks(null)).toEqual([]);
    expect(foldOrbitalAsks('')).toEqual([]);
  });

  test('记忆文件条目:DECISIONS 以 `## ` 分条,LESSONS 以 `N.` 分条,元数据来自行尾 <!--mem …-->', () => {
    const decisions = parseOrbitalMemoryEntries(DECISIONS_MD, 'decisions');
    expect(decisions).toHaveLength(2);
    expect(decisions[0]).toMatchObject({ id: 'd1', created: '2026-10-01', touched: '2026-11-02', tag: 'storage', title: 'Use SQLite for the index' });
    expect(decisions[0]!.body).toContain('Chose: SQLite over Postgres.');
    expect(decisions[1]).toMatchObject({ id: null, created: null, title: 'Ship weekly' });
    const lessons = parseOrbitalMemoryEntries(LESSONS_MD, 'lessons');
    expect(lessons).toHaveLength(2);
    expect(lessons[0]).toMatchObject({ id: 'l1', tag: 'scan', title: 'Always read the watermark before rescanning.' });
    expect(lessons[0]!.body).toContain('Detail line that belongs to lesson one.');
    expect(parseOrbitalMemoryEntries(null, 'decisions')).toEqual([]);
    expect(parseOrbitalMemoryEntries('no entries here', 'lessons')).toEqual([]);
  });
});

describe('工作区状态面', () => {
  let root: string;
  beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'pop-orbital-status-')); });
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  const statusOf = (ws: string) => readOrbitalWorkspaceStatus({ workspace: ws, orbitalDir: join(ws, 'orbital'), name: null, via: 'roots' });

  test('readOrbitalWorkspaceStatus 汇总队列 / asks / 记忆条目;文件缺失时为空而不是报错', () => {
    const ws = makeWorkspace(root, 'full');
    const status = statusOf(ws);
    expect(status.workspace).toBe(ws);
    expect(status.queue!.state).toBe('running');
    expect(status.asks.map((a) => a.state)).toEqual(['done', 'open', 'open']);
    expect(status.decisions).toHaveLength(2);
    expect(status.lessons).toHaveLength(2);

    const bare = join(root, 'bare');
    mkdirSync(join(bare, 'orbital', 'sessions'), { recursive: true });
    const empty = statusOf(bare);
    expect(empty).toMatchObject({ queue: null, asks: [], decisions: [], lessons: [] });
  });

  test('六态映射:running → working;blocked → needs-you;paused → needs-you;刚完成 → review;只剩 open ask → needs-you;空闲 → 不进槽位', () => {
    const parent = join(root, 'map');
    const views = (queue: Record<string, unknown> | null, asks?: string, now?: number) =>
      orbitalAgentViews(statusOf(makeWorkspace(parent, `ws${Math.random().toString(36).slice(2)}`, { queue, asks })), now);

    const runningOnly = queueState({ items: [{ id: 'item_r', content: 'Deploy to staging', state: 'running', attempts: [] }] });
    expect(views(runningOnly)[0]).toMatchObject({ source: 'orbital', state: 1, progress: 255, text: 'Deploy to staging' });
    expect(views(runningOnly)[0]!.name.length).toBeLessThanOrEqual(16);

    // blocked 条目优先于 running:用户得知道有事情卡住了
    const blockedOnly = queueState({ items: [{ id: 'item_b', content: 'Rotate', state: 'blocked', attempts: [] }] });
    expect(views(blockedOnly)[0]).toMatchObject({ state: 2, text: 'blocked: Rotate' });

    expect(views(queueState({ state: 'paused', pause_reason: 'user', items: [] }))[0]).toMatchObject({ state: 2, text: 'paused: user' });
    expect(views(queueState({ state: 'paused', pause_reason: null, paused_until: '2026-12-29T00:00:00+00:00', items: [] }))[0])
      .toMatchObject({ state: 2, text: 'paused: until 2026-12-29 00:00' });

    // 全部完成:10 分钟内 → review;更早 → 无视图;但还有 open ask → needs-you
    const now = Date.parse('2026-12-28T10:08:00Z');
    const allDone = queueState({ state: 'idle', items: [{ id: 'item_d', content: 'Write the migration', state: 'done', attempts: [{ started_at: '2026-12-28T10:00:00+00:00', ended_at: '2026-12-28T10:05:00+00:00', outcome: 'completed' }] }] });
    expect(views(allDone, '- nothing here\n', now)[0]).toMatchObject({ state: 3, text: 'done: Write the migration' });
    expect(views(allDone, '- nothing here\n', Date.parse('2026-12-30T10:08:00Z'))).toEqual([]);
    expect(views(allDone, ASKS_MD, Date.parse('2026-12-30T10:08:00Z'))[0]).toMatchObject({ state: 2 });
    expect(views(allDone, ASKS_MD, Date.parse('2026-12-30T10:08:00Z'))[0]!.text.startsWith('asks: 2 open — Review the billing migration'.slice(0, 32))).toBe(true);

    expect(views(null, '- nothing here\n')).toEqual([]);
  });

  test('同名工作区(不同父目录)得到可区分的名字,不会在槽位表里互相顶掉', () => {
    const parent = join(root, 'dup');
    makeWorkspace(join(parent, 'one'), 'api');
    makeWorkspace(join(parent, 'two'), 'api');
    const statuses = orbitalWorkspaceStatuses({ roots: [join(parent, 'one'), join(parent, 'two')], dataDir: null });
    const names = statuses.map((s) => s.name).sort();
    expect(names).toEqual(['one/api', 'two/api']);
    const views = statuses.flatMap((s) => orbitalAgentViews(s));
    expect(new Set(views.map((v) => v.name)).size).toBe(2);
  });

  test('orbitalWorkspaceStatuses 把发现的工作区逐个汇总;注册表来源与根来源合并去重', () => {
    const parent = join(root, 'multi');
    makeWorkspace(parent, 'one');
    makeWorkspace(parent, 'two', { queue: null });
    const statuses = orbitalWorkspaceStatuses({ roots: [parent], dataDir: null });
    expect(statuses.map((s) => s.workspace.split('/').pop()).sort()).toEqual(['one', 'two']);
    expect(statuses.find((s) => s.workspace.endsWith('/two'))!.queue).toBeNull();
  });

  test('/api/agent-status 把 orbital 作为一路源;禁用名 orbital 可临时关掉', async () => {
    resetAgentStatusCache();
    const parent = join(root, 'agent');
    makeWorkspace(parent, 'live', { queue: queueState({ items: [{ id: 'item_r', content: 'Deploy to staging', state: 'running', attempts: [] }] }) });
    const snap = await getAgentStatus({ home: join(root, 'no-home'), orbitalRoots: [parent], orbitalDataDir: null, force: true, disabled: 'dsh,opencode,claude,codex,kimi,zcode,amp,droid,grok,agy' });
    const orbital = snap.slots.filter((s) => s.occupied && s.source === 'orbital');
    expect(orbital).toHaveLength(1);
    expect(orbital[0]).toMatchObject({ stateName: 'working', text: 'Deploy to staging' });

    resetAgentStatusCache();
    const off = await getAgentStatus({ home: join(root, 'no-home'), orbitalRoots: [parent], orbitalDataDir: null, force: true, disabled: 'orbital' });
    expect(off.slots.some((s) => s.occupied && s.source === 'orbital')).toBe(false);
  });

  test('GET /api/orbital 返回逐工作区的队列、asks 与记忆条目计数(只读)', async () => {
    const parent = join(root, 'api');
    makeWorkspace(parent, 'apiws');
    const store = openMemoryDb();
    const app = createServer(store, {} as never, { port: 9291, plans: [] }, { orbitalRoots: [parent], orbitalDataDir: null });
    const res = await app.request('/api/orbital');
    expect(res.status).toBe(200);
    const body = await res.json() as { workspaces: Array<Record<string, unknown>> };
    expect(body.workspaces).toHaveLength(1);
    expect(body.workspaces[0]).toMatchObject({ name: 'apiws', via: 'roots', openAsks: 2, decisions: 2, lessons: 2 });
    expect((body.workspaces[0]!.queue as { state: string; items: unknown[] })).toMatchObject({ state: 'running' });
    expect((body.workspaces[0]!.queue as { items: unknown[] }).items).toHaveLength(4);
    expect((body.workspaces[0]!.asks as Array<{ state: string }>).map((a) => a.state)).toEqual(['done', 'open', 'open']);
    store.db.close();
  });
});

describe('端到端:扫描器纳入索引 + 只读断言', () => {
  let root: string;
  let parent: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'pop-orbital-e2e-'));
    parent = join(root, 'work');
    makeWorkspace(parent, 'e2e');
  });
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  // 其余提供方的根全部指到临时目录下不存在的位置:不碰本机真实 L0
  const options = () => ({
    orbitalRoots: [parent],
    orbitalDataDir: null as string | null,
    claudeRoots: [join(root, 'claude')],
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
    git: null,
  });

  test('orbital 在目录提供方表里', () => {
    expect(CATALOG_PROVIDERS).toContain('orbital');
  });

  test('含 orbital/ 的工作区被纳入会话索引,消息进 FTS;增量追加只索引新行', async () => {
    const store = openMemoryDb();
    try {
      await collectSessionCatalog(store, options());

      const rows = store.listSessionRows().filter((r) => r.provider === 'orbital');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: `orbital:${SESSION_UUID}`, cwd: join(parent, 'e2e'), title: 'Refactor the quokkaparse module and add tests' });
      const shape = () => (store.db.query('SELECT role, kind FROM session_messages WHERE session_id = ? ORDER BY seq, kind, id').all(rows[0]!.id) as Array<{ role: string; kind: string }>)
        .map((m) => `${m.role}:${m.kind}`);
      expect(shape()).toEqual(['user:text', 'assistant:text', 'tool:tool_use', 'assistant:text', 'assistant:text', 'tool:tool_use']);
      expect(store.searchSessionMessages('quokkaparse')).toHaveLength(1);
      // tool_result 正文与注入的 system 记忆块刻意不入索引
      expect(store.searchSessionMessages('WORKSPACE')).toHaveLength(0);
      expect(store.searchSessionMessages('export')).toHaveLength(0);

      // 追加一行:只解析新增部分,水位前进
      const file = join(parent, 'e2e', 'orbital', 'sessions', SESSION_FILE);
      const state1 = store.getSessionIndexState(file)!;
      const extra = { role: 'user', content: 'follow up about zebrafinch', source: 'user', timestamp: '2026-12-20T10:00:07+00:00' };
      writeFileSync(file, `${readFileSync(file, 'utf8')}${JSON.stringify(extra)}\n`);
      // 从这里起的快照才是只读断言的基线:上面这一行是测试自己写的
      const mid = snapshotTree(root);
      await collectSessionCatalog(store, options());
      expect(store.countSessionMessages(rows[0]!.id)).toBe(7);
      expect(store.searchSessionMessages('zebrafinch')).toHaveLength(1);
      const state2 = store.getSessionIndexState(file)!;
      expect(state2.lines).toBe(state1.lines + 1);
      expect(state2.size).toBeGreaterThan(state1.size);

      // 未变化:水位不动
      await collectSessionCatalog(store, options());
      expect(store.getSessionIndexState(file)).toEqual(state2);

      // 扫描前后 orbital/ 目录(连同 queue / ASKS / 记忆文件)的内容与 mtime 零变化
      expect(snapshotTree(root)).toEqual(mid);
    } finally {
      store.db.close();
    }
  });

  test('坏文件只丢该文件,不阻塞整轮扫描;队列 / asks 文件损坏也不影响会话索引', async () => {
    const parent2 = join(root, 'tolerant');
    const good = makeWorkspace(parent2, 'good');
    mkdirSync(join(parent2, 'bad', 'orbital', 'sessions'), { recursive: true });
    writeFileSync(join(parent2, 'bad', 'orbital', 'sessions', 'broken.jsonl'), '{"role":"user","content":"truncated js');
    writeFileSync(join(parent2, 'bad', 'orbital', 'queue.json'), '{not json');
    writeFileSync(join(parent2, 'bad', 'orbital', 'ASKS.md'), '- open');
    mkdirSync(join(parent2, 'bad', 'orbital', 'sessions', 'nested'), { recursive: true });
    writeFileSync(join(parent2, 'bad', 'orbital', 'sessions', 'nested', 'deep.jsonl'), '{}\n');

    const store = openMemoryDb();
    try {
      await collectSessionCatalog(store, { ...options(), orbitalRoots: [parent2] });
      const rows = store.listSessionRows().filter((r) => r.provider === 'orbital');
      expect(rows.map((r) => r.nativeId).sort()).toEqual([SESSION_UUID, 'broken', 'deep'].sort());
      const statuses = orbitalWorkspaceStatuses({ roots: [parent2], dataDir: null });
      expect(statuses.find((s) => s.workspace === good)!.queue).not.toBeNull();
      const bad = statuses.find((s) => s.workspace.endsWith('/bad'))!;
      expect(bad.queue).toBeNull();
      expect(bad.asks).toEqual([]);
    } finally {
      store.db.close();
    }
  });

  test('适配器源码不含任何写文件 API(只读的静态断言)', () => {
    const source = readFileSync(join(import.meta.dir, '..', 'src', 'orbital-session.ts'), 'utf8');
    for (const api of [
      'writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'unlinkSync', 'renameSync', 'copyFileSync',
      'createWriteStream', 'utimesSync', 'chmodSync', 'writeSync', 'truncateSync', 'symlinkSync', 'writeFile', 'appendFile',
    ]) {
      expect(source.includes(`${api}(`)).toBe(false);
    }
    // 读文件头要开 fd:只允许只读方式打开
    const opens = source.match(/openSync\([^\n]*\)/g) ?? [];
    expect(opens.length).toBeGreaterThan(0);
    for (const call of opens) expect(call).toContain("'r'");
    expect(source).not.toMatch(/['"`](?:w|a|wx|ax|r\+)['"`]/);
  });

  test('watch 根与发现同源:配置了根时,orbital 会话目录进监听列表', () => {
    const previous = process.env.PLANOFPLAN_ORBITAL_ROOTS;
    process.env.PLANOFPLAN_ORBITAL_ROOTS = parent;
    try {
      const roots = sessionWatchRoots();
      expect(roots).toContain(join(parent, 'e2e', 'orbital', 'sessions'));
    } finally {
      if (previous === undefined) delete process.env.PLANOFPLAN_ORBITAL_ROOTS;
      else process.env.PLANOFPLAN_ORBITAL_ROOTS = previous;
    }
  });
});
