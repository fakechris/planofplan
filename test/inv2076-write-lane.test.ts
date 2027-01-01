// INV-2076:daemon 主进程与扫描子进程共用一个库的写锁。子进程的大事务 / VACUUM
// 期间,主线程上任何一次同步写都会在 SQLite 的 busy handler 里睡到 busy_timeout
// (15s),多个写连起来就是分钟级停摆(本机实测 10 分钟 /api/overview 全超时,
// sample 2316/2316 帧都在 btreeInvokeBusyHandler → nanosleep)。这里锁定:
// 1) Store.writeLane 把等锁挪出事件循环;2) daemon 主进程可达的写全部走通道;
// 3) housekeeping 不在主线程上做;4) 等不到锁统一 503,不让调度器崩。
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registry } from '../src/adapters/index.ts';
import { DEFAULT_PLANS, type AppConfig } from '../src/config.ts';
import { HOUSEKEEPING_INITIAL_DELAY_MS, Scheduler } from '../src/core.ts';
import {
  DbBusyError,
  DEFAULT_BUSY_TIMEOUT_MS,
  SCHEDULER_WRITE_LANE_DEADLINE_MS,
  WRITE_LANE_DEADLINE_MS,
  isSqliteBusyError,
  openDb,
  type Store,
} from '../src/db.ts';
import { deliverHandoff } from '../src/handoff.ts';
import { runHousekeeping } from '../src/maintenance.ts';
import { createServer, type ServerOptions } from '../src/server.ts';
import type { PlanAdapter, PlanConfig, QuotaWindow } from '../src/types.ts';

// ── 夹具 ────────────────────────────────────────────────────────────
let root = '';
const stores: Store[] = [];
const holders: Database[] = [];

function tmpDb(name: string): { path: string; store: Store } {
  const path = join(root, `${name}.db`);
  const store = openDb(path);
  stores.push(store);
  return { path, store };
}

/** 模拟持写锁的扫描子进程:另一条连接 BEGIN IMMEDIATE 后不提交。 */
function holdWriteLock(path: string): Database {
  const db = new Database(path, { strict: true });
  db.exec('PRAGMA busy_timeout = 0');
  db.exec('BEGIN IMMEDIATE');
  holders.push(db);
  return db;
}

function release(holder: Database): void {
  holder.exec('COMMIT');
  holder.close();
  const index = holders.indexOf(holder);
  if (index >= 0) holders.splice(index, 1);
}

/** 探针:ms 内 setInterval(5ms) 相邻两次触发的最大间隔。事件循环被同步写堵住时间隔会飙高。 */
async function maxTickGap(ms: number): Promise<number> {
  let max = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    max = Math.max(max, now - last);
    last = now;
  }, 5);
  await Bun.sleep(ms);
  clearInterval(timer);
  return max;
}

/** 让已排队的微任务跑一轮,再看 Promise 是否已落定。 */
async function settledYet(pending: unknown): Promise<boolean> {
  let settled = false;
  void Promise.resolve(pending).then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 50; i++) await Promise.resolve();
  return settled;
}

const syncPlans = (store: Store): void => {
  for (const plan of DEFAULT_PLANS) store.syncPlan(plan);
};

const schedulerStub = {
  refreshPlan: async (slug: string) => ({ ok: true, slug, windows: [] }),
};

function server(store: Store, extra: ServerOptions = {}) {
  return createServer(store, schedulerStub as never, { port: 9291, plans: DEFAULT_PLANS }, { writeLaneDeadlineMs: 4_000, ...extra });
}

const STAR = (app: ReturnType<typeof server>) =>
  app.request('/api/sessions/claude%3Ax/star', {
    method: 'POST',
    body: JSON.stringify({ starred: true }),
    headers: { 'content-type': 'application/json' },
  });

const starredOf = (store: Store, id: string): number | undefined =>
  (store.db.query('SELECT starred FROM session_user_meta WHERE session_id = ?').get(id) as { starred: number } | null)?.starred;

const WINDOW: QuotaWindow = {
  window: 'rolling_5h', label: '5H', used: 10, total: 100, unit: 'requests', percentage: 10, resetAt: Date.now() + 3_600_000, note: null,
};

const ADAPTER = 'fake-inv2076';
const PLAN: PlanConfig = { slug: 'laned', name: 'Laned', adapter: ADAPTER, enabled: false, pollIntervalSec: 60, credRef: null, extra: {} };
const CFG: AppConfig = { port: 9291, plans: [PLAN] };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'planofplan-inv2076-'));
});

