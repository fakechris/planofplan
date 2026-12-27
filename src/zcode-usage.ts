import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ZcodeNativeUsageState, ZcodeUsageSignature } from './types.ts';

/**
 * zcode 用量的原生来源(INV-3673)。
 *
 * zcode 的 model-io 日志只在会话存活期间存在,会话结束就被删掉,daemon 刷新时只能读到当时
 * 恰好开着的那些调用(2026-12 本机实测:原生库约 6.98 万次调用,台账里只有 8,463 行)。
 * zcode 自己的 sqlite 里每次模型请求都有记录:
 * - `model_usage`(0.15.0 起):一次请求一行,带 started_at 索引与状态;标题生成、上下文压缩这类
 *   没有 assistant 消息的请求也在这里。
 * - `message`:assistant 消息的 `tokens`,是 model_usage 出现之前(更早的历史)唯一的记录。
 *
 * 两处的 input 都是含缓存的 prompt 总量(OpenAI 语义,与 model-io 的 inputTokens 同义)——2026-12
 * 本机实测:5,631 行 model-io 记录按「同会话 + 同缓存 + 同输出」对到 model_usage 行,input 全部
 * 等于 model-io 的 input + cached,没有一行等于不含缓存的那部分。所以入库前都要拆成
 * 「非缓存输入 + 缓存读 + 缓存写」(INV-3629 的口径),否则缓存被按输入价再计一遍。
 *
 * 有 model_usage 行的调用以它为准;没有的(历史消息)按消息认。读取只读,不改原生库。
 */

const DAY_MS = 86_400_000;

/** 一天以内开始的请求每轮重读:上一轮读到的可能是进行中,完成后数字才定。 */
const STARTED_AT_MARGIN_MS = DAY_MS;
/** 每轮重读 message 表末尾这么多行:写入时还没有用量的消息,完成后才补上 tokens。 */
const MESSAGE_TAIL_ROWS = 200;

/**
 * 同一次调用在两个来源里的完成时刻差的上限。本机实测 8,104 对真匹配全在 1 小时内
 * (p50 11 ms、p90 490 ms,最长 17 分钟),没有一对只凭 token 相同而误配。
 */
const SAME_CALL_WINDOW_MS = 60 * 60_000;

/** zcode 的库在 `<root>/db/db.sqlite`,个别版本直接在 `<root>/db.sqlite`。 */
export function zcodeNativeDbPath(root: string): string | null {
  for (const path of [join(root, 'db', 'db.sqlite'), join(root, 'db.sqlite')]) {
    if (existsSync(path)) return path;
  }
  return null;
}

