import type { AppConfig } from './config.ts';
import { loadConfig } from './config.ts';
import type { Store } from './db.ts';
import { DbBusyError, SCHEDULER_WRITE_LANE_DEADLINE_MS } from './db.ts';
import { runHousekeeping } from './maintenance.ts';
import { getAdapter } from './adapters/index.ts';
import { withQuotaProxy } from './adapters/http.ts';
import type { AdapterContext, PlanConfig, QuotaWindow } from './types.ts';
import { AdapterError, AUTH_STATUS } from './types.ts';
import { redactSecrets } from './redact.ts';
import { annotateWindowsWithTier, getTier, isTierPricingEnabled, planWantsTierPricing, type TierState } from './tier.ts';
import { forecastHalfLife, forecastQuotaWindow, forecastWindowDuration } from './quota-forecast.ts';

/** plan 出站代理三层解析（INV-2015）：plan.extra.proxy → config.json 顶层
 * proxy → env PLANOFPPLAN_HTTP_PROXY；都不配=直连。代理值可能内嵌用户名
 * 密码，不得进入任何日志。 */
function resolvePlanProxy(plan: PlanConfig): string | null {
  const extra = plan.extra?.proxy;
  if (typeof extra === 'string' && extra.trim() !== '') return extra;
  try {
    const global = loadConfig().proxy;
    if (typeof global === 'string' && global.trim() !== '') return global;
  } catch {
    /* config 读取失败按直连 */
  }
  const env = process.env.PLANOFPPLAN_HTTP_PROXY;
  return typeof env === 'string' && env.trim() !== '' ? env : null;
}

/** 指数退避：1min 起步，封顶 30min */
function backoffSec(failures: number): number {
  return Math.min(30 * 60, 60 * 2 ** Math.min(failures - 1, 8));
}

/** auth 类失败的冷却封顶(INV-2012):凭据问题靠等待不会好转——用户修复后
 * 应尽快重试(而不是白等 32 分钟指数退避),持续损坏时 5 分钟一次的探测
 * 成本可忽略。auth 错误不带 429 hint,与「服务端明示恢复时间优先」不冲突。 */
const AUTH_COOLDOWN_CAP_SEC = 300;

/** 调度冷却取两者较大：常规失败退避 vs 服务端明示的恢复时间(+5~15s 抖动)。
 * sourcebot 实践:限流时听服务端的(x-ratelimit-reset),不要自己猜着撞墙。 */
function cooldownSec(failures: number, serverHintSec: number | undefined, errKind?: string): number {
  const base = backoffSec(failures);
  if (errKind === 'auth') return Math.min(base, AUTH_COOLDOWN_CAP_SEC);
  if (!serverHintSec || serverHintSec <= 0) return base;
  return Math.max(base, serverHintSec + 5 + Math.floor(Math.random() * 10));
}

function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  if (h < 24) return mm > 0 ? `${h} 小时 ${mm} 分` : `${h} 小时`;
  const d = Math.floor(h / 24);
  const hh = h % 24;
  return hh > 0 ? `${d} 天 ${hh} 小时` : `${d} 天`;
}

export function formatResetCountdown(resetAt: number | null, now: number): string | null {
  if (resetAt == null) return null;
  const diff = resetAt - now;
  if (diff <= 0) return '已重置';
  return `重置 ${formatDuration(diff)}后`;
}

/** 按窗口类型估算开始时间，用于时间进度参考线。 */
function estimateWindowStart(windowId: string, resetAt: number | null): number | null {
  if (resetAt == null) return null;
  const id = windowId.toLowerCase();
  if (id.includes('5h') || id.includes('session')) return resetAt - 5 * 3_600_000;
  if (id.includes('week')) return resetAt - 7 * 86_400_000;
  if (id.includes('month') || id.includes('credit') || id.includes('request')) return resetAt - 30 * 86_400_000;
  return null;
}

/** 闲置阈值：Claude Code 超过这个时长没用 fable 系模型，UI 显示醒目 badge。 */
export const FABLE_IDLE_THRESHOLD_MS = 24 * 60 * 60 * 1000; // TODO: 配置化

export function isFableIdle(plan: OverviewPlan, now: number): boolean {
  return plan.fableLastUsedAt == null
    || (now - plan.fableLastUsedAt) >= FABLE_IDLE_THRESHOLD_MS;
}

