/**
 * Agent 记忆只读适配器(INV-3747,M8)。
 *
 * Agent 早已在磁盘上写下了带出处的经验,planofplan 此前没有读:
 * - Claude auto-memory:<CLAUDE_CONFIG_DIR 或 ~/.claude>/projects/<路径编码>/memory/ 下的 .md,
 *   frontmatter 的 name / description / metadata(嵌套 node_type、type、originSessionId、modified);
 * - Codex learned memory:<CODEX_HOME 或 ~/.codex>/memories{,_v2}/rollout_summaries/*.md,
 *   纯文本头部(thread_id / updated_at / rollout_path / cwd / git_branch)+ 分节正文;
 *   Codex 回答里的 <oai-mem-citation> 把回答指回记忆文件行与所描述的线程。
 *
 * 本模块把它们当作**只读 L0 源**建 L1 索引(agent_memories + 独立 FTS 表 + 引用边),
 * 不写回、不装钩子、不调 LLM。记忆恒为 agent 自报:能检索、带出处,但不是结论,
 * 不进默认建议;隐藏或墓碑会话关联的条目不导出。
 *
 * 水位按 content_hash:实测 Codex 会整体重写摘要(24 个文件的 mtime 全是同一天),
 * mtime 不可信,只作记录。文件消失只删 L1 行,不碰 L0。
 */
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { Store } from './db.ts';
import { unavailableSessionIds } from './experience-graph.ts';
import { sessionSourceRevision } from './handoff.ts';
import { wholeMtimeMs } from './mtime.ts';
import { canonicalRepoUrl, isToolOrNoiseRoot, repoRefOf } from './repos.ts';
import type {
  AgentMemoryCite,
  AgentMemoryProvider,
  AgentMemoryRecord,
  AgentMemorySection,
} from './types.ts';

/** 每条记忆输出时固定携带的标注:agent 自报不是人核对过的事实。 */
export const AGENT_MEMORY_NOTICE = 'agent 自报 · 未审核 · 不作依据';

// ── 解析 ──────────────────────────────────────────────────────────

export interface ParsedAgentMemory {
  title: string | null;
  description: string | null;
  sections: AgentMemorySection[];
  /** Claude originSessionId / Codex thread_id;没写为 null。 */
  originNativeId: string | null;
  cwd: string | null;
  gitBranch: string | null;
  rolloutPath: string | null;
  name: string | null;
  nodeType: string | null;
  type: string | null;
  updatedAt: number | null;
}

