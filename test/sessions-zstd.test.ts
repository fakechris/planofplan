import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { openMemoryDb, type Store } from '../src/db.ts';
import { CODEX_SUBAGENT_REPAIR_STATE, collectSessionCatalog, extractSessionFile, MESSAGE_PARSER_VERSION, ZSTD_OVER_CAP_REINDEX_STATE_PATH } from '../src/sessions.ts';
import { ZSTD_INLINE_MAX_BYTES, removeSpillDirectory, zstdBinary } from '../src/zstd-stream.ts';

/**
 * 压缩日志端到端(INV-4000):同一份 codex rollout,压缩与不压缩落库结果逐行一致;
 * 解压后超过旧上限(8MB)的文件照常入索引;解压失败不写水位、下一轮重试。
 */
const hasZstd = spawnSync(zstdBinary(), ['--version']).status === 0;
const ID = '0199f0aa-1111-7111-8111-dddddddddddd';
const CWD = '/tmp/codex-zstd-fixture';
const STAMP = new Date(Date.now() - 3_600_000).toISOString();
const FILE_MTIME = new Date(Date.now() - 1_800_000);
const OVER_OLD_CAP = ZSTD_INLINE_MAX_BYTES + 1024 * 1024;

afterAll(removeSpillDirectory);

const jsonlLine = (row: unknown): string => `${JSON.stringify(row)}\n`;
const message = (role: 'user' | 'assistant', text: string) => ({
  type: 'response_item',
  timestamp: STAMP,
  payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
});
const readFileCall = (filePath: string, callId: string) => ({
  type: 'response_item',
  timestamp: STAMP,
  payload: { type: 'function_call', name: 'read_file', arguments: JSON.stringify({ file_path: filePath }), call_id: callId },
});

/**
 * 元数据、首条用户消息、一次文件读取,然后是不入索引的填充记录,再一次文件读取
 * 和一条助手消息——后两条只有整个文件都读过才会入索引。
 */
function rolloutText(fillerBytes: number): string {
  const filler = jsonlLine({ type: 'padding', payload: { text: '填充内容不起任何作用'.repeat(20_000) } });
  return [
    jsonlLine({ type: 'session_meta', payload: { id: ID, cwd: CWD, timestamp: STAMP } }),
    jsonlLine(message('user', '请把压缩日志的读取补上测试再继续别的工作')),
    jsonlLine(readFileCall(`${CWD}/inside.txt`, 'c1')),
    filler.repeat(Math.ceil(fillerBytes / Buffer.byteLength(filler, 'utf8'))),
    jsonlLine(readFileCall(`${CWD}/outside.txt`, 'c2')),
    jsonlLine(message('assistant', '压缩日志的读取已经补上测试,文件末尾这一条也在')),
  ].join('');
}

function catalogOptions(codexRoot: string, root: string) {
  const now = Date.now();
  const missing = (name: string): string => join(root, `missing-${name}`);
  return {
    since: now - 86_400_000,
    until: now + 86_400_000,
    claudeRoots: [missing('claude')],
    codexRoot,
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
    git: null,
    messageRetentionDays: 0,
  };
}

/** 一个 provider 的根目录 + 内存库,扫一遍。sourceFile 是这个会话实际读的文件。 */
async function scanOnce(text: string, compress: boolean): Promise<{ store: Store; sourceFile: string; root: string }> {
  const root = mkdtempSync(join(tmpdir(), 'planofplan-sessions-zstd-'));
  const codexRoot = join(root, 'codex');
  mkdirSync(codexRoot, { recursive: true });
  const base = `rollout-2026-12-19T08-00-00-${ID}.jsonl`;
  const plain = join(codexRoot, base);
  const sourceFile = compress ? `${plain}.zst` : plain;
  writeFileSync(sourceFile, compress ? zstdCompressSync(Buffer.from(text, 'utf8')) as Buffer : Buffer.from(text, 'utf8'));
  utimesSync(sourceFile, FILE_MTIME, FILE_MTIME);
  const store = openMemoryDb();
  await collectSessionCatalog(store, catalogOptions(codexRoot, root));
  return { store, sourceFile, root };
}

type MessageRow = { seq: number; role: string; kind: string; tool_name: string | null; text: string; timestamp: number | null };
type TouchRow = { file_path: string; tool_name: string; op: string; ts: number | null; ordinal: number };

