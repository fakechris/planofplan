#!/usr/bin/env bun
import { resolveBind } from './bind.ts';
import { join } from 'node:path';
import { ensureHome, loadConfig, removeEmptyLegacyIndex, saveAlertsConfig } from './config.ts';
import { Store, openDb, openMemoryDb } from './db.ts';
import { Scheduler, buildOverview, formatResetCountdown, type OverviewPlan } from './core.ts';
import { createServer, DAEMON_BUSY_TIMEOUT_MS } from './server.ts';
import { runHousekeeping } from './maintenance.ts';
import { readCredential, writeCredential, deleteCredential } from './auth.ts';
import { refreshKimiBrowserSession } from './adapters/kimi.ts';
import { KIMI_BROWSERS, type KimiBrowser } from './browser-cookies.ts';
import { acceptFactoryBrowserCookies } from './factory-session.ts';
import { readFactoryCliAuth } from './factory-cli-auth.ts';

import type { QuotaWindow } from './types.ts';
import { buildUsageReport, collectUsageReport } from './usage.ts';
import { buildSessionList, collectSessionCatalog, searchSessions } from './sessions.ts';
import { refreshPricingSnapshot, pricingSnapshotStatus } from './pricing.ts';
import { installCommitHook, uninstallCommitHook, prepareCommitMsgPath } from './hook.ts';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { sessionProject } from './repos.ts';
import { searchSkills, syncSkillsCatalog } from './skills.ts';
import { analyzeRepoHistory, resolveRepoTarget } from './repo-history.ts';
import { rotateServeLogIfNeeded } from './serve-log.ts';
import { DEFAULT_ALERT_SETTINGS } from './quota-alerts.ts';
import { synthesizeExperienceGraph, refineExperienceSummaries } from './experience-graph.ts';
import { knowledgeCommand } from './knowledge-import.ts';

const argv = process.argv.slice(2);

function syncStore(store: Store, cfg: ReturnType<typeof loadConfig>): void {
  const migrated = store.migrateLegacyGlmPlans();
  const source = migrated.sourceCredentialRef ? readCredential(migrated.sourceCredentialRef) : null;
  if (source) {
    writeCredential('glm', source.value);
    store.updatePlanRuntime('glm', { cred_ref: 'glm' });
  } else if (migrated.sourceCredentialRef) {
    store.updatePlanRuntime('glm', { cred_ref: null });
  }
  for (const ref of migrated.credentialRefs) deleteCredential(ref);
  for (const plan of cfg.plans) store.syncPlan(plan);
}

function help(): void {
  console.log(`planofplan — AI Coding Plan 用量 dashboard

用法:
  planofplan serve [--demo] [--port N]     启动守护进程 + Web dashboard（http://localhost:9288）
  planofplan usage [--json] [--provider sl] 全 plan 用量输出
  planofplan tokens [--json] [--days N] [--provider sl] token usage & spend 报表
  planofplan sessions [--json] [--days N] [--provider sl] [--search q] [--refresh] 本地 session 目录
  planofplan experience [--refresh] [--max-nodes N] [--yes]  经验图谱节点(合成/列表;超阈值需 --yes)
  planofplan knowledge import <交接包.md> [--repo r] [--all] [--dry-run] [--json]  交接包「经验候选」段里勾选的条目导入为 candidate 经验卡
  planofplan knowledge import --from-memory <path|id> --kind constraint|decision|failed-attempt [--problem s] [--action s] [--repo r] [--dry-run] [--json]
                                                                                把一条 agent 记忆(Claude auto-memory / Codex learned memory)导入为 candidate 经验卡
  planofplan repo-history <repo> [--days N|--all] [--refresh] [--json]  仓库 Commit 级多 Agent 与模型归因考古
  planofplan skills [--json] [--search q] [--refresh] 本机 150+ coding agent skills 目录
  planofplan pricing refresh                拉取 LiteLLM 模型价格快照(离线时用内置家族表估算)
  planofplan hook install [--repo 路径]     装 commit trailer 钩子(agent 提交自动声明 session)
  planofplan pricing status                 显示价格快照状态
  planofplan alerts [--usage N|off] [--balance N|off]  查看/设置额度告警阈值(通知由菜单栏 app 发出)
  planofplan status                         各 plan 调度/凭据/最近抓取状态
  planofplan refresh [slug]                 手动刷新一个/全部 plan
  planofplan db maintain [--json] [--db 路径]  housekeeping 子进程:清理过期配额快照 + FTS 合并(daemon 自动派生)
  planofplan browser-auth                  读取 Safari kimi-auth 并刷新 Kimi
  planofplan factory-auth                  从 droid CLI 登录态导入 Factory 会话（会消耗 CLI 的 refresh token）
  planofplan auth set <slug> --key <v>     存手动 API Key（~/.planofplan/credentials.json, 0600）
  planofplan auth set <slug> --auto         改回自动检测（env / CLI 凭据）
  planofplan auth clear <slug>              清掉手动 key
`);
}

