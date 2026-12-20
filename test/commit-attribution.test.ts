import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  attributeRepoCommits,
  boundedGitRunner,
  collectSessionCommits,
  parseGitLogFiles,
} from '../src/commit-attribution.ts';
import type { GitRunner } from '../src/session-repos.ts';
import { openMemoryDb } from '../src/db.ts';
import { createServer } from '../src/server.ts';
import { DEFAULT_PLANS } from '../src/config.ts';
import type { SessionRecord, SessionRepo } from '../src/types.ts';

const scheduler = {
  refreshPlan: async () => ({ ok: true, slug: 'kimi', windows: [] }),
};

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

/**
 * 按真实 `git log -z --format='%H%x00%cI%x00%aI%x00%s%x00%b%x00' --name-only` 输出拼 raw;
 * 不给 authorIso 时是 INV-3296 之前的四字段格式(存量测试夹具)。
 */
function gitLogRaw(commits: Array<{ sha: string; iso: string; authorIso?: string; subject: string; body?: string; files?: string[] }>): string {
  const fields: string[] = [];
  for (const commit of commits) {
    fields.push(commit.sha, commit.iso);
    if (commit.authorIso != null) fields.push(commit.authorIso);
    fields.push(commit.subject, commit.body ?? '');
    if (commit.files && commit.files.length > 0) {
      fields.push('', `\n${commit.files[0]}`, ...commit.files.slice(1));
    }
  }
  return fields.join('\0') + '\0';
}

function session(partial: Partial<SessionRecord> & Pick<SessionRecord, 'id' | 'nativeId'>): SessionRecord {
  return {
    provider: 'claude',
    cwd: '/repo',
    title: 'demo',
    sourceFile: '/tmp/x.jsonl',
    startedAt: Date.parse('2026-08-20T10:00:00.000Z'),
    updatedAt: Date.parse('2026-08-20T11:00:00.000Z'),
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: null,
    seenAt: Date.now(),
    ...partial,
  };
}

const repo = { url: 'git@example.com:org/repo.git', root: '/repo', name: 'repo' };
const touches = new Map([['claude:s1', new Set(['src/db.ts'])]]);

describe('parseGitLogFiles', () => {
  test('真实输出格式:header 四字段 + 空字段 + \\n 前缀的文件列表', () => {
    const raw = gitLogRaw([
      { sha: SHA_A, iso: '2026-08-20T10:30:00.000Z', subject: 'feat: db layer', body: 'body line\n', files: ['src/db.ts', 'src/types.ts'] },
      { sha: SHA_B, iso: '2026-08-20T10:45:00.000Z', subject: 'fix: no files' },
    ]);
    const commits = parseGitLogFiles(raw);
    expect(commits).toHaveLength(2);
    expect(commits[0]).toMatchObject({ sha: SHA_A, subject: 'feat: db layer', files: ['src/db.ts', 'src/types.ts'] });
    expect(commits[0]?.committedAt).toBe(Date.parse('2026-08-20T10:30:00.000Z'));
    expect(commits[1]?.files).toEqual([]);
    expect(parseGitLogFiles('')).toEqual([]);
  });
});

