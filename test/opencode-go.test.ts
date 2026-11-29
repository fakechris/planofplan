import { describe, expect, test } from 'bun:test';
import { normalizeGoUsage, opencodeGoAdapter } from '../src/adapters/opencode-go.ts';
import { AdapterError } from '../src/types.ts';

describe('normalizeGoUsage', () => {
  test('三窗口完整响应：rolling/weekly/monthly', () => {
    const raw = {
      usage: {
        rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
        weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-11-23T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 50, resetsAt: '2026-12-01T00:00:00.000Z' },
      },
    };
    const windows = normalizeGoUsage(raw);
    expect(windows).toHaveLength(3);

    const rolling = windows.find((w) => w.window === 'rolling_5h')!;
    expect(rolling.label).toBe('5H');
    expect(rolling.percentage).toBe(30);
    expect(rolling.unit).toBe('percent');
    expect(rolling.resetAt).toBe(Date.parse('2026-11-21T15:00:00.000Z'));
    expect(rolling.note).toBeNull();

    const weekly = windows.find((w) => w.window === 'weekly')!;
    expect(weekly.label).toBe('Week');
    expect(weekly.percentage).toBe(100);
    expect(weekly.note).toContain('Rate limited');

    const monthly = windows.find((w) => w.window === 'monthly')!;
    expect(monthly.label).toBe('Month');
    expect(monthly.percentage).toBe(50);
    expect(monthly.resetAt).toBe(Date.parse('2026-12-01T00:00:00.000Z'));
    expect(monthly.note).toBeNull();
  });

  test('百分比边界值：0% 和 100%', () => {
    const raw = {
      usage: {
        rolling: { status: 'ok', percent: 0, resetsAt: '2026-12-01T00:00:00.000Z' },
        monthly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-01T00:00:00.000Z' },
      },
    };
    const windows = normalizeGoUsage(raw);
    expect(windows).toHaveLength(2);
    expect(windows.find((w) => w.window === 'rolling_5h')!.percentage).toBe(0);
    expect(windows.find((w) => w.window === 'monthly')!.percentage).toBe(100);
  });

  test('只有 monthly：单窗口也能解析', () => {
    const raw = {
      usage: {
        monthly: { status: 'ok', percent: 42, resetsAt: '2026-12-01T00:00:00.000Z' },
      },
    };
    const windows = normalizeGoUsage(raw);
    expect(windows).toHaveLength(1);
    expect(windows[0]!.window).toBe('monthly');
    expect(windows[0]!.percentage).toBe(42);
  });

  test('rolling 窗口未开始（percent=0、resetsAt 为未来 5h）', () => {
    const raw = {
      usage: {
        rolling: { status: 'ok', percent: 0, resetsAt: '2026-11-28T16:00:00.000Z' },
        weekly: { status: 'ok', percent: 20, resetsAt: '2026-12-02T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 10, resetsAt: '2026-12-15T00:00:00.000Z' },
      },
    };
    const windows = normalizeGoUsage(raw);
    expect(windows).toHaveLength(3);
    expect(windows[0]!.percentage).toBe(0);
  });

  test('resetsAt 缺失 → resetAt 为 null', () => {
    const raw = {
      usage: {
        monthly: { status: 'ok', percent: 60 },
      },
    };
    const windows = normalizeGoUsage(raw);
    expect(windows[0]!.resetAt).toBeNull();
  });

  test('响应不是对象 → parse 错误', () => {
    expect(() => normalizeGoUsage(null)).toThrow(AdapterError);
    expect(() => normalizeGoUsage('string')).toThrow(AdapterError);
  });

  test('缺少 usage 字段 → parse 错误', () => {
    try {
      normalizeGoUsage({});
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as AdapterError).kind).toBe('parse');
    }
  });

  test('usage 窗口全部缺少 percent → parse 错误', () => {
    try {
      normalizeGoUsage({ usage: { rolling: { status: 'ok' } } });
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as AdapterError).kind).toBe('parse');
    }
  });

  test('浮点百分比：clamp 到两位小数', () => {
    const raw = {
      usage: {
        monthly: { status: 'ok', percent: 33.333333, resetsAt: '2026-12-01T00:00:00.000Z' },
      },
    };
    const windows = normalizeGoUsage(raw);
    expect(windows[0]!.percentage).toBe(33.33);
  });

  test('超出范围的百分比被 clamp', () => {
    const raw = {
      usage: {
        monthly: { status: 'ok', percent: 105, resetsAt: '2026-12-01T00:00:00.000Z' },
      },
    };
    const windows = normalizeGoUsage(raw);
    expect(windows[0]!.percentage).toBe(100);
  });

  test('负百分比被 clamp 到 0', () => {
    const raw = {
      usage: {
        monthly: { status: 'ok', percent: -5, resetsAt: '2026-12-01T00:00:00.000Z' },
      },
    };
    const windows = normalizeGoUsage(raw);
    expect(windows[0]!.percentage).toBe(0);
  });
});

describe('opencodeGoAdapter', () => {
  test('slug & credentialHint', () => {
    expect(opencodeGoAdapter.slug).toBe('opencode-go');
    expect(opencodeGoAdapter.credentialHint).toContain('OPENCODE_API_KEY');
  });

  test('stickyWindows = true（多源独立窗口）', () => {
    expect(opencodeGoAdapter.stickyWindows).toBe(true);
  });

  test('detectCredentials: env 优先', async () => {
    const prev = process.env.OPENCODE_API_KEY;
    process.env.OPENCODE_API_KEY = 'go-test-key-123';
    const cred = await opencodeGoAdapter.detectCredentials({
      plan: { slug: 'opencode-go', name: 'OpenCode Go', adapter: 'opencode-go', enabled: true, pollIntervalSec: 300, extra: {} },
      now: () => Date.now(),
      log: () => {},
    });
    expect(cred).toEqual({ kind: 'bearer', value: 'go-test-key-123', source: 'env' });
    if (prev != null) process.env.OPENCODE_API_KEY = prev;
    else delete process.env.OPENCODE_API_KEY;
  });

  test('detectCredentials: 无凭据返回 null', async () => {
    const prev = process.env.OPENCODE_API_KEY;
    delete process.env.OPENCODE_API_KEY;
    const cred = await opencodeGoAdapter.detectCredentials({
      plan: { slug: 'opencode-go', name: 'OpenCode Go', adapter: 'opencode-go', enabled: true, pollIntervalSec: 300, credRef: null, extra: {} },
      now: () => Date.now(),
      log: () => {},
    });
    // 除非 auth.json 恰好有 opencode-go entry，否则返回 null
    // 不做严格 null 断言——CI 环境可能有不同的 auth.json
    expect(cred === null || cred?.source === 'opencode-auth').toBe(true);
    if (prev != null) process.env.OPENCODE_API_KEY = prev;
  });
});