function flags(): { demo: boolean; port: number | null; json: boolean; provider: string | null; key: string | null; auto: boolean; browser: KimiBrowser | null; days: number; official: boolean; db: string | null; refresh: boolean; search: string | null; rescan: boolean } {
  const f = { demo: false, port: null as number | null, json: false, provider: null as string | null, key: null as string | null, auto: false, browser: null as KimiBrowser | null, days: 30, official: true, db: null as string | null, refresh: false, search: null as string | null, rescan: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--demo') f.demo = true;
    else if (a === '--json') f.json = true;
    else if (a === '--refresh') f.refresh = true;
    else if (a === '--auto') f.auto = true;
    else if (a === '--port') f.port = Number(argv[++i]);
    else if (a === '--key') f.key = argv[++i] ?? null;
    else if (a === '--provider') f.provider = argv[++i] ?? null;
    else if (a === '--search' || a === '-q') f.search = argv[++i] ?? null;
    else if (a === '--days') f.days = Math.min(365, Math.max(1, Number(argv[++i] ?? 30) || 30));
    else if (a === '--no-official') f.official = false;
    else if (a === '--rescan') f.rescan = true;
    else if (a === '--db') f.db = argv[++i] ?? null;
    else if (a === '--browser') {
      const browser = argv[++i];
      if (browser && KIMI_BROWSERS.includes(browser as KimiBrowser)) f.browser = browser as KimiBrowser;
    }
  }
  return f;
}

async function tokenUsage(): Promise<void> {
  const f = flags();
  const cfg = loadConfig();
  const store = openDb(f.db ?? join(ensureHome(), 'planofplan.db'));
  syncStore(store, cfg);
  const now = Date.now();
  const since = now - f.days * 86_400_000;
  if (f.rescan) {
    // 丢弃增量游标与本地记录后全量重扫：scanner 升级（补 project/cost 字段）
    // 后用于回填历史。
    store.clearLocalUsageRecords();
  }
  await collectUsageReport(store, { since, until: now, includeOfficial: f.official });
  const records = f.provider
    ? store.getUsageRecords(since, now).filter((record) => record.provider === f.provider)
    : store.getUsageRecords(since, now);
  const report = buildUsageReport(records, { since, until: now, generatedAt: now });
  if (f.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`Token usage (${f.days} days) · ${report.recordCount} records`);
  console.log(
    `  total ${formatTokens(report.totals.totalTokens)} · input ${formatTokens(report.totals.inputTokens)} · cache-read ${formatTokens(report.totals.cachedInputTokens)} · cache-create ${formatTokens(report.totals.cacheCreationInputTokens)} · output ${formatTokens(report.totals.outputTokens)} · reasoning ${formatTokens(report.totals.reasoningOutputTokens)} · estimated $${report.totals.estimatedCostUsd?.toFixed(4) ?? '--'}`,
  );
  if (report.sources.length > 0) {
    console.log(`  sources ${report.sources.map((source) => `${source.source} ${formatTokens(source.totalTokens)}`).join(' · ')}`);
  }
  for (const model of report.models.slice(0, 12)) {
    console.log(`  ${model.provider}/${model.model}: ${formatTokens(model.totalTokens)} · $${model.estimatedCostUsd?.toFixed(4) ?? '--'}`);
  }
}

async function sessionsCmd(): Promise<void> {
  const f = flags();
  const store = openDb(f.db ?? join(ensureHome(), 'planofplan.db'));
  syncStore(store, loadConfig());
  const now = Date.now();
  const since = now - f.days * 86_400_000;
  if (f.refresh) await collectSessionCatalog(store, { since, until: now });
  let rows = store.listSessionRows();
  if (f.provider) rows = rows.filter((row) => row.provider === f.provider);
  if (f.search) rows = searchSessions(rows, f.search);
  const list = buildSessionList(rows, { since, until: now, generatedAt: now });
  if (f.json) {
    console.log(JSON.stringify(list, null, 2));
    return;
  }
  console.log(`Sessions (${f.days} days) · ${list.sessions.length}`);
  for (const group of list.byProvider) {
    console.log(`  ${group.provider}: ${group.count}`);
  }
  for (const session of list.sessions.slice(0, 40)) {
    const title = session.title || '(untitled)';
    const project = sessionProject(session);
    console.log(`  ${session.provider}  ${title}  · ${project}  · ${formatTokens(session.totalTokens)}`);
  }
  if (list.sessions.length > 40) console.log(`  … ${list.sessions.length - 40} more`);
}

