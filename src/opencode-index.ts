/**
 * opencode 会话的单趟流式抽取(INV-1334)。
 *
 * 旧路径对每个 session 跑四个抽取器(messages / touches / witnesses / records),
 * 各自 .all() 物化、各自 JSON.parse 同一份 part 数据,再把整个 session 的消息行
 * 攒齐才落库。本模块:
 * - 消息与 touch 在一条按消息序的游标上同趟产出,消息按批回调(每 400 行或 4MB);
 * - commit 目击与仓库引用各用一条与旧函数相同的 SQL(顺序也相同),逐行处理、
 *   不持有解析对象;仓库引用喂进收集器,而不是攒出整份 records。
 *
 * 输出与 src/opencode-session.ts 的四函数逐字节等价,等价要点见各分支注释。
 * v2(session_message)与 v1(message + part)双形态的判定与 v2Entries 一致:
 * 该会话有 session_message 行就走 v2,有行但全被过滤时也不回退旧表。
 */
import type { Database } from 'bun:sqlite';
import { repoRefCollector, type RepoRef } from './repos.ts';
import { textRow, toolRow } from './transcript.ts';
import { filePathOfInput, normalizeTouchPath, opOfTool } from './file-touches.ts';
import {
  isGitCommitCommand,
  messageWitnessesOfCommand,
  shaFromOutput,
  type CommitMessageWitness,
  type CommitWitness,
  type CommitWitnesses,
} from './commit-witness.ts';
import type { SessionFileTouch, SessionMessageRow } from './types.ts';

export interface OpencodeSessionExtraction {
  /** 这个会话走的是哪条路:有 session_message 行就是 v2,否则 v1(message + part)。 */
  shape: 'v2' | 'v1';
  touches: SessionFileTouch[];
  witnesses: CommitWitnesses;
  /** 与 reposOfRecords(recordsFromOpencodeDb(…)) 逐项相同,含顺序。 */
  repoRefs: RepoRef[];
}

const MESSAGE_BATCH_ROWS = 400;
const MESSAGE_BATCH_BYTES = 4 * 1024 * 1024;
const SHELL_OPS = new Set(['bash', 'shell', 'exec_command', 'exec']);

type Part = {
  type?: unknown;
  text?: unknown;
  tool?: unknown;
  name?: unknown;
  files?: unknown;
  state?: { input?: unknown; workdir?: unknown; output?: unknown; time?: unknown } | null;
};

type V1Row = { part_id: string; message: string; part: string; created: number | null; part_created: number | null };