describe('attributeRepoCommits', () => {
  test('trailer 命中 → declared', () => {
    const s1 = session({ id: 'claude:s1', nativeId: 's1' });
    const git = () => gitLogRaw([
      { sha: SHA_A, iso: '2026-08-20T10:30:00.000Z', subject: 'feat', body: 'x\n\nHarness-Session: claude:s1\n', files: ['src/db.ts'] },
    ]);
    const rows = attributeRepoCommits({ repo, sessions: [s1], touchesBySession: touches, git });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId: 'claude:s1', sha: SHA_A, kind: 'declared', fileOverlap: true });
  });

  test('INV-1428:错误 trailer 不压制其他会话的 witnessed 证据(多档并存)', () => {
    // s1 是真实作者(transcript 目击该 sha);s2 是并行 review 会话,被钩子误盖章
    const s1 = session({ id: 'claude:s1', nativeId: 's1' });
    const s2 = session({ id: 'codex:s2', nativeId: 's2', provider: 'codex' });
    const git = () => gitLogRaw([
      { sha: SHA_A, iso: '2026-08-20T10:30:00.000Z', subject: 'feat', body: 'x\n\nHarness-Session: codex:s2\n', files: ['src/db.ts'] },
    ]);
    const rows = attributeRepoCommits({
      repo, sessions: [s1, s2], touchesBySession: touches,
      witnessesBySession: new Map([['claude:s1', new Set([SHA_A])]]),
      git,
    });
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.sessionId === 'codex:s2')).toMatchObject({ kind: 'declared', sha: SHA_A });
    expect(rows.find((r) => r.sessionId === 'claude:s1')).toMatchObject({ kind: 'witnessed', sha: SHA_A, fileOverlap: true });
  });

  test('INV-1428:同一 session declared+witnessed 并存时只取最高档 declared', () => {
    const s1 = session({ id: 'claude:s1', nativeId: 's1' });
    const git = () => gitLogRaw([
      { sha: SHA_A, iso: '2026-08-20T10:30:00.000Z', subject: 'feat', body: 'Harness-Session: claude:s1\n', files: ['src/db.ts'] },
    ]);
    const rows = attributeRepoCommits({
      repo, sessions: [s1], touchesBySession: touches,
      witnessesBySession: new Map([['claude:s1', new Set([SHA_A])]]),
      git,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId: 'claude:s1', kind: 'declared' });
  });

  test('时间窗内 → candidate;有 touch 数据的 session 必须有文件交集;窗外不关联', () => {
    const s1 = session({ id: 'claude:s1', nativeId: 's1' });
    const git = () => gitLogRaw([
      { sha: SHA_A, iso: '2026-08-20T10:30:00.000Z', subject: 'in window, touched file', files: ['src/db.ts'] },
      { sha: SHA_B, iso: '2026-08-20T10:35:00.000Z', subject: 'in window, other file', files: ['docs/x.md'] },
      { sha: SHA_C, iso: '2026-08-25T10:30:00.000Z', subject: 'out of window', files: ['src/db.ts'] },
    ]);
    // s1 有 touch 数据:无交集的 SHA_B 被砍
    const rows = attributeRepoCommits({
      repo, sessions: [s1], touchesBySession: touches, touchedSessionIds: new Set(['claude:s1']), git,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sha: SHA_A, kind: 'candidate', fileOverlap: true });
    // 无 touch 数据的 session:时间窗内都保留,交集只是标注
    const noTouch = attributeRepoCommits({
      repo,
      sessions: [session({ id: 'codex:s2', nativeId: 's2' })],
      touchesBySession: new Map(),
      touchedSessionIds: new Set(),
      git,
    });
    expect(noTouch.map((r) => r.sha)).toEqual([SHA_A, SHA_B]);
  });

  test('stash subject 不进 candidate;declared 不受影响', () => {
    const s1 = session({ id: 'claude:s1', nativeId: 's1' });
    const git = () => gitLogRaw([
      { sha: SHA_A, iso: '2026-08-20T10:30:00.000Z', subject: 'WIP on main: abc1234 x', files: ['src/db.ts'] },
      { sha: SHA_B, iso: '2026-08-20T10:35:00.000Z', subject: 'On main: stashed', files: ['src/db.ts'] },
      { sha: SHA_C, iso: '2026-08-20T10:40:00.000Z', subject: 'WIP on main: but declared', body: 'Harness-Session: s1\n', files: ['src/db.ts'] },
    ]);
    const rows = attributeRepoCommits({ repo, sessions: [s1], touchesBySession: touches, git });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sha: SHA_C, kind: 'declared' });
  });

  test('git 调用带 --no-merges(merge commit 在 git 层挡掉)', () => {
    const s1 = session({ id: 'claude:s1', nativeId: 's1' });
    let captured: string[] = [];
    const git = (args: string[]) => { captured = args; return ''; };
    attributeRepoCommits({ repo, sessions: [s1], touchesBySession: touches, git });
    expect(captured).toContain('--no-merges');
    expect(captured).toContain('--exclude=refs/stash');
    // --exclude 必须在 --all 之前,否则 stash 排除不生效(实测)
    expect(captured.indexOf('--exclude=refs/stash')).toBeLessThan(captured.indexOf('--all'));
  });

  test('candidate 每 commit 最多挂 5 个 session,文件交集优先', () => {
    const sessions = Array.from({ length: 8 }, (_, i) => session({
      id: `claude:s${i}`,
      nativeId: `s${i}`,
      updatedAt: Date.parse('2026-08-20T11:00:00.000Z') + i,
    }));
    const touchMap = new Map([['claude:s7', new Set(['src/db.ts'])]]);
    const git = () => gitLogRaw([
      { sha: SHA_A, iso: '2026-08-20T10:30:00.000Z', subject: 'x', files: ['src/db.ts'] },
    ]);
    const rows = attributeRepoCommits({ repo, sessions, touchesBySession: touchMap, git });
    expect(rows).toHaveLength(5);
    expect(rows[0]?.sessionId).toBe('claude:s7'); // 有文件交集的排最前
    expect(rows[0]?.fileOverlap).toBe(true);
  });

  test('git 失败 → 空结果,不抛出', () => {
    const git = () => { throw new Error('git killed: timeout'); };
    expect(attributeRepoCommits({
      repo,
      sessions: [session({ id: 'claude:s1', nativeId: 's1' })],
      touchesBySession: touches,
      git,
    })).toEqual([]);
  });

  test('boundedGitRunner 在非 repo 目录抛错(被调用方捕获)', () => {
    const git = boundedGitRunner(2000);
    expect(() => git(['-C', '/tmp', 'log', '-n', '1'])).toThrow();
  });
});

