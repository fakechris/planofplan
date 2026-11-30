import { describe, expect, test } from 'bun:test';
import { forecastQuotaWindow } from '../src/quota-forecast.ts';
import type { QuotaWindow } from '../src/types.ts';

const HOUR = 3_600_000;
const MINUTE = 60_000;

function windowAt(
  fetchedAt: number,
  percentage: number | null,
  resetAt: number | null = fetchedAt + 5 * HOUR,
  overrides: Partial<QuotaWindow> = {},
): QuotaWindow {
  return {
    window: 'rolling_5h',
    label: '5H',
    used: percentage,
    total: percentage == null ? null : 100,
    unit: 'percent',
    percentage,
    resetAt,
    note: null,
    fetchedAt,
    ...overrides,
  };
}

function linear(percentages: number[], resetAt: number, step = HOUR): QuotaWindow[] {
  return percentages.map((percentage, index) => windowAt(index * step, percentage, resetAt));
}

describe('forecastQuotaWindow', () => {
  test('线性消耗给出速率、用尽时间和重置前剩余', () => {
    const history = linear([20, 30, 40, 50], 6 * HOUR);
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 3 * HOUR, { halfLifeMs: HOUR });

    expect(forecast.status).toBe('ok');
    expect(forecast.ratePerHour).toBeCloseTo(10, 6);
    expect(forecast.estimatedExhaustionAt).toBe(8 * HOUR);
    expect(forecast.estimatedUsedAtReset).toBeCloseTo(80, 6);
    expect(forecast.estimatedRemainingAtReset).toBeCloseTo(20, 6);
    expect(forecast.expectedToExhaustBeforeReset).toBe(false);
    expect(forecast.sampleCount).toBe(4);
    expect(forecast.confidence).not.toBe('none');
  });

  test('预计在重置前撞顶时剩余为零', () => {
    const history = linear([20, 40, 60, 80], 5 * HOUR);
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 3 * HOUR, { halfLifeMs: HOUR });

    expect(forecast.ratePerHour).toBeCloseTo(20, 6);
    expect(forecast.estimatedExhaustionAt).toBe(4 * HOUR);
    expect(forecast.estimatedUsedAtReset).toBeGreaterThanOrEqual(100);
    expect(forecast.estimatedRemainingAtReset).toBe(0);
    expect(forecast.expectedToExhaustBeforeReset).toBe(true);
  });

  test('相邻快照跨越 reset 边界时切周期，即使用量没有下降', () => {
    const history = [
      windowAt(0, 10, HOUR),
      windowAt(2 * HOUR, 20, 3 * HOUR),
      windowAt(4 * HOUR, 30, 5 * HOUR),
    ];
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 4 * HOUR, { halfLifeMs: HOUR });

    expect(forecast.status).toBe('insufficient_data');
    expect(forecast.sampleCount).toBe(1);
    expect(forecast.ratePerHour).toBeNull();
  });

  test('重置后从新周期开始，不把旧周期下降算成负消耗', () => {
    const history = [
      windowAt(-2 * HOUR, 90, HOUR),
      windowAt(-HOUR, 100, HOUR),
      windowAt(0, 10, 4 * HOUR),
      windowAt(HOUR, 20, 4 * HOUR),
      windowAt(2 * HOUR, 30, 4 * HOUR),
    ];
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 2 * HOUR, { halfLifeMs: HOUR });

    expect(forecast.status).toBe('ok');
    expect(forecast.ratePerHour).toBeCloseTo(10, 6);
    expect(forecast.sampleCount).toBe(3);
    expect(forecast.coverageMs).toBe(2 * HOUR);
  });

  test('周期内原因不明的用量下降会截断序列并降低置信度', () => {
    const history = [
      windowAt(0, 10, 5 * HOUR),
      windowAt(HOUR, 30, 5 * HOUR),
      windowAt(2 * HOUR, 20, 5 * HOUR),
      windowAt(3 * HOUR, 30, 5 * HOUR),
    ];
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 3 * HOUR, { halfLifeMs: HOUR });

    expect(forecast.status).toBe('insufficient_data');
    expect(forecast.sampleCount).toBe(2);
    expect(forecast.ratePerHour).toBeNull();
  });

  test('真实零消耗返回零速率和当前剩余，不伪造用尽时间', () => {
    const history = linear([20, 20, 20], 5 * HOUR);
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 2 * HOUR, { halfLifeMs: HOUR });

    expect(forecast.status).toBe('no_consumption');
    expect(forecast.ratePerHour).toBe(0);
    expect(forecast.estimatedExhaustionAt).toBeNull();
    expect(forecast.estimatedRemainingAtReset).toBe(80);
    expect(forecast.confidence).toBe('low');
  });

  test('已用尽窗口即使零消耗也明确标记已用尽', () => {
    const history = linear([100, 100, 100], 5 * HOUR);
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 2 * HOUR, { halfLifeMs: HOUR });

    expect(forecast.status).toBe('no_consumption');
    expect(forecast.estimatedExhaustionAt).toBe(2 * HOUR);
    expect(forecast.expectedToExhaustBeforeReset).toBe(true);
    expect(forecast.reason).toContain('已用尽');
  });

  test('样本不足时明确拒绝预测', () => {
    const history = linear([20, 30], 5 * HOUR);
    const forecast = forecastQuotaWindow(history.at(-1)!, history, HOUR);

    expect(forecast.status).toBe('insufficient_data');
    expect(forecast.ratePerHour).toBeNull();
    expect(forecast.estimatedRemainingAtReset).toBeNull();
    expect(forecast.confidence).toBe('none');
  });

  test('过期读数不继续给当前预测', () => {
    const history = linear([20, 30, 40], 5 * HOUR);
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 2 * HOUR + 16 * MINUTE);

    expect(forecast.status).toBe('stale');
    expect(forecast.confidence).toBe('none');
    expect(forecast.estimatedRemainingAtReset).toBeNull();
  });

  test('disabled 窗口不会被当成 0% 已用', () => {
    const current = windowAt(2 * HOUR, null, 5 * HOUR, { note: '不适用（周限额已耗尽）' });
    const forecast = forecastQuotaWindow(current, [current], 2 * HOUR);

    expect(forecast.status).toBe('disabled');
    expect(forecast.confidence).toBe('none');
  });

  test('纯余额窗口不当成有重置周期的配额', () => {
    const history = [50, 50, 50].map((balance, index) => windowAt(index * HOUR, null, null, {
      used: balance,
      total: balance,
      unit: 'CNY',
      percentage: null,
    }));
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 2 * HOUR);

    expect(forecast.status).toBe('unknown');
    expect(forecast.ratePerHour).toBeNull();
    expect(forecast.estimatedRemainingAtReset).toBeNull();
  });

  test('未知容量不输出剩余额度预测', () => {
    const current = windowAt(2 * HOUR, null, null, { used: null, total: null });
    const forecast = forecastQuotaWindow(current, [current], 2 * HOUR);

    expect(forecast.status).toBe('unknown');
    expect(forecast.confidence).toBe('none');
  });

  test('reset 未知时仍可给速率和用尽时间，但不能预测重置前剩余', () => {
    const history = [
      windowAt(0, 20, null),
      windowAt(HOUR, 30, null),
      windowAt(2 * HOUR, 40, null),
    ];
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 2 * HOUR, { halfLifeMs: HOUR });

    expect(forecast.status).toBe('ok');
    expect(forecast.ratePerHour).toBeCloseTo(10, 6);
    expect(forecast.estimatedExhaustionAt).toBe(8 * HOUR);
    expect(forecast.estimatedRemainingAtReset).toBeNull();
    expect(forecast.confidence).toBe('low');
  });

  test('已到 reset 的旧快照要求重新抓取', () => {
    const history = linear([20, 30, 40], 2 * HOUR);
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 2 * HOUR);

    expect(forecast.status).toBe('reset_required');
    expect(forecast.confidence).toBe('none');
  });

  test('原生单位按 used/total 计算，不强制换成百分比', () => {
    const history = [100, 200, 300].map((used, index) => windowAt(index * HOUR, null, 5 * HOUR, {
      used,
      total: 1_000,
      unit: 'tokens',
      percentage: null,
    }));
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 2 * HOUR, { halfLifeMs: HOUR });

    expect(forecast.status).toBe('ok');
    expect(forecast.unit).toBe('tokens');
    expect(forecast.capacity).toBe(1_000);
    expect(forecast.ratePerHour).toBeCloseTo(100, 6);
    expect(forecast.estimatedRemainingAtReset).toBeCloseTo(400, 6);
  });

  test('未知原生单位不输出确定性预测', () => {
    const history = [100, 200, 300].map((used, index) => windowAt(index * HOUR, null, 5 * HOUR, {
      used,
      total: 1_000,
      unit: 'unknown',
      percentage: null,
    }));
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 2 * HOUR, { halfLifeMs: HOUR });

    expect(forecast.status).toBe('unknown');
    expect(forecast.ratePerHour).toBeNull();
  });

  test('月窗口两小时的突发样本不能获得高置信度', () => {
    const history = Array.from({ length: 11 }, (_, index) => windowAt(index * 12 * MINUTE, index * 2, 30 * 24 * HOUR));
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 2 * HOUR, {
      halfLifeMs: 5 * 24 * HOUR,
      windowDurationMs: 30 * 24 * HOUR,
    });

    expect(forecast.status).toBe('ok');
    expect(forecast.confidence).toBe('low');
  });

  test('不均匀轮询按真实时间衰减', () => {
    const history = [
      windowAt(0, 0, 5 * HOUR),
      windowAt(30 * MINUTE, 10, 5 * HOUR),
      windowAt(2 * HOUR, 30, 5 * HOUR),
    ];
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 2 * HOUR, { halfLifeMs: HOUR });
    const alpha = 2 ** (-1.5);
    const expected = alpha * 20 + (1 - alpha) * (20 / 1.5);

    expect(forecast.status).toBe('ok');
    expect(forecast.ratePerHour).toBeCloseTo(expected, 6);
  });

  test('resetAt 秒级抖动不会误切周期', () => {
    const history = [
      windowAt(0, 10, 5 * HOUR),
      windowAt(HOUR, 20, 5 * HOUR + 1_000),
      windowAt(2 * HOUR, 30, 5 * HOUR + 2_000),
    ];
    const forecast = forecastQuotaWindow(history.at(-1)!, history, 2 * HOUR, { halfLifeMs: HOUR });

    expect(forecast.status).toBe('ok');
    expect(forecast.ratePerHour).toBeCloseTo(10, 6);
    expect(forecast.sampleCount).toBe(3);
  });

  test('忽略晚于当前快照的未来样本和重复时间戳的旧值', () => {
    const history = [
      windowAt(0, 10, 5 * HOUR),
      windowAt(HOUR, 99, 5 * HOUR),
      windowAt(HOUR, 20, 5 * HOUR),
      windowAt(2 * HOUR, 30, 5 * HOUR),
      windowAt(3 * HOUR, 100, 5 * HOUR),
    ];
    const current = windowAt(2 * HOUR, 30, 5 * HOUR);
    const forecast = forecastQuotaWindow(current, history, 2 * HOUR, { halfLifeMs: HOUR });

    expect(forecast.status).toBe('ok');
    expect(forecast.ratePerHour).toBeCloseTo(10, 6);
    expect(forecast.sampleCount).toBe(3);
  });
});