function hasTable(db: Database, name: string): boolean {
  return Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

/** JSON.parse 的结果;null 与解析失败按"不可用"处理(旧函数对它们也不产出)。 */
function parse(text: string): Part | null {
  try {
    const value = JSON.parse(text) as unknown;
    return value == null ? null : value as Part;
  } catch {
    return null;
  }
}

/**
 * 单参数查询的逐行游标。不用 db.query 的缓存语句:iterate 中途退出(循环体抛错、break)
 * 会把那条缓存语句留在坏状态,同一 SQL 之后每次 iterate 都报 "bad parameter or other API
 * misuse"(Bun 1.4.2 实测)——一个会话写库失败,同文件后面所有会话都抽不出消息。
 * 每次单独 prepare,finally 里 finalize,中途退出不留后患。
 */
function iterateRows<T>(db: Database, sql: string, param: string, visit: (row: T) => void): void {
  const stmt = db.prepare(sql);
  try {
    for (const row of stmt.iterate(param) as Generator<T>) visit(row);
  } finally {
    stmt.finalize();
  }
}

export function extractOpencodeSessionStreaming(
  db: Database,
  nativeId: string,
  sessionId: string,
  fallbackCwd: string | null,
  onMessages: (rows: SessionMessageRow[]) => void,
): OpencodeSessionExtraction {
  const touches: SessionFileTouch[] = [];
  const emit = messageEmitter(onMessages);
  const shape = extractV2(db, nativeId, sessionId, fallbackCwd, emit.push, touches) ? 'v2' : 'v1';
  if (shape === 'v1') {
    extractV1(db, nativeId, sessionId, fallbackCwd, emit.push, touches);
  }
  emit.flush();
  const hasParts = hasTable(db, 'part');
  return {
    shape,
    touches,
    witnesses: hasParts ? witnessesOf(db, nativeId, sessionId) : { sha: [], message: [] },
    repoRefs: hasParts ? repoRefsOf(db, nativeId) : [],
  };
}

/** 行数与字节双阈值:单行正文可达 MB 级,只按行数会让单批堆占用失控。 */
function messageEmitter(onMessages: (rows: SessionMessageRow[]) => void): { push(row: SessionMessageRow): void; flush(): void } {
  let batch: SessionMessageRow[] = [];
  let bytes = 0;
  return {
    push(row: SessionMessageRow): void {
      batch.push(row);
      bytes += row.text.length + (row.fullText?.length ?? 0);
      if (batch.length >= MESSAGE_BATCH_ROWS || bytes >= MESSAGE_BATCH_BYTES) {
        onMessages(batch);
        batch = [];
        bytes = 0;
      }
    },
    flush(): void {
      if (batch.length > 0) onMessages(batch);
    },
  };
}

/** OpenCode 2 的 session_message。该会话没有行时返回 false(走 v1)。 */
function extractV2(
  db: Database,
  nativeId: string,
  sessionId: string,
  fallbackCwd: string | null,
  pushMessage: (row: SessionMessageRow) => void,
  touches: SessionFileTouch[],
): boolean {
  if (!hasTable(db, 'session_message')) return false;
  let found = false;
  let index = 0; // 入索引的 entry 序号(0 起):seq = index + 1,与 v2Entries 的 forEach 一致
  const emit = (entry: { id: string; role: 'user' | 'assistant' | 'tool'; text: string; toolName: string | null; input: unknown; ts: number | null }): void => {
    const id = `${sessionId}:${entry.id}`;
    if (entry.role === 'tool') {
      pushMessage(toolRow(sessionId, id, index + 1, entry.toolName ?? 'tool', entry.input, entry.ts));
      // touch:只看工具 entry;shell 族不产 touch;路径先认 input.filePath
      if (!entry.toolName) { index += 1; return; }
      const op = opOfTool(entry.toolName);
      if (!SHELL_OPS.has(op)) {
        const input = entry.input as { filePath?: unknown } | null;
        const rawPath = typeof input?.filePath === 'string' && input.filePath.trim()
          ? input.filePath.trim()
          : filePathOfInput(entry.input);
        if (rawPath) {
          touches.push({
            id,
            sessionId,
            provider: 'opencode',
            filePath: normalizeTouchPath(rawPath, fallbackCwd),
            toolName: entry.toolName,
            op,
            ts: entry.ts,
            ordinal: (index + 1) * 1000,
          });
        }
      }
    } else {
      const text = textRow(sessionId, id, index + 1, entry.role, entry.text, entry.ts);
      if (text) pushMessage(text);
    }
    index += 1;
  };
  type V2Row = { id: string; type: string; data: string; time_created: number | null };
  iterateRows<V2Row>(
    db,
    'SELECT id, type, data, time_created FROM session_message WHERE session_id = ? ORDER BY seq',
    nativeId,
    (row) => {
      found = true;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(row.data) as Record<string, unknown>;
      } catch {
        return;
      }
      const ts = row.time_created;
      if (row.type === 'user' && typeof data.text === 'string' && data.text) {
        emit({ id: row.id, role: 'user', text: data.text, toolName: null, input: null, ts });
      } else if (row.type === 'shell' && typeof data.command === 'string' && data.command) {
        emit({ id: row.id, role: 'tool', text: data.command, toolName: 'bash', input: { command: data.command }, ts });
      } else if (row.type === 'assistant' && Array.isArray(data.content)) {
        data.content.forEach((block: unknown, position: number) => {
          if (!block || typeof block !== 'object') return;
          const b = block as { type?: string; text?: unknown; name?: unknown; state?: { input?: unknown } };
          const id = `${row.id}:${position}`;
          if (b.type === 'text' && typeof b.text === 'string' && b.text) {
            emit({ id, role: 'assistant', text: b.text, toolName: null, input: null, ts });
          } else if (b.type === 'tool') {
            emit({ id, role: 'tool', text: '', toolName: typeof b.name === 'string' && b.name ? b.name : 'tool', input: b.state?.input ?? null, ts });
          }
        });
      }
    },
  );
  return found;
}