const TOP_KEY_RE = /^([A-Za-z_][\w-]*):[ \t]?(.*)$/;
const NESTED_KEY_RE = /^([ \t]+)([A-Za-z_][\w-]*):[ \t]?(.*)$/;
const HEADING_RE = /^(#{1,6})[ \t]+(.*)$/;
const FENCE_RE = /^\s*(```|~~~)/;

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0]!;
    const last = trimmed.at(-1)!;
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return trimmed.slice(1, -1);
  }
  return trimmed;
}

function tsOf(value: string | undefined | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * markdown frontmatter 的最小 YAML 子集:顶层 `key: value`,值留空的键(如 `metadata:`)
 * 收后面的缩进行为嵌套块。只认标量;列表、引号块等一律跳过。没闭合算没有 frontmatter。
 */
export function parseFrontmatter(text: string): {
  fields: Record<string, string>;
  nested: Record<string, Record<string, string>>;
  body: string;
} | null {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== '---') return null;
  const end = lines.findIndex((line, index) => index > 0 && line.trimEnd() === '---');
  if (end < 0) return null;
  const fields: Record<string, string> = {};
  const nested: Record<string, Record<string, string>> = {};
  let current: Record<string, string> | null = null;
  for (const raw of lines.slice(1, end)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const top = TOP_KEY_RE.exec(raw);
    if (top) {
      const value = unquote(top[2]!);
      fields[top[1]!] = value;
      if (value === '') {
        current = nested[top[1]!] ?? (nested[top[1]!] = {});
      } else {
        current = null;
      }
      continue;
    }
    const child = NESTED_KEY_RE.exec(raw);
    if (child && current) current[child[2]!] = unquote(child[3]!);
  }
  return { fields, nested, body: lines.slice(end + 1).join('\n').replace(/^\n+/, '') };
}

/** 正文按 markdown 标题切分;标题之前的引言 heading 为空串。代码块里的 # 不算标题。 */
export function splitSections(body: string): AgentMemorySection[] {
  const sections: AgentMemorySection[] = [];
  let level = 0;
  let heading = '';
  let buffer: string[] = [];
  let fence: string | null = null;
  const flush = (): void => {
    const text = buffer.join('\n').trim();
    if (heading || text) sections.push({ level, heading, body: text });
  };
  for (const line of body.replace(/\r\n/g, '\n').split('\n')) {
    const marker = FENCE_RE.exec(line);
    if (fence) {
      if (marker && marker[1] === fence) fence = null;
      buffer.push(line);
      continue;
    }
    if (marker) {
      fence = marker[1]!;
      buffer.push(line);
      continue;
    }
    const match = HEADING_RE.exec(line);
    if (match) {
      flush();
      level = match[1]!.length;
      heading = match[2]!.trim();
      buffer = [];
      continue;
    }
    buffer.push(line);
  }
  flush();
  return sections;
}

function fieldOf(fields: Record<string, string>, nested: Record<string, Record<string, string>>, key: string): string | null {
  const direct = fields[key];
  if (direct != null && direct !== '') return direct;
  for (const block of Object.values(nested)) {
    const value = block[key];
    if (value != null && value !== '') return value;
  }
  return null;
}

const firstParagraph = (text: string): string | null => {
  const paragraph = text.split(/\n\s*\n/).map((part) => part.trim()).find(Boolean);
  return paragraph || null;
};

export function parseClaudeMemory(text: string): ParsedAgentMemory {
  const front = parseFrontmatter(text);
  const body = front ? front.body : text.replace(/^\uFEFF/, '');
  const sections = splitSections(body);
  const name = front ? fieldOf(front.fields, front.nested, 'name') : null;
  return {
    title: sections.find((section) => section.heading)?.heading ?? name,
    description: front ? fieldOf(front.fields, front.nested, 'description') : null,
    sections,
    originNativeId: front ? fieldOf(front.fields, front.nested, 'originSessionId') : null,
    cwd: null,
    gitBranch: null,
    rolloutPath: null,
    name,
    nodeType: front ? fieldOf(front.fields, front.nested, 'node_type') : null,
    type: front ? fieldOf(front.fields, front.nested, 'type') : null,
    updatedAt: front ? tsOf(fieldOf(front.fields, front.nested, 'modified')) : null,
  };
}

export function parseCodexMemory(text: string): ParsedAgentMemory {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const header: Record<string, string> = {};
  let index = 0;
  // 头部是连续的 `key: value` 行,到空行为止;没有空行就到第一行不像键值的为止
  for (; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.trim()) { index += 1; break; }
    const match = TOP_KEY_RE.exec(line);
    if (!match) break;
    header[match[1]!] = match[2]!.trim();
  }
  const body = lines.slice(index).join('\n');
  const sections = splitSections(body);
  return {
    title: sections.find((section) => section.heading)?.heading ?? null,
    description: sections[0] ? firstParagraph(sections[0].body) : null,
    sections,
    originNativeId: header.thread_id || null,
    cwd: header.cwd || null,
    gitBranch: header.git_branch || null,
    rolloutPath: header.rollout_path || null,
    name: null,
    nodeType: null,
    type: null,
    updatedAt: tsOf(header.updated_at),
  };
}

// ── <oai-mem-citation> ────────────────────────────────────────────

const CITATION_BLOCK_RE = /<oai-mem-citation>([\s\S]*?)<\/oai-mem-citation>/g;
const CITATION_ENTRIES_RE = /<citation_entries>([\s\S]*?)<\/citation_entries>/;
const ROLLOUT_IDS_RE = /<rollout_ids>([\s\S]*?)<\/rollout_ids>/;
/** 只记 rollout 摘要的引用;MEMORY.md / raw_memories.md 汇总文件与其它路径不入范围(合同)。 */
const CITATION_ENTRY_RE = /^(rollout_summaries\/[^\s:|]+\.md):(\d+)(?:-(\d+))?/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MemoryCitation {
  /** 引用里原样的相对路径:rollout_summaries/<名>.md。 */
  memoryPath: string;
  /** 行区间的并集,如 "19-31,40-41"。 */
  lines: string;
  /** <rollout_ids> 里合法的 UUID(所描述的线程);非法的已忽略。 */
  rolloutIds: string[];
}

/** 解析一段回答文本里的全部记忆引用块。 */
export function parseMemoryCitations(text: string): MemoryCitation[] {
  const citations: MemoryCitation[] = [];
  for (const block of text.matchAll(CITATION_BLOCK_RE)) {
    const entries = CITATION_ENTRIES_RE.exec(block[1]!);
    if (!entries) continue;
    const rolloutBlock = ROLLOUT_IDS_RE.exec(block[1]!);
    const rolloutIds = rolloutBlock
      ? [...new Set(rolloutBlock[1]!.split(/\s+/).filter((token) => UUID_RE.test(token)))]
      : [];
    const ranges = new Map<string, Array<[number, number]>>();
    for (const line of entries[1]!.split('\n')) {
      const entry = CITATION_ENTRY_RE.exec(line.trim());
      if (!entry) continue;
      const start = Number(entry[2]);
      const end = entry[3] ? Number(entry[3]) : start;
      const memoryPath = entry[1]!;
      const list = ranges.get(memoryPath) ?? [];
      list.push([Math.min(start, end), Math.max(start, end)]);
      ranges.set(memoryPath, list);
    }
    for (const [memoryPath, list] of ranges) {
      citations.push({ memoryPath, lines: formatRanges(list), rolloutIds });
    }
  }
  return citations;
}

/** 区间排序、合并重叠后写成 "10-20,40-40"。 */
export function formatRanges(ranges: Array<[number, number]>): string {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of sorted) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged.map(([start, end]) => `${start}-${end}`).join(',');
}

function parseRanges(lines: string | null): Array<[number, number]> {
  if (!lines) return [];
  return lines.split(',').map((part) => part.split('-').map(Number)).filter((pair) => pair.length === 2 && pair.every(Number.isFinite)) as Array<[number, number]>;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((item) => {
    if (typeof item === 'string') return item;
    if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') return (item as { text: string }).text;
    return '';
  }).join('');
}

/** codex 助手回答里的记忆引用 → 引用边(消息 id = 该回答在索引里的行 id,供 pop: 消息级引用)。 */
export function memoryCitesFromRecord(sessionId: string, record: Record<string, unknown>, seq: number): AgentMemoryCite[] {
  if (record.type !== 'response_item') return [];
  const payload = record.payload;
  if (!payload || typeof payload !== 'object' || (payload as { role?: unknown }).role !== 'assistant') return [];
  const text = contentText((payload as { content?: unknown }).content);
  if (!text.includes('<oai-mem-citation>')) return [];
  const messageId = `${sessionId}:${String(seq).padStart(6, '0')}`;
  return parseMemoryCitations(text).map((citation) => ({
    sessionId,
    memoryPath: citation.memoryPath,
    lines: citation.lines,
    source: 'oai-mem-citation' as const,
    messageId,
    rolloutIds: citation.rolloutIds,
  }));
}

/** 同一 (会话, 记忆文件) 的两次引用合并:行区间并集、线程集合并集;消息 id 保留最早那条。 */
export function mergeMemoryCite(existing: AgentMemoryCite | undefined, cite: AgentMemoryCite): AgentMemoryCite {
  if (!existing) return cite;
  return {
    ...existing,
    lines: formatRanges([...parseRanges(existing.lines), ...parseRanges(cite.lines)]) || null,
    messageId: existing.messageId ?? cite.messageId,
    rolloutIds: [...new Set([...existing.rolloutIds, ...cite.rolloutIds])],
  };
}

// ── 发现 ──────────────────────────────────────────────────────────

export interface AgentMemoryRoots {
  /** Claude 配置根(其下有 projects/);null = 不扫。 */
  claudeRoot?: string | null;
  /** Codex home(其下有 memories/ 与 memories_v2/);null = 不扫。 */
  codexRoot?: string | null;
}

/**
 * 默认根:CLAUDE_CONFIG_DIR / CODEX_HOME 优先,否则 ~/.claude、~/.codex。
 * PLANOFPLAN_AGENT_MEMORY_HOME 是整体改指两处根目录的调试/测试口(其下按
 * claude/ 与 codex/ 分),与 provider 自己的环境变量互斥——它优先。
 */
export function defaultAgentMemoryRoots(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): { claudeRoot: string | null; codexRoot: string | null } {
  const override = env.PLANOFPLAN_AGENT_MEMORY_HOME?.trim();
  if (override) return { claudeRoot: join(override, 'claude'), codexRoot: join(override, 'codex') };
  return {
    claudeRoot: env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude'),
    codexRoot: env.CODEX_HOME?.trim() || join(home, '.codex'),
  };
}

export interface DiscoveredMemoryFile {
  provider: AgentMemoryProvider;
  path: string;
}

export interface SkippedMemoryPath {
  path: string;
  reason: string;
}

const CODEX_SUMMARY_DIRS = ['memories/rollout_summaries', 'memories_v2/rollout_summaries'];

function listDir(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** 存储目录不是目录(符号链接或普通文件)时返回原因;不存在或可读目录返回 null。 */
function unusableDirReason(dir: string): string | null {
  let stat;
  try {
    stat = lstatSync(dir);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink()) return '符号链接';
  if (!stat.isDirectory()) return '不是目录';
  return null;
}

function walkMarkdown(dir: string, out: DiscoveredMemoryFile[], skipped: SkippedMemoryPath[], provider: AgentMemoryProvider): void {
  for (const entry of listDir(dir).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      skipped.push({ path, reason: '符号链接' });
      continue;
    }
    if (entry.isDirectory()) {
      walkMarkdown(path, out, skipped, provider);
      continue;
    }
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) out.push({ provider, path });
  }
}

/** 只读发现两处记忆目录;符号链接(目录或文件)与顶替目录的普通文件跳过并报告。 */
export function discoverAgentMemories(roots: AgentMemoryRoots): { files: DiscoveredMemoryFile[]; skipped: SkippedMemoryPath[] } {
  const files: DiscoveredMemoryFile[] = [];
  const skipped: SkippedMemoryPath[] = [];
  if (roots.claudeRoot) {
    const projectsDir = join(roots.claudeRoot, 'projects');
    for (const entry of listDir(projectsDir).sort((a, b) => a.name.localeCompare(b.name))) {
      const memoryDir = join(projectsDir, entry.name, 'memory');
      const reason = unusableDirReason(memoryDir);
      if (reason) {
        skipped.push({ path: memoryDir, reason });
        continue;
      }
      walkMarkdown(memoryDir, files, skipped, 'claude');
    }
  }
  if (roots.codexRoot) {
    for (const relative of CODEX_SUMMARY_DIRS) {
      const dir = join(roots.codexRoot, relative);
      const reason = unusableDirReason(dir);
      if (reason) {
        skipped.push({ path: dir, reason });
        continue;
      }
      for (const entry of listDir(dir).sort((a, b) => a.name.localeCompare(b.name))) {
        const path = join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          skipped.push({ path, reason: '符号链接' });
          continue;
        }
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) files.push({ provider: 'codex', path });
      }
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  skipped.sort((a, b) => a.path.localeCompare(b.path));
  return { files, skipped };
}

/** claude 会话文件路径里 `/projects/` 之后的那一段:项目目录名(cwd 的有损编码)。 */
function projectDirOf(sourceFile: string): string | null {
  const at = sourceFile.lastIndexOf('/projects/');
  if (at < 0) return null;
  return sourceFile.slice(at + '/projects/'.length).split('/')[0] || null;
}

/**
 * Claude 记忆的 cwd:项目目录名是 cwd 的有损编码(`/`、`_`、`.` 都变成 `-`),光看
 * 名字分不开 `my-app` 与 `my/app`。不去逐层列真实目录解码(会碰到 Documents 这类
 * 受 TCC 保护的目录,后台进程读不到还会弹授权),改用索引里已有的会话:同一项目
 * 目录下的会话在 transcript 里记着自己的 cwd,拿它当这个项目的 cwd。该项目还没有
 * 会话入索引时为 null——cwd 与仓库归属宁缺毋滥,不猜。
 */
export function claudeProjectCwds(store: Store): Map<string, string> {
  const cwds = new Map<string, string>();
  const rows = store.db.query(
    "SELECT source_file AS sourceFile, cwd FROM sessions WHERE provider = 'claude' AND cwd IS NOT NULL AND source_file IS NOT NULL",
  ).all() as Array<{ sourceFile: string; cwd: string | null }>;
  for (const row of rows) {
    const project = projectDirOf(row.sourceFile);
    if (project && row.cwd && !cwds.has(project)) cwds.set(project, row.cwd);
  }
  return cwds;
}

/** cwd 落在已识别仓库内才归属该仓库;否则 null(不进项目上下文)。 */
export function memoryRepoOf(cwd: string | null): string | null {
  if (!cwd) return null;
  const ref = repoRefOf(cwd);
  if (!ref || isToolOrNoiseRoot(ref.root)) return null;
  return canonicalRepoUrl(ref.url) || null;
}

// ── 索引 ──────────────────────────────────────────────────────────

export const memoryId = (provider: AgentMemoryProvider, path: string): string =>
  `${provider}:${createHash('sha256').update(path).digest('hex').slice(0, 16)}`;

export interface AgentMemoryIndexStats {
  /** 发现并读取的文件数(去重前)。 */
  discovered: number;
  added: number;
  changed: number;
  /** 内容没变,但来源会话 / 仓库归属变了(会话后来才被索引等):只刷新引用。 */
  relinked: number;
  unchanged: number;
  removed: number;
  /** 同 thread_id 的 Codex 副本数(按 updated_at 取最新,其余不入库)。 */
  duplicates: number;
  /** 索引后的总条数。 */
  total: number;
  skipped: SkippedMemoryPath[];
}

/** `<claudeRoot>/projects/<项目目录名>/memory/…` → 项目目录名。 */
function claudeProjectOf(path: string, claudeRoot: string): string | null {
  const relative = path.slice(claudeRoot.length + 1);
  return relative.startsWith('projects/') ? relative.split('/')[1] || null : null;
}

/**
 * 扫两处记忆目录并同步 L1。全程只读 L0:新文件与 content_hash 变化的文件重写,
 * 消失的文件删行;来源会话(provider + native_id)每轮重查,连得上才建 origin 边。
 */
export function indexAgentMemories(
  store: Store,
  options: AgentMemoryRoots & { now?: number } = {},
): AgentMemoryIndexStats {
  const defaults = defaultAgentMemoryRoots();
  const claudeRoot = options.claudeRoot === undefined ? defaults.claudeRoot : options.claudeRoot;
  const codexRoot = options.codexRoot === undefined ? defaults.codexRoot : options.codexRoot;
  const roots: Required<AgentMemoryRoots> = { claudeRoot, codexRoot };
  const now = options.now ?? Date.now();
  const stats: AgentMemoryIndexStats = {
    discovered: 0, added: 0, changed: 0, relinked: 0, unchanged: 0, removed: 0, duplicates: 0, total: 0, skipped: [],
  };
  const { files, skipped } = discoverAgentMemories(roots);
  stats.skipped = skipped;

  // 读取 + 解析;读不了的文件报告后继续
  const parsed: Array<{ file: DiscoveredMemoryFile; memory: ParsedAgentMemory; contentHash: string; mtime: number; size: number }> = [];
  for (const file of files) {
    stats.discovered += 1;
    try {
      const bytes = readFileSync(file.path);
      const stat = statSync(file.path);
      parsed.push({
        file,
        memory: file.provider === 'codex' ? parseCodexMemory(bytes.toString('utf8')) : parseClaudeMemory(bytes.toString('utf8')),
        contentHash: createHash('sha256').update(bytes).digest('hex'),
        mtime: wholeMtimeMs(stat),
        size: bytes.length,
      });
    } catch (error) {
      stats.skipped.push({ path: file.path, reason: `读不了:${error instanceof Error ? error.message : String(error)}` });
    }
  }

  // Codex 同 thread_id 的副本按 updated_at 取最新;并列时后扫到的(memories_v2)胜出
  const winners: typeof parsed = [];
  const byThread = new Map<string, typeof parsed>();
  for (const entry of parsed) {
    const key = entry.file.provider === 'codex' && entry.memory.originNativeId ? entry.memory.originNativeId : null;
    if (!key) {
      winners.push(entry);
      continue;
    }
    byThread.set(key, [...(byThread.get(key) ?? []), entry]);
  }
  for (const group of byThread.values()) {
    const best = group.reduce((acc, entry) => ((entry.memory.updatedAt ?? -1) >= (acc.memory.updatedAt ?? -1) ? entry : acc));
    winners.push(best);
    stats.duplicates += group.length - 1;
  }

  // 落库:水位按 content_hash;来源会话 / 仓库每轮重查
  const claudeCwds = claudeRoot ? claudeProjectCwds(store) : null;
  const upserts: AgentMemoryRecord[] = [];
  for (const entry of winners) {
    const { file, memory } = entry;
    const provider = file.provider;
    const project = provider === 'claude' && claudeRoot ? claudeProjectOf(file.path, claudeRoot) : null;
    const cwd = project ? claudeCwds?.get(project) ?? null : memory.cwd;
    const originSession = memory.originNativeId ? store.sessionIdByNativeId(provider, memory.originNativeId) : null;
    const repo = memoryRepoOf(cwd);
    const existing = store.agentMemoryByPath(file.path);
    const relinked = existing != null && (existing.originSession !== originSession || existing.repo !== repo);
    if (existing && existing.contentHash === entry.contentHash && !relinked) {
      stats.unchanged += 1;
      continue;
    }
    const record: AgentMemoryRecord = {
      id: memoryId(provider, file.path),
      provider,
      path: file.path,
      contentHash: entry.contentHash,
      originNativeId: memory.originNativeId,
      originSession,
      repo,
      title: memory.title,
      description: memory.description,
      sections: memory.sections,
      cwd,
      gitBranch: memory.gitBranch,
      rolloutPath: memory.rolloutPath,
      name: memory.name,
      nodeType: memory.nodeType,
      type: memory.type,
      updatedAt: memory.updatedAt,
      mtime: entry.mtime,
      size: entry.size,
      firstSeenAt: existing?.firstSeenAt ?? now,
    };
    upserts.push(record);
    if (!existing) stats.added += 1;
    else if (existing.contentHash !== entry.contentHash) stats.changed += 1;
    else stats.relinked += 1;
  }
  store.upsertAgentMemories(upserts);

  // 消失的文件:只删本轮扫过的 provider 的行,不碰 L0
  const seen = new Set(winners.map((entry) => entry.file.path));
  const scannedProviders = new Set<AgentMemoryProvider>([
    ...(claudeRoot ? ['claude' as const] : []),
    ...(codexRoot ? ['codex' as const] : []),
  ]);
  const vanished = store.listAgentMemories()
    .filter((memory) => scannedProviders.has(memory.provider) && !seen.has(memory.path))
    .map((memory) => memory.path);
  stats.removed = store.deleteAgentMemories(vanished);

  // origin 边整体重建:键是 (会话, 记忆文件),来源会话变化时旧行不能残留
  store.replaceMemoryCitesBySource('origin', store.listAgentMemories()
    .filter((memory) => memory.originSession != null)
    .map((memory) => ({ sessionId: memory.originSession!, memoryPath: memory.path, lines: null, source: 'origin', messageId: null, rolloutIds: [] })));

  stats.total = store.countAgentMemories();
  return stats;
}

// ── 可见性与出处 ──────────────────────────────────────────────────

/** 隐藏或墓碑会话关联的条目不可见:按 origin_session 判;会话行已被级联删掉时按 provider:native_id 对墓碑 id。 */
export function isAgentMemoryVisible(store: Store, memory: AgentMemoryRecord, unavailable?: Set<string>): boolean {
  const blocked = unavailable ?? unavailableSessionIds(store);
  const sessionId = memory.originSession
    ?? (memory.originNativeId ? `${memory.provider}:${memory.originNativeId}` : null);
  return sessionId == null || !blocked.has(sessionId);
}

export function listVisibleAgentMemories(store: Store): AgentMemoryRecord[] {
  const unavailable = unavailableSessionIds(store);
  return store.listAgentMemories().filter((memory) => isAgentMemoryVisible(store, memory, unavailable));
}

export type AgentMemoryHit = AgentMemoryRecord & { snippet: string };

/** 记忆正文检索(中文 ≥ 3 字符走 FTS trigram,更短走 LIKE);隐藏/墓碑会话关联的条目不返回。 */
export function searchAgentMemories(
  store: Store,
  query: string,
  options: { provider?: AgentMemoryProvider; limit?: number } = {},
): AgentMemoryHit[] {
  const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 20) || 20));
  const unavailable = unavailableSessionIds(store);
  const hits: AgentMemoryHit[] = [];
  for (const hit of store.searchAgentMemories(query, Math.max(limit * 4, 200))) {
    if (options.provider && hit.provider !== options.provider) continue;
    if (!isAgentMemoryVisible(store, hit, unavailable)) continue;
    hits.push(hit);
    if (hits.length >= limit) break;
  }
  return hits;
}

export const popSessionRef = (sessionId: string): string => `pop:${sessionId}`;

/** 消息级 pop: 引用(INV-1434):pop:<session_id>#<message_id>@<source_revision>。消息已不在索引里时退回会话级。 */
export function popMessageRef(store: Store, sessionId: string, messageId: string | null): string {
  if (messageId && store.db.query('SELECT 1 AS ok FROM session_messages WHERE id = ? AND session_id = ?').get(messageId, sessionId)) {
    return `pop:${sessionId}#${messageId}@${sessionSourceRevision(store, sessionId)}`;
  }
  return popSessionRef(sessionId);
}

