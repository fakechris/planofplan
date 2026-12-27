import { describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PLANS } from '../src/config.ts';
import { openMemoryDb } from '../src/db.ts';
import {
  LUMENBOX_HOME_FORMAT_MAX,
  extractLumenBoxSession,
  lumenboxAgentsRoot,
  lumenboxHome,
  lumenboxHomeReadable,
  lumenboxTranscriptCounters,
  lumenboxTranscriptFiles,
  lumenboxTranscriptIdentity,
  lumenboxUsagePath,
  messagesFromLumenBoxEntry,
  readLumenBoxHomeFormat,
  resetLumenBoxTranscriptCounters,
} from '../src/lumenbox-session.ts';
import { collectSessionCatalog, discoverSessionFiles, extractSessionRecords, sessionKey } from '../src/sessions.ts';
import { collectUsageReport, parseLumenBoxUsageCursor, scanLumenBoxUsageLedger } from '../src/usage.ts';
import { createServer } from '../src/server.ts';
import { messagesFromRecord } from '../src/transcript.ts';

// LumenBox(AgentBox)把自己的用量台账与对话记录放在 ~/.agentbox 下,文档定位为给外部
// collector 拉取(INV-3624)。这里全部按 L0 只读接入:usage.jsonl 按 seq 续扫,
// agents/<agentId>/(conversation.jsonl|conversations/*.jsonl) 进会话目录与消息索引。
// 行结构取自 2026-12-27 的真实样本(字段名照 LumenBox src/host/usage.ts 与 docs/05)。

const AGENT = '0b21a168-0529-432c-bbda-4f6ffa4b3db7';
const OTHER_AGENT = '0e25ae98-5883-4658-8d60-46b552cbf3c8';
// 一小时前:目录扫描末尾按 60 天保留期裁剪消息,夹具不能太旧。
const T0 = Date.now() - 3_600_000;
const at = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString();

interface Home {
  root: string;
  usage: string;
  close(): void;
}

function createHome(options: { format?: string | null } = {}): Home {
  const root = mkdtempSync(join(tmpdir(), 'planofplan-lumenbox-'));
  if (options.format !== null) writeFileSync(join(root, 'FORMAT'), options.format ?? `${LUMENBOX_HOME_FORMAT_MAX}\n`);
  writeFileSync(join(root, 'usage.jsonl'), '');
  mkdirSync(join(root, 'agents', AGENT), { recursive: true });
  writeFileSync(join(root, 'agents', AGENT, 'profile.json'), JSON.stringify({
    name: 'Ada', description: '', hidden: false, createdAt: at(-86_400_000), updatedAt: at(0),
  }));
  return { root, usage: join(root, 'usage.jsonl'), close: () => rmSync(root, { recursive: true, force: true }) };
}

function usageRow(seq: number, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    seq, at: at(seq * 1_000), agentId: AGENT, agentName: 'Ada', kind: 'turn', box: 'agentbox-box', door: 'web',
    workId: 'work-1', turnId: `turn-${seq}`, conversation: 'main',
    provider: 'MiniMax (China)', model: 'MiniMax-M3.1-Flash', round: 0,
    inputTokens: 100, outputTokens: 20, cacheReadTokens: 1_000, cacheWriteTokens: 0,
    ...overrides,
  });
}

const jsonl = (rows: unknown[]): string => rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n';

/** 全部 provider 根都指到夹具/不存在的路径(INV-3233:漏一个就会扫到开发机的真实数据)。 */
function isolatedOptions(home?: Home) {
  const none = home?.root ?? join(tmpdir(), 'planofplan-lumenbox-none-');
  return {
    since: T0 - 86_400_000,
    until: Date.now() + 1_000,
    includeOfficial: false,
    codexRoot: join(none, 'codex'),
    claudeRoots: [join(none, 'claude')],
    droidRoot: join(none, 'droid'),
    zcodeRoot: join(none, 'zcode'),
    kimiRoot: join(none, 'kimi'),
    grokRoot: join(none, 'grok'),
    dshRoot: join(none, 'dsh'),
    antigravityRoot: join(none, 'antigravity'),
    opencodeRoot: join(none, 'opencode'),
    ampRoot: join(none, 'amp'),
    workbuddyRoot: join(none, 'workbuddy'),
    doubaoRoot: join(none, 'doubao'),
    minimaxCodeRoot: join(none, 'minimax-code'),
    devinRoot: join(none, 'devin'),
    lumenboxRoot: join(none, 'lumenbox'),
    git: null,
  };
}

