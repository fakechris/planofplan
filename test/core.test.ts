import { describe, expect, test } from 'bun:test';
import { buildOverview } from '../src/core.ts';
import { openMemoryDb } from '../src/db.ts';
import { DEFAULT_PLANS } from '../src/config.ts';
import { AUTH_STATUS, type PlanConfig, type QuotaWindow } from '../src/types.ts';

describe('buildOverview auth state', () => {
  test('旧额度快照加当前缺凭据不能继续显示 ok', () => {
    const store = openMemoryDb();
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'kimi')!;
    store.syncPlan(plan);
    const window: QuotaWindow = {
      window: 'rolling_5h',
      label: '5H',
      used: 10,
      total: 100,
      unit: 'requests',
      percentage: 10,
      resetAt: Date.now() + 3_600_000,
      note: null,
    };
    store.insertWindows(plan.slug, [window], 100);
    store.setState(plan.slug, {
      last_success_at: 100,
      last_attempt_at: 200,
      auth_status: AUTH_STATUS.MISSING,
      last_error: '没有有效 Kimi 会话',
    });

    const overview = buildOverview(store, [plan], 300);
    expect(overview.plans[0]!.status).toBe('stale');
  });

  test('鉴权失败时不展示旧额度快照', () => {
    const store = openMemoryDb();
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'kimi')!;
    store.syncPlan(plan);
    store.insertWindows(
      plan.slug,
      [{
        window: 'rolling_5h',
        label: '5H',
        used: 10,
        total: 100,
        unit: 'requests',
        percentage: 10,
        resetAt: Date.now() + 3_600_000,
        note: null,
      }],
      100,
    );
    store.setState(plan.slug, {
      last_success_at: 100,
      last_attempt_at: 200,
      auth_status: AUTH_STATUS.INVALID,
      last_error: 'Kimi 网页会话过期(HTTP 401)',
    });

    const overview = buildOverview(store, [plan], 300);
    expect(overview.plans[0]!.status).toBe('auth_error');
    expect(overview.plans[0]!.windows).toEqual([]);
    expect(overview.plans[0]!.lastFetchedAt).toBe(100);
  });
});

describe('buildOverview plan filtering', () => {
  test('传入单个 plan 时只返回该 plan，不再泄漏全量列表', () => {
    const store = openMemoryDb();
    const kimi = DEFAULT_PLANS.find((item) => item.slug === 'kimi')!;
    const grok = DEFAULT_PLANS.find((item) => item.slug === 'grok')!;
    store.syncPlan(kimi);
    store.syncPlan(grok);

    const overview = buildOverview(store, [grok], Date.now());
    expect(overview.plans.map((p) => p.slug)).toEqual(['grok']);

    const all = buildOverview(store, DEFAULT_PLANS, Date.now());
    expect(all.plans.length).toBeGreaterThanOrEqual(2);
  });

  test('已配置凭据的 plan 自动排在未配置的前面', () => {
    const store = openMemoryDb();
    const kimi = DEFAULT_PLANS.find((item) => item.slug === 'kimi')!;
    const grok = DEFAULT_PLANS.find((item) => item.slug === 'grok')!;
    store.syncPlan(kimi);
    store.syncPlan(grok);

    // grok 有成功快照（已配置），kimi 没有（not_configured）
    store.insertWindows(grok.slug, [{
      window: 'credits',
      label: 'Credits',
      used: 10,
      total: 100,
      unit: 'percent',
      percentage: 10,
      resetAt: null,
      note: null,
    }], 100);
    store.setState(grok.slug, { last_success_at: 100 });

    // 无论输入顺序是 [kimi, grok]，输出都自动将已配置的 grok 排在前面
    const overview = buildOverview(store, [kimi, grok], 200);
    expect(overview.plans[0]!.slug).toBe('grok');
    expect(overview.plans[1]!.slug).toBe('kimi');
  });
});

describe('buildOverview current snapshot batch', () => {
  test('does not merge an old Codex 5H row into a weekly-only refresh', () => {
    const store = openMemoryDb();
    const codex = DEFAULT_PLANS.find((item) => item.slug === 'codex')!;
    store.syncPlan(codex);
    store.insertWindows(codex.slug, [{
      window: 'rolling_5h',
      label: '5小时限额',
      used: null,
      total: null,
      unit: 'percent',
      percentage: 94,
      resetAt: 1_800_000_000_000,
      note: null,
    }], 100);
    store.insertWindows(codex.slug, [{
      window: 'weekly',
      label: '周限额',
      used: null,
      total: null,
      unit: 'percent',
      percentage: 94,
      resetAt: 1_800_000_000_000,
      note: null,
    }], 200);

    const overview = buildOverview(store, [codex], 300);
    expect(overview.plans[0]!.windows.map((window) => window.window)).toEqual(['weekly']);
  });
});