export type PlanStatus = 'ok' | 'stale' | 'error' | 'not_configured' | 'auth_error' | 'unavailable';

export interface OverviewPlan {
  slug: string;
  name: string;
  adapter: string;
  enabled: boolean;
  /** 隐藏(仅展示态):首页卡片与菜单栏下拉都不显示,轮询照常(INV-3307)。 */
  hidden: boolean;
  status: PlanStatus;
  authStatus: string;
  windows: QuotaWindow[];
  lastFetchedAt: number | null;
  lastAttemptAt: number | null;
  lastError: string | null;
  browser: string | null;
  browserSupported: boolean;
  /** 该 plan 是否配置了出站代理（INV-2015）。只报布尔，代理 URL 可能含
   * 密码，不回传给前端。 */
  proxyConfigured: boolean;
  /** 是否提供手动 API key/token 配置入口（adapter 能力，默认支持）。 */
  manualKey: boolean;
  credentialHint: string | null;
  /** 高峰/低谷注解：仅当 plan 启用 peakPricing 时存在；UI 用来渲染轻量 pill。 */
  tier?: TierState | null;
  /** 上次在本地 Claude Code 下使用 fable 系模型（claude-fable 前缀）的 epoch ms；null 表示从未用过。 */
  fableLastUsedAt: number | null;
  /** 限流冷却截止(epoch ms,来自 paused_until);null=不在冷却。UI 据此显示
   * 「冷却中」而非故障——限流是预期态不是错误(INV-460/466)。 */
  cooldownUntil: number | null;
}

export interface Overview {
  generatedAt: number;
  plans: OverviewPlan[];
}

export interface RefreshResult {
  ok: boolean;
  slug: string;
  windows?: QuotaWindow[];
  error?: string;
  auth?: boolean;
}

export interface OverviewOptions {
  /** alerts/status/handoff 等内部调用不需要预测，可显式跳过历史查询。 */
  includeForecast?: boolean;
}

interface ForecastHistoryCacheEntry {
  cachedAt: number;
  history: QuotaWindow[];
}

const forecastHistoryCache = new WeakMap<Store, Map<string, ForecastHistoryCacheEntry>>();

function recentForecastHistory(store: Store, plan: PlanConfig, window: QuotaWindow, now: number): QuotaWindow[] {
  const observedAt = window.fetchedAt ?? now;
  const key = [
    plan.slug,
    window.window,
    window.label ?? '',
    observedAt,
    window.resetAt ?? '',
    window.percentage ?? '',
    window.used ?? '',
    window.total ?? '',
  ].join('|');
  let cache = forecastHistoryCache.get(store);
  if (!cache) {
    cache = new Map();
    forecastHistoryCache.set(store, cache);
  }
  const cached = cache.get(key);
  if (cached && Math.abs(now - cached.cachedAt) <= 60_000) return cached.history;
  const history = store.recentHistory(plan.slug, window.window, window.label, observedAt - 35 * 86_400_000, 2_000);
  if (cache.size > 2_048) cache.clear();
  cache.set(key, { cachedAt: now, history });
  return history;
}

export function buildOverview(store: Store, configPlans: PlanConfig[], now: number, options: OverviewOptions = {}): Overview {
  // plans 以 db 为准（启动时已 sync；运行时启停/授权写这里）。
  // configPlans 同时是过滤器：/api/plans/:slug 只传单个 plan，不应返回全量列表。
  const dbPlans = store.listPlans();
  const wanted = new Set(configPlans.map((p) => p.slug));
  const bySlug = new Map(configPlans.map((p) => [p.slug, p]));
  const plans = dbPlans
    .filter((plan) => wanted.size === 0 || wanted.has(plan.slug))
    .map((plan) => {
      const cfg = bySlug.get(plan.slug) ?? plan;
      const effective: PlanConfig = {
        ...cfg,
        enabled: plan.enabled,
        credRef: plan.credRef,
        extra: plan.extra,
      };
      return buildPlanOverview(store, effective, now, options.includeForecast !== false);
    });
  const isConfigured = (p: OverviewPlan) => p.status !== 'not_configured' && p.status !== 'unavailable';
  const sortedPlans = [...plans].sort((a, b) => {
    const aConf = isConfigured(a) ? 0 : 1;
    const bConf = isConfigured(b) ? 0 : 1;
    return aConf - bConf;
  });
  return { generatedAt: now, plans: sortedPlans };
}