/** v1 的 message + part。seq 是 ORDER BY m.time_created, p.time_created, p.id 上的枚举位置。 */
function extractV1(
  db: Database,
  nativeId: string,
  sessionId: string,
  fallbackCwd: string | null,
  pushMessage: (row: SessionMessageRow) => void,
  touches: SessionFileTouch[],
): void {
  if (!hasTable(db, 'part')) return;
  let seq = 0;
  iterateRows<V1Row>(
    db,
    `SELECT p.id AS part_id, m.data AS message, p.data AS part, m.time_created AS created, p.time_created AS part_created
     FROM part p JOIN message m ON m.id = p.message_id
     WHERE p.session_id = ?
     ORDER BY m.time_created, p.time_created, p.id`,
    nativeId,
    (row) => {
      seq += 1;
      // 消息要 message 与 part 都解析成功;touch 只看 part——两个旧函数各自的容错
      const message = parse(row.message);
      const part = parse(row.part);
      if (message !== null && part !== null) {
        const id = `${sessionId}:${row.part_id}`;
        const role = (message as { role?: unknown }).role === 'user' ? 'user' : 'assistant';
        const ts = row.part_created ?? row.created;
        if (part.type === 'text' && part.text) {
          const text = textRow(sessionId, id, seq, role, part.text as string, ts);
          if (text) pushMessage(text);
        } else if (part.type === 'tool') {
          const input = part.state?.input;
          const inputStr = typeof input === 'object' && input !== null ? JSON.stringify(input) : '';
          pushMessage(toolRow(sessionId, id, seq, (part.tool ?? part.name ?? 'tool') as string, inputStr, ts));
        } else if (part.type === 'patch') {
          pushMessage(toolRow(sessionId, id, seq, 'patch', JSON.stringify(Array.isArray(part.files) ? part.files : []), ts));
        }
      }
      // touch:ts 只取 part 的 time_created;workdir 覆盖 cwd;patch 按文件展开
      const ts = row.part_created;
      const cwd = (typeof part?.state?.workdir === 'string' && part.state.workdir.startsWith('/'))
        ? part.state.workdir
        : fallbackCwd;
      if (part?.type === 'tool') {
        const toolName = (part.tool ?? part.name ?? '') as string;
        const op = opOfTool(toolName);
        if (!SHELL_OPS.has(op)) {
          const rawPath = filePathOfInput(part.state?.input);
          if (rawPath) {
            touches.push({ id: `${sessionId}:${row.part_id}`, sessionId, provider: 'opencode', filePath: normalizeTouchPath(rawPath, cwd), toolName, op, ts, ordinal: seq * 1000 });
          }
        }
      } else if (part?.type === 'patch') {
        const files = Array.isArray(part.files) ? part.files : [];
        for (let fIdx = 0; fIdx < files.length; fIdx += 1) {
          const rawPath = files[fIdx];
          if (typeof rawPath === 'string' && rawPath.trim()) {
            touches.push({ id: `${sessionId}:${row.part_id}:${fIdx}`, sessionId, provider: 'opencode', filePath: normalizeTouchPath(rawPath, cwd), toolName: 'patch', op: 'edit', ts, ordinal: seq * 1000 + fIdx });
          }
        }
      }
    },
  );
}

/** 与 commitWitnessesFromOpencodeDb 同一条 SQL(含顺序);只认 tool='bash' 的 part。
 *  查询整体失败(例如某个 part 的 JSON 损坏会让 json_extract 报错)时整个会话不出目击——
 *  与旧函数 .all() 抛错后被 catch 成空的结果一致。 */
function witnessesOf(db: Database, nativeId: string, sessionId: string): CommitWitnesses {
  let sha: CommitWitness[] = [];
  let message: CommitMessageWitness[] = [];
  try {
    iterateRows<{ part: string; created: number | null }>(
      db,
      `SELECT p.data AS part, m.time_created AS created
       FROM part p JOIN message m ON m.id = p.message_id
       WHERE p.session_id = ? AND json_extract(p.data, '$.tool') = 'bash'`,
      nativeId,
      (row) => {
        try {
          const part = parse(row.part);
          const state = part?.state as { input?: { command?: unknown }; output?: unknown; time?: unknown } | null | undefined;
          const command = typeof state?.input?.command === 'string' ? state.input.command : '';
          if (!command || !isGitCommitCommand(command)) return;
          const time = state?.time;
          const ts = typeof time === 'number'
            ? time
            : (typeof (time as { start?: unknown } | undefined)?.start === 'number'
              ? (time as { start: number }).start
              : row.created);
          const hit = shaFromOutput(typeof state?.output === 'string' ? state.output : '');
          if (hit) sha.push({ sessionId, sha: hit, ts: ts ?? null });
          // 消息目击不依赖输出:-q 提交没有 sha 时靠它(INV-3296)
          message.push(...messageWitnessesOfCommand(sessionId, command, ts ?? null));
        } catch {
          /* skip */
        }
      },
    );
  } catch {
    sha = [];
    message = [];
  }
  return { sha, message };
}

/** 与 recordsFromOpencodeDb 同一条 SQL(含顺序):解析失败的 part 当字符串喂入。 */
function repoRefsOf(db: Database, nativeId: string): RepoRef[] {
  const collector = repoRefCollector();
  try {
    iterateRows<{ part: string }>(db, 'SELECT p.data AS part FROM part p WHERE p.session_id = ?', nativeId, (row) => {
      collector.add(parse(row.part) ?? row.part);
    });
  } catch {
    /* 与旧函数一致:读不了的库当没有记录 */
  }
  return collector.refs();
}
