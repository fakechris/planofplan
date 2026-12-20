/**
 * Commit 归因(WG 归因链第二环):session ↔ git commit。
 *
 * 证据分级:
 *   declared  — commit message 带 `Harness-Session: <session-id>` trailer
 *               (本机实测 2026-08:几十个 repo 的 git log 里没有任何 harness
 *               写过 trailer,declared 是面向未来的约定;candidate 是现实路径)
 *   candidate — commit 落在 session 活跃窗(started-grace ~ updated+grace)、
 *               repo 是该 session 的 work/touch repo;有 touch 数据的 session
 *               必须文件交集才落表,无 touch 数据的按 session 封顶
 *               CANDIDATE_PER_SESSION_MAX 条(ts 近者优先);merge 在 git 层
 *               --no-merges 挡掉,stash 类 subject 不进 candidate
 *
 * 历史教训(为什么这个模块的有界性是硬约束):早期实现 per-session per-repo
 * 全量 git log,在几千 session 的目录上打爆 Bun 主线程(段错误 + 事件循环
 * 阻塞,daemon 被 launchd 反复重启)。所以这里:
 *   - 只对 session_repos 已关联的 repo 跑 git,每个 repo 一次 git log
 *   - git log 带 --since/--until(session 并集窗口)+ -n 上限,并排除
 *     refs/stash(--exclude 必须在 --all 之前;实测 stash 的 "On main:" /
 *     "index on main:" 提交会混进候选)
 *   - spawnSync timeout(默认 5s),超时/失败跳过该 repo
 *   - repo 之间 yieldEventLoop;单个 repo 最坏阻塞 = timeout(5s),典型 <20ms
 *
 * 行的生命周期(INV-3297):调用方的 since 只决定「本趟重算哪些 session」;归因行
 * 在会话活跃时算好后一直留着(级联删除随 session 走),不随窗口收缩而清——
 * daemon 每 30 分钟的 `tokens --days 3` 曾把整张表清到只剩 3 天内活跃的会话。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from './db.ts';
import {
  SESSION_GRACE_MS,
  parseTrailers,
  sessionMatchesTrailer,
  type GitRunner,
} from './session-repos.ts';
import type { SessionCommit, SessionRecord, SessionRepo } from './types.ts';
import {
  normalizedBodyLines,
  normalizeCommitSubject,
  witnessMatchesSha,
  type CommitMessageWitness,
} from './commit-witness.ts';

const COMMIT_LOG_MAX = 300;
const CANDIDATE_PER_COMMIT_MAX = 5;
/** 无 touch 数据的 session:candidate 封顶条数(ts 近者优先)。 */
export const CANDIDATE_PER_SESSION_MAX = 100;
const GIT_TIMEOUT_MS = 5_000;
const SHA_RE = /^[0-9a-f]{40}$/i;
/** stash 类提交的 subject 模式(merge 在 git log 层用 --no-merges 挡,这里只挡 stash)。 */
const STASH_SUBJECT_RE = /^(?:On|index on|untracked files on|WIP on) \S[^:]*:/;
/** 归因地平线:常规 pass 至少覆盖最近这么多天的会话(默认窗口与一次性回填共用)。 */
export const ATTRIBUTION_HORIZON_MS = 30 * 86_400_000;
/** 一次性回填哨兵(maintenance_state):旧口径清掉的行不会自己回来,升级后首趟按地平线重算一遍。 */
const RETENTION_BACKFILL_STATE_KEY = 'commit_attribution.retention_v1';
/** 窗口外目击补落:sha 在已关联 repo 里解析不到时,隔这么久再试(被 rebase 掉 / repo 尚未关联 / 未 fetch)。 */
const WITNESS_RETRY_MS = 7 * 86_400_000;
/** 窗口外目击补落每趟的 git 调用预算,防止极端情况下拖长扫描。 */
const WITNESS_BACKFILL_MAX = 200;
/** 窗口外目击的负缓存(maintenance_state,JSON):`${session}\u0000${sha}` → 上次尝试时刻。 */
const WITNESS_MISS_STATE_KEY = 'commit_attribution.witness_misses';
/**
 * 消息目击的时间窗(INV-3296):命令时刻往前 5 分钟(作者时间早于命令——rebase /
 * amend 保留的作者时间),往后 60 分钟(pre-commit hook、长测试)。作者时间或提交
 * 时间任一落在窗内即可。
 */