function buildPlanOverview(store: Store, plan: PlanConfig, now: number, includeForecast: boolean): OverviewPlan {
  const adapter = getAdapter(plan.adapter);
  const state = store.getState(plan.slug);
  // A successful provider poll is one snapshot batch. Do not merge a new
  // weekly-only Codex response with an older 5H row from a previous schema.
  // 多源独立 adapter（kimi：周/5H/月来自三个独立请求）声明 stickyWindows，
  // 单源失败时缺失窗口跨批沿用最近成功快照，否则 UI 整根消失（INV-1242）。
  const windows = adapter?.stickyWindows
    ? store.latestStickyByPlan(plan.slug)
    : store.latestByPlan(plan.slug, true);

  let status: PlanStatus;
  let authStatus = state?.auth_status ?? AUTH_STATUS.UNKNOWN;

  if (!adapter) {
    status = 'unavailable';
  } else if (state?.auth_status === AUTH_STATUS.INVALID) {
    status = 'auth_error';
  } else if (
    state?.auth_status === AUTH_STATUS.MISSING
    && (state.last_attempt_at ?? 0) > (state.last_success_at ?? 0)
  ) {
    status = state.last_success_at == null ? 'not_configured' : 'stale';
  } else if (windows.length === 0) {
    // 从未成功抓取
    if (!state || state.last_error === null) {
      status = 'not_configured';
      if (authStatus === AUTH_STATUS.UNKNOWN) authStatus = AUTH_STATUS.MISSING;
    } else {
      status = 'error';
    }
  } else if ((state?.consecutive_failures ?? 0) > 0 && (state?.last_attempt_at ?? 0) > (state?.last_success_at ?? 0)) {
    status = state?.last_success_at == null ? 'error' : 'stale';
  } else {
    status = 'ok';
  }

  // An auth failure invalidates the credential, so cached quota values must
  // not be presented as current usage. They remain available through history.
  const visibleWindows = status === 'auth_error' ? [] : windows;

  // 为每个窗口估算 startedAt，供前端渲染时间进度参考线（WTD/MTD）。
  // provider 未返回时按窗口类型近似：5h→-5h，week→-7d，month/credits→-30d。
  // 若窗口已到达或超过 resetAt（已恢复），历史额度已失效，动态重置为 0%（防轮询间隔内旧额度倒挂）。
  const withStart = visibleWindows.map((window) => {
    const isReset = window.resetAt != null && window.resetAt <= now;
    const normalized: QuotaWindow = {
      ...window,
      percentage: isReset && window.percentage != null ? 0 : window.percentage,
      used: isReset && window.used != null ? 0 : window.used,
      startedAt: window.startedAt ?? estimateWindowStart(window.window, window.resetAt),
    };
    if (!includeForecast) return normalized;
    const history = recentForecastHistory(store, plan, window, now);
    return {
      ...normalized,
      forecast: forecastQuotaWindow(normalized, history, now, {
        halfLifeMs: forecastHalfLife(window.window),
        windowDurationMs: forecastWindowDuration(window.window),
        source: 'adapter_snapshot',
        resetSemantics: plan.adapter === 'factory' ? 'provider_reported_rolling_unverified' : 'unknown',
      }),
    };
  });

  // 高峰/低谷注解：仅在「全局开关 + per-plan 开关」都打开时打。
  // tier 是「当前时间」的属性，db 不持久化，每次 buildOverview 重算。
  const tierEnabled = isTierPricingEnabled() && planWantsTierPricing(plan.extra, plan.adapter);
  const tier = tierEnabled ? getTier(plan.adapter, now) : null;
  const annotated = tierEnabled
    ? annotateWindowsWithTier(plan.adapter, withStart, now)
    : withStart;

  return {
    slug: plan.slug,
    name: plan.name,
    adapter: plan.adapter,
    enabled: plan.enabled,
    hidden: plan.hidden === true,
    status,
    authStatus,
    windows: annotated,
    lastFetchedAt: state?.last_success_at ?? null,
    lastAttemptAt: state?.last_attempt_at ?? null,
    lastError: state?.last_error ?? null,
    browser: plan.extra.browser ?? null,
    browserSupported: plan.adapter === 'kimi' || plan.adapter === 'factory',
    proxyConfigured: typeof plan.extra.proxy === 'string' && plan.extra.proxy.trim() !== '',
    manualKey: adapter != null && adapter.manualKey !== false,
    credentialHint: adapter?.credentialHint ?? null,
    tier,
    // 前缀匹配：模型会随版本演进（claude-fable-5 → claude-fable-5-1 …），精确匹配会让空闲判定误报
    fableLastUsedAt: plan.adapter === 'claude' ? store.lastModelUsed('claude', 'claude-fable') : null,
    cooldownUntil: state?.paused_until != null && state.paused_until > now ? state.paused_until : null,
  };
}

