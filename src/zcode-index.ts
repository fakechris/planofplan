import { Database } from 'bun:sqlite';
import { textRow, toolRow } from './transcript.ts';
import { opOfTool, filePathOfInput, normalizeTouchPath } from './file-touches.ts';
import { TOUCH_BYTES } from './session-repos.ts';
import {
  isGitCommitCommand,
  messageWitnessesOfCommand,
  shaFromOutput,
  type CommitMessageWitness,
  type CommitWitness,
} from './commit-witness.ts';
import type { SessionFileTouch, SessionMessageRow } from './types.ts';

/**
 * zcode 会话的单趟合并抽取(INV-1329)。
 *
 * 旧路径对每个 session 跑三个独立查询+各自 JSON.parse(messages /
 * touches / witnesses),同一 part 的 data 被反复解析与物化,69 个 session
 * 一轮重扫实测把子进程 RSS 推到 1.2GB。本模块在一条按消息序的流式游标上
 * 同趟产出三类行,堆占用收敛到单 session。
 *
 * 输出与旧三函数逐字节等价,等价要点:
 * - 消息:ORDER BY m.time_created, p.sequence, p.time_created 上的枚举序,
 *   text/tool/tool-call 三分支与 messagesFromZcodeDb 相同;
 * - touch:ordinal 编号沿用 touchesFromOpencodeDb part 路径的独立视图序
 *   (m.time_created, p.time_created, p.id)下的全 part 枚举位置 ×1000,
 *   patch 分支 +fIdx;bash/shell/exec 排除;state.workdir 覆盖 cwd;
 * - witness:只认 json_extract(type)='tool'(不含 tool-call),ts 取
 *   state.time ?? m.time_created。消息目击(commit message 全文,INV-3296)
 *   同一趟产出,条件相同。
 */
export interface ZcodeSessionExtraction {
  messages: SessionMessageRow[];
  touches: SessionFileTouch[];
  witnesses: CommitWitness[];
  messageWitnesses: CommitMessageWitness[];
  /** 头部 TOUCH_BYTES 内的已解析 part(zcode 的 repo/touch 归因原料),
   *  与通用 JSONL 路径同语义;替代旧 recordsFromZcodeDb 的第三趟全量。 */
  headRecords: unknown[];
  /** 抽取时精确的 max(part.time_updated)(INV-4021 的核对基准)。 */
  partUpdated: number;
}

interface TouchSpec {
  partId: string;
  fIdx: number;
  toolName: string;
  op: string;
  rawPath: string;
  ts: number | null;
  cwd: string | null;
}

/**
 * 每个会话的 part 行数(INV-4021),索引-only 的分组计数(part_session_idx),本机 32 万 part
 * 上约 90 毫秒:抓新增与删除。行数一样时的原地更新(工具调用 pending → completed)靠
 * zcode 自己的 session.time_updated 判断,不在这里——对 part 表取 max(time_updated) 要
 * 读遍大字段所在的叶页,本机实测 4–6 秒,空转一轮也省不下来。
 */
export function zcodePartCounts(db: Database): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of db.query('SELECT session_id, count(*) AS n FROM part GROUP BY session_id').iterate() as Generator<{ session_id: string; n: number }>) {
    counts.set(row.session_id, row.n);
  }
  return counts;
}

/** part 表有没有 time_updated 列(更老的库、测试夹具可能没有)。 */
function partHasTimeUpdated(db: Database): boolean {
  return (db.query('PRAGMA table_info(part)').all() as Array<{ name: string }>).some((column) => column.name === 'time_updated');
}

/** 一个会话精确的 part 行数与 max(time_updated):只给每轮一次的核对用。没有该列就只有行数。 */
export function zcodePartStamp(db: Database, nativeId: string): { parts: number; partUpdated: number } {
  const row = partHasTimeUpdated(db)
    ? db.query('SELECT count(*) AS parts, coalesce(max(time_updated), 0) AS part_updated FROM part WHERE session_id = ?').get(nativeId) as { parts: number; part_updated: number }
    : db.query('SELECT count(*) AS parts, 0 AS part_updated FROM part WHERE session_id = ?').get(nativeId) as { parts: number; part_updated: number };
  return { parts: row.parts, partUpdated: row.part_updated };
}