describe('collectSessionCommits', () => {
  function seededStore() {
    const store = openMemoryDb();
    const now = Date.now();
    store.upsertSessions([session({
      id: 'claude:s1', nativeId: 's1', cwd: '/repo', seenAt: now,
    })]);
    const repoRow: SessionRepo = {
      sessionId: 'claude:s1', role: 'work', url: repo.url, root: '/repo', name: 'repo', evidenceKind: 'observed',
    };
    store.replaceSessionRepos('claude:s1', [repoRow]);
    store.upsertSessionTouches([{
      id: 'claude:s1:1:0', sessionId: 'claude:s1', provider: 'claude',
      filePath: '/repo/src/db.ts', toolName: 'Edit', op: 'edit', ts: now - 1000, ordinal: 1,
    }]);
    return store;
  }

  const since = Date.parse('2026-08-20T00:00:00.000Z');
  const until = Date.parse('2026-08-21T00:00:00.000Z');

  test('trailer + candidate 落表,重跑幂等,级联删除', async () => {
    const store = seededStore();
    const git = () => gitLogRaw([
      { sha: SHA_A, iso: '2026-08-20T10:30:00.000Z', subject: 'declared one', body: 'Harness-Session: s1\n', files: ['src/db.ts'] },
      { sha: SHA_B, iso: '2026-08-20T10:40:00.000Z', subject: 'candidate one', files: ['src/db.ts'] },
    ]);
    const n = await collectSessionCommits(store, { since, until, git });
    expect(n).toBe(2);
    const rows = store.listSessionCommits('claude:s1');
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.sha === SHA_A)?.kind).toBe('declared');
    expect(rows.find((r) => r.sha === SHA_B)).toMatchObject({ kind: 'candidate', fileOverlap: true });
    // 反查
    expect(store.sessionsForCommit(SHA_A).map((r) => r.sessionId)).toEqual(['claude:s1']);
    expect(store.sessionsForCommit(SHA_A.slice(0, 8))).toHaveLength(1);
    // 重跑:先清后算,不重复
    const again = await collectSessionCommits(store, { since, until, git });
    expect(again).toBe(2);
    expect(store.listSessionCommits('claude:s1')).toHaveLength(2);
    // 级联
    store.deleteSession('claude:s1');
    expect(store.listSessionCommits('claude:s1')).toHaveLength(0);
  });

  test('git 抛错时跳过该 repo,返回 0', async () => {
    const store = seededStore();
    const git = () => { throw new Error('timeout'); };
    expect(await collectSessionCommits(store, { since, until, git })).toBe(0);
    expect(store.listSessionCommits()).toHaveLength(0);
  });

  test('pushed 标记:remote sha 命中/未命中', async () => {
    const store = seededStore();
    const git = (args: string[]) => {
      if (args.includes('--remotes')) return `${SHA_A}\n`; // 远端只有 SHA_A
      return gitLogRaw([
        { sha: SHA_A, iso: '2026-08-20T10:30:00.000Z', subject: 'pushed one', files: ['src/db.ts'] },
        { sha: SHA_B, iso: '2026-08-20T10:40:00.000Z', subject: 'local only', files: ['src/db.ts'] },
      ]);
    };
    await collectSessionCommits(store, { since, until, git });
    const rows = store.listSessionCommits('claude:s1');
    expect(rows.find((r) => r.sha === SHA_A)?.pushed).toBe(true);
    expect(rows.find((r) => r.sha === SHA_B)?.pushed).toBe(false);
  });

  test('远端查询失败:pushed 按未知落库(读出为 true,维持渲染链接的旧行为)', async () => {
    const store = seededStore();
    const git = (args: string[]) => {
      if (args.includes('--remotes')) throw new Error('no remote configured');
      return gitLogRaw([
        { sha: SHA_A, iso: '2026-08-20T10:30:00.000Z', subject: 'x', files: ['src/db.ts'] },
      ]);
    };
    await collectSessionCommits(store, { since, until, git });
    expect(store.listSessionCommits('claude:s1')[0]?.pushed).toBe(true);
  });

  test('git: null 整环关闭', async () => {
    const store = seededStore();
    expect(await collectSessionCommits(store, { since, until, git: null })).toBe(0);
  });

  test('无 touch 数据的 session:candidate 封顶 100 条,ts 近者优先', async () => {
    const store = openMemoryDb();
    const now = Date.now();
    // 不带 touch 数据的 session(seededStore 有 touch,这里刻意不种)
    store.upsertSessions([session({ id: 'codex:s2', nativeId: 's2', provider: 'codex', seenAt: now })]);
    store.replaceSessionRepos('codex:s2', [{
      sessionId: 'codex:s2', role: 'work', url: repo.url, root: '/repo', name: 'repo', evidenceKind: 'observed',
    }]);
    const commits = Array.from({ length: 150 }, (_, i) => ({
      sha: String(i).padStart(40, '0'),
      iso: new Date(Date.parse('2026-08-20T10:00:00.000Z') + i * 30_000).toISOString(),
      subject: `commit ${i}`,
      files: ['src/x.ts'],
    }));
    const git = () => gitLogRaw(commits);
    const n = await collectSessionCommits(store, { since, until, git });
    expect(n).toBe(100);
    const rows = store.listSessionCommits('codex:s2');
    expect(rows).toHaveLength(100);
    // ts 近者优先:窗内共 141 条(i=0..140,窗口到 11:10),最早的 commit 0 被顶掉,
    // 窗内最新的 commit 140 保留(141+ 在窗口外,本来就不会进)
    expect(rows.some((r) => r.sha === String(0).padStart(40, '0'))).toBe(false);
    expect(rows.some((r) => r.sha === String(140).padStart(40, '0'))).toBe(true);
  });
});

