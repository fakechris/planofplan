import { describe, expect, test } from 'bun:test';
import { createServer } from '../src/server.ts';
import { openMemoryDb } from '../src/db.ts';
import { DEFAULT_PLANS } from '../src/config.ts';
import type { UsageRecord } from '../src/types.ts';

const scheduler = {
  refreshPlan: async () => ({ ok: true, slug: 'kimi', windows: [] }),
};

function app() {
  const store = openMemoryDb();
  for (const plan of DEFAULT_PLANS) store.syncPlan(plan);
  return createServer(store, scheduler as never, { port: 9291, plans: DEFAULT_PLANS });
}

describe('quota forecast API', () => {
  test('overview 在每个窗口下返回本地预测且不改变 quota 字段', async () => {
    const store = openMemoryDb();
    for (const plan of DEFAULT_PLANS) store.syncPlan(plan);
    const plan = DEFAULT_PLANS.find((item) => item.slug === 'antigravity')!;
    const now = Date.now();
    const t0 = now - 2 * 3_600_000;
    for (let index = 0; index < 3; index += 1) {
      store.insertWindows(plan.slug, [{
        window: 'gemini_weekly',
        label: 'Gemini Week',
        used: 20 + index * 10,
        total: 100,
        unit: 'percent',
        percentage: 20 + index * 10,
        resetAt: now + 24 * 3_600_000,
        note: null,
      }], t0 + index * 3_600_000);
    }

    const response = await createServer(store, scheduler as never, { port: 9291, plans: DEFAULT_PLANS })
      .request('http://localhost/api/overview');
    expect(response.status).toBe(200);
    const body = await response.json() as {
      plans: Array<{ slug: string; windows: Array<{ percentage: number | null; forecast?: { ratePerHour: number | null; estimatedRemainingAtReset: number | null } }> }>;
    };
    const window = body.plans.find((item) => item.slug === plan.slug)!.windows[0]!;
    expect(window.percentage).toBe(40);
    expect(window.forecast?.ratePerHour).toBeCloseTo(10, 6);
    expect(window.forecast?.estimatedRemainingAtReset).not.toBeNull();
  });
});