const MESSAGE_WITNESS_BEFORE_MS = 5 * 60_000;
const MESSAGE_WITNESS_AFTER_MS = 60 * 60_000;
/**
 * 消息目击定点查询(git log --fixed-strings --grep)的条数上限,保证输出有界:只取
 * sha / 时间 / subject,一条约 150 字节。
 */
const MESSAGE_LOOKUP_MAX = 20_000;
/** 定点查询命中后取详情(正文、改动文件)的 sha 数上限。 */
const MESSAGE_DETAIL_MAX = 2_000;

/** 有界 git runner:timeout + maxBuffer,任何失败抛给调用方跳过。 */
export function boundedGitRunner(timeoutMs = GIT_TIMEOUT_MS): GitRunner {
  return (args) => {
    const result = spawnSync('git', args, {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.status !== 0 || result.error) {
      throw new Error(result.error?.message ?? result.stderr?.trim() ?? 'git failed');
    }
    return result.stdout;
  };
}

export interface RepoCommitRaw {
  sha: string;
  committedAt: number;
  /** 作者时间(`%aI`);INV-3296 之前的四字段输出没有,为 null。 */
  authoredAt: number | null;
  subject: string;
  body: string;
  /** repo 相对路径 */
  files: string[];
}

/** git 的 `%cI` / `%aI` 恒为带时区的 ISO 8601;靠它区分五字段(带作者时间)与四字段的历史格式。 */
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

/**
 * 解析 `git log -z --format='%H%x00%cI%x00%aI%x00%s%x00%b%x00' --name-only` 的输出。
 * 实测格式:每条 commit = sha/提交时间/作者时间/subject/body 五个 NUL 分隔字段,
 * 随后一个空字段,再是「\n+文件名」开头的若干 NUL 分隔文件字段,直接接下一条的 sha。
 * 四字段(无作者时间)的历史输出照常可解:第三个字段不是 ISO 时间戳就是 subject。
 */
export function parseGitLogFiles(raw: string): RepoCommitRaw[] {
  if (!raw) return [];
  const fields = raw.split('\0');
  const commits: RepoCommitRaw[] = [];
  const isCommitStart = (i: number): boolean => (
    i + 1 < fields.length
    && SHA_RE.test(fields[i]!)
    && Number.isFinite(Date.parse(fields[i + 1]!))
  );
  let i = 0;
  while (i < fields.length) {
    if (!isCommitStart(i)) {
      i += 1;
      continue;
    }
    const hasAuthorDate = ISO_TIMESTAMP_RE.test(fields[i + 2] ?? '');
    const headerEnd = i + (hasAuthorDate ? 5 : 4);
    const subject = fields[hasAuthorDate ? i + 3 : i + 2] ?? '';
    const body = fields[hasAuthorDate ? i + 4 : i + 3] ?? '';
    const authoredAt = hasAuthorDate ? Date.parse(fields[i + 2]!) : NaN;
    const committedAt = Date.parse(fields[i + 1]!);
    let j = headerEnd;
    const files: string[] = [];
    while (j < fields.length && !isCommitStart(j)) {
      const file = fields[j]!.replace(/^\n+/, '');
      if (file) files.push(file);
      j += 1;
    }
    commits.push({
      sha: fields[i]!, committedAt, authoredAt: Number.isFinite(authoredAt) ? authoredAt : null, subject, body, files,
    });
    i = j;
  }
  return commits;
}

/** 消息目击与 commit 是否同一条消息:subject 规范化后相等;目击带正文时,正文各行是 commit 正文的前缀。 */
export function messageWitnessMatchesCommit(
  witness: { subject: string; body: string },
  commit: { subject: string; body: string },
): boolean {
  if (normalizeCommitSubject(witness.subject) !== normalizeCommitSubject(commit.subject)) return false;
  if (witness.body === '') return true;
  const want = normalizedBodyLines(witness.body);
  const have = normalizedBodyLines(commit.body);
  return want.length <= have.length && want.every((line, index) => line === have[index]);
}

/** commit 的作者时间或提交时间是否落在消息目击的时间窗内。 */
export function inMessageWindow(
  witness: { ts: number },
  commit: { committedAt: number; authoredAt: number | null },
): boolean {
  const from = witness.ts - MESSAGE_WITNESS_BEFORE_MS;
  const to = witness.ts + MESSAGE_WITNESS_AFTER_MS;
  return [commit.authoredAt, commit.committedAt].some((at) => at != null && at >= from && at <= to);
}

/** session 活跃窗:[started(无则 updated) - grace, updated + grace] */
function windowOf(session: SessionRecord, grace: number): [number, number] {
  return [(session.startedAt ?? session.updatedAt) - grace, session.updatedAt + grace];
}

function relPathOf(filePath: string, root: string): string | null {
  const prefix = root.endsWith('/') ? root : `${root}/`;
  if (!filePath.startsWith(prefix)) return null;
  return filePath.slice(prefix.length);
}

interface CommitMeta {
  sha: string;
  committedAt: number;
  subject: string;
}

/** `git show -s` 取一条 commit 的元数据;sha 不在该 repo / git 失败 / 与前缀对不上都返回 null。 */
function showCommitMeta(git: GitRunner, root: string, prefix: string): CommitMeta | null {
  try {
    const raw = git(['-C', root, 'show', '-s', '--format=%H%n%cI%n%s', prefix]);
    const [sha, iso, subject] = raw.trim().split('\n');
    const committedAt = Date.parse(iso ?? '');
    if (sha && SHA_RE.test(sha) && Number.isFinite(committedAt) && sha.startsWith(prefix)) {
      return { sha, committedAt, subject: subject ?? '' };
    }
  } catch {
    /* sha 不在本 repo / git 失败 */
  }
  return null;
}

/** 这条 commit 是否已在远端分支上:`git branch -r --contains` 精确判定,不受 -n 上限影响;git 失败按未知。 */
function pushedOfSha(git: GitRunner, root: string, sha: string): boolean | undefined {
  try {
    return git(['-C', root, 'branch', '-r', '--contains', sha]).trim() !== '';
  } catch {
    return undefined;
  }
}

export interface AttributeRepoOptions {
  repo: { url: string; root: string; name: string };
  sessions: SessionRecord[];
  /** session → 目击 sha 集合(可选);提供时启用 witnessed 分级。 */
  witnessesBySession?: Map<string, Set<string>>;
  /** session → commit message 目击(可选);提供时启用消息通道(INV-3296),同样落 witnessed。 */
  messageWitnessesBySession?: Map<string, CommitMessageWitness[]>;
  /** sessionId → 该 session 在此 repo 里碰过的 repo 相对路径集合 */
  touchesBySession: Map<string, Set<string>>;
  /**
   * 有任何 touch 数据的 session 集合。在列的 session:candidate 必须有文件
   * 交集才落表;不在列的(如 codex/grok,工具入参里少有结构化路径)保留
   * 时间窗 candidate,由调用方按 session 封顶。declared(trailer)不受此限。
   */
  touchedSessionIds?: Set<string>;
  /**
   * 远端已有(remote-tracking)的 sha 集合,用于标 pushed。null = 远端查询
   * 失败,pushed 置 undefined(调用方按已推送存,维持旧行为)。
   */
  remoteShas?: Set<string> | null;
  git: GitRunner;
  graceMs?: number;
  maxCommits?: number;
}

/**
 * 单 repo 的 commit 归因:一次主 git log,trailer 优先,其次 sha 目击,否则时间窗
 * candidate。主 log 有条数上限,上限之外的部分各自用有界的定点查询补:sha 目击逐个
 * git show,消息目击按 subject 做定点查询(INV-3296)。
 */
export function attributeRepoCommits(options: AttributeRepoOptions): SessionCommit[] {
  const { repo, sessions, touchesBySession, git } = options;
  const grace = options.graceMs ?? SESSION_GRACE_MS;
  const maxCommits = options.maxCommits ?? COMMIT_LOG_MAX;
  if (sessions.length === 0) return [];
  const since = Math.min(...sessions.map((s) => windowOf(s, grace)[0]));
  const until = Math.max(...sessions.map((s) => windowOf(s, grace)[1]));
  let raw = '';
  try {
    raw = git([
      '-C', repo.root,
      // --exclude 必须在 --all 之前(stash);--no-merges 在 git 层挡 merge commit
      'log', '--exclude=refs/stash', '--all', '--no-merges',
      `--since=${new Date(since).toISOString()}`,
      `--until=${new Date(until).toISOString()}`,
      '-n', String(maxCommits),
      '-z', '--format=%H%x00%cI%x00%aI%x00%s%x00%b%x00',
      '--name-only',
    ]);
  } catch {
    return []; // git 失败/超时:跳过该 repo,不拖垮整趟扫描
  }
  const commits = parseGitLogFiles(raw);
  const out: SessionCommit[] = [];
  const remoteShas = options.remoteShas ?? null;
  const pushedOf = (sha: string): boolean | undefined => (
    remoteShas == null ? undefined : remoteShas.has(sha)
  );
  /** session 碰过的文件与这条 commit 改动的文件是否有交集。 */
  const overlapOf = (session: SessionRecord, commit: RepoCommitRaw): boolean => {
    const touched = touchesBySession.get(session.id);
    if (!touched || touched.size === 0) return false;
    return commit.files.some((file) => touched.has(file));
  };
  /** 已经按 trailer / sha 目击落了行的 (session, sha):同一档位上更高的证据在,消息目击不再落。 */
  const strongRows = new Set<string>();
  for (const commit of commits) {
    if (commit.committedAt < since || commit.committedAt > until) continue;
    const declared = sessions.filter((session) => (
      parseTrailers(commit.body).some((trailer) => sessionMatchesTrailer(session, trailer.value))
    ));
    // 同一 commit 同一 session 只取最高档(declared > sha 目击);不同 session 的两档
    // 并存落表——错误 trailer 不再压制其他会话的目击证据,消费侧可对照两种证据
    // 自行判断(INV-1428)。消息目击在下面的定点查询里落,档位低于这两档。
    const declaredIds = new Set(declared.map((session) => session.id));
    const shaWitnessed = options.witnessesBySession ? sessions.filter((session) => {
      if (declaredIds.has(session.id)) return false;
      const set = options.witnessesBySession!.get(session.id);
      if (!set) return false;
      for (const sha of set) {
        if (witnessMatchesSha(sha, commit.sha)) return true;
      }
      return false;
    }) : [];
    if (declared.length > 0 || shaWitnessed.length > 0) {
      for (const session of [...declared, ...shaWitnessed]) {
        const evidence: SessionCommit['evidence'] = declaredIds.has(session.id) ? 'trailer' : 'sha';
        strongRows.add(`${session.id}\u0000${commit.sha}`);
        out.push({
          sessionId: session.id,
          repo: repo.url,
          sha: commit.sha,
          kind: evidence === 'trailer' ? 'declared' : 'witnessed',
          ts: commit.committedAt,
          summary: commit.subject,
          fileOverlap: overlapOf(session, commit),
          pushed: pushedOf(commit.sha),
          evidence,
        });
      }
      continue;
    }
    // candidate:时间窗重叠;stash 类提交不进 candidate;有 touch 数据的
    // session 必须有文件交集;文件交集提高置信度,排序优先并截断上限
    if (STASH_SUBJECT_RE.test(commit.subject)) continue;
    const touched = options.touchedSessionIds ?? new Set<string>();
    const candidates = sessions
      .filter((session) => {
        const [from, to] = windowOf(session, grace);
        return commit.committedAt >= from && commit.committedAt <= to;
      })
      .map((session) => ({ session, overlap: overlapOf(session, commit) }))
      .filter(({ session, overlap }) => !touched.has(session.id) || overlap)
      .sort((a, b) => Number(b.overlap) - Number(a.overlap) || b.session.updatedAt - a.session.updatedAt)
      .slice(0, CANDIDATE_PER_COMMIT_MAX);
    for (const { session, overlap } of candidates) {
      out.push({
        sessionId: session.id,
        repo: repo.url,
        sha: commit.sha,
        kind: 'candidate',
        ts: commit.committedAt,
        summary: commit.subject,
        fileOverlap: overlap,
        pushed: pushedOf(commit.sha),
      });
    }
  }
  // witness 直查:git log -n 300 会把窗口外/超量的老 commit 截掉,这些
  // commit 的目击 sha 在上面的循环里永远等不到。对每个未被 log 命中的
  // 目击 sha 单独 git show 验证归属(脱离时间窗与条数上限),每次一个
  // 有界调用;失败跳过不拖垮整趟。
  if (options.witnessesBySession) {
    const overlapFor = (session: SessionRecord): boolean => {
      const touched = touchesBySession.get(session.id);
      return touched != null && touched.size > 0;
    };
    const seenShas = new Set<string>();
    for (const row of out) seenShas.add(row.sha);
    for (const session of sessions) {
      const set = options.witnessesBySession.get(session.id);
      if (!set) continue;
      for (const prefix of set) {
        if (!witnessMatchesSha(prefix, prefix)) continue; // 自身长度合法性
        if ([...seenShas].some((sha) => sha.startsWith(prefix))) continue; // log 已覆盖
        const meta = showCommitMeta(git, repo.root, prefix);
        if (meta) {
          seenShas.add(meta.sha);
          strongRows.add(`${session.id}\u0000${meta.sha}`);
          out.push({
            sessionId: session.id,
            repo: repo.url,
            sha: meta.sha,
            kind: 'witnessed',
            ts: meta.committedAt,
            summary: meta.subject,
            fileOverlap: overlapFor(session),
            pushed: pushedOf(meta.sha),
            evidence: 'sha',
          });
        }
      }
    }
  }
  if (options.messageWitnessesBySession) landMessageWitnesses(options, out, strongRows, overlapOf, pushedOf);
  return out;
}

/**
 * 消息目击落表(INV-3296):命令里写明的 commit message 与 git 历史按「消息相同 +
 * 时间窗 + 窗内唯一」对上,落 witnessed(evidence=message)。
 *
 * 不在上面的主 log 里找——它有 -n 上限,繁忙 repo 里更早的 commit 被截掉(本机实测
 * 60 天窗口:665 条能唯一对上的目击,只有 171 条落在前 300 条 commit 里)。这里按
 * subject 做定点查询,分两次有界调用:
 *
 *   1. `git log --fixed-strings --grep=<subject>…`,只取 sha / 时间 / subject:输出只有
 *      命中这些 subject 的 commit,不随 repo 大小增长;唯一性也在这份完整结果上判定。
 *   2. 命中的 sha 再取一次正文与改动文件(带正文的目击要比对正文前缀;fileOverlap
 *      要文件列表),`--no-walk=unsorted` 只列这几个 sha。
 *
 * 用固定字符串而不是正则:本机实测 120 个 repo,正则版在大 repo 上超过 5s 超时(两个
 * repo 的目击全部落空),固定字符串 p90 43ms、最大 1.1s,召回相同(905 条目击里
 * subject 空白对不上的 0 条)。固定字符串取命令里写明的 subject 原样(git 的 %s 除
 * 行尾空白外不改写),正文的比对仍在 JS 里按规范化口径做。
 *
 * 模式必须写成连写的 `--grep=<subject>`:`git log` 没有 `-e <pattern>`(那是
 * `git grep` 的写法),分开写时 git 把 pattern 当成非选项参数,整条命令 fatal
 * (本机实测 120 个 repo 全部落空)。单测的假 git runner 不校验参数,所以有一条
 * 起真仓库的用例盯着这一点。
 *
 * 同一 (session, sha) 已有 trailer / sha 目击的行时不再落(档位更低);被消息目击
 * 认领的 commit,其它会话的 candidate 行撤掉。git 失败 / 超时:这一趟只是不落
 * 消息目击。
 */
function landMessageWitnesses(
  options: AttributeRepoOptions,
  out: SessionCommit[],
  strongRows: Set<string>,
  overlapOf: (session: SessionRecord, commit: RepoCommitRaw) => boolean,
  pushedOf: (sha: string) => boolean | undefined,
): void {
  const { repo, sessions, git } = options;
  const pending: Array<{ session: SessionRecord; witness: CommitMessageWitness }> = [];
  for (const session of sessions) {
    for (const witness of options.messageWitnessesBySession!.get(session.id) ?? []) pending.push({ session, witness });
  }
  if (pending.length === 0) return;
  const subjects = [...new Set(pending.map(({ witness }) => witness.subject.trim()))].filter((subject) => subject !== '');
  if (subjects.length === 0) return;
  const since = Math.min(...pending.map(({ witness }) => witness.ts)) - MESSAGE_WITNESS_BEFORE_MS;
  const until = Math.max(...pending.map(({ witness }) => witness.ts)) + MESSAGE_WITNESS_AFTER_MS;
  let heads: RepoCommitRaw[];
  try {
    heads = parseGitLogFiles(git([
      '-C', repo.root,
      'log', '--exclude=refs/stash', '--all', '--no-merges',
      `--since=${new Date(since).toISOString()}`,
      `--until=${new Date(until).toISOString()}`,
      '-n', String(MESSAGE_LOOKUP_MAX),
      '-z', '--format=%H%x00%cI%x00%aI%x00%s%x00',
      '--fixed-strings',
      ...subjects.map((subject) => `--grep=${subject}`),
    ]));
  } catch {
    return;
  }
  const bySubject = new Map<string, RepoCommitRaw[]>();
  for (const commit of heads) {
    const key = normalizeCommitSubject(commit.subject);
    const list = bySubject.get(key) ?? [];
    list.push(commit);
    bySubject.set(key, list);
  }
  /** subject 相同且落在目击时间窗内的 commit;正文还没取,带正文的目击等详情到手再比。 */
  const candidatesOf = (witness: CommitMessageWitness): RepoCommitRaw[] => (
    (bySubject.get(normalizeCommitSubject(witness.subject)) ?? [])
      .filter((commit) => inMessageWindow(witness, commit))
  );
  const candidateShas = new Set<string>();
  for (const { witness } of pending) {
    for (const commit of candidatesOf(witness)) candidateShas.add(commit.sha);
  }
  if (candidateShas.size === 0) return;
  let details: RepoCommitRaw[];
  try {
    details = parseGitLogFiles(git([
      '-C', repo.root,
      'log', '--no-walk=unsorted',
      '-z', '--format=%H%x00%cI%x00%aI%x00%s%x00%b%x00', '--name-only',
      ...[...candidateShas].slice(0, MESSAGE_DETAIL_MAX),
    ]));
  } catch {
    return;
  }
  const detailBySha = new Map(details.map((commit) => [commit.sha, commit] as const));
  /** 目击在时间窗内恰好对上一条 commit 时返回它;对不上、多于一条(歧义)或详情不全时返回 null。 */
  const uniqueCommitOf = (witness: CommitMessageWitness): RepoCommitRaw | null => {
    const candidates = candidatesOf(witness);
    if (candidates.some((commit) => !detailBySha.has(commit.sha))) return null;
    const matches = candidates.filter((commit) => messageWitnessMatchesCommit(witness, detailBySha.get(commit.sha)!));
    return matches.length === 1 ? matches[0]! : null;
  };
  const matched = new Map<string, SessionRecord[]>();
  for (const { session, witness } of pending) {
    const commit = uniqueCommitOf(witness);
    if (!commit) continue;
    if (strongRows.has(`${session.id}\u0000${commit.sha}`)) continue;
    const list = matched.get(commit.sha) ?? [];
    if (!list.includes(session)) list.push(session);
    matched.set(commit.sha, list);
  }
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (out[i]!.kind === 'candidate' && matched.has(out[i]!.sha)) out.splice(i, 1);
  }
  for (const commit of details) {
    for (const session of matched.get(commit.sha) ?? []) {
      out.push({
        sessionId: session.id,
        repo: repo.url,
        sha: commit.sha,
        kind: 'witnessed',
        ts: commit.committedAt,
        summary: commit.subject,
        fileOverlap: overlapOf(session, commit),
        pushed: pushedOf(commit.sha),
        evidence: 'message',
      });
    }
  }
}

