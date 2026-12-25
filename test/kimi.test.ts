import { describe, expect, test } from 'bun:test';
import {
  kimiAdapter,
  normalizeKimi,
  normalizeKimiMonthly,
  normalizeKimiMonthlyFromUsages,
  acceptKimiBrowserCookies,
  readKimiAuthToken,
  shouldRefreshCliToken,
} from '../src/adapters/kimi.ts';
import { DEFAULT_PLANS } from '../src/config.ts';
import { AdapterError } from '../src/types.ts';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';

describe('normalizeKimi', () => {
  test('kimi.md 样例：weekly(usage) + 5h(limits[0].detail)，字符串值转数字', () => {
    const raw = {
      usage: {
        limit: '2048',
        used: '214',
        remaining: '1834',
        resetTime: '2026-01-09T15:23:13.716839300Z',
      },
      limits: [
        {
          window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
          detail: {
            limit: '200',
            used: '139',
            remaining: '61',
            resetTime: '2026-01-06T13:33:02.717479433Z',
          },
        },
      ],
    };
    const windows = normalizeKimi(raw);
    expect(windows).toHaveLength(2);
    const weekly = windows.find((w) => w.window === 'weekly')!;
    expect(weekly.used).toBe(214);
    expect(weekly.total).toBe(2048);
    expect(weekly.percentage).toBeCloseTo(10.449, 1);
    expect(weekly.resetAt).toBe(Date.parse('2026-01-09T15:23:13.716Z'));
    const five = windows.find((w) => w.window === 'rolling_5h')!;
    expect(five.used).toBe(139);
    expect(five.total).toBe(200);
    expect(five.percentage).toBe(69.5);
  });

  test('实测（2026-08-18）：5h detail 只有 limit+remaining（无 used）→ 用 remaining 反推', () => {
    const raw = {
      usage: null,
      limits: [
        {
          window: { duration: 300 },
          detail: {
            limit: '100',
            remaining: '3',
            resetTime: '2026-08-18T09:03:40Z',
          },
        },
      ],
    };
    const windows = normalizeKimi(raw);
    expect(windows).toHaveLength(1);
    const five = windows[0]!;
    expect(five.window).toBe('rolling_5h');
    expect(five.used).toBe(97);
    expect(five.total).toBe(100);
    expect(five.percentage).toBe(97);
    expect(five.resetAt).toBe(Date.parse('2026-08-18T09:03:40Z'));
  });

  test('实测（2026-12-24）：周额度 usage 也只剩 limit+remaining（无 used）→ 同样用 remaining 反推', () => {
    // INV-3565：上游去掉 usage.used 后周额度窗口被静默丢弃，weekly 自 12-23 起停更
    const raw = {
      usage: { limit: '100', remaining: '93', resetTime: '2026-12-25T02:03:40Z' },
      limits: [
        {
          window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
          detail: { limit: '100', remaining: '100', resetTime: '2026-12-25T03:03:40Z' },
        },
      ],
    };
    const windows = normalizeKimi(raw);
    expect(windows.map((w) => w.window)).toEqual(['weekly', 'rolling_5h']);
    const weekly = windows[0]!;
    expect(weekly.used).toBe(7);
    expect(weekly.total).toBe(100);
    expect(weekly.percentage).toBe(7);
    expect(weekly.unit).toBe('requests');
    expect(weekly.resetAt).toBe(Date.parse('2026-12-25T02:03:40Z'));
  });

  test('周额度只有 limit（无 used 也无 remaining）→ 不产出 weekly，5h 照常', () => {
    const raw = {
      usage: { limit: '100' },
      limits: [
        {
          window: { duration: 300 },
          detail: { limit: '100', remaining: '40', resetTime: '2026-12-25T03:03:40Z' },
        },
      ],
    };
    expect(normalizeKimi(raw).map((w) => w.window)).toEqual(['rolling_5h']);
  });

  test('数字类型值也能解析', () => {
    const raw = {
      usage: { limit: 1024, used: 512, resetTime: '2026-01-09T00:00:00Z' },
      limits: [],
    };
    const windows = normalizeKimi(raw);
    expect(windows).toHaveLength(1);
    expect(windows[0]!.percentage).toBe(50);
  });

  test('空响应 → parse 错误', () => {
    expect(() => normalizeKimi({})).toThrow(AdapterError);
    expect(() => normalizeKimi(null)).toThrow(AdapterError);
  });
});

