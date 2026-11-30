import type { QuotaForecast } from './types.ts';

const MINUTE = 60_000;

export interface QuotaForecastFormatOptions {
  now?: number;
  locale?: 'zh' | 'en';
}

function fmtDuration(ms: number, locale: 'zh' | 'en'): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes < 60) return locale === 'zh' ? `${minutes} 分钟` : `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return locale === 'zh' ? `${hours} 小时` : `${hours}h`;
  const days = Math.round(hours / 24);
  return locale === 'zh' ? `${days} 天` : `${days}d`;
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

/** 用户面只回答“会不会用完/会不会剩很多”，技术字段保留在 JSON API。 */
export function formatQuotaForecast(forecast: QuotaForecast, options: QuotaForecastFormatOptions = {}): string {
  const locale = options.locale ?? 'zh';
  const now = options.now ?? Date.now();
  const fallback = locale === 'zh'
    ? {
        insufficient_data: '⚪ 再观察一会儿才能判断',
        stale: '⚪ 数据还没更新，暂停判断',
        disabled: '— 当前不适用',
        unknown: '⚪ 暂时无法判断',
        reset_required: '⚪ 等待重置后的新数据',
      }
    : {
        insufficient_data: '⚪ Need a little more data',
        stale: '⚪ Waiting for fresh data',
        disabled: '— Not applicable',
        unknown: '⚪ Not enough information',
        reset_required: '⚪ Waiting for post-reset data',
      };
  if (forecast.status !== 'ok' && forecast.status !== 'no_consumption') return fallback[forecast.status];

  if (forecast.used != null && forecast.capacity != null && forecast.used >= forecast.capacity) {
    return locale === 'zh' ? '🔴 当前额度已用完' : '🔴 Quota exhausted';
  }
  if (forecast.expectedToExhaustBeforeReset === true && forecast.estimatedExhaustionAt != null) {
    if (forecast.estimatedExhaustionAt <= now) {
      return locale === 'zh' ? '🔴 即将用完' : '🔴 Running out now';
    }
    return locale === 'zh'
      ? `🔴 约 ${fmtDuration(forecast.estimatedExhaustionAt - now, locale)}后用完`
      : `🔴 Runs out in about ${fmtDuration(forecast.estimatedExhaustionAt - now, locale)}`;
  }

  const remainingPct = remainingPercent(forecast);
  if (remainingPct != null && remainingPct <= 0) {
    return locale === 'zh' ? '🔴 本周期结束时预计用完' : '🔴 Expected to run out by reset';
  }
  if (forecast.status === 'no_consumption' && remainingPct != null && remainingPct < 5) {
    return locale === 'zh'
      ? `🔴 当前只剩约 ${fmtPercent(remainingPct)}%，近期没有新增消耗`
      : `🔴 Only about ${fmtPercent(remainingPct)}% left, with no recent usage`;
  }
  if (remainingPct != null && remainingPct >= 20) {
    return locale === 'zh'
      ? `🟡 按当前速度，本周期预计会剩约 ${fmtPercent(remainingPct)}%`
      : `🟡 About ${fmtPercent(remainingPct)}% may remain at reset`;
  }
  if (remainingPct != null) {
    return locale === 'zh' ? '🟢 按当前速度，本周期额度大致够用' : '🟢 Current pace should last this period';
  }
  if (forecast.resetAt == null) {
    return locale === 'zh' ? '⚪ 重置时间未知，暂时无法判断' : '⚪ Reset time unknown';
  }
  return locale === 'zh' ? '⚪ 暂时无法判断' : '⚪ Not enough information';
}