const REPO_YIELD_BATCH = 5;

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** 读目击负缓存;损坏的 JSON 当空处理(下一趟会重建)。 */
function readWitnessMisses(store: Store): Map<string, number> {
  const out = new Map<string, number>();
  const raw = store.getMaintenanceState(WITNESS_MISS_STATE_KEY);
  if (!raw) return out;
  try {
    for (const [key, at] of Object.entries(JSON.parse(raw) as Record<string, unknown>)) {
      if (typeof at === 'number' && Number.isFinite(at)) out.set(key, at);
    }
  } catch {
    /* 损坏的状态当空处理 */
  }
  return out;
}

/**
 * 窗口外目击补落(INV-3297)。目击是 transcript 里的确定性证据,不该因为会话过了
 * 增量窗口就永远等不到那次 git show(本机实测 125 条目击里 85 条属于 30 天前更新
 * 的会话)。不在本趟重算集合里、却还挂着未落地 sha 目击的会话:每个未落地目击
 * 一次有界 git show,按会话已关联的 repo 逐个试;都解析不到的记进负缓存,7 天
 * 内不再重试。只补行,不动这些会话已有的行。
 */
function landOutOfWindowWitnesses(
  store: Store,
  git: GitRunner,
  sessionsById: Map<string, SessionRecord>,
  recomputedIds: Set<string>,
  now: number,
  checkPaths: boolean,
): SessionCommit[] {
  const witnesses = store.listCommitWitnesses();
  if (witnesses.length === 0) return [];
  const misses = readWitnessMisses(store);
  const landedBySession = new Map<string, string[]>();
  for (const row of store.listNonCandidateSessionCommitShas()) {
    const list = landedBySession.get(row.sessionId) ?? [];
    list.push(row.sha);
    landedBySession.set(row.sessionId, list);
  }
  const out: SessionCommit[] = [];
  let budget = WITNESS_BACKFILL_MAX;
  let missesChanged = false;
  const liveKeys = new Set<string>();
  for (const witness of witnesses) {
    const key = `${witness.sessionId}\u0000${witness.sha}`;
    liveKeys.add(key);
    if (recomputedIds.has(witness.sessionId)) continue; // 本趟重算的会话走 witness 直查
    if (!witnessMatchesSha(witness.sha, witness.sha)) continue;
    const landed = landedBySession.get(witness.sessionId) ?? [];
    if (landed.some((sha) => witnessMatchesSha(witness.sha, sha))) continue;
    const lastTried = misses.get(key);
    if (lastTried != null && now - lastTried < WITNESS_RETRY_MS) continue;
    const session = sessionsById.get(witness.sessionId);
    let resolved: SessionCommit | null = null;
    let tried = false;
    for (const repo of session?.repos ?? []) {
      if (repo.role === 'commit' || !repo.root) continue;
      if (checkPaths && !existsSync(join(repo.root, '.git'))) continue;
      if (budget <= 0) break;
      budget -= 1;
      tried = true;
      const meta = showCommitMeta(git, repo.root, witness.sha);
      if (meta) {
        resolved = {
          sessionId: witness.sessionId, repo: repo.url, sha: meta.sha, kind: 'witnessed',
          ts: meta.committedAt, summary: meta.subject, fileOverlap: false,
          pushed: pushedOfSha(git, repo.root, meta.sha), evidence: 'sha',
        };
        break;
      }
    }
    if (resolved) {
      out.push(resolved);
      if (misses.delete(key)) missesChanged = true;
    } else if (tried) {
      misses.set(key, now);
      missesChanged = true;
    }
  }
  // 目击行已不存在的键一并清掉(随 session 级联删除;目击不随消息保留期裁剪,INV-3331)
  for (const key of misses.keys()) {
    if (!liveKeys.has(key)) {
      misses.delete(key);
      missesChanged = true;
    }
  }
  if (missesChanged) store.setMaintenanceState(WITNESS_MISS_STATE_KEY, JSON.stringify(Object.fromEntries(misses)));
  return out;
}

