import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const appJs = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');
const chartJs = readFileSync(new URL('../web/trace-chart.js', import.meta.url), 'utf8');
// 曲线的纯计算部分：页面里是全局 TraceChart，这里经 module.exports 直接调用
const traceChart = createRequire(import.meta.url)('../web/trace-chart.js') as {
  VIEWBOX_WIDTH: number;
  HEIGHT: number;
  promptParts: (bucket: unknown) => { kind: string; total: number; uncached: number; read: number; write: number };
  chart: (view: unknown, text: { label: () => string; title: (bucket: { calls: number }, index: number) => string; compaction: (turn: number) => string }) => string;
};

/** 服务端降采样后的一根柱:kind 是 split / cache-unknown / unknown。 */
interface Bucket { turn: number; calls: number; kind: string; inputTokens: number | null; cacheReadInputTokens: number | null; cacheCreationInputTokens: number | null; compacted: boolean }
const split = (turn: number, inputTokens: number, read: number, write: number, calls = 1, compacted = false): Bucket =>
  ({ turn, calls, kind: 'split', inputTokens, cacheReadInputTokens: read, cacheCreationInputTokens: write, compacted });
const cacheUnknown = (turn: number, inputTokens: number): Bucket =>
  ({ turn, calls: 1, kind: 'cache-unknown', inputTokens, cacheReadInputTokens: null, cacheCreationInputTokens: null, compacted: false });
const unknown = (turn: number): Bucket =>
  ({ turn, calls: 1, kind: 'unknown', inputTokens: null, cacheReadInputTokens: null, cacheCreationInputTokens: null, compacted: false });

const text = {
  label: () => 'label',
  title: (bucket: { calls: number }, index: number) => `bucket ${index + 1} <${bucket.calls} call(s)>`,
  compaction: (turn: number) => `compact "turn ${turn}"`,
};
const barsOf = (svg: string, name: string) => [...svg.matchAll(new RegExp(`class="tc-bar tc-${name}" x="([\\d.]+)" y="([\\d.]+)" width="([\\d.]+)" height="([\\d.]+)"`, 'g'))]
  .map((match) => match.slice(1).map(Number));
const xWithinViewbox = (svg: string) => [...svg.matchAll(/<(?:rect|line)[^>]*\b(?:x|x1)="([\d.]+)"/g)].every((match) => Number(match[1]) <= traceChart.VIEWBOX_WIDTH);

