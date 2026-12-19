// INV-3307:「隐藏」是 plan 的展示状态,由 daemon 保存并随 /api/overview 下发——首页卡片
// 与菜单栏下拉读同一份状态。以前只写当前浏览器的 localStorage,daemon 与菜单栏无从
// 得知。隐藏只影响展示:不动 enabled,轮询照常。停用与隐藏的 plan 两个展示面都不显示。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PLANS, configPath, loadConfig } from '../src/config.ts';
import { Scheduler } from '../src/core.ts';
import { openDb, type Store } from '../src/db.ts';
import { createServer } from '../src/server.ts';

const SLUG = 'devin';

interface ConfigPlan {
  slug: string;
  name: string;
  adapter: string;
  enabled: boolean;
  hidden?: boolean;
  [key: string]: unknown;
}

let home = '';
let previousHome: string | undefined;
let opened: Store[] = [];
const schedulers: Scheduler[] = [];

/** 按 cli.ts 的启动顺序:loadConfig → openDb → syncPlan。假时钟挡住调度器,不触网。 */
function boot() {
  const cfg = loadConfig();
  const store = openDb(join(home, 'planofplan.db'));
  opened.push(store);
  for (const plan of cfg.plans) store.syncPlan(plan);
  const scheduler = new Scheduler(store, cfg);
  schedulers.push(scheduler);
  return { cfg, store, server: createServer(store, scheduler, cfg) };
}
const json = (method: string, body: unknown) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const setHidden = async (app: ReturnType<typeof boot>, hidden: boolean): Promise<Response> =>
  app.server.request(`http://localhost/api/plans/${SLUG}/hidden`, json('PUT', { hidden }));
const configPlan = async (app: ReturnType<typeof boot>): Promise<ConfigPlan> => {
  const res = await app.server.request('http://localhost/api/config');
  return ((await res.json()) as { plans: ConfigPlan[] }).plans.find((p) => p.slug === SLUG)!;
};
const overviewPlan = async (app: ReturnType<typeof boot>): Promise<Record<string, unknown>> => {
  const res = await app.server.request('http://localhost/api/overview');
  return ((await res.json()) as { plans: Array<Record<string, unknown> & { slug: string }> }).plans
    .find((p) => p.slug === SLUG)!;
};
const planOnDisk = (): ConfigPlan | undefined =>
  (JSON.parse(readFileSync(configPath(), 'utf8')) as { plans: ConfigPlan[] }).plans.find((p) => p.slug === SLUG);

beforeAll(() => {
  // 独占 home:路由会写 config.json,不能落进 preload 给全进程共用的临时目录
  previousHome = process.env.PLANOFPPLAN_HOME;
  home = mkdtempSync(join(tmpdir(), 'planofplan-plan-hidden-'));
  process.env.PLANOFPPLAN_HOME = home;
});

beforeEach(() => {
  for (const name of ['planofplan.db', 'planofplan.db-wal', 'planofplan.db-shm']) {
    rmSync(join(home, name), { force: true });
  }
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ plans: [DEFAULT_PLANS.find((plan) => plan.slug === SLUG)] }),
    { mode: 0o600 },
  );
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
  if (previousHome === undefined) delete process.env.PLANOFPPLAN_HOME;
  else process.env.PLANOFPPLAN_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('隐藏是 daemon 保存的展示状态,首页与菜单栏读同一份(INV-3307)', () => {
  test('隐藏:写入 config.json 并随 overview 下发,不影响 enabled', async () => {
    const app = boot();
    expect((await overviewPlan(app)).hidden).toBe(false);

    expect((await setHidden(app, true)).status).toBe(200);

    expect(planOnDisk()?.hidden).toBe(true);
    expect((await overviewPlan(app)).hidden).toBe(true);
    expect(app.store.getPlan(SLUG)?.enabled).toBe(true);
  });

  test('隐藏状态重启后保持', async () => {
    const first = boot();
    await setHidden(first, true);
    first.store.close();
    opened.splice(opened.indexOf(first.store), 1);

    const second = boot();
    expect((await overviewPlan(second)).hidden).toBe(true);
    expect(second.cfg.plans.find((p) => p.slug === SLUG)?.hidden).toBe(true);
  });

  test('恢复显示:hidden 清除', async () => {
    const app = boot();
    await setHidden(app, true);

    expect((await setHidden(app, false)).status).toBe(200);

    expect(planOnDisk()?.hidden).toBeFalsy();
    expect((await overviewPlan(app)).hidden).toBe(false);
  });

  test('停用时隐藏标记一并清除(停用本身就不显示);重新启用后恢复显示', async () => {
    const app = boot();
    await setHidden(app, true);
    expect(planOnDisk()?.hidden).toBe(true);

    // 首页卡片只带 slug、name、adapter 的最小保存体
    const res = await app.server.request('http://localhost/api/config/plans', json('PUT', {
      slug: SLUG, name: 'Devin', adapter: 'devin', enabled: false,
    }));
    expect(res.status).toBe(200);
    expect(planOnDisk()?.enabled).toBe(false);
    expect(planOnDisk()?.hidden).toBeFalsy();

    // 停用期间即使又被标成隐藏,重新启用也恢复显示
    await setHidden(app, true);
    const enabled = { ...(await configPlan(app)), enabled: true };
    await app.server.request('http://localhost/api/config/plans', json('PUT', enabled));

    expect(planOnDisk()?.enabled).toBe(true);
    expect(planOnDisk()?.hidden).toBeFalsy();
    expect((await overviewPlan(app)).hidden).toBe(false);
  });

  test('启用中的 plan 普通保存(设置页回写整条配置)保留隐藏', async () => {
    const app = boot();
    await setHidden(app, true);

    await app.server.request('http://localhost/api/config/plans', json('PUT', await configPlan(app)));

    expect(planOnDisk()?.hidden).toBe(true);
    expect((await overviewPlan(app)).hidden).toBe(true);
  });

  test('hidden 必须是 boolean;未知 plan 返回 404', async () => {
    const app = boot();

    expect((await app.server.request(`http://localhost/api/plans/${SLUG}/hidden`, json('PUT', { hidden: 'yes' }))).status).toBe(400);
    expect((await app.server.request('http://localhost/api/plans/nope/hidden', json('PUT', { hidden: true }))).status).toBe(404);
  });
});
