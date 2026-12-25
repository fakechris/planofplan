/**
 * 配额历史（INV-3564）：把 snapshots 的时序按桶聚合成折线数据。
 *
 * - 逐窗口一条聚合 SQL（Store.quotaHistorySeriesForWindow），不把原始行取进 JS。
 *   bun:sqlite 是同步的：7 天范围全 plan 约 100ms；90 天范围要把行从表里读出来，单个
 *   10 万行级的窗口要几百毫秒，所以每查完一个窗口就让出事件循环，不长时间占住 SSE 与其它请求。
 * - 只统计 percentage 非空的快照；桶按绝对时间对齐，同一桶在不同请求里装同样的样本。
 * - 失败的轮询不写占位行，机器休眠、plan 停用同样只留下空洞，所以空洞不是 0：
 *   每个序列带一个 gapMs，相邻两点间隔超过它就应断线而不是插值。
 */
import type { Store } from './db.ts';
import type { PlanConfig, QuotaHistorySeries } from './types.ts';

/** 单序列点数上限：自动选桶时让范围内的桶数不超过它（首尾两个桶都可能被范围截断，所以按减一算）。 */
export const QUOTA_HISTORY_MAX_POINTS = 360;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 3_600_000;
const DEFAULT_DAYS = 7;

/** 自动选桶的档位（分钟）；最大一档同时是 bucket 参数的上限。 */
const BUCKET_STEPS_MINUTES = [1, 5, 15, 30, 60, 120, 180, 360, 720, 1440];
const MAX_BUCKET_MINUTES = BUCKET_STEPS_MINUTES.at(-1)!;

/** 选最小的档位，使范围内的桶数不超过 QUOTA_HISTORY_MAX_POINTS。 */
export function pickHistoryBucketMs(rangeMs: number): number {
  const step = BUCKET_STEPS_MINUTES.find((minutes) => rangeMs / (minutes * MINUTE_MS) <= QUOTA_HISTORY_MAX_POINTS - 1);
  return (step ?? MAX_BUCKET_MINUTES) * MINUTE_MS;
}

/**
 * 解析 `bucket`（分钟）：缺省按范围自动选档；非数字或不足 1 分钟返回 null（调用方回 400）；
 * 超过一天没有意义，钳到一天。
 */
export function parseQuotaHistoryBucketMs(raw: string | undefined, rangeMs: number): number | null {
  if (raw == null || raw.trim() === '') return pickHistoryBucketMs(rangeMs);
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 1) return null;
  return Math.min(MAX_BUCKET_MINUTES, Math.floor(minutes)) * MINUTE_MS;
}

/**
 * 解析 `days`：缺省或非法值（非数字、≤ 0）回落默认，而不是悄悄变成最贵的 90 天；
 * 超过快照保留期没有数据可看，钳到保留期。
 */
export function parseQuotaHistoryDays(raw: string | undefined, maxDays: number): number {
  const parsed = Number(raw);
  if (raw == null || raw.trim() === '' || !Number.isFinite(parsed) || parsed <= 0) return DEFAULT_DAYS;
  return Math.min(maxDays, Math.max(1, Math.floor(parsed)));
}

export { MINUTE_MS, DAY_MS };

/**
 * 数据空洞阈值。桶比采样密时（每桶 ≥ 2 个样本）空一个桶就是真断档，由 1.5 × bucket 把关；
 * 桶比采样疏时（如 15 分钟轮询的 claude 配 5 分钟桶）正常就会隔着空桶，改由 2.5 × 轮询间隔把关。
 */
export function historyGapMs(bucketMs: number, pollIntervalMs: number): number {
  return Math.max(1.5 * bucketMs, 2.5 * pollIntervalMs);
}

export interface QuotaHistoryRequest {
  since: number;
  until: number;
  bucketMs: number;
  /** 精确匹配的窗口名；null = 全部窗口。 */
  windows: string[] | null;
}

export async function buildQuotaHistory(
  store: Store,
  plans: PlanConfig[],
  req: QuotaHistoryRequest,
): Promise<QuotaHistorySeries[]> {
  const series: QuotaHistorySeries[] = [];
  let first = true;
  for (const plan of plans) {
    const gapMs = historyGapMs(req.bucketMs, plan.pollIntervalSec * 1000);
    for (const window of store.snapshotWindows(plan.slug)) {
      if (req.windows && !req.windows.includes(window)) continue;
      // 让出事件循环：下一条聚合 SQL 之前先处理积压的请求与 SSE
      if (!first) await new Promise<void>((resolve) => setTimeout(resolve, 0));
      first = false;
      for (const item of store.quotaHistorySeriesForWindow(plan.slug, window, req.since, req.until, req.bucketMs)) {
        series.push({ ...item, gapMs });
      }
    }
  }
  return series;
}