describe('buildOverview sticky windows（INV-1242）', () => {
  test('kimi 部分批次不抹掉 月/周，缺失窗口沿用最近成功快照', () => {
    const store = openMemoryDb();
    const kimi = DEFAULT_PLANS.find((item) => item.slug === 'kimi')!;
    store.syncPlan(kimi);
    const t0 = 1_770_000_000_000;
    store.insertWindows(kimi.slug, [
      { window: 'rolling_5h', label: '5H', used: 1, total: 100, unit: 'requests', percentage: 1, resetAt: t0 + 3_600_000, note: null },
      { window: 'weekly', label: 'Week', used: 2, total: 100, unit: 'requests', percentage: 2, resetAt: t0 + 86_400_000, note: null },
      { window: 'monthly', label: 'Month', used: null, total: null, unit: 'percent', percentage: 3, resetAt: t0 + 2_592_000_000, note: null },
    ], t0);
    // 月/周单源失败的退化批次：只剩 5H
    store.insertWindows(kimi.slug, [
      { window: 'rolling_5h', label: '5H', used: 4, total: 100, unit: 'requests', percentage: 4, resetAt: t0 + 3_600_000, note: null },
    ], t0 + 60_000);

    const overview = buildOverview(store, [kimi], t0 + 61_000);
    expect(overview.plans[0]!.windows.map((window) => window.window)).toEqual(['rolling_5h', 'weekly', 'monthly']);
    expect(overview.plans[0]!.windows.find((w) => w.window === 'rolling_5h')!.percentage).toBe(4);
    expect(overview.plans[0]!.windows.find((w) => w.window === 'weekly')!.fetchedAt).toBe(t0);
    expect(overview.plans[0]!.windows.find((w) => w.window === 'monthly')!.percentage).toBe(3);
  });
});

describe('buildOverview tier 注解', () => {
  test('peakPricing=true 的 plan 在高峰时刻返回 tier.label=DeepSeek 高峰', () => {
    const store = openMemoryDb();
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'deepseek')!;
    store.syncPlan(plan);
    store.insertWindows(plan.slug, [{
      window: 'credits_period',
      label: 'Balance',
      used: 0,
      total: 0,
      unit: 'usd',
      percentage: 0,
      resetAt: null,
      note: 'CNY',
    }], 100);
    store.setState(plan.slug, { last_success_at: 100 });

    // 2026-08-19 (Wed) 10:30 Shanghai = UTC 02:30
    const duringPeak = Date.UTC(2026, 7, 19, 2, 30, 0);
    const overview = buildOverview(store, [plan], duringPeak);
    expect(overview.plans[0]!.tier).not.toBeNull();
    expect(overview.plans[0]!.tier?.tier).toBe('peak');
    expect(overview.plans[0]!.tier?.label).toBe('DeepSeek 高峰');
  });

  test('GLM 默认 extra 为空时工作日下午仍显示高峰', () => {
    const store = openMemoryDb();
    const plan = {
      ...DEFAULT_PLANS.find((item) => item.slug === 'glm')!,
      extra: {},
    };
    store.syncPlan(plan);
    store.insertWindows(plan.slug, [{
      window: 'rolling_5h',
      label: '5H',
      used: 0,
      total: 100,
      unit: 'percent',
      percentage: 0,
      resetAt: null,
      note: null,
    }], 100);
    store.setState(plan.slug, { last_success_at: 100 });

    // 2026-08-20 (Thu) 16:00 Shanghai = UTC 08:00
    const duringPeak = Date.UTC(2026, 7, 20, 8, 0, 0);
    const overview = buildOverview(store, [plan], duringPeak);
    expect(overview.plans[0]!.tier?.tier).toBe('peak');
    expect(overview.plans[0]!.tier?.label).toBe('GLM 高峰');
  });

  test('未启用 peakPricing 的 plan tier 为 null', () => {
    const store = openMemoryDb();
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'codex')!;
    store.syncPlan(plan);
    store.insertWindows(plan.slug, [{
      window: 'rolling_5h',
      label: '5小时',
      used: 1,
      total: 100,
      unit: 'percent',
      percentage: 1,
      resetAt: 1_800_000_000_000,
      note: null,
    }], 100);
    store.setState(plan.slug, { last_success_at: 100 });

    const overview = buildOverview(store, [plan], Date.UTC(2026, 7, 19, 2, 30, 0));
    expect(overview.plans[0]!.tier).toBeNull();
    expect(overview.plans[0]!.windows[0]?.tier).toBeUndefined();
  });
});