describe('normalizeKimiMonthly（GetSubscriptionStats → subscriptionBalance）', () => {
  test('amountUsedRatio(0-1) + expireTime → Month 窗口（×100）', () => {
    const w = normalizeKimiMonthly({
      subscriptionBalance: {
        feature: 'FEATURE_OMNI',
        type: 'SUBSCRIPTION',
        amountUsedRatio: 0.42,
        expireTime: '2026-09-01T00:00:00Z',
      },
    });
    expect(w).not.toBeNull();
    expect(w!.window).toBe('monthly');
    expect(w!.label).toBe('Month');
    expect(w!.percentage).toBeCloseTo(42, 5);
    expect(w!.resetAt).toBe(Date.parse('2026-09-01T00:00:00Z'));
    expect(w!.note).toContain('Total usage');
  });

  test('amountUsedRatio 已为百分制（>1.5）→ 不再 ×100', () => {
    const w = normalizeKimiMonthly({ subscriptionBalance: { amountUsedRatio: 42 } });
    expect(w!.percentage).toBe(42);
  });

  test('超界钳制：ratio > 1 或负值 → 0-100', () => {
    expect(normalizeKimiMonthly({ subscriptionBalance: { amountUsedRatio: 1.2 } })!.percentage).toBe(100);
    expect(normalizeKimiMonthly({ subscriptionBalance: { amountUsedRatio: -0.3 } })!.percentage).toBe(0);
  });

  test('非 OMNI 或非 SUBSCRIPTION 订阅池 → null（Code 专属池会重复周额度）', () => {
    expect(
      normalizeKimiMonthly({ subscriptionBalance: { feature: 'FEATURE_CODING', amountUsedRatio: 0.5 } }),
    ).toBeNull();
    expect(normalizeKimiMonthly({ subscriptionBalance: { type: 'CREDIT', amountUsedRatio: 0.5 } })).toBeNull();
  });

  test('无 subscriptionBalance / 非对象响应 → null', () => {
    expect(normalizeKimiMonthly({})).toBeNull();
    expect(normalizeKimiMonthly({ data: {} })).toBeNull();
    expect(normalizeKimiMonthly(null)).toBeNull();
    expect(normalizeKimiMonthly('x')).toBeNull();
  });
});

// 实测（2026-12-25）CLI GET /coding/v1/usages：周/5h 之外多出 usages 对象，按限额名直接给已用比例。
// limit_month_total 与同一时刻网页 GetSubscriptionStats 的月额度一致（19.11%，重置时间相同）。
const KIMI_CLI_USAGES_2026_12_25 = {
  usage: { limit: '100', remaining: '100', resetTime: '2027-01-01T02:03:40Z' },
  limits: [
    {
      window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
      detail: { limit: '100', remaining: '100', resetTime: '2026-12-25T18:03:40Z' },
    },
  ],
  usages: {
    limit_5h: { used_ratio: 0, reset_time: '2026-12-25T18:03:39Z' },
    limit_month_total: { used_ratio: 0.1911, reset_time: '2027-01-17T02:03:40Z' },
    limit_month_code: { used_ratio: 0.1311, reset_time: '2027-01-17T02:03:40Z' },
  },
};

