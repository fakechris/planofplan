import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createServer } from '../src/server.ts';
import { openMemoryDb } from '../src/db.ts';
import { DEFAULT_PLANS } from '../src/config.ts';

// 页面代码 → 真实 server:直接执行 app.js 里的 request() 与经验卡段落,
// 点击按钮后看 store 的结果,保证两端对请求体的约定一致。
const appJs = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const i18nJs = readFileSync(new URL('../web/i18n.js', import.meta.url), 'utf8').replace("'use strict';", '');

function slice(from: string, to: string): string {
  const start = appJs.indexOf(from);
  const end = appJs.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`app.js 里找不到片段:${from}`);
  return appJs.slice(start, end);
}

type Reader = { querySelector: (selector: string) => FakeElement | null };
type PageCode = {
  bindKnowledgeReaderActions: (reader: Reader, cardId: string) => void;
  bindKnowledgeCreateForm: (reader: Reader, extra?: { repo?: string; note?: string }) => void;
  openCard: (id: string) => void;
};

class FakeElement {
  textContent = '';
  private onClick: (() => unknown) | null = null;
  constructor(public value = '') {}
  addEventListener(_type: string, handler: () => unknown) { this.onClick = handler; }
  click() { this.onClick?.(); }
}

// 真实页面里 renderKnowledge() 给 reader 的 innerHTML 赋值,里面的元素全部换新
class FakeReader {
  renders = 0;
  private elements: Record<string, FakeElement> = {};
  constructor(private readonly values: Record<string, string>) { this.rebuild(); }
  private rebuild() {
    this.elements = Object.fromEntries(Object.entries(this.values).map(([key, value]) => [key, new FakeElement(value)]));
  }
  set innerHTML(_html: string) { this.renders += 1; this.rebuild(); }
  querySelector(selector: string) { return this.elements[selector] ?? null; }
}

function setup(dom: Record<string, unknown> = {}) {
  const store = openMemoryDb();
  const scheduler = { refreshPlan: async () => ({ ok: true, slug: 'kimi', windows: [] }) };
  const server = createServer(store, scheduler as never, { port: 9291, plans: DEFAULT_PLANS });
  const pending: Array<Promise<Response>> = [];
  // 浏览器的 fetch 会把普通对象 body 转成字符串 "[object Object]"
  const browserFetch = (path: string, init: RequestInit = {}) => {
    const body = init.body == null ? undefined : String(init.body);
    const res = Promise.resolve(server.request(`http://localhost${path}`, { ...init, body }));
    pending.push(res);
    return res;
  };
  const page = new Function('fetch', 'document', 'escapeHtml', 'lumenIcon', 'fmtAgo', 'localStorage', `
    ${i18nJs}
    ${slice('async function request(path', 'async function load(')}
    ${slice('let latestKnowledge = null;', '// 需求详情 → 沉淀经验卡')}
    return { bindKnowledgeReaderActions, bindKnowledgeCreateForm, openCard: (id) => { openKnowledgeId = id; } };
  `)(
    browserFetch,
    { getElementById: (id: string) => dom[id] ?? null, documentElement: { dataset: {} } },
    String, String, String,
    { getItem: () => 'zh' }, // 断言按中文原文写
  ) as PageCode;

  // 保存之后页面还会再拉一次列表,等到没有新请求为止
  async function settle() {
    for (let seen = -1; seen !== pending.length;) {
      seen = pending.length;
      await Promise.all(pending);
      await Bun.sleep(0);
    }
  }

  async function click(
    values: Record<string, string>,
    button: string,
    bind: (reader: Reader) => void,
  ): Promise<string> {
    const result = new FakeElement();
    const elements: Record<string, FakeElement> = { '#kcResult': result, [button]: new FakeElement() };
    for (const [selector, value] of Object.entries(values)) elements[selector] = new FakeElement(value);
    bind({ querySelector: (selector) => elements[selector] ?? null });
    elements[button]!.click();
    await settle();
    return result.textContent;
  }
  return { store, page, click, settle };
}

describe('经验卡的来源类别(INV-3647)', () => {
  test('页面按来源类别显示;卡片详情有「来源」行,候选注明未审核不作依据', () => {
    const label = new Function('localStorage', 'document', `
      ${i18nJs}
      ${slice('function knowledgeSourceLabel', 'function knowledgeCardHtml')}
      return knowledgeSourceLabel;
    `)({ getItem: () => 'zh' }, { documentElement: { dataset: {} } }) as (card: { sourceClass?: string | null }) => string;
    expect(label({ sourceClass: 'agent_inferred' })).toBe('agent 自报');
    expect(label({ sourceClass: 'user_direct' })).toBe('人工直录');
    expect(label({ sourceClass: 'local_verified' })).toBe('本地验证');
    expect(label({})).toBe('来源未标注');
    const html = slice('function knowledgeCardHtml', 'function knowledgeFormHtml');
    expect(html).toContain("<dt>${tr('来源')}</dt><dd>${knowledgeSourceLabel(card)}");
    expect(html).toContain("tr('未审核,不作依据')");
  });
});

