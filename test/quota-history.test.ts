import { describe, expect, test } from 'bun:test';
import { createServer } from '../src/server.ts';
import { openMemoryDb, type Store } from '../src/db.ts';
import { DEFAULT_PLANS } from '../src/config.ts';
import { normalizeDeepseekBalance } from '../src/adapters/deepseek.ts';
import { normalizeMiniMax } from '../src/adapters/minimax.ts';
import type { QuotaWindow } from '../src/types.ts';

const scheduler = {
  refreshPlan: async () => ({ ok: true, slug: 'kimi', windows: [] }),
} as never;

function setup() {
  const store = openMemoryDb();
  for (const plan of DEFAULT_PLANS) store.syncPlan(plan);
  const app = createServer(store, scheduler, { port: 9291, plans: DEFAULT_PLANS });
  return { store, app };
}

/** 在给定时刻各写一条快照：`[时刻 ms, 百分比]`。 */
function insertAt(store: Store, planId: string, window: string, label: string, samples: Array<[number, number | null]>) {
  for (const [at, percentage] of samples) {
    const quota: QuotaWindow = { window, label, used: null, total: null, unit: 'percent', percentage, resetAt: null, note: null };
    store.insertWindows(planId, [quota], at);
  }
}

const HOUR = 3_600_000;
const MINUTE = 60_000;

interface HistoryBody {
  ok?: boolean;
  error?: string;
  from: number;
  to: number;
  bucketMs: number;
  days: number;
  series: Array<{ plan: string; window: string; label: string | null; unit: string; gapMs: number; points: number[][] }>;
}

async function getHistory(app: ReturnType<typeof createServer>, query: string): Promise<{ status: number; body: HistoryBody }> {
  const response = await app.request(`http://localhost/api/quota/history${query}`);
  const text = await response.text();
  return { status: response.status, body: (response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : { text }) as HistoryBody };
}