describe('normalizeKimiMonthlyFromUsages（CLI /coding/v1/usages → usages.limit_month_total）', () => {
  test('实测（2026-12-25）：used_ratio(0-1) ×100，reset_time 作为 resetAt', () => {
    const w = normalizeKimiMonthlyFromUsages(KIMI_CLI_USAGES_2026_12_25)!;
    expect(w.window).toBe('monthly');
    expect(w.percentage).toBeCloseTo(19.11, 5);
    expect(w.resetAt).toBe(Date.parse('2027-01-17T02:03:40Z'));
  });

  test('与网页 GetSubscriptionStats 产出同一条序列：同一比例下整个窗口相等', () => {
    // 库和历史图按 window + label 分序列，两个来源的形状必须一致，否则月额度会被拆成两个窗口
    const fromUsages = normalizeKimiMonthlyFromUsages({
      usages: { limit_month_total: { used_ratio: 0.42, reset_time: '2027-01-17T02:03:40Z' } },
    });
    const fromWeb = normalizeKimiMonthly({
      subscriptionBalance: { amountUsedRatio: 0.42, expireTime: '2027-01-17T02:03:40Z' },
    });
    expect(fromUsages).toEqual(fromWeb);
    expect(fromUsages).toMatchObject({ label: 'Month', unit: 'percent', used: null, total: null });
  });

  test('used_ratio 已为百分制（>1.5）→ 不再 ×100；超界钳制到 0-100（与 normalizeKimiMonthly 同规则）', () => {
    const percentage = (used_ratio: number) =>
      normalizeKimiMonthlyFromUsages({ usages: { limit_month_total: { used_ratio } } })!.percentage;
    expect(percentage(19.11)).toBe(19.11);
    expect(percentage(1.2)).toBe(100);
    expect(percentage(150)).toBe(100);
    expect(percentage(-0.3)).toBe(0);
  });

  test('没有 usages / 没有 limit_month_total / used_ratio 不是数字 → null；缺 reset_time 只缺 resetAt', () => {
    const oldShape = { usage: KIMI_CLI_USAGES_2026_12_25.usage, limits: KIMI_CLI_USAGES_2026_12_25.limits };
    expect(normalizeKimiMonthlyFromUsages(oldShape)).toBeNull();
    expect(normalizeKimiMonthlyFromUsages({ usages: {} })).toBeNull();
    expect(
      normalizeKimiMonthlyFromUsages({ usages: { limit_month_total: { reset_time: '2027-01-17T02:03:40Z' } } }),
    ).toBeNull();
    expect(normalizeKimiMonthlyFromUsages({ usages: { limit_month_total: { used_ratio: 'abc' } } })).toBeNull();
    expect(normalizeKimiMonthlyFromUsages(null)).toBeNull();
    expect(normalizeKimiMonthlyFromUsages({ usages: { limit_month_total: { used_ratio: 0.5 } } })).toMatchObject({
      percentage: 50,
      resetAt: null,
    });
  });

  test('used_ratio 为空白字符串或非数值类型 → null（空串经 Number() 会变成 0，不能把「没给」当成 0%）；0 与 "0" 仍是有效值', () => {
    const monthly = (used_ratio: unknown) =>
      normalizeKimiMonthlyFromUsages({ usages: { limit_month_total: { used_ratio } } });
    expect(monthly('')).toBeNull();
    expect(monthly('  ')).toBeNull();
    expect(monthly(true)).toBeNull();
    expect(monthly([])).toBeNull();
    expect(monthly({})).toBeNull();
    expect(monthly(0)!.percentage).toBe(0);
    expect(monthly('0')!.percentage).toBe(0);
  });

  test('reset_time 不是字符串（如数字）→ 只丢 resetAt，不抛错', () => {
    const w = normalizeKimiMonthlyFromUsages({
      usages: { limit_month_total: { used_ratio: 0.5, reset_time: 123 } },
    })!;
    expect(w.percentage).toBe(50);
    expect(w.resetAt).toBeNull();
  });
});