// ── 经验图谱(INV-2169):合成走独立子进程(daemon 经 scanQueue 单飞派发)──

async function experienceCmd(): Promise<void> {
  const args = new Set(argv.slice(1));
  const refresh = args.has('--refresh');
  const confirm = args.has('--yes');
  let maxNodes = 15;
  const maxIndex = argv.indexOf('--max-nodes');
  if (maxIndex > 0) maxNodes = Math.max(1, Number(argv[maxIndex + 1] ?? 15) || 15);
  const f = flags();
  const store = openDb(f.db ?? join(ensureHome(), 'planofplan.db'));
  syncStore(store, loadConfig());
  try {
    if (!refresh) {
      console.log(JSON.stringify({ ok: true, nodes: store.listExperienceNodes({ limit: 100 }) }, null, 2));
      return;
    }
    const result = synthesizeExperienceGraph(store, { maxNodes, confirm });
    // LLM 精炼与合成同进程同轮(opt-in;失败只影响 summary_refined,不影响节点)
    const cfg = loadConfig();
    const refined = cfg.llm?.provider
      ? await refineExperienceSummaries(store, cfg.llm as never, { limit: 8 })
      : { attempted: 0, refined: 0, skipped: '未配置 LLM' };
    console.log(JSON.stringify({ ok: true, synthesis: result, refined }, null, 2));
  } finally {
    store.close();
  }
}

function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  const grouped = (n: number, digits: number): string =>
    n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (value < 1_000) return Math.round(value).toLocaleString('en-US');
  if (value < 1_000_000) return `${grouped(value / 1_000, value >= 10_000 ? 0 : 1)}K`;
  if (value < 1_000_000_000) return `${grouped(value / 1_000_000, value >= 10_000_000 ? 1 : 2)}M`;
  return `${grouped(value / 1_000_000_000, 2)}B`;
}

