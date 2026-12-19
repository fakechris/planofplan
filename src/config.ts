import { homedir } from 'node:os';
import { join } from 'node:path';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { PlanConfig, ResumeConfig } from './types.ts';
import { DEFAULT_ALERT_SETTINGS, type AlertSettings } from './quota-alerts.ts';

export interface AppConfig {
  port: number;
  plans: PlanConfig[];
  /** 已补过默认 plan 的 adapter(type 层记录,INV-3293)。与 plans(instance)分开存:
   *  删光某 adapter 的 plan,不会让它在下次启动被当成新 adapter 再补回。 */
  backfilledAdapters?: string[];
  resume?: ResumeConfig;
  /** planofplan 自用的 LLM(handoff 摘要等);provider 必须是已配置 key 的。 */
  llm?: LlmConfig;
  /** 额度告警阈值(INV-922);缺省用量 80%、余额关闭。 */
  alerts?: AlertSettings;
  /** 全局出站代理兜底(INV-2015)：plan 未配 extra.proxy 时生效。
   * http(s)://[user:pass@]host:port；含密码，不落日志。 */
  proxy?: string;
}

/** LLM 选择:provider = 已配置凭据的 provider;model 自由填;baseUrl 可覆写端点。 */
export interface LlmConfig {
  provider?: string;
  /** 需求 LLM 精炼层开关(config.json 路径;env PLANOFPLAN_REQUIREMENT_LLM=1 同效)。 */
  refine?: boolean;
  model?: string;
  baseUrl?: string;
}

const DEFAULT_PLANS: PlanConfig[] = [
  {
    slug: 'antigravity',
    name: 'Antigravity CLI',
    adapter: 'agy',
    enabled: true,
    pollIntervalSec: 300,
    credRef: null,
    extra: {},
  },

  {
    slug: 'minimax',
    name: 'MiniMax legacy',
    adapter: 'minimax',
    enabled: true,
    pollIntervalSec: 60,
    credRef: null,
    extra: { region: 'cn' },
  },
  {
    slug: 'glm',
    name: 'GLM Coding Plan',
    adapter: 'glm',
    enabled: true,
    pollIntervalSec: 60,
    credRef: null,
    extra: { peakPricing: 'true' },
  },
  {
    slug: 'codex',
    name: 'OpenAI Codex',
    adapter: 'codex',
    enabled: true,
    pollIntervalSec: 60,
    credRef: null,
    extra: {},
  },
  {
    slug: 'kimi',
    name: 'Kimi Code',
    adapter: 'kimi',
    enabled: true,
    pollIntervalSec: 60,
    credRef: null,
    extra: { browser: 'safari' },
  },
  {
    slug: 'grok',
    name: 'Grok',
    adapter: 'grok',
    enabled: true,
    pollIntervalSec: 300,
    credRef: null,
    extra: {},
  },
  {
    slug: 'cursor',
    name: 'Cursor legacy',
    adapter: 'cursor',
    enabled: true,
    pollIntervalSec: 300,
    credRef: null,
    extra: {},
  },
  {
    slug: 'claude',
    name: 'Claude Code',
    adapter: 'claude',
    enabled: true,
    pollIntervalSec: 900,
    credRef: null,
    extra: {},
  },
  {
    slug: 'factory',
    name: 'Factory Droid',
    adapter: 'factory',
    enabled: true,
    pollIntervalSec: 300,
    credRef: null,
    extra: { browser: 'safari' },
  },
  {
    slug: 'deepseek',
    name: 'DeepSeek',
    adapter: 'deepseek',
    enabled: true,
    pollIntervalSec: 300,
    credRef: null,
    extra: { peakPricing: 'true' },
  },
  {
    slug: 'devin',
    name: 'Devin',
    adapter: 'devin',
    enabled: true,
    pollIntervalSec: 300,
    credRef: null,
    extra: {},
  },
  {
    slug: 'opencode-go',
    name: 'OpenCode Go',
    adapter: 'opencode-go',
    enabled: true,
    pollIntervalSec: 300,
    credRef: null,
    extra: {},
  },
];