describe('buildOverview manualKey 入口', () => {
  test('所有默认 plan 都暴露手动 key 入口（防「后端支持、前端漏入口」回归）', () => {
    const store = openMemoryDb();
    for (const plan of DEFAULT_PLANS) store.syncPlan(plan);
    const overview = buildOverview(store, DEFAULT_PLANS, Date.now());
    // 默认支持：adapter 未显式 manualKey:false 时必须为 true，
    // 否则 dashboard 设置弹窗不会渲染 key 表单。
    for (const plan of overview.plans) {
      expect(plan.manualKey).toBeTrue();
    }
    expect(overview.plans.length).toBe(DEFAULT_PLANS.length);
  });

  test('显式 manualKey:false 的 adapter 不给入口', () => {
    const store = openMemoryDb();
    const plan = { ...DEFAULT_PLANS[0]!, adapter: 'nokey-adapter' };
    store.syncPlan(plan);
    const overview = buildOverview(store, [plan], Date.now());
    expect(overview.plans[0]!.manualKey).toBeFalse();
  });
});

describe('buildOverview window reset normalization', () => {
  test('到达或超过 resetAt 的窗口，percentage 和 used 动态重置为 0', () => {
    const store = openMemoryDb();
    const claude = DEFAULT_PLANS.find((item) => item.slug === 'claude')!;
    store.syncPlan(claude);

    // 00:01 抓取到的快照：5H 满额 100%，00:10 重置；Week 14%，14:00 重置
    const fetchTime = 1_000_000;
    const resetTime5h = fetchTime + 9 * 60 * 1000; // 00:10
    const resetTimeWeek = fetchTime + 14 * 3600 * 1000; // 14:00

    store.insertWindows(claude.slug, [
      {
        window: 'rolling_5h',
        label: '5H',
        used: null,
        total: null,
        unit: 'percent',
        percentage: 100,
        resetAt: resetTime5h,
        note: null,
      },
      {
        window: 'weekly',
        label: 'Week',
        used: null,
        total: null,
        unit: 'percent',
        percentage: 14,
        resetAt: resetTimeWeek,
        note: null,
      },
    ], fetchTime);
    store.setState(claude.slug, { last_success_at: fetchTime });

    // 场景 1：在重置前（00:05），5H 仍显示 100%
    const beforeReset = buildOverview(store, [claude], fetchTime + 4 * 60 * 1000);
    const w5hBefore = beforeReset.plans[0]!.windows.find((w) => w.window === 'rolling_5h')!;
    expect(w5hBefore.percentage).toBe(100);

    // 场景 2：在重置时刻及之后（00:10:49），5H 动态归零为 0%，不再显示 100%
    const afterReset = buildOverview(store, [claude], resetTime5h + 49 * 1000);
    const w5hAfter = afterReset.plans[0]!.windows.find((w) => w.window === 'rolling_5h')!;
    expect(w5hAfter.percentage).toBe(0);
    expect(w5hAfter.resetAt).toBe(resetTime5h);
    expect(w5hAfter.forecast?.status).toBe('reset_required');

    // Week 窗口尚未到期，百分比保持不变
    const weekAfter = afterReset.plans[0]!.windows.find((w) => w.window === 'weekly')!;
    expect(weekAfter.percentage).toBe(14);
  });
});

