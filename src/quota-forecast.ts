import type {
  QuotaForecast,
  QuotaForecastConfidence,
  QuotaForecastSource,
  QuotaForecastStatus,
  QuotaResetSemantics,
  QuotaWindow,
} from './types.ts';

const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAY = 86_400_000;

const DEFAULT_HALF_LIFE_MS = 2 * HOUR;
const DEFAULT_MIN_SAMPLES = 3;
const DEFAULT_MIN_COVERAGE_MS = 15 * MINUTE;
const DEFAULT_STALE_AFTER_MS = 15 * MINUTE;
const DEFAULT_MAX_LOOKBACK_MS = 35 * DAY;
const RESET_JITTER_MS = 5 * MINUTE;

export interface QuotaForecastOptions {
  halfLifeMs?: number;
  minSamples?: number;
  minCoverageMs?: number;
  staleAfterMs?: number;
  maxLookbackMs?: number;
  windowDurationMs?: number | null;
  source?: QuotaForecastSource;
  resetSemantics?: QuotaResetSemantics;
}

interface Measurement {
  value: number;
  capacity: number;
  unit: string;
}

interface Sample {
  window: QuotaWindow;
  measurement: Measurement;
  fetchedAt: number;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function measure(window: QuotaWindow): Measurement | null {
  if (finite(window.percentage)) {
    return {
      value: Math.max(0, Math.min(100, window.percentage)),
      capacity: 100,
      unit: 'percent',
    };
  }
  if (finite(window.used) && finite(window.total) && window.total > 0) {
    const unit = window.unit?.trim();
    if (!unit || unit.toLowerCase() === 'unknown') return null;
    return {
      value: Math.max(0, window.used),
      capacity: window.total,
      unit,
    };
  }
  return null;
}

function emptyForecast(
  status: QuotaForecastStatus,
  reason: string,
  current: QuotaWindow,
  measurement: Measurement | null,
  observedAt: number,
  source: QuotaForecastSource = 'adapter_snapshot',
  resetSemantics: QuotaResetSemantics = 'unknown',
): QuotaForecast {
  return {
    status,
    confidence: 'none',
    observedAt,
    resetAt: finite(current.resetAt) ? current.resetAt : null,
    unit: measurement?.unit ?? current.unit ?? 'unknown',
    used: measurement?.value ?? null,
    capacity: measurement?.capacity ?? null,
    ratePerHour: null,
    estimatedExhaustionAt: null,
    estimatedUsedAtReset: null,
    estimatedRemainingAtReset: null,
    expectedToExhaustBeforeReset: null,
    source,
    resetSemantics,
    sampleCount: 0,
    coverageMs: 0,
    reason,
  };
}

function normalizeSamples(
  current: QuotaWindow,
  history: readonly QuotaWindow[],
  currentMeasurement: Measurement,
  observedAt: number,
  maxLookbackMs: number,
): Sample[] {
  const byTime = new Map<number, Sample>();
  for (const window of history) {
    const fetchedAt = window.fetchedAt;
    if (!finite(fetchedAt) || fetchedAt > observedAt || fetchedAt < observedAt - maxLookbackMs) continue;
    const measurement = measure(window);
    if (!measurement || measurement.unit !== currentMeasurement.unit) continue;
    byTime.set(fetchedAt, { window, measurement, fetchedAt });
  }
  // 当前快照优先于同时间的历史行，也兼容调用方只传“不含当前行”的历史。
  byTime.set(observedAt, { window: current, measurement: currentMeasurement, fetchedAt: observedAt });
  return [...byTime.values()].sort((a, b) => a.fetchedAt - b.fetchedAt);
}

/** 只保留当前周期；遇到重置边界或原因不明的用量下降时保守截断。 */
function currentEpoch(samples: Sample[], currentResetAt: number | null): Sample[] {
  if (samples.length === 0) return [];
  const epoch = [samples.at(-1)!];
  for (let index = samples.length - 2; index >= 0; index -= 1) {
    const older = samples[index]!;
    const newer = samples[index + 1]!;
    const capacity = newer.measurement.capacity;
    const dropTolerance = Math.max(1e-9, capacity * 0.001);
    if (older.measurement.value - newer.measurement.value > dropTolerance) break;

    const olderReset = older.window.resetAt;
    const newerReset = newer.window.resetAt;
    const crossedBoundary = finite(olderReset)
      && olderReset <= newer.fetchedAt
      && (!finite(newerReset) || Math.abs(newerReset - olderReset) > RESET_JITTER_MS);
    if (crossedBoundary) break;

    // 原生单位的绝对容量在同一周期内不应静默变化；百分比序列不受此限制。
    if (older.measurement.unit !== 'percent') {
      const capacityDrift = Math.abs(older.measurement.capacity - newer.measurement.capacity) / capacity;
      if (capacityDrift > 0.01) break;
    }
    epoch.unshift(older);
  }
  // reset 未知时仍可用显式 reset 边界辅助切分。
  if (currentResetAt == null && epoch.length > 1) {
    const latestReset = epoch.at(-1)!.window.resetAt;
    if (finite(latestReset) && latestReset <= epoch.at(-1)!.fetchedAt) return [epoch.at(-1)!];
  }
  return epoch;
}

function estimateRate(epoch: Sample[], halfLifeMs: number): {
  rate: number;
  intervalRates: number[];
  maxGapMs: number;
} {
  const intervalRates: number[] = [];
  let rate: number | null = null;
  let maxGapMs = 0;
  for (let index = 1; index < epoch.length; index += 1) {
    const previous = epoch[index - 1]!;
    const current = epoch[index]!;
    const elapsed = current.fetchedAt - previous.fetchedAt;
    if (elapsed <= 0) continue;
    const delta = Math.max(0, current.measurement.value - previous.measurement.value);
    const intervalRate = delta / (elapsed / HOUR);
    intervalRates.push(intervalRate);
    maxGapMs = Math.max(maxGapMs, elapsed);
    if (rate == null) {
      rate = intervalRate;
      continue;
    }
    const alpha = 2 ** (-elapsed / halfLifeMs);
    rate = alpha * rate + (1 - alpha) * intervalRate;
  }
  return { rate: rate ?? 0, intervalRates, maxGapMs };
}

function confidenceFor(
  epoch: Sample[],
  intervalRates: number[],
  maxGapMs: number,
  resetAt: number | null,
  halfLifeMs: number,
  windowDurationMs: number | null,
): QuotaForecastConfidence {
  if (epoch.length < 5 || resetAt == null) return 'low';
  const mean = intervalRates.reduce((sum, value) => sum + value, 0) / Math.max(1, intervalRates.length);
  const spread = Math.max(...intervalRates) - Math.min(...intervalRates);
  const stable = spread <= Math.max(0.1, mean * 0.5);
  const coverageMs = epoch.at(-1)!.fetchedAt - epoch[0]!.fetchedAt;
  const highCoverage = windowDurationMs != null && windowDurationMs > 0
    ? Math.max(2 * HOUR, windowDurationMs * 0.2)
    : 2 * HOUR;
  const mediumCoverage = windowDurationMs != null && windowDurationMs > 0
    ? Math.max(30 * MINUTE, windowDurationMs * 0.05)
    : 30 * MINUTE;
  if (epoch.length >= 10 && coverageMs >= highCoverage && stable && maxGapMs <= 3 * halfLifeMs) return 'high';
  if (epoch.length >= 5 && coverageMs >= mediumCoverage && maxGapMs <= 6 * halfLifeMs) return 'medium';
  return 'low';
}

/**
 * 从同一额度窗口的历史快照计算点估计。纯函数，不读数据库、不请求供应商。
 * 预测描述“按最近速度继续”的结果，不包含加速、降速或切换模型建议。
 */
export function forecastQuotaWindow(
  current: QuotaWindow,
  history: readonly QuotaWindow[],
  now: number,
  options: QuotaForecastOptions = {},
): QuotaForecast {
  const observedAt = current.fetchedAt ?? now;
  const source = options.source ?? 'adapter_snapshot';
  const resetSemantics = options.resetSemantics ?? 'unknown';
  if (!finite(observedAt) || observedAt > now + 5 * MINUTE) {
    return emptyForecast('stale', '快照时间无效或晚于当前时间', current, measure(current), now, source, resetSemantics);
  }
  if (/不适用|disabled/i.test(current.note ?? '')) {
    return emptyForecast('disabled', '该窗口当前不适用', current, measure(current), observedAt, source, resetSemantics);
  }
  if (/已结束|等待新快照/.test(current.note ?? '')) {
    return emptyForecast('reset_required', '窗口已结束，等待新快照', current, measure(current), observedAt, source, resetSemantics);
  }
  if (/无活动窗口/.test(current.note ?? '')) {
    return emptyForecast('unknown', '当前无活动窗口，等待首次使用', current, measure(current), observedAt, source, resetSemantics);
  }

  const balanceOnly = current.percentage == null
    && current.resetAt == null
    && finite(current.used)
    && finite(current.total)
    && Math.abs(current.used - current.total) < 1e-9;
  if (balanceOnly) {
    return emptyForecast('unknown', '纯余额窗口没有可预测的重置周期', current, null, observedAt, source, resetSemantics);
  }

  const currentMeasurement = measure(current);
  if (!currentMeasurement) {
    return emptyForecast('unknown', '已用额度、总容量或百分比未知', current, null, observedAt, source, resetSemantics);
  }

  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  if (now - observedAt > staleAfterMs) {
    return emptyForecast('stale', '快照已过期，等待重新抓取', current, currentMeasurement, observedAt, source, resetSemantics);
  }

  const resetAt = finite(current.resetAt) ? current.resetAt : null;
  if (resetAt != null && resetAt <= now) {
    return emptyForecast('reset_required', '窗口已到重置时间，等待新快照', current, currentMeasurement, observedAt, source, resetSemantics);
  }

  const halfLifeMs = options.halfLifeMs ?? DEFAULT_HALF_LIFE_MS;
  const samples = normalizeSamples(
    current,
    history,
    currentMeasurement,
    observedAt,
    options.maxLookbackMs ?? DEFAULT_MAX_LOOKBACK_MS,
  );
  const epoch = currentEpoch(samples, resetAt);
  const coverageMs = epoch.length > 1 ? epoch.at(-1)!.fetchedAt - epoch[0]!.fetchedAt : 0;
  const minSamples = options.minSamples ?? DEFAULT_MIN_SAMPLES;
  const minCoverageMs = options.minCoverageMs ?? DEFAULT_MIN_COVERAGE_MS;
  if (epoch.length < minSamples || coverageMs < minCoverageMs) {
    return {
      ...emptyForecast('insufficient_data', '有效样本不足，暂不预测', current, currentMeasurement, observedAt, source, resetSemantics),
      sampleCount: epoch.length,
      coverageMs,
    };
  }

  const { rate, intervalRates, maxGapMs } = estimateRate(epoch, halfLifeMs);
  const elapsedSinceObserved = Math.max(0, now - observedAt) / HOUR;
  const projectedCurrentUsed = Math.min(
    currentMeasurement.capacity,
    currentMeasurement.value + rate * elapsedSinceObserved,
  );
  const remainingNow = Math.max(0, currentMeasurement.capacity - projectedCurrentUsed);
  const estimatedExhaustionAt = rate > 0
    ? now + (remainingNow / rate) * HOUR
    : remainingNow === 0 ? now : null;
  const hoursToReset = resetAt == null ? null : (resetAt - now) / HOUR;
  const estimatedUsedAtReset = hoursToReset == null ? null : projectedCurrentUsed + rate * hoursToReset;
  const estimatedRemainingAtReset = estimatedUsedAtReset == null
    ? null
    : Math.max(0, currentMeasurement.capacity - estimatedUsedAtReset);
  const expectedToExhaustBeforeReset = resetAt == null
    ? null
    : estimatedExhaustionAt != null && estimatedExhaustionAt < resetAt;
  const noConsumption = intervalRates.every((value) => value === 0);
  const confidence = noConsumption
    ? 'low'
    : confidenceFor(epoch, intervalRates, maxGapMs, resetAt, halfLifeMs, options.windowDurationMs ?? null);

  return {
    status: noConsumption ? 'no_consumption' : 'ok',
    confidence,
    observedAt,
    resetAt,
    unit: currentMeasurement.unit,
    used: currentMeasurement.value,
    capacity: currentMeasurement.capacity,
    ratePerHour: rate,
    estimatedExhaustionAt,
    estimatedUsedAtReset,
    estimatedRemainingAtReset,
    expectedToExhaustBeforeReset,
    source,
    resetSemantics,
    sampleCount: epoch.length,
    coverageMs,
    reason: remainingNow === 0
      ? '当前窗口已用尽'
      : noConsumption
        ? `最近 ${epoch.length} 个样本未观察到消耗`
        : `按最近 ${epoch.length} 个样本的消耗速度推算`,
  };
}

/** 不同窗口使用不同的近期半衰期；未知窗口退回保守的 2 小时。 */
export function forecastHalfLife(windowId: string): number {
  const id = windowId.toLowerCase();
  if (id.includes('5h') || id.includes('session')) return 50 * MINUTE;
  if (id.includes('week')) return 28 * HOUR;
  if (id.includes('month') || id.includes('credit') || id.includes('request')) return 5 * DAY;
  return DEFAULT_HALF_LIFE_MS;
}

/** 仅用于置信度覆盖比例；未知窗口不假设固定时长。 */
export function forecastWindowDuration(windowId: string): number | null {
  const id = windowId.toLowerCase();
  if (id.includes('5h') || id.includes('session')) return 5 * HOUR;
  if (id.includes('week')) return 7 * DAY;
  if (id.includes('month') || id.includes('credit') || id.includes('request')) return 30 * DAY;
  return null;
}
