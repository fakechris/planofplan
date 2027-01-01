import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { openMemoryDb } from '../src/db.ts';
import { materializePlanFiles, PLAN_CAPTURE_GC_BYTES, PLAN_CAPTURE_GC_EVERY, PLAN_WALK_GC_EVERY } from '../src/plans.ts';
import { classifyMessageIntent, materializeRequirements, REQUIREMENT_GC_EVERY } from '../src/requirements.ts';
import { collectSessionCatalog } from '../src/sessions.ts';
import type { SessionMessageRow, SessionRecord } from '../src/types.ts';

/**
 * 扫描后的物化阶段的内存上界(INV-4005)。冷扫实测:plan 文件捕获循环里每个文件的
 * 正文、行数组、解析结果用完即弃,但循环是同步的,JSC 不在里面回收,6,000 多个
 * 文件的垃圾叠到相位结束,phys_footprint 487 MB(强制回收后驻留 136 MB)。
 * 这里锁定回收的节奏:每捕获 PLAN_CAPTURE_GC_EVERY 个文件回收一次,用注入的
 * 回调数它被调用的位置;没有捕获就不回收。
 */
describe('plan 文件捕获循环的回收节奏 (INV-4005)', () => {
  test('每捕获 gcEvery 个文件回收一次,位置正好在整批处;默认批量不超过 1,000', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planofplan-plan-gc-'));
    try {
      const store = openMemoryDb();
      store.upsertSessions([session({ id: 'claude:p1', provider: 'claude', nativeId: 'p1', cwd: root })]);
      const dir = join(root, 'plans');
      mkdirSync(dir);
      const total = PLAN_CAPTURE_GC_EVERY * 2 + 500;
      for (let i = 0; i < total; i += 1) writeFileSync(join(dir, `p${i}.md`), `# Plan ${i}\n\n- [ ] 步骤一\n`);
      const rowsAtGc: number[] = [];
      const rowsNow = (): number => (store.db.query('SELECT COUNT(*) AS n FROM plan_files').get() as { n: number }).n;

      // 用默认节奏(回调里记下当时已入库的行数)
      expect(await materializePlanFiles(store, { spotlight: false, gc: () => rowsAtGc.push(rowsNow()) })).toBe(total);
      expect(PLAN_CAPTURE_GC_EVERY).toBe(1_000);
      // 进循环前先回收一次(目录树遍历的垃圾),之后每 1,000 个捕获一次
      expect(rowsAtGc).toEqual([0, 1_000, 2_000]);
      expect(rowsNow()).toBe(total);

      // 没有新捕获(mtime 未变):循环里不再回收,只剩进循环前那一次
      rowsAtGc.length = 0;
      expect(await materializePlanFiles(store, { spotlight: false, gc: () => rowsAtGc.push(rowsNow()) })).toBe(0);
      expect(rowsAtGc).toEqual([total]);

      // 节奏可调;0 表示不回收
      const fresh = openMemoryDb();
      fresh.upsertSessions([session({ id: 'claude:p1', provider: 'claude', nativeId: 'p1', cwd: root })]);
      const seen: number[] = [];
      expect(await materializePlanFiles(fresh, { spotlight: false, gcEvery: 700, gc: () => seen.push(1) })).toBe(total);
      expect(seen.length).toBe(4); // 进循环前一次 + 700 / 1,400 / 2,100
      store.db.close();
      fresh.db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('目录树遍历每 PLAN_WALK_GC_EVERY 个根回收一次,进捕获循环前再回收一次', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planofplan-plan-gc-walk-'));
    try {
      // 每个捕获要对所在目录跑 git:450 个目录就是 900 次真 git,用假的顶掉(只数回收次数)
      const bin = join(root, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'git'), '#!/bin/sh\nexit 1\n');
      chmodSync(join(bin, 'git'), 0o755);
      const pathBefore = process.env.PATH;
      process.env.PATH = `${bin}${delimiter}${pathBefore}`;
      try {
        const store = openMemoryDb();
        const roots = PLAN_WALK_GC_EVERY * 2 + 50;
        const sessions: SessionRecord[] = [];
        for (let i = 0; i < roots; i += 1) {
          const dir = join(root, `p${i}`);
          mkdirSync(dir);
          writeFileSync(join(dir, 'task_plan.md'), `# Plan ${i}\n`);
          sessions.push(session({ id: `claude:w${i}`, provider: 'claude', nativeId: `w${i}`, cwd: dir }));
        }
        store.upsertSessions(sessions);
        expect(PLAN_WALK_GC_EVERY).toBe(200);
        const gcAt: number[] = [];
        expect(await materializePlanFiles(store, { spotlight: false, gc: () => gcAt.push(1) })).toBe(roots);
        // 遍历里 2 次(第 200、400 个根之后)+ 进循环前 1 次;450 个捕获不到 1,000,字节也远不到 8 MB
        expect(gcAt.length).toBe(3);
        store.db.close();
      } finally {
        process.env.PATH = pathBefore;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000); // 900 次假的 git 进程,机器忙时会超过默认的 5 秒

  test('按正文大小回收:个数不到阈值,读满 gcEveryBytes 也回收', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planofplan-plan-gc-bytes-'));
    try {
      const store = openMemoryDb();
      store.upsertSessions([session({ id: 'claude:p1', provider: 'claude', nativeId: 'p1', cwd: root })]);
      const dir = join(root, 'plans');
      mkdirSync(dir);
      // 20 个各 1 MB 出头的文件(中文正文:UTF-8 字节比 JS 字符数多),个数阈值关掉,只按字节算
      const body = `# Plan\n\n${'- [ ] 步骤\n'.repeat(66_000)}`;
      for (let i = 0; i < 20; i += 1) writeFileSync(join(dir, `big${i}.md`), body);
      const fileBytes = statSync(join(dir, 'big0.md')).size;
      expect(fileBytes).toBeGreaterThan(body.length); // 字节按磁盘上的算,不按字符数
      expect(PLAN_CAPTURE_GC_BYTES).toBe(8 * 1024 * 1024);
      const rowsAtGc: number[] = [];
      const rowsNow = (): number => (store.db.query('SELECT COUNT(*) AS n FROM plan_files').get() as { n: number }).n;
      expect(await materializePlanFiles(store, { spotlight: false, gcEvery: 0, gcEveryBytes: 8 * fileBytes, gc: () => rowsAtGc.push(rowsNow()) })).toBe(20);
      // 进循环前一次(0);读满 8 个文件的字节回收一次(第 8 个之后),再读满 8 个(第 16 个之后);
      // 剩下的 4 个不到阈值
      expect(rowsAtGc).toEqual([0, 8, 16]);
      store.db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('需求物化的回收节奏与首行判定 (INV-4005)', () => {
  test('每处理 gcEvery 个 session 回收一次;默认 1,000', () => {
    const store = openMemoryDb();
    const total = REQUIREMENT_GC_EVERY * 2 + 300;
    const sessions: SessionRecord[] = [];
    const messages: SessionMessageRow[] = [];
    for (let i = 0; i < total; i += 1) {
      const sessionId = `claude:r${i}`;
      sessions.push(session({ id: sessionId, provider: 'claude', nativeId: `r${i}` }));
      messages.push(msg({ id: `${sessionId}:1`, sessionId, seq: 1, role: 'user', text: `把第 ${i} 个页面的入口改成列表布局` }));
    }
    store.upsertSessions(sessions);
    store.upsertSessionMessages(messages);
    // 回调里记"已经处理完的 session 数":span 归因每个 session 读一次 touches
    let touchesRead = 0;
    const listTouches = store.listSessionTouches.bind(store);
    store.listSessionTouches = (id: string) => { touchesRead += 1; return listTouches(id); };
    const gcAt: number[] = [];
    expect(materializeRequirements(store, { gc: () => gcAt.push(touchesRead) })).toBe(total);
    expect(REQUIREMENT_GC_EVERY).toBe(1_000);
    expect(requirementRows(store)).toBe(total);
    // 回收发生在处理第 1,000 / 2,000 个 session 之前:此前已处理完 999 / 1,999 个
    expect(gcAt).toEqual([999, 1_999]);
    // 关掉节奏就不回收
    gcAt.length = 0;
    materializeRequirements(store, { gcEvery: 0, gc: () => gcAt.push(0) });
    expect(gcAt).toEqual([]);
    store.db.close();
  });

  test('首行判定不 split 整篇:CRLF 行尾与多行正文的行为不变', () => {
    expect(classifyMessageIntent('你是一个测试助手\r\n第二行\r\n第三行')).toBe('noise');
    expect(classifyMessageIntent('你是一个测试助手\n第二行')).toBe('noise');
    expect(classifyMessageIntent('你是做什么的?\n补充说明')).toBe('requirement');
    // 首行以指令词开头但整篇很长 → 仍是 requirement(长度护栏)
    expect(classifyMessageIntent(`重启\n${'补充说明。'.repeat(60)}`)).toBe('requirement');
    expect(classifyMessageIntent('重启服务。')).toBe('directive');
  });
});

describe('collectSessionCatalog 收尾的计划态物化 (INV-4005)', () => {
  test('plan 文件物化抛错被 best-effort 接住:扫描正常返回,不留下未处理的 rejection', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planofplan-plan-tail-'));
    try {
      const store = openMemoryDb();
      store.upsertSessions([session({ id: 'claude:p1', provider: 'claude', nativeId: 'p1', cwd: root })]);
      // 以前调用方没有 await:async 函数里的异常变成 rejection,try/catch 接不到
      store.listPlanFiles = () => { throw new Error('plan_files 读不动了'); };
      const scanned = await collectSessionCatalog(store, isolatedOptions(root));
      expect(typeof scanned).toBe('number');
      // 之后的阶段照常:目录行还在
      expect(store.getSession('claude:p1')).not.toBeNull();
      store.db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('扫描收尾把 cwd 下的计划文件物化进来,快照幂等', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planofplan-plan-tail-'));
    try {
      writeFileSync(join(root, 'task_plan.md'), '# Task Plan: 收尾物化\n\n## Goal\n\n把计划文件物化\n');
      const store = openMemoryDb();
      store.upsertSessions([session({ id: 'claude:p1', provider: 'claude', nativeId: 'p1', cwd: root })]);
      await collectSessionCatalog(store, isolatedOptions(root));
      const files = store.listPlanFiles();
      expect(files).toHaveLength(1);
      expect(files[0]).toMatchObject({ path: join(root, 'task_plan.md'), kind: 'task_plan', title: '收尾物化', repo: root });
      expect(store.planSnapshotCount(files[0]!.id)).toBe(1);
      await collectSessionCatalog(store, isolatedOptions(root));
      expect(store.planSnapshotCount(files[0]!.id)).toBe(1);
      store.db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function session(partial: Partial<SessionRecord> & Pick<SessionRecord, 'id' | 'provider' | 'nativeId'>): SessionRecord {
  return {
    cwd: null,
    title: null,
    sourceFile: null,
    startedAt: null,
    updatedAt: Date.now(),
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: null,
    seenAt: Date.now(),
    ...partial,
  };
}

function msg(partial: Partial<SessionMessageRow> & Pick<SessionMessageRow, 'id' | 'sessionId' | 'seq' | 'role' | 'text'>): SessionMessageRow {
  return { ts: null, kind: 'text', toolName: null, ...partial } as SessionMessageRow;
}

function requirementRows(store: ReturnType<typeof openMemoryDb>): number {
  return (store.db.query('SELECT COUNT(*) AS n FROM requirements').get() as { n: number }).n;
}

/** 每个 provider 根与记忆根都指向不存在的目录:不碰真实 L0。 */
function isolatedOptions(root: string) {
  const missing = (name: string): string => join(root, `missing-${name}`);
  return {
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
    messageRetentionDays: 0,
  };
}
