import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { registeredAdapters, getAdapter } from '../src/adapters/index.ts';

const read = (path: string) => readFileSync(new URL(`../web/${path}`, import.meta.url), 'utf8');
const html = read('index.html');
const appJs = read('app.js');
const i18nJs = read('i18n.js');
const enJs = read('i18n-en.js');

const CJK = /[\p{Script=Han}，。（）：；「」、！？“”]/u;

type I18n = {
  UI_LANG: string;
  UI_LOCALE: string;
  EN_TEXT: Record<string, string>;
  EN_SERVER_TEXT: Record<string, string>;
  tr: (source: string | TemplateStringsArray, ...values: unknown[]) => string;
  trc: (context: string, text: string) => string;
  trServer: (text: string) => string;
  saveLanguage: (lang: string) => boolean;
  htmlLang: string;
};

function load(saved: string | null, setItem: (key: string, value: string) => void = () => {}): I18n {
  const root = { lang: 'zh-CN', dataset: {} };
  const page = new Function('localStorage', 'document', `
    ${enJs.replace("'use strict';", '')}
    ${i18nJs.replace("'use strict';", '')}
    return { UI_LANG, UI_LOCALE, EN_TEXT, EN_SERVER_TEXT, tr, trc, trServer, saveLanguage };
  `)({ getItem: () => saved, setItem }, { documentElement: root });
  return { ...page, htmlLang: root.lang };
}

const en = load(null);
const zh = load('zh');

/** app.js 里 tr / trc 用到的全部 key,以及没有交给它们的中文。注释和正则不算文案。 */
function scanApp(source: string): { keys: string[]; untranslated: string[] } {
  const file = ts.createSourceFile('app.js', source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const keys: string[] = [];
  const untranslated: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isTaggedTemplateExpression(node) && node.tag.getText() === 'tr') {
      const { template } = node;
      if (ts.isNoSubstitutionTemplateLiteral(template)) {
        keys.push(template.text);
      } else {
        keys.push(template.templateSpans.reduce((key, span, i) => `${key}{${i}}${span.literal.text}`, template.head.text));
        template.templateSpans.forEach((span) => visit(span.expression));
      }
      return;
    }
    if (ts.isCallExpression(node) && ['tr', 'trc'].includes(node.expression.getText())) {
      // key 必须写成字面量,否则查不出漏译
      const parts = node.arguments.map((argument) => (ts.isStringLiteral(argument) ? argument.text : null));
      if (parts.includes(null)) untranslated.push(node.getText());
      else keys.push(parts.join('|'));
      return;
    }
    // 与服务端原文比较(如 w.note === '不限量')不是文案
    const compared = ts.isBinaryExpression(node.parent ?? node)
      && (node.parent as ts.BinaryExpression).operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken;
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node))
      && CJK.test(node.text) && !compared) untranslated.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { keys: keys.map((key) => key.trim()), untranslated };
}

/** index.html 里会被看到或读出的中文。 */
function scanHtml(source: string): string[] {
  const body = source.replace(/<script[\s\S]*?<\/script>|<!--[\s\S]*?-->/g, '');
  const texts = [...body.matchAll(/>([^<]+)</g)].map((match) => match[1]!);
  const attributes = [...body.matchAll(/(?:title|placeholder|aria-label)="([^"]*)"/g)].map((match) => match[1]!);
  return [...texts, ...attributes].filter((text) => CJK.test(text)).map((text) => text.trim());
}

const app = scanApp(appJs);
const page = scanHtml(html);
const hasEnglish = (key: string) => key in en.EN_TEXT || key.split('|').at(-1)! in en.EN_TEXT;