describe('INV-3297:归因行的保留不随调用方窗口收缩', () => {
  const DAY = 86_400_000;
  const until = Date.parse('2026-09-20T12:00:00.000Z');
  const RETENTION_STATE_KEY = 'commit_attribution.retention_v1';
  const OLD_SHA = 'd'.repeat(40);
  const NEW_SHA = 'e'.repeat(40);

  function seed(store: ReturnType<typeof openMemoryDb>, id: string, updatedAt: number): void {
    store.upsertSessions([session({ id, nativeId: id, cwd: '/repo', startedAt: updatedAt - 3_600_000, updatedAt, seenAt: until })]);
    store.replaceSessionRepos(id, [{
      sessionId: id, role: 'work', url: repo.url, root: '/repo', name: 'repo', evidenceKind: 'observed',
    }]);
  }
  const commitAt = (sha: string, iso: string) => ({ sha, iso, subject: `subject ${sha[0]}`, files: ['src/x.ts'] });

  test('窄窗口 pass 只重算窗口内的会话,窗口外会话已有的行保留', async () => {
    const store = openMemoryDb();
    seed(store, 'claude:old', until - 10 * DAY);
    seed(store, 'claude:new', until - 2 * DAY);
    // 宽窗口一趟(哨兵已写),旧行是会话活跃时算好的
    await collectSessionCommits(store, { since: until - 30 * DAY, until, now: until, git: () => gitLogRaw([commitAt(OLD_SHA, new Date(until - 10 * DAY).toISOString())]) });
    expect(store.getMaintenanceState(RETENTION_STATE_KEY)).toBe('done');
    expect(store.listSessionCommits('claude:old').map((r) => r.sha)).toEqual([OLD_SHA]);
    // usage 周期刷新的口径:3 天窗口
    await collectSessionCommits(store, { since: until - 3 * DAY, until, now: until, git: () => gitLogRaw([commitAt(NEW_SHA, new Date(until - 2 * DAY).toISOString())]) });
    expect(store.listSessionCommits('claude:old').map((r) => r.sha)).toEqual([OLD_SHA]);
    expect(store.listSessionCommits('claude:new').map((r) => r.sha)).toEqual([NEW_SHA]);
  });

  test('升级后首趟按 30 天地平线回填一次,之后回到增量', async () => {
    const store = openMemoryDb();
    seed(store, 'claude:old', until - 10 * DAY);
    seed(store, 'claude:new', until - 2 * DAY);
    const git = () => gitLogRaw([
      commitAt(OLD_SHA, new Date(until - 10 * DAY).toISOString()),
      commitAt(NEW_SHA, new Date(until - 2 * DAY).toISOString()),
    ]);
    // 调用方只给 3 天窗口:哨兵未写,这一趟仍按 30 天地平线算
    await collectSessionCommits(store, { since: until - 3 * DAY, until, now: until, git });
    expect(store.getMaintenanceState(RETENTION_STATE_KEY)).toBe('done');
    expect(store.listSessionCommits('claude:old').map((r) => r.sha)).toEqual([OLD_SHA]);
    // 回填只有一次:之后窗口外会话不再被重算
    store.deleteSessionCommitsFor(['claude:old']);
    await collectSessionCommits(store, { since: until - 3 * DAY, until, now: until, git });
    expect(store.listSessionCommits('claude:old')).toHaveLength(0);
  });

  test('窗口外会话的未落地目击:有界 git show 补落为 witnessed,落地后不再查', async () => {
    const store = openMemoryDb();
    // 40 天前更新:连 30 天地平线都在它身后
    seed(store, 'claude:old', until - 40 * DAY);
    const full = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    store.upsertSessionCommitWitnesses([{ sessionId: 'claude:old', sha: full.slice(0, 12), ts: until - 40 * DAY }]);
    let showCalls = 0;
    let containsCalls = 0;
    const git = (args: string[]): string => {
      if (args.includes('show')) {
        showCalls += 1;
        return `${full}\n${new Date(until - 40 * DAY).toISOString()}\nfeat: witnessed long ago`;
      }
      if (args.includes('--contains')) {
        containsCalls += 1;
        return 'origin/main\n';
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    };
    const n = await collectSessionCommits(store, { since: until - 3 * DAY, until, now: until, git });
    expect(n).toBe(1);
    expect(store.listSessionCommits('claude:old')[0]).toMatchObject({
      sessionId: 'claude:old', repo: repo.url, sha: full, kind: 'witnessed',
      ts: until - 40 * DAY, summary: 'feat: witnessed long ago', pushed: true,
    });
    expect(showCalls).toBe(1);
    expect(containsCalls).toBe(1);
    // 下一趟:已落地,不再发起 git 调用
    await collectSessionCommits(store, { since: until - 3 * DAY, until: until + DAY, now: until + DAY, git });
    expect(showCalls).toBe(1);
    expect(containsCalls).toBe(1);
  });

  test('解析不到的目击进负缓存:7 天内不再发起 git 调用,过期后重试', async () => {
    const store = openMemoryDb();
    seed(store, 'claude:old', until - 40 * DAY);
    store.upsertSessionCommitWitnesses([{ sessionId: 'claude:old', sha: '1234567890ab', ts: until - 40 * DAY }]);
    let showCalls = 0;
    const git = (): string => {
      showCalls += 1;
      throw new Error('fatal: bad object 1234567890ab');
    };
    expect(await collectSessionCommits(store, { since: until - 3 * DAY, until, now: until, git })).toBe(0);
    expect(showCalls).toBe(1);
    // 第 6 天:仍不重试
    await collectSessionCommits(store, { since: until - 3 * DAY + 6 * DAY, until: until + 6 * DAY, now: until + 6 * DAY, git });
    expect(showCalls).toBe(1);
    // 第 8 天:重试一次
    await collectSessionCommits(store, { since: until - 3 * DAY + 8 * DAY, until: until + 8 * DAY, now: until + 8 * DAY, git });
    expect(showCalls).toBe(2);
  });

  test('窗口外会话已有的 declared 行不被补落的 witnessed 覆盖;candidate 行则升到 witnessed', async () => {
    const store = openMemoryDb();
    seed(store, 'claude:old', until - 40 * DAY);
    const declaredSha = 'abcde000abcde000abcde000abcde000abcde000';
    const candidateSha = 'abcde111abcde111abcde111abcde111abcde111';
    store.upsertSessionCommits([
      { sessionId: 'claude:old', repo: repo.url, sha: declaredSha, kind: 'declared', ts: until - 41 * DAY, summary: 'declared long ago', fileOverlap: false },
      { sessionId: 'claude:old', repo: repo.url, sha: candidateSha, kind: 'candidate', ts: until - 41 * DAY, summary: 'candidate long ago', fileOverlap: true },
    ]);
    store.upsertSessionCommitWitnesses([
      { sessionId: 'claude:old', sha: declaredSha.slice(0, 8), ts: until - 40 * DAY },
      { sessionId: 'claude:old', sha: candidateSha.slice(0, 8), ts: until - 40 * DAY },
    ]);
    const git = (args: string[]): string => {
      if (args.includes('show')) {
        const full = args.at(-1)!.startsWith('abcde111') ? candidateSha : declaredSha;
        return `${full}\n${new Date(until - 41 * DAY).toISOString()}\nsubject`;
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    };
    await collectSessionCommits(store, { since: until - 3 * DAY, until, now: until, git });
    const rows = store.listSessionCommits('claude:old');
    expect(rows.find((r) => r.sha === declaredSha)?.kind).toBe('declared'); // 更高档的声明:视为已落地,不查也不覆盖
    expect(rows.find((r) => r.sha === candidateSha)?.kind).toBe('witnessed');
  });

  test('本趟重算的会话仍走 attributeRepoCommits 的 witness 直查(不重复补落)', async () => {
    const store = openMemoryDb();
    seed(store, 'claude:live', until - DAY);
    const full = 'cafebabecafebabecafebabecafebabecafebabe';
    store.upsertSessionCommitWitnesses([{ sessionId: 'claude:live', sha: full.slice(0, 8), ts: until - DAY }]);
    let showCalls = 0;
    const git = (args: string[]): string => {
      if (args.includes('show')) {
        showCalls += 1;
        return `${full}\n${new Date(until - DAY).toISOString()}\nfeat: in window`;
      }
      if (args.includes('log')) return ''; // log 没给出这条 commit,靠直查落地
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    };
    const n = await collectSessionCommits(store, { since: until - 3 * DAY, until, now: until, git });
    expect(n).toBe(1);
    expect(store.listSessionCommits('claude:live')[0]).toMatchObject({ sha: full, kind: 'witnessed' });
    expect(showCalls).toBe(1);
  });

  test('witnessed 行与 declared 一样不受 candidate 封顶', async () => {
    const store = openMemoryDb();
    const updatedAt = Date.parse('2026-08-20T11:00:00.000Z');
    store.upsertSessions([session({ id: 'codex:s2', nativeId: 's2', provider: 'codex', seenAt: until })]);
    store.replaceSessionRepos('codex:s2', [{
      sessionId: 'codex:s2', role: 'work', url: repo.url, root: '/repo', name: 'repo', evidenceKind: 'observed',
    }]);
    const commits = Array.from({ length: 120 }, (_, i) => commitAt(
      (i + 1).toString(16).padStart(40, '0'),
      new Date(Date.parse('2026-08-20T10:00:00.000Z') + i * 30_000).toISOString(),
    ));
    store.upsertSessionCommitWitnesses(commits.map((c, i) => ({ sessionId: 'codex:s2', sha: c.sha.slice(0, 8), ts: updatedAt + i })));
    const git = (args: string[]): string => {
      if (args.includes('--remotes')) throw new Error('no remote');
      return gitLogRaw(commits);
    };
    const n = await collectSessionCommits(store, { since: Date.parse('2026-08-20T00:00:00.000Z'), until: Date.parse('2026-08-21T00:00:00.000Z'), now: until, git });
    expect(n).toBe(120);
    expect(store.listSessionCommits('codex:s2').every((r) => r.kind === 'witnessed')).toBe(true);
  });
});

describe('INV-3296:commit message 目击的消息通道', () => {
  const T = Date.parse('2026-09-20T12:00:00.000Z'); // 命令时刻
  const MIN = 60_000;
  const iso = (at: number) => new Date(at).toISOString();
  const SHA_F = 'f'.repeat(40);
  const SHA_9 = '9'.repeat(40);
  const SHA_8 = '8'.repeat(40);
  const SUBJECT = 'feat: quiet commit';

  const active = (id: string, provider = 'claude', updatedAt = T + 30 * MIN) => session({
    id, nativeId: id, provider, startedAt: T - 30 * MIN, updatedAt,
  });
  const witness = (sessionId: string, subject: string, body = '', ts = T) => ({ sessionId, subject, body, ts });
  const messageMap = (entries: Array<[string, Array<ReturnType<typeof witness>>]>) => new Map(entries);

  test('parseGitLogFiles:五字段格式带作者时间;四字段(存量夹具)作者时间为 null', () => {
    const five = parseGitLogFiles(gitLogRaw([
      { sha: SHA_F, iso: iso(T + 20_000), authorIso: iso(T + 10_000), subject: SUBJECT, body: 'body', files: ['src/db.ts'] },
    ]));
    expect(five[0]).toMatchObject({ sha: SHA_F, subject: SUBJECT, body: 'body', committedAt: T + 20_000, authoredAt: T + 10_000 });
    expect(five[0]?.files).toEqual(['src/db.ts']);
    const four = parseGitLogFiles(gitLogRaw([{ sha: SHA_F, iso: iso(T), subject: SUBJECT, files: ['src/db.ts'] }]));
    expect(four[0]).toMatchObject({ sha: SHA_F, subject: SUBJECT, committedAt: T, authoredAt: null });
    expect(four[0]?.files).toEqual(['src/db.ts']);
    // subject 恰好像日期:四字段格式不会被误判成带作者时间
    expect(parseGitLogFiles(gitLogRaw([{ sha: SHA_F, iso: iso(T), subject: '2026-09-20' }]))[0])
      .toMatchObject({ subject: '2026-09-20', authoredAt: null });
  });

  test('消息相同 + 时间窗内 + 窗内唯一 → witnessed,evidence=message(没有 sha 目击也能落)', () => {
    const git = () => gitLogRaw([{ sha: SHA_F, iso: iso(T + 20_000), subject: SUBJECT, files: ['src/db.ts'] }]);
    const rows = attributeRepoCommits({
      repo, sessions: [active('claude:s1')], touchesBySession: touches,
      messageWitnessesBySession: messageMap([['claude:s1', [witness('claude:s1', SUBJECT)]]]),
      git,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId: 'claude:s1', sha: SHA_F, kind: 'witnessed', evidence: 'message', fileOverlap: true, summary: SUBJECT });
    // 不给消息目击:同一条 commit 只是 candidate
    const plain = attributeRepoCommits({ repo, sessions: [active('claude:s1')], touchesBySession: touches, git });
    expect(plain[0]?.kind).toBe('candidate');
    expect(plain[0]?.evidence).toBeUndefined();
  });

  test('窗内同消息多个 commit → 歧义,不落(退回 candidate);同消息的另一条在窗外则不算歧义', () => {
    const two = (secondIso: string) => () => gitLogRaw([
      { sha: SHA_F, iso: iso(T + 20_000), subject: SUBJECT, files: ['src/db.ts'] },
      { sha: SHA_9, iso: secondIso, subject: SUBJECT, files: ['src/db.ts'] },
    ]);
    const map = messageMap([['claude:s1', [witness('claude:s1', SUBJECT)]]]);
    const ambiguous = attributeRepoCommits({ repo, sessions: [active('claude:s1')], touchesBySession: touches, messageWitnessesBySession: map, git: two(iso(T + 40_000)) });
    expect(ambiguous.map((r) => [r.sha, r.kind]).sort()).toEqual([[SHA_9, 'candidate'], [SHA_F, 'candidate']]);
    // 会话一直活跃到 3 小时后,第二条同消息 commit 落在会话窗内、却在目击的 [−5min, +60min] 之外
    const unique = attributeRepoCommits({
      repo, sessions: [active('claude:s1', 'claude', T + 3 * 60 * MIN)], touchesBySession: touches,
      messageWitnessesBySession: map, git: two(iso(T + 150 * MIN)),
    });
    // 消息目击在定点查询里落,排在主 log 的行之后
    expect(unique.map((r) => [r.sha, r.kind]).sort()).toEqual([[SHA_9, 'candidate'], [SHA_F, 'witnessed']]);
    expect(unique.find((r) => r.sha === SHA_F)?.evidence).toBe('message');
  });

  test('不同会话相同消息 → 各自落 witnessed,互不压制', () => {
    const git = () => gitLogRaw([{ sha: SHA_F, iso: iso(T + 20_000), subject: SUBJECT, files: ['src/db.ts'] }]);
    const rows = attributeRepoCommits({
      repo, sessions: [active('claude:s1'), active('codex:s2', 'codex')], touchesBySession: touches,
      messageWitnessesBySession: messageMap([
        ['claude:s1', [witness('claude:s1', SUBJECT)]],
        ['codex:s2', [witness('codex:s2', SUBJECT, '', T + 30_000)]],
      ]),
      git,
    });
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.sessionId === 'claude:s1')).toMatchObject({ kind: 'witnessed', evidence: 'message' });
    expect(rows.find((r) => r.sessionId === 'codex:s2')).toMatchObject({ kind: 'witnessed', evidence: 'message' });
  });

  test('主 log 的 -n 上限之外(繁忙 repo 里更早)的 commit:按 subject 定点查询照样对上', () => {
    const calls: string[][] = [];
    const found = () => gitLogRaw([{ sha: SHA_F, iso: iso(T + 20_000), subject: SUBJECT, files: ['src/db.ts'] }]);
    const git = (args: string[]) => {
      calls.push(args);
      // 主 log 被更新的 300 条 commit 挤满,里面没有这条;定点查询只取消息含该 subject 的 commit
      if (args.includes('--fixed-strings') || args.includes('--no-walk=unsorted')) return found();
      return gitLogRaw([]);
    };
    const options = {
      repo, sessions: [active('claude:s1')], touchesBySession: touches,
      messageWitnessesBySession: messageMap([['claude:s1', [witness('claude:s1', SUBJECT)]]]),
    };
    const rows = attributeRepoCommits({ ...options, git });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId: 'claude:s1', sha: SHA_F, kind: 'witnessed', evidence: 'message', fileOverlap: true });
    // 第一步:固定字符串的 subject 定点查询。subject 原样(只去首尾空白——git 的 %s 不改写命令里的
    // 消息,正则版在大 repo 上会超时),范围是目击的时间窗 [−5min, +60min],带条数上限(输出有界)
    const lookup = calls.find((args) => args.includes('--fixed-strings'))!;
    expect(lookup.filter((arg) => arg.startsWith('--grep='))).toEqual([`--grep=${SUBJECT}`]);
    expect(lookup.find((arg) => arg.startsWith('--until='))).toBe(`--until=${iso(T + 60 * MIN)}`);
    expect(lookup[lookup.indexOf('-n') + 1]).toMatch(/^\d+$/);
    calls.length = 0;
    attributeRepoCommits({
      ...options,
      messageWitnessesBySession: messageMap([['claude:s1', [witness('claude:s1', `  ${SUBJECT}  `), witness('claude:s1', '   ')]]]),
      git,
    });
    expect(calls.find((args) => args.includes('--fixed-strings'))!.filter((arg) => arg.startsWith('--grep=')))
      .toEqual([`--grep=${SUBJECT}`]);
    // 第二步:只对命中的 sha 取正文与改动文件(带正文的目击要比对正文,fileOverlap 要文件列表)
    calls.length = 0;
    attributeRepoCommits({ ...options, git });
    const details = calls.find((args) => args.includes('--no-walk=unsorted'))!;
    expect(details.at(-1)).toBe(SHA_F);
    expect(details).not.toContain('--all');
    // 哪一步失败 / 超时:这一趟只是不落消息目击,不抛错
    for (const broken of ['--fixed-strings', '--no-walk=unsorted']) {
      const failing = (args: string[]) => {
        if (args.includes(broken)) throw new Error('spawnSync git ETIMEDOUT');
        return args.some((arg) => arg === '--fixed-strings' || arg === '--no-walk=unsorted') ? found() : gitLogRaw([]);
      };
      expect(attributeRepoCommits({ ...options, git: failing })).toEqual([]);
    }
  });

  describe('定点查询的参数要真实 git 认(假 git runner 不校验参数,挡不住写错的选项)', () => {
    const SPECIAL = [
      'feat: quiet commit',
      'fix(a+b)? [x]  two  spaces',
      '中文 标题.*',
      '-leading-dash --upgrade {1,2} |pipe| ^caret$ C:\\path',
    ];

    /** 用 fast-import 一次建出全部 commit:提交时间精确可控,不依赖当前时间,也不用逐条 spawn。 */
    function realRepo(commits: Array<{ subject: string; at: number }>): { root: string; shas: Map<string, string> } {
      const root = mkdtempSync(join(tmpdir(), 'pop-inv3296-'));
      expect(spawnSync('git', ['-C', root, 'init', '-q']).status).toBe(0);
      const stream: string[] = [];
      commits.forEach((commit, index) => {
        const message = `${commit.subject}\n`;
        const stamp = `${Math.floor(commit.at / 1000)} +0000`;
        const blob = index * 2 + 1;
        const mark = index * 2 + 2;
        stream.push(
          'blob', `mark :${blob}`, `data ${String(index).length + 1}`, String(index),
          'commit refs/heads/main', `mark :${mark}`,
          `author Test <t@example.com> ${stamp}`, `committer Test <t@example.com> ${stamp}`,
          `data ${Buffer.byteLength(message)}`, message,
        );
        if (index > 0) stream.push(`from :${mark - 2}`);
        stream.push(`M 100644 :${blob} file.txt`);
      });
      // 每个 data 的正文都以换行结尾,命令之间不留空行(fast-import 把空行当成非法命令)
      const imported = spawnSync('git', ['-C', root, 'fast-import', '--quiet'], { input: stream.join('\n'), encoding: 'utf8' });
      expect(imported.stderr).toBe('');
      expect(imported.status).toBe(0);
      const listed = spawnSync('git', ['-C', root, 'log', '--format=%H %s'], { encoding: 'utf8' });
      const shas = new Map<string, string>();
      for (const line of listed.stdout.split('\n')) {
        if (line) shas.set(line.slice(41), line.slice(0, 40));
      }
      return { root, shas };
    }

    test('主 log 的 -n 上限之外的 commit:定点查询在真仓库里对得上,特殊字符的 subject 也对得上', () => {
      // 目标 commit 最早;之后 304 条更新的 commit 把主 log(-n 300)挤满,它只能靠定点查询落
      const T = Date.parse('2026-09-20T12:00:00.000Z');
      const commits = [
        ...SPECIAL.map((subject, i) => ({ subject, at: T + 20_000 + i * 1_000 })),
        ...Array.from({ length: 304 }, (_, i) => ({ subject: `noise ${i}`, at: T + 60_000 + i * 5_000 })),
      ];
      const { root, shas } = realRepo(commits);
      try {
        const bounded = boundedGitRunner();
        let mainLogHadTarget = false;
        const git: GitRunner = (args) => {
          const out = bounded(args);
          if (args.includes('--all') && !args.includes('--fixed-strings')) {
            mainLogHadTarget ||= SPECIAL.some((subject) => out.includes(shas.get(subject)!));
          }
          return out;
        };
        const rows = attributeRepoCommits({
          repo: { url: 'git@example.com:org/real.git', root, name: 'real' },
          sessions: [session({ id: 'claude:s1', nativeId: 's1', startedAt: T - 30 * 60_000, updatedAt: T + 30 * 60_000 })],
          touchesBySession: new Map(),
          messageWitnessesBySession: new Map([
            ['claude:s1', SPECIAL.map((subject) => ({ sessionId: 'claude:s1', subject, body: '', ts: T }))],
          ]),
          git,
        });
        // 前提成立:主 log 里确实没有目标 commit
        expect(mainLogHadTarget).toBe(false);
        expect(shas.size).toBe(commits.length);
        for (const subject of SPECIAL) {
          expect(rows.find((row) => row.sha === shas.get(subject))).toMatchObject({
            sessionId: 'claude:s1', kind: 'witnessed', evidence: 'message', summary: subject,
          });
        }
        // 主 log 里的 300 条照常是 candidate
        expect(rows.filter((row) => row.kind === 'candidate')).toHaveLength(300);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  test('目击带正文时比对正文前缀;subject 规范化后比对', () => {
    const git = () => gitLogRaw([{
      sha: SHA_F, iso: iso(T + 20_000), subject: 'feat:  spaced   subject',
      body: 'line one\nline two\n\nSigned-off-by: someone\n', files: ['src/db.ts'],
    }]);
    const hit = (w: ReturnType<typeof witness>) => attributeRepoCommits({
      repo, sessions: [active('claude:s1')], touchesBySession: touches,
      messageWitnessesBySession: messageMap([['claude:s1', [w]]]), git,
    })[0];
    // subject 空白折叠后相等;正文是 commit 正文的前缀(hook 追加的 trailer 不影响)
    expect(hit(witness('claude:s1', 'feat: spaced subject', 'line one\nline two'))).toMatchObject({ kind: 'witnessed', evidence: 'message' });
    // 只知道 subject、不知道正文:不比正文
    expect(hit(witness('claude:s1', 'feat: spaced subject'))).toMatchObject({ kind: 'witnessed' });
    // 正文对不上 / subject 不同:不落
    expect(hit(witness('claude:s1', 'feat: spaced subject', 'line one\nline THREE'))).toMatchObject({ kind: 'candidate' });
    expect(hit(witness('claude:s1', 'feat: other subject', 'line one'))).toMatchObject({ kind: 'candidate' });
  });

  test('时间窗 [命令时刻 −5min, +60min]:作者时间或提交时间任一落在窗内即可', () => {
    const run = (authorIso: string, commitIso: string) => attributeRepoCommits({
      repo, sessions: [active('claude:s1', 'claude', T + 90 * MIN)], touchesBySession: touches,
      messageWitnessesBySession: messageMap([['claude:s1', [witness('claude:s1', SUBJECT)]]]),
      git: () => gitLogRaw([{ sha: SHA_F, iso: commitIso, authorIso, subject: SUBJECT, files: ['src/db.ts'] }]),
    })[0]?.kind;
    expect(run(iso(T + 20_000), iso(T + 20_000))).toBe('witnessed'); // 常规:提交紧跟命令
    expect(run(iso(T + 59 * MIN), iso(T + 59 * MIN))).toBe('witnessed'); // 长 hook
    expect(run(iso(T - 4 * MIN), iso(T + 30 * MIN))).toBe('witnessed'); // rebase / amend 保留的作者时间
    expect(run(iso(T - 6 * MIN), iso(T - 6 * MIN))).toBe('candidate'); // 早于窗口
    expect(run(iso(T + 61 * MIN), iso(T + 61 * MIN))).toBe('candidate'); // 晚于窗口
  });

  test('证据档位不变:trailer > sha 目击 > 消息目击;同一会话只取最高档,其它会话的多档并存', () => {
    const git = () => gitLogRaw([{
      sha: SHA_F, iso: iso(T + 20_000), subject: SUBJECT, body: 'x\n\nHarness-Session: claude:s1\n', files: ['src/db.ts'],
    }]);
    const options = {
      repo, touchesBySession: touches, git,
      witnessesBySession: new Map([['codex:s2', new Set([SHA_F.slice(0, 10)])]]),
      messageWitnessesBySession: messageMap([
        ['claude:s1', [witness('claude:s1', SUBJECT)]],
        ['codex:s2', [witness('codex:s2', SUBJECT)]],
        ['codex:s3', [witness('codex:s3', SUBJECT)]],
      ]),
    } as const;
    // s1: trailer + 消息 → declared/trailer;s2: sha + 消息 → witnessed/sha;s3: 只有消息 → witnessed/message
    const rows = attributeRepoCommits({ ...options, sessions: [active('claude:s1'), active('codex:s2', 'codex'), active('codex:s3', 'codex')] });
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.sessionId === 'claude:s1')).toMatchObject({ kind: 'declared', evidence: 'trailer' });
    expect(rows.find((r) => r.sessionId === 'codex:s2')).toMatchObject({ kind: 'witnessed', evidence: 'sha' });
    expect(rows.find((r) => r.sessionId === 'codex:s3')).toMatchObject({ kind: 'witnessed', evidence: 'message' });
    // 没有任何证据的旁观会话,不因这条已被认领的 commit 拿到 candidate
    const withBystander = attributeRepoCommits({
      ...options, sessions: [active('claude:s1'), active('codex:s2', 'codex'), active('codex:s3', 'codex'), active('codex:s4', 'codex')],
    });
    expect(withBystander).toHaveLength(3);
    expect(withBystander.some((r) => r.sessionId === 'codex:s4')).toBe(false);
  });

  test('collectSessionCommits:消息目击落表为 witnessed + message,重跑幂等,随 session 级联删除', async () => {
    const store = openMemoryDb();
    store.upsertSessions([active('claude:s1')]);
    store.replaceSessionRepos('claude:s1', [{
      sessionId: 'claude:s1', role: 'work', url: repo.url, root: '/repo', name: 'repo', evidenceKind: 'observed',
    }]);
    store.upsertSessionCommitMessageWitnesses([
      witness('claude:s1', SUBJECT), witness('claude:s1', 'chore: ambiguous'), witness('claude:s1', 'never committed'),
    ]);
    const git = () => gitLogRaw([
      { sha: SHA_F, iso: iso(T + 20_000), subject: SUBJECT, files: ['src/db.ts'] },
      { sha: SHA_9, iso: iso(T + 30_000), subject: 'chore: ambiguous', files: ['a.ts'] },
      { sha: SHA_8, iso: iso(T + 50_000), subject: 'chore: ambiguous', files: ['b.ts'] },
    ]);
    const pass = { since: T - 60 * MIN, until: T + 60 * MIN, now: T + 60 * MIN, git };
    await collectSessionCommits(store, pass);
    const rows = store.listSessionCommits('claude:s1');
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.sha === SHA_F)).toMatchObject({ kind: 'witnessed', evidence: 'message' });
    // 同消息两条都在窗内:歧义,留在 candidate
    expect(rows.filter((r) => r.kind === 'candidate').map((r) => r.sha).sort()).toEqual([SHA_8, SHA_9].sort());
    expect(rows.every((r) => r.kind !== 'witnessed' || r.evidence === 'message')).toBe(true);
    await collectSessionCommits(store, pass);
    expect(store.listSessionCommits('claude:s1')).toHaveLength(3);
    // 升级前落的行没有 evidence 列值:读出时按 kind 推(declared→trailer,witnessed→sha)
    store.db.exec(`INSERT INTO session_commits (session_id, repo, sha, kind, ts, summary) VALUES
      ('claude:old', '${repo.url}', '${SHA_9}', 'declared', ${T}, 'old declared'),
      ('claude:old', '${repo.url}', '${SHA_8}', 'witnessed', ${T}, 'old witnessed')`);
    expect(store.listSessionCommits('claude:old').map((r) => [r.kind, r.evidence] as const).sort()).toEqual([
      ['declared', 'trailer'], ['witnessed', 'sha'],
    ]);
    store.deleteSession('claude:s1');
    expect(store.listCommitMessageWitnesses()).toHaveLength(0);
    expect(store.listSessionCommits('claude:s1')).toHaveLength(0);
  });
});