describe('会话轨迹的 prompt 曲线（INV-3625）', () => {
  test('三段都知道才拆:未命中 = 含缓存输入 − 缓存读 − 缓存写;合并过的柱按和画', () => {
    expect(traceChart.promptParts(split(1, 1_000, 700, 200))).toEqual({ kind: 'split', total: 1_000, uncached: 100, read: 700, write: 200 });
    expect(traceChart.promptParts(split(1, 50, 0, 0))).toEqual({ kind: 'split', total: 50, uncached: 50, read: 0, write: 0 });
    expect(traceChart.promptParts(split(1, 3_000, 2_000, 500, 3))).toEqual({ kind: 'split', total: 3_000, uncached: 500, read: 2_000, write: 500 });
  });

  test('未知不是 0:缓存拆分未知不画成全是未命中,用量未知不画成空柱;字段残缺的桶也按未知处理', () => {
    expect(traceChart.promptParts(cacheUnknown(1, 1_000))).toEqual({ kind: 'cache-unknown', total: 1_000, uncached: 0, read: 0, write: 0 });
    expect(traceChart.promptParts(unknown(1))).toEqual({ kind: 'unknown', total: 0, uncached: 0, read: 0, write: 0 });
    expect(traceChart.promptParts(null)).toEqual({ kind: 'unknown', total: 0, uncached: 0, read: 0, write: 0 });
    // 服务端说三段都知道,但数不全:不猜
    expect(traceChart.promptParts({ kind: 'split', inputTokens: 100, cacheReadInputTokens: null, cacheCreationInputTokens: 0 })).toEqual({ kind: 'unknown', total: 0, uncached: 0, read: 0, write: 0 });
    expect(traceChart.promptParts({ kind: 'cache-unknown', inputTokens: -5 })).toEqual({ kind: 'unknown', total: 0, uncached: 0, read: 0, write: 0 });
    // 缓存段超过总数时不画负高度的柱
    expect(traceChart.promptParts(split(1, 100, 150, 0))).toEqual({ kind: 'split', total: 150, uncached: 0, read: 150, write: 0 });
  });

  test('SVG:每根柱按最大值定高;未知的柱有自己的画法;压缩标记每个发生压缩的回合一条', () => {
    const chart = [
      split(1, 1_000, 700, 200),
      cacheUnknown(1, 400),
      unknown(2),
      split(2, 2_000, 0, 0),
      split(3, 500, 500, 0, 1, true),
    ];
    const svg = traceChart.chart({ chart }, text);
    expect(svg.startsWith('<svg class="tc-svg"')).toBe(true);
    expect(svg).toContain(`viewBox="0 0 ${traceChart.VIEWBOX_WIDTH} ${traceChart.HEIGHT}"`);
    expect(xWithinViewbox(svg)).toBe(true);

    // 第一根:自下而上 未命中 100 / 缓存读 700 / 缓存写 200,总高 = 1000 / 2000 × 内高
    const inner = traceChart.HEIGHT - 8;
    const h = (tokens: number) => (tokens / 2_000) * inner;
    expect(barsOf(svg, 'uncached')[0]![1]).toBeCloseTo(traceChart.HEIGHT - 4 - h(100), 2);
    expect(barsOf(svg, 'read')[0]![3]).toBeCloseTo(h(700), 5);
    expect(barsOf(svg, 'write')[0]![3]).toBeCloseTo(h(200), 5);
    expect(barsOf(svg, 'cache-unknown')).toHaveLength(1);
    expect(barsOf(svg, 'cache-unknown')[0]![3]).toBe(inner);
    expect(barsOf(svg, 'unknown')).toHaveLength(1);
    // 悬停区每根柱一个
    expect([...svg.matchAll(/class="tc-hit"/g)]).toHaveLength(5);
    // 只有回合 3 压缩过:一条标记,画在它那根柱的左沿
    const compact = [...svg.matchAll(/class="tc-compact" x1="([\d.]+)" x2="([\d.]+)"/g)].map((match) => [Number(match[1]), Number(match[2])]);
    const slot = (traceChart.VIEWBOX_WIDTH - 8) / 5;
    expect(compact).toEqual([[4 + 4 * slot, 4 + 4 * slot]]);
    // 三根拆分的柱一共 2 + 0 + 2 = 4 段(第四根读与写都是 0,不画;第五根未命中是 0,不画)
    expect(barsOf(svg, 'uncached')).toHaveLength(2);
    expect(barsOf(svg, 'read')).toHaveLength(2);
    expect(barsOf(svg, 'write')).toHaveLength(1);
  });

  test('同一回合压缩过、跨多根柱时只画一条;标题经转义;没有数据也给出合法的 SVG', () => {
    const svg = traceChart.chart({ chart: [split(1, 10, 0, 0, 1, true), split(1, 10, 0, 0, 1, true)] }, text);
    expect([...svg.matchAll(/class="tc-compact"/g)]).toHaveLength(1);
    expect(svg).toContain('<title>bucket 1 &lt;1 call(s)&gt;</title>');
    expect(svg).toContain('<title>compact &quot;turn 1&quot;</title>');
    expect(traceChart.chart({ chart: [] }, text)).not.toContain('tc-compact');
    expect(traceChart.chart(null, text)).toBe(traceChart.chart({ chart: [] }, text));
    expect(traceChart.chart({ chart: [{ turn: 1, calls: 4, kind: 'split', inputTokens: 40, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, compacted: false }] }, text)).toContain('&lt;4 call(s)&gt;');
  });

  test('曲线脚本在 app.js 之前加载,会话详情经全局 TraceChart 画图;SVG 用到的 class 都有样式,脚本里没有颜色值也没有界面文字', () => {
    const chartAt = html.indexOf('<script src="/trace-chart.js"></script>');
    expect(chartAt).toBeGreaterThan(html.indexOf('<script src="/quota-history.js"></script>'));
    expect(chartAt).toBeLessThan(html.indexOf('<script src="/app.js"></script>'));
    expect(appJs).toContain('TraceChart.chart(view, text)');
    expect(appJs).toContain('/trace?limit=');
    expect(appJs).toContain('id="sessionTrace"');
    // 概览读聚合数;续读同时支持下一页回合与同一回合内的调用
    expect(appJs).toContain('view.overview.turns');
    expect(appJs).toContain('data-trace-call=');
    expect(appJs).toContain('call_offset=');
    expect(appJs).not.toContain('series.calls');
    // SVG 实际用到的 class(class 名是拼出来的,所以从输出里收)都有样式
    const every = traceChart.chart({
      chart: [split(1, 10, 4, 2), cacheUnknown(1, 10), unknown(2), split(2, 10, 0, 0, 1, true)],
    }, text);
    const names = [...new Set([...every.matchAll(/\b(tc-[\w-]+)/g)].map((match) => match[1]))].sort();
    expect(names).toEqual(['tc-bar', 'tc-cache-unknown', 'tc-compact', 'tc-hit', 'tc-read', 'tc-svg', 'tc-uncached', 'tc-unknown', 'tc-write']);
    for (const name of names) expect(css).toContain(`.${name} `);
    // 图例色块与曲线用同一组 token
    for (const name of ['sw-uncached', 'sw-read', 'sw-write', 'sw-cache-unknown', 'sw-unknown', 'sw-compact']) {
      expect(appJs).toContain(`class="${name}"`);
      expect(css).toContain(`.trace-legend .${name} `);
    }
    expect(css).toContain('.tc-svg {');
    expect(chartJs).not.toMatch(/['":]#[0-9a-f]{6}\b|rgba?\(/i);
    // 模块里不写界面文字:注释之外没有中文(文案由 app.js 译好传入,受上面的译文检查约束)
    expect(chartJs.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')).not.toMatch(/\p{Script=Han}/u);
  });
});