const MINIMAX_FLASH = { input: 0.6, cached: 0.06, cacheCreation: 0.75, output: 2.2 };
/** 与 usage.ts 的 dayFor 同口径:本地时区分桶。 */
const localDay = (timestamp: number): string => {
  const d = new Date(timestamp);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const flashCost = (input: number, cached: number, creation: number, output: number): number =>
  (input * MINIMAX_FLASH.input + cached * MINIMAX_FLASH.cached + creation * MINIMAX_FLASH.cacheCreation + output * MINIMAX_FLASH.output) / 1_000_000;

describe('LumenBox home 的 FORMAT 门控 (INV-3624)', () => {
  test('FORMAT 文件:一个整数;没有文件是 0;不是整数返回 null;高于本版本读过的是不可读', () => {
    expect(readLumenBoxHomeFormat(createHome({ format: '3\n' }).root)).toBe(3);
    const noFormat = createHome({ format: null });
    expect(readLumenBoxHomeFormat(noFormat.root)).toBe(0);
    expect(lumenboxHomeReadable(noFormat.root)).toBe(true);
    const newer = createHome({ format: `${LUMENBOX_HOME_FORMAT_MAX + 1}\n` });
    expect(readLumenBoxHomeFormat(newer.root)).toBe(LUMENBOX_HOME_FORMAT_MAX + 1);
    expect(lumenboxHomeReadable(newer.root)).toBe(false);
    const broken = createHome({ format: 'three\n' });
    expect(readLumenBoxHomeFormat(broken.root)).toBeNull();
    expect(lumenboxHomeReadable(broken.root)).toBe(false);
    for (const home of [noFormat, newer, broken]) home.close();
  });

  test('目录不存在时静默:格式读作 0(空 home),用量与 transcript 列表都是空', () => {
    const root = join(tmpdir(), 'planofplan-lumenbox-missing-');
    expect(readLumenBoxHomeFormat(root)).toBe(0);
    expect(lumenboxTranscriptFiles(root, 0)).toEqual([]);
    expect(scanLumenBoxUsageLedger(lumenboxUsagePath(root), null)).toBeNull();
  });

  test('AGENTBOX_HOME 可改根;测试预加载已把它指离真实 home', () => {
    expect(process.env.AGENTBOX_HOME).toBeDefined();
    const isolated = process.env.AGENTBOX_HOME!;
    expect(isolated).not.toBe(join(homedir(), '.agentbox'));
    expect(lumenboxHome()).toBe(isolated);
    expect(lumenboxAgentsRoot()).toBe(join(isolated, 'agents'));
    expect(lumenboxUsagePath()).toBe(join(isolated, 'usage.jsonl'));
  });
});

describe('usage.jsonl 行级解析', () => {
  test('四段 token、kind、metering、agent 与 work / turn 标识逐字段入行;四段本来就不重叠,不拆列', () => {
    const home = createHome();
    try {
      writeFileSync(home.usage, jsonl([
        usageRow(1, { inputTokens: 21_752, outputTokens: 27, cacheReadTokens: 133, cacheWriteTokens: 11, metering: 'complete' }),
        usageRow(2, { kind: 'memory', round: 0, turnId: undefined }),
      ]));
      const scan = scanLumenBoxUsageLedger(home.usage, null)!;
      expect(scan.records).toHaveLength(2);
      const [first, second] = scan.records;
      expect(first).toMatchObject({
        id: `local:lumenbox:1:${at(1_000)}`,
        day: localDay(T0 + 1_000),
        timestamp: T0 + 1_000,
        provider: 'lumenbox',
        model: 'MiniMax-M3.1-Flash',
        sessionId: `${AGENT}:main`,
        sourceFile: home.usage,
        source: 'local',
        confidence: 'measured',
        inputTokens: 21_752,
        cachedInputTokens: 133,
        cacheCreationInputTokens: 11,
        outputTokens: 27,
        reasoningOutputTokens: 0,
        totalTokens: 21_752 + 133 + 11 + 27,
        kind: 'turn',
        metering: 'complete',
        agentId: AGENT,
        workId: 'work-1',
        turnId: 'turn-1',
      });
      expect(first!.estimatedCostUsd).toBeCloseTo(flashCost(21_752, 133, 11, 27), 10);
      // 没有 metering 标记的旧行按已计价读(LumenBox spend.ts 同规则)。
      expect(second).toMatchObject({ kind: 'memory', metering: null, turnId: null, sessionId: `${AGENT}:main` });
      expect(second!.estimatedCostUsd).toBeCloseTo(flashCost(100, 1_000, 0, 20), 10);
      expect(scan.cursor).toEqual({ v: 1, seq: 2 });
      expect(scan.stats).toEqual({ lines: 2, badLines: 0, skippedZero: 0, skippedRejected: 0, unmeasured: 0 });
    } finally {
      home.close();
    }
  });

  test('metering 标了却不是 complete:token 照实入库,成本记 Unknown(未知不是零)', () => {
    const home = createHome();
    try {
      writeFileSync(home.usage, jsonl([
        usageRow(1, { metering: 'cache_unknown', inputTokens: 4_160, cacheReadTokens: 39_514, outputTokens: 650 }),
        usageRow(2, { metering: 'invalid' }),
      ]));
      const scan = scanLumenBoxUsageLedger(home.usage, null)!;
      expect(scan.records).toHaveLength(2);
      expect(scan.records[0]!.metering).toBe('cache_unknown');
      expect(scan.records[1]!.metering).toBe('invalid');
      for (const record of scan.records) expect(record.estimatedCostUsd).toBeNull();
      expect(scan.records[0]).toMatchObject({ inputTokens: 4_160, cachedInputTokens: 39_514, outputTokens: 650, totalTokens: 44_324 });
      expect(scan.records[1]!.metering).toBe('invalid');
      expect(scan.stats.unmeasured).toBe(2);
    } finally {
      home.close();
    }
  });

  test('被拒绝的调用与零 token 行不入账但计数;坏行、缺 seq 的行跳过并计数', () => {
    const home = createHome();
    try {
      writeFileSync(home.usage, jsonl([
        usageRow(1),
        // 被拒绝的调用(INV-1612):tokens 为 0,model 记为 rejected,没有 kind。
        usageRow(2, { kind: undefined, turnId: undefined, rejection: 'retry_after', provider: 'MiniMax (China)', model: 'rejected', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }),
        // anomaly 是「花了 0 token 也该数一下」的记录:计数,不入台账。
        usageRow(3, { kind: 'anomaly', anomaly: 'empty_output', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }),
        usageRow(4, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }),
        '{not json',
        JSON.stringify({ at: at(5_000), agentId: AGENT, inputTokens: 50, outputTokens: 5 }),
        JSON.stringify([1, 2]),
        JSON.stringify({ seq: 7, at: 'not a date', agentId: AGENT, inputTokens: 50, outputTokens: 5 }),
        usageRow(8),
      ]));
      const scan = scanLumenBoxUsageLedger(home.usage, null)!;
      expect(scan.records.map((record) => record.id)).toEqual([`local:lumenbox:1:${at(1_000)}`, `local:lumenbox:8:${at(8_000)}`]);
      expect(scan.stats).toEqual({ lines: 9, badLines: 4, skippedZero: 2, skippedRejected: 1, unmeasured: 0 });
      // 游标越过被跳过的行:它们以后不再重读。
      expect(scan.cursor).toEqual({ v: 1, seq: 8 });
    } finally {
      home.close();
    }
  });

  test('没有 conversation 的调用不挂会话(aside 调用),agent / work 标识照留', () => {
    const home = createHome();
    try {
      writeFileSync(home.usage, jsonl([
        usageRow(1, { kind: 'summarize', conversation: undefined, turnId: undefined, workId: 'work-9' }),
      ]));
      const [record] = scanLumenBoxUsageLedger(home.usage, null)!.records;
      expect(record).toMatchObject({ kind: 'summarize', sessionId: null, agentId: AGENT, workId: 'work-9', turnId: null });
    } finally {
      home.close();
    }
  });
});

