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
  test('大致够用时不重复当前进度', () => {
    expect(formatQuotaForecast(base, { locale: 'zh' })).toBe('');
  });

  test('只有预计明显剩余且与当前进度有明显差异时才显示', () => {
    const text = formatQuotaForecast({ ...base, estimatedRemainingAtReset: 35, estimatedUsedAtReset: 65 }, { locale: 'zh' });
    expect(text).toBe('预计剩约 35%');
  });

  test('预计剩余与当前进度几乎互补时不重复展示', () => {
    const text = formatQuotaForecast({
      ...base,
      used: 18,
      estimatedUsedAtReset: 18.3,
      estimatedRemainingAtReset: 81.7,
      expectedToExhaustBeforeReset: false,
    }, { locale: 'zh' });
    expect(text).toBe('');
  });

  test('当前还不紧张但按此速度会不够时显示短缺结论', () => {
    const text = formatQuotaForecast({ ...base, expectedToExhaustBeforeReset: true, estimatedExhaustionAt: 8 * 3_600_000 }, { locale: 'zh' });
    expect(text).toBe('按此速度会不够');
  });

  test('预测终点与当前进度差异不足 10 个百分点时不显示', () => {
    const text = formatQuotaForecast({
      ...base,
      used: 70,
      expectedToExhaustBeforeReset: true,
      estimatedUsedAtReset: 75,
      estimatedRemainingAtReset: 25,
    }, { locale: 'zh' });
    expect(text).toBe('');
  });

  test('已经快用完时不重复进度条颜色', () => {
    const text = formatQuotaForecast({ ...base, used: 90, expectedToExhaustBeforeReset: true, estimatedExhaustionAt: 3_600_000 }, { locale: 'zh' });
    expect(text).toBe('');
  });

  test('低置信度不显示文字', () => {
    const text = formatQuotaForecast({ ...base, confidence: 'low', estimatedRemainingAtReset: 35, estimatedUsedAtReset: 65 }, { locale: 'zh' });
    expect(text).toBe('');
  });

  test('近期没消耗但只剩极少额度时不重复当前进度', () => {
    const text = formatQuotaForecast({
      ...base,
      status: 'no_consumption',
      used: 99.89,
      ratePerHour: 0,
      estimatedExhaustionAt: null,
      estimatedUsedAtReset: 99.89,
      estimatedRemainingAtReset: 0.11,
      expectedToExhaustBeforeReset: false,
    }, { locale: 'zh' });
    expect(text).toBe('');
  });

  test('英文 MCP 输出同样只保留跨周期结论', () => {
    expect(formatQuotaForecast(base, { locale: 'en' })).toBe('');
    expect(formatQuotaForecast({ ...base, expectedToExhaustBeforeReset: true, estimatedExhaustionAt: 8 * 3_600_000 }, { locale: 'en' })).toBe('Current pace will run short');
    expect(formatQuotaForecast({ ...base, estimatedRemainingAtReset: 35, estimatedUsedAtReset: 65 }, { locale: 'en' })).toBe('About 35% may remain');
  });

  test('样本不足、过期和 reset 未知时不显示预测文字', () => {
    expect(formatQuotaForecast({ ...base, status: 'insufficient_data', confidence: 'none' }, { locale: 'zh' })).toBe('');
    expect(formatQuotaForecast({ ...base, status: 'stale', confidence: 'none' }, { locale: 'zh' })).toBe('');
    expect(formatQuotaForecast({ ...base, resetAt: null, estimatedRemainingAtReset: null, expectedToExhaustBeforeReset: null }, { locale: 'zh' })).toBe('');
  });
});
