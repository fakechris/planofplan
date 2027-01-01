/**
 * 交接包「经验候选」段 → candidate 经验卡(INV-3647)。
 *
 * planofplan 的沉淀面此前"有功能、没内容":建卡只能由人在表单里手填,而最清楚
 * "哪里踩了坑"的是刚干完活的 agent。Mote 用 Stop 钩子解决,planofplan 不装宿主
 * 钩子(INV-158 的既定取舍);交接本来就是会话收尾的时刻,所以把候选入口放在
 * 交接包里:agent 自报、人工勾选、一条命令导入。分工不变——卡是本地、带证据的
 * 候选,结论的正式归宿仍是 Involute(INV-1433)。
 *
 * 闸门:
 * - 只解析交接包的「经验候选」段(标记行之后、下一个标题之前;代码块里的示例不算);
 * - 默认只导入勾选的条目——勾选框是人工闸;
 * - 没有源会话引用的文件整条跳过(无来源不建卡);证据行里不可解析的引用丢弃并告警;
 * - 落库恒为 status=candidate、source_class=agent_inferred;卡 id 由内容决定,
 *   重复导入幂等,也不把已审核或已拒绝的卡改回 candidate。
 * 全程不写文件、不调 LLM、不开 MCP 写入。
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { isAgentMemoryVisible, ORIGIN_MISSING_NOTE, ORIGIN_NONE_NOTE, type AgentMemoryOriginState } from './agent-memory.ts';
import { ensureHome } from './config.ts';
import { openDb, type Store } from './db.ts';
import { isValidEvidenceRef } from './experience-graph.ts';
import { CANDIDATES_HEADER, CANDIDATES_MARKER, extractSessionRefs } from './handoff.ts';
import { canonicalRepoUrl } from './repos.ts';
import { KNOWLEDGE_SOURCE_CLASSES, type KnowledgeCardKind, type KnowledgeCardSourceClass, type KnowledgeCardSourceRef } from './types.ts';

const KINDS: readonly KnowledgeCardKind[] = ['constraint', 'decision', 'failed-attempt'];

/** 条目行:顶格(至多三格缩进)的任务项,方括号里是勾选框。 */
const ENTRY_RE = /^ {0,3}- \[( |x|X)\] (.*)$/;
/** 勾选框之后可选的 kind 标记。 */
const KIND_RE = /^\[([^\]\s]+)\]\s*(.*)$/;
/** 条目下的缩进行:前置 / 证据。 */
const SUB_RE = /^\s+-\s*(前置|证据)\s*[:：]\s*(.*)$/;
/** 段的终点:任何级别的标题,或分隔线。 */
const SECTION_END_RE = /^(?:#{1,6}\s|---+\s*$)/;
const FENCE_RE = /^\s*```/;
/** References 里会话小节的标题(`### 会话`)。 */
const SESSIONS_HEADING_RE = /^### 会话\s*$/;

export interface ParsedCandidate {
  checked: boolean;
  /** 方括号里的 kind 原文;没写为 null。是否合法在导入时判定。 */
  kind: string | null;
  /** 「→」之前:什么情况。 */
  problem: string;
  /** 「→」之后:什么尝试不行 / 结论。 */
  action: string;
  /** 行里有没有箭头(区分"没写结论"与"结论为空")。 */
  hasArrow: boolean;
  preconditions: string[];
  /** 证据行的原文(每行一项);解析在导入时做。 */
  evidence: string[];
  /** 在文件里的行号(1 起)。 */
  line: number;
}

export interface KnowledgeImportResult {
  /** 有条目被导入(或将导入),或全部已存在。false = 文件级原因导致什么都没导:没有段、没有源会话引用。 */
  ok: boolean;
  dryRun: boolean;
  sourceSessionRef: string | null;
  repo: string | null;
  /** 新建(或 --dry-run 时将新建)的卡。 */
  created: Array<{
    id: string;
    kind: KnowledgeCardKind;
    problem: string;
    action: string;
    repo: string | null;
    sourceRefs: KnowledgeCardSourceRef[];
  }>;
  /** 内容相同、库里已有的卡 id(幂等跳过,不动它的状态)。 */
  exists: string[];
  skipped: Array<{ line: number; text: string; reason: string }>;
  /** 证据行里被丢弃的引用等。 */
  warnings: string[];
}

/** 「→」(任意位置)或前后留空的 `->`;取先出现的那个。 */
function splitArrow(text: string): { problem: string; action: string; hasArrow: boolean } {
  const unicode = text.indexOf('→');
  const ascii = /\s->\s/.exec(text);
  if (unicode >= 0 && (!ascii || unicode < ascii.index)) {
    return { problem: text.slice(0, unicode).trim(), action: text.slice(unicode + 1).trim(), hasArrow: true };
  }
  if (ascii) {
    return {
      problem: text.slice(0, ascii.index).trim(),
      action: text.slice(ascii.index + ascii[0].length).trim(),
      hasArrow: true,
    };
  }
  return { problem: text.trim(), action: '', hasArrow: false };
}

/** 段的行范围:从标题行之后开始;有标记行且在段内时,从标记行之后开始。 */
function sectionOf(markdown: string): { lines: string[]; startLine: number } | null {
  const lines = markdown.split('\n');
  const headerAt = lines.findIndex((line) => line.trim() === CANDIDATES_HEADER);
  if (headerAt < 0) return null;
  let end = lines.length;
  for (let i = headerAt + 1; i < lines.length; i += 1) {
    if (SECTION_END_RE.test(lines[i]!)) { end = i; break; }
  }
  const markerAt = lines.indexOf(CANDIDATES_MARKER);
  const start = markerAt > headerAt && markerAt < end ? markerAt + 1 : headerAt + 1;
  return { lines: lines.slice(start, end), startLine: start };
}

/** References →「会话」小节里的第一条会话引用;小节里没有就为 null(正文里散落的不算)。 */
function sourceSessionRefOf(markdown: string): string | null {
  const lines = markdown.split('\n');
  const referencesAt = lines.findIndex((line) => /^## References\b/.test(line));
  if (referencesAt < 0) return null;
  let inSessions = false;
  for (let i = referencesAt + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^## /.test(line)) break;
    if (/^### /.test(line)) { inSessions = SESSIONS_HEADING_RE.test(line); continue; }
    if (!inSessions) continue;
    const id = extractSessionRefs(line)[0];
    if (id) return `@session:{${id}}`;
  }
  return null;
}

/** 解析交接包里的候选条目与源会话引用(只读,不判合法性)。 */
export function parseExperienceCandidates(markdown: string): { candidates: ParsedCandidate[]; sourceSessionRef: string | null } {
  const candidates: ParsedCandidate[] = [];
  const section = sectionOf(markdown);
  if (section) {
    let fenced = false;
    section.lines.forEach((raw, index) => {
      if (FENCE_RE.test(raw)) { fenced = !fenced; return; }
      if (fenced) return;
      const lineNo = section.startLine + index + 1;
      const entry = ENTRY_RE.exec(raw.trimEnd());
      if (entry) {
        const rest = KIND_RE.exec(entry[2]!);
        const split = splitArrow(rest ? rest[2]! : entry[2]!);
        candidates.push({
          checked: entry[1] !== ' ',
          kind: rest ? rest[1]! : null,
          problem: split.problem,
          action: split.action,
          hasArrow: split.hasArrow,
          preconditions: [],
          evidence: [],
          line: lineNo,
        });
        return;
      }
      const sub = SUB_RE.exec(raw);
      const last = candidates.at(-1);
      if (sub && last) {
        if (sub[1] === '前置') last.preconditions.push(sub[2]!.trim());
        else last.evidence.push(sub[2]!.trim());
      }
    });
  }
  return { candidates, sourceSessionRef: sourceSessionRefOf(markdown) };
}

/** 证据行 → 可解析的引用(规则同经验图谱);解析不了的原样返回,供调用方告警。 */
function refsInEvidence(values: string[]): { refs: string[]; dropped: string[] } {
  const refs: string[] = [];
  const dropped: string[] = [];
  for (const value of values) {
    for (const raw of value.split(/[\s·|,，;；、]+/)) {
      const piece = raw.replace(/[。，；：、）)]+$/, '').trim();
      if (!piece) continue;
      if (isValidEvidenceRef(piece)) {
        if (!refs.includes(piece)) refs.push(piece);
      } else {
        dropped.push(piece);
      }
    }
  }
  return { refs, dropped };
}

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** 卡 id 由源会话引用、kind、情况、结论决定:同一份内容重导是同一张卡。 */
export function candidateCardId(sourceSessionRef: string, kind: KnowledgeCardKind, problem: string, action: string): string {
  return `kc_${createHash('sha256').update(JSON.stringify([sourceSessionRef, kind, problem, action])).digest('hex').slice(0, 16)}`;
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * 把交接包里的候选条目导入为 candidate 经验卡。
 * - `all`:未勾选的也导;默认只导勾选的。
 * - `dryRun`:只报告,不写库(报告里的 id 与真正导入时相同)。
 * - `repo`:覆盖仓库归属;不给则取源会话 work 角色仓库的 URL,再没有为 null。
 */
export function importExperienceCandidates(
  store: Store,
  markdown: string,
  options: { repo?: string | null; all?: boolean; dryRun?: boolean } = {},
): KnowledgeImportResult {
  const { candidates, sourceSessionRef } = parseExperienceCandidates(markdown);
  const result: KnowledgeImportResult = {
    ok: false, dryRun: options.dryRun === true, sourceSessionRef, repo: null,
    created: [], exists: [], skipped: [], warnings: [],
  };
  const textOf = (candidate: ParsedCandidate): string => clip(`[${candidate.kind ?? '?'}] ${candidate.problem}${candidate.hasArrow ? ' → ' : ''}${candidate.action}`.trim(), 80);
  if (sourceSessionRef == null) {
    for (const candidate of candidates) {
      result.skipped.push({ line: candidate.line, text: textOf(candidate), reason: '没有源会话引用:无来源不建卡' });
    }
    return result;
  }
  const sessionId = extractSessionRefs(sourceSessionRef)[0];
  const workRepo = sessionId ? store.listSessionRepos(sessionId).find((repo) => repo.role === 'work')?.url ?? null : null;
  result.repo = options.repo?.trim() || workRepo;

  for (const candidate of candidates) {
    if (!candidate.checked && !options.all) {
      result.skipped.push({ line: candidate.line, text: textOf(candidate), reason: '未勾选' });
      continue;
    }
    const kind = KINDS.find((value) => value === candidate.kind);
    if (!kind) {
      result.skipped.push({ line: candidate.line, text: textOf(candidate), reason: `kind 非法:${candidate.kind ?? '(未写)'}(kind 取 ${KINDS.join(' / ')})` });
      continue;
    }
    const problem = collapse(candidate.problem);
    const action = collapse(candidate.action);
    if (!candidate.hasArrow) {
      result.skipped.push({ line: candidate.line, text: textOf(candidate), reason: '缺「→」:没有结论' });
      continue;
    }
    if (!action) {
      result.skipped.push({ line: candidate.line, text: textOf(candidate), reason: '「→」后为空:没有结论' });
      continue;
    }
    if (!problem) {
      result.skipped.push({ line: candidate.line, text: textOf(candidate), reason: '「→」前为空:没有情况' });
      continue;
    }
    const id = candidateCardId(sourceSessionRef, kind, problem, action);
    if (store.knowledgeCardById(id)) {
      // 内容相同的卡已在库里:不动它(已审核 / 已拒绝的不改回 candidate)
      result.exists.push(id);
      continue;
    }
    const { refs, dropped } = refsInEvidence(candidate.evidence);
    if (dropped.length > 0) {
      result.warnings.push(`第 ${candidate.line} 行的证据里有不可解析的引用,已丢弃:${dropped.join(' · ')}`);
    }
    const sourceRefs: KnowledgeCardSourceRef[] = [{ ref: sourceSessionRef, note: '源会话(交接包 References)' }];
    for (const ref of refs) {
      if (ref !== sourceSessionRef) sourceRefs.push({ ref });
    }
    if (!options.dryRun) {
      store.upsertKnowledgeCard({
        id,
        kind,
        problem,
        action,
        preconditions: candidate.preconditions.map(collapse).filter(Boolean).join('\n') || null,
        repo: result.repo,
        scopePaths: [],
        repoRevision: null,
        versionRange: null,
        sourceRefs,
        counterexamples: [],
        status: 'candidate', // 导入即候选;状态只经人工署名晋级
        sourceClass: 'agent_inferred',
        reviewer: null,
        reviewedAt: null,
        expiresAt: null,
        createdAt: 0,
        updatedAt: 0,
      });
    }
    result.created.push({ id, kind, problem, action, repo: result.repo, sourceRefs });
  }
  result.ok = result.created.length > 0 || result.exists.length > 0;
  return result;
}

// ── 记忆条目 → candidate 卡(INV-3747) ─────────────────────────────

export interface MemoryImportResult {
  /** 建卡(或将建卡)或已存在为 true;任何原因没建为 false,原因在 reason。 */
  ok: boolean;
  source: 'memory';
  dryRun: boolean;
  memory: { id: string; provider: string; path: string; contentHash: string; title: string | null } | null;
  reason: string | null;
  /** 内容相同的卡已在库里(幂等跳过,不动它的状态)。 */
  exists: boolean;
  card: KnowledgeImportResult['created'][number] | null;
  /** 来源状态(INV-3844):linked / missing(来源 transcript 已不在索引)/ none(记忆没写来源)。 */
  originState: AgentMemoryOriginState;
}

/**
 * 人工选中的一条 agent 记忆 → candidate + agent_inferred 经验卡。
 * - 条目按 id 或文件路径指定;关联隐藏/墓碑会话的条目不建卡。
 * - 连不上来源会话的条目不建卡(沿用"无来源不建卡")。
 * - 卡的问题/结论默认取记忆的原话(标题 → description → 首段),人工可用
 *   problem / action 改写;kind 必须由人指定——不从内容猜分类。
 * - sourceRefs = 来源会话 @session:{…} + 记忆文件路径 + content_hash;
 *   卡 id 与交接包导入同一算法,重复导入幂等,已审核的卡不改回 candidate。
 */
export function importMemoryAsCandidate(
  store: Store,
  idOrPath: string,
  options: { kind?: string; problem?: string; action?: string; repo?: string | null; dryRun?: boolean } = {},
): MemoryImportResult {
  const result: MemoryImportResult = {
    ok: false, source: 'memory', dryRun: options.dryRun === true, memory: null, reason: null, exists: false, card: null,
    originState: 'none',
  };
  const memory = store.agentMemoryByIdOrPath(idOrPath.trim());
  if (!memory) {
    result.reason = `找不到记忆条目:${idOrPath}(先跑一轮扫描,再用 agent_memory_search 查它的 id)`;
    return result;
  }
  result.memory = { id: memory.id, provider: memory.provider, path: memory.path, contentHash: memory.contentHash, title: memory.title };
  const kind = KINDS.find((value) => value === options.kind);
  if (!kind) {
    result.reason = `kind 非法:${options.kind ?? '(未写)'}(kind 取 ${KINDS.join(' / ')};记忆是 agent 自报的原话,分类由人选,不从内容猜)`
      + ` — 用法: planofplan knowledge import --from-memory <path|id> --kind <${KINDS.join('|')}> [--problem …] [--action …] [--repo …] [--dry-run] [--json]`;
    return result;
  }
  if (!isAgentMemoryVisible(store, memory)) {
    result.reason = '该记忆条目关联的会话已隐藏或删除,不建卡';
    return result;
  }
  const sessionId = memory.originSession;
  if (!sessionId || store.getSession(sessionId) == null) {
    // 规则按 A 维持现状(INV-3844):两种情形都算无来源;原因分开说,不把「来源 transcript 已被
    // 宿主清理」说成「记忆没写来源」。放宽出处(方案 B)要先改 INV-3747 的合同。
    result.originState = memory.originNativeId != null ? 'missing' : 'none';
    result.reason = result.originState === 'missing'
      ? `连不上来源会话 ${memory.provider}:${memory.originNativeId} 的 ${ORIGIN_MISSING_NOTE}:无来源不建卡`
      : `连不上来源会话:${ORIGIN_NONE_NOTE}:无来源不建卡`;
    return result;
  }
  result.originState = 'linked';
  const problem = collapse(options.problem ?? memory.title ?? memory.name ?? memory.description ?? basename(memory.path));
  const action = collapse(options.action ?? memory.description ?? memory.sections[0]?.body ?? '');
  if (!problem || !action) {
    result.reason = `卡的问题或结论为空:${!problem ? '问题' : '结论'}取不到原话,请用 --problem / --action 给出`;
    return result;
  }
  const sourceSessionRef = `@session:{${sessionId}}`;
  const id = candidateCardId(sourceSessionRef, kind, problem, action);
  if (store.knowledgeCardById(id)) {
    result.exists = true;
    result.ok = true;
    return result;
  }
  const workRepo = store.listSessionRepos(sessionId).find((repo) => repo.role === 'work')?.url ?? null;
  const repo = options.repo?.trim() || (workRepo ? canonicalRepoUrl(workRepo) : null) || memory.repo;
  const sourceRefs: KnowledgeCardSourceRef[] = [
    { ref: sourceSessionRef, note: `来源会话(agent 记忆 ${memory.provider === 'codex' ? 'thread_id' : 'originSessionId'})` },
    { ref: memory.path, note: '记忆文件' },
    { ref: memory.contentHash, note: 'content_hash' },
  ];
  if (!options.dryRun) {
    store.upsertKnowledgeCard({
      id,
      kind,
      problem,
      action,
      preconditions: null,
      repo,
      scopePaths: [],
      repoRevision: null,
      versionRange: null,
      sourceRefs,
      counterexamples: [],
      status: 'candidate', // 导入即候选;状态只经人工署名晋级
      sourceClass: 'agent_inferred',
      reviewer: null,
      reviewedAt: null,
      expiresAt: null,
      createdAt: 0,
      updatedAt: 0,
    });
  }
  result.card = { id, kind, problem, action, repo, sourceRefs };
  result.ok = true;
  return result;
}

// ── CLI:planofplan knowledge import ──────────────────────────────

const USAGE = '用法: planofplan knowledge import <交接包.md> [--repo <url|名>] [--all] [--dry-run] [--json] [--db 路径]'
  + '\n      planofplan knowledge import --from-memory <path|id> --kind <constraint|decision|failed-attempt> [--problem …] [--action …] [--repo …] [--dry-run] [--json] [--db 路径]';

/**
 * `planofplan knowledge import`。返回退出码:0 = 有条目被导入(或将导入)或全部已存在;
 * 1 = 文件级原因什么都没导(读不了文件、没有段、没有源会话引用、条目全部被跳过)。
 * 测试可注入 log 与 dbPath(不落真实 home)。
 */
export async function runKnowledgeImport(
  args: string[],
  options: { log?: (line: string) => void; dbPath?: string } = {},
): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));
  const valueOf = (flag: string): string | undefined => {
    const at = args.indexOf(flag);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const valueFlags = new Set(['--repo', '--db', '--kind', '--problem', '--action']);
  const fromMemoryAt = args.indexOf('--from-memory');
  const memoryTarget = fromMemoryAt >= 0 ? args[fromMemoryAt + 1] : undefined;
  const file = fromMemoryAt >= 0
    ? memoryTarget && !memoryTarget.startsWith('-') ? memoryTarget : undefined
    : args.find((arg, index) => !arg.startsWith('-') && !valueFlags.has(args[index - 1] ?? ''));
  if (!file) {
    log(USAGE);
    return 1;
  }
  const store = openDb(options.dbPath ?? valueOf('--db') ?? join(ensureHome(), 'planofplan.db'));
  try {
    if (fromMemoryAt >= 0) return runMemoryImport(store, file, args, { log, valueOf, dryRun: args.includes('--dry-run') });
    let markdown: string;
    try {
      markdown = readFileSync(file, 'utf8');
    } catch (error) {
      log(`读不了文件 ${file}:${(error as Error).message}`);
      return 1;
    }
    const dryRun = args.includes('--dry-run');
    const result = importExperienceCandidates(store, markdown, { repo: valueOf('--repo'), all: args.includes('--all'), dryRun });
    if (args.includes('--json')) {
      log(JSON.stringify({ ...result, file }, null, 2));
      return result.ok ? 0 : 1;
    }
    log(`经验候选导入 · ${file} · ${dryRun ? '试运行(不写库)' : '已写库'}`);
    log(`源会话 ${result.sourceSessionRef ?? '--(References 的「会话」小节里没有会话引用)'} · repo ${result.repo ?? '--'}`);
    const verb = dryRun ? '将导入' : '导入';
    log(`${verb} ${result.created.length} 张 candidate 卡(agent 自报 · 未审核,不作依据)`);
    for (const card of result.created) log(`  - ${card.id} [${card.kind}] ${clip(card.problem, 60)} → ${clip(card.action, 60)}`);
    if (result.exists.length > 0) log(`已存在 ${result.exists.length} 张(内容相同,未改动):${result.exists.join(' · ')}`);
    if (result.skipped.length > 0) {
      log(`跳过 ${result.skipped.length} 条:`);
      for (const skip of result.skipped) log(`  - 第 ${skip.line} 行 · ${skip.reason} · ${skip.text}`);
    }
    for (const warning of result.warnings) log(`告警:${warning}`);
    if (!result.ok) log('什么都没导入:条目全部被跳过,或文件里没有可导入的经验候选。');
    return result.ok ? 0 : 1;
  } finally {
    store.close();
  }
}

/** `--from-memory`:一条 agent 记忆 → candidate 卡(见 importMemoryAsCandidate)。 */
function runMemoryImport(
  store: Store,
  target: string,
  args: string[],
  context: { log: (line: string) => void; valueOf: (flag: string) => string | undefined; dryRun: boolean },
): number {
  const { log } = context;
  const result = importMemoryAsCandidate(store, target, {
    kind: context.valueOf('--kind'),
    problem: context.valueOf('--problem'),
    action: context.valueOf('--action'),
    repo: context.valueOf('--repo'),
    dryRun: context.dryRun,
  });
  if (args.includes('--json')) {
    log(JSON.stringify({ ...result, target }, null, 2));
    return result.ok ? 0 : 1;
  }
  if (result.memory) log(`记忆条目 · [${result.memory.provider}] ${result.memory.title ?? '--'} · ${result.memory.path}`);
  if (!result.ok) {
    log(`没有建卡:${result.reason}`);
    return 1;
  }
  if (result.exists) {
    log('已存在内容相同的卡(未改动;已审核或已拒绝的卡不会改回 candidate)');
    return 0;
  }
  const verb = result.dryRun ? '将导入' : '导入';
  log(`${verb} 1 张 candidate 卡(agent 自报 · 未审核,不作依据):${result.card!.id} [${result.card!.kind}]`);
  log(`  ${clip(result.card!.problem, 60)} → ${clip(result.card!.action, 60)}`);
  log(`  来源会话连得上;sourceRefs = @session:{…} + 记忆文件路径 + content_hash · repo ${result.card!.repo ?? '--'}`);
  return 0;
}

/** `planofplan knowledge` 的入口:目前只有 import 子命令。 */
export async function knowledgeCommand(argv: string[], options: { dbPath?: string } = {}): Promise<number> {
  if (argv[0] === 'import') return runKnowledgeImport(argv.slice(1), options);
  console.log(USAGE);
  console.log('只解析交接包的「经验候选」段;默认导入勾选的条目,落库恒为 candidate + agent_inferred(未审核,不进默认建议)。');
  return argv[0] === 'help' || argv[0] == null ? 0 : 1;
}

/** 读取面用的来源类别校验:合法原样返回,其余 null。 */
export function knowledgeSourceClassOf(value: unknown): KnowledgeCardSourceClass | null {
  return KNOWLEDGE_SOURCE_CLASSES.find((candidate) => candidate === value) ?? null;
}