describe('usage.jsonl 按 seq 续扫', () => {
  test('只处理 seq 大于游标的行;文件没变时零行;追加后只有新行', () => {
    const home = createHome();
    try {
      writeFileSync(home.usage, jsonl([usageRow(1), usageRow(2), usageRow(3)]));
      const first = scanLumenBoxUsageLedger(home.usage, null)!;
      expect(first.records).toHaveLength(3);
      expect(scanLumenBoxUsageLedger(home.usage, first.cursor)!.records).toEqual([]);
      appendFileSync(home.usage, usageRow(4) + '\n' + usageRow(5) + '\n');
      const second = scanLumenBoxUsageLedger(home.usage, parseLumenBoxUsageCursor(JSON.stringify(first.cursor)))!;
      expect(second.records.map((record) => record.turnId)).toEqual(['turn-4', 'turn-5']);
      expect(second.cursor).toEqual({ v: 1, seq: 5 });
      expect(second.stats.lines).toEqual(2);
    } finally {
      home.close();
    }
  });

  test('不认的游标 JSON 当作没有游标:整份重读,行的 id 稳定所以不重复', () => {
    const home = createHome();
    try {
      writeFileSync(home.usage, jsonl([usageRow(1), usageRow(2)]));
      expect(parseLumenBoxUsageCursor('{"v":99,"seq":2}')).toBeNull();
      expect(parseLumenBoxUsageCursor('not json')).toBeNull();
      expect(parseLumenBoxUsageCursor(null)).toBeNull();
      const scan = scanLumenBoxUsageLedger(home.usage, parseLumenBoxUsageCursor('{"v":99,"seq":2}'))!;
      expect(scan.records.map((record) => record.id)).toEqual([`local:lumenbox:1:${at(1_000)}`, `local:lumenbox:2:${at(2_000)}`]);
    } finally {
      home.close();
    }
  });

  test('末尾残行留给下一轮:游标不越过它;补齐后入账', () => {
    const home = createHome();
    try {
      writeFileSync(home.usage, jsonl([usageRow(1), usageRow(2)]) + usageRow(3).slice(0, 40));
      const first = scanLumenBoxUsageLedger(home.usage, null)!;
      expect(first.records).toHaveLength(2);
      expect(first.stats.badLines).toBe(0);
      expect(first.cursor).toEqual({ v: 1, seq: 2 });
      writeFileSync(home.usage, jsonl([usageRow(1), usageRow(2), usageRow(3)]));
      const second = scanLumenBoxUsageLedger(home.usage, first.cursor)!;
      expect(second.records.map((record) => record.turnId)).toEqual(['turn-3']);
    } finally {
      home.close();
    }
  });

  test('台账被换过(文件里最大 seq 小于游标):从头重读;旧行 id 不变,新台账的同号行是另一条记录', () => {
    const home = createHome();
    try {
      writeFileSync(home.usage, jsonl([1, 2, 3, 4, 5].map((seq) => usageRow(seq))));
      const first = scanLumenBoxUsageLedger(home.usage, null)!;
      // LumenBox 的 compaction 只留尾部:序号保留,已入库的行不受影响。
      writeFileSync(home.usage, jsonl([1, 2, 3].map((seq) => usageRow(seq))));
      const compacted = scanLumenBoxUsageLedger(home.usage, first.cursor)!;
      expect(compacted.cursor).toEqual({ v: 1, seq: 3 });
      expect(compacted.records.map((record) => record.id)).toEqual(first.records.slice(0, 3).map((record) => record.id));
      // 台账被清空重来:seq 从 1 再来一遍,但时间不同,不能顶掉旧行。
      writeFileSync(home.usage, jsonl([usageRow(1, { at: at(600_000), turnId: 'turn-new' })]));
      const reset = scanLumenBoxUsageLedger(home.usage, compacted.cursor)!;
      expect(reset.records).toHaveLength(1);
      expect(reset.records[0]!.id).not.toBe(first.records[0]!.id);
      expect(reset.records[0]!.turnId).toBe('turn-new');
      // 游标停在 1:下一条 seq 2 是新台账的第二行。
      appendFileSync(home.usage, usageRow(2, { at: at(601_000), turnId: 'turn-new-2' }) + '\n');
      expect(scanLumenBoxUsageLedger(home.usage, reset.cursor)!.records.map((record) => record.turnId)).toEqual(['turn-new-2']);
    } finally {
      home.close();
    }
  });
});

