/**
 * OpenCode Go adapter — 配额监控。
 *
 * 端点：GET https://opencode.ai/inference/go/v1/usage
 * 鉴权：Authorization: Bearer <OPENCODE_API_KEY>
 * 响应：{
 *   usage: {
 *     rolling: { status, percent, resetsAt },
 *     weekly:  { status, percent, resetsAt },
 *     monthly: { status, percent, resetsAt },
 *   }
 * }
 *
 * Go / Go Plus / Go Teams 三个 tier 共用同一端点，返回的 percent 即已用百分比，
 * 窗口语义与 planofplan 的 rolling_5h / weekly / monthly 一一对应。
 *
 * 凭据优先级：
 *  1. planofplan auth set opencode-go --key <key>
 *  2. OPENCODE_API_KEY 环境变量
 *  3. ~/.local/share/opencode/auth.json 中 opencode-go 或 opencode 条目
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AdapterContext, Credential, PlanAdapter, QuotaWindow } from '../types.ts';
import { fetchQuota } from './http.ts';
import { AdapterError } from '../types.ts';
import { clampPct } from './util.ts';

const USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
const REQUEST_TIMEOUT_MS = 10_000;

interface GoMeter {
  status?: string;
  percent?: number;
  resetsAt?: string;
}

interface GoUsageResponse {
  usage?: {
    rolling?: GoMeter;
    weekly?: GoMeter;
    monthly?: GoMeter;
  };
}

function parseMeter(
  meter: GoMeter | undefined,
  windowId: string,
  label: string,
): QuotaWindow | null {
  if (!meter) return null;
  const pct = typeof meter.percent === 'number' && Number.isFinite(meter.percent)
    ? meter.percent
    : null;
  if (pct == null) return null;
  let resetAt: number | null = null;
  if (typeof meter.resetsAt === 'string' && meter.resetsAt.trim()) {
    const parsed = Date.parse(meter.resetsAt);
    if (Number.isFinite(parsed)) resetAt = parsed;
  }
  const rateLimited = meter.status === 'rate-limited';
  return {
    window: windowId,
    label,
    used: null,
    total: null,
    unit: 'percent',
    percentage: clampPct(pct),
    resetAt,
    note: rateLimited ? 'Rate limited — 等待窗口重置' : null,
  };
}

export function normalizeGoUsage(raw: unknown): QuotaWindow[] {
  if (raw == null || typeof raw !== 'object') {
    throw new AdapterError('parse', 'OpenCode Go usage 响应不是 JSON 对象');
  }
  const body = raw as GoUsageResponse;
  const usage = body.usage;
  if (!usage || typeof usage !== 'object') {
    throw new AdapterError('parse', 'OpenCode Go usage 响应缺少 usage 字段');
  }
  const windows = [
    parseMeter(usage.rolling, 'rolling_5h', '5H'),
    parseMeter(usage.weekly, 'weekly', 'Week'),
    parseMeter(usage.monthly, 'monthly', 'Month'),
  ].filter((w): w is QuotaWindow => w != null);
  if (windows.length === 0) {
    throw new AdapterError('parse', 'OpenCode Go usage 响应没有可用窗口');
  }
  return windows;
}

function readOpencodeAuthKey(): string | null {
  const root = process.env.OPENCODE_HOME ?? join(homedir(), '.local', 'share', 'opencode');
  const authFile = join(root, 'auth.json');
  if (!existsSync(authFile)) return null;
  try {
    const doc = JSON.parse(readFileSync(authFile, 'utf8')) as Record<string, unknown>;
    for (const name of ['opencode-go', 'opencode', 'go']) {
      const entry = doc[name];
      if (entry && typeof entry === 'object') {
        const key = (entry as { key?: unknown }).key;
        if (typeof key === 'string' && key.trim()) return key.trim();
      }
    }
  } catch {
    /* unreadable */
  }
  return null;
}

export const opencodeGoAdapter: PlanAdapter = {
  slug: 'opencode-go',
  stickyWindows: true,
  credentialHint:
    '缺少凭据：在 OpenCode Console 订阅 Go 后复制 API key，运行 `planofplan auth set opencode-go --key <key>` 或设置 OPENCODE_API_KEY 环境变量',

  async detectCredentials(ctx: AdapterContext): Promise<Credential | null> {
    if (ctx.plan.credRef) {
      const { readCredential } = await import('../auth.ts');
      const stored = readCredential(ctx.plan.credRef);
      if (stored) return { kind: 'bearer', value: stored.value, source: 'manual' };
    }
    const env = process.env.OPENCODE_API_KEY?.trim();
    if (env) return { kind: 'bearer', value: env, source: 'env' };
    const local = readOpencodeAuthKey();
    if (local) return { kind: 'bearer', value: local, source: 'opencode-auth' };
    return null;
  },

  async fetchUsage(_ctx: AdapterContext, cred: Credential): Promise<QuotaWindow[]> {
    const res = await fetchQuota(USAGE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${cred.value}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 401) {
      throw new AdapterError('auth', 'OpenCode Go 鉴权失败(HTTP 401)：API key 无效');
    }
    if (res.status === 403) {
      let message = 'OpenCode Go 鉴权失败(HTTP 403)';
      try {
        const body = await res.json() as { error?: { type?: string; message?: string } };
        if (body.error?.type === 'EntitlementError') {
          message = `OpenCode Go 未订阅：${body.error.message ?? '请在 Console 订阅 Go'}`;
        }
      } catch { /* non-JSON error */ }
      throw new AdapterError('auth', message);
    }
    if (!res.ok) {
      throw new AdapterError('api', `OpenCode Go API 错误(HTTP ${res.status})`);
    }
    let json: unknown;
    const body = await res.text();
    try {
      json = JSON.parse(body);
    } catch {
      const preview = body.replace(/\s+/g, ' ').slice(0, 80);
      throw new AdapterError('parse', `OpenCode Go 响应不是合法 JSON:${preview || '(空响应)'}`);
    }
    return normalizeGoUsage(json);
  },
};
