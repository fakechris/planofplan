import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryDb } from '../src/db.ts';
import { synthesizeExperienceGraph } from '../src/experience-graph.ts';
import { buildHandoffPackage } from '../src/handoff.ts';
import { CANDIDATES_HEADER, CANDIDATES_MARKER } from '../src/handoff.ts';
import { importExperienceCandidates, parseExperienceCandidates, runKnowledgeImport } from '../src/knowledge-import.ts';
import { createServer } from '../src/server.ts';
import { DEFAULT_PLANS } from '../src/config.ts';
import type { SessionMessageRow } from '../src/types.ts';

// 交接包的「经验候选」段由交接方 agent 填写;人勾选后 planofplan knowledge import 把勾选的
// 条目落为 candidate 经验卡(INV-3647)。全程不装钩子、不开 MCP 写入、不调 LLM。

const SID = 'claude:h1';
const REPO = 'git@x:h.git';
const LINK = 'http://localhost:9291/#sessions/x';
const t0 = Date.now() - 60_000;
const scheduler = { refreshPlan: async () => ({ ok: true, slug: 'kimi', windows: [] }) };

function seeded() {
  const store = openMemoryDb();
  store.upsertSessions([{
    id: SID, provider: 'claude', nativeId: 'h1', cwd: '/repo/h', title: '设置页重构', sourceFile: null,
    startedAt: t0 - 10_000, updatedAt: t0, inputTokens: 0, outputTokens: 0, totalTokens: 0,
    estimatedCostUsd: null, seenAt: t0,
  }]);
  store.replaceSessionRepos(SID, [
    { sessionId: SID, role: 'work', url: REPO, root: '/repo/h', name: 'h', evidenceKind: 'observed' },
  ]);
  const message: SessionMessageRow = {
    id: 'm1', sessionId: SID, seq: 1, role: 'user', kind: 'text', toolName: null,
    text: '把设置页重构成分组列表,要可验收', timestamp: t0, model: null, inputTokens: null, outputTokens: null,
  };
  store.upsertSessionMessages([message]);
  store.replaceAllRequirements([{
    id: 'req:h:1', sessionId: SID, seq: 1, text: '把设置页重构成分组列表,要可验收', originLevel: 'user_explicit', ts: t0, repos: [REPO],
  }]);
  return store;
}

function packageMarkdown(store: ReturnType<typeof seeded>, tailChars?: number): string {
  return buildHandoffPackage(store, 'session', SID, LINK, { tailChars })!.markdown;
}

/** 把条目写在标记行之后(交接方 agent 的落笔位置)。 */
function withCandidates(markdown: string, lines: string[]): string {
  const at = markdown.indexOf(CANDIDATES_MARKER);
  if (at < 0) throw new Error('包里没有经验候选标记行');
  const end = markdown.indexOf('\n', at);
  return `${markdown.slice(0, end + 1)}${lines.join('\n')}\n${markdown.slice(end + 1)}`;
}

const ONE = '- [x] [constraint] 配置文件只读 → 禁止写 config.json';
const onePackage = (store: ReturnType<typeof seeded>) => withCandidates(packageMarkdown(store), [ONE]);

describe('交接包的「经验候选」段', () => {
  test('三种来源的包都带这一段:在 Excluded 之后、复述验收之前;声明未审核不作依据;planofplan 不生成条目', () => {
    const store = seeded();
    for (const tailChars of [undefined, 2500]) {
      const markdown = packageMarkdown(store, tailChars);
      const at = markdown.indexOf(CANDIDATES_HEADER);
      expect(at).toBeGreaterThan(0);
      expect(markdown).toContain(CANDIDATES_MARKER);
      expect(markdown.indexOf('## Excluded')).toBeLessThan(at);
      expect(at).toBeLessThan(markdown.indexOf('## 复述验收'));
      expect(markdown.slice(at, markdown.indexOf('## 复述验收'))).toContain('未审核,不作依据');
      // 模板里的示例行在代码块里,未勾选:包自身不产生任何候选
      expect(parseExperienceCandidates(markdown).candidates).toEqual([]);
      expect(parseExperienceCandidates(markdown).sourceSessionRef).toBe(`@session:{${SID}}`);
    }
  });

  test('带尾对话附录时,条目仍能解析,附录里的任务列表不会被当成条目', () => {
    const store = seeded();
    store.upsertSessionMessages([
      { id: 'm2', sessionId: SID, seq: 2, role: 'assistant', kind: 'text', toolName: null, text: '- [x] [decision] 附录里 → 的行', timestamp: t0 + 1000, model: null, inputTokens: null, outputTokens: null },
    ]);
    const markdown = withCandidates(packageMarkdown(store, 2500), ['- [x] [decision] 正文里 → 的条目']);
    expect(parseExperienceCandidates(markdown).candidates.map((c) => c.problem)).toEqual(['正文里']);
  });
});