const FORM = {
  '#kcKind': 'decision',
  '#kcProblem': '选 SQLite 不选 Postgres',
  '#kcAction': '单机本地索引,零运维',
  '#kcPreconditions': '仅限单机',
  '#kcRepo': 'planofplan',
  '#kcVersionRange': '>=0.1',
  '#kcExpiresDays': '7',
  '#kcSources': 'req:claude:s9:1\n@session:{claude:s9}',
};

describe('经验卡页面请求能被 server 解析', () => {
  test('新建表单:字段完整落库为候选卡', async () => {
    const { store, page, click } = setup();
    const before = Date.now();
    const message = await click(FORM, '[data-kc-create]', (reader) => page.bindKnowledgeCreateForm(reader, { note: 'requirement capture' }));
    expect(message).toContain('已创建候选卡');
    const [card] = store.listKnowledgeCards({ view: 'candidate' });
    expect(card).toMatchObject({
      kind: 'decision',
      problem: '选 SQLite 不选 Postgres',
      action: '单机本地索引,零运维',
      preconditions: '仅限单机',
      repo: 'planofplan',
      versionRange: '>=0.1',
      sourceRefs: [
        { ref: 'req:claude:s9:1', note: 'requirement capture' },
        { ref: '@session:{claude:s9}', note: 'requirement capture' },
      ],
    });
    // 7 天后到期:落在点击前后两个时刻各加 7 天之间
    expect(card!.expiresAt).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
    expect(card!.expiresAt).toBeLessThanOrEqual(Date.now() + 7 * 86_400_000);
  });

  function withCard(dom: Record<string, unknown> = {}) {
    const ctx = setup(dom);
    const { id } = ctx.store.upsertKnowledgeCard({
      id: '', kind: 'decision', problem: 'p', action: 'a', preconditions: null, repo: null, scopePaths: [],
      repoRevision: null, versionRange: null, sourceRefs: [{ ref: 'req:claude:s9:1' }], counterexamples: [],
      status: 'candidate', reviewer: null, reviewedAt: null, expiresAt: null, createdAt: 0, updatedAt: 0,
    });
    const act = (button: string, values: Record<string, string> = {}) =>
      ctx.click(values, button, (reader) => ctx.page.bindKnowledgeReaderActions(reader, id));
    return { ...ctx, id, act, current: () => ctx.store.knowledgeCardById(id)! };
  }

  test('审核通过', async () => {
    const { act, current } = withCard();
    expect(await act('[data-kc-review]', { '#kcReviewer': 'chris' })).toBe('已审核通过。');
    expect(current()).toMatchObject({ status: 'reviewed', reviewer: 'chris' });
  });

  test('驳回与退回待审核', async () => {
    const { act, current } = withCard();
    expect(await act('[data-kc-reject]')).toContain('已驳回');
    expect(current().status).toBe('rejected');
    expect(await act('[data-kc-reopen]')).toBe('已退回待审核。');
    expect(current().status).toBe('candidate');
  });

  test('加反例', async () => {
    const { act, current } = withCard();
    expect(await act('[data-kc-counter]', { '#kcCounterText': '多机协作时不适用' })).toBe('已记录反例。');
    expect(current().counterexamples.map((cx) => cx.text)).toEqual(['多机协作时不适用']);
  });

  test.each([
    ['[data-kc-create]', '已创建候选卡'],
    ['[data-kc-review]', '已审核通过。'],
    ['[data-kc-reject]', '已驳回'],
    ['[data-kc-reopen]', '已退回待审核。'],
    ['[data-kc-counter]', '已记录反例。'],
  ])('%s 成功后,列表刷新重渲染不会抹掉提示', async (button, message) => {
    const reader = new FakeReader({ ...FORM, '#kcReviewer': 'chris', '#kcCounterText': '多机协作时不适用', '#kcResult': '', [button]: '' });
    const { page, id, settle } = withCard({
      knowledgeReader: reader,
      knowledgeList: { innerHTML: '', querySelectorAll: () => [] },
    });
    if (button === '[data-kc-create]') {
      page.bindKnowledgeCreateForm(reader);
    } else {
      page.openCard(id);
      page.bindKnowledgeReaderActions(reader, id);
    }
    reader.querySelector(button)!.click();
    await settle();
    expect(reader.renders).toBe(1);
    expect(reader.querySelector('#kcResult')!.textContent).toContain(message);
  });
});
