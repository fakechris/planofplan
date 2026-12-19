import { describe, expect, test } from 'bun:test';
import {
  attributeRepoCommits,
  boundedGitRunner,
  collectSessionCommits,
  parseGitLogFiles,
} from '../src/commit-attribution.ts';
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

/** 按真实 `git log -z --format='%H%x00%cI%x00%s%x00%b%x00' --name-only` 输出拼 raw。 */
function gitLogRaw(commits: Array<{ sha: string; iso: string; subject: string; body?: string; files?: string[] }>): string {
  const fields: string[] = [];
  for (const commit of commits) {
    fields.push(commit.sha, commit.iso, commit.subject, commit.body ?? '');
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