/**
 * 归因 pass:挂在 collectSessionCatalog 末尾。调用方的 since 只决定「本趟重算
 * 哪些 session」(daemon 的 watch / startup 扫描给 30 / 90 天,每 30 分钟的用量
 * 刷新只给 3 天);归因行不随窗口收缩而删——窗口外会话的行是它活跃时算好的,
 * 留着。重算集合内的会话先清后算,幂等可重放;升级后首趟按
 * ATTRIBUTION_HORIZON_MS 回填一次(旧口径清掉的行不会自己回来);窗口外会话的
 * 未落地目击另行补落。
 */
export async function collectSessionCommits(
  store: Store,
  options: { since?: number; until?: number; git?: GitRunner | null; now?: number } = {},
): Promise<number> {
  const git = options.git === undefined ? boundedGitRunner() : options.git;
  if (!git) return 0;
  const now = options.now ?? Date.now();
  const until = options.until ?? now;
  const horizon = until - ATTRIBUTION_HORIZON_MS;
  let since = options.since ?? horizon;
  const firstPass = store.getMaintenanceState(RETENTION_BACKFILL_STATE_KEY) !== 'done';
  if (firstPass) since = Math.min(since, horizon);

  // until 是扫描开始时刻的快照;扫描期间仍在活跃的 session(恰恰是最可能
  // 在提交的)updatedAt 会越过它——按宽限期放行,否则 trailer/witness 每次
  // 都和活跃 session 擦肩而过(实测 declared 反复得而复失的根因)
  const allSessions = store.listSessionRows();
  const sessions = allSessions.filter((session) => (
    session.updatedAt >= since && session.updatedAt < until + SESSION_GRACE_MS
  ));
  const byRepo = new Map<string, { repo: SessionRepo; sessions: SessionRecord[] }>();
  for (const session of sessions) {
    for (const repo of session.repos ?? []) {
      if (repo.role === 'commit' || !repo.root) continue;
      if (options.git === undefined && !existsSync(join(repo.root, '.git'))) continue;
      const group = byRepo.get(repo.url) ?? { repo, sessions: [] };
      if (!group.sessions.some((s) => s.id === session.id)) group.sessions.push(session);
      byRepo.set(repo.url, group);
    }
  }

  // 重算前先清掉本次重算的 session 的旧归因。只清这些:此前还按调用方的 since
  // 清窗口外会话的行,而用量刷新给的 since 只有 3 天,整张表每 30 分钟被清到只剩
  // 3 天内活跃的会话(INV-3297;本机 676 个会话只剩 20 个有行)
  store.deleteSessionCommitsFor(sessions.map((s) => s.id));

  const touchedSessionIds = store.listTouchedSessionIds();
  // transcript 目击(全表量级小,一次读入):session → sha 集合
  const witnessesBySession = new Map<string, Set<string>>();
  for (const w of store.listCommitWitnesses()) {
    const set = witnessesBySession.get(w.sessionId) ?? new Set<string>();
    set.add(w.sha);
    witnessesBySession.set(w.sessionId, set);
  }
  // commit message 目击同样一次读入:session → 消息目击列表(消息通道,INV-3296)。
  // 窗口外的会话不在这里补落:它们的行是活跃时算好的,更早的要靠一次宽窗口刷新
  //(planofplan sessions --refresh --days N)重算
  const messageWitnessesBySession = new Map<string, CommitMessageWitness[]>();
  for (const w of store.listCommitMessageWitnesses()) {
    const list = messageWitnessesBySession.get(w.sessionId) ?? [];
    list.push(w);
    messageWitnessesBySession.set(w.sessionId, list);
  }
  const all: SessionCommit[] = [];
  let processed = 0;
  for (const { repo, sessions: repoSessions } of byRepo.values()) {
    const touchesBySession = new Map<string, Set<string>>();
    for (const row of store.listTouchesUnderRoot(repo.root!)) {
      const rel = relPathOf(row.filePath, repo.root!);
      if (!rel) continue;
      const set = touchesBySession.get(row.sessionId) ?? new Set<string>();
      set.add(rel);
      touchesBySession.set(row.sessionId, set);
    }
    // pushed 标记:每 repo 一次有界调用拿 remote-tracking 已有的 sha 集合
    //(以本地 fetch 状态为准,近似「GitHub 上是否存在」);失败 → null →
    // pushed 全部按未知处理,不拖垮归因
    let remoteShas: Set<string> | null = null;
    try {
      const raw = git([
        '-C', repo.root!,
        'log', '--remotes', '--format=%H',
        `--since=${new Date(since).toISOString()}`,
        '-n', '1000',
      ]);
      remoteShas = new Set(raw.split('\n').map((line) => line.trim()).filter(Boolean));
    } catch {
      remoteShas = null;
    }
    try {
      all.push(...attributeRepoCommits({
        repo, sessions: repoSessions, touchesBySession, touchedSessionIds, remoteShas, witnessesBySession,
        messageWitnessesBySession, git,
      }));
    } catch {
      /* 单 repo 归因失败不拖垮整趟扫描 */
    }
    processed += 1;
    if (processed % REPO_YIELD_BATCH === 0) await yieldEventLoop();
  }

  // 无 touch 数据的 session:candidate 每 session 封顶(跨 repo 全局,ts 近者优先);
  // declared、witnessed 和有文件交集的 candidate 不受限(witnessed 此前被一起封顶,
  // INV-3297)
  const uncapped = all.filter((row) => row.kind !== 'candidate' || touchedSessionIds.has(row.sessionId));
  const cappedBySession = new Map<string, SessionCommit[]>();
  for (const row of all) {
    if (row.kind !== 'candidate' || touchedSessionIds.has(row.sessionId)) continue;
    const list = cappedBySession.get(row.sessionId) ?? [];
    list.push(row);
    cappedBySession.set(row.sessionId, list);
  }
  const capped: SessionCommit[] = [];
  for (const rows of cappedBySession.values()) {
    rows.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
    capped.push(...rows.slice(0, CANDIDATE_PER_SESSION_MAX));
  }
  const rows = [...uncapped, ...capped];
  const sessionsById = new Map(allSessions.map((session) => [session.id, session] as const));
  rows.push(...landOutOfWindowWitnesses(store, git, sessionsById, new Set(sessions.map((s) => s.id)), now, options.git === undefined));
  store.upsertSessionCommits(rows);
  if (firstPass) store.setMaintenanceState(RETENTION_BACKFILL_STATE_KEY, 'done');
  return rows.length;
}
