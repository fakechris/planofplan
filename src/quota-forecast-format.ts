import type { QuotaForecast } from './types.ts';

export interface QuotaForecastFormatOptions {
  locale?: 'zh' | 'en';
}

function fmtPercent(value: number): string {
  if (value > 0 && value < 1) return value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  if (value < 10) return String(Math.round(value * 10) / 10);
  return String(Math.round(value));
}

function remainingPercent(forecast: QuotaForecast): number | null {
  if (forecast.estimatedRemainingAtReset == null || forecast.capacity == null || forecast.capacity <= 0) return null;
  return Math.max(0, Math.min(100, (forecast.estimatedRemainingAtReset / forecast.capacity) * 100));
}

/** 只显示跨周期结论；当前进度和眼前的耗尽状态由原进度条表达。 */
export function formatQuotaForecast(forecast: QuotaForecast, options: QuotaForecastFormatOptions = {}): string {
  const locale = options.locale ?? 'zh';
  if (forecast.status !== 'ok' || forecast.confidence === 'low' || forecast.confidence === 'none') return '';

  const usedPct = forecast.used != null && forecast.capacity != null && forecast.capacity > 0
    ? (forecast.used / forecast.capacity) * 100
    : null;
  if (forecast.expectedToExhaustBeforeReset === true) {
    if (usedPct != null && usedPct >= 75) return '';
    return locale === 'zh' ? '按此速度会不够' : 'Current pace will run short';
  }

  const remainingPct = remainingPercent(forecast);
  if (remainingPct != null && remainingPct >= 20) {
    return locale === 'zh'
      ? `预计剩约 ${fmtPercent(remainingPct)}%`
      : `About ${fmtPercent(remainingPct)}% may remain`;
  }
  return '';
}
