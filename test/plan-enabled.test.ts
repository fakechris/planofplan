// INV-3292:设置页「停用 / 启用」plan 必须落到库,并立刻作用于运行中的调度器。
// enabled 是运行时字段(启动同步以库为准),调度器只读库——只写 config.json 的停用
// 等于没停。假 adapter 只计数不触网;fake timers 驱动调度器,不真实等待。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registry } from '../src/adapters/index.ts';
import { configPath, loadConfig } from '../src/config.ts';
import { Scheduler } from '../src/core.ts';
import { openDb, type Store } from '../src/db.ts';
import { createServer } from '../src/server.ts';
import type { PlanAdapter, PlanConfig, QuotaWindow } from '../src/types.ts';

const SLUG = 'toggled';
const ADAPTER = 'fake-toggle';
const INTERVAL_MS = 60_000;

const planConfig = (enabled: boolean): PlanConfig => ({
  slug: SLUG,
  name: 'Toggled',
  adapter: ADAPTER,
  enabled,
  pollIntervalSec: INTERVAL_MS / 1000,
  credRef: null,
  extra: {},
});

/** 假 adapter 的抓取记录。gate 置为未决 Promise 时抓取挂在闸门上,用来制造在途刷新。 */
let fetches: string[] = [];
let windows: QuotaWindow[] = [];
let gate: Promise<void> | null = null;
const fakeAdapter: PlanAdapter = {
  slug: ADAPTER,
  detectCredentials: async () => ({ kind: 'bearer', value: 'test', source: 'manual' }),
  fetchUsage: async (ctx) => {
    fetches.push(ctx.plan.slug);
    if (gate) await gate;
    return windows;
  },
};

let home = '';
let previousHome: string | undefined;
const opened: Store[] = [];
const schedulers: Scheduler[] = [];

/** 让已触发的异步刷新链跑到尽头(fake timers 不会自己冲刷微任务)。 */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};
/** 推进假时钟并冲刷微任务;放行已到期的 0ms 定时器(如启用后的首轮抓取)用 tick(1)。 */
const tick = async (ms: number): Promise<void> => {
  jest.advanceTimersByTime(ms);
  await flush();
};
const json = (method: string, body: unknown) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** 按 cli.ts 的启动顺序重开一轮:loadConfig → openDb → syncPlan。只同步被测 plan,
 *  loadConfig 补入的 DEFAULT_PLANS 是真实 adapter,不能进调度器。 */
function boot() {
  const cfg = loadConfig();
  const store = openDb(join(home, 'planofplan.db'));
  opened.push(store);
  const plan = cfg.plans.find((p) => p.slug === SLUG);
  if (plan) store.syncPlan(plan);
  const scheduler = new Scheduler(store, cfg);
  schedulers.push(scheduler);
  return { cfg, store, scheduler, server: createServer(store, scheduler, cfg) };
}
const start = (app: ReturnType<typeof boot>): void => {
  app.scheduler.start();
};
const closeStore = (store: Store): void => {
  store.close();
  opened.splice(opened.indexOf(store), 1);
};
const savePlan = async (app: ReturnType<typeof boot>, enabled: boolean): Promise<Response> =>
  app.server.request('http://localhost/api/config/plans', json('PUT', planConfig(enabled)));
const onDiskEnabled = (): boolean | undefined =>
  (JSON.parse(readFileSync(configPath(), 'utf8')) as { plans: Array<{ slug: string; enabled: boolean }> }).plans
    .find((p) => p.slug === SLUG)?.enabled;

beforeAll(() => {
  // 独占 home:路由会写 config.json,不能落进 preload 给全进程共用的临时目录
  previousHome = process.env.PLANOFPPLAN_HOME;
  home = mkdtempSync(join(tmpdir(), 'planofplan-plan-enabled-'));
  process.env.PLANOFPPLAN_HOME = home;
  registry[ADAPTER] = fakeAdapter;
});