describe('commit endpoints', () => {
  test('GET commits / sha 反查', async () => {
    const store = openMemoryDb();
    for (const plan of DEFAULT_PLANS) store.syncPlan(plan);
    const now = Date.now();
    store.upsertSessions([session({ id: 'claude:s1', nativeId: 's1', seenAt: now })]);
    store.upsertSessionCommits([{
      sessionId: 'claude:s1', repo: repo.url, sha: SHA_A, kind: 'declared',
      ts: now - 1000, summary: 'feat: x', fileOverlap: true,
    }]);
    const server = createServer(store, scheduler as never, { port: 9291, plans: DEFAULT_PLANS });

    const bySession = await server.request('http://localhost/api/sessions/claude/s1/commits');
    expect(bySession.status).toBe(200);
    const body = await bySession.json() as { commits: Array<{ sha: string; kind: string; fileOverlap: boolean }> };
    expect(body.commits).toHaveLength(1);
    expect(body.commits[0]).toMatchObject({ sha: SHA_A, kind: 'declared', fileOverlap: true });

    const bySha = await server.request(`http://localhost/api/commits/${SHA_A.slice(0, 8)}/sessions`);
    const shaBody = await bySha.json() as { sessions: Array<{ sessionId: string; title: string }> };
    expect(shaBody.sessions).toHaveLength(1);
    expect(shaBody.sessions[0]).toMatchObject({ sessionId: 'claude:s1', title: 'demo' });

    const unknown = await server.request('http://localhost/api/sessions/claude/nope/commits');
    expect(unknown.status).toBe(404);
  });
});