/**
 * Codex 引用边 → 记忆条目:引用里是相对路径(rollout_summaries/<名>.md,不分
 * memories/ 与 memories_v2/),记忆文件是绝对路径,按后缀对;只对 codex 条目——
 * 顶层 MEMORY.md 这类不入范围的引用解析时就不建边,同名文件也不能被误配。
 */
function citeMatches(citePath: string, memory: AgentMemoryRecord): boolean {
  if (memory.provider !== 'codex' || !citePath.startsWith('rollout_summaries/')) return false;
  return memory.path === citePath || memory.path.endsWith(`/${citePath}`);
}

/**
 * 来源会话的状态(INV-3844,规则按 A 维持现状):
 *  - `linked`:记忆写了来源,且来源会话在索引里(可回读,给 @session / pop: 引用);
 *  - `missing`:记忆写了来源,但来源会话不在索引里——transcript 已被宿主按保留期清理
 *    (Claude Code 会这样),或尚未被扫描到;
 *  - `none`:记忆本身没写来源(没有 originSessionId / thread_id)。
 * `missing` 与 `none` 都算无来源:照常检索、带标注、不建卡;但两者原因不同,读取面要分开说。
 */
export type AgentMemoryOriginState = 'linked' | 'missing' | 'none';

export const ORIGIN_MISSING_NOTE = 'transcript 已不在索引里(宿主已清理,或尚未扫描到),未能回读';
export const ORIGIN_NONE_NOTE = '记忆没有写来源(缺 originSessionId / thread_id)';