describe('Kimi CLI 凭据路径的月额度来源', () => {
  // 隔离：KIMI_CODE_HOME 指向空目录（不读真实 device_id）；KIMI_AUTH_TOKEN 给占位值，
  // 回退分支一进网页会话读取就从 env 返回，不碰 Safari localStorage 与持久化会话文件
  async function runWithCliResponse(
    respond: (pathname: string) => unknown,
    run: (urls: string[]) => Promise<void>,
  ): Promise<void> {
    const root = await Bun.$`mktemp -d`.text();
    const home = root.trim();
    const envKeys = ['KIMI_CODE_HOME', 'KIMI_CODE_CREDENTIALS', 'KIMI_AUTH_TOKEN'];
    const previous = new Map(envKeys.map((key) => [key, process.env[key]]));
    process.env.KIMI_CODE_HOME = home;
    delete process.env.KIMI_CODE_CREDENTIALS;
    process.env.KIMI_AUTH_TOKEN = 'env-web-session';
    const previousFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
      const pathname = new URL(request.url).pathname;
      urls.push(pathname);
      return Response.json(respond(pathname));
    }) as typeof fetch;
    try {
      await run(urls);
    } finally {
      globalThis.fetch = previousFetch;
      for (const key of envKeys) {
        const value = previous.get(key);
        if (value == null) delete process.env[key];
        else process.env[key] = value;
      }
      await Bun.$`rm -rf ${home}`.quiet();
    }
  }

  const fetchCli = () =>
    kimiAdapter.fetchUsage(
      {
        plan: { ...DEFAULT_PLANS.find((plan) => plan.slug === 'kimi')!, extra: {} },
        now: Date.now,
        log: () => {},
      },
      { kind: 'bearer', value: 'cli-access', source: 'auto' },
    );
  const isSubscriptionStats = (pathname: string) => pathname.endsWith('/GetSubscriptionStats');
  const isUsage = (pathname: string) => pathname.endsWith('/coding/v1/usages');

  test('实测（2026-12-25）响应带 usages.limit_month_total → 月额度取自同一响应，不请求 GetSubscriptionStats', async () => {
    await runWithCliResponse(() => KIMI_CLI_USAGES_2026_12_25, async (urls) => {
      const windows = await fetchCli();
      expect(windows.map((window) => window.window)).toEqual(['weekly', 'rolling_5h', 'monthly']);
      expect(windows[2]).toMatchObject({
        label: 'Month',
        unit: 'percent',
        resetAt: Date.parse('2027-01-17T02:03:40Z'),
      });
      expect(windows[2]!.percentage).toBeCloseTo(19.11, 5);
      expect(urls.filter(isUsage)).toHaveLength(1);
      expect(urls).toHaveLength(1);
    });
  });

  test('旧形状（无 usages）→ 回退网页会话：请求 GetSubscriptionStats，月额度取 amountUsedRatio（行为不变）', async () => {
    await runWithCliResponse(
      (pathname) =>
        isSubscriptionStats(pathname)
          ? {
              subscriptionBalance: {
                feature: 'FEATURE_OMNI',
                type: 'SUBSCRIPTION',
                amountUsedRatio: 0.42,
                expireTime: '2027-01-17T02:03:40Z',
              },
            }
          : { usage: KIMI_CLI_USAGES_2026_12_25.usage, limits: KIMI_CLI_USAGES_2026_12_25.limits },
      async (urls) => {
        const windows = await fetchCli();
        expect(windows.map((window) => window.window)).toEqual(['weekly', 'rolling_5h', 'monthly']);
        expect(windows[2]!.percentage).toBeCloseTo(42, 5);
        expect(windows[2]!.resetAt).toBe(Date.parse('2027-01-17T02:03:40Z'));
        expect(urls.filter(isUsage)).toHaveLength(1);
        expect(urls.filter(isSubscriptionStats)).toHaveLength(1);
      },
    );
  });

  test('usages.limit_month_total 的 used_ratio 不可用 → 同样回退网页会话', async () => {
    await runWithCliResponse(
      (pathname) =>
        isSubscriptionStats(pathname)
          ? { subscriptionBalance: { amountUsedRatio: 0.42 } }
          : {
              ...KIMI_CLI_USAGES_2026_12_25,
              usages: { limit_month_total: { reset_time: '2027-01-17T02:03:40Z' } },
            },
      async (urls) => {
        const windows = await fetchCli();
        expect(windows.map((window) => window.window)).toEqual(['weekly', 'rolling_5h', 'monthly']);
        expect(windows[2]!.percentage).toBeCloseTo(42, 5);
        expect(urls.filter(isSubscriptionStats)).toHaveLength(1);
      },
    );
  });

  test('used_ratio 是空白字符串 → 不当成 0%，回退网页会话', async () => {
    await runWithCliResponse(
      (pathname) =>
        isSubscriptionStats(pathname)
          ? { subscriptionBalance: { amountUsedRatio: 0.42 } }
          : { ...KIMI_CLI_USAGES_2026_12_25, usages: { limit_month_total: { used_ratio: '' } } },
      async (urls) => {
        const windows = await fetchCli();
        expect(windows[2]!.percentage).toBeCloseTo(42, 5);
        expect(urls.filter(isSubscriptionStats)).toHaveLength(1);
      },
    );
  });

  test('reset_time 畸形 → 月额度只缺 resetAt，周/5h 照常返回（月额度的问题不能拖垮整次轮询）', async () => {
    await runWithCliResponse(
      () => ({
        ...KIMI_CLI_USAGES_2026_12_25,
        usages: { limit_month_total: { used_ratio: 0.5, reset_time: 123 } },
      }),
      async (urls) => {
        const windows = await fetchCli();
        expect(windows.map((window) => window.window)).toEqual(['weekly', 'rolling_5h', 'monthly']);
        expect(windows[2]!.percentage).toBe(50);
        expect(windows[2]!.resetAt).toBeNull();
        expect(urls).toHaveLength(1);
      },
    );
  });
});