describe('buildOverview quota forecasts', () => {
  test('AGY 的 Gemini 与 Claude/GPT 窗口分别预测，不合并速率', () => {
    const store = openMemoryDb();
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'antigravity')!;
    store.syncPlan(plan);
    const t0 = Date.parse('2026-11-29T00:00:00Z');
    const weekReset = t0 + 7 * 86_400_000;
    const fiveHourReset = t0 + 5 * 3_600_000;
    for (let index = 0; index < 3; index += 1) {
      store.insertWindows(plan.slug, [
        { window: 'gemini_weekly', label: 'Gemini Week', used: 10 + index * 10, total: 100, unit: 'percent', percentage: 10 + index * 10, resetAt: weekReset, note: null },
        { window: 'claude_gpt_weekly', label: 'Claude/GPT Week', used: 60 + index * 5, total: 100, unit: 'percent', percentage: 60 + index * 5, resetAt: weekReset, note: null },
        { window: 'gemini_rolling_5h', label: 'Gemini 5H', used: index * 20, total: 100, unit: 'percent', percentage: index * 20, resetAt: fiveHourReset, note: null },
        { window: 'claude_gpt_rolling_5h', label: 'Claude/GPT 5H', used: 50 + index * 10, total: 100, unit: 'percent', percentage: 50 + index * 10, resetAt: fiveHourReset, note: null },
      ], t0 + index * 3_600_000);
    }

    const overview = buildOverview(store, [plan], t0 + 2 * 3_600_000);
    const windows = overview.plans[0]!.windows;
    expect(windows).toHaveLength(4);
    expect(windows.find((w) => w.window === 'gemini_weekly')?.forecast?.ratePerHour).toBeCloseTo(10, 6);
    expect(windows.find((w) => w.window === 'claude_gpt_weekly')?.forecast?.ratePerHour).toBeCloseTo(5, 6);
    expect(windows.find((w) => w.window === 'gemini_rolling_5h')?.forecast?.ratePerHour).toBeCloseTo(20, 6);
    expect(windows.find((w) => w.window === 'claude_gpt_rolling_5h')?.forecast?.ratePerHour).toBeCloseTo(10, 6);
  });

  test('Droid Standard 与 Core 的六窗口各自独立预测', () => {
    const store = openMemoryDb();
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'factory')!;
    store.syncPlan(plan);
    const t0 = Date.parse('2026-11-29T00:00:00Z');
    for (let index = 0; index < 3; index += 1) {
      const windows: QuotaWindow[] = [];
      for (const [prefix, base, fiveHourStep, weekStep, monthStep] of [
        ['standard', 10, 4, 2, 1],
        ['core', 40, 7, 3, 4],
      ] as const) {
        windows.push(
          { window: `${prefix}_5h`, label: `${prefix} 5H`, used: base + index * fiveHourStep, total: 100, unit: 'percent', percentage: base + index * fiveHourStep, resetAt: t0 + 5 * 3_600_000, note: null },
          { window: `${prefix}_weekly`, label: `${prefix} Week`, used: base + index * weekStep, total: 100, unit: 'percent', percentage: base + index * weekStep, resetAt: t0 + 7 * 86_400_000, note: null },
          { window: `${prefix}_monthly`, label: `${prefix} Month`, used: base + index * monthStep, total: 100, unit: 'percent', percentage: base + index * monthStep, resetAt: t0 + 30 * 86_400_000, note: null },
        );
      }
      store.insertWindows(plan.slug, windows, t0 + index * 3_600_000);
    }

    const overview = buildOverview(store, [plan], t0 + 2 * 3_600_000);
    const windows = overview.plans[0]!.windows;
    expect(windows).toHaveLength(6);
    expect(windows.find((w) => w.window === 'standard_5h')?.forecast?.ratePerHour).toBeCloseTo(4, 6);
    expect(windows.find((w) => w.window === 'core_5h')?.forecast?.ratePerHour).toBeCloseTo(7, 6);
    expect(windows.find((w) => w.window === 'standard_weekly')?.forecast?.ratePerHour).toBeCloseTo(2, 6);
    expect(windows.find((w) => w.window === 'core_weekly')?.forecast?.ratePerHour).toBeCloseTo(3, 6);
    expect(windows.find((w) => w.window === 'standard_monthly')?.forecast?.ratePerHour).toBeCloseTo(1, 6);
    expect(windows.find((w) => w.window === 'core_monthly')?.forecast?.ratePerHour).toBeCloseTo(4, 6);
    expect(windows.find((w) => w.window === 'standard_weekly')?.forecast?.resetSemantics).toBe('provider_reported_rolling_unverified');
    expect(windows.find((w) => w.window === 'standard_weekly')?.forecast?.source).toBe('adapter_snapshot');
  });

  test('同一快照的重复 overview 调用复用预测历史', () => {
    const store = openMemoryDb();
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'antigravity')!;
    store.syncPlan(plan);
    const now = Date.now();
    store.insertWindows(plan.slug, [{
      window: 'gemini_weekly', label: 'Gemini Week', used: 40, total: 100, unit: 'percent',
      percentage: 40, resetAt: now + 86_400_000, note: null,
    }], now);
    const original = store.recentHistory.bind(store);
    let calls = 0;
    store.recentHistory = (...args) => {
      calls += 1;
      return original(...args);
    };

    buildOverview(store, [plan], now);
    buildOverview(store, [plan], now);
    expect(calls).toBe(1);
  });

  test('不需要预测的内部 overview 调用可以跳过历史查询', () => {
    const store = openMemoryDb();
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'antigravity')!;
    store.syncPlan(plan);
    const now = Date.now();
    store.insertWindows(plan.slug, [{
      window: 'gemini_weekly', label: 'Gemini Week', used: 40, total: 100, unit: 'percent',
      percentage: 40, resetAt: now + 86_400_000, note: null,
    }], now);

    const overview = buildOverview(store, [plan], now, { includeForecast: false });
    expect(overview.plans[0]!.windows[0]!.forecast).toBeUndefined();
  });
});