export interface AgentMemoryProvenance {
  notice: string;
  /** 来源会话引用 @session:{id}(连得上会话时)。 */
  sessionRef: string | null;
  /** 会话级 pop: 引用(连得上会话时)。 */
  popRef: string | null;
  repo: string | null;
  /** 引用了这条记忆的 Codex 回答(隐藏/墓碑会话的引用不列)。 */
  citedBy: Array<{ sessionId: string; popRef: string; lines: string | null }>;
  /** 来源状态(INV-3844)。 */
  originState: AgentMemoryOriginState;
  /** 记忆里写的来源原值(originSessionId / thread_id);没写为 null。 */
  originNativeId: string | null;
  /** 它在 planofplan 里对应的会话 id(provider:nativeId);连不上时也给出,便于人去核对。 */
  originSessionId: string | null;
  /** 连不上来源时的可读原因;连得上为 null。 */
  originNote: string | null;
}

/** 出处一行的来源部分:连得上给引用,连不上说明是哪一种连不上。 */
export function originLine(provenance: Pick<AgentMemoryProvenance, 'sessionRef' | 'popRef' | 'originState' | 'originSessionId' | 'originNote'>): string {
  if (provenance.originState === 'linked') return [provenance.sessionRef, provenance.popRef].filter(Boolean).join(' · ');
  if (provenance.originState === 'missing') return `来源会话 ${provenance.originSessionId} 的 ${provenance.originNote}`;
  return `来源会话:${provenance.originNote}`;
}