describe('shouldRefreshCliToken（默认自动刷新，KIMI_USE_REFRESH=0 可关闭）', () => {
  const now = Date.now();
  test('开启且过期 → true', () => {
    const cli = { access_token: 'a', refresh_token: 'r', expires_at: Math.floor(now / 1000) - 100 };
    expect(shouldRefreshCliToken(cli, now, true)).toBe(true);
  });
  test('未启用 → false；token 仍有效 → false', () => {
    const cli = {
      access_token: 'a',
      refresh_token: 'r',
      expires_at: Math.floor(now / 1000) + 600,
    };
    expect(shouldRefreshCliToken(cli, now, false)).toBe(false);
    expect(shouldRefreshCliToken(cli, now, true)).toBe(false);
  });
  test('无 refresh_token → false', () => {
    expect(shouldRefreshCliToken({ access_token: 'a' }, now, true)).toBe(false);
    expect(shouldRefreshCliToken(null, now, true)).toBe(false);
  });

  test('没有 access_token 但有 refresh_token 且已开启 → true', () => {
    expect(shouldRefreshCliToken({ refresh_token: 'r' }, now, true)).toBe(true);
  });
});

describe('Kimi credential priority', () => {
  test('explicit browser selection does not fall back to stale Kimi Desktop cookies', async () => {
    const root = await Bun.$`mktemp -d`.text();
    const home = root.trim();
    const cookieDb = join(home, 'kimi-desktop', 'Default', 'Cookies');
    await mkdir(join(home, 'kimi-desktop', 'Default'), { recursive: true });
    const db = new Database(cookieDb);
    db.run('CREATE TABLE cookies (name TEXT, host_key TEXT, value TEXT, encrypted_value BLOB)');
    db.query('INSERT INTO cookies (name, host_key, value, encrypted_value) VALUES (?, ?, ?, ?)').run(
      'kimi-auth',
      '.kimi.com',
      'stale-desktop-cookie',
      new Uint8Array(),
    );
    db.close();

    const previousDb = process.env.KIMI_AUTH_COOKIE_DB;
    process.env.KIMI_AUTH_COOKIE_DB = cookieDb;
    const readWithDesktopControl = readKimiAuthToken as unknown as (
      planSlug: string,
      allowCookieFallback: boolean,
      allowDesktopFallback: boolean,
    ) => { token: string; source: string } | null;
    try {
      expect(readWithDesktopControl('kimi-explicit-safari', false, false)).toBeNull();
      expect(readWithDesktopControl('kimi-explicit-safari', true, true)?.token).toBe('stale-desktop-cookie');
    } finally {
      if (previousDb == null) delete process.env.KIMI_AUTH_COOKIE_DB;
      else process.env.KIMI_AUTH_COOKIE_DB = previousDb;
      await Bun.$`rm -rf ${home}`.quiet();
    }
  });

  test('native browser payload uses the first kimi-auth cookie like CodexBar', () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const makeToken = (exp: number) =>
      `${header}.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.test`;
    const planSlug = 'kimi-cookie-test';
    const first = makeToken(Math.floor(Date.now() / 1000) - 60);
    expect(
      acceptKimiBrowserCookies(
        [
          { name: 'kimi-auth', value: first },
          { name: 'other', value: 'ignored' },
          { name: 'kimi-auth', value: makeToken(Math.floor(Date.now() / 1000) + 3600) },
        ],
        'Safari (native)',
        planSlug,
      ),
    ).toBe(true);
    expect(readKimiAuthToken(planSlug, false)?.source).toBe('Safari (native)');
    expect(readKimiAuthToken(planSlug, false)?.token).toBe(first);
  });

  test('native browser payload follows CodexBar and does not reject a cookie by JWT exp', () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const expired = `${header}.${Buffer.from(
      JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 3600 }),
    ).toString('base64url')}.expired`;
    const planSlug = 'kimi-cookie-expiry-test';
    expect(acceptKimiBrowserCookies([{ name: 'kimi-auth', value: expired }], 'Safari (native)', planSlug)).toBe(true);
    expect(readKimiAuthToken(planSlug, false)?.token).toBe(expired);
  });

  test('有效 KIMI_AUTH_TOKEN 优先走 web，可取月度限额', async () => {
    const root = await Bun.$`mktemp -d`.text();
    const home = root.trim();
    const previousHome = process.env.HOME;
    const previousCreds = process.env.KIMI_CODE_CREDENTIALS;
    process.env.KIMI_CODE_CREDENTIALS = join(home, 'empty.json');
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url');
    const token = `${header}.${payload}.test`;
    const previous = process.env.KIMI_AUTH_TOKEN;
    process.env.KIMI_AUTH_TOKEN = token;
    try {
      const plan = DEFAULT_PLANS.find((p) => p.slug === 'kimi')!;
      const credential = await kimiAdapter.detectCredentials({
        plan,
        now: Date.now,
        log: () => {},
      });
      expect(credential?.source).toBe('web');
      expect(credential?.cookie).toBe(token);
    } finally {
      if (previousHome == null) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousCreds == null) delete process.env.KIMI_CODE_CREDENTIALS;
      else process.env.KIMI_CODE_CREDENTIALS = previousCreds;
      if (previous == null) delete process.env.KIMI_AUTH_TOKEN;
      else process.env.KIMI_AUTH_TOKEN = previous;
    }
  });
});