/** 原生库里的一次模型调用;token 已是台账口径(input 不含缓存,四段不重叠)。 */
export interface ZcodeNativeCall {
  /** `m:<message id>`:按 assistant 消息认;`u:<model_usage id>`:没有消息的请求。 */
  key: string;
  sessionId: string | null;
  timestamp: number;
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

function tokensOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** 原生库的时间是毫秒整数;偶尔给成 ISO 串或秒也认。 */
function timeOf(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function modelName(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return 'unknown';
}

function tableExists(db: Database, name: string): boolean {
  return db.query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) != null;
}

/**
 * 读原生库里的模型调用。state 为 null(或版本不认)时读全量,否则从游标续扫。
 * 读不到(不是 sqlite、被占用、表结构不认)返回 null,调用方按"这一轮没有原生来源"处理。
 */
export function readZcodeNativeUsage(
  path: string,
  state: ZcodeNativeUsageState | null,
): { calls: ZcodeNativeCall[]; state: ZcodeNativeUsageState } | null {
  let db: Database;
  try {
    db = new Database(path, { readonly: true });
    // 页缓存收紧到 ≈1MB:顺序扫描不靠缓存命中,与 sessions.ts 读同一个库的取舍一致(INV-1329)。
    db.exec('PRAGMA cache_size = 256');
  } catch {
    return null;
  }
  try {
    const known = state != null && state.v === 1;
    const next: ZcodeNativeUsageState = {
      v: 1,
      messageRowid: known && state ? state.messageRowid : 0,
      startedAt: known && state ? state.startedAt : 0,
    };
    const calls: ZcodeNativeCall[] = [];
    const hasModelUsage = tableExists(db, 'model_usage');

    if (hasModelUsage) {
      interface UsageRow {
        id: string;
        session_id: string | null;
        assistant_message_id: string | null;
        started_at: number;
        completed_at: number | null;
        model_id: string;
        status: string;
        input_tokens: number;
        output_tokens: number;
        reasoning_tokens: number;
        cache_creation_input_tokens: number;
        cache_read_input_tokens: number;
      }
      const rows = db.query(
        `SELECT id, session_id, assistant_message_id, started_at, completed_at, model_id, status,
                input_tokens, output_tokens, reasoning_tokens,
                cache_creation_input_tokens, cache_read_input_tokens
         FROM model_usage
         WHERE started_at >= ? OR status = 'running'
         ORDER BY started_at, id`,
      ).iterate(known ? next.startedAt - STARTED_AT_MARGIN_MS : -Number.MAX_SAFE_INTEGER) as IterableIterator<UsageRow>;
      for (const row of rows) {
        next.startedAt = Math.max(next.startedAt, tokensOf(row.started_at));
        // 出错、取消、进行中的请求没有用量。
        if (row.status !== 'completed') continue;
        const cacheRead = tokensOf(row.cache_read_input_tokens);
        const cacheWrite = tokensOf(row.cache_creation_input_tokens);
        const call = {
          key: row.assistant_message_id ? `m:${row.assistant_message_id}` : `u:${row.id}`,
          sessionId: row.session_id,
          timestamp: timeOf(row.completed_at, timeOf(row.started_at, 0)),
          model: modelName(row.model_id),
          // input_tokens 含缓存:拆成非缓存输入 + 缓存读 + 缓存写。
          inputTokens: Math.max(0, tokensOf(row.input_tokens) - cacheRead - cacheWrite),
          cachedInputTokens: cacheRead,
          cacheCreationInputTokens: cacheWrite,
          outputTokens: tokensOf(row.output_tokens),
          reasoningOutputTokens: tokensOf(row.reasoning_tokens),
        };
        if (call.inputTokens + call.cachedInputTokens + call.cacheCreationInputTokens + call.outputTokens + call.reasoningOutputTokens === 0) continue;
        calls.push(call);
      }
    }

    // 消息表:model_usage 管不到的调用(更早的历史,或这一版 zcode 还没有 model_usage)。
    const rowidSince = known ? Math.max(0, next.messageRowid - MESSAGE_TAIL_ROWS) : 0;
    const covered = new Set<string>();
    if (hasModelUsage) {
      const coveredRows = known
        ? db.query(
          `SELECT DISTINCT assistant_message_id FROM model_usage
           WHERE assistant_message_id IS NOT NULL
             AND session_id IN (SELECT DISTINCT session_id FROM message WHERE rowid > ?)`,
        ).all(rowidSince)
        : db.query(`SELECT DISTINCT assistant_message_id FROM model_usage WHERE assistant_message_id IS NOT NULL`).all();
      for (const row of coveredRows as Array<{ assistant_message_id: string }>) covered.add(row.assistant_message_id);
    }
    const messages = db.query(
      `SELECT rowid AS rowid, id, session_id, time_created, data
       FROM message
       WHERE rowid > ?
         AND json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END, '$.role') = 'assistant'
       ORDER BY rowid`,
    ).iterate(rowidSince) as IterableIterator<{
      rowid: number;
      id: string;
      session_id: string | null;
      time_created: number;
      data: string;
    }>;
    for (const row of messages) {
      next.messageRowid = Math.max(next.messageRowid, Number(row.rowid));
      if (covered.has(row.id)) continue;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(row.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      // semantics.origin = system 是时间线事件,不是模型调用。
      const semantics = data.semantics as { origin?: unknown } | undefined;
      if (semantics?.origin === 'system') continue;
      const tokens = (data.tokens ?? {}) as { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } };
      const cacheRead = tokensOf(tokens.cache?.read);
      const cacheWrite = tokensOf(tokens.cache?.write);
      const inputTokens = Math.max(0, tokensOf(tokens.input) - cacheRead - cacheWrite);
      const outputTokens = tokensOf(tokens.output);
      const reasoningOutputTokens = tokensOf(tokens.reasoning);
      if (inputTokens + cacheRead + cacheWrite + outputTokens + reasoningOutputTokens === 0) continue;
      const time = (data.time ?? {}) as { created?: unknown; completed?: unknown };
      calls.push({
        key: `m:${row.id}`,
        sessionId: row.session_id,
        timestamp: timeOf(time.completed, timeOf(time.created, timeOf(row.time_created, 0))),
        model: modelName(data.modelId),
        inputTokens,
        cachedInputTokens: cacheRead,
        cacheCreationInputTokens: cacheWrite,
        outputTokens,
        reasoningOutputTokens,
      });
    }
    next.messageRowid = Math.max(next.messageRowid, Number(
      (db.query('SELECT MAX(rowid) AS rowid FROM message').get() as { rowid: number | null }).rowid ?? 0,
    ));
    return { calls, state: next };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/**
 * model-io 行里哪些被原生行取代:同一会话、含缓存输入与输出都相同、完成时刻在窗口内,
 * 是同一次调用,只留原生那一行。多对多时按时刻就近一一配对,一条原生行只取代一条。
 * 没有会话标识的行、零用量的行不参与判定(它们不是原生库会记的调用)。两个方向共用:
 * 新读到的原生行 vs 已入库的 model-io 行;已入库的原生行 vs 新扫到的 model-io 记录。
 * 返回被取代的 model-io 行本身(删除时要带旧值比较)。
 */
export function supersededZcodeModelIo(
  native: ZcodeUsageSignature[],
  modelIo: ZcodeUsageSignature[],
): ZcodeUsageSignature[] {
  const signatureOf = (row: ZcodeUsageSignature): string | null =>
    row.sessionId == null ? null : `${row.sessionId}\u0000${row.inputTokens + row.cachedInputTokens + row.cacheCreationInputTokens}\u0000${row.outputTokens}`;
  const pending = new Map<string, ZcodeUsageSignature[]>();
  for (const row of modelIo) {
    const signature = signatureOf(row);
    if (!signature) continue;
    if (row.inputTokens + row.cachedInputTokens + row.cacheCreationInputTokens + row.outputTokens === 0) continue;
    const group = pending.get(signature);
    if (group) group.push(row);
    else pending.set(signature, [row]);
  }
  const superseded: ZcodeUsageSignature[] = [];
  for (const call of [...native].sort((a, b) => a.timestamp - b.timestamp)) {
    const signature = signatureOf(call);
    const group = signature ? pending.get(signature) : undefined;
    if (!group || group.length === 0) continue;
    let best = -1;
    let bestDelta = SAME_CALL_WINDOW_MS;
    group.forEach((row, index) => {
      const delta = Math.abs(row.timestamp - call.timestamp);
      if (delta <= bestDelta) {
        best = index;
        bestDelta = delta;
      }
    });
    if (best < 0) continue;
    superseded.push(group[best]);
    group.splice(best, 1);
  }
  return superseded;
}