export function homeDir(): string {
  return process.env.PLANOFPPLAN_HOME ?? join(homedir(), '.planofplan');
}

export function ensureHome(): string {
  const dir = homeDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } else {
    chmodSync(dir, 0o700);
  }
  return dir;
}

/**
 * An empty `index.db` left by early builds (INV-905). The index is planofplan.db; an
 * empty file under the old name makes anyone checking by hand open the wrong database and
 * see "no such table". Only a zero-byte file is removed — anything with content is left
 * alone. Returns whether one was removed.
 */
export function removeEmptyLegacyIndex(dir: string = homeDir()): boolean {
  const legacy = join(dir, 'index.db');
  try {
    if (statSync(legacy).size !== 0) return false;
    rmSync(legacy);
    return true;
  } catch {
    return false;
  }
}

export function configPath(): string {
  return join(ensureHome(), 'config.json');
}

/** DSH is the web GUI on 3080, not TUI. ZCode is the GUI app. Claude wrapper is optional. */
export const DEFAULT_RESUME: ResumeConfig = {
  dsh: { kind: 'url', url: 'http://127.0.0.1:3080/' },
  zcode: { kind: 'app', app: 'ZCode' },
};

export function loadConfig(): AppConfig {
  const file = configPath();
  let user: Partial<AppConfig> = {};
  if (existsSync(file)) {
    try {
      user = JSON.parse(readFileSync(file, 'utf8')) as Partial<AppConfig>;
    } catch {
      user = {};
    }
  }
  // 没有 plans 键才回落默认 plan;显式的空数组是用户删光了 plan,保持为空
  const seeded = backfillNewDefaults(
    normalizePlanSet(Array.isArray(user.plans) ? user.plans : DEFAULT_PLANS),
    Array.isArray(user.backfilledAdapters) ? user.backfilledAdapters : undefined,
  );
  return {
    port: envPort() ?? user.port ?? 9288,
    plans: seeded.plans,
    backfilledAdapters: seeded.backfilledAdapters,
    resume: { ...DEFAULT_RESUME, ...(user.resume ?? {}) },
    llm: user.llm && typeof user.llm === 'object' ? user.llm : undefined,
    alerts: normalizeAlertSettings(user.alerts),
    proxy: typeof user.proxy === 'string' && user.proxy.trim() !== '' ? user.proxy : undefined,
  };
}

/** config.json 的 alerts 段:非法值回落默认,null 表示关闭。 */
export function normalizeAlertSettings(raw: unknown): AlertSettings {
  const doc = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const usage = doc.usagePercent === undefined ? DEFAULT_ALERT_SETTINGS.usagePercent : doc.usagePercent;
  const balance = doc.balance === undefined ? DEFAULT_ALERT_SETTINGS.balance : doc.balance;
  return {
    usagePercent: usage === null ? null
      : typeof usage === 'number' && Number.isFinite(usage) && usage >= 1 && usage <= 100 ? usage : DEFAULT_ALERT_SETTINGS.usagePercent,
    balance: balance === null ? null
      : typeof balance === 'number' && Number.isFinite(balance) && balance >= 0 ? balance : DEFAULT_ALERT_SETTINGS.balance,
  };
}

/** 持久化 alerts 段(与 config.json 现有内容合并,不动其它键)。 */
export function saveAlertsConfig(settings: AlertSettings): void {
  const file = configPath();
  let doc: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      doc = {};
    }
  }
  doc.alerts = { usagePercent: settings.usagePercent, balance: settings.balance };
  mkdirSync(ensureHome(), { recursive: true });
  writeFileSync(file, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** 持久化 llm 配置段(与 config.json 现有内容合并,不动其它键)。 */
export function saveLlmConfig(partial: LlmConfig): void {
  const file = configPath();
  let doc: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      doc = {};
    }
  }
  const prev = doc.llm && typeof doc.llm === 'object' ? doc.llm as Record<string, unknown> : {};
  const next: Record<string, unknown> = { ...prev };
  for (const [key, value] of Object.entries(partial)) {
    if (value === undefined || value === '') delete next[key];
    else next[key] = value;
  }
  if (Object.keys(next).length === 0) delete doc.llm;
  else doc.llm = next;
  mkdirSync(ensureHome(), { recursive: true });
  writeFileSync(file, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
}