describe('Kimi OAuth refresh', () => {
  test('401 refreshes the same kimi-code store and persists rotated tokens', async () => {
    const root = await Bun.$`mktemp -d`.text();
    const home = root.trim();
    const credentialsDir = join(home, 'credentials');
    const credentialsPath = join(credentialsDir, 'kimi-code.json');
    await mkdir(credentialsDir, { recursive: true, mode: 0o700 });
    await writeFile(
      credentialsPath,
      JSON.stringify({
        access_token: 'stale-access',
        refresh_token: 'refresh-1',
        token_type: 'Bearer',
        scope: 'kimi-code',
        expires_at: Math.floor(Date.now() / 1000) + 600,
        expires_in: 900,
      }),
      { mode: 0o600 },
    );

    const usageTokens: string[] = [];
    const refreshBodies: URLSearchParams[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/coding/v1/usages') {
          usageTokens.push(request.headers.get('authorization') ?? '');
          if (request.headers.get('authorization') === 'Bearer stale-access') {
            return new Response('unauthorized', { status: 401 });
          }
          return Response.json({
            usage: { limit: '100', used: '42', remaining: '58' },
            limits: [],
          });
        }
        if (url.pathname === '/api/oauth/token') {
          refreshBodies.push(new URLSearchParams(await request.text()));
          return Response.json({
            access_token: 'fresh-access',
            refresh_token: 'refresh-2',
            token_type: 'Bearer',
            scope: 'kimi-code',
            expires_in: 900,
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const envKeys = ['KIMI_CODE_HOME', 'KIMI_CODE_CREDENTIALS', 'KIMI_CODE_BASE_URL', 'KIMI_CODE_OAUTH_HOST'];
    const previous = new Map(envKeys.map((key) => [key, process.env[key]]));
    process.env.KIMI_CODE_HOME = home;
    delete process.env.KIMI_CODE_CREDENTIALS;
    process.env.KIMI_CODE_BASE_URL = `http://127.0.0.1:${server.port}`;
    process.env.KIMI_CODE_OAUTH_HOST = `http://127.0.0.1:${server.port}`;
    try {
      const plan = {
        ...DEFAULT_PLANS.find((candidate) => candidate.slug === 'kimi')!,
        extra: { browser: 'safari' },
      };
      const windows = await kimiAdapter.fetchUsage(
        {
          plan,
          now: Date.now,
          log: () => {},
        },
        { kind: 'bearer', value: 'stale-access', source: 'auto' },
      );
      expect(windows.find((window) => window.window === 'weekly')?.percentage).toBe(42);
      expect(usageTokens).toEqual(['Bearer stale-access', 'Bearer fresh-access']);
      expect(refreshBodies).toHaveLength(1);
      expect(refreshBodies[0]?.get('grant_type')).toBe('refresh_token');
      expect(refreshBodies[0]?.get('refresh_token')).toBe('refresh-1');
      expect(refreshBodies[0]?.get('client_id')).toBe('17e5f671-d194-4dfb-9706-5516cb48c098');

      const saved = JSON.parse(await readFile(credentialsPath, 'utf8')) as {
        access_token: string;
        refresh_token: string;
      };
      expect(saved.access_token).toBe('fresh-access');
      expect(saved.refresh_token).toBe('refresh-2');
      expect((await stat(credentialsPath)).mode & 0o777).toBe(0o600);
    } finally {
      for (const key of envKeys) {
        const value = previous.get(key);
        if (value == null) delete process.env[key];
        else process.env[key] = value;
      }
      server.stop(true);
      await Bun.$`rm -rf ${home}`.quiet();
    }
  });
});

describe('Kimi CodexBar web request compatibility', () => {
  test('does not reuse the CLI device_id for a browser cookie session', async () => {
    const root = await Bun.$`mktemp -d`.text();
    const home = root.trim();
    await writeFile(join(home, 'device_id'), 'cli-device-id');
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const token = `${header}.${Buffer.from(JSON.stringify({ ssid: 'browser-session' })).toString('base64url')}.sig`;
    const requests: Request[] = [];
    const previousFetch = globalThis.fetch;
    const previousHome = process.env.KIMI_CODE_HOME;
    process.env.KIMI_CODE_HOME = home;
    globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
      requests.push(request);
      if (new URL(request.url).pathname.endsWith('/GetUsages')) {
        return Response.json({
          usages: [
            {
              scope: 'FEATURE_CODING',
              detail: { limit: '100', used: '20', remaining: '80' },
              limits: [],
            },
          ],
        });
      }
      return Response.json({
        subscriptionBalance: {
          feature: 'FEATURE_OMNI',
          type: 'SUBSCRIPTION',
          amountUsedRatio: 0.1,
        },
      });
    }) as typeof fetch;
    try {
      const windows = await kimiAdapter.fetchUsage(
        {
          plan: { ...DEFAULT_PLANS.find((plan) => plan.slug === 'kimi')!, extra: {} },
          now: Date.now,
          log: () => {},
        },
        { kind: 'bearer', value: token, source: 'web', cookie: `kimi-auth=${token}; kimi-locale=en-US` },
      );
      expect(windows.find((window) => window.window === 'weekly')?.percentage).toBe(20);
      expect(requests).toHaveLength(2);
      expect(requests[0]?.headers.get('x-msh-device-id')).toBeNull();
      expect(requests[0]?.headers.get('x-msh-session-id')).toBe('browser-session');
      expect(requests[0]?.headers.get('Cookie')).toContain('kimi-locale=en-US');
      expect(requests[1]?.headers.get('x-msh-device-id')).toBeNull();
    } finally {
      globalThis.fetch = previousFetch;
      if (previousHome == null) delete process.env.KIMI_CODE_HOME;
      else process.env.KIMI_CODE_HOME = previousHome;
      await Bun.$`rm -rf ${home}`.quiet();
    }
  });

  test('实测（2026-12-24）网页路径 GetUsages 的 detail 同样无 used → weekly 照常产出', async () => {
    // INV-3565：网页会话兜底走的是同一个 normalizeKimi，形状与 CLI /coding/v1/usages 一致
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const token = `${header}.${Buffer.from(JSON.stringify({ ssid: 'browser-session' })).toString('base64url')}.sig`;
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
      if (new URL(request.url).pathname.endsWith('/GetUsages')) {
        return Response.json({
          usages: [
            {
              scope: 'FEATURE_CODING',
              detail: { limit: '100', remaining: '88', resetTime: '2026-12-25T02:03:40Z' },
              limits: [
                {
                  window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
                  detail: { limit: '100', remaining: '55', resetTime: '2026-12-25T03:03:40Z' },
                },
              ],
            },
          ],
          totalQuota: { limit: '100', used: '18', remaining: '82' },
        });
      }
      return new Response(null, { status: 401 });
    }) as typeof fetch;
    try {
      const windows = await kimiAdapter.fetchUsage(
        {
          plan: { ...DEFAULT_PLANS.find((plan) => plan.slug === 'kimi')!, extra: {} },
          now: Date.now,
          log: () => {},
        },
        { kind: 'bearer', value: token, source: 'web', cookie: null },
      );
      expect(windows.map((window) => window.window)).toEqual(['weekly', 'rolling_5h']);
      expect(windows[0]).toMatchObject({ used: 12, total: 100, percentage: 12 });
      expect(windows[1]).toMatchObject({ used: 45, total: 100, percentage: 45 });
    } finally {
      globalThis.fetch = previousFetch;
    }
  });
});