describe('usage 入库(collectUsageReport)', () => {
  test('provider 记为 lumenbox;新列逐字段落库;合计等于对台账直接求和;续扫只追加新行', async () => {
    const home = createHome();
    const store = openMemoryDb();
    try {
      const rows = [
        usageRow(1, { inputTokens: 56_582, outputTokens: 2_402, cacheReadTokens: 107_158, metering: 'complete' }),
        usageRow(2, { kind: 'summarize', conversation: undefined, turnId: undefined }),
        usageRow(3, { metering: 'cache_unknown', inputTokens: 3, cacheReadTokens: 4, outputTokens: 5, model: 'gpt-6.1-terra', provider: 'OpenAI' }),
      ];
      writeFileSync(home.usage, jsonl(rows));
      // isolatedOptions 把 lumenboxRoot 指到不存在的路径;这里 home 本身就是根。
      const options = { ...isolatedOptions(), lumenboxRoot: home.root };
      await collectUsageReport(store, options);
      const since = T0 - 1_000;
      const until = T0 + 60_000;
      const records = store.getUsageRecords(since, until).filter((record) => record.provider === 'lumenbox');
      expect(records).toHaveLength(3);
      expect(records.map((record) => [record.kind, record.metering, record.agentId, record.workId, record.turnId, record.sessionId])).toEqual([
        ['turn', 'complete', AGENT, 'work-1', 'turn-1', `${AGENT}:main`],
        ['summarize', null, AGENT, 'work-1', null, null],
        ['turn', 'cache_unknown', AGENT, 'work-1', 'turn-3', `${AGENT}:main`],
      ]);
      expect(records[0]!.estimatedCostUsd).toBeCloseTo(flashCost(56_582, 107_158, 0, 2_402), 10);
      // 价格未知 → Unknown,不捏造;未计量 → Unknown。
      expect(records[1]!.estimatedCostUsd).toBeCloseTo(flashCost(100, 1_000, 0, 20), 10);
      expect(records[2]!.estimatedCostUsd).toBeNull();

      const direct = rows.map((row) => JSON.parse(row) as Record<string, number>).reduce(
        (sum, row) => ({
          input: sum.input + row.inputTokens,
          cacheRead: sum.cacheRead + row.cacheReadTokens,
          cacheWrite: sum.cacheWrite + row.cacheWriteTokens,
          output: sum.output + row.outputTokens,
        }),
        { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      );
      const lumenbox = store.getUsageReport(since, until).providers
        .find((aggregate) => aggregate.provider === 'lumenbox' && aggregate.source === 'local')!;
      expect(lumenbox).toMatchObject({
        recordCount: 3,
        inputTokens: direct.input,
        cachedInputTokens: direct.cacheRead,
        cacheCreationInputTokens: direct.cacheWrite,
        outputTokens: direct.output,
      });
      const scanFile = store.getUsageScanFiles('lumenbox');
      expect(scanFile).toHaveLength(1);
      expect(scanFile[0]).toMatchObject({ path: home.usage, cursorJson: JSON.stringify({ v: 1, seq: 3 }) });

      // 没变:零写入;追加:只多新行。
      await collectUsageReport(store, options);
      expect(store.getUsageRecords(since, until).filter((record) => record.provider === 'lumenbox')).toHaveLength(3);
      appendFileSync(home.usage, usageRow(4) + '\n');
      await collectUsageReport(store, options);
      expect(store.getUsageRecords(since, until).filter((record) => record.provider === 'lumenbox').map((record) => record.turnId))
        .toEqual(['turn-1', null, 'turn-3', 'turn-4']);
      // 其它 provider 没有被动过。
      expect(store.getUsageRecords(since, until).filter((record) => record.provider !== 'lumenbox')).toEqual([]);
    } finally {
      store.close();
      home.close();
    }
  });

  test('FORMAT 比本版本读过的新的,或不是整数:整个来源跳过,不写行、不记扫描文件、不报错', async () => {
    for (const format of [`${LUMENBOX_HOME_FORMAT_MAX + 1}\n`, 'soon\n']) {
      const home = createHome({ format });
      const store = openMemoryDb();
      try {
        writeFileSync(home.usage, jsonl([usageRow(1)]));
        writeFileSync(join(home.root, 'agents', AGENT, 'conversation.jsonl'), jsonl([
          { role: 'user', text: '把发布说明整理一下', at: at(0) },
        ]));
        const options = { ...isolatedOptions(), lumenboxRoot: home.root };
        await collectUsageReport(store, options);
        expect(store.getUsageRecords(0, Date.now() + 1_000)).toEqual([]);
        expect(store.getUsageScanFiles('lumenbox')).toEqual([]);
        expect(discoverSessionFiles(options, 0).filter((file) => file.provider === 'lumenbox')).toEqual([]);
        expect(store.listSessionRows().filter((row) => row.provider === 'lumenbox')).toEqual([]);
      } finally {
        store.close();
        home.close();
      }
    }
  });

  test('目录不存在:静默,零行零报错', async () => {
    const store = openMemoryDb();
    try {
      await collectUsageReport(store, { ...isolatedOptions(), lumenboxRoot: join(tmpdir(), 'planofplan-lumenbox-absent-') });
      expect(store.getUsageRecords(0, Date.now() + 1_000)).toEqual([]);
      expect(store.getUsageScanFiles('lumenbox')).toEqual([]);
    } finally {
      store.close();
    }
  });
});

// ── 会话与消息 ───────────────────────────────────────────────────────

const PERSON_ASK = '把发布说明整理一下,顺便看看 changelog 有没有漏';
const WAKE_BOUNDARY = '\n\n---\n\n[agent]';

function transcript(): unknown[] {
  return [
    { role: 'user', text: `[from the host (context low)] Wrap up soon.`, at: at(0) },
    { role: 'user', text: PERSON_ASK, at: at(1_000), causedBy: ['m-1'], fromPerson: true, turnId: 'turn-1' },
    { role: 'assistant', kind: 'blocks', at: at(2_000), turnId: 'turn-1', blocks: [
      { type: 'text', text: '先看一下仓库。' },
      { type: 'tool_use', id: 'tu-1', name: 'bash', input: { command: 'git log --oneline -5' } },
      { type: 'text', text: '再读一下文件。' },
      { type: 'tool_use', id: 'tu-2', name: 'read_file', input: { path: '/work/CHANGELOG.md' } },
    ] },
    { role: 'user', kind: 'results', at: at(3_000), turnId: 'turn-1', blocks: [
      { type: 'tool_result', tool_use_id: 'tu-1', content: 'abc123 fix: thing' },
      { type: 'tool_result', tool_use_id: 'tu-2', content: '…', is_error: true },
    ] },
    { role: 'assistant', text: '整理好了。', at: at(4_000), turnId: 'turn-1' },
    // host 写的续跑提示:是 host 的话,不是用户的。
    { role: 'user', text: 'Continue with the second half.', at: at(5_000), turnId: 'turn-2', host: true },
    // 同事 agent 的唤醒。
    { role: 'user', text: '[agent] Ada said: 发布说明好了吗', at: at(6_000), turnId: 'turn-3', causedBy: ['m-2'] },
    // 用户的原话后面跟着同一回合里同事的消息:只取分隔线之前的部分。
    { role: 'user', text: `再加一段致谢${WAKE_BOUNDARY}\n[agent] Bo said: +1`, at: at(7_000), causedBy: ['m-3', 'm-4'], fromPerson: true, turnId: 'turn-4' },
    { role: 'user', kind: 'summary', covers: 6, text: 'This session is being continued. The summary: 整理了发布说明。', at: at(8_000), replaced: 7, pinned: true },
    // 没有标注的旧记录:照旧当用户原话。
    { role: 'user', text: '旧版本写入的一条用户消息', at: at(9_000) },
    // 将来新增的条目类别:跳过并计数。
    { role: 'assistant', kind: 'ripple', at: at(10_000), blocks: [] },
  ];
}

describe('transcript 的发现与身份', () => {
  test('发现 conversation.jsonl、conversations/*.jsonl 与各 epoch 的 transcript;heard / memory / 非会话文件不入', () => {
    const home = createHome();
    try {
      const agents = lumenboxAgentsRoot(home.root);
      const main = join(agents, AGENT, 'conversation.jsonl');
      const side = join(agents, AGENT, 'conversations', 'feishu-zongheng-oc_1-om_2.jsonl');
      const fork = join(agents, AGENT, 'conversations', 'fork', 'main-mv1-1.jsonl');
      const other = join(agents, OTHER_AGENT, 'conversation.jsonl');
      for (const file of [main, side, fork, other, join(agents, OTHER_AGENT, 'conversation.jsonl.epochs', '0', 'conversation.jsonl')]) {
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, jsonl([{ role: 'user', text: 'x', at: at(0) }]));
      }
      writeFileSync(join(agents, AGENT, 'conversations', 'feishu-zongheng-oc_1-om_2.jsonl.heard.jsonl'), jsonl([{ at: at(0), sender: 'bo', text: 'room chatter' }]));
      writeFileSync(join(agents, AGENT, 'memory.jsonl'), jsonl([{ text: 'a fact', at: at(0) }]));
      writeFileSync(join(agents, AGENT, 'config-versions.jsonl'), jsonl([{ at: at(0) }]));

      expect(lumenboxTranscriptFiles(agents, 0).map((path) => path.replace(agents + '/', ''))).toEqual([
        `${AGENT}/conversation.jsonl`,
        `${AGENT}/conversations/feishu-zongheng-oc_1-om_2.jsonl`,
        `${AGENT}/conversations/fork/main-mv1-1.jsonl`,
        `${OTHER_AGENT}/conversation.jsonl`,
        `${OTHER_AGENT}/conversation.jsonl.epochs/0/conversation.jsonl`,
      ]);
      expect(lumenboxTranscriptIdentity(main)).toEqual({ agentId: AGENT, conversation: 'main', epoch: null });
      expect(lumenboxTranscriptIdentity(side)).toEqual({ agentId: AGENT, conversation: 'feishu-zongheng-oc_1-om_2', epoch: null });
      expect(lumenboxTranscriptIdentity(fork)).toEqual({ agentId: AGENT, conversation: 'fork/main-mv1-1', epoch: null });
      expect(lumenboxTranscriptIdentity(join(agents, OTHER_AGENT, 'conversation.jsonl.epochs', '0', 'conversation.jsonl')))
        .toEqual({ agentId: OTHER_AGENT, conversation: 'main', epoch: 0 });
      expect(lumenboxTranscriptIdentity(join(agents, AGENT, 'memory.jsonl'))).toBeNull();
      // mtime 窗口之外的旧 transcript 不发现(与其它 provider 同规则)。
      expect(lumenboxTranscriptFiles(agents, Date.now() + 3 * 86_400_000)).toEqual([]);
    } finally {
      home.close();
    }
  });

  test('会话行:id = lumenbox:<agentId>:<conversation>,标题取 agent 名 + 首条用户原话,起止时间取首条与 mtime', () => {
    const home = createHome();
    try {
      const file = join(home.root, 'agents', AGENT, 'conversation.jsonl');
      writeFileSync(file, jsonl(transcript()));
      const row = extractLumenBoxSession(file, T0 + 60_000);
      expect(row).toMatchObject({
        id: sessionKey('lumenbox', `${AGENT}:main`),
        provider: 'lumenbox',
        nativeId: `${AGENT}:main`,
        cwd: null,
        title: `Ada · ${PERSON_ASK}`,
        sourceFile: file,
        startedAt: T0,
        updatedAt: T0 + 60_000,
      });
    } finally {
      home.close();
    }
  });

  test('上下文 epoch:当前 epoch 的 transcript 沿用会话 id,更早的各自成会话;state.json 读不了时全部按早期 epoch', () => {
    const home = createHome();
    try {
      const agents = lumenboxAgentsRoot(home.root);
      const epochs = join(agents, AGENT, 'conversation.jsonl.epochs');
      mkdirSync(join(epochs, '0'), { recursive: true });
      mkdirSync(join(epochs, '1'), { recursive: true });
      const old = join(epochs, '0', 'conversation.jsonl');
      const current = join(epochs, '1', 'conversation.jsonl');
      writeFileSync(old, jsonl([{ role: 'user', text: '旧话题的第一句', at: at(0) }]));
      writeFileSync(current, jsonl([{ role: 'user', text: '新话题的第一句', at: at(10_000) }]));
      writeFileSync(join(epochs, 'state.json'), JSON.stringify({ schema: 1, epoch: 1, mode: 'normal', operations: [] }));
      const identities = lumenboxTranscriptFiles(agents, 0).map((path) => [path, lumenboxTranscriptIdentity(path)]);
      expect(identities).toEqual([
        [old, { agentId: AGENT, conversation: 'main', epoch: 0 }],
        [current, { agentId: AGENT, conversation: 'main', epoch: 1 }],
      ]);
      expect(extractSessionFileOrThrow('lumenbox', current, T0 + 20_000)).toMatchObject({ id: sessionKey('lumenbox', `${AGENT}:main`), title: 'Ada · 新话题的第一句' });
      expect(extractSessionFileOrThrow('lumenbox', old, T0 + 20_000)).toMatchObject({ id: sessionKey('lumenbox', `${AGENT}:main#e0`), nativeId: `${AGENT}:main#e0` });
      writeFileSync(join(epochs, 'state.json'), '{torn');
      expect(extractSessionFileOrThrow('lumenbox', current, T0 + 20_000)?.id).toBe(sessionKey('lumenbox', `${AGENT}:main#e1`));
    } finally {
      home.close();
    }
  });
});