afterEach(() => {
  while (holders.length) {
    const holder = holders.pop()!;
    try { holder.exec('ROLLBACK'); } catch { /* already released */ }
    try { holder.close(); } catch { /* already closed */ }
  }
  while (stores.length) {
    const store = stores.pop()!;
    try { store.close(); } catch { /* already closed */ }
  }
  delete registry[ADAPTER];
  rmSync(root, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// ── Store.writeLane ─────────────────────────────────────────────────
describe('Store.writeLane:等锁不占事件循环(INV-2076)', () => {
  test('写锁被别的连接占着时立刻让出事件循环,释放后完成;work 在写事务里执行', async () => {
    const { path, store } = tmpDb('lane-wait');
    syncPlans(store);
    const holder = holdWriteLock(path);
    let insideTx = null as boolean | null;
    const pending = store.writeLane(() => {
      insideTx = store.inTransaction;
      store.setState('kimi', { last_error: 'written in lane' });
    });
    expect(await settledYet(pending)).toBe(false);
    expect(store.getState('kimi')?.last_error ?? null).not.toBe('written in lane');
    // 等锁的这 300ms 里事件循环照常转
    expect(await maxTickGap(300)).toBeLessThan(80);
    release(holder);
    await pending;
    expect(insideTx).toBe(true);
    const lastError: string | null = store.getState('kimi')?.last_error ?? null;
    expect(lastError).toBe('written in lane');
  });

  test('到期仍拿不到锁抛 DbBusyError(带尝试次数与等待时长),work 一次都没执行', async () => {
    const { path, store } = tmpDb('lane-deadline');
    holdWriteLock(path);
    let ran = 0;
    const started = Date.now();
    let caught: unknown;
    try {
      await store.writeLane(() => { ran += 1; }, { deadlineMs: 200 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DbBusyError);
    const busy = caught as DbBusyError;
    expect(busy.attempts).toBeGreaterThanOrEqual(2);
    expect(busy.waitedMs).toBeGreaterThanOrEqual(150);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(busy.name).toBe('DbBusyError');
    expect(ran).toBe(0);
  });

  test('非 BUSY 的错误立刻抛出,不重试', async () => {
    const { store } = tmpDb('lane-passive');
    let calls = 0;
    await expect(store.writeLane(() => { calls += 1; throw new Error('boom'); })).rejects.toThrow('boom');
    expect(calls).toBe(1);
  });

  test('work 抛错时整体回滚;work 里的多条语句是原子的', async () => {
    const { store } = tmpDb('lane-atomic');
    syncPlans(store);
    store.setState('kimi', { last_error: 'before' });
    await expect(store.writeLane(() => {
      store.setState('kimi', { last_error: 'after' });
      store.insertWindows('kimi', [WINDOW], 123);
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(store.getState('kimi')?.last_error).toBe('before');
    expect(store.latestByPlan('kimi')).toHaveLength(0);
    expect(store.inTransaction).toBe(false);
  });

  test('isSqliteBusyError 只认锁类错误', () => {
    expect(isSqliteBusyError(new Error('database is locked'))).toBe(true);
    expect(isSqliteBusyError(new Error('database table is locked'))).toBe(true);
    expect(isSqliteBusyError(new Error('no such table: x'))).toBe(false);
    expect(isSqliteBusyError('database is locked')).toBe(true);
    expect(isSqliteBusyError(null)).toBe(false);
  });

  test('openDb 的 busyTimeoutMs 在开库后生效(迁移仍按缺省等待);缺省仍是 15s', () => {
    const plain = openDb(join(root, 'plain.db'));
    stores.push(plain);
    expect(DEFAULT_BUSY_TIMEOUT_MS).toBe(15_000);
    expect(plain.busyTimeoutMs).toBe(15_000);
    expect((plain.db.query('PRAGMA busy_timeout').get() as { timeout: number }).timeout).toBe(15_000);
    const bounded = openDb(join(root, 'bounded.db'), { busyTimeoutMs: 1_000 });
    stores.push(bounded);
    expect(bounded.busyTimeoutMs).toBe(1_000);
    expect((bounded.db.query('PRAGMA busy_timeout').get() as { timeout: number }).timeout).toBe(1_000);
    expect(WRITE_LANE_DEADLINE_MS).toBeGreaterThan(0);
    expect(SCHEDULER_WRITE_LANE_DEADLINE_MS).toBeGreaterThan(WRITE_LANE_DEADLINE_MS);
  });
});

// ── 请求路径 ─────────────────────────────────────────────────────────
describe('daemon 请求路径的写走通道', () => {
  test('写锁被占:读照常快;星标挂起但不堵事件循环;释放后 200 并落库', async () => {
    const { path, store } = tmpDb('http-star');
    syncPlans(store);
    const app = server(store);
    const holder = holdWriteLock(path);

    const started = Date.now();
    const overview = await app.request('/api/overview');
    expect(overview.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(500);

    const write = STAR(app);
    expect(await settledYet(write)).toBe(false);
    expect(await maxTickGap(300)).toBeLessThan(80);
    release(holder);
    const res = await write;
    expect(res.status).toBe(200);
    expect(((await res.json()) as { starred: boolean }).starred).toBe(true);
    expect(starredOf(store, 'claude:x')).toBe(1);
  });

  test('等不到锁:503 + Retry-After,body 里 ok=false 并说明原因', async () => {
    const { path, store } = tmpDb('http-503');
    syncPlans(store);
    const app = server(store, { writeLaneDeadlineMs: 200 });
    holdWriteLock(path);
    const res = await STAR(app);
    expect(res.status).toBe(503);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/写锁|数据库/);
    expect(starredOf(store, 'claude:x')).toBeUndefined();
  });

  test('告警判定落库走通道', async () => {
    const { path, store } = tmpDb('http-alerts');
    syncPlans(store);
    const app = server(store);
    const holder = holdWriteLock(path);
    const check = app.request('/api/alerts/check', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    expect(await settledYet(check)).toBe(false);
    expect(await maxTickGap(200)).toBeLessThan(80);
    release(holder);
    expect((await check).status).toBe(200);
  });

  test('删除(墓碑)与恢复走通道', async () => {
    const { path, store } = tmpDb('http-tombstone');
    syncPlans(store);
    const app = server(store);
    const holder = holdWriteLock(path);
    const del = app.request('/api/sessions/claude%3Ax', { method: 'DELETE' });
    expect(await settledYet(del)).toBe(false);
    release(holder);
    expect((await del).status).toBe(200);
    expect(store.db.query('SELECT deleted_at FROM session_user_meta WHERE session_id = ?').get('claude:x')).toBeDefined();
    const holder2 = holdWriteLock(path);
    const restore = app.request('/api/sessions/claude%3Ax/restore', { method: 'POST' });
    expect(await settledYet(restore)).toBe(false);
    release(holder2);
    expect((await restore).status).toBe(200);
    expect((store.db.query('SELECT deleted_at FROM session_user_meta WHERE session_id = ?').get('claude:x') as { deleted_at: number | null }).deleted_at).toBeNull();
  });

  test('交接包交付:文件照常导出,handoffs 落库走通道', async () => {
    const { path, store } = tmpDb('http-handoff');
    const outDir = mkdtempSync(join(tmpdir(), 'planofplan-inv2076-out-'));
    const pkg = { title: 'T', markdown: '# Handoff:\n\nx', defaultDir: null, sourceType: 'session' as const, sourceId: 'claude:h1' };
    const holder = holdWriteLock(path);
    const pending = deliverHandoff(store, pkg, { mode: 'file', targetDir: outDir });
    expect(await settledYet(pending)).toBe(false);
    expect(await maxTickGap(200)).toBeLessThan(80);
    release(holder);
    const result = await pending;
    expect(result.ok).toBe(true);
    rmSync(outDir, { recursive: true, force: true });
    expect(store.handoffsFor('session', 'claude:h1')).toHaveLength(1);
  });
});

// ── 调度器 ───────────────────────────────────────────────────────────
describe('调度器:落库走通道,housekeeping 不在主线程', () => {
  const fakeAdapter = (): PlanAdapter => ({
    slug: ADAPTER,
    detectCredentials: async () => ({ kind: 'bearer', value: 'test', source: 'manual' }),
    fetchUsage: async () => [WINDOW],
  });

  test('refreshPlan 的落库走通道:锁被占时挂起不堵,释放后完成', async () => {
    registry[ADAPTER] = fakeAdapter();
    const { path, store } = tmpDb('sched-refresh');
    store.syncPlan(PLAN);
    const scheduler = new Scheduler(store, CFG);
    const holder = holdWriteLock(path);
    const pending = scheduler.refreshPlan(PLAN.slug);
    expect(await settledYet(pending)).toBe(false);
    expect(await maxTickGap(300)).toBeLessThan(80);
    release(holder);
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(store.latestByPlan(PLAN.slug)).toHaveLength(1);
    expect(store.getState(PLAN.slug)?.last_success_at).not.toBeNull();
  });

  test('等不到锁不抛:返回 ok:false,不让调度器崩', async () => {
    registry[ADAPTER] = fakeAdapter();
    const { path, store } = tmpDb('sched-busy');
    store.syncPlan(PLAN);
    const scheduler = new Scheduler(store, CFG, { writeLaneDeadlineMs: 150 });
    holdWriteLock(path);
    const result = await scheduler.refreshPlan(PLAN.slug);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/写锁|数据库/);
  });

  test('有维护 runner 时 housekeeping 交给 runner(子进程),主线程不碰 prune / FTS 合并', async () => {
    const { store } = tmpDb('sched-runner');
    const prune = spyOn(store, 'pruneSnapshotsBefore');
    const optimize = spyOn(store, 'optimizeSearchIndex');
    let runs = 0;
    const scheduler = new Scheduler(store, { port: 9291, plans: [] }, { housekeepingDelayMs: 5 });
    scheduler.setMaintenanceRunner(async () => { runs += 1; });
    scheduler.start();
    await Bun.sleep(60);
    scheduler.stop();
    expect(runs).toBe(1);
    expect(prune).not.toHaveBeenCalled();
    expect(optimize).not.toHaveBeenCalled();
  });

  test('没有 runner 时退回在通道里执行', async () => {
    const { store } = tmpDb('sched-fallback');
    const prune = spyOn(store, 'pruneSnapshotsBefore');
    const scheduler = new Scheduler(store, { port: 9291, plans: [] }, { housekeepingDelayMs: 5 });
    scheduler.start();
    await Bun.sleep(60);
    scheduler.stop();
    expect(prune).toHaveBeenCalledTimes(1);
  });

  test('createServer 把 db maintain 子进程接成维护 runner', async () => {
    const { store } = tmpDb('sched-spawn');
    const spawned: string[][] = [];
    const scheduler = new Scheduler(store, { port: 9291, plans: [] }, { housekeepingDelayMs: 5 });
    createServer(store, scheduler, { port: 9291, plans: [] }, {
      // daemon 模式(live / startupScan)才接子进程;测试里没有进程边界时不派生
      startupScan: true,
      spawnScan: (args) => { spawned.push(args); return { exited: Promise.resolve(0) }; },
    });
    scheduler.start();
    await Bun.sleep(80);
    scheduler.stop();
    expect(spawned.filter((args) => args[0] === 'db' && args[1] === 'maintain')).toHaveLength(1);
  });

  test('非 daemon 模式(没有 live / startupScan)不接子进程 runner,housekeeping 留在进程内', async () => {
    const { store } = tmpDb('sched-inline');
    const spawned: string[][] = [];
    const prune = spyOn(store, 'pruneSnapshotsBefore');
    const scheduler = new Scheduler(store, { port: 9291, plans: [] }, { housekeepingDelayMs: 5 });
    createServer(store, scheduler, { port: 9291, plans: [] }, {
      spawnScan: (args) => { spawned.push(args); return { exited: Promise.resolve(0) }; },
    });
    scheduler.start();
    await Bun.sleep(60);
    scheduler.stop();
    expect(spawned).toHaveLength(0);
    expect(prune).toHaveBeenCalledTimes(1);
  });

  test('stop() 撤掉尚未触发的首轮 housekeeping;缺省延迟是 3s', async () => {
    const { store } = tmpDb('sched-stop');
    expect(HOUSEKEEPING_INITIAL_DELAY_MS).toBe(3_000);
    let runs = 0;
    const scheduler = new Scheduler(store, { port: 9291, plans: [] }, { housekeepingDelayMs: 40 });
    scheduler.setMaintenanceRunner(async () => { runs += 1; });
    scheduler.start();
    scheduler.stop();
    await Bun.sleep(80);
    expect(runs).toBe(0);
  });
});

// ── db maintain 子命令 ───────────────────────────────────────────────
describe('planofplan db maintain', () => {
  test('runHousekeeping 清掉过期快照并合并 FTS', () => {
    const { store } = tmpDb('maintain-run');
    store.syncPlan(PLAN);
    const now = Date.now();
    store.insertWindows(PLAN.slug, [WINDOW], now - 400 * 86_400_000);
    store.insertWindows(PLAN.slug, [{ ...WINDOW, used: 20, percentage: 20 }], now);
    const result = runHousekeeping(store, now);
    expect(result.pruned).toBe(1);
    expect(result.optimized).toBe(true);
    expect(store.latestByPlan(PLAN.slug)[0]?.percentage).toBe(20);
  });

  test('CLI:planofplan db maintain --db <path> --json 退出 0 并输出 JSON', async () => {
    const { path, store } = tmpDb('maintain-cli');
    store.syncPlan(PLAN);
    store.insertWindows(PLAN.slug, [WINDOW], Date.now() - 400 * 86_400_000);
    store.close();
    stores.pop();
    const proc = Bun.spawn(['bun', 'src/cli.ts', 'db', 'maintain', '--db', path, '--json'], {
      cwd: join(import.meta.dir, '..'),
      env: process.env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const out = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    expect(await proc.exited).toBe(0);
    expect(err).toBe('');
    expect(JSON.parse(out)).toMatchObject({ ok: true, pruned: 1, optimized: true });
  });
});