describe('Scheduler 限流感知退避', () => {
  test('retryAfterSec 透传:paused_until 推到服务端明示的恢复时刻(而非 1 分钟常规退避)', async () => {
    const { Scheduler } = await import('../src/core.ts');
    const { registry } = await import('../src/adapters/index.ts');
    const { AdapterError } = await import('../src/types.ts');
    const store = openMemoryDb();
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'minimax')!;
    store.syncPlan(plan);
    const original = registry.minimax;
    const before = Date.now();
    registry.minimax = {
      slug: 'minimax',
      detectCredentials: async () => ({ kind: 'bearer', value: 'test', source: 'manual' }),
      fetchUsage: async () => {
        throw new AdapterError('api', '端点限流(HTTP 429)，服务端提示约 5 分钟后恢复', 300);
      },
    };
    try {
      const scheduler = new Scheduler(store, { port: 9291, plans: [plan] });
      const result = await scheduler.refreshPlan('minimax');
      expect(result.ok).toBe(false);
      const state = store.getState('minimax');
      expect(state?.last_error).toContain('限流');
      // 常规首次失败退避是 60s;服务端提示 300s 必须胜出(含 5~15s 抖动余量)
      expect(state!.paused_until!).toBeGreaterThanOrEqual(before + 305_000);
      expect(state!.paused_until!).toBeLessThanOrEqual(before + 320_000);
    } finally {
      registry.minimax = original!;
    }
  });

  test('无服务端提示时维持原有失败次数退避', async () => {
    const { Scheduler } = await import('../src/core.ts');
    const { registry } = await import('../src/adapters/index.ts');
    const { AdapterError } = await import('../src/types.ts');
    const store = openMemoryDb();
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'minimax')!;
    store.syncPlan(plan);
    const original = registry.minimax;
    const before = Date.now();
    registry.minimax = {
      slug: 'minimax',
      detectCredentials: async () => ({ kind: 'bearer', value: 'test', source: 'manual' }),
      fetchUsage: async () => {
        throw new AdapterError('api', '普通失败');
      },
    };
    try {
      const scheduler = new Scheduler(store, { port: 9291, plans: [plan] });
      await scheduler.refreshPlan('minimax');
      const state = store.getState('minimax');
      // 首次失败:60s 退避(与改造前行为一致)
      expect(state!.paused_until!).toBeGreaterThanOrEqual(before + 60_000);
      expect(state!.paused_until!).toBeLessThanOrEqual(before + 62_000);
    } finally {
      registry.minimax = original!;
    }
  });

  test('auth 类失败冷却封顶 5 分钟(INV-2012):高失败次数不再吃 32 分钟指数退避', async () => {
    const { Scheduler } = await import('../src/core.ts');
    const { registry } = await import('../src/adapters/index.ts');
    const { AdapterError } = await import('../src/types.ts');
    const store = openMemoryDb();
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'minimax')!;
    store.syncPlan(plan);
    // 已连续失败 7 次:第 8 次失败的常规退避是 min(30min, 60*2^7) = 30min
    store.setState('minimax', { consecutive_failures: 7 });
    const original = registry.minimax;
    const before = Date.now();
    registry.minimax = {
      slug: 'minimax',
      detectCredentials: async () => ({ kind: 'bearer', value: 'test', source: 'manual' }),
      fetchUsage: async () => {
        throw new AdapterError('auth', 'Grok CLI billing 不可用：请运行 `grok login`');
      },
    };
    try {
      const scheduler = new Scheduler(store, { port: 9291, plans: [plan] });
      await scheduler.refreshPlan('minimax');
      const state = store.getState('minimax');
      expect(state?.consecutive_failures).toBe(8);
      expect(state?.auth_status).toBe('invalid');
      // auth 封顶 300s——凭据修复后最多 5 分钟内自动重试,不再白等 30 分钟
      expect(state!.paused_until!).toBeGreaterThanOrEqual(before + 300_000);
      expect(state!.paused_until!).toBeLessThanOrEqual(before + 302_000);
    } finally {
      registry.minimax = original!;
    }
  });
});