describe('planofplan knowledge import(INV-3647)', () => {
  test('默认只导入勾选的;--all 导入全部;落库恒为 candidate + agent_inferred,来源带源会话引用', () => {
    const store = seeded();
    const markdown = withCandidates(packageMarkdown(store), [
      '- [x] [failed-attempt] 设置页按路由拆分 → 每组多一层 lazy import,首屏更慢;改成分组列表',
      '  - 前置: 三组以下',
      '  - 证据: deadbeefdead inv:INV-12 https://example.com/x',
      '- [ ] [decision] 用 CSS 变量承载主题 → 菜单栏 app 读同一份',
      '- [X] [constraint] 配置文件只读 → 禁止写 config.json',
    ]);
    const first = importExperienceCandidates(store, markdown);
    expect(first.ok).toBe(true);
    expect(first.sourceSessionRef).toBe(`@session:{${SID}}`);
    expect(first.repo).toBe(REPO);
    expect(first.created.map((card) => card.kind)).toEqual(['failed-attempt', 'constraint']);
    expect(first.skipped.map((skip) => skip.reason)).toEqual(['未勾选']);
    const card = store.knowledgeCardById(first.created[0]!.id)!;
    expect(card.status).toBe('candidate');
    expect(card.sourceClass).toBe('agent_inferred');
    expect(card.reviewer).toBeNull();
    expect(card.problem).toBe('设置页按路由拆分');
    expect(card.action).toBe('每组多一层 lazy import,首屏更慢;改成分组列表');
    expect(card.preconditions).toBe('三组以下');
    expect(card.sourceRefs.map((source) => source.ref)).toEqual([`@session:{${SID}}`, 'deadbeefdead', 'inv:INV-12', 'https://example.com/x']);
    expect(store.listKnowledgeCards({ view: 'candidate' })).toHaveLength(2);

    const second = importExperienceCandidates(store, markdown, { all: true });
    expect(second.created.map((entry) => entry.kind)).toEqual(['decision']);
    expect(second.exists).toHaveLength(2);
    expect(store.listKnowledgeCards({ view: 'candidate' })).toHaveLength(3);
  });

  test('kind 非法、缺「→」、缺情况、缺结论的条目跳过并给出原因;箭头前后留空写成 -> 也认', () => {
    const store = seeded();
    const markdown = withCandidates(packageMarkdown(store), [
      '- [x] [note] 随手记一条 → 这样也行',
      '- [x] [decision] 只有情况没有箭头',
      '- [x] [decision] 情况写好了 →   ',
      '- [x] [decision]   → 只有结论',
      '- [x] 没写 kind → 也会被跳过',
      '- [x] [failed-attempt] 箭头前后留空 -> 也认',
    ]);
    const result = importExperienceCandidates(store, markdown);
    expect(result.created.map((entry) => [entry.problem, entry.action])).toEqual([['箭头前后留空', '也认']]);
    expect(result.skipped.map((skip) => skip.reason)).toEqual([
      'kind 非法:note(kind 取 constraint / decision / failed-attempt)',
      '缺「→」:没有结论',
      '「→」后为空:没有结论',
      '「→」前为空:没有情况',
      'kind 非法:(未写)(kind 取 constraint / decision / failed-attempt)',
    ]);
  });

  test('证据行里不可解析的引用丢弃并告警;可解析的进 sourceRefs,重复的引用只留一条', () => {
    const store = seeded();
    const markdown = withCandidates(packageMarkdown(store), [
      '- [x] [decision] 主题用 CSS 变量 → 菜单栏 app 读同一份',
      `  - 证据: deadbeefdead · 见上面的会话 · @session:{${SID}}`,
      '  - 证据: pop:claude:h1#m1@r1',
    ]);
    const result = importExperienceCandidates(store, markdown);
    expect(result.created).toHaveLength(1);
    expect(result.created[0]!.sourceRefs.map((source) => source.ref)).toEqual([`@session:{${SID}}`, 'deadbeefdead', 'pop:claude:h1#m1@r1']);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('见上面的会话');
  });

  test('没有源会话引用的文件整条跳过,不建卡', () => {
    const store = seeded();
    const markdown = [
      '# Handoff:手写',
      '',
      '## References(显式引用清单,由收包方逐跳展开)',
      '',
      '### 会话',
      '',
      '(窗口内没有 session 触碰过该文件)',
      '',
      CANDIDATES_HEADER,
      '',
      CANDIDATES_MARKER,
      '- [x] [decision] 有条目 → 也不建卡',
      '',
    ].join('\n');
    const result = importExperienceCandidates(store, markdown);
    expect(result.ok).toBe(false);
    expect(result.created).toEqual([]);
    expect(result.skipped.map((skip) => skip.reason)).toEqual(['没有源会话引用:无来源不建卡']);
    expect(store.listKnowledgeCards({ view: 'all' })).toHaveLength(0);
  });

  test('源会话不在索引里(换了一台机器)时照常建卡,repo 为 null', () => {
    const other = openMemoryDb();
    const result = importExperienceCandidates(other, onePackage(seeded()));
    expect(result.created).toHaveLength(1);
    expect(result.created[0]!.repo).toBeNull();
    expect(result.created[0]!.sourceRefs.map((source) => source.ref)).toEqual([`@session:{${SID}}`]);
  });

  test('--dry-run 只报告不写库;报告里的 id 与真正导入时相同', () => {
    const store = seeded();
    const markdown = onePackage(store);
    const dry = importExperienceCandidates(store, markdown, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.created).toHaveLength(1);
    expect(store.listKnowledgeCards({ view: 'all' })).toHaveLength(0);
    const real = importExperienceCandidates(store, markdown);
    expect(real.dryRun).toBe(false);
    expect(real.created[0]!.id).toBe(dry.created[0]!.id);
  });

  test('重复导入幂等:第二次全部 exists;已审核的卡不被改回 candidate', () => {
    const store = seeded();
    const markdown = onePackage(store);
    const first = importExperienceCandidates(store, markdown);
    const id = first.created[0]!.id;
    store.updateKnowledgeCardStatus(id, 'reviewed', 'chris');
    const second = importExperienceCandidates(store, markdown);
    expect(second.created).toEqual([]);
    expect(second.exists).toEqual([id]);
    expect(store.knowledgeCardById(id)!.status).toBe('reviewed');
    expect(store.knowledgeCardById(id)!.reviewer).toBe('chris');
    expect(store.listKnowledgeCards({ view: 'all' })).toHaveLength(1);
  });

  test('卡 id 由源会话引用、kind、情况、结论决定:同一份内容两次导入 id 相同,改一个字就是另一张卡', () => {
    const a = importExperienceCandidates(seeded(), onePackage(seeded())).created[0]!.id;
    const b = importExperienceCandidates(seeded(), onePackage(seeded())).created[0]!.id;
    const c = importExperienceCandidates(seeded(), onePackage(seeded()).replace('禁止写', '不许写')).created[0]!.id;
    expect(a).toMatch(/^kc_[0-9a-f]{16}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  test('repo 解析顺序:--repo > 源会话 work 角色仓库 > null', () => {
    expect(importExperienceCandidates(seeded(), onePackage(seeded())).repo).toBe(REPO);
    expect(importExperienceCandidates(seeded(), onePackage(seeded()), { repo: 'org/other' }).repo).toBe('org/other');
    const touchOnly = seeded();
    touchOnly.replaceSessionRepos(SID, [
      { sessionId: SID, role: 'touch', url: 'git@x:touch.git', root: '/repo/t', name: 't', evidenceKind: 'observed' },
    ]);
    expect(importExperienceCandidates(touchOnly, onePackage(touchOnly)).repo).toBeNull();
  });

  test('手写段(没有标记行)也能解析;代码块里的示例不算条目;到下一个标题为止', () => {
    const markdown = [
      '# 交接',
      '',
      CANDIDATES_HEADER,
      '',
      '```',
      '- [x] [decision] 示例 → 不算',
      '```',
      '',
      '- [x] [decision] 真 → 的',
      '',
      '### 后面的段落',
      '',
      '- [x] [decision] 段外 → 不算',
      '',
    ].join('\n');
    const parsed = parseExperienceCandidates(markdown);
    expect(parsed.candidates.map((candidate) => [candidate.problem, candidate.action])).toEqual([['真', '的']]);
    // 没有段:什么都没有,也不报错
    expect(parseExperienceCandidates('# 别的文件\n\n- [x] [decision] a → b\n').candidates).toEqual([]);
  });

  test('源会话引用只认 References 的「会话」段:正文里散落的引用、模板里的 {…} 都不算', () => {
    const markdown = [
      '# 交接',
      '',
      '## Core(自包含,零上下文可读)',
      '',
      `- 参考 @session:{${SID}} 的讨论`,
      '',
      '## References(显式引用清单,由收包方逐跳展开)',
      '',
      '### 涉及文件',
      '',
      '- @session:{claude:another}',
      '',
      '### 会话',
      '',
      '(窗口内没有 session 触碰过该文件)',
      '',
      CANDIDATES_HEADER,
      '',
      '```markdown',
      `- [ ] [failed-attempt] <什么情况> → <什么尝试不行 / 结论>`,
      '  - 证据: <引用:@session:{…} / commit sha / URL>',
      '```',
      '',
      CANDIDATES_MARKER,
      '- [x] [decision] A → B',
      '',
    ].join('\n');
    const parsed = parseExperienceCandidates(markdown);
    expect(parsed.sourceSessionRef).toBeNull();
    expect(parsed.candidates).toHaveLength(1);
  });

  test('端到端:导入恰好一张 candidate 卡;署名晋级后,经验图谱把它的断言放进对应叶子', async () => {
    const store = seeded();
    const markdown = withCandidates(packageMarkdown(store), [ONE, '- [ ] [decision] 未勾选 → 不导入']);
    const result = importExperienceCandidates(store, markdown);
    expect(result.created).toHaveLength(1);
    expect(result.created[0]!.sourceRefs.map((source) => source.ref)).toContain(`@session:{${SID}}`);

    // 候选不进图谱(只收 reviewed)
    synthesizeExperienceGraph(store);
    expect(store.listExperienceNodes({ nodeKind: 'leaf' })[0]!.invariants).toEqual([]);

    const server = createServer(store, scheduler as never, { port: 9291, plans: DEFAULT_PLANS }, { spawnScan: () => ({ exited: Promise.resolve(0) }) });
    const res = await server.request(`http://localhost/api/knowledge/cards/${encodeURIComponent(result.created[0]!.id)}/status`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'reviewed', reviewer: 'chris' }),
    });
    expect(res.status).toBe(200);
    synthesizeExperienceGraph(store);
    const leaf = store.listExperienceNodes({ nodeKind: 'leaf' })[0]!;
    expect(leaf.invariants).toHaveLength(1);
    expect(leaf.invariants[0]!.text).toBe('[constraint] 配置文件只读 → 禁止写 config.json');
    expect(leaf.invariants[0]!.evidence[0]!.ref).toBe(`@session:{${SID}}`);
  });
});