// ── hook ────────────────────────────────────────────────────────────
async function hookCmd(): Promise<void> {
  const sub = argv[1];
  const repoFlag = argv.indexOf('--repo');
  const repo = repoFlag >= 0 ? resolve(argv[repoFlag + 1] ?? '.') : process.cwd();
  if (sub === 'uninstall') {
    const r = uninstallCommitHook(repo);
    console.log(r.ok ? `已卸载(${r.status})` : `跳过:${r.reason}`);
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (sub !== 'install') {
    const p = prepareCommitMsgPath(repo);
    console.log('用法: planofplan hook install [--repo 路径] | planofplan hook uninstall [--repo 路径]');
    console.log(`当前仓库钩子: ${p}${existsSync(p) ? '(已安装)' : '(未安装)'}`);
    return;
  }
  const cfg = loadConfig();
  // daemon 实际端口可能与 config 不一致(launchd --port 覆盖):按候选序探测
  // 哪个端口活着就用哪个,全部不通则按 config 装(daemon 之后起来也能用)
  const candidates = [...new Set([cfg.port || 9291, 9291, 9288])];
  const probe = async (): Promise<number> => {
    for (const p of candidates) {
      try {
        const res = await fetch(`http://127.0.0.1:${p}/api/build-info`, { signal: AbortSignal.timeout(3_000) });
        if (res.ok) return p;
      } catch { /* try next */ }
    }
    return candidates[0]!;
  };
  const port = await probe();
  const r = installCommitHook(repo, port);
  if (r.status === 'installed') {
    console.log(`已安装 ${r.path}(端口 ${port})`);
    console.log('本仓库 agent 的 git commit 将自动带 Harness-Session trailer,declared 归因通道生效。');
  } else if (r.status === 'already') {
    console.log(`已是最新:${r.path}`);
  } else {
    console.error(`${r.status}:${r.reason}`);
    process.exitCode = 1;
  }
}

// ── pricing ────────────────────────────────────────────────────────
async function pricingCmd(): Promise<void> {
  const sub = argv[1];
  if (sub === 'refresh') {
    console.log('正在拉取 LiteLLM 价格快照…');
    const result = await refreshPricingSnapshot();
    if (result.ok) {
      console.log(`已写入 ${result.path}(${result.models} 个模型,${new Date(result.fetchedAt ?? Date.now()).toLocaleString('zh-CN')})`);
    } else {
      console.error(`拉取失败:${result.error}(继续用内置家族表/旧快照估算)`);
      process.exitCode = 1;
    }
    return;
  }
  const s = pricingSnapshotStatus();
  if (!s.exists) {
    console.log('尚无价格快照。运行 planofplan pricing refresh 拉取;当前用内置家族表估算。');
    return;
  }
  if (s.source == null) {
    console.log('价格快照文件存在但不可解析,已回退内置家族表。可运行 planofplan pricing refresh 重建。');
    return;
  }
  console.log(`价格快照:${s.source} · ${s.models} 个模型 · 拉取于 ${new Date(s.fetchedAt ?? 0).toLocaleString('zh-CN')}`);
  console.log('回退链:快照(精确/归一化匹配) → 内置家族正则 → 未知模型不虚构价格');
}

// ── serve ──────────────────────────────────────────────────────────
async function serve(): Promise<void> {
  const f = flags();
  // 先于开库与调度:地址配置错就不该启动任何东西
  const bind = resolveBind();
  const cfg = loadConfig();
  const port = f.port ?? cfg.port;
  // deep link(handoff 等)用 cfg.port 拼 URL,必须与实际绑定端口一致
  cfg.port = port;
  if (!f.demo && removeEmptyLegacyIndex(ensureHome())) console.log('planofplan: 删除了早期版本遗留的空 index.db(索引在 planofplan.db)');
  const store = f.demo ? openMemoryDb() : openDb(join(ensureHome(), 'planofplan.db'));

  syncStore(store, cfg);
  if (f.demo) seedDemo(store);
  // 开始服务后主连接的等锁时长收到 1s:此后的写都走 writeLane 异步等锁(INV-2076),这个值只
  // 兜住漏网的同步写与读。上面的开库迁移与 syncStore 仍按缺省 15s 等——上一个 daemon 派生的
  // 子进程可能还在写,启动阶段的同步写不该因为它直接失败。
  if (!f.demo) store.setBusyTimeoutMs(DAEMON_BUSY_TIMEOUT_MS);

  const scheduler = new Scheduler(store, cfg);

  // live = 非 demo:启动文件监听,session 目录有写入就自动增量索引(见 server.ts)
  const server = createServer(store, scheduler, cfg, { live: !f.demo, startupScan: !f.demo, authToken: bind.token });
  // idleTimeout 提到 2 分钟:handoff 的 LLM 摘要合成可能超过默认 10s,
  // Bun.serve 会在 handler 无输出时掐掉请求(线上实测踩过)
  // 默认只绑回环(127.0.0.1 与 ::1):索引里是本机全部 agent 会话。绑其他地址须同时配 token(INV-897)
  for (const [index, hostname] of bind.hostnames.entries()) {
    try {
      Bun.serve({ port, hostname, fetch: server.fetch, idleTimeout: 120 });
    } catch (error) {
      // 首个地址失败即退出;额外的 ::1 在没有 IPv6 的机器上可以缺席
      if (index === 0) {
        const busy = (error as { code?: string }).code === 'EADDRINUSE';
        console.error(busy
          ? `planofplan: 端口 ${port} 已被占用——大概率已有一个 daemon 在运行（menubar 直启与 launchd label 二选一，保留一个即可）`
          : `planofplan: 无法监听 ${hostname}:${port}（${error instanceof Error ? error.message : String(error)}）`);
        process.exit(1);
      }
      console.error(`planofplan: 未能监听 ${hostname}:${port}(${error instanceof Error ? error.message : String(error)})`);
    }
  }
  // 轮转与 scheduler.start 都在绑定成功之后：对着被占端口重试的 launchd 实例
  // 绝不触碰 serve.log（否则轮转与失败日志互相冲刷，adapter 诊断全丢），
  // 也不再空跑一轮 provider 轮询（INV-1243）。
  rotateServeLogIfNeeded(join(ensureHome(), 'serve.log'));
  scheduler.start();
  console.log(`planofplan 已启动: http://localhost:${port}  (监听 ${bind.hostnames.join(', ')})${bind.token ? '  (需 Bearer token)' : ''}${f.demo ? '  (demo 数据，内存库，不落盘)' : ''}`);
  if (f.demo) console.log('提示：demo 模式用内置示例数据预览界面；真实数据请配置 MINIMAX_CODING_API_KEY 后去掉 --demo 启动。');

}

// ── usage ───────────────────────────────────────────────────────────
function usage(): void {
  const f = flags();
  const cfg = loadConfig();
  const store = openDb(join(ensureHome(), 'planofplan.db'));
  syncStore(store, cfg);
  const ov = buildOverview(store, cfg.plans, Date.now());
  const plans = f.provider ? ov.plans.filter((p) => p.slug === f.provider) : ov.plans;

  if (f.json) {
    console.log(JSON.stringify({ ...ov, plans }, null, 2));
    return;
  }

  for (const p of plans) {
    printPlanHuman(p);
  }
}

const STATUS_BADGE: Record<string, string> = {
  ok: '[ok]',
  stale: '[过期]',
  error: '[错误]',
  not_configured: '[未配置]',
  auth_error: '[凭据失效]',
  unavailable: '[未接入]',
};

function printPlanHuman(p: OverviewPlan): void {
  const now = Date.now();
  console.log(`${p.name} (${p.slug}) ${STATUS_BADGE[p.status] ?? '[' + p.status + ']'}`);
  if (p.windows.length === 0) {
    console.log(`  ${p.lastError ?? '暂无数据'}`);
    console.log('');
    return;
  }
  for (const w of p.windows) {
    const countdown = formatResetCountdown(w.resetAt, now);
    const pct = w.percentage == null ? '--' : `${w.percentage}%`;
    const val = w.used != null && w.total != null ? `${w.used}/${w.total}` : w.used != null ? `${w.used}` : '--';
    console.log(`  ${w.label.padEnd(5)} ${pct.padStart(4)}  ${val.padStart(10)}  ${countdown ?? ''}${w.note ? '  (' + w.note + ')' : ''}`);
  }
  console.log('');
}

// ── status ──────────────────────────────────────────────────────────
function status(): void {
  const cfg = loadConfig();
  const store = openDb(join(ensureHome(), 'planofplan.db'));
  syncStore(store, cfg);
  const ov = buildOverview(store, cfg.plans, Date.now(), { includeForecast: false });
  console.log('plan             adapter      enabled  auth       lastSuccess        lastError');
  for (const p of ov.plans) {
    const last = p.lastFetchedAt ? new Date(p.lastFetchedAt).toISOString().slice(11, 19) : '--';
    const err = p.lastError ? p.lastError.slice(0, 60) : '--';
    console.log(
      `${p.slug.padEnd(16)} ${p.adapter.padEnd(11)} ${String(p.enabled).padEnd(8)} ${p.authStatus.padEnd(10)} ${last.padEnd(18)} ${err}`,
    );
  }
}

// ── refresh ─────────────────────────────────────────────────────────
async function refresh(): Promise<void> {
  const cfg = loadConfig();
  const store = openDb(join(ensureHome(), 'planofplan.db'));
  syncStore(store, cfg);
  const scheduler = new Scheduler(store, cfg);
  const slug = argv.slice(1).find((a) => a && !a.startsWith('-'));
  const targets = slug ? [slug] : store.listPlans().filter((p) => p.enabled).map((p) => p.slug);
  for (const s of targets) {
    const r = await scheduler.refreshPlan(s);
    if (r.ok) {
      console.log(`${s}: ok (${r.windows?.map((w: QuotaWindow) => `${w.label} ${w.percentage ?? '?'}%`).join(', ') ?? ''})`);
    } else {
      console.log(`${s}: ${r.error}`);
    }
  }
}

/** planofplan alerts [--usage <1-100|off>] [--balance <金额|off>]:查看/设置额度告警阈值(INV-922)。 */
async function alertsCmd(): Promise<void> {
  const cfg = loadConfig();
  const next = { ...(cfg.alerts ?? DEFAULT_ALERT_SETTINGS) };
  let changed = false;
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    if (flag !== '--usage' && flag !== '--balance') continue;
    const raw = argv[++i];
    const value = raw === 'off' ? null : Number(raw);
    const valid = value === null
      || (Number.isFinite(value) && (flag === '--usage' ? value >= 1 && value <= 100 : value >= 0));
    if (!valid) {
      console.error(`${flag} 需要 ${flag === '--usage' ? '1-100' : '>= 0 的金额'} 或 off`);
      process.exitCode = 1;
      return;
    }
    if (flag === '--usage') next.usagePercent = value;
    else next.balance = value;
    changed = true;
  }
  if (changed) {
    saveAlertsConfig(next);
    // 运行中的 daemon 内存里有一份配置:尽力同步,失败只提示需重启。
    // 自定义 PLANOFPPLAN_HOME(测试/隔离环境)时不碰本机 daemon,免得改到真实配置。
    let applied = false;
    for (const port of process.env.PLANOFPPLAN_HOME ? [] : new Set([9291, cfg.port])) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/alerts/settings`, {
          method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(next),
          signal: AbortSignal.timeout(2_000),
        });
        if (res.ok) applied = true;
      } catch { /* daemon 未运行 */ }
    }
    console.log(applied ? '已保存并同步到运行中的 daemon' : '已保存(未同步到运行中的 daemon,下次启动生效)');
  }
  console.log(`用量告警: ${next.usagePercent == null ? '关闭' : `≥ ${next.usagePercent}%`}`);
  console.log(`余额告警: ${next.balance == null ? '关闭' : `≤ ${next.balance}`}`);
  const store = openDb(join(ensureHome(), 'planofplan.db'));
  const recent = store.recentQuotaAlerts(10);
  if (recent.length > 0) {
    console.log('最近告警:');
    for (const alert of recent) {
      console.log(`  ${new Date(alert.createdAt).toLocaleString('zh-CN', { hour12: false })}  ${alert.message}${alert.deliveredAt ? '' : '  (待通知)'}`);
    }
  }
}

async function browserAuth(): Promise<void> {
  const result = await refreshKimiBrowserSession('safari');
  if (!result.token) {
    console.error('未找到有效 kimi-auth 浏览器会话');
    for (const warning of result.warnings) console.error(`  ${warning}`);
    process.exitCode = 1;
    return;
  }
  const cfg = loadConfig();
  const store = openDb(join(ensureHome(), 'planofplan.db'));
  syncStore(store, cfg);
  const scheduler = new Scheduler(store, cfg);
  const refreshed = await scheduler.refreshPlan('kimi');
  console.log(`kimi browser auth: ${refreshed.ok ? 'ok' : refreshed.error} (${result.source})`);
}

async function factoryCliAuth(): Promise<void> {
  const auth = await readFactoryCliAuth();
  if (!auth) {
    console.error('未找到 droid CLI 登录态（~/.factory/auth.v2.*）；请先运行 droid 登录');
    process.exitCode = 1;
    return;
  }
  const cfg = loadConfig();
  const store = openDb(join(ensureHome(), 'planofplan.db'));
  syncStore(store, cfg);
  const accepted = acceptFactoryBrowserCookies(
    [],
    `${auth.source} (local)`,
    // 不带 access token：强制走 refresh 兑换，确保轮换出来的新链落盘。
    // 带着（可能仍有效的）access token 会直接用完丢弃，daemon 重启后又是死链。
    { accessToken: null, refreshToken: auth.refreshToken },
    auth.organizationId,
  );
  if (!accepted) {
    console.error('droid CLI 凭据无法导入');
    process.exitCode = 1;
    return;
  }
  const scheduler = new Scheduler(store, cfg);
  const refreshed = await scheduler.refreshPlan('factory');
  console.log(`factory droid CLI 导入: ${refreshed.ok ? 'ok（已分岔为 daemon 独立链并落盘）' : refreshed.error} (${auth.source})`);
  if (refreshed.ok) {
    console.log('正在运行的 daemon 会在下一次轮询失败后自动改用新链；想立即生效可在 Dashboard 再点一次「刷新 provider」。');
  }
  console.log('注意：WorkOS refresh token 一次性轮换，本次兑换会消耗 droid CLI 的 token，CLI 下次需要时会要求重新登录。');
}

// ── auth ────────────────────────────────────────────────────────────
function auth(): void {
  const sub = argv[2];
  const slug = argv[3];
  if (!slug) {
    console.log('用法: planofplan auth set <slug> --key <v> | --auto | clear <slug>');
    return;
  }
  const f = flags();
  const store = openDb(join(ensureHome(), 'planofplan.db'));

  if (sub === 'set') {
    if (f.key && f.key.trim()) {
      writeCredential(slug, f.key.trim());
      store.updatePlanRuntime(slug, { cred_ref: slug });
      console.log(`${slug}: 手动 key 已保存（${f.key.trim().slice(0, 8)}...）`);
    } else if (f.auto) {
      deleteCredential(slug);
      store.updatePlanRuntime(slug, { cred_ref: null });
      console.log(`${slug}: 已切回自动检测（env / CLI 凭据）`);
    } else {
      console.log('需要 --key <v> 或 --auto');
    }
  } else if (sub === 'clear') {
    deleteCredential(slug);
    store.updatePlanRuntime(slug, { cred_ref: null });
    console.log(`${slug}: 手动 key 已清除`);
  } else {
    console.log('用法: planofplan auth set <slug> --key <v> | --auto | clear <slug>');
  }
}

// ── demo 数据（内存库）─────────────────────────────────────────────
function seedDemo(store: Store): void {
  const now = Date.now();
  const f: QuotaWindow = {
    window: 'rolling_5h',
    label: '5H',
    used: 382,
    total: 1000,
    unit: 'prompts',
    percentage: 38.2,
    resetAt: now + 2 * 3_600_000 + 13 * 60_000,
    note: null,
  };
  store.insertWindows('minimax', [f], now);
  // 一条历史（-6h）
  const older: QuotaWindow = { ...f, used: 210, percentage: 21, resetAt: now - 6 * 3_600_000 };
  store.insertWindows('minimax', [older], now - 6 * 3_600_000);
  store.upsertSessions([
    {
      id: 'codex:demo-session',
      provider: 'codex',
      nativeId: 'demo-session',
      cwd: '/Users/demo/planofplan',
      title: 'Wire session catalog into the dashboard',
      sourceFile: '/tmp/demo-codex.jsonl',
      startedAt: now - 3_600_000,
      updatedAt: now - 60_000,
      inputTokens: 1200,
      outputTokens: 400,
      totalTokens: 1600,
      estimatedCostUsd: 0.02,
      seenAt: now,
    },
    {
      id: 'claude:demo-session',
      provider: 'claude',
      nativeId: 'demo-session',
      cwd: '/Users/demo/dsh-involute',
      title: 'Review dsh-track capture observer',
      sourceFile: '/tmp/demo-claude.jsonl',
      startedAt: now - 86_400_000,
      updatedAt: now - 3_600_000,
      inputTokens: 800,
      outputTokens: 200,
      totalTokens: 1000,
      estimatedCostUsd: 0.01,
      seenAt: now,
    },
  ]);
}

async function skillsCmd(): Promise<void> {
  const f = flags();
  const store = openDb(f.db ?? join(ensureHome(), 'planofplan.db'));
  if (f.refresh) {
    const res = syncSkillsCatalog(store);
    console.log(`Skills 同步完成: 共 ${res.total} 个, 新增/更新 ${res.indexed} 个, 移除 ${res.removed} 个`);
  }

  const hits = searchSkills(store, f.search ?? '', 30);
  if (f.json) {
    console.log(JSON.stringify(hits, null, 2));
    return;
  }
  if (hits.length === 0) {
    console.log(f.search ? `未找到匹配 "${f.search}" 的 skill。` : '暂无索引的 skill。运行 planofplan skills --refresh 扫描。');
    return;
  }
  console.log(`Skills (${hits.length} 个):`);
  for (const h of hits) {
    const desc = h.description.replace(/\s+/g, ' ').slice(0, 90);
    console.log(`- \x1b[1m${h.name}\x1b[0m: ${desc}`);
    if (h.triggers && h.triggers.length > 0) {
      console.log(`  触发场景: \x1b[33m${h.triggers.slice(0, 3).join(', ')}\x1b[0m`);
    }
    console.log(`  路径: \x1b[2m${h.path}\x1b[0m`);
  }
}

async function repoHistoryCmd(): Promise<void> {
  const f = flags();
  const allTime = argv.includes('--all');
  const query = argv.slice(1).find((a, idx, arr) => {
    if (a.startsWith('-')) return false;
    const prev = idx > 0 ? arr[idx - 1] : '';
    if (['--days', '--db', '--provider', '--search', '-q', '--port', '--key', '--browser'].includes(prev ?? '')) return false;
    return true;
  }) ?? process.cwd();
  const store = openDb(f.db ?? join(ensureHome(), 'planofplan.db'));
  syncStore(store, loadConfig());
  const target = resolveRepoTarget(store, query);
  if (!target) {
    console.error(`找不到匹配 "${query}" 的本地 Git 仓库或已索引项目`);
    process.exit(1);
  }
  if (!target.repoRoot || !existsSync(join(target.repoRoot, '.git'))) {
    console.error(`项目 ${target.repoName} 缺少本地 .git 根目录(${target.repoRoot ?? 'null'}),请直接传入本地仓库路径`);
    process.exit(1);
  }
  const report = analyzeRepoHistory(store, {
    repoUrl: target.repoUrl,
    repoRoot: target.repoRoot,
    repoName: target.repoName,
    days: allTime ? null : f.days,
    refresh: f.refresh || f.rescan,
  });
  if (f.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const s = report.summary;
  console.log(`${s.repoName} · Commit 归因考古 (${allTime ? '全量' : `近 ${s.days} 天`} · ${s.dateRange || '无提交'})`);
  console.log(`  commits: ${s.totalCommits} (PR ${s.prCount}) · 缓存命中 ${s.cachedCommits} / 本次分析 ${s.newlyAnalyzedCommits} · 扫描会话 ${s.sessionsScanned} · 耗时 ${s.elapsedMs}ms`);
  console.log(`  作者归因: ${s.authorAttributed}/${s.totalCommits} (${s.authorPct}%) · 行级精确匹配: ${s.matchedLines.toLocaleString()}/${s.totalLines.toLocaleString()} (${s.matchedLinesPct}%)`);
  const tierLine = Object.entries(s.tierCounts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(' · ');
  if (tierLine) console.log(`  证据分档: ${tierLine}`);
  const provLine = Object.entries(s.providerCommits).sort((a, b) => b[1] - a[1]).map(([p, c]) => `${p}:${c}`).join(' · ');
  if (provLine) console.log(`  Agent 分布: ${provLine}`);
  if (s.modelLines.length > 0) {
    console.log('  Agent × Model 行级产出:');
    for (const m of s.modelLines.slice(0, 8)) {
      console.log(`    - ${m.provider}/${m.model}: ${m.lines.toLocaleString()} lines`);
    }
  }
  const rc = s.relayCounts;
  const totalRelays = rc.crossAgentCode + rc.crossModelCode + rc.multiSessionCode + rc.writeThenMerge;
  console.log(`  接力提交: ${totalRelays} (跨Agent ${rc.crossAgentCode} / 跨模型 ${rc.crossModelCode} / 多子会话 ${rc.multiSessionCode} / 写→合 ${rc.writeThenMerge})`);
}

// ── db ─────────────────────────────────────────────────────────────
// housekeeping 子进程(daemon 经 Scheduler 的维护 runner 派生,INV-2076):过期配额快照
// 清理 + FTS 死段合并是秒级写,放在主线程上会按住事件循环,写锁被扫描子进程占着时还要
// 先同步等锁。也可以手动跑。按子进程的缺省时长(15s)等锁。
async function dbCmd(): Promise<void> {
  const f = flags();
  const sub = argv[1];
  if (sub !== 'maintain') {
    console.error('用法: planofplan db maintain [--db 路径] [--json]');
    process.exitCode = 1;
    return;
  }
  const store = openDb(f.db ?? join(ensureHome(), 'planofplan.db'));
  try {
    const result = runHousekeeping(store);
    if (f.json) console.log(JSON.stringify({ ok: true, ...result }));
    else console.log(`housekeeping 完成:清理 ${result.pruned} 条过期快照(保留 ${result.retentionDays} 天),FTS 合并${result.optimized ? '已执行' : '跳过(库忙或索引未建)'}`);
  } finally {
    store.close();
  }
}

// ── main ────────────────────────────────────────────────────────────
const cmd = argv[0] ?? 'help';

switch (cmd) {
  case 'serve':
    await serve();
    break;
  case 'repo-history':
    await repoHistoryCmd();
    break;
  case 'skills':
    await skillsCmd();
    break;
  case 'usage':

    usage();
    break;
  case 'tokens':
  case 'token-usage':
    await tokenUsage();
    break;
  case 'sessions':
    await sessionsCmd();
    break;
  case 'experience':
    await experienceCmd();
    break;
  case 'knowledge':
    process.exitCode = await knowledgeCommand(argv.slice(1));
    break;
  case 'pricing':
    await pricingCmd();
    break;
  case 'hook':
    await hookCmd();
    break;
  case 'status':
    status();
    break;
  case 'refresh':
    await refresh();
    break;
  case 'alerts':
    await alertsCmd();
    break;
  case 'browser-auth':
    await browserAuth();
    break;
  case 'factory-auth':
    await factoryCliAuth();
    break;
  case 'auth':
    auth();
    break;
  case 'db':
    await dbCmd();
    break;
  case 'demo':
    argv[0] = 'serve';
    argv.push('--demo');
    await serve();
    break;
  case 'help':
  case '-h':
  case '--help':
  default:
    help();
    break;
}