/** housekeeping 首轮延迟:启动后 3s 错开 daemon 的监听与首批子进程的派生。 */
export const HOUSEKEEPING_INITIAL_DELAY_MS = 3_000;
/** housekeeping 轮次间隔:日增 ~2 万行快照,6h 一裁压小单次删除量(INV-1329)。 */
export const HOUSEKEEPING_INTERVAL_MS = 6 * 3_600_000;

/** 抓取成功但等不到写锁(INV-2076):读数没落库,如实报失败而不是让页面拿旧窗口充新。 */
export const DB_BUSY_MESSAGE = '数据库写锁被扫描子进程占用,本轮读数未落库';

export interface SchedulerOptions {
  /** housekeeping 首轮延迟(测试注入);缺省 HOUSEKEEPING_INITIAL_DELAY_MS。 */
  housekeepingDelayMs?: number;
  /** 落库等锁期限(测试注入);缺省 SCHEDULER_WRITE_LANE_DEADLINE_MS。 */
  writeLaneDeadlineMs?: number;
}

export class Scheduler {
  private timers = new Map<string, ReturnType<typeof setInterval>>();
  private resetTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 首轮抓取的一次性定时器(启动错峰 / 运行时启用);停用时要能撤掉。 */
  private initialTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * housekeeping 的执行体(INV-2076)。daemon 注入「派生 `planofplan db maintain` 子进程」:
   * 批量 DELETE 与 FTS 合并是秒级写,不能落在主线程的事件循环上。没注入时(测试 / 非
   * daemon 调用方)退回在本进程的写通道里跑。
   */
  private maintenanceRunner: (() => Promise<void>) | null = null;
  private maintenanceRunning = false;

  constructor(
    private store: Store,
    private cfg: AppConfig,
    private options: SchedulerOptions = {},
  ) {}

  /** 注入 housekeeping 的执行体(daemon 用:子进程);传 null 恢复在本进程执行。 */
  setMaintenanceRunner(runner: (() => Promise<void>) | null): void {
    this.maintenanceRunner = runner;
  }

  start(): void {
    const plans = this.store.listPlans();
    // 启动轮询错峰:全部 plan 立即齐射会在 daemon 重启/升级时对各家
    // API 形成瞬时并发打点(限流敏感的端点直接 429),按 500ms/plan 拉开
    plans.forEach((plan, index) => {
      if (plan.enabled) this.startPlan(plan, index * 500);
    });
    this.startHousekeeping();
  }

  /**
   * plan 的启停在运行时变化后同步定时器(INV-3292):以库为准,停用或已删除的
   * plan 立即撤掉全部定时器,启用的按启动同款拉起(首轮立即抓取)。调用方先落库。
   */
  syncPlanEnabled(slug: string): void {
    this.stopPlan(slug);
    const plan = this.store.getPlan(slug);
    if (plan?.enabled) this.startPlan(plan, 0);
  }

  /** 拉起一个 plan 的轮询:错峰首轮抓取 + 周期轮询 + 重置时刻预约。 */
  private startPlan(plan: PlanConfig, initialDelayMs: number): void {
    if (!getAdapter(plan.adapter)) return;
    const intervalSec = plan.pollIntervalSec > 0 ? plan.pollIntervalSec : 60;
    this.initialTimers.set(plan.slug, setTimeout(() => {
      this.initialTimers.delete(plan.slug);
      void this.safeRefresh(plan.slug);
    }, initialDelayMs));
    this.timers.set(plan.slug, setInterval(() => {
      void this.maybePoll(plan.slug);
    }, intervalSec * 1000));

    // 若库中已有未来重置时间，预约重置时刻抓取
    const windows = this.store.latestByPlan(plan.slug, true);
    this.scheduleNextResetPoll(plan.slug, windows);
  }