function persistedOf(store: Store, sourceFile: string) {
  const session = store.getSession(`codex:${ID}`);
  if (!session) return null;
  const { sourceFile: _sourceFile, updatedAt: _updatedAt, seenAt: _seenAt, ...catalogRow } = session;
  return {
    catalogRow,
    messages: store.db.query(
      'SELECT seq, role, kind, tool_name, text, timestamp FROM session_messages WHERE session_id = ? ORDER BY seq, id',
    ).all(session.id) as MessageRow[],
    touches: store.db.query(
      'SELECT file_path, tool_name, op, ts, ordinal FROM session_file_touches WHERE session_id = ? ORDER BY ordinal',
    ).all(session.id) as TouchRow[],
    repos: store.listSessionRepos(session.id),
    watermark: store.db.query('SELECT mtime_ms, parser_version, lines FROM session_index_state WHERE path = ?')
      .get(sourceFile) as { mtime_ms: number; parser_version: number; lines: number } | null,
  };
}

describe('压缩日志入索引 (INV-4000)', () => {
  for (const [label, fillerBytes, compress] of [
    ['8MB 以内', 64 * 1024, true],
    ['解压后超过 8MB', OVER_OLD_CAP, true],
  ] as const) {
    test.skipIf(!hasZstd)(`${label}的 rollout:落库结果与同一内容未压缩的文件逐行一致`, async () => {
      const text = rolloutText(fillerBytes);
      const plain = await scanOnce(text, false);
      const zipped = await scanOnce(text, compress);
      try {
        const expected = persistedOf(plain.store, plain.sourceFile);
        const actual = persistedOf(zipped.store, zipped.sourceFile);
        expect(expected).not.toBeNull();
        expect(actual).toEqual(expected);
        // 不只是"两边相等":关键内容确实都在
        expect(actual?.catalogRow.cwd).toBe(CWD);
        expect(actual?.catalogRow.startedAt).toBe(Date.parse(STAMP));
        expect(actual?.messages.map((row) => [row.role, row.text])).toEqual([
          ['user', '请把压缩日志的读取补上测试再继续别的工作'],
          ['tool', `{"file_path":"${CWD}/inside.txt"}`],
          ['tool', `{"file_path":"${CWD}/outside.txt"}`],
          ['assistant', '压缩日志的读取已经补上测试,文件末尾这一条也在'],
        ]);
        expect(actual?.touches.map((row) => row.file_path)).toEqual([`${CWD}/inside.txt`, `${CWD}/outside.txt`]);
        // 水位里的行数 = 入索引的记录数(压缩路径不计空行),两边一致
        expect(actual?.watermark?.lines).toBe(expected?.watermark?.lines);
      } finally {
        for (const run of [plain, zipped]) {
          run.store.db.close();
          rmSync(run.root, { recursive: true, force: true });
        }
      }
    });
  }

  test.skipIf(!hasZstd)('解压失败的文件不写水位、不留"已解析"的假象,记一条可检索的日志;文件修好后下一轮补齐', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planofplan-sessions-zstd-'));
    const codexRoot = join(root, 'codex');
    mkdirSync(codexRoot, { recursive: true });
    const file = join(codexRoot, `rollout-2026-12-19T08-00-00-${ID}.jsonl.zst`);
    const whole = zstdCompressSync(Buffer.from(rolloutText(0), 'utf8')) as Buffer;
    const store = openMemoryDb();
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
    try {
      writeFileSync(file, whole.subarray(0, whole.length - 7));
      utimesSync(file, FILE_MTIME, FILE_MTIME);
      await collectSessionCatalog(store, catalogOptions(codexRoot, root));
      expect(store.getSession(`codex:${ID}`)).not.toBeNull();
      expect(store.db.query('SELECT COUNT(*) AS n FROM session_messages WHERE session_id = ?').get(`codex:${ID}`)).toEqual({ n: 0 });
      expect(store.db.query('SELECT COUNT(*) AS n FROM session_index_state WHERE path = ?').get(file)).toEqual({ n: 0 });
      expect(errors.some((line) => line.includes('index failed for') && line.includes(file) && line.includes('will retry next scan'))).toBe(true);

      writeFileSync(file, whole);
      utimesSync(file, new Date(FILE_MTIME.getTime() + 60_000), new Date(FILE_MTIME.getTime() + 60_000));
      errors.length = 0;
      await collectSessionCatalog(store, catalogOptions(codexRoot, root));
      const sessionId = `codex:${ID}`;
      expect(store.db.query('SELECT text FROM session_messages WHERE session_id = ? ORDER BY seq').all(sessionId).map((row) => (row as { text: string }).text)).toEqual([
        '请把压缩日志的读取补上测试再继续别的工作',
        `{"file_path":"${CWD}/inside.txt"}`,
        `{"file_path":"${CWD}/outside.txt"}`,
        '压缩日志的读取已经补上测试,文件末尾这一条也在',
      ]);
      expect(store.db.query('SELECT lines FROM session_index_state WHERE path = ?').get(file)).toEqual({ lines: 5 });
      expect(errors.filter((line) => line.includes('index failed for'))).toEqual([]);
    } finally {
      console.error = originalError;
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('超过旧上限的压缩文件:目录行的 cwd 与标题照常来自文件头', () => {
    const root = mkdtempSync(join(tmpdir(), 'planofplan-sessions-zstd-'));
    const file = join(root, `rollout-2026-12-19T08-00-00-${ID}.jsonl.zst`);
    try {
      writeFileSync(file, zstdCompressSync(Buffer.from(rolloutText(OVER_OLD_CAP), 'utf8')) as Buffer);
      const row = extractSessionFile('codex', file, FILE_MTIME.getTime());
      expect(row).toMatchObject({ id: `codex:${ID}`, cwd: CWD, startedAt: Date.parse(STAMP), title: '请把压缩日志的读取补上测试再继续别的工作' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** 旧读取器留下的状态:按文件名派生的目录行(读不到头部,没有 cwd)+ 新鲜的水位 + 零消息。 */
function seedLegacyState(store: Store, file: string, sessionId: string): void {
  const stat = statSync(file);
  store.upsertSessions([{
    id: sessionId,
    provider: 'codex',
    nativeId: sessionId.slice('codex:'.length),
    cwd: null,
    title: null,
    sourceFile: file,
    startedAt: null,
    updatedAt: FILE_MTIME.getTime(),
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: null,
    seenAt: Date.now(),
  }]);
  store.upsertSessionIndexState({
    path: file,
    mtimeMs: Math.floor(stat.mtimeMs),
    size: stat.size,
    parsedBytes: stat.size,
    lines: 5,
    parserVersion: MESSAGE_PARSER_VERSION,
  });
}

const EXPECTED_TEXTS = [
  '请把压缩日志的读取补上测试再继续别的工作',
  `{"file_path":"${CWD}/inside.txt"}`,
  `{"file_path":"${CWD}/outside.txt"}`,
  '压缩日志的读取已经补上测试,文件末尾这一条也在',
];

describe('旧读取器留下的"已解析"水位 (INV-4000 迁移)', () => {
  const PARENT = '0199f0bb-2222-7222-8222-eeeeeeeeeeee';
  /** 本机 subagent rollout 的真实形态(INV-3968):第 1 行是线程自己的 meta,第 2 行回放父线程的 meta。 */
  function writeSubagentRollout(codexRoot: string): string {
    const file = join(codexRoot, `rollout-2026-12-19T08-00-00-${ID}.jsonl.zst`);
    const lines = rolloutText(OVER_OLD_CAP).split('\n');
    lines[0] = [
      jsonlLine({
        type: 'session_meta',
        payload: { id: ID, cwd: CWD, timestamp: STAMP, source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1 } } } },
      }),
      jsonlLine({ type: 'session_meta', payload: { id: PARENT, cwd: '/tmp/codex-zstd-parent', timestamp: STAMP } }),
    ].join('');
    writeFileSync(file, zstdCompressSync(Buffer.from(lines.join('\n'), 'utf8')) as Buffer);
    utimesSync(file, FILE_MTIME, FILE_MTIME);
    return file;
  }
  const textsOf = (store: Store, sessionId: string): string[] => store.db.query(
    'SELECT text FROM session_messages WHERE session_id = ? ORDER BY seq',
  ).all(sessionId).map((row) => (row as { text: string }).text);
  /**
   * 扫一轮:消息补齐、水位重新写下;再扫一轮,文件是新鲜的,手动删掉的一条消息不会被补回来。
   * 返回 zstd 迁移哨兵里记下的作废个数。
   */
  async function expectReread(store: Store, options: ReturnType<typeof catalogOptions>, file: string): Promise<number | undefined> {
    await collectSessionCatalog(store, options);
    expect(textsOf(store, `codex:${ID}`)).toEqual(EXPECTED_TEXTS);
    expect(store.db.query('SELECT parser_version, lines > 0 AS indexed FROM session_index_state WHERE path = ?').get(file))
      .toEqual({ parser_version: MESSAGE_PARSER_VERSION, indexed: 1 });
    const invalidated = store.getSessionIndexState(ZSTD_OVER_CAP_REINDEX_STATE_PATH)?.lines;
    store.db.query('DELETE FROM session_messages WHERE session_id = ? AND text = ?').run(`codex:${ID}`, EXPECTED_TEXTS[3]);
    await collectSessionCatalog(store, options);
    expect(textsOf(store, `codex:${ID}`)).toEqual(EXPECTED_TEXTS.slice(0, 3));
    return invalidated;
  }
  function tempRoots(): { root: string; codexRoot: string } {
    const root = mkdtempSync(join(tmpdir(), 'planofplan-sessions-zstd-'));
    const codexRoot = join(root, 'codex');
    mkdirSync(codexRoot, { recursive: true });
    return { root, codexRoot };
  }

  // 旧读取器读不出子代理文件的头部,只能按文件名派生 id——恰好就是线程自己的 id(INV-3968 的身份规则),
  // 所以重读之后旧行原地更新,不会另起一行。
  test.skipIf(!hasZstd)('子代理文件,索引来自 INV-3968 之前的版本:那边的存量修复现在读得出它的头部,先一步作废了水位', async () => {
    const { root, codexRoot } = tempRoots();
    const file = writeSubagentRollout(codexRoot);
    const store = openMemoryDb();
    try {
      seedLegacyState(store, file, `codex:${ID}`);
      const invalidated = await expectReread(store, catalogOptions(codexRoot, root), file);
      expect(store.getSession(`codex:${ID}`)).toMatchObject({
        cwd: CWD, origin: 'subagent', parentId: `codex:${PARENT}`, sourceFile: file,
      });
      // 父线程自己的 rollout 不在磁盘上:不会凭 subagent 文件拼出一个父会话
      expect(store.getSession(`codex:${PARENT}`)).toBeNull();
      expect(invalidated).toBe(0);
    } finally {
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('子代理文件,索引来自带 INV-3968 修复、还没有本修复的版本:只剩 zstd 迁移,作废水位后旧行原地补全', async () => {
    const { root, codexRoot } = tempRoots();
    const file = writeSubagentRollout(codexRoot);
    const store = openMemoryDb();
    try {
      seedLegacyState(store, file, `codex:${ID}`);
      // INV-3968 的修复已经跑过(那时还读不出这个文件的头部):它的哨兵在,本文件只剩 zstd 迁移这一条路
      store.upsertSessionIndexState({
        path: CODEX_SUBAGENT_REPAIR_STATE, mtimeMs: Date.now(), size: 0, parsedBytes: 0, lines: 0, parserVersion: 0,
      });
      const invalidated = await expectReread(store, catalogOptions(codexRoot, root), file);
      expect(store.getSession(`codex:${ID}`)).toMatchObject({
        cwd: CWD, origin: 'subagent', parentId: `codex:${PARENT}`, sourceFile: file,
      });
      expect(store.getSession(`codex:${PARENT}`)).toBeNull();
      expect(invalidated).toBe(1);
    } finally {
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('普通会话(头部 id 就是文件名 uuid):旧行原地补全', async () => {
    const { root, codexRoot } = tempRoots();
    const file = join(codexRoot, `rollout-2026-12-19T08-00-00-${ID}.jsonl.zst`);
    writeFileSync(file, zstdCompressSync(Buffer.from(rolloutText(OVER_OLD_CAP), 'utf8')) as Buffer);
    utimesSync(file, FILE_MTIME, FILE_MTIME);
    const store = openMemoryDb();
    try {
      seedLegacyState(store, file, `codex:${ID}`);
      const invalidated = await expectReread(store, catalogOptions(codexRoot, root), file);
      expect(store.getSession(`codex:${ID}`)).toMatchObject({ cwd: CWD, title: EXPECTED_TEXTS[0], sourceFile: file });
      expect(invalidated).toBe(1);
    } finally {
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