describe('GET /api/quota/history', () => {
  test('按窗口返回序列，同桶内的样本聚合为均值 / 最小 / 最大 / 样本数', async () => {
    const { store, app } = setup();
    // 桶按绝对时间对齐：桶起点是 bucketMs 的整数倍。以当前小时的起点为基准，
    // 前一小时桶里放三个样本，当前小时桶里放一个。
    const hour = Math.floor(Date.now() / HOUR) * HOUR;
    insertAt(store, 'codex', 'weekly', 'Week', [
      [hour - 55 * MINUTE, 20],
      [hour - 30 * MINUTE, 40],
      [hour - 10 * MINUTE, 90],
      [hour, 10],
    ]);

    const { status, body } = await getHistory(app, '?plans=codex&windows=weekly&bucket=60&days=1');

    expect(status).toBe(200);
    expect(body.bucketMs).toBe(HOUR);
    expect(body.series).toHaveLength(1);
    const series = body.series[0]!;
    expect(series).toMatchObject({ plan: 'codex', window: 'weekly', label: 'Week', unit: 'percent' });
    expect(series.points).toEqual([
      [hour - HOUR, 50, 20, 90, 3],
      [hour, 10, 10, 10, 1],
    ]);
  });

  test('范围外与 percentage 为空的快照不参与；没有百分比的窗口不出现', async () => {
    const { store, app } = setup();
    const hour = Math.floor(Date.now() / HOUR) * HOUR;
    insertAt(store, 'kimi', 'weekly', 'Week', [
      [hour - 30 * HOUR, 99], // 30 小时前：超出 1 天范围
      [hour - 20 * MINUTE, null], // 百分比未知：不是 0，排除
      [hour - 10 * MINUTE, 40],
    ]);
    insertAt(store, 'minimax', 'weekly_unlimited', 'Week', [[hour - 10 * MINUTE, null]]);

    const { status, body } = await getHistory(app, '?plans=kimi,minimax&bucket=60&days=1');

    expect(status).toBe(200);
    expect(body.days).toBe(1);
    expect(body.from).toBe(body.to - 24 * HOUR);
    expect(body.to).toBeLessThanOrEqual(Date.now());
    expect(body.series.map((item) => `${item.plan}/${item.window}`)).toEqual(['kimi/weekly']);
    // hour 之前 10 分钟的样本属于起点为 hour − 1h 的那个桶
    expect(body.series[0]!.points).toEqual([[hour - HOUR, 40, 40, 40, 1]]);
  });

  test('deepseek credits_period、minimax weekly_unlimited：适配器给不出百分比的窗口不进序列', async () => {
    const { store, app } = setup();
    const hour = Math.floor(Date.now() / HOUR) * HOUR;
    // 用适配器的真实输出，而不是手写的窗口：要挡住的是「适配器哪天悄悄改了形状」
    const { window: balance } = normalizeDeepseekBalance({
      is_available: true,
      balance_infos: [{ currency: 'CNY', total_balance: '100.00', granted_balance: '50.00', topped_up_balance: '50.00', available_balance: '62.50' }],
    });
    expect(balance.window).toBe('credits_period');
    expect(balance.percentage).toBeNull();
    const { windows: minimaxWindows } = normalizeMiniMax({
      base_resp: { status_code: 0 },
      model_remains: [{
        start_time: hour - 3 * HOUR,
        end_time: hour + 2 * HOUR,
        remains_time: 2 * HOUR,
        current_interval_total_count: 800,
        current_interval_usage_count: 200,
        current_weekly_status: 3,
        weekly_end_time: hour + 3 * 24 * HOUR,
        model_name: 'MiniMax-M2.5',
      }],
    }, hour);
    const unlimited = minimaxWindows.find((item) => item.window === 'weekly_unlimited')!;
    expect(unlimited.percentage).toBeNull();
    const fiveHour = minimaxWindows.find((item) => item.window === 'rolling_5h')!;
    expect(fiveHour.percentage).toBe(75);
    store.insertWindows('deepseek', [balance], hour);
    store.insertWindows('minimax', [fiveHour, unlimited], hour);

    const { status, body } = await getHistory(app, '?plans=deepseek,minimax&bucket=60&days=1');

    expect(status).toBe(200);
    // 同一个 plan 里有百分比的窗口照常出现，没百分比的那条不出现
    expect(body.series.map((item) => `${item.plan}/${item.window}`)).toEqual(['minimax/rolling_5h']);
    expect(body.series[0]!.points).toEqual([[hour, 75, 75, 75, 1]]);
  });

  test('非标准窗口名都能取到历史，顺序与卡片进度条一致', async () => {
    const { store, app } = setup();
    const hour = Math.floor(Date.now() / HOUR) * HOUR;
    for (const window of ['core_monthly', 'core_weekly', 'core_5h', 'standard_monthly', 'standard_weekly', 'standard_5h']) {
      insertAt(store, 'factory', window, window, [[hour, 10]]);
    }
    for (const window of ['gemini_weekly', 'gemini_rolling_5h', 'claude_gpt_weekly', 'claude_gpt_rolling_5h']) {
      insertAt(store, 'antigravity', window, window, [[hour, 10]]);
    }

    const { status, body } = await getHistory(app, '?plans=factory,antigravity&bucket=60&days=1');

    expect(status).toBe(200);
    expect(body.series.map((item) => `${item.plan}/${item.window}`)).toEqual([
      'factory/standard_5h',
      'factory/standard_weekly',
      'factory/standard_monthly',
      'factory/core_5h',
      'factory/core_weekly',
      'factory/core_monthly',
      'antigravity/claude_gpt_rolling_5h',
      'antigravity/gemini_rolling_5h',
      'antigravity/claude_gpt_weekly',
      'antigravity/gemini_weekly',
    ]);
    expect(body.series[6]!.points).toEqual([[hour, 10, 10, 10, 1]]);
  });

  test('自定义窗口按 window + label 分区；稳定窗口换过标签仍是一条序列', async () => {
    const { store, app } = setup();
    const hour = Math.floor(Date.now() / HOUR) * HOUR;
    insertAt(store, 'factory', 'team_pool', 'Core', [[hour - 10 * MINUTE, 10]]);
    insertAt(store, 'factory', 'team_pool', 'Premium', [[hour - 10 * MINUTE, 70]]);
    insertAt(store, 'kimi', 'weekly', 'Week', [[hour - 30 * MINUTE, 10]]);
    insertAt(store, 'kimi', 'weekly', 'Week (new)', [[hour - 20 * MINUTE, 60]]);

    const { status, body } = await getHistory(app, '?plans=factory,kimi&bucket=60&days=1');

    expect(status).toBe(200);
    expect(body.series.map((item) => `${item.plan}/${item.window}/${item.label}`)).toEqual([
      'factory/team_pool/Core',
      'factory/team_pool/Premium',
      'kimi/weekly/Week (new)',
    ]);
    expect(body.series[0]!.points).toEqual([[hour - HOUR, 10, 10, 10, 1]]);
    expect(body.series[1]!.points).toEqual([[hour - HOUR, 70, 70, 70, 1]]);
    // 稳定窗口不按 label 拆分：两批标签的样本落在同一个桶里
    expect(body.series[2]!.points).toEqual([[hour - HOUR, 35, 10, 60, 2]]);
  });

  test('gapMs：桶比采样密时由桶大小把关，桶比采样疏时由轮询间隔把关', async () => {
    const { store, app } = setup();
    // 例子依赖默认轮询间隔：kimi 每分钟、claude 每 15 分钟
    expect(DEFAULT_PLANS.find((plan) => plan.slug === 'kimi')?.pollIntervalSec).toBe(60);
    expect(DEFAULT_PLANS.find((plan) => plan.slug === 'claude')?.pollIntervalSec).toBe(900);
    const hour = Math.floor(Date.now() / HOUR) * HOUR;
    insertAt(store, 'kimi', 'rolling_5h', '5H', [[hour, 10]]);
    insertAt(store, 'claude', 'rolling_5h', '5H', [[hour, 10]]);

    const { status, body } = await getHistory(app, '?plans=kimi,claude&windows=rolling_5h&bucket=5&days=1');

    expect(status).toBe(200);
    expect(body.bucketMs).toBe(5 * MINUTE);
    const gapOf = (slug: string) => body.series.find((item) => item.plan === slug)!.gapMs;
    // 每分钟采样、5 分钟一桶：空一个桶（相邻两点隔 10 分钟）就是真断档
    expect(gapOf('kimi')).toBe(7.5 * MINUTE);
    // 15 分钟采样、5 分钟一桶：正常就隔着空桶，要到 37.5 分钟才算断档
    expect(gapOf('claude')).toBe(37.5 * MINUTE);
  });

  test('未知 plan 返回 404 并点名是哪个', async () => {
    const { app } = setup();
    const { status, body } = await getHistory(app, '?plans=kimi,nope');
    expect(status).toBe(404);
    expect(body.ok).toBe(false);
    expect(body.error).toContain('nope');
  });

  test('非法 bucket 返回 400', async () => {
    const { app } = setup();
    for (const bucket of ['abc', '0', '-5', '0.5']) {
      const { status, body } = await getHistory(app, `?plans=kimi&bucket=${bucket}`);
      expect(status).toBe(400);
      expect(body.error).toContain('bucket');
    }
  });

  test('days 默认 7：超出快照保留期（默认 90）被钳制，非法值回落默认', async () => {
    const { app } = setup();
    expect((await getHistory(app, '?plans=kimi')).body.days).toBe(7);
    expect((await getHistory(app, '?plans=kimi&days=400')).body.days).toBe(90);
    expect((await getHistory(app, '?plans=kimi&days=abc')).body.days).toBe(7);
    expect((await getHistory(app, '?plans=kimi&days=0')).body.days).toBe(7);
    const clamped = await getHistory(app, '?plans=kimi&days=400');
    expect(clamped.body.from).toBe(clamped.body.to - 90 * 24 * HOUR);
  });

  test('days 上限就是快照保留期：PLANOFPLAN_SNAPSHOT_RETENTION_DAYS=30 时最多 30 天', async () => {
    const { app } = setup();
    const previous = process.env.PLANOFPLAN_SNAPSHOT_RETENTION_DAYS;
    process.env.PLANOFPLAN_SNAPSHOT_RETENTION_DAYS = '30';
    try {
      // 保留期之外的快照早被 prune 掉了，放开到 90 天只会多查一段空范围
      const { body } = await getHistory(app, '?plans=kimi&days=400');
      expect(body.days).toBe(30);
      expect(body.from).toBe(body.to - 30 * 24 * HOUR);
      // 保留期之内的请求原样生效
      expect((await getHistory(app, '?plans=kimi&days=14')).body.days).toBe(14);
    } finally {
      if (previous === undefined) delete process.env.PLANOFPLAN_SNAPSHOT_RETENTION_DAYS;
      else process.env.PLANOFPLAN_SNAPSHOT_RETENTION_DAYS = previous;
    }
  });

  test('缺省 bucket 按范围自动选档：1 天 5 分钟、7 天 30 分钟、90 天 12 小时', async () => {
    const { app } = setup();
    expect((await getHistory(app, '?plans=kimi&days=1')).body.bucketMs).toBe(5 * MINUTE);
    expect((await getHistory(app, '?plans=kimi&days=7')).body.bucketMs).toBe(30 * MINUTE);
    expect((await getHistory(app, '?plans=kimi&days=90')).body.bucketMs).toBe(12 * HOUR);
  });

  test('windows 只保留精确匹配的窗口', async () => {
    const { store, app } = setup();
    const hour = Math.floor(Date.now() / HOUR) * HOUR;
    insertAt(store, 'kimi', 'rolling_5h', '5H', [[hour, 10]]);
    insertAt(store, 'kimi', 'weekly', 'Week', [[hour, 20]]);
    insertAt(store, 'kimi', 'monthly', 'Month', [[hour, 30]]);

    const { status, body } = await getHistory(app, '?plans=kimi&windows=monthly,weekly&bucket=60&days=1');

    expect(status).toBe(200);
    expect(body.series.map((item) => item.window)).toEqual(['weekly', 'monthly']);
  });

  test('plans / windows 只剩分隔符或空白时等同没传', async () => {
    const { store, app } = setup();
    const hour = Math.floor(Date.now() / HOUR) * HOUR;
    insertAt(store, 'kimi', 'rolling_5h', '5H', [[hour, 10]]);
    insertAt(store, 'kimi', 'weekly', 'Week', [[hour, 20]]);

    // windows=,%20（逗号和空格）：不是「一个窗口都不匹配」
    const windows = await getHistory(app, '?plans=kimi&windows=,%20&bucket=60&days=1');
    expect(windows.status).toBe(200);
    expect(windows.body.series.map((item) => item.window)).toEqual(['rolling_5h', 'weekly']);

    // plans=,%20：回落到全部已启用的 plan，而不是「一个 plan 都不查」
    const plans = await getHistory(app, '?plans=,%20&windows=weekly&bucket=60&days=1');
    expect(plans.status).toBe(200);
    expect(plans.body.series.map((item) => `${item.plan}/${item.window}`)).toEqual(['kimi/weekly']);
  });

  test('单序列 10 万行：90 天自动选桶后点数不超过 360，桶内聚合正确', async () => {
    const { store, app } = setup();
    const rows = 100_000;
    const to = Date.now();
    const from = to - 90 * 24 * HOUR;
    const step = Math.floor((to - from) / rows);
    const samples: Array<[number, number]> = [];
    for (let index = 0; index < rows; index += 1) {
      const at = from + index * step;
      const percentage = index % 101;
      samples.push([at, percentage]);
      store.insertWindows('glm', [{ window: 'rolling_5h', label: '5H', used: null, total: null, unit: 'percent', percentage, resetAt: null, note: null }], at);
    }

    const started = performance.now();
    const { status, body } = await getHistory(app, '?plans=glm&days=90');
    const elapsed = performance.now() - started;

    expect(status).toBe(200);
    expect(body.bucketMs).toBe(12 * HOUR);
    const points = body.series[0]!.points;
    expect(points.length).toBeGreaterThan(150);
    expect(points.length).toBeLessThanOrEqual(360);
    // 范围由接口自己取「现在」决定，首尾各留 1 分钟余量后，范围内的样本一行不少、范围外的一行不多
    const inRange = (lo: number, hi: number) => samples.filter(([at]) => at >= lo && at < hi).length;
    const counted = points.reduce((sum, point) => sum + point[4]!, 0);
    expect(counted).toBeGreaterThanOrEqual(inRange(from + MINUTE, to - MINUTE));
    expect(counted).toBeLessThanOrEqual(inRange(from, to));
    for (const [bucketStart, avg, min, max, samplesInBucket] of points) {
      expect(bucketStart % body.bucketMs).toBe(0);
      expect(avg).toBeGreaterThanOrEqual(min!);
      expect(avg).toBeLessThanOrEqual(max!);
      expect(samplesInBucket).toBeGreaterThan(0);
    }
    for (let index = 1; index < points.length; index += 1) {
      expect(points[index]![0]).toBeGreaterThan(points[index - 1]![0]);
    }
    // 取范围正中的一个桶，用原始样本按「桶起点是 bucketMs 的整数倍」独立算一遍
    const probe = (Math.ceil((from + 45 * 24 * HOUR) / body.bucketMs) + 1) * body.bucketMs;
    const raw = samples.filter(([at]) => at >= probe && at < probe + body.bucketMs).map(([, value]) => value);
    expect(raw.length).toBeGreaterThan(0);
    expect(points.find((point) => point[0] === probe)).toEqual([
      probe,
      Math.round((raw.reduce((sum, value) => sum + value, 0) / raw.length) * 100) / 100,
      Math.min(...raw),
      Math.max(...raw),
      raw.length,
    ]);
    console.log(`[quota-history] 10 万行 / 90 天：${points.length} 个点，接口耗时 ${elapsed.toFixed(0)}ms`);
  });
});
