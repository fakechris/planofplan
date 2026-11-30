import type { QuotaForecast } from './types.ts';

const MINUTE = 60_000;

export interface QuotaForecastFormatOptions {
  now?: number;
  locale?: 'zh' | 'en';
}

function fmtNumber(value: number): string {
  if (Math.abs(value) >= 1_000) return Math.round(value).toLocaleString('en-US');
  return String(Math.round(value * 100) / 100);
}

function fmtDuration(ms: number, locale: 'zh' | 'en'): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes < 60) return locale === 'zh' ? `${minutes} 分钟` : `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return locale === 'zh' ? `${hours} 小时` : `${hours}h`;
  const days = Math.round(hours / 24);
  return locale === 'zh' ? `${days} 天` : `${days}d`;
}

function fmtAmount(value: number, unit: string): string {
  return unit === 'percent' ? `${fmtNumber(value)}%` : `${fmtNumber(value)} ${unit}`;
}

function forecastMeta(forecast: QuotaForecast, locale: 'zh' | 'en'): string {
  if (locale === 'en') return `source=${forecast.source} · reset=${forecast.resetSemantics}`;
  const source = { adapter_snapshot: '适配器快照', manual: '手工快照', unknown: '未知' }[forecast.source];
  const resetSemantics = {
    fixed: '固定窗口',
    rolling: '滚动窗口',
    provider_reported_rolling_unverified: '供应商滚动语义待验证',
    unknown: '重置语义未知',
  }[forecast.resetSemantics];
  return `来源${source} · ${resetSemantics}`;
}

/** 统一 CLI/MCP 的预测文案；不生成任何消耗行动建议。 */
export function formatQuotaForecast(forecast: QuotaForecast, options: QuotaForecastFormatOptions = {}): string {
  const locale = options.locale ?? 'zh';
  const now = options.now ?? Date.now();
  const confidence = locale === 'zh'
    ? { high: '高', medium: '中', low: '低', none: '未知' }[forecast.confidence]
    : forecast.confidence;
  const fallback: Record<QuotaForecast['status'], string> = locale === 'zh'
    ? {
        ok: '',
        no_consumption: '',
        insufficient_data: '趋势不足（有效样本不够）',
        stale: '预测已暂停（快照过期）',
        disabled: '不适用',
        unknown: '数据不足，暂不预测',
        reset_required: '等待重置后的新快照',
      }
    : {
        ok: '',
        no_consumption: '',
        insufficient_data: 'insufficient trend data',
        stale: 'forecast paused (stale snapshot)',
        disabled: 'not applicable',
        unknown: 'unknown quota, no forecast',
        reset_required: 'waiting for a post-reset snapshot',
      };
  if (forecast.status !== 'ok' && forecast.status !== 'no_consumption') {
    return `${fallback[forecast.status]} · ${forecastMeta(forecast, locale)}`;
  }

  const parts: string[] = [];
  if (forecast.status === 'no_consumption') {
    parts.push(locale === 'zh' ? '近期未观察到消耗' : 'no recent consumption observed');
  } else if (forecast.ratePerHour != null) {
    parts.push(forecast.unit === 'percent'
      ? locale === 'zh'
        ? `${fmtNumber(forecast.ratePerHour)} 个百分点/小时`
        : `${fmtNumber(forecast.ratePerHour)} pp/h`
      : `${fmtNumber(forecast.ratePerHour)} ${forecast.unit}/${locale === 'zh' ? '小时' : 'h'}`);
  }

  if (forecast.estimatedExhaustionAt != null) {
    if (forecast.used != null && forecast.capacity != null && forecast.used >= forecast.capacity) {
      parts.push(locale === 'zh' ? '当前窗口已用尽' : 'quota exhausted');
    } else if (forecast.expectedToExhaustBeforeReset === false) {
      parts.push(locale === 'zh' ? '本次重置前预计不会用尽' : 'not expected to exhaust before reset');
    } else if (forecast.estimatedExhaustionAt <= now) {
      parts.push(locale === 'zh' ? '预计即将用尽' : 'exhaustion imminent');
    } else if (forecast.resetAt == null) {
      parts.push(locale === 'zh'
        ? `若不重置预计 ${fmtDuration(forecast.estimatedExhaustionAt - now, locale)}后用尽`
        : `would exhaust in ${fmtDuration(forecast.estimatedExhaustionAt - now, locale)} without a reset`);
    } else {
      parts.push(locale === 'zh'
        ? `预计 ${fmtDuration(forecast.estimatedExhaustionAt - now, locale)}后用尽`
        : `exhausts in ${fmtDuration(forecast.estimatedExhaustionAt - now, locale)}`);
    }
  }
  if (forecast.estimatedRemainingAtReset != null) {
    parts.push(locale === 'zh'
      ? `重置前预计剩余 ${fmtAmount(forecast.estimatedRemainingAtReset, forecast.unit)}`
      : `estimated remaining at reset ${fmtAmount(forecast.estimatedRemainingAtReset, forecast.unit)}`);
  }
  parts.push(locale === 'zh' ? `置信度${confidence}` : `confidence ${confidence}`);
  parts.push(forecastMeta(forecast, locale));
  return parts.join(' · ');
}