  private stopPlan(slug: string): void {
    clearInterval(this.timers.get(slug));
    this.timers.delete(slug);
    clearTimeout(this.resetTimers.get(slug));
    this.resetTimers.delete(slug);
    clearTimeout(this.initialTimers.get(slug));
    this.initialTimers.delete(slug);
  }

  /** 每日家务:过期配额快照清理 + FTS 死段合并。启动即跑一次(错峰 3s),
   *  之后 6h 一轮(日增 ~2 万行,6h 一裁压小单次删除量、缩短写锁窗口,
   *  INV-1329);任何失败只记日志,绝不拖垮调度器。
   *  daemon 下由注入的 runner 派生子进程执行——这两步是秒级写,放在主线程上
   *  会把事件循环按住,写锁被扫描子进程占着时还要先同步等锁(INV-2076)。 */
  private startHousekeeping(): void {
    const run = async (): Promise<void> => {
      if (this.maintenanceRunning) return;
      this.maintenanceRunning = true;
      try {
        if (this.maintenanceRunner) {
          await this.maintenanceRunner();
        } else {
          await this.store.writeLane(() => {
            const result = runHousekeeping(this.store);
            if (result.pruned > 0) console.log(`[housekeeping] pruned ${result.pruned} snapshots older than ${result.retentionDays}d`);
          }, { deadlineMs: SCHEDULER_WRITE_LANE_DEADLINE_MS });
        }
      } catch (error) {
        console.error('[housekeeping] failed:', error instanceof Error ? error.message : error);
      } finally {
        this.maintenanceRunning = false;
      }
    };
    this.initialTimers.set('__housekeeping__', setTimeout(() => {
      this.initialTimers.delete('__housekeeping__');
      void run();
    }, this.options.housekeepingDelayMs ?? HOUSEKEEPING_INITIAL_DELAY_MS));
    this.timers.set('__housekeeping__', setInterval(() => { void run(); }, HOUSEKEEPING_INTERVAL_MS));
  }

  /** 调度器的落库一律走这里(INV-2076):写锁被扫描子进程占着时异步等,不占事件循环;
   *  等到期限仍拿不到返回 false——本轮读数丢弃,下一轮轮询再写,不让 daemon 崩。 */
  private async persist(work: () => void): Promise<boolean> {
    try {
      await this.store.writeLane(work, { deadlineMs: this.options.writeLaneDeadlineMs ?? SCHEDULER_WRITE_LANE_DEADLINE_MS });
      return true;
    } catch (error) {
      if (error instanceof DbBusyError) {
        console.error(`[scheduler] write lock busy, skipped a persist (${error.waitedMs}ms)`);
        return false;
      }
      throw error;
    }
  }

  /** 调度器入口必须吞错:refreshPlan 的未捕获拒绝(SQLITE_BUSY 等)会把整个 daemon 带崩。 */
  private async safeRefresh(slug: string): Promise<void> {
    try {
      await this.refreshPlan(slug);
    } catch {
      /* 记录在 plan state 里,不冒泡 */
    }
  }

  stop(): void {
    for (const t of this.timers.values()) clearInterval(t);
    this.timers.clear();
    for (const t of this.resetTimers.values()) clearTimeout(t);
    this.resetTimers.clear();
    for (const t of this.initialTimers.values()) clearTimeout(t);
    this.initialTimers.clear();
  }

  private scheduleNextResetPoll(slug: string, windows: QuotaWindow[]): void {
    const existing = this.resetTimers.get(slug);
    if (existing) {
      clearTimeout(existing);
      this.resetTimers.delete(slug);
    }
    const now = Date.now();
    const futureResets = windows
      .map((w) => w.resetAt)
      .filter((t): t is number => t != null && t > now);
    if (futureResets.length === 0) return;
    const nextReset = Math.min(...futureResets);
    // 窗口重置时刻后延 2 秒抓取，确保 provider 端已完成额度翻转
    const delayMs = Math.max(1000, nextReset - now + 2000);
    // 超过 24 小时的重置时间不必常驻 setTimeout（由常规周期轮询接管）
    if (delayMs > 24 * 3600 * 1000) return;
    const t = setTimeout(() => {
      this.resetTimers.delete(slug);
      void this.maybePoll(slug);
    }, delayMs);
    this.resetTimers.set(slug, t);
  }