describe('界面语言', () => {
  test('首次打开是英文,保存过的选择优先,存坏的值忽略', () => {
    expect(en.UI_LANG).toBe('en');
    expect(en.htmlLang).toBe('en');
    expect(load('en').UI_LANG).toBe('en');
    expect(zh.UI_LANG).toBe('zh');
    expect(zh.htmlLang).toBe('zh-CN');
    expect(load('fr').UI_LANG).toBe('en');
  });

  test('切换按钮在顶栏,选择写进 localStorage;写不进去时报告失败', () => {
    expect(html).toContain('id="langToggle"');
    expect(appJs).toContain("getElementById('langToggle')");
    const saved: string[] = [];
    expect(load('en', (key, value) => { saved.push(`${key}=${value}`); }).saveLanguage('zh')).toBe(true);
    expect(saved).toEqual(['planofplan.lang.v1=zh']);
    expect(load('en', () => { throw new Error('quota'); }).saveLanguage('zh')).toBe(false);
  });

  test('译文先于 app.js 加载,静态页面在 app.js 之前译完', () => {
    const order = ['/i18n-en.js', '/i18n.js', '/styles.css', 'localizePage()', '/app.js'].map((part) => html.indexOf(part));
    expect(order.every((at) => at > 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe('译文完整', () => {
  test('app.js 里的中文都经过 tr / trc', () => {
    expect(app.keys.length).toBeGreaterThan(400);
    expect(app.untranslated).toEqual([]);
  });

  test('每一条界面文案都有英文', () => {
    expect(page.length).toBeGreaterThan(100);
    expect([...new Set([...app.keys, ...page])].filter((key) => !hasEnglish(key))).toEqual([]);
  });

  test('没有多余的译文', () => {
    const used = new Set([...app.keys, ...page]);
    const contexts = new Set([...html.matchAll(/data-i18n-context="([^"]+)"/g)].map((match) => match[1]!));
    const unused = Object.keys(en.EN_TEXT).filter((key) => {
      const [context, text] = key.split('|');
      return !used.has(key) && !(text !== undefined && contexts.has(context!) && used.has(text));
    });
    expect(unused).toEqual([]);
  });

  test('译文里没有中文,也没有会破坏 HTML 属性的双引号;变量编号对得上', () => {
    const numbers = (text: string) => new Set([...text.matchAll(/\{(\d+)/g)].map((match) => match[1]!));
    for (const [key, english] of [...Object.entries(en.EN_TEXT), ...Object.entries(en.EN_SERVER_TEXT)]) {
      expect(english).not.toMatch(CJK);
      expect(english).not.toContain('"');
      for (const number of numbers(english)) expect(numbers(key)).toContain(number);
      // 只允许原文里就有的标签
      for (const [tag] of english.matchAll(/<\/?(?:strong|code)>/g)) expect(key).toContain(tag);
    }
  });
});

describe('tr', () => {
  const minutes = 5;
  test('中文界面原样返回', () => {
    expect(zh.tr('正常运行')).toBe('正常运行');
    expect(zh.tr`${minutes} 分钟前`).toBe('5 分钟前');
    expect(zh.trc('field', '项目')).toBe('项目');
    expect(zh.trServer('周限额')).toBe('周限额');
    expect(zh.UI_LOCALE).toBe('zh-CN');
  });

  test('英文界面填变量、选单复数、保留首尾空白', () => {
    expect(en.tr`${minutes} 分钟前`).toBe('5m ago');
    expect(en.tr`${1} 个文件`).toBe('1 file');
    expect(en.tr`${2} 个文件`).toBe('2 files');
    expect(en.tr` 估算`).toBe(' estimated');
    // 变量里的 {0} 或 $& 是用户数据,不能被当成占位符
    expect(en.tr`失败:${'{0} $& {1}'}`).toBe('Failed: {0} $& {1}');
  });

  test('同词异义按语境取译文,没有专门译文时用通用的', () => {
    expect(en.tr('项目')).toBe('Projects');
    expect(en.trc('field', '项目')).toBe('Project');
    expect(en.trc('cards', '全部')).toBe('All');
  });

  test('没有译文时显示原文', () => {
    expect(en.tr('还没翻译的一句话')).toBe('还没翻译的一句话');
    expect(en.tr`还没翻译 ${1}`).toBe('还没翻译 1');
  });
});

describe('trServer', () => {
  test('每个 adapter 的凭据提示都有英文', () => {
    const slugs = registeredAdapters();
    expect(slugs.length).toBeGreaterThan(5);
    for (const slug of slugs) expect(en.trServer(getAdapter(slug)!.credentialHint ?? '')).not.toMatch(CJK);
  });

  test.each([
    ['5小时限额', '5-hour limit'],
    ['Spark·周限额', 'Spark · weekly limit'],
    ['5小时限额 45% · 2h5m 重置', '5-hour limit 45% · resets in 2h5m'],
    ['赠额 ¥1.00 · 充值 ¥2.00', 'Granted ¥1.00 · Topped up ¥2.00'],
    ['GLM 高峰', 'GLM peak'],
    ['Codex 鉴权失败(HTTP 401)：请运行 `codex` 重新登录', 'Codex sign-in failed (HTTP 401): run `codex` to sign in again'],
    ['Claude API 错误(HTTP 500)', 'Claude API error (HTTP 500)'],
    ['kimi: Kimi 网络错误：fetch failed', 'kimi: Kimi network error: fetch failed'],
    ['端点限流(HTTP 429)，服务端提示约 1 小时 5 分后恢复', 'Rate limited (HTTP 429); the server says to try again in about 1h 5m'],
    ['Claude Week 已用 90%(阈值 80%),12/25 05:00 重置', 'Claude Week used 90% (threshold 80%), resets 12/25 05:00'],
  ])('%s', (chinese, english) => {
    expect(en.trServer(chinese)).toBe(english);
  });

  test('不认识的文字原样返回,不会空白', () => {
    expect(en.trServer('修一下登录跳转')).toBe('修一下登录跳转');
    expect(en.trServer('plain text')).toBe('plain text');
    expect(en.trServer(null as never)).toBe(null as never);
  });
});