describe('Kimi browser policy', () => {
  test('usage API returns token aggregates separately from quota overview', async () => {
    const store = openMemoryDb();
    for (const plan of DEFAULT_PLANS) store.syncPlan(plan);
    const timestamp = Date.now() - 60_000;
    const record: UsageRecord = {
      id: 'local:test:usage',
      day: new Date(timestamp).toISOString().slice(0, 10),
      timestamp,
      provider: 'codex',
      model: 'gpt-5',
      inputTokens: 10,
      cachedInputTokens: 2,
      cacheCreationInputTokens: 0,
      outputTokens: 5,
      reasoningOutputTokens: 1,
      totalTokens: 15,
      billableTokens: null,
      estimatedCostUsd: 0.01,
      source: 'local',
      confidence: 'measured',
    };
    store.upsertUsageRecords([record]);
    const response = await createServer(store, scheduler as never, { port: 9291, plans: DEFAULT_PLANS })
      .request('http://localhost/api/usage?days=7&official=0&scan=0');
    expect(response.status).toBe(200);
    const body = await response.json() as {
      totals: { totalTokens: number };
      models: Array<{ provider: string }>;
      scanStatus: { state: string };
    };
    expect(body.totals.totalTokens).toBe(15);
    expect(body.models.map((model) => model.provider)).toEqual(['codex']);
    expect(body.scanStatus.state).toBe('idle');
  });

  test('sessions API lists catalog rows without scanning', async () => {
    const store = openMemoryDb();
    for (const plan of DEFAULT_PLANS) store.syncPlan(plan);
    const now = Date.now();
    store.upsertSessions([{
      id: 'codex:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      provider: 'codex',
      nativeId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      cwd: '/tmp/planofplan',
      title: 'Session catalog',
      sourceFile: '/tmp/rollout.jsonl',
      startedAt: now - 60_000,
      updatedAt: now - 30_000,
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
      estimatedCostUsd: null,
      seenAt: now,
    }]);
    const response = await createServer(store, scheduler as never, { port: 9291, plans: DEFAULT_PLANS })
      .request('http://localhost/api/sessions?days=7');
    expect(response.status).toBe(200);
    const body = await response.json() as {
      sessions: Array<{ id: string; provider: string; title: string | null }>;
      byProvider: Array<{ provider: string; count: number }>;
      graph: { projects: Array<{ name: string }> };
    };
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0]?.provider).toBe('codex');
    expect(body.byProvider).toEqual([{ provider: 'codex', count: 1 }]);
    expect(body.graph?.projects?.length).toBeGreaterThan(0);
  });

  test('sessions API search matches title and git project', async () => {
    const store = openMemoryDb();
    for (const plan of DEFAULT_PLANS) store.syncPlan(plan);
    const now = Date.now();
    store.upsertSessions([{
      id: 'grok:bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      provider: 'grok',
      nativeId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      cwd: '/Users/chris/source/dsh/explorer',
      title: '抽出用户需求和 git 项目',
      sourceFile: '/tmp/summary.json',
      startedAt: now - 60_000,
      updatedAt: now - 30_000,
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      estimatedCostUsd: null,
      seenAt: now,
      gitRoot: '/Users/chris/source/dsh-involute',
      gitUrl: 'https://github.com/dsh-external/dsh-track.git',
      gitName: 'dsh-track',
    }]);
    const server = createServer(store, scheduler as never, { port: 9291, plans: DEFAULT_PLANS });
    const hit = await server.request('http://localhost/api/sessions?days=7&q=dsh-track');
    const miss = await server.request('http://localhost/api/sessions?days=7&q=no-such-project');
    expect(hit.status).toBe(200);
    const hitBody = await hit.json() as { sessions: Array<{ id: string }>; graph: { projects: Array<{ name: string }> } };
    expect(hitBody.sessions).toHaveLength(1);
    expect(hitBody.graph.projects[0]?.name).toBe('dsh-track');
    const missBody = await miss.json() as { sessions: unknown[] };
    expect(missBody.sessions).toHaveLength(0);
  });

  test('session transcript API returns turns for a catalog row', async () => {
    const store = openMemoryDb();
    for (const plan of DEFAULT_PLANS) store.syncPlan(plan);
    const now = Date.now();
    const { writeFileSync, mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'planofplan-api-transcript-'));
    const file = join(dir, 'sess.jsonl');
    writeFileSync(file, `${JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'hello catalog' }] } })}\n`);
    store.upsertSessions([{
      id: 'claude:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      provider: 'claude',
      nativeId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      cwd: '/tmp',
      title: 'hello catalog',
      sourceFile: file,
      startedAt: now,
      updatedAt: now,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: null,
      seenAt: now,
    }]);
    const response = await createServer(store, scheduler as never, { port: 9291, plans: DEFAULT_PLANS })
      .request('http://localhost/api/sessions/claude%3Aaaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/transcript');
    expect(response.status).toBe(200);
    const body = await response.json() as { turns: Array<{ role: string; text: string }>; resume: { available: boolean } };
    expect(body.turns[0]).toMatchObject({ role: 'user', text: 'hello catalog' });
    expect(typeof body.resume.available).toBe('boolean');
  });

  test('usage API caches the report between scans', async () => {
    const store = openMemoryDb();
    for (const plan of DEFAULT_PLANS) store.syncPlan(plan);
    const server = createServer(store, scheduler as never, { port: 9291, plans: DEFAULT_PLANS });
    const timestamp = Date.now() - 60_000;
    const record: UsageRecord = {
      id: 'local:test:cache-a',
      day: new Date(timestamp).toISOString().slice(0, 10),
      timestamp,
      provider: 'codex',
      model: 'gpt-5',
      inputTokens: 10,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      outputTokens: 5,
      reasoningOutputTokens: 0,
      totalTokens: 15,
      billableTokens: null,
      estimatedCostUsd: null,
      source: 'local',
      confidence: 'measured',
    };
    store.upsertUsageRecords([record]);
    const first = await (await server.request('http://localhost/api/usage?days=7&official=0')).json() as {
      recordCount: number;
    };
    expect(first.recordCount).toBe(1);

    // TTL 内的写入不重算（真实写入方是扫描子进程，完成时主动失效缓存）。
    store.upsertUsageRecords([{ ...record, id: 'local:test:cache-b' }]);
    const cached = await (await server.request('http://localhost/api/usage?days=7&official=0')).json() as {
      recordCount: number;
    };
    expect(cached.recordCount).toBe(1);

    // 不同 days/provider 组合是独立缓存键，不命中。
    const other = await (await server.request('http://localhost/api/usage?days=7&provider=codex&official=0')).json() as {
      recordCount: number;
    };
    expect(other.recordCount).toBe(2);
  });

  test('refresh all reports failed provider details despite HTTP 200', async () => {
    const plans = [
      { ...DEFAULT_PLANS.find((plan) => plan.slug === 'factory')!, enabled: true },
      { ...DEFAULT_PLANS.find((plan) => plan.slug === 'kimi')!, enabled: true },
    ];
    const store = openMemoryDb();
    for (const plan of plans) store.syncPlan(plan);
    const server = createServer(store, {
      refreshPlan: async (slug: string) =>
        slug === 'factory'
          ? { ok: false, slug, error: 'Factory 鉴权失败(HTTP 401)', auth: true }
          : { ok: true, slug, windows: [] },
    } as never, { port: 9291, plans });

    const response = await server.request('http://localhost/api/refresh', { method: 'POST' });
    const body = await response.json() as { ok?: boolean; error?: string };
    expect(response.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.error).toContain('factory: Factory 鉴权失败(HTTP 401)');
  });

  test('Kimi browser selection rejects non-Safari', async () => {
    const response = await app().request('http://localhost/api/plans/kimi/browser', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ browser: 'chrome' }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      ok: false,
      error: 'Kimi 仅支持 Safari 浏览器会话',
    });
  });

  test('native Kimi session rejects non-Safari payloads', async () => {
    const response = await app().request('http://localhost/api/browser-session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        planSlug: 'kimi',
        browser: 'chrome',
        cookies: [],
      }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      ok: false,
      planSlug: 'kimi',
      error: 'Kimi 仅支持 Safari 浏览器会话',
    });
  });

  test('tries each Safari kimi-auth cookie until usage succeeds', async () => {
    const store = openMemoryDb();
    const kimi = DEFAULT_PLANS.find((plan) => plan.slug === 'kimi')!;
    store.syncPlan(kimi);
    let calls = 0;
    const scheduler = {
      refreshPlan: async () => {
        calls += 1;
        return calls === 1
          ? { ok: false, slug: 'kimi', error: '旧 Safari 会话' }
          : { ok: true, slug: 'kimi', windows: [] };
      },
    };
    const server = createServer(store, scheduler as never, { port: 9291, plans: [kimi] });

    const response = await server.request('http://localhost/api/browser-session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        planSlug: 'kimi',
        browser: 'safari',
        cookies: [
          { domain: '.kimi.com', name: 'kimi-auth', value: 'old-session' },
          { domain: 'www.kimi.com', name: 'kimi-auth', value: 'current-session' },
        ],
      }),
    });

    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    expect((await response.json() as { ok?: boolean }).ok).toBe(true);
  });
});
