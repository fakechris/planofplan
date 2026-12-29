import { forEachJsonlLine } from './jsonl-stream.ts';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import type { Store } from './db.ts';
import type {
  UsageAggregate,
  UsageConfidence,
  UsageRecord,
  UsageReport,
  PlanUsageSummary,
  UsageScanFile,
  UsageSource,
} from './types.ts';
import { fetchOfficialUsage } from './official-usage.ts';
import { collectSessionCatalog } from './sessions.ts';
import { discoverOrbitalWorkspaces } from './orbital-session.ts';
import { modelPriceFor } from './pricing.ts';
import { extractAntigravityUsage, antigravityConversationId } from './antigravity-usage.ts';
import { wholeMtimeMs } from './mtime.ts';
import { workBuddyModelOf, workBuddyNumericUsage, workbuddyProjectsRoot } from './workbuddy-session.ts';
import { minimaxCodeModelOf, minimaxCodeNumericUsage, minimaxCodeSessionsRoot } from './minimax-code-session.ts';

const DAY_MS = 86_400_000;

interface NumericUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

interface UsageScanOptions {
  since?: number;
  until?: number;
  project?: string | null;
}

export interface CollectUsageOptions extends UsageScanOptions {
  includeOfficial?: boolean;
  /** Orbital 台账的工作区来源(见 orbital-session.ts 的 discoverOrbitalWorkspaces);dataDir 传 null 关闭注册表。 */
  orbitalRoots?: string[] | null;
  orbitalDataDir?: string | null;
  codexRoot?: string;
  claudeRoots?: string[];
  droidRoot?: string;
  zcodeRoot?: string;
  kimiRoot?: string;
  grokRoot?: string;
  dshRoot?: string;
  antigravityRoot?: string;
  opencodeRoot?: string;
  ampRoot?: string;
  workbuddyRoot?: string;
  doubaoRoot?: string;
  minimaxCodeRoot?: string;
}

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function parseTimestamp(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function dayFor(timestamp: number): string {
  // 本地时区分桶：daemon、web、menubar 同机运行，「今日」必须在三处一致。
  const d = new Date(timestamp);
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

function usageFromRecord(value: Record<string, unknown>): NumericUsage {
  const inputTokens = finiteNumber(value.input_tokens);
  const cachedInputTokens = finiteNumber(value.cached_input_tokens) || finiteNumber(value.cache_read_input_tokens);
  const cacheCreationInputTokens = finiteNumber(value.cache_creation_input_tokens);
  const outputTokens = finiteNumber(value.output_tokens);
  const reasoningOutputTokens = finiteNumber(value.reasoning_output_tokens);
  const totalTokens = finiteNumber(value.total_tokens)
    || inputTokens + cachedInputTokens + cacheCreationInputTokens + outputTokens;
  return {
    inputTokens,
    cachedInputTokens,
    cacheCreationInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

function usageFromCamelCase(value: Record<string, unknown>): NumericUsage {
  const inputTokens = finiteNumber(value.inputTokens);
  const cachedInputTokens = finiteNumber(value.cacheReadTokens)
    || finiteNumber(value.inputCacheRead);
  const cacheCreationInputTokens = finiteNumber(value.cacheWriteTokens)
    || finiteNumber(value.inputCacheCreation);
  const outputTokens = finiteNumber(value.outputTokens)
    || finiteNumber(value.output);
  const reasoningOutputTokens = finiteNumber(value.reasoningTokens);
  const totalTokens = finiteNumber(value.totalTokens)
    || inputTokens + cachedInputTokens + cacheCreationInputTokens + outputTokens;
  return {
    inputTokens,
    cachedInputTokens,
    cacheCreationInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

function subtractUsage(current: NumericUsage, previous: NumericUsage | null): NumericUsage {
  if (!previous) return current;
  return {
    inputTokens: current.inputTokens >= previous.inputTokens
      ? current.inputTokens - previous.inputTokens
      : current.inputTokens,
    cachedInputTokens: current.cachedInputTokens >= previous.cachedInputTokens
      ? current.cachedInputTokens - previous.cachedInputTokens
      : current.cachedInputTokens,
    cacheCreationInputTokens: current.cacheCreationInputTokens >= previous.cacheCreationInputTokens
      ? current.cacheCreationInputTokens - previous.cacheCreationInputTokens
      : current.cacheCreationInputTokens,
    outputTokens: current.outputTokens >= previous.outputTokens
      ? current.outputTokens - previous.outputTokens
      : current.outputTokens,
    reasoningOutputTokens: current.reasoningOutputTokens >= previous.reasoningOutputTokens
      ? current.reasoningOutputTokens - previous.reasoningOutputTokens
      : current.reasoningOutputTokens,
    totalTokens: current.totalTokens >= previous.totalTokens
      ? current.totalTokens - previous.totalTokens
      : current.totalTokens,
  };
}

function hasTokens(usage: NumericUsage): boolean {
  return usage.inputTokens > 0
    || usage.cachedInputTokens > 0
    || usage.cacheCreationInputTokens > 0
    || usage.outputTokens > 0
    || usage.reasoningOutputTokens > 0
    || usage.totalTokens > 0;
}

function stableModel(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim() : 'unknown';
}

/** dsh-track Web GUI 基址（deep-link-handoff.md：DSH_WEB_URL，默认 3080）。 */
function dshWebBaseUrl(): string {
  return (process.env.DSH_WEB_URL ?? 'http://127.0.0.1:3080').replace(/\/+$/, '');
}

/**
 * 家族级估算价格表（USD / MTok）。coding plan 场景下这是「折算金额」而非
 * 账单——按 API 牌价折算消耗当量，未知家族保持 null 而不是虚构精度。
 * 数值可按各家公示价随时调整。
 */
const MODEL_PRICE_FAMILIES: Array<{
  match: RegExp;
  input: number;
  cached: number;
  cacheCreation: number;
  output: number;
}> = [
  // opus 5 系现价(LiteLLM 快照 claude-opus-5-5:$4/$20/cache read $0.20/write $5;
  // 快照缺席时的家族兜底,数值与 2026-11 快照同步)。旧 /opus/ 兜底($15/$75)
  // 是 Opus 3 时代价,cache read 占比高的轨道会虚高 3 倍以上。
  { match: /opus-5|opus-4-[5-9]|opus-4\.5/, input: 4, cached: 0.2, cacheCreation: 5, output: 20 },
  // fable 是旗舰档(claude-fable-5-1 快照价 $10/$50/cache $0.25/write $12.5),
  // 不是 sonnet 档——此前按 sonnet 价算,7 天偏低 3 倍。
  { match: /fable/, input: 10, cached: 0.25, cacheCreation: 12.5, output: 50 },
  // Opus 3 等历史模型兜底(2024-02 牌价)
  { match: /opus/, input: 15, cached: 1.5, cacheCreation: 18.75, output: 75 },
  { match: /sonnet/, input: 3, cached: 0.3, cacheCreation: 3.75, output: 15 },
  { match: /haiku/, input: 1, cached: 0.1, cacheCreation: 1.25, output: 5 },
  { match: /^gpt-5/, input: 1.25, cached: 0.125, cacheCreation: 1.25, output: 10 },
  // gpt-6.1-sol(developers.openai.com/api/docs/pricing,2026-11):input $2 /
  // cached $0.10 / cache write $2.50 / output $10。terra 价格不同,不泛化到 6.1。
  { match: /gpt-6\.1-sol/, input: 2, cached: 0.1, cacheCreation: 2.5, output: 10 },
  // gpt-6-astra(同页):input $10 / cached $1.00 / 30m write $12.50 / output $50,
  // 均 short-context 档(long-context 翻倍,按短档估)。
  { match: /gpt-6-astra/, input: 10, cached: 1, cacheCreation: 12.5, output: 50 },
  // grok-4.7(docs.x.ai/developers/pricing,2026-11):<200K prompt 档 $2.20/
  // $0.55/$6.60;>200K 档翻倍,coding plan 会话多数在低档,按低档估。
  { match: /grok-4\.7/, input: 2.2, cached: 0.55, cacheCreation: 0, output: 6.6 },
  // 混元 hy4(hunyuan.tencent.com,2026-11):¥6/¥0.3(缓存命中)/¥18 每百万,
  // 按 ≈7.24 折美元;限时 5 折不折入,保持牌价。
  { match: /hy4|hunyuan/i, input: 0.83, cached: 0.04, cacheCreation: 0, output: 2.5 },
  { match: /deepseek.*flash/, input: 0.1, cached: 0.01, cacheCreation: 0.13, output: 0.4 },
  { match: /deepseek/, input: 0.5, cached: 0.05, cacheCreation: 0.63, output: 2 },
  { match: /^glm-?5/, input: 0.6, cached: 0.06, cacheCreation: 0.75, output: 2.2 },
  { match: /kimi/, input: 0.6, cached: 0.06, cacheCreation: 0.75, output: 2.2 },
  { match: /minimax-m/i, input: 0.6, cached: 0.06, cacheCreation: 0.75, output: 2.2 },
];

/**
 * OpenAI 语义归一:prompt(input_tokens)全量含 cached 与 cache_creation,拆成
 * 「非缓存输入 + cached」两列,使 INPUT + CACHE READ + OUTPUT = TOTAL 与
 * Anthropic 口径(claude 的 input_tokens 天然不含 cache read)一致——存储、
 * 展示、costFor 三处统一,cached 不再被重复计价或对不上账。
 */
export function splitCachedInput(usage: NumericUsage): NumericUsage {
  const overlap = Math.min(usage.cachedInputTokens + usage.cacheCreationInputTokens, usage.inputTokens);
  return { ...usage, inputTokens: usage.inputTokens - overlap };
}

function costFor(
  model: string,
  usage: Pick<NumericUsage, 'inputTokens' | 'cachedInputTokens' | 'cacheCreationInputTokens' | 'outputTokens'>,
): number | null {
  const normalized = model.toLowerCase();
  // 回退链:价格快照(可刷新的数据文件,新模型不再等代码更新) → 家族正则 → null。
  // 两套价格同为 USD/MTok;快照条目来自 LiteLLM(缺 cache 价的字段按 0 计)。
  const price = modelPriceFor(model) ?? (() => {
    const family = MODEL_PRICE_FAMILIES.find((f) => f.match.test(normalized));
    return family ? { input: family.input, cached: family.cached, cacheCreation: family.cacheCreation, output: family.output } : null;
  })();
  if (!price) return null;
  // 存储口径统一后 inputTokens 已是非缓存输入(OpenAI 语义在入库前
  // splitCachedInput 拆开,Anthropic 语义天然不含),直接计价
  return (
    (usage.inputTokens * price.input
      + usage.cachedInputTokens * price.cached
      + usage.cacheCreationInputTokens * price.cacheCreation
      + usage.outputTokens * price.output) / 1_000_000
  );
}

function record(
  id: string,
  provider: string,
  model: string,
  timestamp: number,
  usage: NumericUsage,
  source: UsageSource = 'local',
  confidence: UsageConfidence = 'measured',
  options: {
    sessionId?: string | null;
    project?: string | null;
    sourceFile?: string | null;
    estimatedCostUsd?: number | null;
    billableTokens?: number | null;
  } = {},
): UsageRecord {
  return {
    id,
    day: dayFor(timestamp),
    timestamp,
    provider,
    model,
    sessionId: options.sessionId ?? null,
    project: options.project ?? null,
    sourceFile: options.sourceFile ?? null,
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    cacheCreationInputTokens: usage.cacheCreationInputTokens,
    outputTokens: usage.outputTokens,
    reasoningOutputTokens: usage.reasoningOutputTokens,
    totalTokens: usage.totalTokens
      || usage.inputTokens
      + usage.cachedInputTokens
      + usage.cacheCreationInputTokens
      + usage.outputTokens,
    billableTokens: options.billableTokens ?? null,
    estimatedCostUsd: options.estimatedCostUsd ?? costFor(model, usage),
    source,
    confidence,
    fetchedAt: Date.now(),
  };
}

function jsonlFiles(root: string, since: number): string[] {
  if (!existsSync(root)) return [];
  try {
    if (statSync(root).isFile()) {
      return root.endsWith('.jsonl') ? [root] : [];
    }
  } catch {
    return [];
  }
  const files: string[] = [];
  const visit = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(path);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stat = statSync(path);
          const datedPath = path.match(/(?:^|[/\\])(\d{4})[/\\](\d{2})[/\\](\d{2})[/\\]/);
          const pathDay = datedPath
            ? Date.parse(`${datedPath[1]}-${datedPath[2]}-${datedPath[3]}T00:00:00.000Z`)
            : null;
          // 路径日期与 mtime 任一在窗口附近即收(取较新者):跨天常驻会话
          // (10-24 创建、被反复 resume、事件持续写入今天,mtime=今天)不能按
          // 路径日期当旧档排除——实测漏掉 459MB/3.4B tokens 的常驻文件,
          // 7 天窗少算 ~1.3B(ccusage glob 全量收,对照发现)。
          const freshest = pathDay != null
            ? Math.max(pathDay, wholeMtimeMs(stat))
            : wholeMtimeMs(stat);
          if (freshest + DAY_MS >= since || wholeMtimeMs(stat) >= since - 2 * DAY_MS) {
            files.push(path);
          }
        } catch {
          /* file may be rotated while scanning */
        }
      }
    }
  };
  visit(root);
  return files.sort();
}

function inRange(timestamp: number, since: number, until: number): boolean {
  return timestamp >= since && timestamp < until;
}

/** Antigravity 会话库:conversations/ 一层的 *.db(SQLite)。 */
function dbFiles(root: string, since: number): string[] {
  if (!existsSync(root)) return [];
  try {
    if (statSync(root).isFile()) return [root];
    return readdirSync(root)
      .filter((name) => name.endsWith('.db'))
      .map((name) => join(root, name))
      .filter((path) => {
        try {
          return wholeMtimeMs(statSync(path)) >= since - 2 * 86_400_000;
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

function filesForRoot(root: string, since: number, suffix = '.jsonl'): string[] {
  if (!existsSync(root)) return [];
  try {
    if (statSync(root).isFile()) return [root];
  } catch {
    return [];
  }
  return jsonlFiles(root, since).filter((file) => file.endsWith(suffix));
}

function readZstdJsonl(file: string): string[] {
  try {
    const output = execFileSync(
      process.env.ZSTD_PATH?.trim()
        || (existsSync('/opt/homebrew/bin/zstd') ? '/opt/homebrew/bin/zstd' : 'zstd'),
      ['-dc', file],
      { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 },
    );
    return output.split(/\r?\n/);
  } catch {
    return [];
  }
}

function scanJsonlFiles(
  files: string[],
  parse: (value: Record<string, unknown>, file: string, lineIndex: number) => UsageRecord | null,
): UsageRecord[] {
  const result: UsageRecord[] = [];
  for (const file of files) {
    let lineIndex = 0;
    try {
      forEachJsonlLine(file, 0, (line) => {
        lineIndex += 1;
        if (!line.trim()) return;
        let value: unknown;
        try { value = JSON.parse(line); } catch { return; }
        if (!value || typeof value !== 'object') return;
        const item = parse(value as Record<string, unknown>, file, lineIndex);
        if (item) result.push({ ...item, sourceFile: file });
      }, true);
    } catch { /* unreadable or concurrently removed */ }
  }
  return result;
}

function parseZcodeRecord(
  value: Record<string, unknown>,
  file: string,
  lineIndex: number,
  since: number,
  until: number,
): UsageRecord | null {
  if (value.type !== 'model_io') return null;
  const timestamp = parseTimestamp(value.completedAt ?? value.startedAt, wholeMtimeMs(statSync(file)));
  if (!inRange(timestamp, since, until)) return null;
  const response = value.response && typeof value.response === 'object'
    ? value.response as Record<string, unknown>
    : {};
  const usage = response.usage && typeof response.usage === 'object'
    ? response.usage as Record<string, unknown>
    : null;
  if (!usage) return null;
  const modelInfo = value.model && typeof value.model === 'object'
    ? value.model as Record<string, unknown>
    : {};
  const model = stableModel(response.modelId ?? modelInfo.modelId ?? 'unknown');
  const sessionId = typeof value.sessionId === 'string' ? value.sessionId : null;
  // zcode 的 inputTokens 是含缓存的 prompt 总量(OpenAI 语义,与 codex 相同;2026-12 本机
  // 实测 8270 行里带缓存的 7797 行全部 total = input + output、cached ⊆ input),入库前同样
  // 拆成非缓存输入 + cached,否则 costFor 把缓存再按输入价计一遍(INV-3629)。totalTokens
  // 取来源给的值,拆分后四段之和恰好等于它;来源没给时 usageFromCamelCase 是按拆分前的
  // 四段合成的(缓存算了两遍),要按拆分后的四段重新合成。
  const split = splitCachedInput(usageFromCamelCase(usage));
  if (!finiteNumber(usage.totalTokens)) {
    split.totalTokens = split.inputTokens + split.cachedInputTokens + split.cacheCreationInputTokens + split.outputTokens;
  }
  return record(
    `local:zcode:${file}:${typeof value.requestId === 'string' ? value.requestId : lineIndex}`,
    'zcode',
    model,
    timestamp,
    split,
    'local',
    'measured',
    { sessionId },
  );
}

export function scanZcodeLogs(root: string, since = Date.now() - 30 * DAY_MS, until = Date.now()): UsageRecord[] {
  return scanJsonlFiles(
    filesForRoot(root, since),
    (value, file, lineIndex) => parseZcodeRecord(value, file, lineIndex, since, until),
  );
}

/**
 * zcode 旧行自愈(INV-3629):拆缓存修正之前入库的行 input_tokens 仍是含缓存的总量。
 * 不走"扫描状态升版 → 重扫":zcode 的 model-io 日志随会话结束被删(2026-12 本机实测
 * 8270 行的 127 个源文件里 124 个已不在磁盘上),重扫回填不了,只能就地改写。每次刷新
 * 先跑一遍,按签名筛选是幂等的;旧版 daemon 在两次刷新之间写入的行也会被顺带修正。
 * 返回改写的行数。
 */
export function healZcodeCachedInput(store: Store): number {
  return store.healZcodeUnsplitCache((model, usage) => costFor(model, usage));
}

function parseKimiCliRecord(
  value: Record<string, unknown>,
  file: string,
  lineIndex: number,
  since: number,
  until: number,
): UsageRecord | null {
  if (value.type !== 'usage.record' || !value.usage || typeof value.usage !== 'object') return null;
  const timestamp = parseTimestamp(value.time, wholeMtimeMs(statSync(file)));
  if (!inRange(timestamp, since, until)) return null;
  const usage = value.usage as Record<string, unknown>;
  const numeric: NumericUsage = {
    inputTokens: finiteNumber(usage.inputOther),
    cachedInputTokens: finiteNumber(usage.inputCacheRead),
    cacheCreationInputTokens: finiteNumber(usage.inputCacheCreation),
    outputTokens: finiteNumber(usage.output),
    reasoningOutputTokens: 0,
    totalTokens: 0,
  };
  numeric.totalTokens = numeric.inputTokens
    + numeric.cachedInputTokens
    + numeric.cacheCreationInputTokens
    + numeric.outputTokens;
  return record(
    `local:kimi-cli:${file}:${lineIndex}`,
    'kimi-cli',
    stableModel(value.model),
    timestamp,
    numeric,
    'local',
    'measured',
  );
}

export function scanKimiCliLogs(root: string, since = Date.now() - 30 * DAY_MS, until = Date.now()): UsageRecord[] {
  return scanJsonlFiles(
    filesForRoot(root, since),
    (value, file, lineIndex) => parseKimiCliRecord(value, file, lineIndex, since, until),
  );
}

function parseGrokRecord(
  value: Record<string, unknown>,
  file: string,
  lineIndex: number,
  since: number,
  until: number,
  modelState: { lastModel: string | null },
): UsageRecord | null {
  const ctx = value.ctx;
  if (!ctx || typeof ctx !== 'object') return null;
  const context = ctx as Record<string, unknown>;
  // "model catalog: notifying clients" 事件带 current_model_id:顺序扫描
  // 就近记忆,usage 行自身的 ctx 里没有模型字段(实测 15977 行零命中)
  if (typeof context.current_model_id === 'string' && context.current_model_id) {
    modelState.lastModel = context.current_model_id;
    return null;
  }
  if (
    context.prompt_tokens == null
    && context.completion_tokens == null
    && context.reasoning_tokens == null
  ) return null;
  const timestamp = parseTimestamp(value.ts, wholeMtimeMs(statSync(file)));
  if (!inRange(timestamp, since, until)) return null;
  const numeric = splitCachedInput({
    inputTokens: finiteNumber(context.prompt_tokens),
    cachedInputTokens: finiteNumber(context.cached_prompt_tokens),
    cacheCreationInputTokens: 0,
    outputTokens: finiteNumber(context.completion_tokens),
    reasoningOutputTokens: finiteNumber(context.reasoning_tokens),
    totalTokens: finiteNumber(context.prompt_tokens) + finiteNumber(context.completion_tokens),
  });
  return record(
    `local:grok-cli:${file}:${lineIndex}`,
    'grok-cli',
    stableModel(context.model ?? context.model_id ?? modelState.lastModel ?? 'unknown'),
    timestamp,
    numeric,
    'local',
    'measured',
    { sessionId: typeof value.sid === 'string' ? value.sid : null },
  );
}

/** unified.jsonl 里出现过的 current_model_id 去重集合(全文件唯一时用作默认模型,
 *  覆盖首条 catalog 事件之前的 usage 行;多模型混杂时只做顺序就近)。 */
function grokLogModels(path: string): string[] {
  const seen = new Set<string>();
  let raw = '';
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  for (const line of raw.split('\n')) {
    if (!line.includes('current_model_id')) continue;
    try {
      const ctx = (JSON.parse(line) as { ctx?: { current_model_id?: unknown } }).ctx;
      if (ctx && typeof ctx.current_model_id === 'string' && ctx.current_model_id) {
        seen.add(ctx.current_model_id);
      }
    } catch {
      /* 脏行跳过 */
    }
  }
  return [...seen];
}

export function scanGrokLogs(root: string, since = Date.now() - 30 * DAY_MS, until = Date.now()): UsageRecord[] {
  const file = existsSync(root) && statSync(root).isFile() ? root : join(root, 'logs', 'unified.jsonl');
  const files = filesForRoot(file, since);
  // 先收集每个文件的模型集合;唯一的作为该文件默认模型(实测 grok-cli 全程
  // 单模型 grok-4.7,21 条 catalog 事件零切换)。state 按文件复用,顺序就近记忆
  const states = new Map(files.map((path) => {
    const models = grokLogModels(path);
    return [path, { lastModel: models.length === 1 ? models[0]! : null }];
  }));
  return scanJsonlFiles(
    files,
    (value, path, lineIndex) => parseGrokRecord(value, path, lineIndex, since, until, states.get(path) ?? { lastModel: null }),
  );
}

function parseDshRecord(
  value: Record<string, unknown>,
  file: string,
  lineIndex: number,
  since: number,
  until: number,
): UsageRecord | null {
  if (value.type !== 'assistant/message' || !value.data || typeof value.data !== 'object') return null;
  const data = value.data as Record<string, unknown>;
  if (!data.usage || typeof data.usage !== 'object') return null;
  const timestamp = parseTimestamp(value.time, wholeMtimeMs(statSync(file)));
  if (!inRange(timestamp, since, until)) return null;
  const message = data.message && typeof data.message === 'object'
    ? data.message as Record<string, unknown>
    : {};
  const source = message.source && typeof message.source === 'object'
    ? message.source as Record<string, unknown>
    : {};
  const route = data.route && typeof data.route === 'object'
    ? data.route as Record<string, unknown>
    : {};
  return record(
    `local:dsh:${file}:${typeof value.seq === 'number' ? value.seq : lineIndex}`,
    'dsh',
    stableModel(source.model ?? data.model ?? route.model ?? 'unknown'),
    timestamp,
    usageFromCamelCase(data.usage as Record<string, unknown>),
    'local',
    'measured',
    { sessionId: file.replace(/[/\\][^/\\]+$/, '').replace(/^.*[/\\]/, '') },
  );
}

export function scanDshLogs(root: string, since = Date.now() - 30 * DAY_MS, until = Date.now()): UsageRecord[] {
  const files = filesForRoot(root, since);
  const rootIsFile = existsSync(root) && statSync(root).isFile();
  const compressed = rootIsFile && root.endsWith('.jsonl.zstd')
    ? [root]
    : existsSync(root) && !rootIsFile
    ? (() => {
      const result: string[] = [];
      const visit = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if (entry.isDirectory()) visit(path);
          else if (entry.isFile() && entry.name.endsWith('.jsonl.zstd')) {
            try {
              if (wholeMtimeMs(statSync(path)) >= since - 2 * DAY_MS) result.push(path);
            } catch { /* rotated file */ }
          }
        }
      };
      visit(root);
      return result;
    })()
    : [];
  const result = scanJsonlFiles(
    files,
    (value, file, lineIndex) => parseDshRecord(value, file, lineIndex, since, until),
  );
  for (const file of compressed) {
    let lineIndex = 0;
    for (const line of readZstdJsonl(file)) {
      lineIndex += 1;
      if (!line.trim()) continue;
      try {
        const value = JSON.parse(line) as Record<string, unknown>;
        const item = parseDshRecord(value, file, lineIndex, since, until);
        if (item) result.push({ ...item, sourceFile: file });
      } catch { /* malformed event */ }
    }
  }
  return result;
}

export function scanDroidLogs(_root: string, _since = Date.now() - 30 * DAY_MS, _until = Date.now()): UsageRecord[] {
  // Factory/Droid session JSONL currently has no per-turn usage record. Do not
  // treat compaction summaryTokens or message metadata as consumption.
  return [];
}

/** workbuddy:function_call 行的 providerData.usage(每条是一次独立 chatcmpl
 *  请求,measured 口径);assistant 主响应不带 usage,本地只入账有记录的请求。 */
function parseWorkBuddyRecord(
  value: Record<string, unknown>,
  file: string,
  lineIndex: number,
  since: number,
  until: number,
): UsageRecord | null {
  if (value.type !== 'function_call') return null;
  const providerData = value.providerData && typeof value.providerData === 'object'
    ? value.providerData as Record<string, unknown>
    : {};
  if (!providerData.usage || typeof providerData.usage !== 'object') return null;
  const timestamp = parseTimestamp(value.timestamp, wholeMtimeMs(statSync(file)));
  if (!inRange(timestamp, since, until)) return null;
  return record(
    `local:workbuddy:${file}:${lineIndex}`,
    'workbuddy',
    workBuddyModelOf(value),
    timestamp,
    workBuddyNumericUsage(providerData.usage as Record<string, unknown>),
    'local',
    'measured',
    { sessionId: typeof value.sessionId === 'string' ? value.sessionId : null },
  );
}

/** 递归扫 projects 下全部 .jsonl(含 subagents 子会话,消耗同样真实)。
 *  `.file-rollback.ndjson` 非 .jsonl 天然排除。 */
export function scanWorkBuddyLogs(root: string, since = Date.now() - 30 * DAY_MS, until = Date.now()): UsageRecord[] {
  return scanJsonlFiles(
    jsonlFiles(root, since),
    (value, file, lineIndex) => parseWorkBuddyRecord(value, file, lineIndex, since, until),
  );
}

/** minimax-code:messages.jsonl 的 assistant 行 message.usage;四字段不相交
 *  (total = input+output+cacheRead 实测成立),入库不拆列。 */
function parseMinimaxCodeRecord(
  value: Record<string, unknown>,
  file: string,
  lineIndex: number,
  since: number,
  until: number,
): UsageRecord | null {
  const message = value.message && typeof value.message === 'object'
    ? value.message as Record<string, unknown> : null;
  if (!message || message.role !== 'assistant') return null;
  const usage = message.usage && typeof message.usage === 'object'
    ? message.usage as Record<string, unknown> : null;
  if (!usage) return null;
  const timestamp = parseTimestamp(message.timestamp, wholeMtimeMs(statSync(file)));
  if (!inRange(timestamp, since, until)) return null;
  return record(
    `local:minimax-code:${file}:${lineIndex}`,
    'minimax-code',
    minimaxCodeModelOf(message),
    timestamp,
    minimaxCodeNumericUsage(usage),
    'local',
    'measured',
    // 行内只有 message_id(逐条消息 id,非会话 id):不传 sessionId——
    // 会话目录行由 messages.jsonl 正式提取提供,否则 usage stub 会按
    // message_id 每条建一行孤儿会话(实测 30 天窗 8092 行)
  );
}

/** 递归扫 v2/sessions 下全部 messages.jsonl。 */
export function scanMinimaxCodeLogs(root: string, since = Date.now() - 30 * DAY_MS, until = Date.now()): UsageRecord[] {
  return scanJsonlFiles(
    jsonlFiles(root, since),
    (value, file, lineIndex) => parseMinimaxCodeRecord(value, file, lineIndex, since, until),
  );
}

// cursor 版本：v1 错误地把 last_token_usage（每 turn 完整值）当累计值做差分，
// 跨 turn 大幅少算。v2 改用 total_token_usage（session 级累计，实测单调递增）
// 做差分。v3(2026-11-10) 改回 last_token_usage 优先直加 + 元组去重 +
// subagent 重放过滤:total 在 resume 链上延续(新文件从父终值继续),per-file
// 差分把父历史双计到 resume 文件首事件(ccusage 对照实测 7 天窗多 ~830M);
// 同时补 jsonlFiles 的跨天常驻文件按路径日期漏收。旧 cursor 解析失败 →
// 触发全量重扫，DB 里的记录随 replaceUsageRecordsForFiles 自愈。
const CODEX_CURSOR_VERSION = 3;

interface CodexCursor {
  v: number;
  parsedBytes: number;
  sessionId: string | null;
  model: string;
  turnId: string | null;
  previous: NumericUsage | null;
  eventIndex: number;
  cwd: string | null;
  subagent: boolean;
  replayBoundary: boolean;
  creationMinute: string | null;
  /** last 直加口径的去重键(滚动上限,防 cursor 无界膨胀)。 */
  dedupeKeys: string[];
}

function emptyCodexCursor(): CodexCursor {
  return {
    v: CODEX_CURSOR_VERSION,
    parsedBytes: 0,
    sessionId: null,
    model: 'unknown',
    turnId: null,
    previous: null,
    eventIndex: 0,
    cwd: null,
    subagent: false,
    replayBoundary: false,
    creationMinute: null,
    dedupeKeys: [],
  };
}

function parseCodexCursor(value: string | null | undefined): CodexCursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<CodexCursor>;
    if (
      parsed.v !== CODEX_CURSOR_VERSION
      || typeof parsed.parsedBytes !== 'number'
      || typeof parsed.eventIndex !== 'number'
      || typeof parsed.model !== 'string'
    ) return null;
    const previous = parsed.previous && typeof parsed.previous === 'object'
      ? {
        inputTokens: finiteNumber((parsed.previous as NumericUsage).inputTokens),
        cachedInputTokens: finiteNumber((parsed.previous as NumericUsage).cachedInputTokens),
        cacheCreationInputTokens: finiteNumber((parsed.previous as NumericUsage).cacheCreationInputTokens),
        outputTokens: finiteNumber((parsed.previous as NumericUsage).outputTokens),
        reasoningOutputTokens: finiteNumber((parsed.previous as NumericUsage).reasoningOutputTokens),
        totalTokens: finiteNumber((parsed.previous as NumericUsage).totalTokens),
      }
      : null;
    return {
      v: CODEX_CURSOR_VERSION,
      parsedBytes: Math.max(0, parsed.parsedBytes),
      sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : null,
      model: stableModel(parsed.model),
      turnId: typeof parsed.turnId === 'string' ? parsed.turnId : null,
      cwd: typeof parsed.cwd === 'string' ? parsed.cwd : null,
      previous,
      eventIndex: Math.max(0, parsed.eventIndex),
      subagent: parsed.subagent === true,
      replayBoundary: parsed.replayBoundary === true,
      creationMinute: typeof parsed.creationMinute === 'string' ? parsed.creationMinute : null,
      dedupeKeys: Array.isArray(parsed.dedupeKeys)
        ? parsed.dedupeKeys.filter((k): k is string => typeof k === 'string').slice(-4096)
        : [],
    };
  } catch {
    return null;
  }
}

function scanCodexFile(
  file: string,
  since: number,
  until: number,
  initialCursor: CodexCursor | null = null,
): { records: UsageRecord[]; cursor: CodexCursor } {
  let fileSize: number;
  try {
    fileSize = statSync(file).size;
    if (fileSize > 500 * 1024 * 1024) return { records: [], cursor: initialCursor ?? emptyCodexCursor() };
  } catch { return { records: [], cursor: initialCursor ?? emptyCodexCursor() }; }
  const start = initialCursor && initialCursor.parsedBytes <= fileSize ? initialCursor.parsedBytes : 0;
  const cursor = initialCursor && start > 0 ? { ...initialCursor } : emptyCodexCursor();
  const dedupeCache = new Set(cursor.dedupeKeys);
  const result: UsageRecord[] = [];
  try {
    forEachJsonlLine(file, start, (line, end) => {
      cursor.parsedBytes = end;
      if (!line.trim()) return;
      let rootValue: unknown;
      try {
        rootValue = JSON.parse(line);
      } catch {
        return;
      }
      if (!rootValue || typeof rootValue !== 'object') return;
      const rootRecord = rootValue as Record<string, unknown>;
      const payload = rootRecord.payload;
      if (!payload || typeof payload !== 'object') return;
      const payloadRecord = payload as Record<string, unknown>;
      if (rootRecord.type === 'session_meta') {
        const session = payloadRecord.session_id ?? payloadRecord.id;
        if (typeof session === 'string') cursor.sessionId = session;
        // subagent 检测(借鉴 ccusage):subagent rollout 重放父会话的全部
        // token 历史,last 直加口径会把父历史双计。重放事件全部共享创建
        // 时刻(同一分钟),首个不同分钟即重放边界;边界前只推进差分基准。
        if (!cursor.subagent) {
          const source = payloadRecord.source && typeof payloadRecord.source === 'object'
            ? payloadRecord.source as Record<string, unknown> : null;
          const subagent = source && typeof source.subagent === 'object'
            ? source.subagent as Record<string, unknown> : null;
          if (payloadRecord.forked_from_id != null || subagent?.thread_spawn != null) {
            cursor.subagent = true;
            if (cursor.creationMinute == null && typeof rootRecord.timestamp === 'string') {
              cursor.creationMinute = rootRecord.timestamp.slice(0, 16);
            }
          }
        }
      }
      if (rootRecord.type === 'turn_context') {
        cursor.model = stableModel(payloadRecord.model);
        cursor.turnId = typeof payloadRecord.turn_id === 'string' ? payloadRecord.turn_id : null;
        if (typeof payloadRecord.cwd === 'string' && payloadRecord.cwd.trim()) {
          cursor.cwd = payloadRecord.cwd.trim();
        }
      }
      if (rootRecord.type !== 'event_msg' || payloadRecord.type !== 'token_count') return;
      const info = payloadRecord.info;
      if (!info || typeof info !== 'object') return;
      const infoRecord = info as Record<string, unknown>;
      const timestamp = parseTimestamp(rootRecord.timestamp, Date.now());
      // subagent 重放段(与创建同分钟的事件是父历史重放)在任何口径下都
      // 跳过:last 直加会把重放的 last 全量双计,total 差分需推进基准。
      // 首个不同分钟 = 重放结束,此后正常入账(同 ccusage)。
      if (cursor.subagent && !cursor.replayBoundary && cursor.creationMinute != null) {
        const minute = typeof rootRecord.timestamp === 'string' ? rootRecord.timestamp.slice(0, 16) : '';
        if (minute === cursor.creationMinute) {
          const replayedTotal = infoRecord.total_token_usage;
          if (replayedTotal && typeof replayedTotal === 'object') {
            cursor.previous = splitCachedInput(usageFromRecord(replayedTotal as Record<string, unknown>));
          }
          return;
        }
        cursor.replayBoundary = true;
      }
      // total_token_usage 是 session 级累计值:跨 resume 链延续(resume 新文件
      // 从父文件终值继续),per-file 差分会把父历史双计到 resume 文件首事件
      // (实测 11-05/11-09 各多 ~300-500M,ccusage 对照发现)。因此改为
      // last_token_usage 优先直加(每 turn 完整值,不受 resume 影响,同
      // ccusage);无 last 的旧格式才退回 total 差分。
      const lastValue = infoRecord.last_token_usage;
      const totalValue = infoRecord.total_token_usage;
      let delta: NumericUsage | null = null;
      if (lastValue && typeof lastValue === 'object') {
        delta = splitCachedInput(usageFromRecord(lastValue as Record<string, unknown>));
      } else if (totalValue && typeof totalValue === 'object') {
        const current = splitCachedInput(usageFromRecord(totalValue as Record<string, unknown>));
        delta = subtractUsage(current, cursor.previous);
        cursor.previous = current;
      }
      if (!delta || !hasTokens(delta)) return;
      if (!inRange(timestamp, since, until)) return;
      // (timestamp, in, out, cached) 元组去重:last 直加口径下 codex 偶发
      // 重发的 token_count(同刻同量)不再被差分自然吸收,显式去重(同 ccusage)。
      // 滚动上限防 cursor 无界膨胀(重发只会紧跟原发,近邻窗口足够)。
      const dedupeKey = `${timestamp}:${delta.inputTokens}:${delta.outputTokens}:${delta.cachedInputTokens}`;
      if (dedupeCache.has(dedupeKey)) return;
      dedupeCache.add(dedupeKey);
      cursor.dedupeKeys.push(dedupeKey);
      if (cursor.dedupeKeys.length > 4096) cursor.dedupeKeys.splice(0, cursor.dedupeKeys.length - 4096);
      cursor.eventIndex += 1;
      result.push(record(
        `local:codex:${file}:${cursor.eventIndex}`,
        'codex',
        cursor.model,
        timestamp,
        delta,
        'local',
        'measured',
        { sessionId: cursor.sessionId, project: cursor.cwd, sourceFile: file },
      ));
    });
  } catch { /* preserve successfully consumed prefix */ }
  return { records: result, cursor };
}

export function scanCodexLogs(root: string, since = Date.now() - 30 * DAY_MS, until = Date.now()): UsageRecord[] {
  const result: UsageRecord[] = [];
  for (const file of jsonlFiles(root, since)) {
    result.push(...scanCodexFile(file, since, until).records);
  }
  return result;
}

export function scanClaudeLogs(
  root: string,
  since = Date.now() - 30 * DAY_MS,
  until = Date.now(),
  project: string | null = null,
): UsageRecord[] {
  const byMessage = new Map<string, UsageRecord>();
  for (const file of jsonlFiles(root, since)) {
    let lineIndex = 0;
    try {
      forEachJsonlLine(file, 0, (line) => {
        lineIndex += 1;
        if (!line.trim()) return;
        let rootValue: unknown;
        try {
          rootValue = JSON.parse(line);
        } catch {
          return;
        }
        if (!rootValue || typeof rootValue !== 'object') return;
        const rootRecord = rootValue as Record<string, unknown>;
        if (rootRecord.type !== 'assistant') return;
        const message = rootRecord.message;
        if (!message || typeof message !== 'object') return;
        const messageRecord = message as Record<string, unknown>;
        const usage = messageRecord.usage;
        if (!usage || typeof usage !== 'object') return;
        const timestamp = parseTimestamp(rootRecord.timestamp, Date.now());
        if (!inRange(timestamp, since, until)) return;
        const usageRecord = usage as Record<string, unknown>;
        const normalized: NumericUsage = {
          ...usageFromRecord(usageRecord),
          totalTokens: finiteNumber(usageRecord.total_tokens)
            || finiteNumber(usageRecord.input_tokens)
            + (finiteNumber(usageRecord.cached_input_tokens) || finiteNumber(usageRecord.cache_read_input_tokens))
            + finiteNumber(usageRecord.cache_creation_input_tokens)
            + finiteNumber(usageRecord.output_tokens),
        };
        if (!hasTokens(normalized)) return;
        const messageId = typeof messageRecord.id === 'string' ? messageRecord.id : `line-${lineIndex}`;
        const requestId = typeof rootRecord.requestId === 'string' ? rootRecord.requestId : '';
        const dedupeKey = `${messageId}:${requestId}`;
        const candidate = record(
          `local:claude:${messageId}:${requestId}`,
          'claude',
          stableModel(messageRecord.model),
          timestamp,
          normalized,
          'local',
          'measured',
          { project, sourceFile: file, sessionId: file.replace(/^.*[/\\]/, '').replace(/\.jsonl$/i, '') },
        );
        const previous = byMessage.get(dedupeKey);
        if (!previous || candidate.timestamp >= previous.timestamp) byMessage.set(dedupeKey, candidate);
      }, true);
    } catch { /* unreadable or concurrently removed */ }
  }
  return [...byMessage.values()].sort((a, b) => a.timestamp - b.timestamp);
}

function aggregateKey(
  records: UsageRecord[],
  key: string,
  fields: { day?: string; provider?: string; model?: string; source?: UsageSource; confidence?: UsageConfidence } = {},
): UsageAggregate {
  const aggregate: UsageAggregate = {
    key,
    day: fields.day,
    provider: fields.provider ?? 'all',
    model: fields.model ?? 'all',
    recordCount: records.length,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    billableTokens: null,
    estimatedCostUsd: null,
    source: fields.source,
    confidence: fields.confidence,
    lastFetchedAt: null,
  };
  for (const item of records) {
    aggregate.inputTokens += item.inputTokens;
    aggregate.cachedInputTokens += item.cachedInputTokens;
    aggregate.cacheCreationInputTokens += item.cacheCreationInputTokens;
    aggregate.outputTokens += item.outputTokens;
    aggregate.reasoningOutputTokens += item.reasoningOutputTokens;
    aggregate.totalTokens += item.totalTokens;
    if (item.billableTokens != null) aggregate.billableTokens = (aggregate.billableTokens ?? 0) + item.billableTokens;
    if (item.estimatedCostUsd != null) aggregate.estimatedCostUsd = (aggregate.estimatedCostUsd ?? 0) + item.estimatedCostUsd;
    aggregate.lastFetchedAt = Math.max(aggregate.lastFetchedAt ?? 0, item.fetchedAt ?? 0) || null;
  }
  return aggregate;
}

function sortAggregates(a: UsageAggregate, b: UsageAggregate): number {
  return (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1)
    || b.totalTokens - a.totalTokens
    || a.provider.localeCompare(b.provider)
    || a.model.localeCompare(b.model);
}

/**
 * 本地 usage 的 provider/model → plan slug 归属。同一 usage provider 下的
 * 模型可能属于不同 plan（claude provider 下有 glm/MiniMax 模型），因此
 * 以模型名优先、provider 兜底。无法归属返回 null（不计入 byPlan）。
 */
export function usagePlanFor(provider: string, model: string): string | null {
  const m = model.toLowerCase();
  // Orbital 是多家 provider 的编排壳:台账行里的 provider/model 是它转述的上游,看不出
  // 走的是订阅还是 API key——归进任何一个 plan 都是猜,留在全局 totals。
  if (provider === 'orbital') return null;
  if (m.startsWith('kimi') || provider === 'kimi-cli') return 'kimi';
  if (m.startsWith('glm') || provider === 'zcode') return 'glm';
  if (m.includes('minimax')) return 'minimax';
  if (m.startsWith('deepseek') || provider === 'dsh') return 'deepseek';
  if (provider === 'grok-cli') return 'grok';
  // antigravity 来源的 model 是 ModelUsageStats 枚举号（如 "1423"），不是模型名，
  // 模型名匹配永远兜不住；按 provider 归属。
  if (provider === 'antigravity') return 'antigravity';
  if (m.startsWith('gpt') || provider === 'codex') return 'codex';
  // claude 壳是多租户入口：可经 router 跑任意第三方模型（实测有 MiniMax-M3、
  // glm-5.2 混在 provider=claude 下）。只有明确的 Anthropic 家族才归入
  // claude plan；未识别的第三方模型不归属任何 plan（保留在全局 totals，
  // 不虚构到某个 plan 的用量里）。
  const isAnthropicFamily = m.startsWith('claude') || /sonnet|opus|haiku|fable/.test(m);
  if (isAnthropicFamily && provider === 'claude') return 'claude';
  return null;
}

function buildPlanUsageSummary(records: UsageRecord[]): PlanUsageSummary[] {
  const byPlan = new Map<string, UsageRecord[]>();
  for (const record of records) {
    const plan = usagePlanFor(record.provider, record.model);
    if (!plan) continue;
    const bucket = byPlan.get(plan);
    if (bucket) bucket.push(record);
    else byPlan.set(plan, [record]);
  }
  return [...byPlan.entries()]
    .map(([plan, bucket]) => {
      const models = new Map<string, number>();
      for (const record of bucket) {
        models.set(record.model, (models.get(record.model) ?? 0) + record.totalTokens);
      }
      const hasCost = bucket.some((record) => record.estimatedCostUsd != null);
      const rawCost = bucket.reduce((sum, record) => sum + (record.estimatedCostUsd ?? 0), 0);
      // 累计 USD 截到两位小数，避免 0.39999… 之类浮点尾巴漏到 UI
      const cost = hasCost ? Math.round(rawCost * 100) / 100 : null;
      const projects = new Map<string, { totalTokens: number; cost: number }>();
      for (const record of bucket) {
        if (!record.project) continue;
        const entry = projects.get(record.project) ?? { totalTokens: 0, cost: 0 };
        entry.totalTokens += record.totalTokens;
        entry.cost += record.estimatedCostUsd ?? 0;
        projects.set(record.project, entry);
      }
      const sessions = new Map<string, { timestamp: number; project: string | null; provider: string }>();
      for (const record of bucket) {
        if (!record.sessionId) continue;
        const existing = sessions.get(record.sessionId);
        if (!existing || record.timestamp > existing.timestamp) {
          sessions.set(record.sessionId, {
            timestamp: record.timestamp,
            project: record.project ?? null,
            provider: record.provider,
          });
        }
      }
      const dailyMap = new Map<string, { totalTokens: number; cost: number }>();
      for (const record of bucket) {
        const entry = dailyMap.get(record.day) ?? { totalTokens: 0, cost: 0 };
        entry.totalTokens += record.totalTokens;
        entry.cost += record.estimatedCostUsd ?? 0;
        dailyMap.set(record.day, entry);
      }
      return {
        plan,
        totalTokens: bucket.reduce((sum, record) => sum + record.totalTokens, 0),
        estimatedCostUsd: hasCost ? cost : null,
        topModels: [...models.entries()]
          .map(([model, totalTokens]) => ({ model, totalTokens }))
          .sort((a, b) => b.totalTokens - a.totalTokens)
          .slice(0, 3),
        topProjects: [...projects.entries()]
          .map(([project, value]) => ({ project, totalTokens: value.totalTokens, estimatedCostUsd: hasCost ? value.cost : null }))
          .sort((a, b) => b.totalTokens - a.totalTokens)
          .slice(0, 3),
        daily: [...dailyMap.entries()]
          .map(([day, value]) => ({ day, totalTokens: value.totalTokens, estimatedCostUsd: hasCost ? value.cost : null }))
          .sort((a, b) => a.day.localeCompare(b.day)),
        recentSessions: [...sessions.entries()]
          .map(([sessionId, info]) => ({
            sessionId,
            timestamp: info.timestamp,
            project: info.project,
            // dsh-track 深链：http://<DSH_WEB_URL>/s/<sessionId>（deep-link-handoff.md）
            url: info.provider === 'dsh' && /^session-/.test(sessionId)
              ? `${dshWebBaseUrl()}/s/${encodeURIComponent(sessionId)}`
              : null,
          }))
          .sort((a, b) => b.timestamp - a.timestamp)
          .slice(0, 3),
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);
}

export function buildUsageReport(
  input: UsageRecord[],
  options: { since: number; until: number; generatedAt?: number },
): UsageReport {
  const records = input.filter((record) => inRange(record.timestamp, options.since, options.until));
  const totals = aggregateKey(records, 'totals');
  const daily = new Map<string, UsageRecord[]>();
  const models = new Map<string, UsageRecord[]>();
  const providers = new Map<string, UsageRecord[]>();
  const sources = new Map<string, UsageRecord[]>();
  const append = (map: Map<string, UsageRecord[]>, key: string, record: UsageRecord): void => {
    const bucket = map.get(key);
    if (bucket) bucket.push(record);
    else map.set(key, [record]);
  };
  for (const record of records) {
    const dailyKey = record.day;
    append(daily, dailyKey, record);
    const modelKey = `${record.provider}:${record.model}:${record.source}:${record.confidence}`;
    append(models, modelKey, record);
    const providerKey = `${record.provider}:${record.source}:${record.confidence}`;
    append(providers, providerKey, record);
    const sourceKey = `${record.source}:${record.confidence}`;
    append(sources, sourceKey, record);
  }
  const aggregateEntries = (
    map: Map<string, UsageRecord[]>,
    makeFields: (key: string) => {
      day?: string;
      provider?: string;
      model?: string;
      source?: UsageSource;
      confidence?: UsageConfidence;
    },
  ): UsageAggregate[] => [...map.entries()]
    .map(([key, value]) => aggregateKey(value, key, makeFields(key)))
    .sort(sortAggregates);

  return {
    generatedAt: options.generatedAt ?? Date.now(),
    since: options.since,
    byPlan: buildPlanUsageSummary(records),
    until: options.until,
    recordCount: records.length,
    totals: {
      recordCount: records.length,
      inputTokens: totals.inputTokens,
      cachedInputTokens: totals.cachedInputTokens,
      cacheCreationInputTokens: totals.cacheCreationInputTokens,
      outputTokens: totals.outputTokens,
      reasoningOutputTokens: totals.reasoningOutputTokens,
      totalTokens: totals.totalTokens,
      billableTokens: totals.billableTokens,
      estimatedCostUsd: totals.estimatedCostUsd,
    },
    daily: aggregateEntries(daily, (key) => ({ day: key, provider: 'all', model: 'all' }))
      .sort((a, b) => (b.day ?? '').localeCompare(a.day ?? '')),
    models: aggregateEntries(models, (key) => {
      const parts = key.split(':');
      const source = parts.at(-2) as UsageSource;
      const confidence = parts.at(-1) as UsageConfidence;
      parts.splice(-2);
      const provider = parts.shift() ?? 'all';
      return {
        provider,
        model: parts.join(':') || 'all',
        source,
        confidence,
      };
    }),
    providers: aggregateEntries(providers, (key) => {
      const [provider, source, confidence] = key.split(':') as [string, UsageSource, UsageConfidence];
      return { provider, model: 'all', source, confidence };
    }),
    sources: [...sources.entries()]
      .map(([key, value]) => {
        const [source, confidence] = key.split(':') as [UsageSource, UsageConfidence];
        const aggregate = aggregateKey(value, key);
        return {
          source,
          confidence,
          recordCount: value.length,
          totalTokens: aggregate.totalTokens,
          estimatedCostUsd: aggregate.estimatedCostUsd,
          fetchedAt: aggregate.lastFetchedAt ?? null,
        };
      })
        .sort((a, b) => (a.source === b.source ? a.confidence.localeCompare(b.confidence) : a.source === 'official' ? -1 : 1)),
  };
}

export function defaultUsageRange(days = 30): { since: number; until: number } {
  const until = Date.now();
  return { since: until - Math.min(365, Math.max(1, days)) * DAY_MS, until };
}

function dshFiles(root: string, since: number): string[] {
  if (!existsSync(root)) return [];
  try {
    if (statSync(root).isFile()) {
      return root.endsWith('.jsonl') || root.endsWith('.jsonl.zstd') ? [root] : [];
    }
  } catch {
    return [];
  }
  const result = filesForRoot(root, since);
  const visit = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(path);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl.zstd')) {
        try {
          if (wholeMtimeMs(statSync(path)) >= since - 2 * DAY_MS) result.push(path);
        } catch {
          /* file may be rotated while scanning */
        }
      }
    }
  };
  visit(root);
  return [...new Set(result)].sort();
}

function grokLogFile(root: string): string {
  try {
    if (existsSync(root) && statSync(root).isFile()) return root;
  } catch {
    return root;
  }
  return join(root, 'logs', 'unified.jsonl');
}

interface LocalScanFile extends UsageScanFile {
  project?: string | null;
}

function localScanFiles(options: CollectUsageOptions, since: number): LocalScanFile[] {
  const codexRoot = options.codexRoot ?? process.env.CODEX_HOME ?? join(homedir(), '.codex');
  const claudeRoots = options.claudeRoots ?? [
    process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, 'projects') : '',
    join(homedir(), '.config', 'claude', 'projects'),
    join(homedir(), '.claude', 'projects'),
  ].filter(Boolean);
  const roots: Array<{ provider: string; files: string[]; project?: string | null }> = [
    { provider: 'codex', files: jsonlFiles(codexRoot, since) },
    // Claude projects 目录的第一层路径段就是编码后的项目路径
    // （-Users-chris-workspace-planofplan）。解码为路径用于聚合与展示。
    ...claudeRoots.flatMap((root) => jsonlFiles(root, since).map((path) => {
      const segment = relative(root, path).split(sep)[0] ?? '';
      const decoded = segment.replace(/^-+/, '').replaceAll('-', '/');
      return { provider: 'claude', files: [path], project: decoded || null };
    })),
    {
      provider: 'zcode',
      files: filesForRoot(
        options.zcodeRoot ?? process.env.ZCODE_HOME ?? join(homedir(), '.zcode', 'cli'),
        since,
      ),
    },
    {
      provider: 'kimi-cli',
      files: filesForRoot(
        options.kimiRoot ?? process.env.KIMI_CODE_HOME ?? join(homedir(), '.kimi-code'),
        since,
      ),
    },
    {
      provider: 'antigravity',
      // 2026-08-31 实证:新版 IDE 的会话库;旧版只有加密 .pb 会被这里自然跳过
      files: dbFiles(
        options.antigravityRoot
          ?? process.env.ANTIGRAVITY_HOME
          ?? join(homedir(), '.gemini', 'antigravity', 'conversations'),
        since,
      ),
    },
    {
      provider: 'grok-cli',
      files: filesForRoot(
        grokLogFile(options.grokRoot ?? process.env.GROK_HOME ?? join(homedir(), '.grok')),
        since,
      ),
    },
    {
      provider: 'dsh',
      files: dshFiles(options.dshRoot ?? process.env.DSH_HOME ?? join(homedir(), '.dsh', 'sessions'), since),
    },
    {
      provider: 'workbuddy',
      files: jsonlFiles(workbuddyProjectsRoot(options.workbuddyRoot), since),
    },
    {
      provider: 'minimax-code',
      files: jsonlFiles(minimaxCodeSessionsRoot(options.minimaxCodeRoot), since),
    },
  ];
  const scanFile = (path: string, provider: string, project: string | null): LocalScanFile[] => {
    try {
      const stat = statSync(path);
      return [{
        path,
        provider,
        project,
        size: stat.size,
        mtimeMs: wholeMtimeMs(stat),
        scannedAt: 0,
        scannedSince: 0,
        parsedBytes: 0,
        cursorJson: null,
      }];
    } catch {
      return [];
    }
  };
  return [
    ...roots.flatMap(({ provider, files, project }) => files.flatMap((path) => scanFile(path, provider, project ?? null))),
    // Orbital 台账(INV-3948):每个工作区一个 append-only 文件,project = 工作区路径
    ...orbitalLedgerFiles(options).flatMap(({ path, project }) => scanFile(path, 'orbital', project)),
  ];
}

/** gen_metadata → usage 记录;时间戳用 .db mtime 近似(会话粒度日分桶)。 */
function scanAntigravityDb(path: string, since: number, until: number): UsageRecord[] {
  const rows = extractAntigravityUsage(path);
  if (rows.length === 0) return [];
  let mtime = Date.now();
  try {
    mtime = wholeMtimeMs(statSync(path));
  } catch {
    /* 用当前时刻兜底 */
  }
  if (mtime < since || mtime > until) return [];
  const conv = antigravityConversationId(path);
  return rows
    .filter((row) => row.inputTokens + row.outputTokens + row.cacheReadTokens > 0)
    .map((row) => record(
      `local:antigravity:${conv}:${row.idx}`,
      'antigravity',
      row.model,
      mtime,
      {
        inputTokens: row.inputTokens,
        cachedInputTokens: row.cacheReadTokens,
        cacheCreationInputTokens: 0,
        outputTokens: row.outputTokens,
        reasoningOutputTokens: 0,
        totalTokens: row.inputTokens + row.cacheReadTokens + row.outputTokens,
      },
      'local',
      'measured',
    ));
}

function scanLocalFile(
  file: LocalScanFile,
  since: number,
  until: number,
): UsageRecord[] {
  switch (file.provider) {
    case 'codex':
      return scanCodexLogs(file.path, since, until);
    case 'claude':
      return scanClaudeLogs(file.path, since, until, file.project ?? null);
    case 'zcode':
      return scanZcodeLogs(file.path, since, until);
    case 'antigravity':
      return scanAntigravityDb(file.path, since, until);
    case 'kimi-cli':
      return scanKimiCliLogs(file.path, since, until);
    case 'grok-cli':
      return scanGrokLogs(file.path, since, until);
    case 'dsh':
      return scanDshLogs(file.path, since, until);
    case 'workbuddy':
      return scanWorkBuddyLogs(file.path, since, until);
    case 'minimax-code':
      return scanMinimaxCodeLogs(file.path, since, until);
    default:
      return [];
  }
}

export async function collectUsageReport(store: Store, options: CollectUsageOptions = {}): Promise<UsageReport> {
  const range = {
    since: options.since ?? defaultUsageRange(30).since,
    until: options.until ?? Date.now(),
  };
  const needsMigration = store.hasUnattributedLocalUsageRecords();
  const migrationSince = needsMigration
    ? Math.min(range.since, store.oldestUnattributedLocalUsageTimestamp() ?? range.since)
    : range.since;
  if (needsMigration) store.clearLocalUsageRecords();
  healZcodeCachedInput(store);
  const cached = new Map(store.getUsageScanFiles().map((file) => [file.path, file]));
  const discovered = localScanFiles(options, migrationSince);
  const changed = discovered.filter((file) => {
    const previous = cached.get(file.path);
    return !previous
      || previous.size !== file.size
      || previous.mtimeMs !== file.mtimeMs
      || previous.scannedSince > migrationSince
      || (file.provider === 'codex' && parseCodexCursor(previous.cursorJson) == null);
  });
  const replacements: Array<{
    file: LocalScanFile;
    records: UsageRecord[];
    scannedSince: number;
    parsedBytes?: number;
    cursorJson?: string | null;
  }> = [];
  for (const file of changed) {
    const previous = cached.get(file.path);
    const cursor = previous?.provider === 'codex'
      ? parseCodexCursor(previous.cursorJson)
      : null;
    const canAppend = file.provider === 'codex'
      && previous != null
      && cursor != null
      && file.size > previous.size
      && file.size >= cursor.parsedBytes
      && previous.scannedSince <= migrationSince;
    if (canAppend) {
      const result = scanCodexFile(file.path, migrationSince, range.until, cursor);
      store.appendUsageRecordsForFile(
        file,
        result.records,
        migrationSince,
        result.cursor.parsedBytes,
        JSON.stringify(result.cursor),
      );
      continue;
    }
    if (file.provider === 'orbital') {
      // Orbital 台账是 append-only:有旧水位且文件没变短就从水位续扫,只读新增字节
      //(首次或窗口变化时已从头读过全部行,续扫不受窗口影响);文件变短说明它不再是
      // append-only,整体重扫。稳定 id = 文件 + 行号,两条路都幂等。
      const previousCursor = previous?.provider === 'orbital' ? parseOrbitalLedgerCursor(previous.cursorJson) : null;
      const resume = previous != null && previousCursor != null && file.size >= previous.parsedBytes
        ? { parsedBytes: previous.parsedBytes, cursor: previousCursor }
        : null;
      const result = scanOrbitalLedgerFile(file.path, { project: file.project ?? null, resume });
      const cursorJson = JSON.stringify(result.cursor);
      if (resume) {
        store.appendUsageRecordsForFile(file, result.records, migrationSince, result.parsedBytes, cursorJson);
      } else {
        replacements.push({
          file,
          records: result.records,
          scannedSince: migrationSince,
          parsedBytes: result.parsedBytes,
          cursorJson,
        });
      }
      continue;
    }
    if (file.provider === 'codex') {
      const result = scanCodexFile(file.path, migrationSince, range.until);
      replacements.push({
        file,
        records: result.records,
        scannedSince: migrationSince,
        parsedBytes: result.cursor.parsedBytes,
        cursorJson: JSON.stringify(result.cursor),
      });
    } else {
      replacements.push({
        file,
        records: scanLocalFile(file, migrationSince, range.until),
        scannedSince: migrationSince,
      });
    }
  }
  store.replaceUsageRecordsForFiles(replacements);
  const official = options.includeOfficial === false ? [] : await fetchOfficialUsage(range);
  store.upsertUsageRecords(official);
  await collectSessionCatalog(store, options);
  return store.getUsageReport(range.since, range.until);
}

// ── Orbital token 台账(INV-3948)─────────────────────────────────────────
// Orbital 把每次 LLM 响应记成一行,append-only,写在
// `{workspace}/orbital/ledger/usage.jsonl`(Orbital agent_os/budget/ledger.py:5-30、
// :104-117 的 to_record、:183-209 的 append_event;钉定提交 bc206f7a):
//   {ts, session_id, source, provider, model,
//    uncached_input, cache_read, cache_write, output[, reported_cost, reported_cost_currency]}
// 四段 token 互不相交(normalize.py:81-99),与本处存储口径 1:1 对应:
// uncached_input→inputTokens(非缓存输入)、cache_read→cachedInputTokens、
// cache_write→cacheCreationInputTokens。台账里没有美元:reported_cost 是 Orbital
// 原样转记的上游报价,这里不读——美元只按价格表派生,价格表没有的模型记 null。

export interface OrbitalLedgerCursor {
  v: 1;
  /** 已消费的行数(含坏行与空行);追加的行从这里接着编号,稳定 id = 文件 + 行号。 */
  lines: number;
  /** 累计跳过的坏行数。 */
  skipped: number;
}

export interface OrbitalLedgerScan {
  records: UsageRecord[];
  /** 新水位:只含完整行,没写完的半行留给下一次续扫。 */
  parsedBytes: number;
  /** 本次实际读取的字节数(旧水位到文件尾)。 */
  readBytes: number;
  lines: number;
  skipped: number;
  cursor: OrbitalLedgerCursor;
}

export function parseOrbitalLedgerCursor(value: string | null | undefined): OrbitalLedgerCursor | null {
  if (!value) return null;
  try {
    const { v, lines, skipped } = JSON.parse(value) as Partial<OrbitalLedgerCursor>;
    if (v !== 1 || lines == null || skipped == null || !Number.isInteger(lines) || !Number.isInteger(skipped) || lines < 0 || skipped < 0) {
      return null;
    }
    return { v: 1, lines, skipped };
  } catch {
    return null;
  }
}

/** 各 Orbital 工作区的台账文件;没有台账的工作区静默跳过(台账目录按需才创建)。 */
export function orbitalLedgerFiles(
  options: Pick<CollectUsageOptions, 'orbitalRoots' | 'orbitalDataDir'> = {},
): Array<{ path: string; project: string }> {
  let workspaces: ReturnType<typeof discoverOrbitalWorkspaces>;
  try {
    workspaces = discoverOrbitalWorkspaces({ roots: options.orbitalRoots, dataDir: options.orbitalDataDir });
  } catch {
    return [];
  }
  const out: Array<{ path: string; project: string }> = [];
  for (const workspace of workspaces) {
    const path = join(workspace.orbitalDir, 'ledger', 'usage.jsonl');
    try {
      if (!statSync(path).isFile()) continue;
    } catch {
      continue;
    }
    out.push({ path, project: workspace.workspace });
  }
  return out;
}

/** Orbital 的时间戳:ISO8601 UTC(ledger.py:194,带微秒与 +00:00);旧数据可能是不带时区的
 *  naive 时间——Orbital 自己按 UTC 读(ledger.py:327-331),这里同样补成 UTC,而不是
 *  让 Date.parse 当成本地时间。 */
function orbitalLedgerTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  let text = value.trim();
  // JS 只保证毫秒精度:把超过三位的小数截到毫秒,避免个别引擎拒绝六位小数
  text = text.replace(/(\.\d{3})\d+(?=[+-]\d{2}:?\d{2}$|Z$|$)/, '$1');
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) text = `${text.replace(' ', 'T')}Z`;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 台账的一行 → usage_records 行。坏行(非对象 / 四段 token 或时间戳缺失、坏类型)返回 null。 */
export function orbitalLedgerRecord(path: string, project: string | null, line: number, value: unknown): UsageRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const count = (key: string): number | null => {
    const raw = row[key];
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null;
  };
  const uncachedInput = count('uncached_input');
  const cacheRead = count('cache_read');
  const cacheWrite = count('cache_write');
  const output = count('output');
  if (uncachedInput == null || cacheRead == null || cacheWrite == null || output == null) return null;
  const timestamp = orbitalLedgerTimestamp(row.ts);
  if (timestamp == null) return null;
  return record(
    `local:orbital:${path}:${line}`,
    // provider 记为 orbital:行内的 provider 是 Orbital 转述的上游,不是我们读到的来源
    'orbital',
    stableModel(row.model),
    timestamp,
    {
      inputTokens: uncachedInput,
      cachedInputTokens: cacheRead,
      cacheCreationInputTokens: cacheWrite,
      outputTokens: output,
      reasoningOutputTokens: 0,
      totalTokens: uncachedInput + cacheRead + cacheWrite + output,
    },
    'local',
    'measured',
    {
      sessionId: typeof row.session_id === 'string' && row.session_id ? row.session_id : null,
      project,
      sourceFile: path,
    },
  );
}

/** 扫一个台账文件:从旧水位起只读新增字节;没有旧水位就从头读。只读(fd 以 'r' 打开)。 */
export function scanOrbitalLedgerFile(
  path: string,
  options: { project?: string | null; resume?: { parsedBytes: number; cursor: OrbitalLedgerCursor } | null } = {},
): OrbitalLedgerScan {
  const fromBytes = options.resume?.parsedBytes ?? 0;
  let lines = options.resume?.cursor.lines ?? 0;
  let skipped = options.resume?.cursor.skipped ?? 0;
  const project = options.project ?? null;
  const records: UsageRecord[] = [];
  let parsedBytes = fromBytes;
  try {
    parsedBytes = forEachJsonlLine(path, fromBytes, (text) => {
      lines += 1;
      if (!text.trim()) {
        skipped += 1;
        return;
      }
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        skipped += 1;
        return;
      }
      const row = orbitalLedgerRecord(path, project, lines, value);
      if (row) records.push(row);
      else skipped += 1;
    });
  } catch {
    // 文件不存在或不可读:静默,水位不动(下次再试)
  }
  return {
    records,
    parsedBytes,
    readBytes: parsedBytes - fromBytes,
    lines,
    skipped,
    cursor: { v: 1, lines, skipped },
  };
}