beforeEach(() => {
  fetches = [];
  windows = [];
  gate = null;
  // 每个用例从干净的库和配置起步:上一个用例落下的 enabled 会决定调度器是否轮询
  for (const name of ['planofplan.db', 'planofplan.db-wal', 'planofplan.db-shm']) {
    rmSync(join(home, name), { force: true });
  }
  writeFileSync(join(home, 'config.json'), JSON.stringify({ plans: [planConfig(true)] }), { mode: 0o600 });
  jest.useFakeTimers();
});

afterEach(() => {
  for (const scheduler of schedulers) scheduler.stop();
  schedulers.length = 0;
  for (const store of opened) store.close();
  opened.length = 0;
  jest.useRealTimers();
});

afterAll(() => {
  delete registry[ADAPTER];
  if (previousHome === undefined) delete process.env.PLANOFPPLAN_HOME;
  else process.env.PLANOFPPLAN_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('设置页停用 / 启用 plan(INV-3292)', () => {
  test('停用:enabled 落库,并与 config.json、内存配置一致', async () => {
    const app = boot();
    expect(app.store.getPlan(SLUG)?.enabled).toBe(true);

    expect((await savePlan(app, false)).status).toBe(200);

    expect(app.store.getPlan(SLUG)?.enabled).toBe(false);
    expect(onDiskEnabled()).toBe(false);
    expect(app.cfg.plans.find((p) => p.slug === SLUG)?.enabled).toBe(false);
  });

  test('停用后重启 daemon 不再轮询;再启用无需重启即恢复', async () => {
    const first = boot();
    await savePlan(first, false);
    closeStore(first.store);

    const second = boot();
    start(second);
    await tick(3 * INTERVAL_MS);
    expect(fetches).toEqual([]);

    await savePlan(second, true);
    await tick(1);
    expect(fetches).toEqual([SLUG]);
  });

  test('运行中的调度器:停用立即停止轮询,启用后恢复', async () => {
    const app = boot();
    start(app);
    await tick(INTERVAL_MS);
    expect(fetches.length).toBeGreaterThanOrEqual(2);
    const before = fetches.length;

    await savePlan(app, false);
    await tick(5 * INTERVAL_MS);
    expect(fetches.length).toBe(before);

    await savePlan(app, true);
    await tick(1);
    expect(fetches.length).toBe(before + 1);
  });

  test('PUT /api/plans/:slug/enabled 同样立即作用于调度器', async () => {
    const app = boot();
    start(app);
    await tick(INTERVAL_MS);
    const before = fetches.length;
    const url = `http://localhost/api/plans/${SLUG}/enabled`;

    expect((await app.server.request(url, json('PUT', { enabled: false }))).status).toBe(200);
    await tick(5 * INTERVAL_MS);
    expect(fetches.length).toBe(before);

    await app.server.request(url, json('PUT', { enabled: true }));
    await tick(1);
    expect(fetches.length).toBe(before + 1);
  });

  test('停用瞬间在途的刷新完成后,重置时刻不再抓取', async () => {
    windows = [{
      window: 'weekly', label: 'Week', used: 1, total: 100, unit: 'percent',
      percentage: 1, resetAt: Date.now() + 60_000, startedAt: null, note: null,
    }];
    const app = boot();
    start(app);
    let release!: () => void;
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await tick(1);
    expect(fetches).toEqual([SLUG]);

    await savePlan(app, false);
    gate = null;
    release();
    await flush(); // 在途刷新完成:落快照并重新预约重置时刻抓取

    await tick(70_000);
    expect(fetches).toEqual([SLUG]);
  });

  test('停用、启用、删除 plan 后都会通知调度器同步定时器', async () => {
    const app = boot();
    const sync = spyOn(app.scheduler, 'syncPlanEnabled');

    await savePlan(app, false);
    await savePlan(app, true);
    expect((await app.server.request(`http://localhost/api/config/plans/${SLUG}`, { method: 'DELETE' })).status).toBe(200);

    expect(sync.mock.calls.map(([slug]) => slug)).toEqual([SLUG, SLUG, SLUG]);
  });

  test('停用不影响手动刷新', async () => {
    const app = boot();
    await savePlan(app, false);

    const res = await app.server.request(`http://localhost/api/plans/${SLUG}/refresh`, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(fetches).toEqual([SLUG]);
  });
});
