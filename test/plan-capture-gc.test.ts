import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryDb } from '../src/db.ts';
import { materializePlanFiles, PLAN_CAPTURE_GC_EVERY } from '../src/plans.ts';
import { collectSessionCatalog } from '../src/sessions.ts';
import type { SessionRecord } from '../src/types.ts';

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
      expect(rowsAtGc).toEqual([1_000, 2_000]);
      expect(rowsNow()).toBe(total);

      // 没有新捕获(mtime 未变)就不回收
      rowsAtGc.length = 0;
      expect(await materializePlanFiles(store, { spotlight: false, gc: () => rowsAtGc.push(rowsNow()) })).toBe(0);
      expect(rowsAtGc).toEqual([]);

      // 节奏可调;0 表示不回收
      const fresh = openMemoryDb();
      fresh.upsertSessions([session({ id: 'claude:p1', provider: 'claude', nativeId: 'p1', cwd: root })]);
      const seen: number[] = [];
      expect(await materializePlanFiles(fresh, { spotlight: false, gcEvery: 700, gc: () => seen.push(1) })).toBe(total);
      expect(seen.length).toBe(3);
      store.db.close();
      fresh.db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
