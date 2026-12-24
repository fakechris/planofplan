import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createServer } from '../src/server.ts';
import { openMemoryDb } from '../src/db.ts';
import { DEFAULT_PLANS } from '../src/config.ts';

// 页面代码 → 真实 server:直接执行 app.js 里的 request() 与经验卡段落,
// 点击按钮后看 store 的结果,保证两端对请求体的约定一致。
const appJs = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');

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
};

class FakeElement {
  textContent = '';
  private onClick: (() => unknown) | null = null;
  constructor(public value = '') {}
  addEventListener(_type: string, handler: () => unknown) { this.onClick = handler; }
  click() { this.onClick?.(); }
}

function setup() {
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
  const page = new Function('fetch', 'document', `
    ${slice('async function request(path', 'async function load(')}
    ${slice('let latestKnowledge = null;', '// 需求详情 → 沉淀经验卡')}
    return { bindKnowledgeReaderActions, bindKnowledgeCreateForm };
  `)(browserFetch, { getElementById: () => null }) as PageCode;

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
    await Promise.all(pending);
    await Bun.sleep(0); // 等页面把结果写进 #kcResult
    return result.textContent;
  }
  return { store, page, click };
}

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
    expect(card!.expiresAt).toBeGreaterThan(Date.now());
  });

  function withCard() {
    const ctx = setup();
    const { id } = ctx.store.upsertKnowledgeCard({
      id: '', kind: 'decision', problem: 'p', action: 'a', preconditions: null, repo: null, scopePaths: [],
      repoRevision: null, versionRange: null, sourceRefs: [{ ref: 'req:claude:s9:1' }], counterexamples: [],
      status: 'candidate', reviewer: null, reviewedAt: null, expiresAt: null, createdAt: 0, updatedAt: 0,
    });
    const act = (button: string, values: Record<string, string> = {}) =>
      ctx.click(values, button, (reader) => ctx.page.bindKnowledgeReaderActions(reader, id));
    return { act, current: () => ctx.store.knowledgeCardById(id)! };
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
});