describe('Overview cooldownUntil 透传', () => {
  test('paused_until 在未来时暴露为 cooldownUntil,过期或无值为 null', () => {
    const now = Date.now();
    const store = openMemoryDb();
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'kimi')!;
    store.syncPlan(plan);
    store.setState('kimi', { consecutive_failures: 1, paused_until: now + 300_000, last_error: '限流' });
    const cooling = buildOverview(store, [plan], now).plans[0]!;
    expect(cooling.cooldownUntil).toBe(now + 300_000);
    store.setState('kimi', { paused_until: now - 1000 });
    const expired = buildOverview(store, [plan], now).plans[0]!;
    expect(expired.cooldownUntil).toBeNull();
  });
});

describe('refreshPlan 错误分类（INV-1255）', () => {
  async function withFakeMinimax(plan: PlanConfig, fetchUsage: () => Promise<never>): Promise<() => void> {
    const { registry } = await import('../src/adapters/index.ts');
    const original = registry.minimax;
    registry.minimax = {
      slug: 'minimax',
      detectCredentials: async () => ({ kind: 'bearer', value: 'test', source: 'manual' }),
      fetchUsage,
    };
    void plan;
    return () => { registry.minimax = original!; };
  }

  test('未知异常（如 database is locked）不作废凭据，历史窗口保持可见', async () => {
    const { Scheduler } = await import('../src/core.ts');
    const store = openMemoryDb();
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'minimax')!;
    store.syncPlan(plan);
    store.insertWindows(plan.slug, [{
      window: 'rolling_5h', label: '5H', used: 1, total: 100, unit: 'prompts', percentage: 1, resetAt: null, note: null,
    }], 100);
    store.setState(plan.slug, { last_success_at: 100, auth_status: AUTH_STATUS.AUTO });

    const restore = await withFakeMinimax(plan, async () => {
      throw new Error('database is locked');
    });
    try {
      const scheduler = new Scheduler(store, { port: 9291, plans: [plan] });
      const result = await scheduler.refreshPlan('minimax');
      expect(result.ok).toBe(false);

      const state = store.getState('minimax')!;
      expect(state.last_error).toBe('database is locked');
      expect(state.auth_status).toBe(AUTH_STATUS.AUTO);

      const overview = buildOverview(store, [plan], 200).plans[0]!;
      expect(overview.status).toBe('stale');
      expect(overview.windows).toHaveLength(1);
    } finally {
      restore();
    }
  });

  test('auth 类 AdapterError 仍作废凭据并隐藏窗口（回归）', async () => {
    const { Scheduler } = await import('../src/core.ts');
    const { AdapterError } = await import('../src/types.ts');
    const store = openMemoryDb();
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'minimax')!;
    store.syncPlan(plan);
    store.insertWindows(plan.slug, [{
      window: 'rolling_5h', label: '5H', used: 1, total: 100, unit: 'prompts', percentage: 1, resetAt: null, note: null,
    }], 100);
    store.setState(plan.slug, { last_success_at: 100, auth_status: AUTH_STATUS.AUTO });

    const restore = await withFakeMinimax(plan, async () => {
      throw new AdapterError('auth', 'Kimi 网页会话过期(HTTP 401)');
    });
    try {
      const scheduler = new Scheduler(store, { port: 9291, plans: [plan] });
      await scheduler.refreshPlan('minimax');

      const state = store.getState('minimax')!;
      expect(state.auth_status).toBe(AUTH_STATUS.INVALID);

      const overview = buildOverview(store, [plan], 200).plans[0]!;
      expect(overview.status).toBe('auth_error');
      expect(overview.windows).toEqual([]);
    } finally {
      restore();
    }
  });
});