export function extractZcodeSession(
  db: Database,
  nativeId: string,
  sessionId: string,
  fallbackCwd: string | null,
): ZcodeSessionExtraction {
  const messages: SessionMessageRow[] = [];
  const { touches, witnesses, messageWitnesses, headRecords, partUpdated } = extractZcodeSessionStreaming(
    db, nativeId, sessionId, fallbackCwd,
    (batch) => { messages.push(...batch); },
  );
  return { messages, touches, witnesses, messageWitnesses, headRecords, partUpdated };
}

/**
 * 流式版(INV-1329):消息行按批回调(每 400 行),会话内的堆占用收敛到
 * 单批 + 轻量 touch/witness 引用——巨型会话(几十万 token)不再把全文
 * 消息整程驻留在内存后再落库。touch 的 ordinal 依赖全 part 枚举序,
 * 只保留轻量引用(part id + 时间戳),不持有解析对象。
 */
export function extractZcodeSessionStreaming(
  db: Database,
  nativeId: string,
  sessionId: string,
  fallbackCwd: string | null,
  onMessages: (rows: SessionMessageRow[]) => void,
): { touches: SessionFileTouch[]; witnesses: CommitWitness[]; messageWitnesses: CommitMessageWitness[]; headRecords: unknown[]; partUpdated: number } {
  const witnesses: CommitWitness[] = [];
  const messageWitnesses: CommitMessageWitness[] = [];
  const touchSpecs: TouchSpec[] = [];
  // touch 视图的排序引用(全 part,含解析失败与不产 touch 的 part):
  // ordinal 是「位置」而非「命中数」,必须按完整枚举序编号
  const partRefs: Array<{ id: string; created: number | null; partCreated: number | null }> = [];
  let messageBatch: SessionMessageRow[] = [];
  let batchBytes = 0;
  const headRecords: unknown[] = [];
  let approxBytes = 0;
  // 抽取时精确的 max(part.time_updated)(INV-4021 的核对基准)
  let partUpdated = 0;

  const stmt = db.query(
    `SELECT p.id AS part_id, p.time_created AS part_created, ${partHasTimeUpdated(db) ? 'p.time_updated' : 'NULL'} AS part_updated, m.data AS message, p.data AS part, m.time_created AS created
     FROM part p JOIN message m ON m.id = p.message_id
     WHERE p.session_id = ?
     ORDER BY m.time_created, p.sequence, p.time_created`,
  );
  let seq = 0;
  for (const row of stmt.iterate(nativeId) as Generator<{
    part_id: string;
    part_created: number | null;
    part_updated: number | null;
    message: string;
    part: string;
    created: number | null;
  }>) {
    seq += 1;
    if (row.part_updated != null && row.part_updated > partUpdated) partUpdated = row.part_updated;
    partRefs.push({ id: row.part_id, created: row.created, partCreated: row.part_created });
    let role: string | undefined;
    let part: {
      type?: string;
      text?: string;
      tool?: string;
      name?: string;
      files?: string[];
      input?: unknown;
      state?: { input?: { command?: unknown } & Record<string, unknown>; workdir?: string; time?: unknown; output?: unknown } | null;
    };
    try {
      const message = JSON.parse(row.message) as { role?: string };
      part = JSON.parse(row.part) as typeof part;
      role = message.role;
    } catch {
      /* 单条 part 解析失败跳过(旧三路径同条同步失败) */
      continue;
    }
    approxBytes += row.part.length + 1;
    batchBytes += row.part.length + 1;
    if (approxBytes <= TOUCH_BYTES) headRecords.push(part);
    const id = `${sessionId}:${row.part_id}`;
    const roleUserAssistant = role === 'user' ? 'user' : 'assistant';
    const ts = row.created;

    if (part.type === 'text' && part.text) {
      const text = textRow(sessionId, id, seq, roleUserAssistant, part.text, ts);
      if (text) messageBatch.push(text);
    } else if (part.type === 'tool' || part.type === 'tool-call') {
      const toolName = part.tool ?? part.name ?? 'tool';
      messageBatch.push(toolRow(sessionId, id, seq, toolName, part.state?.input ?? part.input ?? part.text ?? '', ts));

      // touch:工具名空串兜底、shell 族排除、workdir 覆盖——旧 touches 路径语义
      const touchToolName = part.tool ?? part.name ?? '';
      const op = opOfTool(touchToolName);
      if (op !== 'bash' && op !== 'shell' && op !== 'exec_command' && op !== 'exec') {
        const rawPath = filePathOfInput(part.state?.input);
        if (rawPath) {
          const cwd = (typeof part.state?.workdir === 'string' && part.state.workdir.startsWith('/'))
            ? part.state.workdir
            : fallbackCwd;
          touchSpecs.push({ partId: row.part_id, fIdx: -1, toolName: touchToolName, op, rawPath, ts: row.part_created, cwd });
        }
      }

      // witness:只认 type='tool'(旧查询的 json_extract 条件不含 tool-call);
      // 消息目击(INV-3296)同趟产出:命令里写明的 commit message,不看输出
      if (part.type === 'tool') {
        const command = typeof part.state?.input?.command === 'string' ? part.state!.input!.command! : '';
        if (command) {
          const witnessTs = typeof part.state?.time === 'number' ? part.state.time : ts;
          if (isGitCommitCommand(command)) {
            const raw = typeof part.state?.output === 'string' ? part.state.output : '';
            const hit = shaFromOutput(raw);
            if (hit) witnesses.push({ sessionId, sha: hit, ts: witnessTs });
          }
          messageWitnesses.push(...messageWitnessesOfCommand(sessionId, command, witnessTs));
        }
      }
    } else if (part.type === 'patch') {
      const files = Array.isArray(part.files) ? part.files : [];
      for (let fIdx = 0; fIdx < files.length; fIdx += 1) {
        const rawPath = files[fIdx];
        if (typeof rawPath === 'string' && rawPath.trim()) {
          const cwd = (typeof part.state?.workdir === 'string' && part.state.workdir.startsWith('/'))
            ? part.state.workdir
            : fallbackCwd;
          touchSpecs.push({ partId: row.part_id, fIdx, toolName: 'patch', op: 'edit', rawPath: rawPath.trim(), ts: row.part_created, cwd });
        }
      }
    }
    // 行数与字节双阈值:tool_result 单行可达 MB 级,只按行数会让单批堆
    // 占用失控(INV-1329)
    if (messageBatch.length >= 400 || batchBytes >= 4 * 1024 * 1024) {
      onMessages(messageBatch);
      messageBatch = [];
      batchBytes = 0;
    }
  }
  if (messageBatch.length > 0) onMessages(messageBatch);

  // touch 视图序下的全 part 枚举位置(旧 touches 查询的 ORDER BY 等价重排)
  const touchViewOrder = [...partRefs].sort((a, b) => {
    const byCreated = (a.created ?? Number.NEGATIVE_INFINITY) - (b.created ?? Number.NEGATIVE_INFINITY);
    if (byCreated !== 0) return byCreated;
    const byPartCreated = (a.partCreated ?? Number.NEGATIVE_INFINITY) - (b.partCreated ?? Number.NEGATIVE_INFINITY);
    if (byPartCreated !== 0) return byPartCreated;
    return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
  });
  const positionById = new Map(touchViewOrder.map((ref, index) => [ref.id, index + 1]));
  const touches: SessionFileTouch[] = touchSpecs.map((spec) => ({
    id: spec.fIdx >= 0 ? `${sessionId}:${spec.partId}:${spec.fIdx}` : `${sessionId}:${spec.partId}`,
    sessionId,
    provider: 'opencode',
    filePath: normalizeTouchPath(spec.rawPath, spec.cwd),
    toolName: spec.toolName,
    op: spec.op,
    ts: spec.ts,
    ordinal: (positionById.get(spec.partId) ?? 0) * 1000 + (spec.fIdx >= 0 ? spec.fIdx : 0),
  }));
  return { touches, witnesses, messageWitnesses, headRecords, partUpdated };
}