  private async maybePoll(slug: string): Promise<void> {
    const state = this.store.getState(slug);
    if (state?.paused_until != null && state.paused_until > Date.now()) return; // 退避中
    // 停用瞬间在途的刷新完成后仍会重新预约重置抓取:已停用或已删除的 plan 不再自动抓取
    if (!this.store.getPlan(slug)?.enabled) return;
    await this.safeRefresh(slug);
  }

  async refreshPlan(slug: string): Promise<RefreshResult> {
    const plan = this.store.getPlan(slug) ?? this.cfg.plans.find((p) => p.slug === slug);
    if (!plan) return { ok: false, slug, error: `未知 plan: ${slug}` };
    const now = Date.now();

    const adapter = getAdapter(plan.adapter);
    if (!adapter) {
      await this.persist(() => {
        this.store.setState(slug, {
          last_attempt_at: now,
          last_error: `adapter 未接入: ${plan.adapter}`,
        });
      });
      return { ok: false, slug, error: `adapter 未接入: ${plan.adapter}` };
    }

    const ctx: AdapterContext = {
      plan,
      now: () => Date.now(),
      // adapter 日志单一漏斗:落盘前脱敏(token/key/cookie 值不进 serve.log)
      log: (msg) => console.log(`[${plan.slug}] ${redactSecrets(msg)}`),
    };

    await this.persist(() => this.store.setState(slug, { last_attempt_at: now }));
    // 该 plan 的全部出站请求（凭据探测 + 抓取）进入同一代理上下文
    const planProxy = resolvePlanProxy(plan);
    const cred = await withQuotaProxy(planProxy, () => adapter.detectCredentials(ctx));

    if (!cred) {
      const message =
        adapter.credentialHint ??
        `缺少凭据：请设置对应 API Key，或运行 planofplan auth set ${slug} --key <key>`;
      await this.persist(() => {
        this.store.setState(slug, {
          auth_status: AUTH_STATUS.MISSING,
          last_error: message,
        });
      });
      return { ok: false, slug, error: message };
    }

    try {
      const windows = await withQuotaProxy(planProxy, () => adapter.fetchUsage(ctx, cred));
      // 读数与状态一起落库(通道里是一个事务):抓取成功但写不进去时如实报失败,
      // 否则页面会把库里的旧窗口当成刚刷新的结果。
      const persisted = await this.persist(() => {
        const fetchedAt = Date.now();
        this.store.insertWindows(slug, windows, fetchedAt);
        this.store.setState(slug, {
          last_success_at: fetchedAt,
          last_error: null,
          consecutive_failures: 0,
          paused_until: null,
          auth_status: cred.source === 'manual' ? AUTH_STATUS.MANUAL : AUTH_STATUS.AUTO,
        });
      });
      if (!persisted) return { ok: false, slug, error: DB_BUSY_MESSAGE };
      this.scheduleNextResetPoll(slug, windows);
      return { ok: true, slug, windows };
    } catch (e) {
      const err = e instanceof AdapterError ? e : new AdapterError('unknown', String(e instanceof Error ? e.message : e));
      const state = this.store.getState(slug);
      const failures = (state?.consecutive_failures ?? 0) + 1;
      await this.persist(() => {
        this.store.setState(slug, {
          consecutive_failures: failures,
          last_error: err.message,
          paused_until: Date.now() + cooldownSec(failures, err.retryAfterSec, err.kind) * 1000,
          // 仅适配器显式判定的 auth 错误（401/未登录）才作废凭据。unknown 多为
          // 本地基础设施抖动——如索引大事务期间落库撞上 SQLITE_BUSY——误置
          // INVALID 会让卡片显示「凭据失效」并清空窗口（INV-1255）。保持原状态，
          // 由 consecutive_failures → stale 路径呈现旧数据与时间戳。
          auth_status: err.kind === 'auth' ? AUTH_STATUS.INVALID : state?.auth_status ?? AUTH_STATUS.UNKNOWN,
        });
      });
      return { ok: false, slug, error: err.message, auth: err.kind === 'auth' };
    }
  }
}

export { formatDuration };
