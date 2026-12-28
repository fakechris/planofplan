import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  AGENT_MEMORY_NOTICE,
  claudeProjectCwds,
  defaultAgentMemoryRoots,
  discoverAgentMemories,
  indexAgentMemories,
  listVisibleAgentMemories,
  memoryCitesFromRecord,
  memoryProvenance,
  parseClaudeMemory,
  parseCodexMemory,
  parseFrontmatter,
  parseMemoryCitations,
  relatedMemoriesForSession,
  searchAgentMemories,
} from '../src/agent-memory.ts';
import { openMemoryDb } from '../src/db.ts';
import { buildHandoffPackage } from '../src/handoff.ts';
import { importMemoryAsCandidate, runKnowledgeImport } from '../src/knowledge-import.ts';
import { MESSAGE_PARSER_VERSION } from '../src/transcript.ts';
import { collectSessionCatalog } from '../src/sessions.ts';
import { handleMcpBody } from '../src/mcp.ts';
import { createServer } from '../src/server.ts';
import { _clearRepoCache } from '../src/repos.ts';
import { DEFAULT_PLANS } from '../src/config.ts';
import type { SessionRecord } from '../src/types.ts';

// Agent 在 Claude auto-memory 与 Codex learned memory 里写下的经验,作为只读 L0 源
// 进入 L1 索引(INV-3747):全程不写回记忆文件、不装钩子、不调 LLM;记忆恒为
// agent 自报——能检索、带出处,但不是结论。

const ORIGIN = '8f1f2b3c-1111-4222-8333-444455556666'; // claude originSessionId
const THREAD = '01a06642-6977-77e3-b6c9-16e8dbe99772'; // codex thread_id

const CLAUDE_NOTE = `---
name: bun-test-hang
description: "bun test 管道在本仓库会挂起:必须重定向到文件"
metadata:
  node_type: feedback
  type: feedback
  originSessionId: ${ORIGIN}
  modified: 2026-11-20T08:30:15.880Z
---
# bun test 管道会挂起

本仓库里 \`bun test | tail\` 会一直挂着不退出,必须写成 \`bun test > out.log 2>&1\`。
`;

const CLAUDE_PLAIN = `# 没有 frontmatter 的随手笔记

先写测试再改实现;全量跑完再提交。
`;

const codexSummary = (overrides: Record<string, string | null> = {}): string => {
  const header: Record<string, string | null> = {
    thread_id: THREAD,
    updated_at: '2026-11-26T11:54:36+00:00',
    rollout_path: '/Users/x/.codex/sessions/2026/09/03/rollout-2026-09-03T00-53-43-01a06642.jsonl',
    cwd: '/nonexistent/dir',
    git_branch: 'feat/x',
    ...overrides,
  };
  const lines = Object.entries(header).filter(([, value]) => value != null).map(([key, value]) => `${key}: ${value}`);
  return `${lines.join('\n')}

# 多 Agent Skills 组合审计与清理

Rollout context: 工作目录里的过期 Skills 太多,用户要求先备份再清理。

## Task 1: 跨 Agent Skills 审计

Outcome: success(审计与执行完成)。

## Task 2: 排查超长对话

Preference signals: 先备份再删除,删之前列出清单。
`;
};

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

/** claude 的项目目录名:路径里非字母数字的字符一律换成 `-`。 */
const encodeProjectDir = (path: string): string => path.replace(/[^a-zA-Z0-9]/g, '-');

interface Fixture {
  root: string;
  claudeRoot: string;
  codexRoot: string;
  /** `<root>/work/app`:带 origin 的假 git 仓库 */
  repo: string;
  projectDir: string;
  claudeNote: string;
  claudePlain: string;
  claudeTopLevel: string;
  codexOld: string;
  codexNew: string;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'pop-agent-memory-'));
  const claudeRoot = join(root, 'claude');
  const codexRoot = join(root, 'codex');
  const repo = join(root, 'work', 'app');
  mkdirSync(join(repo, '.git'), { recursive: true });
  writeFileSync(join(repo, '.git', 'config'), '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:acme/app.git\n');
  const projectDir = join(claudeRoot, 'projects', encodeProjectDir(repo), 'memory');
  mkdirSync(join(projectDir, 'topic'), { recursive: true });
  const claudeNote = join(projectDir, 'topic', 'bun-test-hang.md');
  const claudePlain = join(projectDir, 'MEMORY.md');
  const claudeTopLevel = join(projectDir, 'top-level.md');
  writeFileSync(claudeNote, CLAUDE_NOTE);
  writeFileSync(claudePlain, CLAUDE_PLAIN);
  writeFileSync(claudeTopLevel, `---
name: top-level-keys
description: originSessionId 等键也可能直接写在顶层
originSessionId: 00000000-0000-4000-8000-000000000000
type: project
node_type: project
modified: 2026-11-01T00:00:00.000Z
---
顶层键形态的正文。
`);
  mkdirSync(join(codexRoot, 'memories', 'rollout_summaries'), { recursive: true });
  mkdirSync(join(codexRoot, 'memories_v2', 'rollout_summaries'), { recursive: true });
  const codexOld = join(codexRoot, 'memories', 'rollout_summaries', '2026-11-20-old.md');
  const codexNew = join(codexRoot, 'memories_v2', 'rollout_summaries', '2026-11-26-new.md');
  writeFileSync(codexOld, codexSummary({ updated_at: '2026-11-20T00:00:00+00:00', cwd: repo }));
  writeFileSync(codexNew, codexSummary({ cwd: repo }));
  return {
    root, claudeRoot, codexRoot, repo, projectDir, claudeNote, claudePlain, claudeTopLevel, codexOld, codexNew,
  };
}

function session(id: string, provider: string, nativeId: string, cwd: string | null = null): SessionRecord {
  const t0 = Date.now() - 60_000;
  return {
    id, provider, nativeId, cwd, title: `会话 ${nativeId.slice(0, 4)}`, sourceFile: null,
    startedAt: t0, updatedAt: t0, inputTokens: 0, outputTokens: 0, totalTokens: 0,
    estimatedCostUsd: null, seenAt: t0, parentId: null,
  } as SessionRecord;
}

const rootsOf = (fx: Fixture) => ({ claudeRoot: fx.claudeRoot, codexRoot: fx.codexRoot });

/** 项目目录下的一条 claude 会话:transcript 里记着 cwd(索引里的 sessions 行就是这么来的)。 */
function claudeSession(fx: Fixture, nativeId: string, cwd: string | null = fx.repo, sourceFile: string | null = join(fx.projectDir, '..', `${nativeId}.jsonl`)): SessionRecord {
  return { ...session(`claude:${nativeId}`, 'claude', nativeId, cwd), sourceFile };
}

