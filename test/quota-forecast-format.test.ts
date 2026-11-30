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
  test('中文只显示用户可判断的状态，不显示速率和置信度文字', () => {
    const text = formatQuotaForecast(base, { now: 0, locale: 'zh' });
    expect(text).toBe('🟢 按当前速度，本周期额度大致够用');
    expect(text).not.toContain('百分点');
    expect(text).not.toContain('置信度');
    expect(text).not.toContain('应该');
  });

  test('预计明显剩余时提示可能用不完', () => {
    const text = formatQuotaForecast({ ...base, estimatedRemainingAtReset: 35, estimatedUsedAtReset: 65 }, { now: 0, locale: 'zh' });
    expect(text).toBe('🟡 按当前速度，本周期预计会剩约 35%');
  });

  test('预计在重置前用尽时只显示剩余时间', () => {
    const text = formatQuotaForecast({ ...base, expectedToExhaustBeforeReset: true, estimatedExhaustionAt: 8 * 3_600_000 }, { now: 0, locale: 'zh' });
    expect(text).toBe('🔴 约 8 小时后用完');
  });

  test('近期没消耗但当前只剩极少额度时优先提示快用完', () => {
    const text = formatQuotaForecast({
      ...base,
      status: 'no_consumption',
      used: 99.89,
      ratePerHour: 0,
      estimatedExhaustionAt: null,
      estimatedUsedAtReset: 99.89,
      estimatedRemainingAtReset: 0.11,
      expectedToExhaustBeforeReset: false,
    }, { now: 0, locale: 'zh' });
    expect(text).toBe('🔴 当前只剩约 0.11%，近期没有新增消耗');
  });

  test('英文 MCP 输出同样简洁，不暴露技术术语', () => {
    const text = formatQuotaForecast(base, { now: 0, locale: 'en' });
    expect(text).toBe('🟢 Current pace should last this period');
    expect(text).not.toContain('pp/h');
    expect(text).not.toContain('confidence');
  });

  test('样本不足与过期状态使用中性降级文案', () => {
    expect(formatQuotaForecast({ ...base, status: 'insufficient_data', confidence: 'none' }, { locale: 'zh' })).toBe('⚪ 再观察一会儿才能判断');
    expect(formatQuotaForecast({ ...base, status: 'stale', confidence: 'none' }, { locale: 'zh' })).toBe('⚪ 数据还没更新，暂停判断');
  });

  test('reset 未知时不伪装成确定预测', () => {
    const text = formatQuotaForecast({ ...base, resetAt: null, estimatedRemainingAtReset: null, expectedToExhaustBeforeReset: null }, { now: 0, locale: 'zh' });
    expect(text).toBe('⚪ 重置时间未知，暂时无法判断');
  });
});
