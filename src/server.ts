import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { bearerMatches } from './bind.ts';
import { streamSSE, type SSEStreamingApi } from 'hono/streaming';
import { dirname, resolve, isAbsolute } from 'node:path';
import { existsSync } from 'node:fs';
import type { AppConfig } from './config.ts';
import type { Store } from './db.ts';
import type { Scheduler } from './core.ts';
import { buildOverview } from './core.ts';
import { registeredAdapters } from './adapters/index.ts';
import { writeCredential, deleteCredential, readAllCredentialIds } from './auth.ts';
import { acceptKimiBrowserCookies, refreshKimiBrowserSession } from './adapters/kimi.ts';
import { KIMI_BROWSER, KIMI_BROWSERS, type KimiBrowser } from './browser-cookies.ts';
import { acceptFactoryBrowserCookies } from './factory-session.ts';
import { spawnSync } from 'node:child_process';
import { getBuildInfo } from './build-info.ts';
import { buildUsageReport } from './usage.ts';
import { buildSessionList, searchSessions } from './sessions.ts';
import { pickRequirement } from './motivation.ts';
import { groupCanonicalProjects, nameOfUrl, sessionProjectNames, type CanonicalProjectGroup } from './repos.ts';
import { buildHandoffPackage, deliverHandoff, handoffProviders } from './handoff.ts';
import { knowledgeSourceClassOf } from './knowledge-import.ts';
import { AGENT_MEMORY_NOTICE, isAgentMemoryVisible, memoryProvenance, searchAgentMemories } from './agent-memory.ts';
import { LLM_PROVIDERS, llmKeyFor, llmProviderStatus, synthesizeHandoffSummary, withSummary } from './llm.ts';
import { loadConfig, saveAlertsConfig, saveLlmConfig, savePlansConfig } from './config.ts';
import type { PlanConfig, Project, ProjectAgentStat, ProjectListItem, RequirementRecord } from './types.ts';
import { KNOWLEDGE_SOURCE_CLASSES } from './types.ts';
import { readTranscript } from './transcript.ts';
import { launchResume } from './resume.ts';
import { getStartupSettings, setLaunchOnStartup } from './startup.ts';
import { startSessionWatcher, createRateGate } from './watcher.ts';
import { registerMcpRoutes } from './mcp.ts';
import { buildLineageReport } from './lineage-report.ts';
import { analyzeRepoHistory, readCachedRepoHistory, sliceHistoryReport } from './repo-history.ts';
import { getAgentStatus } from './agent-status.ts';
import { spawnSelf } from './spawn.ts';
import { ScanQueue } from './scan-queue.ts';
import { registerMessageEvidenceRoutes } from './message-evidence.ts';
import { checkQuotaAlerts, DEFAULT_ALERT_SETTINGS } from './quota-alerts.ts';
import { buildQuotaHistory, DAY_MS, parseQuotaHistoryBucketMs, parseQuotaHistoryDays } from './quota-history.ts';
import { DbBusyError, WRITE_LANE_DEADLINE_MS, snapshotRetentionDays } from './db.ts';

// In dev (bun src/cli.ts), import.meta.dir points at src/ and ../web = repo/web.
// In a bun build --compile binary, import.meta.dir resolves to the executable's
// real directory (newer bun) or a virtual $bunfs path (older bun) — either way
// the existsSync candidates pick the web/ that actually ships next to the
// binary (Contents/MacOS/planofplan-daemon -> Contents/web).
const WEB_DIR = (() => {
  const candidates = [
    resolve(import.meta.dir, '../web'),
    resolve(dirname(process.execPath), '../web'),
  ];
  return candidates.find((dir) => existsSync(dir)) ?? candidates[0];
})();


/** daemon 主连接的等锁时长(INV-2076)。主进程的写都走 Store.writeLane(尝试期间 busy_timeout=0,
 * 异步重试),这个值只兜住漏网的同步写与读:最多堵事件循环 1s 就报 BUSY,而不是 15s。
 * 开库时的迁移仍按 DEFAULT_BUSY_TIMEOUT_MS 等锁(openDb 内部先迁移后调小)。 */
export const DAEMON_BUSY_TIMEOUT_MS = 1_000;

/** usage 周期增量刷新的默认间隔:badge 阈值 24h 量级,30min 的新鲜度绰绰有余,
 *  而增量扫描在水位未变时近零成本(实测 usage 部分 ~2s)。 */
export const USAGE_REFRESH_INTERVAL_MS = 30 * 60_000;

/**
 * usage_records 的周期刷新间隔(INV-1355):长驻 daemon 下 usage 此前只有启动
 * 一次自动刷新,fable 空闲 badge / Token 页随存活时长变旧。≤0 表示关闭(运维
 * 逃生门);非法输入回退默认而非关闭——配置错误不该静默关掉新鲜度。
 */
export function usageRefreshIntervalMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PLANOFPLAN_USAGE_REFRESH_MINUTES;
  if (raw == null || raw === '') return USAGE_REFRESH_INTERVAL_MS;
  const minutes = Number(raw);
  if (Number.isNaN(minutes)) return USAGE_REFRESH_INTERVAL_MS;
  return minutes <= 0 ? 0 : minutes * 60_000;
}

export interface ServerOptions {
  /** true 时启动文件监听,变更自动触发 session 索引(demo 模式传 false)。 */
  live?: boolean;
  startupScan?: boolean;
  /** Injectable process boundary for isolated queue/API tests. */
  spawnScan?: (args: string[]) => Pick<Bun.Subprocess, 'exited'>;
  /** 覆盖 usage 周期刷新间隔(测试注入);缺省走 usageRefreshIntervalMs(env)。 */
  usageRefreshIntervalMs?: number;
  /** When set, every request must send `Authorization: Bearer <token>` (INV-897, see bind.ts). */
  authToken?: string | null;
  /** 请求路径等写锁的异步上限(测试注入);缺省 WRITE_LANE_DEADLINE_MS(INV-2076)。 */
  writeLaneDeadlineMs?: number;
}

