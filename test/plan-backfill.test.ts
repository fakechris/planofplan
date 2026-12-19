// INV-3293:adapter 是 type(能力,注册表里一直都在),plan 是 instance(设置页 / 菜单栏
// 展示的那一条,可增删)。「给这位用户补过某 adapter 的默认 plan」记在 type 层
// (config.json 的 backfilledAdapters),不能靠「有没有 plan 在用这个 adapter」推断——
// 否则删光某 adapter 的 plan 后,下次启动又被当成新 adapter 补回。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PLANS, configPath, loadConfig, savePlansConfig } from '../src/config.ts';
import { Scheduler } from '../src/core.ts';
import { openDb, type Store } from '../src/db.ts';
import { createServer } from '../src/server.ts';
import type { PlanConfig } from '../src/types.ts';

const DELETED = 'devin';

interface ConfigDoc {
  plans?: Array<{ slug: string; adapter: string }>;
  backfilledAdapters?: string[];
}

let home = '';
let previousHome: string | undefined;
let opened: Store[] = [];

/** 按 cli.ts 的启动顺序:loadConfig → openDb → syncPlan。调度器不 start,不触网。 */
function boot() {
  const cfg = loadConfig();
  const store = openDb(join(home, 'planofplan.db'));
  opened.push(store);
  for (const plan of cfg.plans) store.syncPlan(plan);
  const scheduler = new Scheduler(store, cfg);
  return { cfg, store, scheduler, server: createServer(store, scheduler, cfg) };
}
const writeConfig = (doc: Record<string, unknown>): void => {
  writeFileSync(join(home, 'config.json'), JSON.stringify(doc), { mode: 0o600 });
};
const readConfig = (): ConfigDoc => JSON.parse(readFileSync(configPath(), 'utf8'));
const defaultPlan = (slug: string): PlanConfig => {
  const plan = DEFAULT_PLANS.find((p) => p.slug === slug);
  if (!plan) throw new Error(`DEFAULT_PLANS 没有 ${slug}`);
  return plan;
};
const slugs = (plans: Array<{ slug: string }>): string[] => plans.map((p) => p.slug);

beforeAll(() => {
  // 独占 home:路由会写 config.json,不能落进 preload 给全进程共用的临时目录
  previousHome = process.env.PLANOFPPLAN_HOME;
  home = mkdtempSync(join(tmpdir(), 'planofplan-plan-backfill-'));
  process.env.PLANOFPPLAN_HOME = home;
});

beforeEach(() => {
  for (const name of ['planofplan.db', 'planofplan.db-wal', 'planofplan.db-shm']) {
    rmSync(join(home, name), { force: true });
  }
  writeConfig({ plans: DEFAULT_PLANS.map((plan) => ({ ...plan })) });
});

afterEach(() => {
  for (const store of opened) store.close();
  opened = [];
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.PLANOFPPLAN_HOME;
  else process.env.PLANOFPPLAN_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('默认 plan 的补入记在 adapter(type)层,与 plan(instance)分开(INV-3293)', () => {
  test('老配置没有记录:按现有 plan 推断,补入缺失的 adapter,且只补一次', () => {
    writeConfig({ plans: [defaultPlan('glm'), defaultPlan('codex')] });

    const cfg = loadConfig();
    for (const def of DEFAULT_PLANS) expect(slugs(cfg.plans)).toContain(def.slug);
    expect(new Set(cfg.backfilledAdapters)).toEqual(new Set(DEFAULT_PLANS.map((p) => p.adapter)));

    savePlansConfig(cfg.plans, cfg.backfilledAdapters);
    expect(slugs(loadConfig().plans).sort()).toEqual(slugs(cfg.plans).sort());
  });

  test('设置页删除某 adapter 唯一的 plan 后,重启不再补回', async () => {
    const first = boot();
    expect((await first.server.request(`http://localhost/api/config/plans/${DELETED}`, { method: 'DELETE' })).status).toBe(200);

    const onDisk = readConfig();
    expect(slugs(onDisk.plans ?? [])).not.toContain(DELETED);
    expect(onDisk.backfilledAdapters).toContain(DELETED);

    const second = boot();
    expect(slugs(second.cfg.plans)).not.toContain(DELETED);
    expect(second.store.getPlan(DELETED)).toBeNull();
  });

  test('删光所有 plan 后保持为空,不回落到全部默认 plan', async () => {
    const app = boot();
    for (const plan of app.cfg.plans) {
      const res = await app.server.request(`http://localhost/api/config/plans/${plan.slug}`, { method: 'DELETE' });
      expect(res.status).toBe(200);
    }
    expect(readConfig().plans).toEqual([]);

    expect(boot().cfg.plans).toEqual([]);
  });

  test('删除之后升级带来新 adapter:只补新的,被删的不回来', () => {
    const fresh: PlanConfig = {
      slug: 'newcap', name: 'New Capability', adapter: 'newcap',
      enabled: true, pollIntervalSec: 300, credRef: null, extra: {},
    };
    DEFAULT_PLANS.push(fresh);
    try {
      const known = DEFAULT_PLANS.filter((p) => p.adapter !== 'newcap');
      writeConfig({
        plans: known.filter((p) => p.slug !== DELETED),
        backfilledAdapters: known.map((p) => p.adapter),
      });

      const cfg = loadConfig();
      expect(slugs(cfg.plans)).toContain('newcap');
      expect(slugs(cfg.plans)).not.toContain(DELETED);
      expect(cfg.backfilledAdapters).toContain('newcap');
    } finally {
      DEFAULT_PLANS.pop();
    }
  });

  test('被删 adapter 的 plan 可以经设置页重新添加', async () => {
    const app = boot();
    await app.server.request(`http://localhost/api/config/plans/${DELETED}`, { method: 'DELETE' });

    // 重新添加会拉起该 plan 的轮询定时器:用假时钟挡住,不让真实 adapter 触网
    jest.useFakeTimers();
    try {
      const res = await app.server.request('http://localhost/api/config/plans', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(defaultPlan(DELETED)),
      });
      expect(res.status).toBe(200);
    } finally {
      app.scheduler.stop();
      jest.useRealTimers();
    }

    expect(slugs(boot().cfg.plans)).toContain(DELETED);
  });
});
