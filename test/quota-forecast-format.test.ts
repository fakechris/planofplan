import { describe, expect, test } from 'bun:test';
import { formatQuotaForecast } from '../src/quota-forecast-format.ts';
import type { QuotaForecast } from '../src/types.ts';

const base: QuotaForecast = {
  status: 'ok',
  confidence: 'medium',
  observedAt: 0,
  resetAt: 10 * 3_600_000,
  unit: 'percent',
  used: 40,
  capacity: 100,
  ratePerHour: 5,
  estimatedExhaustionAt: 12 * 3_600_000,
  estimatedUsedAtReset: 90,
  estimatedRemainingAtReset: 10,
  expectedToExhaustBeforeReset: false,
  source: 'adapter_snapshot',
  resetSemantics: 'unknown',
  sampleCount: 8,
  coverageMs: 3 * 3_600_000,
  reason: '按最近 8 个样本的消耗速度推算',
};

describe('formatQuotaForecast', () => {
  test('中文输出只描述速度、用尽时间和预计剩余', () => {
    const text = formatQuotaForecast(base, { now: 0, locale: 'zh' });
    expect(text).toContain('5 个百分点/小时');
    expect(text).toContain('本次重置前预计不会用尽');
    expect(text).toContain('重置前预计剩余 10%');
    expect(text).toContain('置信度中');
    expect(text).not.toContain('应该');
  });

  test('英文 MCP 输出使用相同预测字段', () => {
    const text = formatQuotaForecast(base, { now: 0, locale: 'en' });
    expect(text).toContain('5 pp/h');
    expect(text).toContain('not expected to exhaust before reset');
    expect(text).toContain('estimated remaining at reset 10%');
    expect(text).toContain('confidence medium');
  });

  test('预计在重置前用尽时展示用尽倒计时', () => {
    const text = formatQuotaForecast({ ...base, expectedToExhaustBeforeReset: true, estimatedExhaustionAt: 8 * 3_600_000 }, { now: 0, locale: 'zh' });
    expect(text).toContain('预计 8 小时后用尽');
    expect(text).not.toContain('不会用尽');
  });

  test('零消耗不输出无限用尽时间', () => {
    const text = formatQuotaForecast({ ...base, status: 'no_consumption', ratePerHour: 0, estimatedExhaustionAt: null }, { now: 0, locale: 'zh' });
    expect(text).toContain('近期未观察到消耗');
    expect(text).toContain('重置前预计剩余 10%');
    expect(text).not.toContain('Infinity');
  });

  test('样本不足与过期状态有明确降级文案', () => {
    expect(formatQuotaForecast({ ...base, status: 'insufficient_data', confidence: 'none' }, { locale: 'zh' })).toContain('趋势不足');
    expect(formatQuotaForecast({ ...base, status: 'stale', confidence: 'none' }, { locale: 'zh' })).toContain('快照过期');
  });

  test('reset 未知时省略重置前剩余', () => {
    const text = formatQuotaForecast({ ...base, resetAt: null, estimatedRemainingAtReset: null, expectedToExhaustBeforeReset: null }, { now: 0, locale: 'zh' });
    expect(text).toContain('若不重置预计 12 小时后用尽');
    expect(text).not.toContain('重置前预计剩余');
  });
});