/** 一条记忆的出处:来源会话、pop: 引用、仓库、引用它的回答。 */
export function memoryProvenance(store: Store, memory: AgentMemoryRecord): AgentMemoryProvenance {
  const unavailable = unavailableSessionIds(store);
  const linked = memory.originSession != null
    && !unavailable.has(memory.originSession)
    && store.getSession(memory.originSession) != null
    ? memory.originSession
    : null;
  const originState: AgentMemoryOriginState = linked != null ? 'linked' : memory.originNativeId != null ? 'missing' : 'none';
  const originSessionId = linked ?? (memory.originNativeId != null ? `${memory.provider}:${memory.originNativeId}` : null);
  const originNote = originState === 'missing' ? ORIGIN_MISSING_NOTE : originState === 'none' ? ORIGIN_NONE_NOTE : null;
  const citedBy: AgentMemoryProvenance['citedBy'] = [];
  for (const cite of store.listSessionMemoryCites(undefined, 'oai-mem-citation')) {
    // 引用方的会话已不在索引里(文件消失后被清理)时不给悬空的 pop: 引用
    if (unavailable.has(cite.sessionId) || !citeMatches(cite.memoryPath, memory) || store.getSession(cite.sessionId) == null) continue;
    citedBy.push({ sessionId: cite.sessionId, popRef: popMessageRef(store, cite.sessionId, cite.messageId), lines: cite.lines });
  }
  return {
    notice: AGENT_MEMORY_NOTICE,
    sessionRef: linked ? `@session:{${linked}}` : null,
    popRef: linked ? popSessionRef(linked) : null,
    repo: memory.repo,
    citedBy,
    originState,
    originNativeId: memory.originNativeId,
    originSessionId,
    originNote,
  };
}

