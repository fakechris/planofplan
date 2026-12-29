/**
 * 额度快照的防御式解析(INV-1249,对照 Orbital agent_os/daemon_v2/quota_store.py)。
 *
 * 上游字段格式不是稳定公共契约:坏字段只丢该窗口(或该字段),流程不失败,也不捏造
 * 数据——未知窗口时长不能被猜成 5h / 周,溢出的时间戳不能当成重置时刻。
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harvestLocalRateLimits, normalizeCodex } from '../src/adapters/codex.ts';
import { normalizeClaude } from '../src/adapters/claude.ts';
import { AdapterError } from '../src/types.ts';

const known = {
  fiveHour: { used_percent: 12, reset_at: 1_760_000_000, limit_window_seconds: 18_000 },
  weekly: { used_percent: 4, reset_at: 1_760_000_000, limit_window_seconds: 604_800 },
};

describe('codex 窗口时长:只认 300 分钟与 10080 分钟(与 Orbital 映射一致)', () => {
  test('未知时长(每日 86400s)的窗口被丢弃,不标成第二条「周限额」', () => {
    const windows = normalizeCodex({
      rate_limit: {
        primary_window: { used_percent: 12, reset_at: 1_760_000_000, limit_window_seconds: 86_400 },
        secondary_window: known.weekly,
      },
    });
    expect(windows.map((w) => w.window)).toEqual(['weekly']);
    expect(windows[0]!.label).toBe('周限额');
    expect(windows[0]!.percentage).toBe(4);
  });

  test('未知的小时长(每小时 3600s)的窗口被丢弃,不标成「5小时限额」', () => {
    const windows = normalizeCodex({
      rate_limit: {
        primary_window: { used_percent: 99, reset_at: 1_760_000_000, limit_window_seconds: 3_600 },
        secondary_window: known.weekly,
      },
    });
    expect(windows.map((w) => w.window)).toEqual(['weekly']);
  });

  test('时长缺省时退回槽位顺序:primary→5h,secondary→周(既有行为)', () => {
    const windows = normalizeCodex({
      rate_limit: {
        primary_window: { used_percent: 12, reset_at: 1_760_000_000 },
        secondary_window: { used_percent: 4, reset_at: 1_760_000_000 },
      },
    });
    expect(windows.map((w) => `${w.window}:${w.label}`)).toEqual(['rolling_5h:5小时限额', 'weekly:周限额']);
  });

  test('时长坏类型(字符串)时同样退回槽位顺序,不抛错', () => {
    const windows = normalizeCodex({
      rate_limit: {
        primary_window: { used_percent: 12, reset_at: 1_760_000_000, limit_window_seconds: '18000' },
        secondary_window: { used_percent: 4, reset_at: 1_760_000_000, limit_window_seconds: ['x'] },
      },
    });
    expect(windows.map((w) => w.window)).toEqual(['rolling_5h', 'weekly']);
  });

  test('时长不在映射表里的窗口全部被丢弃后,响应按「没有可用窗口」报 parse 错误而不是编一个出来', () => {
    expect(() =>
      normalizeCodex({
        rate_limit: {
          primary_window: { used_percent: 12, reset_at: 1_760_000_000, limit_window_seconds: 86_400 },
          secondary_window: null,
        },
        credits: { has_credits: false },
      }),
    ).toThrow(AdapterError);
  });

  test('附加限额的嵌套窗口同样只认已知时长', () => {
    const windows = normalizeCodex({
      additional_rate_limits: [
        {
          limit_name: 'GPT-5.3-Codex-Spark',
          rate_limit: {
            primary_window: { used_percent: 50, limit_window_seconds: 43_200, reset_at: 1_760_000_000 },
            secondary_window: { used_percent: 5, limit_window_seconds: 604_800, reset_at: 1_760_000_000 },
          },
        },
      ],
    });
    expect(windows.map((w) => `${w.window}:${w.label}`)).toEqual(['extra_weekly:Spark·周限额']);
  });

  test('本地 rollout 收割:未知 window_minutes 丢弃,300 / 10080 照常识别', () => {
    // 每个场景一个独立的 CODEX_HOME(收割只取最近改动的文件,不能混在一个目录里)
    const harvest = (
      primary: Record<string, unknown>,
      secondary: Record<string, unknown> | null,
    ) => {
      const root = mkdtempSync(join(tmpdir(), 'planofplan-inv1249-rollout-'));
      try {
        const now = Date.parse('2026-12-28T21:00:00Z');
        const day = join(root, 'sessions', '2026', '12', '28');
        mkdirSync(day, { recursive: true });
        writeFileSync(
          join(day, 'rollout-a.jsonl'),
          JSON.stringify({
            timestamp: new Date(now - 60_000).toISOString(),
            payload: {
              rate_limits: { limit_id: 'codex', limit_name: null, primary, secondary },
            },
          }),
        );
        return harvestLocalRateLimits(root, now).map((w) => `${w.window}:${w.label}:${w.percentage}`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    const future = Math.floor(Date.parse('2026-12-28T21:00:00Z') / 1000) + 3_000;
    const unknown = { used_percent: 80, window_minutes: 60, resets_at: future };
    const weekly = { used_percent: 5, window_minutes: 10_080, resets_at: future };
    const fiveHour = { used_percent: 41, window_minutes: 300, resets_at: future };

    // 只剩未知时长:不出窗口
    expect(harvest(unknown, null)).toEqual([]);
    // 已知时长 + 未知时长并存:只出已知的那个
    expect(harvest(unknown, weekly)).toEqual(['local_weekly:周限额:5']);
    expect(harvest(fiveHour, weekly)).toEqual(['local_5h:5小时限额:41', 'local_weekly:周限额:5']);
    // 时长缺省:退回槽位顺序(既有行为)
    expect(harvest({ used_percent: 41, resets_at: future }, weekly)).toEqual([
      'local_5h:5小时限额:41',
      'local_weekly:周限额:5',
    ]);
  });
});

describe('坏字段只丢该窗口或该字段,流程不失败', () => {
  test('codex:used_percent 是字符串 / 布尔 → 只丢该窗口,其余照常', () => {
    const windows = normalizeCodex({
      rate_limit: {
        primary_window: { used_percent: '12', limit_window_seconds: 18_000 },
        secondary_window: { used_percent: true, limit_window_seconds: 604_800 },
      },
      credits: { has_credits: true, unlimited: false, balance: 3 },
    });
    expect(windows.map((w) => w.window)).toEqual(['credits']);
  });

  test('codex:reset_at 是字符串 → 窗口保留,resetAt 为 null', () => {
    const windows = normalizeCodex({
      rate_limit: {
        primary_window: { used_percent: 12, reset_at: '2026-12-30T00:00:00Z', limit_window_seconds: 18_000 },
      },
    });
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({ window: 'rolling_5h', percentage: 12, resetAt: null });
  });

  test('codex:reset_at 溢出 Date 范围(1e30) → resetAt 为 null,不捏造重置时刻', () => {
    const windows = normalizeCodex({
      rate_limit: {
        primary_window: { used_percent: 12, reset_at: 1e30, limit_window_seconds: 18_000 },
      },
      additional_rate_limits: [
        {
          limit_name: 'GPT-5.3-Codex-Spark',
          rate_limit: { primary_window: { used_percent: 7, reset_at: 1e30, limit_window_seconds: 18_000 } },
        },
      ],
    });
    expect(windows.map((w) => `${w.window}:${w.percentage}:${w.resetAt}`)).toEqual([
      'rolling_5h:12:null',
      'extra_5h:7:null',
    ]);
  });

  test('codex:窗口不是对象 / 缺 used_percent → 跳过,不抛错', () => {
    const windows = normalizeCodex({
      rate_limit: {
        primary_window: null,
        secondary_window: { reset_at: 1_760_000_000, limit_window_seconds: 604_800 },
      },
      credits: { has_credits: true, unlimited: false, balance: 3 },
    });
    expect(windows.map((w) => w.window)).toEqual(['credits']);
  });

  test('codex:百分比越界钳制到 0–100,小数保留两位', () => {
    const windows = normalizeCodex({
      rate_limit: {
        primary_window: { used_percent: 140, limit_window_seconds: 18_000 },
        secondary_window: { used_percent: -3, limit_window_seconds: 604_800 },
      },
    });
    expect(windows.map((w) => w.percentage)).toEqual([100, 0]);
  });

  test('codex:一个窗口都没有可用数据 → AdapterError(parse),由调度器记为一次失败', () => {
    expect(() => normalizeCodex({ plan_type: 'pro' })).toThrow(AdapterError);
    try {
      normalizeCodex({ rate_limit: { primary_window: { used_percent: 'x' } } });
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(AdapterError);
      expect((error as AdapterError).kind).toBe('parse');
    }
  });

  test('claude:utilization 是字符串 / 布尔 → 只丢该窗口', () => {
    const windows = normalizeClaude({
      five_hour: { utilization: '12' },
      seven_day: { utilization: true },
      seven_day_opus: { utilization: 61.234 },
    });
    expect(windows.map((w) => `${w.window}:${w.percentage}`)).toEqual(['weekly_opus:61.23']);
  });

  test('claude:窗口不是对象 / 缺 utilization → 跳过', () => {
    const windows = normalizeClaude({
      five_hour: 'bad',
      seven_day: { resets_at: '2027-01-03T00:00:00.000Z' },
      seven_day_sonnet: { utilization: 7 },
    });
    expect(windows.map((w) => w.window)).toEqual(['weekly_sonnet']);
  });

  test('claude:resets_at 缺省或溢出 → resetAt 为 null,窗口保留', () => {
    const windows = normalizeClaude({
      five_hour: { utilization: 12 },
      seven_day: { utilization: 4, resets_at: 1e30 },
      seven_day_sonnet: { utilization: 7, resets_at: 'not a date' },
    });
    expect(windows.map((w) => `${w.window}:${w.resetAt}`)).toEqual([
      'rolling_5h:null',
      'weekly:null',
      'weekly_sonnet:null',
    ]);
  });

  test('claude:resets_at 兼容 ISO 字符串与秒级时间戳', () => {
    const windows = normalizeClaude({
      five_hour: { utilization: 12, resets_at: '2026-12-28T20:00:00.000Z' },
      seven_day: { utilization: 4, resets_at: 1_798_934_400 },
    });
    expect(windows.map((w) => w.resetAt)).toEqual([Date.parse('2026-12-28T20:00:00.000Z'), 1_798_934_400_000]);
  });

  test('claude:百分比越界钳制,小数保留两位', () => {
    const windows = normalizeClaude({
      five_hour: { utilization: 120 },
      seven_day: { utilization: -3 },
    });
    expect(windows.map((w) => w.percentage)).toEqual([100, 0]);
  });

  test('claude:overage 是按量付费状态,不当作订阅窗口', () => {
    const windows = normalizeClaude({
      five_hour: { utilization: 12 },
      seven_day: { utilization: 4 },
      overage: { utilization: 50, resets_at: '2027-01-01T00:00:00.000Z' },
    });
    expect(windows.map((w) => w.window)).toEqual(['rolling_5h', 'weekly']);
  });

  test('claude:一个窗口都没有可用数据 → AdapterError(parse)', () => {
    try {
      normalizeClaude({ five_hour: { utilization: 'x' }, seven_day: 'bad' });
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(AdapterError);
      expect((error as AdapterError).kind).toBe('parse');
    }
    expect(() => normalizeClaude(null)).toThrow(AdapterError);
  });
});