export function createServer(store: Store, scheduler: Scheduler, cfg: AppConfig, options: ServerOptions = {}): Hono {
  const app = new Hono();

  // 等不到写锁(INV-2076)统一 503 + Retry-After:请求路径上的写都经下面的 writeLane 异步等锁,
  // 到期抛 DbBusyError。其余错误沿用 Hono 缺省处理(HTTPException 取其响应,别的 500)。
  app.onError((error, c) => {
    if (error instanceof DbBusyError) {
      return c.json(
        { ok: false, error: '数据库写锁正被扫描子进程占用,请稍后重试', waitedMs: error.waitedMs },
        503,
        { 'Retry-After': '2' },
      );
    }
    if (error instanceof HTTPException) return error.getResponse();
    console.trace(error);
    return c.text('Internal Server Error', 500);
  });

  // daemon 主进程的写一律走这里(INV-2076):主进程与扫描子进程共用一个库的写锁,子进程的
  // 大事务 / VACUUM 期间,主线程上的同步写会在 busy handler 里睡到 busy_timeout(15s),
  // 多个写连起来就是分钟级停摆。通道把等锁挪出事件循环,到期抛 DbBusyError(上面回 503)。
  const writeLane = <T>(work: () => T): Promise<T> =>
    store.writeLane(work, { deadlineMs: options.writeLaneDeadlineMs ?? WRITE_LANE_DEADLINE_MS });

  // DNS rebinding 防护(参照 agentsview):服务默认只绑 127.0.0.1(cli.ts 经 bind.ts),
  // 但攻击者可把自己的域名解析到 127.0.0.1 让浏览器携带外域 Host 打进来。只信任本机
  // Host;SSH 端口转发/反向代理场景用 PLANOFPLAN_ALLOWED_HOSTS 显式放行。
  // Host 校验不是鉴权:能连上端口的人都能伪造 Host。绑到非回环地址时必须配
  // PLANOFPLAN_TOKEN,下面的中间件逐请求校验(INV-897)。
  const allowedHosts = (process.env.PLANOFPLAN_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  app.use('*', async (c, next) => {
    const host = c.req.header('host');
    if (host) {
      const bare = host.trim().toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
      const ok = bare === 'localhost' || bare === '127.0.0.1' || bare === '::1'
        || allowedHosts.includes(bare);
      if (!ok) return c.json({ ok: false, error: `host not allowed: ${bare}` }, 403);
    }
    await next();
  });

  const authToken = options.authToken ?? null;
  if (authToken != null) {
    app.use('*', async (c, next) => {
      if (!bearerMatches(c.req.header('authorization'), authToken)) {
        return c.json({ ok: false, error: 'missing or wrong bearer token' }, 401);
      }
      await next();
    });
  }

  // SSE 客户端池:/api/events 的活跃订阅者,索引状态变化时广播
  const sseClients = new Set<SSEStreamingApi>();
  const broadcastSSE = (event: string, data: unknown): void => {
    const payload = JSON.stringify(data);
    for (const stream of sseClients) {
      void stream.writeSSE({ event, data: payload })
        .catch(() => sseClients.delete(stream));
    }
  };

  let usageRefreshProcess: Pick<Bun.Subprocess, 'exited'> | null = null;
  let usageRefreshStartedAt: number | null = null;
  let usageRefreshError: string | null = null;
  let sessionIndexProcess: Pick<Bun.Subprocess, 'exited'> | null = null;
  // usage 报表缓存：usage_records 只随扫描子进程 / 手动 CLI 写入变化，聚合
  // 十几万行是秒级同步 CPU+IO 工作，前端 30s 一次的轮询不应每次重算。
  // 扫描完成时整体失效；TTL 兜底覆盖外部 CLI 的直写。
  const usageReportCache = new Map<string, { report: ReturnType<typeof buildUsageReport>; at: number }>();
  const USAGE_CACHE_TTL_MS = 60_000;

  // spawnSelf 显式快照 process.env:Bun.spawn 的默认 env 只含启动时快照,
  // 运行时注入的变量(preload 的测试隔离 home)不会下发(INV-1329)。
  const spawnScan = options.spawnScan ?? ((args: string[]) => spawnSelf(args));
  const scanQueue = new ScanQueue(async (request) => {
    if (request.kind === 'usage') await runUsageRefresh(request.days, request.includeOfficial ?? false, request.source);
    else if (request.kind === 'experience') await runExperienceSynthesis(request.source, request.maxNodes, request.confirm ?? false);
    else if (request.kind === 'maintenance') await runMaintenance();
    else await runSessionIndex(request.days, request.source);
  }, (error) => console.error('[scan] failed:', error instanceof Error ? error.message : String(error)));
  // housekeeping(INV-2076):过期快照清理 + FTS 合并是秒级写,不能落在主线程上;交给
  // `db maintain` 子进程,并经同一条单飞队列与扫描子进程串行(彼此不再抢写锁)。
  // 在途(排队或运行中)期间再来的请求共用同一个 Promise,不重复派生子进程。
  let maintenanceWaiter: { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void } | null = null;
  const runMaintenance = async (): Promise<void> => {
    const waiter = maintenanceWaiter;
    try {
      const child = spawnScan(['db', 'maintain']);
      const exitCode = await child.exited;
      if (exitCode !== 0) throw new Error(`db maintain exited ${exitCode}`);
      waiter?.resolve();
    } catch (error) {
      waiter?.reject(error);
      throw error;
    } finally {
      maintenanceWaiter = null;
    }
  };
  // 只在 daemon 模式(live / startupScan)接子进程:测试与非 daemon 调用方没有进程边界,
  // 定时器一推进就会真的派生 `db maintain`,反过来持住测试库的写锁(INV-2076 自测踩到)。
  // 没接 runner 时 Scheduler 退回在本进程的写通道里跑 housekeeping。
  if ((options.live || options.startupScan) && typeof scheduler.setMaintenanceRunner === 'function') {
    scheduler.setMaintenanceRunner(() => {
      if (maintenanceWaiter) return maintenanceWaiter.promise;
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
      maintenanceWaiter = { promise, resolve, reject };
      scanQueue.enqueue({ kind: 'maintenance', days: 0, source: 'housekeeping' });
      return promise;
    });
  }
  const startUsageRefresh = (days: number, includeOfficial: boolean, source = 'page'): void => {
    scanQueue.enqueue({ kind: 'usage', days, includeOfficial, source });
  };
  // 经验图谱合成(INV-2169):单飞子进程,与 sessions/usage 共用一条队列,
  // 不阻塞 SSE/HTTP;合成本身写 L1(experience_nodes),不触碰 L0。
  const experienceSynthLast: { at: number | null; source: string | null } = { at: null, source: null };
  let experienceSynthError: string | null = null;
  const startExperienceSynthesis = (source: string, maxNodes?: number, confirm = false): void => {
    scanQueue.enqueue({ kind: 'experience', days: 0, source, maxNodes, confirm });
  };
  const runExperienceSynthesis = async (source: string, maxNodes: number | undefined, confirm: boolean): Promise<void> => {
    experienceSynthError = null;
    try {
      const args = ['experience', '--refresh', ...(maxNodes != null ? ['--max-nodes', String(maxNodes)] : []), ...(confirm ? ['--yes'] : [])];
      const child = spawnScan(args);
      const exitCode = await child.exited;
      if (exitCode !== 0) experienceSynthError = `经验图谱合成失败（exit ${exitCode}）`;
      else {
        experienceSynthLast.at = Date.now();
        experienceSynthLast.source = source;
        broadcastSSE('experience-synthesized', { at: experienceSynthLast.at, source });
      }
    } catch (error) {
      experienceSynthError = error instanceof Error ? error.message : '经验图谱合成失败';
    }
  };
  const runUsageRefresh = async (days: number, includeOfficial: boolean, source = 'page'): Promise<void> => {
    usageRefreshError = null;
    usageRefreshStartedAt = Date.now();
    try {
      usageRefreshProcess = spawnScan(['tokens', '--days', String(days), ...(includeOfficial ? [] : ['--no-official'])]);
      const exitCode = await usageRefreshProcess.exited;
      if (exitCode !== 0) usageRefreshError = `本地日志扫描失败（exit ${exitCode}）`;
      else if (source !== 'page') console.log(`[usage] ${source} scan completed`);
    } catch (error) {
      usageRefreshError = error instanceof Error ? error.message : '本地日志扫描失败';
    } finally {
      usageRefreshProcess = null;
      usageRefreshStartedAt = null;
      usageReportCache.clear();
    }
  };

  app.get('/api/overview', (c) => {
    const overview = buildOverview(store, cfg.plans, Date.now());
    // 多账号校验:同 adapter 多 plan 时,未设 credRef 的会共用自动检测
    // 渠道(env/浏览器)——两个号读成同一个。提示而不是拒绝。
    const byAdapter = new Map<string, number>();
    for (const plan of cfg.plans) byAdapter.set(plan.adapter, (byAdapter.get(plan.adapter) ?? 0) + 1);
    const warnings: string[] = [];
    for (const [adapter, count] of byAdapter) {
      if (count < 2) continue;
      const missing = cfg.plans.filter((plan) => plan.adapter === adapter && !plan.credRef).map((plan) => plan.slug);
      if (missing.length > 0) {
        warnings.push(`${adapter} 有 ${count} 个 plan,其中 ${missing.join('/')} 未设置专属凭据(credRef),会与其它账号共用自动检测渠道`);
      }
    }
    return c.json({ ...overview, warnings });
  });

  app.get('/api/build-info', (c) => {
    return c.json(getBuildInfo());
  });

  // 实时 coding-agent 状态快照(桌宠等外设消费):4 槽 6 态模型,TTL 3s 缓存。
  // 机制与语义文档:docs/agent-status-api.md
  app.get('/api/agent-status', async (c) => {
    const disabled = c.req.query('disable') ?? '';
    const snap = await getAgentStatus({ disabled, force: c.req.query('force') === '1' });
    return c.json(snap);
  });

  // SSE:dashboard 常驻订阅,索引开始/完成实时推送;15s ping 防中间层掐空闲连接。
  // 必须注册在静态兜底 app.get('*') 之前。
  app.get('/api/events', (c) => streamSSE(c, async (stream) => {
    sseClients.add(stream);
    stream.onAbort(() => {
      sseClients.delete(stream);
    });
    try {
      await stream.writeSSE({ event: 'hello', data: JSON.stringify({ at: Date.now() }) });
      while (!stream.aborted) {
        await stream.sleep(15_000);
        if (stream.aborted) break;
        await stream.writeSSE({ event: 'ping', data: JSON.stringify({ at: Date.now() }) });
      }
    } catch {
      /* client gone */
    } finally {
      sseClients.delete(stream);
    }
  }));

  // ── 额度告警(INV-922):daemon 判定,菜单栏 app 发系统通知 ───────────
  // 通知能力在 app 侧;它每次 check 时报告授权状态,设置页据此提示。
  let notifier: { status: string; reportedAt: number } | null = null;
  const NOTIFIER_STATUSES = new Set(['authorized', 'denied', 'not_determined', 'unavailable']);
  const alertSettings = () => cfg.alerts ?? DEFAULT_ALERT_SETTINGS;

  app.get('/api/alerts', (c) => c.json({
    settings: alertSettings(),
    notifier,
    pending: store.pendingQuotaAlerts(),
    recent: store.recentQuotaAlerts(20),
  }));

  app.post('/api/alerts/check', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { notifier?: unknown };
    if (body.notifier !== undefined) {
      if (typeof body.notifier !== 'string' || !NOTIFIER_STATUSES.has(body.notifier)) {
        return c.json({ ok: false, error: `notifier must be one of ${[...NOTIFIER_STATUSES].join(', ')}` }, 400);
      }
      notifier = { status: body.notifier, reportedAt: Date.now() };
    }
    const now = Date.now();
    const plans = buildOverview(store, cfg.plans, now, { includeForecast: false }).plans;
    // 判定与落库一起进通道:读 key + 纯计算 + 两行写,微秒级,不值得拆开
    const pending = await writeLane(() => checkQuotaAlerts(store, plans, alertSettings(), now));
    return c.json({ pending, settings: alertSettings() });
  });

  app.post('/api/alerts/ack', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { keys?: unknown };
    if (!Array.isArray(body.keys) || body.keys.some((key) => typeof key !== 'string')) {
      return c.json({ ok: false, error: 'keys must be an array of alert keys' }, 400);
    }
    await writeLane(() => store.ackQuotaAlerts(body.keys as string[], Date.now()));
    return c.json({ ok: true });
  });

  app.put('/api/alerts/settings', async (c) => {
    const body = await c.req.json().catch(() => null) as { usagePercent?: unknown; balance?: unknown } | null;
    const usage = body?.usagePercent;
    const balance = body?.balance;
    const usageOk = usage === null || (typeof usage === 'number' && Number.isFinite(usage) && usage >= 1 && usage <= 100);
    const balanceOk = balance === null || (typeof balance === 'number' && Number.isFinite(balance) && balance >= 0);
    if (!body || !usageOk || !balanceOk) {
      return c.json({ ok: false, error: 'usagePercent must be 1..100 or null; balance must be >= 0 or null' }, 400);
    }
    const next = { usagePercent: usage as number | null, balance: balance as number | null };
    saveAlertsConfig(next);
    cfg.alerts = next;
    return c.json({ ok: true, settings: next });
  });

  app.get('/api/settings', (c) => {
    return c.json(getStartupSettings());
  });

  app.put('/api/settings/launch-on-startup', async (c) => {
    let body: { enabled?: boolean } | null = null;
    try {
      body = (await c.req.json()) as { enabled?: boolean };
    } catch {
      return c.json({ ok: false, error: 'body 必须是 JSON' }, 400);
    }
    if (typeof body.enabled !== 'boolean') {
      return c.json({ ok: false, error: 'enabled 必须是 boolean' }, 400);
    }
    try {
      return c.json(setLaunchOnStartup(body.enabled));
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : '设置失败' }, 400);
    }
  });

  // ── 日历纱线数据(dsh-track calendar-yarn 同构,数据全来自已物化实体)──
  // X=天, Y=项目泳道, 节点=需求(span 归因项目), 纱线=会话的需求序列,
  // 金色菱形=项目切换点, 紫色边=spawned-by, 跨天连续会话的活跃天数序列。
  app.get('/api/calendar', (c) => {
    const days = Math.min(90, Math.max(7, Number(c.req.query('days') ?? 30) || 30));
    const now = Date.now();
    const since = now - days * 86_400_000;
    const dayBase = since - (since % 86_400_000);

    // 需求:窗口内 user 起源,带 span 归因的项目名 + 事件量(touch+commit 数)
    const reqs = store.listRequirements().filter((r) => {
      const ts = r.ts ?? 0;
      return ts >= since && ts < now;
    });
    const projectByUrl = new Map(store.listProjects().map((p) => [p.url, p]));
    const reqRepos = store.requirementRepoUrls();
    // 每个需求的事件量:span 内 touch 数(有 touches 表的行)
    const eventsByReq = new Map<string, number>();
    for (const r of reqs) {
      const touches = store.spanTouches(r.sessionId, r.seq, null);
      eventsByReq.set(r.id, touches.length);
    }

    // 会话:窗口内每个 session 的需求序列(按 seq 排序)
    const sessionById = new Map(store.listSessionRows().map((s) => [s.id, s]));
    const reqsBySession = new Map<string, typeof reqs>();
    for (const r of reqs) {
      const list = reqsBySession.get(r.sessionId) ?? [];
      list.push(r);
      reqsBySession.set(r.sessionId, list);
    }
    // 活跃天:每个 session 的需求分布在不同天的列表
    const activeDaysBySession = new Map<string, number[]>();
    for (const r of reqs) {
      const day = Math.floor(((r.ts ?? 0) - dayBase) / 86_400_000);
      if (day < 0 || day >= days) continue;
      const list = activeDaysBySession.get(r.sessionId) ?? [];
      if (!list.includes(day)) list.push(day);
      activeDaysBySession.set(r.sessionId, list);
    }

    // 项目泳道:有活动的项目按需求量排序,零活动折叠
    const evByProj = new Map<string, number>();
    for (const r of reqs) {
      for (const url of reqRepos.get(r.id) ?? []) {
        const p = projectByUrl.get(url);
        if (p) evByProj.set(p.name, (evByProj.get(p.name) ?? 0) + 1);
      }
    }
    const activeProjects = [...evByProj.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name]) => name);
    const allProjectNames = new Set(store.listProjects().map((p) => p.name));

    // session_links 边(spawned-by 的紫色线)
    const edges: Array<{ from: string; to: string; kind: string }> = [];
    for (const link of store.listSessionLinks()) {
      if (link.kind !== 'spawned-by') continue;
      edges.push({ from: link.fromSession, to: link.toSession, kind: link.kind });
    }

    interface CalReq {
      id: string; sessionId: string; proj: string; text: string;
      day: number; events: number; originLevel: string;
    }
    interface CalSession {
      id: string; provider: string; reqIds: string[]; activeDays: number[]; projects: string[];
    }
    // 无 span 归因的需求退到「会话的 work 项目」——比 unk 有信息量得多
    const sessionWorkProject = new Map<string, string>();
    {
      const rows = store.sessionWorkRepoUrls();
      for (const row of rows) {
        const p = projectByUrl.get(row.url);
        if (p && !sessionWorkProject.has(row.sid)) sessionWorkProject.set(row.sid, p.name);
      }
    }
    const calReqs: CalReq[] = [];
    for (const r of reqs) {
      const day = Math.floor(((r.ts ?? 0) - dayBase) / 86_400_000);
      if (day < 0 || day >= days) continue;
      const repos = reqRepos.get(r.id) ?? [];
      const projNames = repos.map((u) => projectByUrl.get(u)?.name ?? '').filter(Boolean);
      calReqs.push({
        id: r.id,
        sessionId: r.sessionId,
        proj: projNames[0] ?? sessionWorkProject.get(r.sessionId) ?? 'unk',
        text: r.text.slice(0, 80),
        day,
        events: eventsByReq.get(r.id) ?? 0,
        originLevel: r.originLevel,
      });
    }
    const calSessions: CalSession[] = [];
    for (const [sid, list] of reqsBySession) {
      const session = sessionById.get(sid);
      if (!session) continue;
      const sorted = list.slice().sort((a, b) => a.seq - b.seq);
      const projSet = new Set<string>();
      for (const r of sorted) {
        for (const url of reqRepos.get(r.id) ?? []) {
          const p = projectByUrl.get(url);
          if (p) projSet.add(p.name);
        }
      }
      calSessions.push({
        id: sid,
        provider: session.provider,
        reqIds: sorted.map((r) => r.id),
        activeDays: (activeDaysBySession.get(sid) ?? []).sort((a, b) => a - b),
        projects: [...projSet],
      });
    }

    return c.json({
      days,
      dayBase: new Date(dayBase).toISOString(),
      projects: [...allProjectNames].map((name) => ({ name, hue: '' })),
      activeProjects,
      requirements: calReqs,
      sessions: calSessions,
      edges,
    });
  });

  app.get('/api/plans/:slug', (c) => {
    const slug = c.req.param('slug');
    const plan = store.getPlan(slug);
    if (!plan) return c.json({ ok: false, error: 'unknown plan' }, 404);
    const overview = buildOverview(store, [plan], Date.now());
    return c.json(overview.plans[0] ?? { ok: false, error: 'no data' });
  });

  app.get('/api/plans/:slug/history', (c) => {
    const slug = c.req.param('slug');
    const window = c.req.query('window') ?? 'rolling_5h';
    const days = Math.min(90, Math.max(1, Number(c.req.query('days') ?? 7)));
    const since = Date.now() - days * 86_400_000;
    const rows = store.history(slug, window, since);
    return c.json({ slug, window, days, rows });
  });

  // 配额历史（INV-3564）：按 plan × 窗口在 SQL 内按桶聚合，供卡片折线图使用。
  // 与上面回原始行的 /api/plans/:slug/history 并存，不改它的响应结构。
  app.get('/api/quota/history', async (c) => {
    // 上限就是快照保留期：再往前的快照早被 prune 掉了，放开只会多查一段空范围
    const days = parseQuotaHistoryDays(c.req.query('days'), snapshotRetentionDays());
    const to = Date.now();
    const from = to - days * DAY_MS;
    const bucketMs = parseQuotaHistoryBucketMs(c.req.query('bucket'), to - from);
    if (bucketMs == null) {
      return c.json({ ok: false, error: `invalid bucket: ${c.req.query('bucket')} (minutes, at least 1)` }, 400);
    }
    // 逗号分隔的列表；只剩分隔符或空白（`plans=,`）等同没传，而不是「一个都不匹配」
    const split = (value: string | undefined): string[] | null => {
      const items = value?.split(',').map((item) => item.trim()).filter(Boolean) ?? [];
      return items.length > 0 ? items : null;
    };
    const slugs = split(c.req.query('plans'));
    // 轮询间隔取库里的 plan：调度器就是按它轮询的，gapMs 要跟实际采样密度对得上。
    // 显式点名的 plan 不存在要报出来；缺省列表（已启用的 plan）里没入库的跳过。
    const plans: PlanConfig[] = [];
    for (const slug of slugs ?? cfg.plans.filter((plan) => plan.enabled).map((plan) => plan.slug)) {
      const plan = store.getPlan(slug);
      if (!plan && slugs) return c.json({ ok: false, error: `unknown plan: ${slug}` }, 404);
      if (plan) plans.push(plan);
    }
    const series = await buildQuotaHistory(store, plans, {
      since: from,
      until: to,
      bucketMs,
      windows: split(c.req.query('windows')),
    });
    return c.json({ from, to, bucketMs, days, series });
  });

  app.get('/api/usage', (c) => {
    const days = Math.min(365, Math.max(1, Number(c.req.query('days') ?? 30) || 30));
    const provider = c.req.query('provider')?.trim() || null;
    const refresh = c.req.query('refresh') === '1';
    const includeOfficial = c.req.query('official') !== '0';
    const now = Date.now();
    const since = now - days * 86_400_000;
    if (refresh && !usageRefreshProcess) {
      usageReportCache.clear();
      startUsageRefresh(days, includeOfficial);
    }
    const cacheKey = `${days}:${provider ?? 'all'}`;
    if (!refresh) {
      const cached = usageReportCache.get(cacheKey);
      if (cached && now - cached.at < USAGE_CACHE_TTL_MS) {
        return c.json({
          ...cached.report,
          scanStatus: usageRefreshProcess
            ? { state: 'running', startedAt: usageRefreshStartedAt }
            : usageRefreshError
              ? { state: 'error', startedAt: null, error: usageRefreshError }
              : { state: 'idle', startedAt: null },
        });
      }
    }
    const records = store.getUsageRecords(since, now);
    const filtered = provider ? records.filter((record) => record.provider === provider) : records;
    const report = buildUsageReport(filtered, { since, until: now, generatedAt: now });
    usageReportCache.set(cacheKey, { report, at: now });
    return c.json({
      ...report,
      scanStatus: usageRefreshProcess
        ? { state: 'running', startedAt: usageRefreshStartedAt }
        : usageRefreshError
          ? { state: 'error', startedAt: null, error: usageRefreshError }
          : { state: 'idle', startedAt: null },
    });
  });

  // 启动、页面、watcher 和 usage 共用单一队列，每种扫描最多保留一次 trailing 请求。
  let sessionIndexStartedAt: number | null = null;
  const sessionIndexLast: { at: number | null; source: string | null; changedFiles: number | null } = {
    at: null,
    source: null,
    changedFiles: null,
  };
  const startSessionIndex = (days: number, source = 'page'): void => {
    scanQueue.enqueue({ kind: 'sessions', days, source });
  };
  const runSessionIndex = async (days: number, source: string): Promise<void> => {
    sessionIndexStartedAt = Date.now();
    try {
      sessionIndexProcess = spawnScan(['sessions', '--refresh', '--days', String(days)]);
      broadcastSSE('index', { state: 'running', source, startedAt: sessionIndexStartedAt });
      const exitCode = await sessionIndexProcess.exited;
      if (exitCode !== 0) {
        broadcastSSE('index', { state: 'error', source, exitCode });
        console.error(`[sessions] ${source} scan exit ${exitCode}`);
      } else {
        sessionIndexLast.at = Date.now();
        sessionIndexLast.source = source;
        broadcastSSE('sessions-indexed', { at: sessionIndexLast.at, source });
        console.log(`[sessions] ${source} scan completed`);
      }
    } finally {
      sessionIndexProcess = null;
      sessionIndexStartedAt = null;
      // 扫描可能改写了行目录,作废旧底料,让 SSE 后的重拉拿到新数据
      invalidateSessionsBase();
    }
  };

  // /api/sessions 的底料缓存(行目录+用户元数据+实体+commits):UI 30s 轮询
  // 加扫描后 SSE 重拉,高频请求都重复跑同一批查询。3s TTL 足以把轮询风暴
  // 压成一次,又不会让星标/隐藏/索引结果可感知地过期;写路径直接失效。
  let sessionsBaseCache: {
    at: number;
    allRows: ReturnType<Store['listSessionRows']>;
    userMeta: ReturnType<Store['getSessionUserMetaMap']>;
    firstRequirements: ReturnType<Store['firstRequirementBySession']>;
    commits: ReturnType<Store['listSessionCommits']>;
  } | null = null;
  const sessionsBase = (): NonNullable<typeof sessionsBaseCache> => {
    if (sessionsBaseCache && Date.now() - sessionsBaseCache.at < 3_000) return sessionsBaseCache;
    sessionsBaseCache = {
      at: Date.now(),
      allRows: store.listSessionRows(),
      userMeta: store.getSessionUserMetaMap(),
      firstRequirements: store.firstRequirementBySession(),
      commits: store.listSessionCommits(),
    };
    return sessionsBaseCache;
  };
  const invalidateSessionsBase = (): void => {
    sessionsBaseCache = null;
    canonicalGroupsCache = null;
  };

  app.get('/api/sessions', (c) => {
    const days = Math.min(365, Math.max(1, Number(c.req.query('days') ?? 30) || 30));
    const provider = c.req.query('provider')?.trim() || null;
    const project = c.req.query('project')?.trim() || null;
    const query = c.req.query('q')?.trim() || '';
    const refresh = c.req.query('refresh') === '1';
    const includeSubagents = c.req.query('subagents') === '1';
    const includeHidden = c.req.query('hidden') === '1';
    const includeGraph = c.req.query('graph') !== '0' && c.req.query('graph') !== 'false';
    const now = Date.now();
    const since = now - days * 86_400_000;
    // 需求(§1.5 实体化):user session 读 requirements 表(首条,显式
    // 优先,带 origin 分级);user 会话没有实体就保持 null——不再现场
    // pickRequirement 兜底,它没有噪音规则,注入类消息会绕过实体层直接
    // 进图谱。非 user(subagent 派工 prompt 等)保持现场抽取,列表行展示用。
    // 兜底只发生在「无实体且非 user 来源」的行(通常寥寥几个),文本按需
    // 取——全量 listSessionUserTexts 是十万行级扫描,曾把本接口拖到 2.6s/次。
    const base = sessionsBase();
    const allRows = base.allRows;
    const userMeta = base.userMeta;
    if (refresh || allRows.length === 0) startSessionIndex(days);
    let rows = allRows.filter((row) => includeHidden || !userMeta.get(row.id)?.hidden)
      .map((row) => {
        const meta = userMeta.get(row.id);
        return meta ? { ...row, starred: meta.starred, hidden: meta.hidden } : row;
      });
    if (provider) rows = rows.filter((row) => row.provider === provider);
    if (project) rows = rows.filter((row) => sessionProjectNames(row).includes(project));
    if (query) {
      // 元数据子串匹配 ∪ 消息正文 FTS;FTS 命中的 session 附上命中片段
      const hits = store.searchSessionMessages(query);
      const hitBySession = new Map(hits.map((hit) => [hit.sessionId, hit]));
      const matched = searchSessions(rows, query);
      const have = new Set(matched.map((row) => row.id));
      for (const hit of hits) {
        if (have.has(hit.sessionId)) continue;
        const session = store.getSession(hit.sessionId);
        if (!session) continue;
        if (!includeHidden && userMeta.get(session.id)?.hidden) continue;
        if (provider && session.provider !== provider) continue;
        if (project && !sessionProjectNames(session).includes(project)) continue;
        const meta = userMeta.get(session.id);
        matched.push(meta ? { ...session, starred: meta.starred, hidden: meta.hidden } : session);
        have.add(session.id);
      }
      rows = matched.map((row) => ({ ...row, messageHit: hitBySession.get(row.id) ?? null }));
    }
    // 需求(§1.5 实体化):user session 读 requirements 表(首条,显式
    // 优先,带 origin 分级);user 会话没有实体就保持 null——不再现场
    // pickRequirement 兜底,它没有噪音规则,注入类消息会绕过实体层直接
    // 进图谱。非 user(subagent 派工 prompt 等)保持现场抽取,列表行展示用
    const firstRequirements = base.firstRequirements;
    const fallbackIds = rows
      .filter((row) => !firstRequirements.get(row.id) && (row.origin ?? 'user') !== 'user')
      .map((row) => row.id);
    const userTexts = store.listSessionUserTextsFor(fallbackIds);
    const requirements = new Map<string, string>();
    const requirementLevels = new Map<string, string>();
    rows = rows.map((row) => {
      const fromStore = firstRequirements.get(row.id);
      if (fromStore) {
        requirements.set(row.id, fromStore.text);
        requirementLevels.set(row.id, fromStore.originLevel);
        return { ...row, requirement: fromStore.text };
      }
      if ((row.origin ?? 'user') === 'user') return { ...row, requirement: null };
      const text = pickRequirement(userTexts.get(row.id) ?? []);
      if (text) requirements.set(row.id, text);
      return { ...row, requirement: text ?? null };
    });
    const list = buildSessionList(rows, {
      since,
      until: now,
      generatedAt: now,
      requirements,
      requirementLevels,
      commits: includeGraph ? base.commits : [],
      includeSubagents,
      includeGraph,
    });
    return c.json({
      ...list,
      indexStatus: sessionIndexProcess ? 'running' : 'idle',
      indexDetail: {
        state: sessionIndexProcess ? 'running' : 'idle',
        startedAt: sessionIndexStartedAt,
        lastIndexedAt: sessionIndexLast.at,
        lastSource: sessionIndexLast.source,
        changedFiles: sessionIndexLast.changedFiles,
      },
    });
  });

  // 已删除列表(恢复入口);必须先于 /api/sessions/:id 注册,否则 'deleted' 被当 id
  app.get('/api/sessions/deleted', (c) => {
    return c.json({ deleted: store.listTombstonedSessions() });
  });

  // commit trailer 钩子的查询面:当前 repo 最近活跃的 session(6h 内)。
  // 同样必须先于 /api/sessions/:id 注册。
  app.get('/api/sessions/current', (c) => {
    const cwd = c.req.query('cwd')?.trim() ?? '';
    if (!cwd.startsWith('/')) return c.json({ ok: false, error: 'cwd 必须是绝对路径' }, 400);
    const now = Date.now();
    const maxAge = 6 * 3_600_000;
    // macOS 路径规范化:pwd/git 可能给 /private/var/...,session cwd 记的是
    // /var/...(或反过来)——比较前去掉 /private 前缀,否则符号路径永远配不上
    const norm = (p: string): string => p.replace(/^\/private(?=\/)/, '');
    const match = (session: { cwd: string | null; gitRoot?: string | null }): boolean => {
      const scwd = session.cwd ? norm(session.cwd) : null;
      const root = session.gitRoot ? norm(session.gitRoot) : null;
      const here = norm(cwd);
      if (scwd === here) return true;
      // 提交发生在 session 所属 repo 内(含子目录)
      if (root && (here === root || here.startsWith(`${root}/`))) return true;
      // session 跑在提交目录的子目录里(worktree/monorepo 场景)
      if (scwd && scwd.startsWith(`${here}/`)) return true;
      return false;
    };
    const rows = store.listSessionRows()
      .filter((row) => now - row.updatedAt < maxAge)
      .filter((row) => (row.origin ?? 'user') === 'user')
      .filter(match)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    // INV-1428:唯一候选才返回 session——多候选时盖章只是「猜最新」,并行
    // Agent(实现+review)场景必错且错成 declared 档。歧义时归因退回 candidate
    // 档(那里有文件交集置信度与条数上限)。候选行用 `id` 字段:旧版已安装
    // 钩子脚本的 sed 抓 "sessionId",字段名不同即安全跳过,无需重装钩子。
    const session = rows.length === 1 ? rows[0] : undefined;
    if (!session) {
      return c.json({
        ok: true,
        session: null,
        ...(rows.length > 1
          ? {
            ambiguous: true,
            candidates: rows.slice(0, 5).map((row) => ({
              id: row.id, provider: row.provider, title: row.title, updatedAt: row.updatedAt,
            })),
          }
          : {}),
      });
    }
    return c.json({
      ok: true,
      session: { sessionId: session.id, provider: session.provider, title: session.title, updatedAt: session.updatedAt },
    });
  });

  // 谱系周报 v0:需求 × commit × 额度 的静态聚合(纯 SQL 侧,不引 LLM)
  app.get('/api/lineage-report', (c) => {
    const days = Math.min(90, Math.max(1, Number(c.req.query('days') ?? 7) || 7));
    // INV-2185:findings 服务端有界。真实数据 7 天窗口可产 6千+ 条裁决
    // (无 commit 见证是常态),全量返回是数 MB 级 payload,而 web 只渲染 5 条。
    // 裁决计算保持全量,只在出口切片:findings_total/by_ruling 让计数不丢失。
    const rawLimit = c.req.query('findings_limit');
    const parsedLimit = rawLimit == null || rawLimit === '' ? 100 : Number(rawLimit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) {
      return c.json({ ok: false, error: 'findings_limit must be an integer 1..1000' }, 400);
    }
    const now = Date.now();
    const report = buildLineageReport(store, now - days * 86_400_000, now);
    const findingsTotal = report.findings.length;
    const findingsTruncated = findingsTotal > parsedLimit;
    const byRuling: Record<string, number> = {};
    for (const finding of report.findings) byRuling[finding.ruling] = (byRuling[finding.ruling] ?? 0) + 1;
    return c.json({
      ...report,
      findings: report.findings.slice(0, parsedLimit),
      findings_total: findingsTotal,
      findings_truncated: findingsTruncated,
      findings_by_ruling: byRuling,
      findings_note: findingsTruncated
        ? `另有 ${findingsTotal - parsedLimit} 条未返回——收窄 days 或提高 findings_limit(当前 ${parsedLimit})`
        : null,
    });
  });

  // 最近被 agent 改动的文件(recent-edits feed):session_file_touches 的文件维度查询面
  app.get('/api/recent-edits', (c) => {
    const days = Math.min(90, Math.max(1, Number(c.req.query('days') ?? 7) || 7));
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 50) || 50));
    const now = Date.now();
    const userMeta = store.getSessionUserMetaMap();
    const hiddenIds = new Set([...userMeta.entries()].filter(([, meta]) => meta.hidden).map(([id]) => id));
    return c.json({
      generatedAt: now,
      days,
      files: store.recentFileEdits(now - days * 86_400_000, limit, hiddenIds),
    });
  });

  // 用户数据层动作:星标/隐藏/删除(墓碑)/恢复。L0 源文件永远不动。
  const readBoolBody = async (c: { req: { json(): Promise<unknown> } }, field: string) => {
    let body: Record<string, unknown> | null = null;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return { error: 'body 必须是 JSON' };
    }
    const value = body?.[field];
    if (typeof value !== 'boolean') return { error: `${field} 必须是 boolean` };
    return { value };
  };

  app.post('/api/sessions/:id/star', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const parsed = await readBoolBody(c, 'starred');
    if ('error' in parsed) return c.json({ ok: false, error: parsed.error }, 400);
    await writeLane(() => store.setSessionStar(id, parsed.value!));
    invalidateSessionsBase();
    broadcastSSE('sessions-changed', { kind: 'star', id, on: parsed.value });
    return c.json({ ok: true, starred: parsed.value });
  });

  app.post('/api/sessions/:id/hide', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const parsed = await readBoolBody(c, 'hidden');
    if ('error' in parsed) return c.json({ ok: false, error: parsed.error }, 400);
    await writeLane(() => store.setSessionHidden(id, parsed.value!));
    invalidateSessionsBase();
    broadcastSSE('sessions-changed', { kind: 'hide', id, on: parsed.value });
    return c.json({ ok: true, hidden: parsed.value });
  });

  app.delete('/api/sessions/:id', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const session = store.getSession(id);
    await writeLane(() => store.tombstoneSession(id, session?.sourceFile ?? null));
    invalidateSessionsBase();
    broadcastSSE('sessions-changed', { kind: 'deleted', id });
    return c.json({ ok: true });
  });

  app.post('/api/sessions/:id/restore', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    await writeLane(() => store.restoreSession(id));
    invalidateSessionsBase();
    // 墓碑已清,立刻补一轮扫描把 session 扫回来
    startSessionIndex(30, 'restore');
    broadcastSSE('sessions-changed', { kind: 'restored', id });
    return c.json({ ok: true });
  });

  app.get('/api/sessions/:id', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const session = store.getSession(id);
    if (!session) return c.json({ ok: false, error: 'unknown session' }, 404);
    // 跨实体关联:该 session 碰过的计划文件(对话 → 计划)
    const plans = store.planFilesForSession(id).slice(0, 10)
      .map((file) => ({ id: file.id, title: file.title, kind: file.kind, path: file.path }));
    return c.json({ ...session, plans });
  });

  registerMessageEvidenceRoutes(app, store);

  app.get('/api/sessions/:id/transcript', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const session = store.getSession(id);
    if (!session) return c.json({ ok: false, error: 'unknown session' }, 404);
    return c.json(await readTranscript(session));
  });

  // 文件 → 碰过它的 session(obelisk fileHistory 的对应物)
  app.get('/api/files/sessions', (c) => {
    const path = c.req.query('path')?.trim() ?? '';
    if (!path) return c.json({ ok: false, error: 'path is required' }, 400);
    return c.json({ path, sessions: store.fileTouchSessions(path) });
  });

  // session → 它碰过的文件时间线
  app.get('/api/sessions/:provider/:id/touches', (c) => {
    const sessionId = `${c.req.param('provider')}:${c.req.param('id')}`;
    const session = store.getSession(sessionId);
    if (!session) return c.json({ ok: false, error: 'unknown session' }, 404);
    return c.json({ sessionId, touches: store.listSessionTouches(sessionId) });
  });

  // session → 归因到的 commit(commit 归因第二环)
  app.get('/api/sessions/:provider/:id/commits', (c) => {
    const sessionId = `${c.req.param('provider')}:${c.req.param('id')}`;
    const session = store.getSession(sessionId);
    if (!session) return c.json({ ok: false, error: 'unknown session' }, 404);
    return c.json({ sessionId, commits: store.listSessionCommits(sessionId) });
  });

  // ── 项目页(IA 重设计第一步 + INV-2198 规范化归并 + INV-2208 短缓存)───

  let canonicalGroupsCache: { at: number; sig: string; groups: Array<CanonicalProjectGroup<Project>> } | null = null;
  const canonicalProjectGroups = (): Array<CanonicalProjectGroup<Project>> => {
    const raw = store.listProjects();
    const maxSeen = raw.length > 0 ? raw[0]!.lastSeenAt : 0;
    const sig = `${raw.length}:${maxSeen}:${raw[0]?.id ?? ''}`;
    const now = Date.now();
    if (canonicalGroupsCache && canonicalGroupsCache.sig === sig && now - canonicalGroupsCache.at < 15_000) {
      return canonicalGroupsCache.groups;
    }
    const groups = groupCanonicalProjects(raw);
    canonicalGroupsCache = { at: now, sig, groups };
    return groups;
  };

  const resolveCanonicalProject = (id: string): CanonicalProjectGroup<Project> | null => {
    const groups = canonicalProjectGroups();
    return groups.find((g) => g.primary.id === id || g.aliases.some((a) => a.id === id)) ?? null;
  };

  /** 列表聚合:projectActivity 行按规范化主项目分组聚合(跨别名 URL 按 sessionId 去重)。 */
  const projectAggregatesByGroup = (
    groups: Array<CanonicalProjectGroup<Project>>,
    since: number | null,
    until: number,
  ) => {
    const urlToPrimaryId = new Map<string, string>();
    for (const g of groups) {
      for (const u of g.aliasUrls) urlToPrimaryId.set(u, g.primary.id);
    }
    const byPrimary = new Map<string, {
      sessions: Set<string>;
      userSessions: Set<string>;
      workSessions: Set<string>;
      agents: Map<string, ProjectAgentStat>;
      lastActive: number;
      lastWorkActive: number;
    }>();
    for (const row of store.projectActivity(since, until)) {
      const primaryId = urlToPrimaryId.get(row.url);
      if (!primaryId) continue;
      let agg = byPrimary.get(primaryId);
      if (!agg) {
        agg = { sessions: new Set(), userSessions: new Set(), workSessions: new Set(), agents: new Map(), lastActive: 0, lastWorkActive: 0 };
        byPrimary.set(primaryId, agg);
      }
      if (row.updatedAt > agg.lastActive) agg.lastActive = row.updatedAt;
      if (row.role !== 'touch') {
        agg.workSessions.add(row.sessionId);
        if (row.updatedAt > agg.lastWorkActive) agg.lastWorkActive = row.updatedAt;
      }
      if (agg.sessions.has(row.sessionId)) continue; // 跨别名同 session 不重复计数
      agg.sessions.add(row.sessionId);
      const isUser = row.origin === 'user';
      if (isUser) agg.userSessions.add(row.sessionId);
      let agent = agg.agents.get(row.provider);
      if (!agent) {
        agent = { provider: row.provider, sessions: 0, userSessions: 0, automatedSessions: 0, tokens: 0, lastActive: null };
        agg.agents.set(row.provider, agent);
      }
      agent.sessions += 1;
      if (isUser) agent.userSessions += 1;
      else agent.automatedSessions += 1;
      agent.tokens += row.totalTokens;
      if (row.updatedAt > (agent.lastActive ?? 0)) agent.lastActive = row.updatedAt;
    }
    return byPrimary;
  };

  const countDistinctShas = (shasByUrl: Map<string, Set<string>>, urls: string[]): number => {
    const merged = new Set<string>();
    for (const u of urls) {
      const set = shasByUrl.get(u);
      if (!set) continue;
      for (const sha of set) merged.add(sha);
    }
    return merged.size;
  };

  const parseProjectDays = (raw: string | undefined): number | null => {
    if (!raw || raw === '30') return 30;
    if (raw === 'all' || raw === '0') return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 30;
    return Math.min(365, Math.max(1, Math.floor(n)));
  };

  type ProjectSortMode = 'commit_recent' | 'commits' | 'recent' | 'sessions';
  const parseProjectSort = (raw: string | undefined): ProjectSortMode => {
    if (raw === 'commits' || raw === 'recent' || raw === 'sessions' || raw === 'commit_recent') return raw;
    return 'commit_recent';
  };

  const sortProjectItems = (items: ProjectListItem[], mode: ProjectSortMode): ProjectListItem[] => {
    return items.sort((a, b) => {
      if (mode === 'commits') {
        return b.commitCount - a.commitCount
          || (b.totalCommitCount ?? 0) - (a.totalCommitCount ?? 0)
          || (b.lastActive ?? 0) - (a.lastActive ?? 0)
          || b.sessionCount - a.sessionCount;
      }
      if (mode === 'sessions') {
        return b.sessionCount - a.sessionCount
          || b.commitCount - a.commitCount
          || (b.lastActive ?? 0) - (a.lastActive ?? 0);
      }
      if (mode === 'recent') {
        return (b.lastActive ?? 0) - (a.lastActive ?? 0)
          || b.commitCount - a.commitCount
          || b.sessionCount - a.sessionCount;
      }
      // 默认 commit_recent:窗口内有 commit 的项目优先,组内按最近活跃倒排(INV-2206)
      const aHas = a.commitCount > 0 ? 1 : 0;
      const bHas = b.commitCount > 0 ? 1 : 0;
      return bHas - aHas
        || (b.lastActive ?? 0) - (a.lastActive ?? 0)
        || b.commitCount - a.commitCount
        || (b.totalCommitCount ?? 0) - (a.totalCommitCount ?? 0)
        || b.sessionCount - a.sessionCount;
    });
  };

  const toListItem = (
    group: CanonicalProjectGroup<Project>,
    agg: { sessions: Set<string>; userSessions: Set<string>; workSessions?: Set<string>; agents: Map<string, ProjectAgentStat>; lastActive: number; lastWorkActive?: number } | undefined,
    commitCount: number,
    commitSource: 'provenance' | 'session_commits',
    requirementCount: number | null,
    totalCommitCount?: number,
  ): ProjectListItem => ({
    ...group.primary,
    sessionCount: agg?.sessions.size ?? 0,
    userSessionCount: agg?.userSessions.size ?? 0,
    ...(agg?.workSessions ? { workSessionCount: agg.workSessions.size } : {}),
    agents: [...(agg?.agents.values() ?? [])].sort((a, b) => b.sessions - a.sessions || a.provider.localeCompare(b.provider)),
    lastActive: (agg?.lastWorkActive || agg?.lastActive) || null,
    commitCount,
    commitSource,
    ...(totalCommitCount != null && totalCommitCount > 0 ? { totalCommitCount } : {}),
    requirementCount,
    hasGit: group.hasGit,
    isToolRepo: group.isToolRepo,
    aliasUrls: group.aliasUrls,
    aliasNames: group.aliasNames,
  });

  app.get('/api/projects', (c) => {
    const days = parseProjectDays(c.req.query('days'));
    const sortMode = parseProjectSort(c.req.query('sort'));
    const codeOnly = c.req.query('codeOnly') === '1' || c.req.query('codeOnly') === 'true';
    const now = Date.now();
    const since = days != null ? now - days * 86_400_000 : null;
    const groups = canonicalProjectGroups();
    const aggregates = projectAggregatesByGroup(groups, since, now);
    const provShas = store.projectProvenanceShas(since);
    const allProvShas = since != null ? store.projectProvenanceShas(null) : provShas;
    const sessShas = store.projectCommitShas(since);
    const requirementCounts = store.projectRequirementCounts(since);
    const allItems = sortProjectItems(groups.map((group) => {
      const provCount = countDistinctShas(provShas, group.aliasUrls);
      const totalProvCount = countDistinctShas(allProvShas, group.aliasUrls);
      const commitSource = (provCount > 0 || totalProvCount > 0) ? 'provenance' : 'session_commits';
      const commitCount = commitSource === 'provenance' ? provCount : countDistinctShas(sessShas, group.aliasUrls);
      let reqCount = 0;
      for (const u of group.aliasUrls) reqCount += requirementCounts.get(u) ?? 0;
      return toListItem(group, aggregates.get(group.primary.id), commitCount, commitSource, reqCount, totalProvCount);
    }), sortMode);
    // 仅看活跃代码仓(INV-2206):
    // 1) 始终折叠只读依赖缓存/SDK/Agent 内部目录(如 ~/.cargo, ~/.codex/memories, esp-idf)
    // 2) 非工具仓保留:有 commit(窗口内或全量考古缓存),或真实在仓内工作且有用户对话(排除 0 commit 仅顺带 touch / 仅子代理读过的外部仓)
    const projects = codeOnly
      ? allItems.filter((p) => !p.isToolRepo && (
        p.commitCount > 0
        || (p.totalCommitCount ?? 0) > 0
        || (Boolean(p.hasGit) && (p.workSessionCount ?? 0) > 0 && p.userSessionCount > 0)
      ))
      : allItems;
    return c.json({ days: days ?? 'all', sort: sortMode, since, until: now, totalProjects: allItems.length, projects });
  });

  app.get('/api/projects/:id', (c) => {
    const days = parseProjectDays(c.req.query('days'));
    const now = Date.now();
    const since = days != null ? now - days * 86_400_000 : null;
    const group = resolveCanonicalProject(c.req.param('id'));
    if (!group) return c.json({ ok: false, error: 'unknown project' }, 404);
    const sessions = store.projectSessionsForUrls(group.aliasUrls, since, now);
    // 单仓按需查询(INV-2197) + 多别名归并(INV-2198) + 广播 touch 过滤(INV-2200)
    const sessionById = new Map(sessions.map((session) => [session.id, session]));
    const requirements = store.listRequirementsForRepos(group.aliasUrls)
      .map((req) => {
        const session = sessionById.get(req.sessionId) ?? store.getSession(req.sessionId);
        if (!session) return null;
        const ts = req.ts ?? session.updatedAt;
        if ((since != null && ts < since) || ts >= now) return null;
        return {
          id: req.id,
          text: req.text,
          originLevel: req.originLevel,
          sessionId: session.id,
          provider: session.provider,
          updatedAt: session.updatedAt,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => b.updatedAt - a.updatedAt);

    const agg = {
      sessions: new Set<string>(),
      userSessions: new Set<string>(),
      agents: new Map<string, ProjectAgentStat>(),
      lastActive: 0,
    };
    for (const s of sessions) {
      agg.sessions.add(s.id);
      const isUser = (s.origin ?? 'user') === 'user';
      if (isUser) agg.userSessions.add(s.id);
      let agent = agg.agents.get(s.provider);
      if (!agent) {
        agent = { provider: s.provider, sessions: 0, userSessions: 0, automatedSessions: 0, tokens: 0, lastActive: null };
        agg.agents.set(s.provider, agent);
      }
      agent.sessions += 1;
      if (isUser) agent.userSessions += 1;
      else agent.automatedSessions += 1;
      agent.tokens += s.totalTokens;
      if (s.updatedAt > (agent.lastActive ?? 0)) agent.lastActive = s.updatedAt;
      if (s.updatedAt > agg.lastActive) agg.lastActive = s.updatedAt;
    }
    const commits = store.projectCommitsForUrls(group.aliasUrls, since);
    const provCount = countDistinctShas(store.projectProvenanceShas(since), group.aliasUrls);
    const totalProvCount = since != null ? countDistinctShas(store.projectProvenanceShas(null), group.aliasUrls) : provCount;
    const commitSource = (provCount > 0 || totalProvCount > 0) ? 'provenance' : 'session_commits';
    const commitCount = commitSource === 'provenance' ? provCount : commits.length;
    return c.json({
      ...toListItem(group, agg, commitCount, commitSource, requirements.length, totalProvCount),
      sessions,
      requirements,
      commits,
      // 跨实体关联:项目下的计划文件(项目 → 计划;身份 = 合并后的 repo urls 对齐)
      plans: store.planFilesForRepos(group.aliasUrls).slice(0, 30)
        .map((file) => ({ id: file.id, title: file.title, kind: file.kind, path: file.path, lastSeenAt: file.lastSeenAt }))
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt),
    });
  });

  // 项目 Commit 级多 Agent 与模型归因历史(INV-2195):
  // GET 默认纯读 L1 缓存,不阻塞 UI;传 scan=1/refresh=1 或 POST /scan 时单飞执行增量扫描。
  const historyScansInFlight = new Map<string, Promise<ReturnType<typeof analyzeRepoHistory>>>();

  const parseHistoryDays = (raw: string | undefined): number | null => {
    if (!raw || raw === '30') return 30;
    if (raw === 'all' || raw === '0') return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 30;
    return Math.min(3650, Math.floor(n));
  };

  /** 默认每页返回 120 条 commit 明细(summary 仍基于全量计算);传 0/all 返回全量(INV-2198)。 */
  const parseHistoryLimit = (raw: string | undefined): number | null => {
    if (raw == null || raw === '') return 120;
    if (raw === 'all' || raw === '0') return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.min(2000, Math.floor(n));
  };

  const runHistoryScan = (
    group: CanonicalProjectGroup<Project>,
    days: number | null,
    refresh: boolean,
  ): Promise<ReturnType<typeof analyzeRepoHistory>> => {
    const project = group.primary;
    const key = `${project.id}:${days ?? 'all'}:${refresh ? 1 : 0}`;
    const existing = historyScansInFlight.get(key);
    if (existing) return existing;
    const task = (async () => {
      if (!project.root || !existsSync(resolve(project.root, '.git'))) {
        return readCachedRepoHistory(
          store,
          { repoUrl: project.url, repoRoot: project.root, repoName: project.name },
          days,
          { aliasUrls: group.aliasUrls },
        );
      }
      // 生产文件库走单飞子进程(遵循 AGENTS.md §2.3:不阻塞 SSE/HTTP,且扫描峰值内存随子进程退出立刻归还 OS);
      // 内存测试库回退进程内执行。
      const dbFile = store.dbFilename;
      const useSubprocess = Boolean(dbFile && dbFile !== ':memory:');
      if (useSubprocess) {
        const args = [
          'repo-history',
          project.root,
          ...(days == null ? ['--all'] : ['--days', String(days)]),
          ...(refresh ? ['--refresh'] : []),
          '--db',
          dbFile,
        ];
        const child = spawnScan(args);
        const exitCode = await child.exited;
        if (exitCode !== 0) {
          throw new Error(`repo-history 子进程扫描失败(exit ${exitCode})`);
        }
        return readCachedRepoHistory(
          store,
          { repoUrl: project.url, repoRoot: project.root, repoName: project.name },
          days,
          { aliasUrls: group.aliasUrls },
        );
      }
      return analyzeRepoHistory(store, {
        repoUrl: project.url,
        repoRoot: project.root,
        repoName: project.name,
        aliasUrls: group.aliasUrls,
        extraTokens: group.aliasNames,
        days,
        refresh,
      });
    })().finally(() => {
      historyScansInFlight.delete(key);
    });
    historyScansInFlight.set(key, task);
    return task;
  };

  app.get('/api/projects/:id/history', async (c) => {
    const group = resolveCanonicalProject(c.req.param('id'));
    if (!group) return c.json({ ok: false, error: 'unknown project' }, 404);
    const project = group.primary;
    const days = parseHistoryDays(c.req.query('days'));
    const limit = parseHistoryLimit(c.req.query('limit'));
    const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    const scan = refresh || c.req.query('scan') === '1' || c.req.query('scan') === 'true';
    if (!scan) {
      return c.json(readCachedRepoHistory(
        store,
        { repoUrl: project.url, repoRoot: project.root, repoName: project.name },
        days,
        { aliasUrls: group.aliasUrls, limit },
      ));
    }
    try {
      const report = await runHistoryScan(group, days, refresh);
      return c.json(sliceHistoryReport(report, limit));
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : 'history scan failed' }, 500);
    }
  });

  app.post('/api/projects/:id/history/scan', async (c) => {
    const group = resolveCanonicalProject(c.req.param('id'));
    if (!group) return c.json({ ok: false, error: 'unknown project' }, 404);
    let body: { days?: string | number | null; refresh?: boolean; limit?: string | number | null } = {};
    try {
      body = (await c.req.json()) as typeof body;
    } catch { /* 空 body 允许 */ }
    const days = body.days === null || body.days === 'all' || body.days === 0
      ? null
      : parseHistoryDays(body.days != null ? String(body.days) : c.req.query('days'));
    const limit = parseHistoryLimit(body.limit != null ? String(body.limit) : c.req.query('limit'));
    const refresh = Boolean(body.refresh);
    try {
      const report = await runHistoryScan(group, days, refresh);
      return c.json(sliceHistoryReport(report, limit));
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : 'history scan failed' }, 500);
    }
  });

  // commit → 关联 session 反查(支持短 sha 前缀)
  app.get('/api/commits/:sha/sessions', (c) => {
    const sha = c.req.param('sha').trim();
    if (!sha) return c.json({ ok: false, error: 'sha is required' }, 400);
    const rows = store.sessionsForCommit(sha).map((row) => {
      const session = store.getSession(row.sessionId);
      return { ...row, title: session?.title ?? null, provider: session?.provider ?? null };
    });
    return c.json({ sha, sessions: rows });
  });

  // Launch 边:谁发起了这个 session / 它发起了谁(对端悬空也返回)
  app.get('/api/sessions/:provider/:id/links', (c) => {
    const sessionId = `${c.req.param('provider')}:${c.req.param('id')}`;
    const session = store.getSession(sessionId);
    if (!session) return c.json({ ok: false, error: 'unknown session' }, 404);
    return c.json({ sessionId, ...store.linksForSession(sessionId) });
  });

  // ── 需求实体(ia-redesign §1.5 / §2.3)──────────────────────────

  const parseBoundedLimit = (raw: string | undefined, defaultLimit: number, maxLimit = 5000): number | null => {
    if (raw == null || raw === '') return defaultLimit;
    if (raw === '0' || raw === 'all') return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.min(maxLimit, Math.floor(n));
  };

  app.get('/api/requirements', (c) => {
    const days = Math.min(365, Math.max(1, Number(c.req.query('days') ?? 30) || 30));
    const project = c.req.query('project')?.trim() || null;
    const provider = c.req.query('provider')?.trim() || null;
    const level = c.req.query('level')?.trim() || null;
    const limit = parseBoundedLimit(c.req.query('limit'), 500, 5000);
    const now = Date.now();
    const since = now - days * 86_400_000;
    const sessions = new Map(store.listSessionRows().map((row) => [row.id, row]));
    interface Item extends RequirementRecord {
      provider: string;
      updatedAt: number;
      repoNames: string[];
    }
    const items: Item[] = [];
    for (const req of store.listRequirements()) {
      const session = sessions.get(req.sessionId);
      if (!session) continue; // 悬空(session 被清)防御
      const ts = req.ts ?? session.updatedAt;
      if (ts < since || ts >= now) continue;
      items.push({
        ...req,
        provider: session.provider,
        updatedAt: session.updatedAt,
        repoNames: req.repos.map((url) => nameOfUrl(url)),
      });
    }
    // facet 惯例(c8ed083):各维度计数互不吃对方的选择
    const byProvider = new Map<string, number>();
    const byLevel = new Map<string, number>();
    const sortDesc = (a: [string, number], b: [string, number]) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]));
    const projectFacetSource = items
      .filter((item) => (!provider || item.provider === provider) && (!level || item.originLevel === level));
    const providerFacetSource = items
      .filter((item) => (!project || item.repoNames.includes(project)) && (!level || item.originLevel === level));
    const levelFacetSource = items
      .filter((item) => (!project || item.repoNames.includes(project)) && (!provider || item.provider === provider));
    const projectCounts = new Map<string, number>();
    for (const item of projectFacetSource) for (const name of item.repoNames) projectCounts.set(name, (projectCounts.get(name) ?? 0) + 1);
    for (const item of providerFacetSource) byProvider.set(item.provider, (byProvider.get(item.provider) ?? 0) + 1);
    for (const item of levelFacetSource) byLevel.set(item.originLevel, (byLevel.get(item.originLevel) ?? 0) + 1);
    const filtered = items.filter((item) => (
      (!project || item.repoNames.includes(project))
      && (!provider || item.provider === provider)
      && (!level || item.originLevel === level)
    )).sort((a, b) => (b.ts ?? b.updatedAt) - (a.ts ?? a.updatedAt));
    const sliced = limit != null && filtered.length > limit ? filtered.slice(0, limit) : filtered;
    return c.json({
      days,
      since,
      until: now,
      total: filtered.length,
      truncated: sliced.length < filtered.length,
      requirements: sliced,
      byProject: [...projectCounts.entries()].sort(sortDesc).map(([name, count]) => ({ name, count })),
      byProvider: [...byProvider.entries()].sort(sortDesc).map(([name, count]) => ({ name, count })),
      byLevel: [...byLevel.entries()].sort(sortDesc).map(([name, count]) => ({ name, count })),
    });
  });

  app.get('/api/requirements/:id', (c) => {
    const id = c.req.param('id');
    const req = store.requirementById(id);
    if (!req) return c.json({ ok: false, error: 'unknown requirement' }, 404);
    const session = store.getSession(req.sessionId);
    if (!session) return c.json({ ok: false, error: 'session missing' }, 404);
    // span:本条需求 seq → 下一条需求 seq(推断退化实体 seq=-1 → 覆盖全 session)
    const sameSession = store.listRequirements()
      .filter((row) => row.sessionId === req.sessionId && row.seq > req.seq)
      .sort((a, b) => a.seq - b.seq);
    const next = sameSession[0] ?? null;
    const fromSeq = req.seq >= 0 ? req.seq : 0;
    const touches = store.spanTouches(req.sessionId, fromSeq, next ? next.seq : null);
    const files = new Map<string, { path: string; ops: Set<string>; count: number; lastTs: number | null }>();
    for (const touch of touches) {
      const entry = files.get(touch.filePath) ?? { path: touch.filePath, ops: new Set<string>(), count: 0, lastTs: null };
      entry.ops.add(touch.op);
      entry.count += 1;
      if (touch.ts != null && (entry.lastTs == null || touch.ts > entry.lastTs)) entry.lastTs = touch.ts;
      files.set(touch.filePath, entry);
    }
    const fileList = [...files.values()]
      .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path))
      .slice(0, 30)
      .map((entry) => ({ path: entry.path, ops: [...entry.ops], count: entry.count }));
    // span 内 commit:ts 落在本条需求与下一条需求之间
    const fromTs = req.ts ?? session.startedAt ?? session.updatedAt;
    const toTs = next?.ts ?? Number.POSITIVE_INFINITY;
    const commits = store.listSessionCommits(req.sessionId)
      .filter((commit) => commit.ts != null && commit.ts >= fromTs && commit.ts < toTs)
      .map((commit) => ({
        sha: commit.sha,
        summary: commit.summary,
        kind: commit.kind,
        pushed: commit.pushed,
        ts: commit.ts,
      }));
    return c.json({
      requirement: { ...req, repoNames: req.repos.map((url) => nameOfUrl(url)) },
      session: {
        id: session.id,
        provider: session.provider,
        title: session.title,
        cwd: session.cwd,
        updatedAt: session.updatedAt,
      },
      filesTotal: files.size,
      files: fileList,
      commits,
      nextRequirementId: next?.id ?? null,
      // 跨实体关联:span 内触碰的计划文件(需求 → 计划)
      plans: store.planFilesForRequirement(req.sessionId, fromSeq, next ? next.seq : null)
        .slice(0, 10)
        .map((file) => ({ id: file.id, title: file.title, kind: file.kind, path: file.path })),
    });
  });

  // ── 计划态实体(计划研究 §5:PlanFile + 快照 + TodoWrite)─────────
  // 注意路由名:/api/plans 已被额度 plan 占用,这里用 /api/planfiles。

  app.get('/api/planfiles', (c) => {
    const days = Math.min(365, Math.max(1, Number(c.req.query('days') ?? 30) || 30));
    const limit = parseBoundedLimit(c.req.query('limit'), 300, 5000);
    // 筛选下推服务端,先筛选后切片;repo 是仓库短名,桶名与匹配规则见 planRepoNameOf
    const repo = c.req.query('repo')?.trim() || null;
    const kind = c.req.query('kind')?.trim() || null;
    const now = Date.now();
    const since = now - days * 86_400_000;
    // 活跃口径 = 文件 mtime(最新快照),单次 SQL 联查消除 2×N+1 快照查询(INV-2208);
    // byRepo/byKind 按整个时间窗口算,不受 limit 影响(INV-2320)
    const { total, byRepo, byKind, plans: rows } = store.listPlanFilesSummary(since, limit, { repo, kind });
    const plans = rows.map((plan) => ({
      ...plan,
      goal: plan.goal ? plan.goal.slice(0, 400) : null,
    }));
    return c.json({ days, since, until: now, total, truncated: plans.length < total, byRepo, byKind, plans });
  });

  app.get('/api/planfiles/:id', (c) => {
    const plan = store.listPlanFiles().find((row) => row.id === c.req.param('id'));
    if (!plan) return c.json({ ok: false, error: 'unknown plan' }, 404);
    const snapshots = store.planSnapshots(plan.id, 60);
    // 归因桥(thin-observer 缺的一层):谁在推进(触碰 session)+ 为什么(需求)
    // + 产出(commit)+ 项目(跨页跳转)
    const sessions = store.sessionsTouchingPath(plan.path).map((session) => {
      const req = store.firstRequirementBySession().get(session.id);
      return {
        ...session,
        requirement: req ? { id: req.id, text: req.text, originLevel: req.originLevel } : null,
      };
    });
    return c.json({
      plan: { ...plan, goal: plan.goal ? plan.goal.slice(0, 2000) : null },
      snapshots,
      sessions,
      requirements: store.requirementsForPath(plan.path).slice(0, 20),
      commits: store.commitsForPath(plan.path).slice(0, 20),
      project: plan.repo ? store.projectByRepo(plan.repo) : null,
    });
  });

  app.get('/api/sessions/:id/todos', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const session = store.getSession(id);
    if (!session) return c.json({ ok: false, error: 'unknown session' }, 404);
    return c.json({ sessionId: id, todos: store.todoSnapshotsForSession(id) });
  });

  // ④ 尾总结(assistant 自报,message_inferred)+ ⑤ 对账素材(该 session
  // 的归因 commit 数):自报完成与外部证据的并排入口
  app.get('/api/sessions/:id/notes', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const session = store.getSession(id);
    if (!session) return c.json({ ok: false, error: 'unknown session' }, 404);
    return c.json({
      sessionId: id,
      notes: store.progressNotesForSession(id),
      commitCount: store.listSessionCommits(id).length,
    });
  });

  // ── Handoff(§1.7/§2.5:指针 + 摘要,三通道交付)──────────────────

  const handoffLink = (type: string, id: string): string =>
    `http://localhost:${cfg.port}/#${type === 'planfile' ? 'planfiles' : type === 'session' ? 'sessions' : 'requirements'}/${encodeURIComponent(id)}`;

  // 额度感知交接(INV-1427):每个可注入 provider 的窗口快照,供面板按可用度
  // 展示与排序。不同订阅的额度单位不等价,只展示真实窗口与重置时间,不折算。
  // availability: ok(任一窗口 <80%) / tight(任一窗口 ≥80%) / unknown(无窗口数据)。
  const handoffProviderQuota = () => {
    const overview = buildOverview(store, cfg.plans, Date.now(), { includeForecast: false });
    return handoffProviders().map((provider) => {
      const adapters = provider === 'factory' ? ['factory', 'droid'] : [provider];
      const plans = overview.plans.filter((plan) => plan.enabled && adapters.includes(plan.adapter));
      const windows = plans.flatMap((plan) => (plan.windows ?? []).map((win) => ({
        plan: plan.slug,
        label: win.label,
        percentage: win.percentage,
        used: win.used,
        total: win.total,
        unit: win.unit,
        resetAt: win.resetAt,
        note: win.note,
      })));
      if (windows.length === 0) {
        return { provider, availability: 'unknown' as const, quotaLabel: plans.length > 0 ? '无窗口数据' : '未配置额度源', windows };
      }
      const tightest = windows.reduce((acc, win) => ((win.percentage ?? -1) > (acc.percentage ?? -1) ? win : acc));
      const pct = tightest.percentage;
      const availability = pct == null ? 'unknown' as const : pct >= 80 ? 'tight' as const : 'ok' as const;
      const resetMins = tightest.resetAt != null ? Math.round((tightest.resetAt - Date.now()) / 60_000) : null;
      const quotaLabel = `${tightest.label} ${pct != null ? `${Math.round(pct)}%` : '?'}`
        + (resetMins != null && resetMins > 0 ? (resetMins >= 60 ? ` · ${Math.floor(resetMins / 60)}h${resetMins % 60}m 重置` : ` · ${resetMins}m 重置`) : '');
      return { provider, availability, quotaLabel, windows };
    });
  };

  /** 已配置 LLM 时合成交接摘要头;失败退化纯证据包,错误带回给前端提示。 */
  const withLlmSummary = async (pkg: ReturnType<typeof buildHandoffPackage>): Promise<{
    pkg: NonNullable<ReturnType<typeof buildHandoffPackage>>;
    summaryError: string | null;
  }> => {
    if (!pkg || !cfg.llm?.provider) return { pkg: pkg!, summaryError: null };
    const summary = await synthesizeHandoffSummary(pkg, cfg.llm);
    if (!summary) return { pkg, summaryError: 'AI 摘要生成失败,已退化为纯证据包' };
    return { pkg: withSummary(pkg, summary), summaryError: null };
  };

  /** 交接"最近对话"段的预算(INV-916):显式给出才加,范围同 MCP。 */
  const handoffTailChars = (value: unknown): number | undefined | null => {
    if (value === undefined || value === null || value === '') return undefined;
    const n = Number(value);
    return Number.isInteger(n) && n >= 2_000 && n <= 16_000 ? n : null;
  };

  app.get('/api/handoff/:type/:id', async (c) => {
    const type = c.req.param('type') as 'session' | 'requirement' | 'planfile';
    const id = decodeURIComponent(c.req.param('id'));
    const tailChars = handoffTailChars(c.req.query('tail_chars'));
    if (tailChars === null) return c.json({ ok: false, error: 'tail_chars must be an integer 2000..16000' }, 400);
    const raw = buildHandoffPackage(store, type, id, handoffLink(type, id), { tailChars });
    if (!raw) return c.json({ ok: false, error: 'unknown source' }, 404);
    const { pkg, summaryError } = await withLlmSummary(raw);
    return c.json({
      ...pkg,
      deepLink: handoffLink(type, id),
      providers: handoffProviders(),
      providerQuota: handoffProviderQuota(),
      history: store.handoffsFor(type, id),
      llmUsed: !!cfg.llm?.provider,
      summaryError,
    });
  });

  app.post('/api/handoff/:type/:id/deliver', async (c) => {
    const type = c.req.param('type') as 'session' | 'requirement' | 'planfile';
    const id = decodeURIComponent(c.req.param('id'));
    const body = await c.req.json().catch(() => ({})) as {
      mode?: 'file' | 'agent'; provider?: string; targetDir?: string; tailChars?: number;
    };
    const tailChars = handoffTailChars(body.tailChars);
    if (tailChars === null) return c.json({ ok: false, error: 'tailChars must be an integer 2000..16000' }, 400);
    const raw = buildHandoffPackage(store, type, id, handoffLink(type, id), { tailChars });
    if (!raw) return c.json({ ok: false, error: 'unknown source' }, 404);
    const { pkg, summaryError } = await withLlmSummary(raw);
    const mode = body.mode === 'agent' ? 'agent' : 'file';
    const result = await deliverHandoff(store, pkg, {
      mode,
      provider: body.provider,
      targetDir: body.targetDir,
    });
    return c.json({ ...result, summaryError }, result.ok ? 200 : 400);
  });

  // ── 经验卡(INV-485):约束/决定/失败尝试的人工证据沉淀 ─────────────
  // 创建永远落 candidate;reviewed 是唯一人工晋级路径,无来源的卡不允许晋级。
  // 来源类别(INV-3647)只是标注谁写下的:表单不传为 null,agent 自报的候选由
  // CLI 导入为 agent_inferred;它不改状态机,也不拦晋级。

  const KNOWLEDGE_KINDS = ['constraint', 'decision', 'failed-attempt'] as const;

  app.get('/api/knowledge/cards', (c) => {
    const view = String(c.req.query('view') ?? 'effective');
    const allowed = ['effective', 'candidate', 'reviewed', 'rejected', 'all'];
    if (!allowed.includes(view)) return c.json({ ok: false, error: `view 必须是:${allowed.join('/')}` }, 400);
    return c.json({
      ok: true,
      view,
      cards: store.listKnowledgeCards({
        view: view as 'effective' | 'candidate' | 'reviewed' | 'rejected' | 'all',
        repo: c.req.query('repo')?.trim() || undefined,
        q: c.req.query('q')?.trim() || undefined,
        limit: Number(c.req.query('limit') ?? 50) || 50,
      }),
      counts: store.knowledgeCardCounts(),
    });
  });

  // ── 经验图谱(INV-2169):合成经 scanQueue 单飞子进程;节点只读直查 ──

  app.get('/api/experience/nodes', (c) => {
    const includeSuperseded = c.req.query('include_superseded') === '1' || c.req.query('include_superseded') === 'true';
    const repo = c.req.query('repo')?.trim() || undefined;
    return c.json({
      ok: true,
      nodes: store.listExperienceNodes({ repo, includeSuperseded, limit: 100 }),
      lastSynthesis: experienceSynthLast,
      error: experienceSynthError,
    });
  });

  app.post('/api/experience/synthesize', (c) => {
    // 有 body 就解析,无 body 也允许(默认参数触发)
    return c.req.json().catch(() => ({})).then((raw: { maxNodes?: number; confirm?: boolean } | null) => {
      const maxNodes = Number.isInteger(raw?.maxNodes) && (raw!.maxNodes as number) > 0 ? raw!.maxNodes as number : undefined;
      startExperienceSynthesis('page', maxNodes, raw?.confirm === true);
      return c.json({ ok: true, queued: true, maxNodes: maxNodes ?? 15, confirm: raw?.confirm === true });
    });
  });

  // ── Agent 记忆(INV-3747):只读检索出口。记忆恒为 agent 自报,响应里固定带标注;
  // 隐藏/墓碑会话关联的条目不返回。全文读取用 /api/agent-memories/:id。

  app.get('/api/agent-memories', (c) => {
    const q = c.req.query('q')?.trim() ?? '';
    const provider = c.req.query('provider')?.trim() || undefined;
    if (provider && provider !== 'claude' && provider !== 'codex') {
      return c.json({ ok: false, error: 'provider 必须是:claude/codex' }, 400);
    }
    const limit = Math.max(1, Math.min(100, Number(c.req.query('limit') ?? 30) || 30));
    const hits = q ? searchAgentMemories(store, q, { provider: provider as 'claude' | 'codex' | undefined, limit }) : [];
    return c.json({
      ok: true,
      notice: AGENT_MEMORY_NOTICE,
      hits: hits.map((hit) => ({ ...hit, provenance: memoryProvenance(store, hit) })),
    });
  });

  app.get('/api/agent-memories/:id', (c) => {
    const memory = store.agentMemoryByIdOrPath(c.req.param('id'));
    if (!memory || !isAgentMemoryVisible(store, memory)) {
      return c.json({ ok: false, error: '找不到记忆条目(不存在,或其关联会话已隐藏/删除)' }, 404);
    }
    return c.json({ ok: true, notice: AGENT_MEMORY_NOTICE, memory: { ...memory, provenance: memoryProvenance(store, memory) } });
  });

  app.post('/api/knowledge/cards', async (c) => {
    const body = await c.req.json().catch(() => null) as {
      kind?: string; problem?: string; action?: string; preconditions?: string;
      repo?: string; scopePaths?: string[]; repoRevision?: string; versionRange?: string;
      sourceRefs?: Array<{ ref?: string; note?: string }>; expiresAt?: number | null;
      sourceClass?: string;
    } | null;
    const kind = KNOWLEDGE_KINDS.find((k) => k === body?.kind);
    if (!kind) return c.json({ ok: false, error: `kind 必须是:${KNOWLEDGE_KINDS.join('/')}` }, 400);
    const problem = body?.problem?.trim() ?? '';
    const action = body?.action?.trim() ?? '';
    if (!problem || !action) return c.json({ ok: false, error: 'problem 与 action 必填(什么情况 / 什么结论)' }, 400);
    const sourceClass = body?.sourceClass == null ? null : knowledgeSourceClassOf(body.sourceClass);
    if (body?.sourceClass != null && !sourceClass) {
      return c.json({ ok: false, error: `sourceClass 必须是:${KNOWLEDGE_SOURCE_CLASSES.join('/')}(不传 = 来源未标注)` }, 400);
    }
    const sourceRefs = (body?.sourceRefs ?? [])
      .filter((ref) => typeof ref?.ref === 'string' && ref.ref.trim())
      .map((ref) => ({ ref: ref.ref!.trim(), note: ref.note?.trim() || undefined }));
    if (sourceRefs.length === 0) {
      return c.json({ ok: false, error: 'sourceRefs 必填:经验卡必须带可回溯来源(session/需求/commit)' }, 400);
    }
    const expiresAt = typeof body?.expiresAt === 'number' && body.expiresAt > Date.now() ? body.expiresAt : null;
    const card = await writeLane(() => store.upsertKnowledgeCard({
      id: '',
      kind,
      problem,
      action,
      preconditions: body?.preconditions?.trim() || null,
      repo: body?.repo?.trim() || null,
      scopePaths: Array.isArray(body?.scopePaths) ? body!.scopePaths!.filter((p) => typeof p === 'string' && p) : [],
      repoRevision: body?.repoRevision?.trim() || null,
      versionRange: body?.versionRange?.trim() || null,
      sourceRefs,
      counterexamples: [],
      status: 'candidate', // 创建即候选,状态不接收外部传入
      sourceClass,
      reviewer: null,
      reviewedAt: null,
      expiresAt,
      createdAt: 0,
      updatedAt: 0,
    }));
    return c.json({ ok: true, card }, 201);
  });

  app.post('/api/knowledge/cards/:id/status', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null) as { status?: string; reviewer?: string } | null;
    const status = body?.status;
    if (status !== 'reviewed' && status !== 'rejected' && status !== 'candidate') {
      return c.json({ ok: false, error: 'status 必须是:reviewed/rejected/candidate' }, 400);
    }
    if (status === 'reviewed') {
      const card = store.knowledgeCardById(id);
      if (!card) return c.json({ ok: false, error: 'unknown card' }, 404);
      if (card.sourceRefs.length === 0) {
        return c.json({ ok: false, error: '没有来源证据的卡不能晋级 reviewed' }, 400);
      }
      if (!body?.reviewer?.trim()) {
        return c.json({ ok: false, error: 'reviewer 必填(人工审核署名)' }, 400);
      }
    }
    const card = await writeLane(() => store.updateKnowledgeCardStatus(id, status, body?.reviewer?.trim() || null));
    if (!card) return c.json({ ok: false, error: 'unknown card' }, 404);
    return c.json({ ok: true, card });
  });

  app.post('/api/knowledge/cards/:id/counterexamples', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null) as { text?: string; source?: string } | null;
    const text = body?.text?.trim() ?? '';
    if (!text) return c.json({ ok: false, error: 'text 必填(反例描述)' }, 400);
    const card = await writeLane(() => store.addKnowledgeCardCounterexample(id, { text, source: body?.source?.trim() || undefined }));
    if (!card) return c.json({ ok: false, error: 'unknown card' }, 404);
    return c.json({ ok: true, card });
  });

  // ── LLM 配置(provider = 已配置 key 的;model 自由填)─────────────

  app.get('/api/llm/config', (c) => {
    return c.json({
      llm: cfg.llm ?? null,
      providers: llmProviderStatus(),
    });
  });

  // ── 设置:plans 增删改 + auth key(多账号入口)──────────────────

  app.get('/api/config', (c) => {
    return c.json({
      plans: cfg.plans,
      adapters: registeredAdapters(),
      credentials: readAllCredentialIds(),
    });
  });

  app.put('/api/config/plans', async (c) => {
    const body = await c.req.json().catch(() => null) as {
      slug?: string; name?: string; adapter?: string;
      enabled?: boolean; hidden?: boolean; pollIntervalSec?: number; credRef?: string | null;
    } | null;
    if (!body?.slug || !/^[0-9a-z_-]{1,32}$/i.test(body.slug)) {
      return c.json({ ok: false, error: 'slug 必填(字母数字-_，≤32 字符)' }, 400);
    }
    if (!body.adapter || !registeredAdapters().includes(body.adapter)) {
      return c.json({ ok: false, error: `adapter 必须是:${registeredAdapters().join('/')}` }, 400);
    }
    const existing = cfg.plans.find((plan) => plan.slug === body.slug);
    const enabled = body.enabled ?? existing?.enabled ?? true;
    // hidden 是展示态,保存体没带就沿用。两种情况不保留(INV-3307):停用时(停用本身
    // 就不显示,再挂一个「已隐藏」只会让人误会)和重新启用时(启用 = 恢复显示,否则
    // 启用后首页与菜单栏都不出现,像没启用成功)。
    const keepHidden = enabled
      && existing?.enabled !== false
      && (body.hidden ?? existing?.hidden ?? false);
    const next: PlanConfig = {
      slug: body.slug,
      name: body.name?.trim() || body.slug,
      adapter: body.adapter,
      enabled,
      ...(keepHidden ? { hidden: true } : {}),
      pollIntervalSec: Math.max(15, body.pollIntervalSec ?? existing?.pollIntervalSec ?? 60),
      credRef: body.credRef ?? existing?.credRef ?? null,
      extra: existing?.extra ?? {},
    };
    cfg.plans = existing
      ? cfg.plans.map((plan) => (plan.slug === body.slug ? next : plan))
      : [...cfg.plans, next];
    savePlansConfig(cfg.plans, cfg.backfilledAdapters);
    // enabled 是运行时字段(启动同步以库为准,syncPlan 不写):显式保存必须落库,
    // 否则调度器照旧轮询——设置页「停用」曾只改了 config.json(INV-3292)
    await writeLane(() => {
      store.syncPlan(next);
      store.updatePlanRuntime(next.slug, { enabled: next.enabled });
    });
    scheduler.syncPlanEnabled(next.slug);
    return c.json({ ok: true, plans: cfg.plans });
  });

  app.delete('/api/config/plans/:slug', async (c) => {
    const slug = c.req.param('slug');
    if (!cfg.plans.some((plan) => plan.slug === slug)) {
      return c.json({ ok: false, error: 'unknown plan' }, 404);
    }
    cfg.plans = cfg.plans.filter((plan) => plan.slug !== slug);
    savePlansConfig(cfg.plans, cfg.backfilledAdapters);
    await writeLane(() => store.deletePlan(slug));
    scheduler.syncPlanEnabled(slug);
    return c.json({ ok: true, plans: cfg.plans });
  });

  // 隐藏 / 恢复显示(INV-3307):展示态由 daemon 保存,首页卡片与菜单栏下拉读同一份
  // (/api/overview 的 hidden)。只影响展示:不动 enabled,轮询照常。
  app.put('/api/plans/:slug/hidden', async (c) => {
    const slug = c.req.param('slug');
    const plan = cfg.plans.find((row) => row.slug === slug);
    if (!plan) return c.json({ ok: false, error: 'unknown plan' }, 404);
    let body: { hidden?: boolean } | null = null;
    try {
      body = (await c.req.json()) as { hidden?: boolean };
    } catch {
      return c.json({ ok: false, error: 'body 必须是 JSON' }, 400);
    }
    if (typeof body.hidden !== 'boolean') {
      return c.json({ ok: false, error: 'hidden 必须是 boolean' }, 400);
    }
    if (body.hidden) plan.hidden = true;
    else delete plan.hidden;
    savePlansConfig(cfg.plans, cfg.backfilledAdapters);
    return c.json({ ok: true, slug, hidden: body.hidden });
  });

  // plan 专属凭据:存 key(credentials.json)并把 credRef 指过来;key 空串=清除
  app.post('/api/config/plans/:slug/auth', async (c) => {
    const slug = c.req.param('slug');
    const plan = cfg.plans.find((row) => row.slug === slug);
    if (!plan) return c.json({ ok: false, error: 'unknown plan' }, 404);
    const body = await c.req.json().catch(() => null) as { key?: string } | null;
    const key = body?.key?.trim() ?? '';
    if (key) {
      writeCredential(slug, key);
      plan.credRef = slug;
    } else {
      deleteCredential(slug);
      plan.credRef = null;
    }
    savePlansConfig(cfg.plans, cfg.backfilledAdapters);
    await writeLane(() => store.syncPlan(plan));
    return c.json({ ok: true, credRef: plan.credRef });
  });

  app.post('/api/llm/config', async (c) => {
    const body = await c.req.json().catch(() => ({})) as {
      provider?: string; model?: string; baseUrl?: string;
    };
    if (body.provider !== undefined && body.provider !== '') {
      const known = LLM_PROVIDERS.some((spec) => spec.id === body.provider);
      if (!known) return c.json({ ok: false, error: `未知 provider:${body.provider}` }, 400);
      if (!llmKeyFor(body.provider)) {
        return c.json({ ok: false, error: `${body.provider} 还没有配置 key(auth set 或环境变量)` }, 400);
      }
    }
    saveLlmConfig({
      provider: body.provider,
      model: body.model,
      baseUrl: body.baseUrl,
    });
    cfg.llm = loadConfig().llm;
    return c.json({ ok: true, llm: cfg.llm ?? null });
  });

  app.post('/api/sessions/:id/resume', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const session = store.getSession(id);
    if (!session) return c.json({ ok: false, error: 'unknown session' }, 404);
    const result = launchResume(session, { resume: cfg.resume });
    if (!result.ok) return c.json({ ok: false, error: result.error, command: result.command ?? null }, 400);
    return c.json({ ok: true, command: result.command });
  });

  app.post('/api/sessions/:id/reveal', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const session = store.getSession(id);
    if (!session) return c.json({ ok: false, error: 'unknown session' }, 404);
    if (!session.sourceFile) return c.json({ ok: false, error: 'session has no source_file' }, 404);
    if (process.platform !== 'darwin') {
      return c.json({ ok: false, error: 'Finder reveal is macOS-only' }, 501);
    }
    const result = spawnSync('open', ['-R', session.sourceFile], { encoding: 'utf8' });
    if (result.status !== 0) {
      return c.json({ ok: false, error: result.stderr.trim() || 'open -R failed' }, 500);
    }
    return c.json({ ok: true, path: session.sourceFile });
  });

  app.post('/api/plans/:slug/refresh', async (c) => {
    const slug = c.req.param('slug');
    const result = await scheduler.refreshPlan(slug);
    return c.json(result);
  });

  app.post('/api/refresh', async (c) => {
    const plans = store.listPlans().filter((plan) => plan.enabled);
    const results = [];
    for (const plan of plans) {
      results.push(await scheduler.refreshPlan(plan.slug));
    }
    const failed = results.filter((result) => !result.ok);
    const error = failed.length > 0
      ? failed.map((result) => `${result.slug}: ${result.error ?? '刷新失败'}`).join('；')
      : undefined;
    return c.json({
      ok: failed.length === 0,
      results,
      ...(error ? { error } : {}),
    });
  });

  // 仅由用户主动点击触发。浏览器 Cookie/Keychain token 不写入磁盘。
  app.post('/api/browser-auth', async (c) => {
    const browser = KIMI_BROWSER;
    await writeLane(() => store.updatePlanExtra('kimi', { browser }));
    const browserResult = await refreshKimiBrowserSession(browser, (message) => console.log(`[kimi] ${message}`), 'kimi');
    if (!browserResult.token) {
      return c.json(
        {
          ok: false,
          error: `未找到有效 kimi-auth 浏览器会话（${browser}）`,
          warnings: browserResult.warnings,
        },
        401,
      );
    }
    const refreshed = await scheduler.refreshPlan('kimi');
    return c.json(
      {
        ok: refreshed.ok,
        browser,
        source: browserResult.source,
        warnings: browserResult.warnings,
        refreshed,
      },
      refreshed.ok ? 200 : 502,
    );
  });

  app.put('/api/plans/:slug/browser', async (c) => {
    const slug = c.req.param('slug');
    const plan = store.getPlan(slug);
    if (!plan) return c.json({ ok: false, error: 'unknown plan' }, 404);
    if (plan.adapter !== 'kimi' && plan.adapter !== 'factory') {
      return c.json({ ok: false, error: `${plan.name} 暂不支持浏览器会话` }, 400);
    }
    let body: { browser?: string } = {};
    try {
      body = (await c.req.json()) as { browser?: string };
    } catch {
      return c.json({ ok: false, error: 'body 必须是 JSON' }, 400);
    }
    if (!body.browser || !KIMI_BROWSERS.includes(body.browser as KimiBrowser)) {
      return c.json({ ok: false, error: '请选择受支持的浏览器' }, 400);
    }
    if (slug === 'kimi' && body.browser !== KIMI_BROWSER) {
      return c.json({ ok: false, error: 'Kimi 仅支持 Safari 浏览器会话' }, 400);
    }
    const browser = body.browser;
    await writeLane(() => store.updatePlanExtra(slug, { browser }));
    return c.json({ ok: true, slug, browser });
  });

  // plan 级出站代理（INV-2015）：extra.proxy 持久化（DB 为运行时真源，
  // 启动同步不覆盖 extra）。代理 URL 可能内嵌用户名密码——不回传、不落日志，
  // 响应只报已配置/已清除。空串=清除（直连）。
  app.put('/api/plans/:slug/proxy', async (c) => {
    const slug = c.req.param('slug');
    const plan = store.getPlan(slug);
    if (!plan) return c.json({ ok: false, error: 'unknown plan' }, 404);
    let body: { proxy?: string } = {};
    try {
      body = (await c.req.json()) as { proxy?: string };
    } catch {
      return c.json({ ok: false, error: 'body 必须是 JSON' }, 400);
    }
    const raw = typeof body.proxy === 'string' ? body.proxy.trim() : '';
    if (raw && !/^https?:\/\/\S+$/i.test(raw)) {
      return c.json({ ok: false, error: '代理格式：http(s)://[user:pass@]host:port' }, 400);
    }
    await writeLane(() => store.updatePlanExtra(slug, raw ? { proxy: raw } : { proxy: '' }));
    return c.json({ ok: true, slug, proxy: raw ? 'configured' : 'cleared' });
  });

  app.post('/api/plans/:slug/browser-auth', async (c) => {
    const slug = c.req.param('slug');
    const plan = store.getPlan(slug);
    if (!plan) return c.json({ ok: false, error: 'unknown plan' }, 404);
    if (plan.adapter !== 'kimi' && plan.adapter !== 'factory') {
      return c.json({ ok: false, error: `${plan.name} 暂不支持浏览器会话` }, 400);
    }
    if (plan.adapter === 'factory') {
      return c.json({ ok: false, slug, error: 'Factory 浏览器会话请从 menubar 读取' }, 400);
    }
    let body: { browser?: string } = {};
    try {
      body = (await c.req.json()) as { browser?: string };
    } catch {
      return c.json({ ok: false, error: 'body 必须是 JSON' }, 400);
    }
    const browser = body.browser as KimiBrowser;
    if (!KIMI_BROWSERS.includes(browser)) {
      return c.json({ ok: false, error: '请选择受支持的浏览器' }, 400);
    }
    if (browser !== KIMI_BROWSER) {
      return c.json({ ok: false, slug, error: 'Kimi 仅支持 Safari 浏览器会话' }, 400);
    }
    await writeLane(() => store.updatePlanExtra(slug, { browser }));
    const browserResult = await refreshKimiBrowserSession(
      browser,
      (message) => console.log(`[${slug}] ${message}`),
      slug,
    );
    if (!browserResult.token) {
      return c.json(
        { ok: false, slug, browser, error: `未找到有效 kimi-auth（${browser}）`, warnings: browserResult.warnings },
        401,
      );
    }
    const refreshed = await scheduler.refreshPlan(slug);
    return c.json(
      { ok: refreshed.ok, slug, browser, source: browserResult.source, warnings: browserResult.warnings, refreshed },
      refreshed.ok ? 200 : 502,
    );
  });

  // 原生 menubar app 使用 SweetCookieKit 读取 Kimi Safari/Chromium/Firefox 会话后，
  // 只把 kimi-auth 通过 localhost 交给 Bun。Cookie 不落盘。
  app.post('/api/browser-session', async (c) => {
    type BrowserSessionRequest = {
      browser?: string;
      planSlug?: string;
      cookies?: Array<{ domain?: string; name?: string; value?: string }>;
      workos?: {
        accessToken?: string | null;
        refreshToken?: string | null;
        organizationId?: string | null;
        cookies?: Array<{ domain?: string; name?: string; value?: string }>;
      };
    };
    let body: BrowserSessionRequest;
    try {
      body = (await c.req.json()) as BrowserSessionRequest;
    } catch {
      return c.json({ ok: false, error: 'body 必须是 JSON' }, 400);
    }
    const cookies = Array.isArray(body?.cookies) ? body.cookies : [];
    let kimiResult: unknown = null;
    const planSlug = body.planSlug ?? 'kimi';
    if (planSlug === 'kimi' && body.browser !== KIMI_BROWSER) {
      return c.json({ ok: false, planSlug, error: 'Kimi 仅支持 Safari 浏览器会话' }, 400);
    }
    const source = `${body?.browser ?? 'browser'} (native)`;
    const normalizedCookies = cookies.flatMap((cookie) =>
      typeof cookie.name === 'string' && typeof cookie.value === 'string'
        ? [{ ...cookie, name: cookie.name, value: cookie.value }]
        : []
    );
    let accepted = false;
    const importPlan = store.getPlan(planSlug);
    if (planSlug === 'factory' || importPlan?.adapter === 'factory') {
      const workosCookies = (body.workos?.cookies ?? []).flatMap((cookie) =>
        typeof cookie.name === 'string' && typeof cookie.value === 'string'
          ? [{ ...cookie, name: cookie.name, value: cookie.value }]
          : []
      );
      accepted = acceptFactoryBrowserCookies(
        normalizedCookies,
        source,
        body.workos,
        body.workos?.organizationId,
        workosCookies,
        planSlug,
      );
    } else if (planSlug === 'kimi') {
      // Safari can retain more than one kimi-auth record while a session is
      // rotated. Try them in native importer order instead of assuming the
      // first record is the live session.
      const candidates = normalizedCookies.filter((cookie) => cookie.name === 'kimi-auth');
      for (const candidate of candidates) {
        const candidateCookies = normalizedCookies
          .filter((cookie) => cookie.name !== 'kimi-auth')
          .concat(candidate);
        if (!acceptKimiBrowserCookies(candidateCookies, source, planSlug)) continue;
        accepted = true;
        kimiResult = await scheduler.refreshPlan(planSlug);
        if (
          typeof kimiResult === 'object' &&
          kimiResult != null &&
          'ok' in kimiResult &&
          (kimiResult as { ok?: unknown }).ok === true
        ) {
          break;
        }
      }
    } else {
      accepted = acceptKimiBrowserCookies(normalizedCookies, source, planSlug);
    }
    if (accepted) {
      await writeLane(() => store.updatePlanExtra(planSlug, { browser: body.browser ?? null }));
      if (planSlug !== 'kimi') {
        kimiResult = await scheduler.refreshPlan(planSlug);
      }
    }
    const ok = typeof kimiResult === 'object'
      && kimiResult != null
      && 'ok' in kimiResult
      && (kimiResult as { ok?: unknown }).ok === true;
    return c.json(
      {
        ok,
        planSlug,
        browser: body?.browser ?? null,
        cookieNames: [...new Set(cookies.map((cookie) => cookie.name).filter(Boolean))],
        kimi: kimiResult,
      },
      ok ? 200 : 502,
    );
  });

  app.put('/api/plans/:slug/auth', async (c) => {
    const slug = c.req.param('slug');
    const plan = store.getPlan(slug);
    if (!plan) return c.json({ ok: false, error: 'unknown plan' }, 404);

    let body: { mode?: string; apiKey?: string } | null = null;
    try {
      body = (await c.req.json()) as { mode?: string; apiKey?: string };
    } catch {
      return c.json({ ok: false, error: 'body 必须是 JSON' }, 400);
    }

    if (body.mode === 'manual' && typeof body.apiKey === 'string' && body.apiKey.trim()) {
      writeCredential(slug, body.apiKey.trim());
      await writeLane(() => store.updatePlanRuntime(slug, { cred_ref: slug }));
      const result = await scheduler.refreshPlan(slug);
      return c.json({ ok: true, manual: true, refreshed: result });
    }

    if (body.mode === 'auto') {
      deleteCredential(slug);
      await writeLane(() => store.updatePlanRuntime(slug, { cred_ref: null }));
      const result = await scheduler.refreshPlan(slug);
      return c.json({ ok: true, manual: false, refreshed: result });
    }

    return c.json({ ok: false, error: '支持 mode: manual(apiKey) | auto' }, 400);
  });

  app.put('/api/plans/:slug/enabled', async (c) => {
    const slug = c.req.param('slug');
    const plan = store.getPlan(slug);
    if (!plan) return c.json({ ok: false, error: 'unknown plan' }, 404);
    let body: { enabled?: boolean } | null = null;
    try {
      body = (await c.req.json()) as { enabled?: boolean };
    } catch {
      return c.json({ ok: false, error: 'body 必须是 JSON' }, 400);
    }
    if (typeof body.enabled !== 'boolean') {
      return c.json({ ok: false, error: 'enabled 必须是 boolean' }, 400);
    }
    await writeLane(() => store.updatePlanRuntime(slug, { enabled: body.enabled }));
    scheduler.syncPlanEnabled(slug);
    return c.json({ ok: true, enabled: body.enabled });
  });

  // 静态前端（无构建）
  app.get('*', async (c) => {
    const url = new URL(c.req.url);
    const pathname = url.pathname === '/' ? '/index.html' : url.pathname;
    const target = resolve(WEB_DIR, '.' + pathname);
    if (
      !isAbsolute(target) ||
      (target !== WEB_DIR && !target.startsWith(WEB_DIR + '/'))
    ) {
      return c.text('forbidden', 403);
    }
    const file = Bun.file(target);
    if (await file.exists()) {
      // 本地 dashboard 的 HTML/JS/CSS 会随源码更新；无缓存头时浏览器会启发式缓存
      // 旧 app.js，导致界面改动“不生效”。no-cache = 每次回源校验（配合 ETag 304）。
      return new Response(file, { headers: { 'Cache-Control': 'no-cache' } });
    }
    return c.text('not found', 404);
  });

  // 只读 MCP server(streamable HTTP 子集):被监控的 agent 反过来查配额与谱系。
  // 工具面见 src/mcp.ts;Host 校验同样覆盖。必须注册在静态兜底之前。
  registerMcpRoutes(app, store, cfg);

  // 文件监听(参照 obelisk ADR-0009 的形态):根目录 recursive watch + 静默窗
  // 防抖 + 有界批。flush 不重造扫描——spawn 同一个 sessions --refresh 子进程,
  // 行级水位保证未变文件近零成本;与页面触发的单飞闸门互斥。
  // PLANOFPLAN_DISABLE_WATCHER=1 是运维逃生门:watcher 异常时不用回滚代码。
  if (options.live && process.env.PLANOFPLAN_DISABLE_WATCHER !== '1') {
    // watch 触发最小间隔:活跃 agent 持续写 session 文件时,防抖窗(≤5s)
    // 仍会让扫描子进程背靠背。行级水位保证不丢更新,60s 一轮足够新鲜。
    const watchScan = createRateGate(60_000, () => startSessionIndex(30, 'watch'));
    const watcher = startSessionWatcher((paths) => {
      sessionIndexLast.changedFiles = paths.length;
      watchScan();
    });
    if (watcher.roots.length > 0) {
      console.log(`[watcher] watching ${watcher.roots.length} session roots for live indexing`);
    }
  }

  if (options.startupScan) {
    startSessionIndex(90, 'startup');
    startUsageRefresh(3, false);
    // INV-1355:usage_records 此前只有启动这一次自动刷新,长驻 daemon 下
    // #plans 的 fable 空闲 badge / Token 页随存活时长变旧(实测 28h 误报)。
    // 定时补一轮小窗口增量(行级水位,未变文件近零成本),经 ScanQueue 与
    // watch/session 扫描串行;≤0 关闭(运维逃生门)。
    const usageEveryMs = options.usageRefreshIntervalMs ?? usageRefreshIntervalMs();
    if (usageEveryMs > 0) {
      const usageTimer = setInterval(() => startUsageRefresh(3, false, 'periodic'), usageEveryMs);
      usageTimer.unref?.();
    }
  }

  return app;
}