/**
 * 持久化 plans 配置(整体替换 config.json 的 plans 段;用户显式配置后
 * 不再回退 DEFAULT_PLANS)。设置页写这里,daemon 重启后仍生效。
 *
 * plans 为空也落盘 `[]`:删光是用户的决定,删掉键会让下次启动回落到全部默认 plan。
 * backfilledAdapters 是 type 层记录,传入才覆盖;漏传时保留磁盘上的旧记录。
 */
export function savePlansConfig(plans: PlanConfig[], backfilledAdapters?: string[]): void {
  const file = configPath();
  let doc: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      doc = {};
    }
  }
  doc.plans = plans;
  if (backfilledAdapters) doc.backfilledAdapters = backfilledAdapters;
  mkdirSync(ensureHome(), { recursive: true });
  writeFileSync(file, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
}

/**
 * 升级带来新 adapter 时,给已有 config.json 的用户补一次该 adapter 的默认 plan。
 *
 * adapter 是 type(能力,注册表里一直都在),plan 是 instance(设置页 / 菜单栏展示的
 * 那一条,可增删)。「这个 type 给这位用户补过没有」是 type 层的事实,取调用方传入的
 * 记录,不从 plans 推断:以前按「有没有 plan 在用这个 adapter」判断,用户删光某 adapter
 * 的 plan 后,下次启动就被当成新 adapter 再补回来(INV-3293)。没有记录的老配置
 * 按现有 plan 的 adapter 推断一次,升级自动补入的行为不变。
 *
 * 返回补全后的 plans 与更新后的记录(新补的 adapter 并入),由调用方随 plans 落盘。
 */
function backfillNewDefaults(
  plans: PlanConfig[],
  recorded: string[] = [],
): { plans: PlanConfig[]; backfilledAdapters: string[] } {
  const backfilled = new Set([...recorded, ...plans.map((plan) => plan.adapter)]);
  const missing = DEFAULT_PLANS.filter((def) => !backfilled.has(def.adapter));
  return {
    plans: missing.length > 0 ? [...plans, ...missing] : plans,
    backfilledAdapters: [...backfilled, ...missing.map((def) => def.adapter)],
  };
}

/** 将历史上的 GLM legacy/current 双 plan 收敛为一个 provider。 */
export function normalizePlanSet(input: PlanConfig[]): PlanConfig[] {
  const glm = input.filter((plan) => plan.adapter === 'glm');
  if (glm.length === 0) {
    return input;
  }
  if (glm.length === 1 && glm[0]!.slug === 'glm') {
    return input.map((plan) => ({
      ...plan,
      extra: withoutGlmRegion(plan.extra),
    }));
  }

  const selected = glm.find((plan) => plan.slug === 'glm_current')
    ?? glm.find((plan) => plan.slug === 'glm_legacy')
    ?? glm[0]!;
  const { region: _region, ...extra } = selected.extra ?? {};
  const canonical: PlanConfig = {
    ...selected,
    slug: 'glm',
    name: 'GLM Coding Plan',
    extra,
  };
  const firstGlmIndex = input.findIndex((plan) => plan.adapter === 'glm');
  return input
    .filter((plan) => plan.adapter !== 'glm')
    .toSpliced(firstGlmIndex, 0, canonical);
}

function withoutGlmRegion(extra: Record<string, string>): Record<string, string> {
  const { region: _region, ...rest } = extra ?? {};
  return rest;
}

function envPort(): number | null {
  const raw = process.env.PLANOFPPLAN_PORT;
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export { DEFAULT_PLANS };