function extractSessionFileOrThrow(provider: string, path: string, mtimeMs: number) {
  const rows = extractSessionRecords(provider, path, mtimeMs);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

describe('transcript 条目 → 消息行', () => {
  test('用户原话、助手正文、工具调用、压缩摘要各成其行;工具结果不入库;host 写的 user 条目不当用户原话', () => {
    resetLumenBoxTranscriptCounters();
    const sessionId = sessionKey('lumenbox', `${AGENT}:main`);
    const rows = transcript().flatMap((entry, index) => messagesFromRecord('lumenbox', sessionId, entry as Record<string, unknown>, index + 1));
    expect(rows.map((row) => [row.id.slice(sessionId.length + 1), row.role, row.kind, row.toolName ?? null])).toEqual([
      ['2', 'user', 'text', null],
      ['3', 'assistant', 'text', null],
      ['3:1', 'tool', 'tool_use', 'bash'],
      ['3:3', 'tool', 'tool_use', 'read_file'],
      ['5', 'assistant', 'text', null],
      ['8', 'user', 'text', null],
      ['9', 'system', 'summary', null],
      ['10', 'user', 'text', null],
    ]);
    expect(rows[0]!.text).toBe(PERSON_ASK);
    expect(rows[0]!.timestamp).toBe(T0 + 1_000);
    // 一个 blocks 条目里的多段正文合成一行。
    expect(rows[1]!.text).toBe('先看一下仓库。\n再读一下文件。');
    // bash 的可检索正文是命令本身(INV-900 的规则对 lumenbox 的 bash 同样成立)。
    expect(rows[2]!.text).toBe('git log --oneline -5');
    expect(JSON.parse(rows[3]!.text)).toEqual({ path: '/work/CHANGELOG.md' });
    // 分隔线之后是同一回合里同事的消息,不是用户的。
    expect(rows[5]!.text).toBe('再加一段致谢');
    expect(rows[6]).toMatchObject({ role: 'system', kind: 'summary', text: 'This session is being continued. The summary: 整理了发布说明。' });
    expect(lumenboxTranscriptCounters).toEqual({ hostAuthored: 3, results: 1, unrecognized: 1 });
  });

  test('分类规则:只有用户亲手写的才算原话', () => {
    const sessionId = sessionKey('lumenbox', `${AGENT}:main`);
    const userText = (entry: Record<string, unknown>): string[] => messagesFromLumenBoxEntry(sessionId, entry, 1).map((row) => row.text);
    expect(userText({ role: 'user', text: '帮我看一下', at: at(0) })).toEqual(['帮我看一下']);
    expect(userText({ role: 'user', text: '帮我看一下', at: at(0), fromPerson: true })).toEqual(['帮我看一下']);
    expect(userText({ role: 'user', text: '帮我看一下', at: at(0), host: true })).toEqual([]);
    expect(userText({ role: 'user', text: '[from the host (budget)] 停一下', at: at(0) })).toEqual([]);
    expect(userText({ role: 'user', text: '<host_notification>\nquota\n</host_notification>', at: at(0) })).toEqual([]);
    expect(userText({ role: 'user', text: '[agent] Bo said: 好了吗', at: at(0) })).toEqual([]);
    expect(userText({ role: 'user', text: '[template setup] …', at: at(0) })).toEqual([]);
    expect(userText({ role: 'user', text: '[first run] …', at: at(0) })).toEqual([]);
    // 空白正文不成行;没有正文的条目按不识别计。
    expect(userText({ role: 'user', text: '   ', at: at(0) })).toEqual([]);
    expect(messagesFromLumenBoxEntry(sessionId, { role: 'system', text: 'x', at: at(0) }, 1)).toEqual([]);
  });
});

describe('会话目录与消息索引(collectSessionCatalog)', () => {
  test('LumenBox 对话进目录与消息索引;message_search 与 read_session 可读;续扫只解析新增行', async () => {
    const home = createHome();
    const store = openMemoryDb();
    try {
      const main = join(home.root, 'agents', AGENT, 'conversation.jsonl');
      const side = join(home.root, 'agents', AGENT, 'conversations', 'feishu-zongheng-oc_1-om_2.jsonl');
      mkdirSync(join(side, '..'), { recursive: true });
      writeFileSync(main, jsonl(transcript()));
      writeFileSync(side, jsonl([{ role: 'user', text: '飞书群里问的一句话', at: at(0), causedBy: ['m-9'], fromPerson: true }, { role: 'assistant', text: '好', at: at(500) }]));
      writeFileSync(home.usage, jsonl([usageRow(1), usageRow(2, { conversation: 'feishu-zongheng-oc_1-om_2' })]));

      const options = { ...isolatedOptions(), lumenboxRoot: home.root };
      // collectUsageReport 末尾会跑一遍会话目录:用量与会话在同一轮里对上。
      await collectUsageReport(store, options);

      const mainId = sessionKey('lumenbox', `${AGENT}:main`);
      const sideId = sessionKey('lumenbox', `${AGENT}:feishu-zongheng-oc_1-om_2`);
      const rows = store.listSessionRows().filter((row) => row.provider === 'lumenbox').sort((a, b) => a.id.localeCompare(b.id));
      expect(rows.map((row) => [row.id, row.title, row.sourceFile])).toEqual([
        [sideId, 'Ada · 飞书群里问的一句话', side],
        [mainId, `Ada · ${PERSON_ASK}`, main],
      ]);
      // usage 行按会话 id 挂到目录行上,不另建无标题的 stub。
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.id === mainId)).toMatchObject({ totalTokens: 1_120 });
      expect(rows.find((row) => row.id === sideId)).toMatchObject({ totalTokens: 1_120 });

      // message_search 走的是 FTS。
      expect(store.searchSessionMessages('changelog').map((hit) => hit.sessionId)).toEqual([mainId]);
      expect(store.searchSessionMessages('git log --oneline').map((hit) => hit.sessionId)).toEqual([mainId]);
      // host 写的条目与工具结果都不在索引里。
      expect(store.searchSessionMessages('Wrap up soon')).toEqual([]);
      expect(store.searchSessionMessages('abc123')).toEqual([]);

      // MCP:read_session role=user 只看到用户原话。
      const server = createServer(
        store,
        { refreshPlan: async () => ({ ok: true, slug: 'kimi', windows: [] }) } as never,
        { port: 9291, plans: DEFAULT_PLANS },
        { spawnScan: () => ({ exited: Promise.resolve(0) }) },
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
        const res = await server.request('http://localhost/mcp', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
        const body = await res.json() as { result?: { content?: Array<{ text: string }>; isError?: boolean } };
        expect(body.result?.isError ?? false).toBe(false);
        return (body.result?.content ?? []).map((block) => block.text).join('\n');
      };
      const userView = await call('read_session', { session_id: mainId, role: 'user' });
      expect(userView).toContain(PERSON_ASK);
      expect(userView).toContain('再加一段致谢');
      expect(userView).not.toContain('Wrap up soon');
      expect(userView).not.toContain('Continue with the second half');
      expect(userView).not.toContain('发布说明好了吗');
      const search = JSON.parse(await call('message_search', { q: '整理好了' })) as { hits?: Array<{ sessionId?: string }> };
      expect(JSON.stringify(search)).toContain(mainId);

      // 续扫:追加两行,只多这两行的消息;未变的 side 会话不重写。
      const before = store.listSessionMessagePage(sideId, 1, 50).total;
      appendFileSync(main, jsonl([{ role: 'user', text: '追加的一句', at: at(11_000) }, { role: 'assistant', text: '追加的回复', at: at(12_000) }]));
      await collectSessionCatalog(store, options);
      const page = store.listSessionMessagePage(mainId, 1, 50);
      expect(page.rows.slice(-2).map((row) => [row.role, row.text])).toEqual([['user', '追加的一句'], ['assistant', '追加的回复']]);
      expect(page.rows).toHaveLength(10);
      expect(store.listSessionMessagePage(sideId, 1, 50).total).toBe(before);
      expect(store.getSessionIndexState(main)?.parsedBytes).toBe(statSync(main).size);
    } finally {
      store.close();
      home.close();
    }
  });

  test('隐藏与墓碑沿用 session_user_meta:隐藏标志在重扫后还在;墓碑过的会话重扫不复活', async () => {
    const home = createHome();
    const store = openMemoryDb();
    try {
      const main = join(home.root, 'agents', AGENT, 'conversation.jsonl');
      const side = join(home.root, 'agents', AGENT, 'conversations', 'feishu-zongheng-oc_1-om_2.jsonl');
      mkdirSync(join(side, '..'), { recursive: true });
      writeFileSync(main, jsonl(transcript()));
      writeFileSync(side, jsonl([{ role: 'user', text: '要删掉的会话', at: at(0) }]));
      const options = { ...isolatedOptions(), lumenboxRoot: home.root };
      await collectSessionCatalog(store, options);
      const mainId = sessionKey('lumenbox', `${AGENT}:main`);
      const sideId = sessionKey('lumenbox', `${AGENT}:feishu-zongheng-oc_1-om_2`);
      store.setSessionHidden(mainId, true);
      store.tombstoneSession(sideId, side);

      await collectSessionCatalog(store, options);
      expect(store.getSessionUserMetaMap().get(mainId)?.hidden).toBe(true);
      expect(store.getSession(sideId)).toBeNull();
      expect(store.listSessionRows().filter((row) => row.provider === 'lumenbox').map((row) => row.id)).toEqual([mainId]);
      expect(store.listSessionMessagePage(sideId, 1, 50).total).toBe(0);
    } finally {
      store.close();
      home.close();
    }
  });

  test('坏行不拖垮整份 transcript:解析不了的行跳过,其余照常入库', async () => {
    const home = createHome();
    const store = openMemoryDb();
    try {
      const main = join(home.root, 'agents', AGENT, 'conversation.jsonl');
      writeFileSync(main, [
        JSON.stringify({ role: 'user', text: '第一句', at: at(0) }),
        '{torn line',
        JSON.stringify({ role: 'assistant', text: '第二句', at: at(1_000) }),
      ].join('\n') + '\n');
      await collectSessionCatalog(store, { ...isolatedOptions(), lumenboxRoot: home.root });
      const page = store.listSessionMessagePage(sessionKey('lumenbox', `${AGENT}:main`), 1, 50);
      expect(page.rows.map((row) => row.text)).toEqual(['第一句', '第二句']);
    } finally {
      store.close();
      home.close();
    }
  });
});