describe('agent 记忆:解析', () => {
  test('parseFrontmatter:顶层字段、metadata 嵌套块、去引号、正文分离', () => {
    const parsed = parseFrontmatter(CLAUDE_NOTE);
    expect(parsed).not.toBeNull();
    expect(parsed!.fields).toEqual({ name: 'bun-test-hang', description: 'bun test 管道在本仓库会挂起:必须重定向到文件', metadata: '' });
    expect(parsed!.nested.metadata).toEqual({
      node_type: 'feedback', type: 'feedback', originSessionId: ORIGIN, modified: '2026-11-20T08:30:15.880Z',
    });
    expect(parsed!.body).toContain('# bun test 管道会挂起');
    expect(parsed!.body).not.toContain('originSessionId');
    expect(parseFrontmatter(CLAUDE_PLAIN)).toBeNull();
    // frontmatter 没闭合:整份当正文,不猜
    expect(parseFrontmatter('---\nname: x\n# 没有闭合')).toBeNull();
  });

  test('parseClaudeMemory:frontmatter 字段映射,嵌套与顶层两种形态都认', () => {
    const memory = parseClaudeMemory(CLAUDE_NOTE);
    expect(memory).toMatchObject({
      title: 'bun test 管道会挂起',
      description: 'bun test 管道在本仓库会挂起:必须重定向到文件',
      name: 'bun-test-hang',
      nodeType: 'feedback',
      type: 'feedback',
      originNativeId: ORIGIN,
      updatedAt: Date.parse('2026-11-20T08:30:15.880Z'),
      cwd: null,
      gitBranch: null,
      rolloutPath: null,
    });
    expect(memory.sections).toEqual([{ level: 1, heading: 'bun test 管道会挂起', body: '本仓库里 `bun test | tail` 会一直挂着不退出,必须写成 `bun test > out.log 2>&1`。' }]);
    const top = parseClaudeMemory('---\nname: top-level-keys\noriginSessionId: abc\ntype: project\n---\n正文');
    expect(top).toMatchObject({ originNativeId: 'abc', type: 'project', nodeType: null });
  });

  test('parseClaudeMemory:没有 frontmatter 照收,字段为 null,标题取首个标题', () => {
    const memory = parseClaudeMemory(CLAUDE_PLAIN);
    expect(memory).toMatchObject({
      title: '没有 frontmatter 的随手笔记', description: null, name: null, nodeType: null, type: null,
      originNativeId: null, updatedAt: null,
    });
    expect(memory.sections).toHaveLength(1);
    expect(memory.sections[0]!.body).toContain('先写测试再改实现');
  });

  test('parseCodexMemory:头部字段、标题、首段描述与分节', () => {
    const memory = parseCodexMemory(codexSummary());
    expect(memory).toMatchObject({
      title: '多 Agent Skills 组合审计与清理',
      description: 'Rollout context: 工作目录里的过期 Skills 太多,用户要求先备份再清理。',
      originNativeId: THREAD,
      cwd: '/nonexistent/dir',
      gitBranch: 'feat/x',
      rolloutPath: '/Users/x/.codex/sessions/2026/09/03/rollout-2026-09-03T00-53-43-01a06642.jsonl',
      updatedAt: Date.parse('2026-11-26T11:54:36+00:00'),
    });
    // 标题后的引言归在标题那一节里
    expect(memory.sections.map((section) => section.heading)).toEqual(['多 Agent Skills 组合审计与清理', 'Task 1: 跨 Agent Skills 审计', 'Task 2: 排查超长对话']);
    expect(memory.sections[0]!.body).toContain('Rollout context');
    expect(memory.sections[0]!.level).toBe(1);
    expect(memory.sections[2]!.body).toBe('Preference signals: 先备份再删除,删之前列出清单。');
  });

  test('parseCodexMemory:头部缺字段为 null;首个标题是 ## 也当标题', () => {
    const memory = parseCodexMemory(codexSummary({ git_branch: null, cwd: null }));
    expect(memory.gitBranch).toBeNull();
    expect(memory.cwd).toBeNull();
    const v2 = parseCodexMemory(`thread_id: ${THREAD}\nupdated_at: 2026-11-13T16:36:36+00:00\n\n## Daily investment monitoring\n\nAcross recurring runs.\n\n## Workflow context\n\nThe primary cwd hint.`);
    expect(v2.title).toBe('Daily investment monitoring');
    expect(v2.description).toBe('Across recurring runs.');
    expect(v2.sections.map((section) => section.heading)).toEqual(['Daily investment monitoring', 'Workflow context']);
  });

  test('parseMemoryCitations:摘要文件与行区间、线程集合;MEMORY.md 与其它路径不记;非法 UUID 忽略', () => {
    const text = [
      '先备份再删。',
      '<oai-mem-citation>',
      '<citation_entries>',
      'MEMORY.md:908-919|note=[backup first and preserve boundaries]',
      `rollout_summaries/2026-08-09T10-18-06-chtI-audit.md:43-55|note=[prior verified backup]`,
      'skills/safe-disk-worktree-cleanup/SKILL.md:38-48|note=[retain active data]',
      '</citation_entries>',
      '<rollout_ids>',
      '019fe607-9d86-72f3-b874-01fb41595eb6',
      'not-a-uuid',
      '</rollout_ids>',
      '</oai-mem-citation>',
      '结尾。',
    ].join('\n');
    expect(parseMemoryCitations(text)).toEqual([
      { memoryPath: 'rollout_summaries/2026-08-09T10-18-06-chtI-audit.md', lines: '43-55', rolloutIds: ['019fe607-9d86-72f3-b874-01fb41595eb6'] },
    ]);
    // 同一文件分两段引用 → 行号合并;两个块 → 两条
    const twice = text.replace('</citation_entries>', 'rollout_summaries/2026-08-09T10-18-06-chtI-audit.md:70-70|note=[again]\n</citation_entries>');
    expect(parseMemoryCitations(twice)[0]!.lines).toBe('43-55,70-70');
    expect(parseMemoryCitations(`${text}\n${text}`)).toHaveLength(2);
    expect(parseMemoryCitations('没有引用的普通回答')).toEqual([]);
    // 只有开标签、没有结构:不算引用
    expect(parseMemoryCitations('<oai-mem-citation>残缺')).toEqual([]);
  });

  test('memoryCitesFromRecord:只认 codex 的助手回答;带消息 id 供 pop: 引用', () => {
    const content = [{ type: 'output_text', text: '先备份。\n<oai-mem-citation>\n<citation_entries>\nrollout_summaries/a.md:19-31|note=[x]\n</citation_entries>\n<rollout_ids>\n</rollout_ids>\n</oai-mem-citation>' }];
    const cite = memoryCitesFromRecord('codex:s1', { type: 'response_item', payload: { type: 'message', role: 'assistant', content } }, 7);
    expect(cite).toEqual([{
      sessionId: 'codex:s1', memoryPath: 'rollout_summaries/a.md', lines: '19-31', source: 'oai-mem-citation',
      messageId: 'codex:s1:000007', rolloutIds: [],
    }]);
    expect(memoryCitesFromRecord('codex:s1', { type: 'response_item', payload: { type: 'message', role: 'user', content } }, 8)).toEqual([]);
    expect(memoryCitesFromRecord('codex:s1', { type: 'event_msg', payload: { role: 'assistant', content } }, 9)).toEqual([]);
    expect(memoryCitesFromRecord('codex:s1', { type: 'response_item', payload: { type: 'message', role: 'assistant', content: '没有引用' } }, 10)).toEqual([]);
    // 字符串正文也能解析(不抛)
    expect(memoryCitesFromRecord('codex:s1', { type: 'response_item', payload: { role: 'assistant', content: [{ type: 'output_text', text: '先备份。' }] } }, 11)).toEqual([]);
  });

  test('claudeProjectCwds:项目目录 → 索引里会话记下的 cwd;主会话与 subagents 路径都认,没会话的项目没有', () => {
    const fx = makeFixture();
    const store = openMemoryDb();
    try {
      // 不去列真实目录:目录不存在也照样得到 cwd(来自 transcript),不会碰受保护的目录
      store.upsertSessions([
        claudeSession(fx, ORIGIN),
        { ...claudeSession(fx, 'sub-1', join(fx.root, 'elsewhere')), sourceFile: join(fx.projectDir, '..', 'sub-1', 'subagents', 'agent-a.jsonl') },
        session('claude:no-file', 'claude', 'no-file', '/x'),
        { ...claudeSession(fx, 'no-cwd', null), sourceFile: join(fx.claudeRoot, 'projects', '-Users-x-nocwd', 'no-cwd.jsonl') },
      ]);
      const cwds = claudeProjectCwds(store);
      const project = basename(fx.projectDir.replace(/\/memory$/, ''));
      expect(cwds.get(project)).toBe(fx.repo); // 第一条带 cwd 的会话胜出
      expect(cwds.has('-Users-x-nocwd')).toBe(false);
      expect(cwds.size).toBe(1);
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });

  test('defaultAgentMemoryRoots:CLAUDE_CONFIG_DIR / CODEX_HOME 优先,否则 ~/.claude、~/.codex', () => {
    expect(defaultAgentMemoryRoots({ CLAUDE_CONFIG_DIR: '/c', CODEX_HOME: '/x' }, '/home/u')).toEqual({ claudeRoot: '/c', codexRoot: '/x' });
    expect(defaultAgentMemoryRoots({}, '/home/u')).toEqual({ claudeRoot: '/home/u/.claude', codexRoot: '/home/u/.codex' });
    expect(defaultAgentMemoryRoots({ PLANOFPLAN_AGENT_MEMORY_HOME: '/mem' }, '/home/u')).toEqual({ claudeRoot: '/mem/claude', codexRoot: '/mem/codex' });
  });
});

describe('agent 记忆:发现与索引', () => {
  test('发现:claude 递归扫 projects/*/memory/**/*.md,codex 两代目录;符号链接与普通文件跳过并报告', () => {
    const fx = makeFixture();
    try {
      const other = join(fx.claudeRoot, 'projects', '-Users-x-linked', 'memory');
      mkdirSync(join(fx.claudeRoot, 'projects', '-Users-x-linked'), { recursive: true });
      symlinkSync(fx.projectDir, other);
      mkdirSync(join(fx.claudeRoot, 'projects', '-Users-x-file'));
      writeFileSync(join(fx.claudeRoot, 'projects', '-Users-x-file', 'memory'), 'not a dir');
      symlinkSync(fx.claudePlain, join(fx.projectDir, 'topic', 'linked.md'));
      writeFileSync(join(fx.codexRoot, 'memories', 'MEMORY.md'), '顶层汇总不入范围');
      writeFileSync(join(fx.codexRoot, 'memories', 'rollout_summaries', 'notes.txt'), '不是 markdown');
      const found = discoverAgentMemories({ claudeRoot: fx.claudeRoot, codexRoot: fx.codexRoot });
      expect(found.files.map((file) => file.path).sort()).toEqual([fx.claudeNote, fx.claudePlain, fx.claudeTopLevel, fx.codexNew, fx.codexOld].sort());
      // 按路径排序,便于比对与报告
      expect(found.skipped).toEqual([
        { path: join(fx.claudeRoot, 'projects', '-Users-x-file', 'memory'), reason: '不是目录' },
        { path: other, reason: '符号链接' },
        { path: join(fx.projectDir, 'topic', 'linked.md'), reason: '符号链接' },
      ]);
      // 目录不存在:不算跳过,只是没有
      expect(discoverAgentMemories({ claudeRoot: join(fx.root, 'absent'), codexRoot: null })).toEqual({ files: [], skipped: [] });
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });

  test('索引:字段落库、claude 项目目录还原为 cwd 并归属仓库、codex 按 cwd 归属;来源会话连得上', () => {
    const fx = makeFixture();
    const store = openMemoryDb();
    try {
      store.upsertSessions([
        claudeSession(fx, ORIGIN),
        session(`codex:${THREAD}`, 'codex', THREAD, fx.repo),
      ]);
      const stats = indexAgentMemories(store, { ...rootsOf(fx), now: 1_700_000_000_000 });
      // claude 3 个 + codex 1 个(同 thread_id 的旧副本被去重)
      expect(stats).toMatchObject({ added: 4, changed: 0, unchanged: 0, removed: 0, duplicates: 1, total: 4, skipped: [] });

      const note = store.agentMemoryByPath(fx.claudeNote)!;
      expect(note).toMatchObject({
        id: `claude:${sha(fx.claudeNote).slice(0, 16)}`,
        provider: 'claude',
        path: fx.claudeNote,
        contentHash: sha(CLAUDE_NOTE),
        originNativeId: ORIGIN,
        originSession: `claude:${ORIGIN}`,
        repo: 'github.com/acme/app',
        cwd: fx.repo, // 来自同项目目录下会话记的 cwd,不是去列目录解码出来的
        title: 'bun test 管道会挂起',
        name: 'bun-test-hang',
        nodeType: 'feedback',
        type: 'feedback',
        updatedAt: Date.parse('2026-11-20T08:30:15.880Z'),
        firstSeenAt: 1_700_000_000_000,
        gitBranch: null,
      });
      expect(note.sections).toHaveLength(1);
      expect(note.mtime).toBeGreaterThan(0);
      // 顶层键形态
      expect(store.agentMemoryByPath(fx.claudeTopLevel)).toMatchObject({ originNativeId: '00000000-0000-4000-8000-000000000000', originSession: null, type: 'project', nodeType: 'project' });
      // 没有 frontmatter:字段为 null,照收
      expect(store.agentMemoryByPath(fx.claudePlain)).toMatchObject({ title: '没有 frontmatter 的随手笔记', description: null, originNativeId: null, originSession: null, updatedAt: null });
      // codex:取 updated_at 最新的副本,旧副本不入库
      const newest = store.agentMemoryByPath(fx.codexNew)!;
      expect(newest).toMatchObject({
        provider: 'codex',
        contentHash: sha(codexSummary({ cwd: fx.repo })),
        originNativeId: THREAD,
        originSession: `codex:${THREAD}`,
        repo: 'github.com/acme/app',
        cwd: fx.repo,
        gitBranch: 'feat/x',
        title: '多 Agent Skills 组合审计与清理',
      });
      expect(newest.sections.map((section) => section.heading)).toEqual(['多 Agent Skills 组合审计与清理', 'Task 1: 跨 Agent Skills 审计', 'Task 2: 排查超长对话']);
      expect(store.agentMemoryByPath(fx.codexOld)).toBeNull();
      expect(store.countAgentMemories()).toBe(4);
      // 引用边:originSessionId / thread_id 反查命中的会话各一条
      expect(store.listSessionMemoryCites()).toEqual([
        { sessionId: `claude:${ORIGIN}`, memoryPath: fx.claudeNote, lines: null, source: 'origin', messageId: null, rolloutIds: [] },
        { sessionId: `codex:${THREAD}`, memoryPath: fx.codexNew, lines: null, source: 'origin', messageId: null, rolloutIds: [] },
      ]);
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });

  test('归属:cwd 不在仓库里或缺失时 repo 为 null;来源会话不在索引里时 origin 为 null、不建边', () => {
    const fx = makeFixture();
    writeFileSync(fx.codexNew, codexSummary({ cwd: join(fx.root, 'work', 'plain') }));
    writeFileSync(fx.codexOld, codexSummary({ cwd: null, updated_at: '2026-11-01T00:00:00+00:00', thread_id: '01a00000-0000-4000-8000-000000000001' }));
    const store = openMemoryDb();
    try {
      // 同项目目录有一条别的会话(cwd 在仓库里):claude 记忆的仓库靠它,来源仍是 null(ORIGIN 不在索引里)
      store.upsertSessions([claudeSession(fx, 'peer-1')]);
      indexAgentMemories(store, { ...rootsOf(fx) });
      expect(store.agentMemoryByPath(fx.codexNew)).toMatchObject({ repo: null, cwd: join(fx.root, 'work', 'plain'), originSession: null });
      expect(store.agentMemoryByPath(fx.codexOld)).toMatchObject({ repo: null, cwd: null, originSession: null });
      expect(store.agentMemoryByPath(fx.claudeNote)).toMatchObject({ originSession: null, repo: 'github.com/acme/app', cwd: fx.repo });
      expect(store.listSessionMemoryCites()).toEqual([]);
      // 项目目录下一条会话都没有:claude 记忆的 cwd / 仓库为 null(不猜)
      const other = join(fx.claudeRoot, 'projects', '-Users-x-lonely', 'memory');
      mkdirSync(other, { recursive: true });
      writeFileSync(join(other, 'note.md'), '# 孤立项目的记忆\n\n正文。\n');
      indexAgentMemories(store, { ...rootsOf(fx) });
      expect(store.agentMemoryByPath(join(other, 'note.md'))).toMatchObject({ cwd: null, repo: null, originSession: null });
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });

  test('水位按 content_hash:mtime 不变内容变 → 重写;只动 mtime → 不写;文件消失 → 删行,不碰 L0', () => {
    const fx = makeFixture();
    const store = openMemoryDb();
    try {
      const first = indexAgentMemories(store, { ...rootsOf(fx), now: 1_000 });
      expect(first.added).toBe(4);
      const before = store.agentMemoryByPath(fx.claudePlain)!;
      expect(before.firstSeenAt).toBe(1_000);

      // 原样再扫:全部 unchanged
      const again = indexAgentMemories(store, { ...rootsOf(fx), now: 2_000 });
      expect(again).toMatchObject({ added: 0, changed: 0, unchanged: 4, removed: 0 });
      expect(store.agentMemoryByPath(fx.claudePlain)!.firstSeenAt).toBe(1_000);

      // 内容变、mtime 不动
      const st = new Date(before.mtime);
      writeFileSync(fx.claudePlain, `${CLAUDE_PLAIN}\n补充:测试脚本要放进仓库。\n`);
      utimesSync(fx.claudePlain, st, st);
      const changed = indexAgentMemories(store, { ...rootsOf(fx), now: 3_000 });
      expect(changed).toMatchObject({ added: 0, changed: 1, unchanged: 3, removed: 0 });
      const after = store.agentMemoryByPath(fx.claudePlain)!;
      expect(after.contentHash).not.toBe(before.contentHash);
      expect(after.contentHash).toBe(sha(`${CLAUDE_PLAIN}\n补充:测试脚本要放进仓库。\n`));
      expect(after.mtime).toBe(before.mtime); // mtime 没变,水位却前进了:靠的是 content_hash
      expect(after.firstSeenAt).toBe(1_000); // first_seen 不被重写刷新

      // 只动 mtime、内容不变:不算变更,也不写
      const later = new Date(before.mtime / 1000 + 500);
      utimesSync(fx.claudePlain, later, later);
      const touched = indexAgentMemories(store, { ...rootsOf(fx), now: 4_000 });
      expect(touched).toMatchObject({ added: 0, changed: 0, unchanged: 4, removed: 0 });
      expect(store.agentMemoryByPath(fx.claudePlain)!.mtime).toBe(before.mtime);

      // 文件消失:行删掉;别的文件不动;L0 目录里没有被补回任何文件
      rmSync(fx.codexNew);
      rmSync(fx.claudePlain);
      const removed = indexAgentMemories(store, { ...rootsOf(fx), now: 5_000 });
      expect(removed).toMatchObject({ added: 1, changed: 0, unchanged: 2, removed: 2 });
      expect(store.agentMemoryByPath(fx.codexNew)).toBeNull();
      expect(store.agentMemoryByPath(fx.claudePlain)).toBeNull();
      expect(store.countAgentMemories()).toBe(3);
      // 旧副本的 thread 现在只剩它一个:这一轮才被扫进来
      expect(store.agentMemoryByPath(fx.codexOld)).not.toBeNull();
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });

  test('deleteAgentMemories 按真正删掉的行计数:不把 FTS 触发器的影子表写入算进去', () => {
    // Bun 1.4.2 的 changes() 把 AFTER DELETE 触发器在 agent_memories_fts 影子表里的删除也计入
    // (删 1 行报 7),1.4.4 不计;这个数不能依赖 Bun 版本。
    const fx = makeFixture();
    const store = openMemoryDb();
    try {
      indexAgentMemories(store, { ...rootsOf(fx), now: 1_000 });
      expect(store.countAgentMemories()).toBe(4);
      expect(store.deleteAgentMemories([fx.claudePlain, fx.codexNew])).toBe(2);
      expect(store.countAgentMemories()).toBe(2);
      expect(store.deleteAgentMemories([fx.claudePlain])).toBe(0); // 已经不在了
      expect(store.deleteAgentMemories([])).toBe(0);
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });

  test('存储目录是符号链接或普通文件:跳过并在 stats.skipped 里报告', () => {
    const fx = makeFixture();
    rmSync(fx.codexNew);
    rmSync(join(fx.codexRoot, 'memories_v2', 'rollout_summaries'), { recursive: true, force: true });
    symlinkSync(join(fx.codexRoot, 'memories', 'rollout_summaries'), join(fx.codexRoot, 'memories_v2', 'rollout_summaries'));
    const store = openMemoryDb();
    try {
      const stats = indexAgentMemories(store, { ...rootsOf(fx) });
      expect(stats.skipped).toEqual([{ path: join(fx.codexRoot, 'memories_v2', 'rollout_summaries'), reason: '符号链接' }]);
      expect(stats.total).toBe(4);
      expect(store.countAgentMemories()).toBe(4);
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });
});

describe('agent 记忆:引用边(扫描集成)', () => {
  test('codex 回答里的 <oai-mem-citation> 在消息索引时落 session_memory_cites;解析器版本升到 17', async () => {
    expect(MESSAGE_PARSER_VERSION).toBe(17);
    const fx = makeFixture();
    const codexSessions = join(fx.root, 'codex-sessions');
    const day = join(codexSessions, '2026', '12', '27');
    mkdirSync(day, { recursive: true });
    const cite = [
      '<oai-mem-citation>',
      '<citation_entries>',
      'rollout_summaries/2026-11-26-new.md:19-31|note=[prior constraints]',
      'MEMORY.md:925-953|note=[registry]',
      '</citation_entries>',
      '<rollout_ids>',
      THREAD,
      'bogus',
      '</rollout_ids>',
      '</oai-mem-citation>',
    ].join('\n');
    const records = [
      { timestamp: '2026-12-27T10:00:00.000Z', type: 'session_meta', payload: { id: THREAD, cwd: fx.repo, timestamp: '2026-12-27T10:00:00.000Z' } },
      { timestamp: '2026-12-27T10:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '清理过期 skills' }] } },
      { timestamp: '2026-12-27T10:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `先备份再删。\n${cite}` }] } },
    ];
    const rollout = join(day, `rollout-2026-12-27T10-00-00-${THREAD}.jsonl`);
    writeFileSync(rollout, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
    const store = openMemoryDb();
    try {
      const collect = () => collectSessionCatalog(store, {
        codexRoot: codexSessions, claudeRoots: [join(fx.root, 'absent-claude')],
        grokRoot: fx.root, dshRoot: fx.root, kimiRoot: fx.root, droidRoot: fx.root, zcodeRoot: fx.root,
        antigravityRoot: fx.root, opencodeRoot: fx.root, ampRoot: fx.root, workbuddyRoot: fx.root,
        doubaoRoot: fx.root, minimaxCodeRoot: fx.root, devinRoot: fx.root, git: null,
        claudeMemoryRoot: fx.claudeRoot, codexMemoryRoot: fx.codexRoot,
        since: 0, until: Date.now() + 86_400_000,
      });
      await collect();
      const cites = store.listSessionMemoryCites(undefined, 'oai-mem-citation');
      expect(cites).toHaveLength(1);
      expect(cites[0]).toMatchObject({
        sessionId: `codex:${THREAD}`, memoryPath: 'rollout_summaries/2026-11-26-new.md', lines: '19-31', rolloutIds: [THREAD],
      });
      expect(cites[0]!.messageId).toMatch(new RegExp(`^codex:${THREAD}:\\d{6}$`));
      // 引用指向的那条消息确实在索引里,pop: 引用能被 read_message 解析
      const message = store.db.query('SELECT id, seq FROM session_messages WHERE id = ?').get(cites[0]!.messageId);
      expect(message).not.toBeNull();
      // 记忆条目本身也进了索引(同一轮扫描),且能按引用路径对上
      const memories = relatedMemoriesForSession(store, `codex:${THREAD}`);
      expect(memories.map((memory) => memory.path)).toEqual([fx.codexNew]);

      // 续写一条新的引用后再扫:追加合并,不丢旧的
      writeFileSync(rollout, `${records.map((record) => JSON.stringify(record)).join('\n')}\n${JSON.stringify({ timestamp: '2026-12-27T10:00:03.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `再列清单。\n<oai-mem-citation>\n<citation_entries>\nrollout_summaries/2026-11-26-new.md:40-41|note=[list first]\n</citation_entries>\n<rollout_ids>\n</rollout_ids>\n</oai-mem-citation>` }] } })}\n`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await collect();
      const merged = store.listSessionMemoryCites(undefined, 'oai-mem-citation');
      expect(merged).toHaveLength(1);
      expect(merged[0]!.lines).toBe('19-31,40-41');
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  }, 30_000);
});

describe('agent 记忆:检索与出处', () => {
  test('中文 ≥ 3 字符经 FTS 命中;两字词走 LIKE 兜底;结果带路径、content_hash、updated_at、pop: 与固定标注', () => {
    const fx = makeFixture();
    const store = openMemoryDb();
    try {
      store.upsertSessions([claudeSession(fx, ORIGIN), session(`codex:${THREAD}`, 'codex', THREAD)]);
      indexAgentMemories(store, rootsOf(fx));
      const hits = searchAgentMemories(store, '重定向到文件');
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({ path: fx.claudeNote, provider: 'claude', contentHash: sha(CLAUDE_NOTE), originSession: `claude:${ORIGIN}` });
      expect(hits[0]!.snippet).toContain('重定向到文件');
      expect(hits[0]!.updatedAt).toBe(Date.parse('2026-11-20T08:30:15.880Z'));
      const provenance = memoryProvenance(store, hits[0]!);
      expect(provenance).toEqual({
        notice: AGENT_MEMORY_NOTICE,
        sessionRef: `@session:{claude:${ORIGIN}}`,
        popRef: `pop:claude:${ORIGIN}`,
        repo: 'github.com/acme/app',
        citedBy: [],
        originState: 'linked',
        originNativeId: ORIGIN,
        originSessionId: `claude:${ORIGIN}`,
        originNote: null,
      });
      expect(AGENT_MEMORY_NOTICE).toBe('agent 自报 · 未审核 · 不作依据');
      // 分节正文里的中文也能搜到(FTS trigram)
      expect(searchAgentMemories(store, '先备份再删除').map((hit) => hit.path)).toEqual([fx.codexNew]);
      // 两字词:trigram 不认,LIKE 兜底
      expect(searchAgentMemories(store, '挂起').map((hit) => hit.path)).toEqual([fx.claudeNote]);
      // provider 过滤与 limit
      expect(searchAgentMemories(store, 'Skills', { provider: 'claude' })).toEqual([]);
      expect(searchAgentMemories(store, 'Skills', { provider: 'codex' })).toHaveLength(1);
      expect(searchAgentMemories(store, '先写测试', { limit: 1 })).toHaveLength(1);
      expect(searchAgentMemories(store, '   ')).toEqual([]);
      expect(searchAgentMemories(store, '完全不存在的词组')).toEqual([]);
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });

  test('codex 引用边给出消息级 pop: 引用(可被 read_message 解析);MEMORY.md 这类不入范围的引用没有边', () => {
    const fx = makeFixture();
    const store = openMemoryDb();
    try {
      const sid = `codex:${THREAD}`;
      store.upsertSessions([session(sid, 'codex', THREAD)]);
      indexAgentMemories(store, rootsOf(fx));
      store.upsertSessionMessages([{
        id: `${sid}:000003`, sessionId: sid, seq: 3, role: 'assistant', kind: 'text', toolName: null,
        text: '先备份再删。', timestamp: 1_700_000_000_000, model: null, inputTokens: null, outputTokens: null,
      }]);
      store.replaceSessionMemoryCites(sid, 'oai-mem-citation', [
        { memoryPath: 'rollout_summaries/2026-11-26-new.md', lines: '19-31', messageId: `${sid}:000003`, rolloutIds: [THREAD] },
        { memoryPath: 'MEMORY.md', lines: '925-953', messageId: `${sid}:000003`, rolloutIds: [] },
      ]);
      const memory = store.agentMemoryByPath(fx.codexNew)!;
      const provenance = memoryProvenance(store, memory);
      expect(provenance.sessionRef).toBe(`@session:{${sid}}`);
      expect(provenance.popRef).toBe(`pop:${sid}`);
      expect(provenance.citedBy).toHaveLength(1);
      expect(provenance.citedBy[0]!.sessionId).toBe(sid);
      expect(provenance.citedBy[0]!.popRef).toMatch(new RegExp(`^pop:${sid}#${sid}:000003@sha256:[0-9a-f]{64}$`));
      // 引用的行号也带出来
      expect(provenance.citedBy[0]!.lines).toBe('19-31');
      // 与源会话关联的记忆 = origin 边 ∪ 引用边
      expect(relatedMemoriesForSession(store, sid).map((m) => m.path)).toEqual([fx.codexNew]);
      expect(relatedMemoriesForSession(store, 'claude:none')).toEqual([]);
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });

  test('隐藏或墓碑会话关联的条目不返回;连不上会话的条目照常返回', () => {
    const fx = makeFixture();
    const store = openMemoryDb();
    try {
      store.upsertSessions([claudeSession(fx, ORIGIN), session(`codex:${THREAD}`, 'codex', THREAD)]);
      indexAgentMemories(store, rootsOf(fx));
      expect(listVisibleAgentMemories(store)).toHaveLength(4);
      // 隐藏来源会话
      store.setSessionHidden(`claude:${ORIGIN}`, true);
      expect(listVisibleAgentMemories(store).map((m) => m.path)).not.toContain(fx.claudeNote);
      expect(searchAgentMemories(store, '挂起')).toEqual([]);
      expect(relatedMemoriesForSession(store, `claude:${ORIGIN}`)).toEqual([]);
      // 墓碑:sessions 行被级联删掉,靠 session_user_meta 的 id 拦
      store.tombstoneSession(`codex:${THREAD}`, null);
      expect(store.getSession(`codex:${THREAD}`)).toBeNull();
      expect(listVisibleAgentMemories(store).map((m) => m.path)).not.toContain(fx.codexNew);
      expect(searchAgentMemories(store, '先备份再删除')).toEqual([]);
      // 连不上会话的条目不受影响
      expect(listVisibleAgentMemories(store).map((m) => m.path).sort()).toEqual([fx.claudePlain, fx.claudeTopLevel].sort());
      // 取消隐藏后回来
      store.setSessionHidden(`claude:${ORIGIN}`, false);
      expect(listVisibleAgentMemories(store).map((m) => m.path)).toContain(fx.claudeNote);
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });
});

describe('agent 记忆:只读出口', () => {
  const scheduler = { refreshPlan: async () => ({ ok: true, slug: 'kimi', windows: [] }) } as never;

  function seeded() {
    const fx = makeFixture();
    const store = openMemoryDb();
    const sid = `codex:${THREAD}`;
    store.upsertSessions([claudeSession(fx, ORIGIN), session(sid, 'codex', THREAD)]);
    indexAgentMemories(store, rootsOf(fx));
    store.upsertSessionMessages([{
      id: `${sid}:000003`, sessionId: sid, seq: 3, role: 'assistant', kind: 'text', toolName: null,
      text: '先备份再删。', timestamp: 1_700_000_000_000, model: null, inputTokens: null, outputTokens: null,
    }]);
    store.replaceSessionMemoryCites(sid, 'oai-mem-citation', [
      { memoryPath: 'rollout_summaries/2026-11-26-new.md', lines: '19-31', messageId: `${sid}:000003`, rolloutIds: [THREAD] },
    ]);
    return { fx, store, sid };
  }

  test('MCP agent_memory_search:结果带标注、出处、pop: 引用、content_hash', () => {
    const { fx, store, sid } = seeded();
    try {
      const mcp = handleMcpBody(store, { port: 9291, plans: [] }, {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'agent_memory_search', arguments: { query: '先备份再删除' } },
      }) as { result?: { content: Array<{ text: string }>; isError?: boolean } };
      const text = mcp.result!.content[0]!.text;
      expect(mcp.result!.isError).not.toBe(true);
      expect(text).toContain('agent 自报 · 未审核 · 不作依据');
      expect(text).toContain(fx.codexNew);
      expect(text).toContain(`content_hash=${sha(codexSummary({ cwd: fx.repo }))}`);
      expect(text).toContain(`@session:{${sid}}`);
      expect(text).toMatch(new RegExp(`pop:${sid}#${sid}:000003@sha256:[0-9a-f]{64}`));
      expect(text).toContain('updated 2026-11-26');
      expect(text).toContain('先备份再删除');
      // 只读工具:tools/list 里有,且带只读 annotations
      const list = handleMcpBody(store, { port: 9291, plans: [] }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }) as { result: { tools: Array<{ name: string; annotations?: Record<string, unknown> }> } };
      const tool = list.result.tools.find((t) => t.name === 'agent_memory_search')!;
      expect(tool).toBeDefined();
      expect(tool.annotations).toMatchObject({ readOnlyHint: true });
      expect(list.result.tools.some((t) => t.name === 'agent_memory_read')).toBe(true);
      // 空查询
      const empty = handleMcpBody(store, { port: 9291, plans: [] }, {
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'agent_memory_search', arguments: { query: '完全不存在的词组' } },
      }) as { result: { content: Array<{ text: string }> } };
      expect(empty.result.content[0]!.text).toContain('没有匹配');
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });

  test('MCP agent_memory_read:按 id 读全部分节,带标注与出处;隐藏会话关联的条目读不到', () => {
    const { fx, store, sid } = seeded();
    try {
      const memory = store.agentMemoryByPath(fx.codexNew)!;
      const read = handleMcpBody(store, { port: 9291, plans: [] }, {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'agent_memory_read', arguments: { id: memory.id } },
      }) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      const text = read.result.content[0]!.text;
      expect(read.result.isError).not.toBe(true);
      expect(text).toContain('agent 自报 · 未审核 · 不作依据');
      expect(text).toContain(`@session:{${sid}}`);
      expect(text).toContain('## Task 2: 排查超长对话');
      expect(text).toContain('Preference signals: 先备份再删除,删之前列出清单。');
      // 隐藏后:读不到,也不泄露路径
      store.setSessionHidden(sid, true);
      const hidden = handleMcpBody(store, { port: 9291, plans: [] }, {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'agent_memory_read', arguments: { id: memory.id } },
      }) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      expect(hidden.result.isError).toBe(true);
      expect(hidden.result.content[0]!.text).not.toContain('Preference signals');
      // 路径也能当 id
      store.setSessionHidden(sid, false);
      const byPath = handleMcpBody(store, { port: 9291, plans: [] }, {
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'agent_memory_read', arguments: { id: fx.codexNew } },
      }) as { result: { content: Array<{ text: string }> } };
      expect(byPath.result.content[0]!.text).toContain('## Task 1: 跨 Agent Skills 审计');
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });

  test('HTTP:GET /api/agent-memories?q=… 与 /api/agent-memories/:id,同一套标注与出处', async () => {
    const { fx, store, sid } = seeded();
    try {
      const server = createServer(store, scheduler, { port: 9291, plans: DEFAULT_PLANS });
      const res = await server.request('http://localhost/api/agent-memories?q=先备份再删除');
      expect(res.status).toBe(200);
      const body = await res.json() as { ok: boolean; notice: string; hits: Array<{ path: string; contentHash: string; provenance: Record<string, unknown> }> };
      expect(body.ok).toBe(true);
      expect(body.notice).toBe('agent 自报 · 未审核 · 不作依据');
      expect(body.hits).toHaveLength(1);
      expect(body.hits[0]!.path).toBe(fx.codexNew);
      expect(body.hits[0]!.provenance).toMatchObject({ sessionRef: `@session:{${sid}}`, popRef: `pop:${sid}` });
      // provider 过滤
      const none = await (await server.request('http://localhost/api/agent-memories?q=先备份再删除&provider=claude')).json() as { hits: unknown[] };
      expect(none.hits).toEqual([]);
      const bad = await server.request('http://localhost/api/agent-memories?q=x&provider=bogus');
      expect(bad.status).toBe(400);
      // 详情
      const id = store.agentMemoryByPath(fx.codexNew)!.id;
      const detail = await (await server.request(`http://localhost/api/agent-memories/${encodeURIComponent(id)}`)).json() as { ok: boolean; notice: string; memory: { sections: unknown[]; provenance: { citedBy: unknown[] } } };
      expect(detail.ok).toBe(true);
      expect(detail.notice).toBe('agent 自报 · 未审核 · 不作依据');
      expect(detail.memory.sections).toHaveLength(3);
      expect(detail.memory.provenance.citedBy).toHaveLength(1);
      // 隐藏会话关联的条目:404
      store.setSessionHidden(sid, true);
      expect((await server.request(`http://localhost/api/agent-memories/${encodeURIComponent(id)}`)).status).toBe(404);
      expect((await server.request('http://localhost/api/agent-memories/nope')).status).toBe(404);
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });
});

describe('agent 记忆:候选卡导入', () => {
  test('importMemoryAsCandidate:candidate + agent_inferred,sourceRefs 含来源会话引用、路径与 content_hash;幂等', () => {
    const fx = makeFixture();
    const store = openMemoryDb();
    const sid = `claude:${ORIGIN}`;
    try {
      store.upsertSessions([session(sid, 'claude', ORIGIN)]);
      store.replaceSessionRepos(sid, [{ sessionId: sid, role: 'work', url: 'git@github.com:acme/app.git', root: fx.repo, name: 'app', evidenceKind: 'observed' }]);
      indexAgentMemories(store, rootsOf(fx));
      const first = importMemoryAsCandidate(store, fx.claudeNote, { kind: 'constraint' });
      expect(first).toMatchObject({ ok: true, exists: false, reason: null, dryRun: false });
      expect(first.card).toMatchObject({
        kind: 'constraint',
        problem: 'bun test 管道会挂起',
        action: 'bun test 管道在本仓库会挂起:必须重定向到文件',
        repo: 'github.com/acme/app',
      });
      const card = store.knowledgeCardById(first.card!.id)!;
      expect(card.status).toBe('candidate');
      expect(card.sourceClass).toBe('agent_inferred');
      expect(card.reviewer).toBeNull();
      expect(card.sourceRefs).toEqual([
        { ref: `@session:{${sid}}`, note: '来源会话(agent 记忆 originSessionId)' },
        { ref: fx.claudeNote, note: '记忆文件' },
        { ref: sha(CLAUDE_NOTE), note: 'content_hash' },
      ]);
      // 同一条目再导:幂等,不改状态
      expect(importMemoryAsCandidate(store, fx.claudeNote, { kind: 'constraint' })).toMatchObject({ ok: true, exists: true, card: null });
      expect(store.listKnowledgeCards({ view: 'all' })).toHaveLength(1);
      // 可覆盖文案,但全部取自人工给的参数;dry-run 不写库且 id 与真导相同
      const memoryId = store.agentMemoryByPath(fx.claudeNote)!.id;
      const dry = importMemoryAsCandidate(store, memoryId, { kind: 'failed-attempt', problem: 'bun test 接管道', action: '改成重定向到文件', dryRun: true });
      expect(dry.dryRun).toBe(true);
      expect(dry.card).toMatchObject({ kind: 'failed-attempt', problem: 'bun test 接管道', action: '改成重定向到文件' });
      expect(store.listKnowledgeCards({ view: 'all' })).toHaveLength(1);
      const real = importMemoryAsCandidate(store, memoryId, { kind: 'failed-attempt', problem: 'bun test 接管道', action: '改成重定向到文件' });
      expect(real.card!.id).toBe(dry.card!.id);
      expect(store.listKnowledgeCards({ view: 'all' })).toHaveLength(2);
      // 已经审核过的卡不被改回 candidate
      store.updateKnowledgeCardStatus(first.card!.id, 'reviewed', 'chris');
      expect(importMemoryAsCandidate(store, fx.claudeNote, { kind: 'constraint' })).toMatchObject({ ok: true, exists: true });
      expect(store.knowledgeCardById(first.card!.id)!.status).toBe('reviewed');
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });

  test('连不上来源会话的条目不建卡;隐藏/墓碑会话关联的条目不建卡;找不到条目、kind 非法都拒绝', () => {
    const fx = makeFixture();
    const store = openMemoryDb();
    try {
      indexAgentMemories(store, rootsOf(fx));
      const unlinked = importMemoryAsCandidate(store, fx.claudeNote, { kind: 'constraint' });
      expect(unlinked).toMatchObject({ ok: false, card: null, exists: false });
      expect(unlinked.reason).toContain('来源会话');
      expect(store.listKnowledgeCards({ view: 'all' })).toEqual([]);
      expect(importMemoryAsCandidate(store, join(fx.root, 'nope.md'), { kind: 'constraint' }).reason).toContain('找不到');
      const sid = `codex:${THREAD}`;
      store.upsertSessions([session(sid, 'codex', THREAD)]);
      indexAgentMemories(store, rootsOf(fx));
      expect(importMemoryAsCandidate(store, fx.codexNew, { kind: 'whatever' }).reason).toContain('kind');
      store.setSessionHidden(sid, true);
      expect(importMemoryAsCandidate(store, fx.codexNew, { kind: 'decision' }).reason).toContain('隐藏');
      expect(store.listKnowledgeCards({ view: 'all' })).toEqual([]);
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });

  test('CLI:planofplan knowledge import --from-memory <path|id> --kind …', async () => {
    const fx = makeFixture();
    const store = openMemoryDb();
    let dbPath = '';
    try {
      const sid = `claude:${ORIGIN}`;
      store.upsertSessions([session(sid, 'claude', ORIGIN)]);
      indexAgentMemories(store, rootsOf(fx));
      // 把索引好的库落到临时文件,给 CLI 用(dbPath 注入)
      dbPath = join(fx.root, 'index.db');
      store.db.exec(`VACUUM INTO '${dbPath}'`);
    } finally {
      store.close();
    }
    try {
      const lines: string[] = [];
      const log = (line: string) => lines.push(line);
      expect(await runKnowledgeImport(['--from-memory', fx.claudeNote], { log, dbPath })).toBe(1);
      expect(lines.at(-1)).toContain('--kind');
      lines.length = 0;
      expect(await runKnowledgeImport(['--from-memory', fx.claudeNote, '--kind', 'constraint', '--dry-run'], { log, dbPath })).toBe(0);
      expect(lines.join('\n')).toContain('将导入 1 张 candidate 卡');
      expect(lines.join('\n')).toContain('agent 自报 · 未审核,不作依据');
      lines.length = 0;
      expect(await runKnowledgeImport(['--from-memory', fx.claudeNote, '--kind', 'constraint'], { log, dbPath })).toBe(0);
      expect(lines.join('\n')).toContain('导入 1 张 candidate 卡');
      lines.length = 0;
      expect(await runKnowledgeImport(['--from-memory', fx.claudeNote, '--kind', 'constraint', '--json'], { log, dbPath })).toBe(0);
      expect(JSON.parse(lines.join('\n'))).toMatchObject({ ok: true, exists: true, source: 'memory' });
      // 交接包导入不受影响
      lines.length = 0;
      expect(await runKnowledgeImport([join(fx.root, 'missing-handoff.md')], { log, dbPath })).toBe(1);
      expect(lines.at(-1)).toContain('读不了文件');
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });
});

describe('agent 记忆:交接包 References', () => {
  const LINK = 'http://localhost:9291/#sessions/x';
  const scheduler = { refreshPlan: async () => ({ ok: true, slug: 'kimi', windows: [] }) } as never;

  test('References 列出关联记忆:路径、content_hash、一行描述,不内联全文,有界,标注 agent 自报;两出口一致', async () => {
    const fx = makeFixture();
    const store = openMemoryDb();
    const codexSid = `codex:${THREAD}`;
    const claudeSid = `claude:${ORIGIN}`;
    try {
      store.upsertSessions([session(codexSid, 'codex', THREAD), claudeSession(fx, ORIGIN)]);
      // 同一 claude 来源会话的 10 条补充记忆,验证有界
      for (let i = 0; i < 10; i += 1) {
        writeFileSync(join(fx.projectDir, `extra-${i}.md`), `---\nname: extra-${i}\ndescription: 第 ${i} 条补充记忆\noriginSessionId: ${ORIGIN}\n---\n# 第 ${i} 条\n\n正文第 ${i} 条不该进包。\n`);
      }
      indexAgentMemories(store, rootsOf(fx));
      store.upsertSessionMessages([{
        id: `${codexSid}:000003`, sessionId: codexSid, seq: 3, role: 'assistant', kind: 'text', toolName: null,
        text: '先备份再删。', timestamp: 1_700_000_000_000, model: null, inputTokens: null, outputTokens: null,
      }]);
      store.replaceSessionMemoryCites(codexSid, 'oai-mem-citation', [
        { memoryPath: 'rollout_summaries/2026-11-26-new.md', lines: '19-31', messageId: `${codexSid}:000003`, rolloutIds: [THREAD] },
      ]);
      store.replaceAllRequirements([{
        id: 'req:1', sessionId: codexSid, seq: 3, text: '清理过期 skills', originLevel: 'user_explicit', ts: 1_700_000_000_000, repos: [],
      }]);

      const sectionOf = (markdown: string): string => {
        const from = markdown.indexOf('### 关联记忆');
        expect(from).toBeGreaterThan(0);
        return markdown.slice(from, markdown.indexOf('### 关联 commit'));
      };
      // claude 来源会话:1 条正式记忆 + 10 条补充 → 只列 8 条,最新修改的排最前
      const claudePkg = buildHandoffPackage(store, 'session', claudeSid, LINK)!;
      const claudeSection = sectionOf(claudePkg.markdown);
      expect(claudeSection).toContain('### 关联记忆(agent 自报 · 未审核,不作依据)');
      expect(claudeSection).toContain('只给路径、content_hash 与一行描述');
      const claudeLines = claudeSection.split('\n').filter((line) => line.startsWith('- '));
      expect(claudeLines).toHaveLength(8);
      expect(claudeLines[0]).toContain(fx.claudeNote);
      expect(claudeLines[0]).toContain(`content_hash=${sha(CLAUDE_NOTE).slice(0, 16)}…`);
      expect(claudeLines[0]).toContain('bun test 管道在本仓库会挂起:必须重定向到文件');
      expect(claudeLines.join('\n')).toContain('第 3 条补充记忆');
      // 不内联全文:正文句子不出现
      expect(claudeSection).not.toContain('一直挂着不退出');
      expect(claudeSection).not.toContain('不该进包');

      // codex 会话:来源(origin)+ 自己的回答引用过(citation),同一条只列一次
      const codexPkg = buildHandoffPackage(store, 'session', codexSid, LINK)!;
      const section = sectionOf(codexPkg.markdown);
      const lines = section.split('\n').filter((line) => line.startsWith('- '));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(fx.codexNew);
      expect(lines[0]).toContain(`content_hash=${sha(codexSummary({ cwd: fx.repo })).slice(0, 16)}…`);
      expect(lines[0]).toContain('Rollout context: 工作目录里的过期 Skills 太多');
      expect(lines[0]).toContain('updated 2026-11-26');
      expect(section).not.toContain('删之前列出清单');

      // HTTP 与 MCP 两出口文本一致(同一段)
      const server = createServer(store, scheduler, { port: 9291, plans: DEFAULT_PLANS });
      const http = await (await server.request(`http://localhost/api/handoff/session/${encodeURIComponent(codexSid)}`)).json() as { markdown: string };
      expect(sectionOf(http.markdown)).toBe(section);
      const mcp = handleMcpBody(store, { port: 9291, plans: [] }, {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'session_handoff', arguments: { session_id: codexSid } },
      }) as { result: { content: Array<{ text: string }> } };
      const mcpText = mcp.result.content[0]!.text;
      expect(sectionOf(mcpText)).toBe(section);

      // requirement 包也有(需求所在会话的关联记忆)
      const reqPkg = buildHandoffPackage(store, 'requirement', 'req:1', LINK)!;
      expect(sectionOf(reqPkg.markdown)).toBe(section);

      // 没有关联记忆的会话:没有这一小节
      store.upsertSessions([session('claude:other', 'claude', 'other')]);
      expect(buildHandoffPackage(store, 'session', 'claude:other', LINK)!.markdown).not.toContain('### 关联记忆');

      // 来源会话隐藏后:它的记忆不再出现在任何包里(这里改看 claude 记忆被 codex 引用的情形不存在,
      // 直接验证关联查询本身)
      store.setSessionHidden(claudeSid, true);
      expect(relatedMemoriesForSession(store, claudeSid)).toEqual([]);
      expect(buildHandoffPackage(store, 'session', claudeSid, LINK)).toBeNull();
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  });
});

// ── 来源状态:「记忆没写来源」与「来源 transcript 已不在」要分开说(INV-3844)────
// 规则按 A 落地(维持现状,不改 INV-3747 合同):来源 transcript 不在 = 无来源,照常
// 检索、带标注、不建卡;但读取面与导入拒绝的原因要区分这两种情形——Claude Code 会按
// 保留期清理 transcript,而记忆文件活得比 transcript 久(本机 345 条 claude 记忆:116 没写
// 来源、189 来源已不在、40 连得上)。
describe('来源状态区分「没写来源」与「来源 transcript 已不在」(INV-3844)', () => {
  const withStore = (run: (store: ReturnType<typeof openMemoryDb>, fx: Fixture) => void): void => {
    const fx = makeFixture();
    const store = openMemoryDb();
    try {
      run(store, fx);
    } finally {
      store.close();
      rmSync(fx.root, { recursive: true, force: true });
      _clearRepoCache();
    }
  };

  test('provenance.originState:linked / missing / none,带原值与可读原因', () => withStore((store, fx) => {
    indexAgentMemories(store, rootsOf(fx)); // 来源会话尚未入索引
    const missing = memoryProvenance(store, store.agentMemoryByPath(fx.claudeNote)!);
    expect(missing).toMatchObject({
      originState: 'missing', originNativeId: ORIGIN, originSessionId: `claude:${ORIGIN}`, sessionRef: null, popRef: null,
    });
    expect(missing.originNote).toContain('transcript 已不在索引里');
    expect(missing.originNote).not.toContain('没有写来源');
    const none = memoryProvenance(store, store.agentMemoryByPath(fx.claudePlain)!);
    expect(none).toMatchObject({ originState: 'none', originNativeId: null, originSessionId: null, sessionRef: null });
    expect(none.originNote).toContain('没有写来源');
    store.upsertSessions([session(`claude:${ORIGIN}`, 'claude', ORIGIN, fx.repo)]);
    indexAgentMemories(store, rootsOf(fx));
    const linked = memoryProvenance(store, store.agentMemoryByPath(fx.claudeNote)!);
    expect(linked).toMatchObject({
      originState: 'linked', originNativeId: ORIGIN, originSessionId: `claude:${ORIGIN}`,
      sessionRef: `@session:{claude:${ORIGIN}}`, popRef: `pop:claude:${ORIGIN}`,
    });
    expect(linked.originNote).toBeNull();
  }));

  test('MCP agent_memory_search / agent_memory_read 对两种情形给出区分性的出处', () => withStore((store, fx) => {
    indexAgentMemories(store, rootsOf(fx));
    const call = (name: string, args: Record<string, unknown>) => (handleMcpBody(store, { port: 9291, plans: [] }, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    }) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
    const missing = call('agent_memory_search', { query: '重定向到文件' });
    expect(missing).toContain(`来源会话 claude:${ORIGIN} 的 transcript 已不在索引里`);
    expect(missing).not.toContain('没有写来源');
    const none = call('agent_memory_search', { query: '先写测试再改实现' });
    expect(none).toContain('记忆没有写来源');
    expect(none).not.toContain('transcript 已不在索引里');
    const read = call('agent_memory_read', { id: store.agentMemoryByPath(fx.claudeNote)!.id });
    expect(read).toContain('transcript 已不在索引里');
    expect(read).toContain(AGENT_MEMORY_NOTICE);
  }));

  test('--from-memory 的拒绝原因区分两种情形;结果带 originState', () => withStore((store, fx) => {
    indexAgentMemories(store, rootsOf(fx));
    const missing = importMemoryAsCandidate(store, fx.claudeNote, { kind: 'constraint' });
    expect(missing).toMatchObject({ ok: false, originState: 'missing', card: null });
    expect(missing.reason).toContain(`来源会话 claude:${ORIGIN} 的 transcript 已不在索引里`);
    expect(missing.reason).not.toContain('没有写来源');
    const none = importMemoryAsCandidate(store, fx.claudePlain, { kind: 'constraint' });
    expect(none).toMatchObject({ ok: false, originState: 'none', card: null });
    expect(none.reason).toContain('记忆没有写来源');
    expect(none.reason).not.toContain('transcript 已不在');
    expect(importMemoryAsCandidate(store, fx.claudeNote, { kind: 'constraint', dryRun: true }))
      .toMatchObject({ ok: false, dryRun: true, originState: 'missing', card: null });
    expect(store.listKnowledgeCards({ view: 'all' })).toEqual([]);
  }));

  test('HTTP /api/agent-memories 的 provenance 带 originState', () => withStore((store, fx) => {
    indexAgentMemories(store, rootsOf(fx));
    const app = createServer(store, { refreshPlan: async () => ({ ok: true, slug: 'x', windows: [] }) } as never, { port: 9291, plans: DEFAULT_PLANS });
    return (async () => {
      const res = await app.request('http://localhost/api/agent-memories?q=重定向到文件');
      const body = (await res.json()) as { hits: Array<{ provenance: { originState: string; originNote: string } }> };
      expect(body.hits[0]!.provenance).toMatchObject({ originState: 'missing' });
      expect(body.hits[0]!.provenance.originNote).toContain('transcript 已不在索引里');
    })();
  }));
});