describe('CLI:planofplan knowledge import', () => {
  test('读文件导入;--json 输出结构化结果;文件不存在报错并非零退出', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'planofplan-knowledge-import-'));
    try {
      const file = join(dir, 'handoff.md');
      const dbPath = join(dir, 'index.db');
      writeFileSync(file, onePackage(seeded()));
      const json: string[] = [];
      const dryCode = await runKnowledgeImport([file, '--json', '--dry-run'], { log: (line) => json.push(line), dbPath });
      expect(dryCode).toBe(0);
      const report = JSON.parse(json.join('\n')) as { ok: boolean; dryRun: boolean; created: unknown[] };
      expect(report.ok).toBe(true);
      expect(report.dryRun).toBe(true);
      expect(report.created).toHaveLength(1);

      const lines: string[] = [];
      const code = await runKnowledgeImport([file], { log: (line) => lines.push(line), dbPath });
      expect(code).toBe(0);
      expect(lines.join('\n')).toContain('导入 1 张');

      const errors: string[] = [];
      const missingCode = await runKnowledgeImport([join(dir, 'missing.md')], { log: (line) => errors.push(line), dbPath });
      expect(missingCode).toBe(1);
      expect(errors.join('\n')).toContain('读不了文件');

      // 幂等:再导一次,全部已存在
      const again: string[] = [];
      const againCode = await runKnowledgeImport([file, '--json'], { log: (line) => again.push(line), dbPath });
      expect(againCode).toBe(0);
      expect((JSON.parse(again.join('\n')) as { created: unknown[]; exists: string[] }).created).toEqual([]);
      expect((JSON.parse(again.join('\n')) as { exists: string[] }).exists).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