/** 与某个会话关联的记忆:来源是它(origin 边)或它的回答引用过(citation 边);隐藏/墓碑关联的不列。 */
export function relatedMemoriesForSession(store: Store, sessionId: string, limit = 8): AgentMemoryRecord[] {
  const unavailable = unavailableSessionIds(store);
  if (unavailable.has(sessionId)) return [];
  const all = store.listAgentMemories();
  const related = new Map<string, AgentMemoryRecord>();
  for (const memory of all) {
    if (memory.originSession === sessionId && isAgentMemoryVisible(store, memory, unavailable)) related.set(memory.path, memory);
  }
  for (const cite of store.listSessionMemoryCites(sessionId, 'oai-mem-citation')) {
    for (const memory of all) {
      if (!related.has(memory.path) && citeMatches(cite.memoryPath, memory) && isAgentMemoryVisible(store, memory, unavailable)) {
        related.set(memory.path, memory);
      }
    }
  }
  // listAgentMemories 已按 updated_at DESC, path 排好;Map 保插入序
  return [...related.values()].slice(0, limit);
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);
const fmtDay = (ts: number | null): string => (ts ? new Date(ts).toISOString().slice(0, 10) : '--');

/** 交接包 References 里的记忆行:只给路径、content_hash 与一行描述,不内联全文。 */
export function memoryRefLines(store: Store, sessionId: string, limit = 8): string[] {
  return relatedMemoriesForSession(store, sessionId, limit).map((memory) => {
    const title = memory.title ?? memory.name ?? basename(memory.path);
    const description = memory.description ?? memory.sections[0]?.body ?? '';
    return `- [${memory.provider}] ${title} · ${memory.path} · content_hash=${memory.contentHash.slice(0, 16)}… · updated ${fmtDay(memory.updatedAt)} · ${clip(description, 80)} · id ${memory.id}`;
  });
}
