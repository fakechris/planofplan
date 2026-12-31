import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const appJs = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');
// 配额历史折线的纯计算部分：页面里是全局 QuotaHistoryChart，这里经 module.exports 直接调用
const quotaHistoryJs = readFileSync(new URL('../web/quota-history.js', import.meta.url), 'utf8');
const quotaHistoryChart = createRequire(import.meta.url)('../web/quota-history.js') as {
  segments: (points: number[][], gapMs: number) => number[][][];
  chart: (series: { window: string; gapMs: number; points: number[][] }, view: { from: number; to: number; height?: number }) => string;
  nearest: (points: number[][], t: number) => number[] | null;
  shouldFetch: (
    state: { days: number; data: { days: number } | null; fetchedAt: number; failedAt: number; error: string | null; loadingDays: number | null },
    now: number,
  ) => boolean;
};
const scripts = appJs + quotaHistoryJs;

describe('dashboard shell', () => {
  test('keeps the runtime hooks required by app.js', () => {
    for (const id of [
      'buildIdentity',
      'connectionState',
      'generatedAt',
      'refreshBtn',
      'startupToggle',
      'summary',
      'usageScanBtn',
      'usageDays',
      'usageReport',
      'sessionList',
      'sessionReader',
      'sessionSearch',
      'sessionProvider',
      'sessionProject',
      'sessionViewList',
      'sessionViewProjects',
      'grid',
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
  });

  test('预测只计算不渲染，时间进度参考线保留', () => {
    expect(html).toContain('pace-marker');
    expect(html).not.toContain('forecast-marker');
    expect(html).not.toContain('win-forecast');
    expect(appJs).toContain('timePacePercentage');
    expect(appJs).not.toContain('forecastText');
    expect(appJs).not.toContain('forecastProjectedPercentage');
    expect(appJs).not.toContain('MIN_FORECAST_DIVERGENCE_PCT');
    expect(appJs).not.toContain('百分点/小时');
    expect(appJs).not.toContain('置信度');
  });

  test('设置入口由 adapter 能力驱动，不维护 provider 白名单', () => {
    // manualKey 来自后端 adapter 能力（默认支持）；一旦回退成硬编码
    // adapter 列表，新 provider 会再次出现「没有 key 配置入口」的遗漏。
    expect(appJs).toContain('p.manualKey');
    expect(appJs).not.toContain("['glm', 'minimax', 'factory']");
  });

  test('INV-2320: 需求页/计划页的筛选下推服务端,下拉框吃服务端 facet,不在截断后的行上筛选', () => {
    // 接口默认只返回前 500/300 条:下拉框选项必须来自按整个时间窗口算的服务端 facet,
    // 筛选必须交给服务端(先筛选后分页)。回到「用返回行汇总 + 前端筛选」就会丢项目。
    expect(appJs).toContain('fill(projectSel, toFacets(data.byProject)');
    expect(appJs).toContain('fill(repoSel, toFacets(data.byRepo)');
    expect(appJs).toContain('fill(kindSel, toFacets(data.byKind)');
    expect(appJs).toContain("addEventListener('change', () => { void refreshRequirements(); });");
    expect(appJs).toContain("addEventListener('change', () => { void refreshPlans(); });");
    expect(appJs).not.toContain("addEventListener('change', renderRequirements)");
    expect(appJs).not.toContain("addEventListener('change', renderPlans)");
    expect(appJs).not.toContain('(item.repoNames || []).includes(project)');
    expect(appJs).not.toContain('planRepoName(plan) === repo');
    // 保留上限:两页都不改成全量加载;过期响应丢弃
    expect(appJs).not.toMatch(/api\/(requirements|planfiles)\?[^`]*limit=0/);
    expect(appJs).toContain('if (seq !== requirementsRequestSeq) return;');
    expect(appJs).toContain('if (seq !== plansRequestSeq) return;');
    // 分组视图按实际展示的行数计「还有 N 个」:默认响应被截断时,一个项目装进来的行可能少于配额
    expect(appJs).toContain('const shown = Math.min(take, items.length);');
    expect(appJs).toContain('该项目还有 ${groupTotal - shown} 个');
    // 请求期间被筛选排除的条目,其迟到的详情不盖回占位
    expect(appJs).toContain("if (latestRequirements && !(latestRequirements.requirements || []).some((item) => item.id === id)) return;");
    expect(appJs).toContain("if (latestPlans && !(latestPlans.plans || []).some((plan) => plan.id === id)) return;");
  });
});

describe('Lumen 设计规范', () => {
  test('深浅主题可从顶栏切换,已保存的选择在样式表加载前套用', () => {
    expect(html).toContain('id="themeToggle"');
    expect(html.indexOf("localStorage.getItem('lumen-theme')")).toBeGreaterThan(-1);
    expect(html.indexOf("localStorage.getItem('lumen-theme')")).toBeLessThan(html.indexOf('/styles.css'));
    expect(appJs).toContain("const THEME_KEY = 'lumen-theme'");
    expect(appJs).toContain('localStorage.setItem(THEME_KEY, next)');
  });

  test('首屏主题:先用保存过的选择,没有就跟随系统', () => {
    const boot = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
    const first = (saved: string | null, systemDark: boolean) => {
      const dataset = { theme: '' };
      new Function('localStorage', 'matchMedia', 'document', boot)(
        { getItem: () => { if (saved === 'blocked') throw new Error('storage disabled'); return saved; } },
        () => ({ matches: systemDark }),
        { documentElement: { dataset } },
      );
      return dataset.theme;
    };
    expect(first(null, true)).toBe('dark');
    expect(first(null, false)).toBe('light');
    expect(first('light', true)).toBe('light');
    expect(first('dark', false)).toBe('dark');
    expect(first('blocked', true)).toBe('dark');
  });

  test('圆角来自 token,动效不移动元素', () => {
    const components = css.slice(css.indexOf('── buttons'));
    // 2–3px 只用于图例色块和细进度条
    expect([...components.matchAll(/border-radius:\s*([4-9]|1\d)px/g)].map((match) => match[0])).toEqual([]);
    expect(css).not.toMatch(/transition:[^;]*transform|translate[XY]?\(|scale\(/);
  });

  test('间距走 4px 网格,Lumen 组件自己的内边距只写在 token 里', () => {
    const rules = css.slice(css.indexOf('── base')).replace(/\/\*[\s\S]*?\*\//g, '');
    const offGrid = [...rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selector, body]) =>
      [...body!.matchAll(/(?:^|[;\s])((?:padding|margin|gap|row-gap|column-gap)(?:-\w+)?):\s*([^;]+)/g)]
        .filter(([, , value]) => [...value!.matchAll(/(\d*\.?\d+)px/g)].some(([, px]) => Number(px) % 4 !== 0))
        .map(([, property, value]) => `${selector!.trim()} ${property}: ${value!.trim()}`));
    // 1px 是用底色画出的分隔线,3px 是柱状图的柱间距
    expect(offGrid).toEqual([
      '.summary gap: 1px',
      '.usage-topline gap: 1px',
      '.usage-grid gap: 1px',
      '.rh-timeline gap: 3px',
      '.rh-bar-labels gap: 3px',
    ]);
  });

  test('下拉框用 Lumen 的箭头,两套主题各一个,没有规则把它盖掉', () => {
    expect(css).toMatch(/\nselect \{[^}]*appearance: none;[^}]*background-image: var\(--select-arrow\)/);
    const arrows = [...css.matchAll(/--select-arrow: url\("([^"]+)"\)/g)].map((match) => decodeURIComponent(match[1]!));
    const tertiary = [...css.matchAll(/--text-tertiary: (#\w+)/g)].map((match) => match[1]!);
    expect(arrows.map((svg) => svg.match(/stroke='(#\w+)'/)?.[1])).toEqual(tertiary);
    // 后面更具体的规则若用 background 简写,会清掉 background-image
    const later = css.slice(css.search(/\nselect \{/));
    for (const [, selector, body] of later.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (/(^|[\s,])select\b/.test(selector!.trim())) expect(body).not.toMatch(/background:/);
    }
  });

  test('样式表声明的字体文件都随页面提供', () => {
    const urls = [...css.matchAll(/url\('(\/fonts\/[^']+)'\)/g)].map((match) => match[1]!);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(existsSync(new URL(`../web${url}`, import.meta.url))).toBe(true);
  });

  test('颜色只来自 token:没有未定义的变量,组件规则和脚本里没有硬编码颜色', () => {
    const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]!));
    for (const [, name] of (css + scripts + html).matchAll(/var\((--[\w-]+)/g)) expect(defined).toContain(name!);
    const components = css.slice(css.indexOf('── base')).replace(/\/\*[\s\S]*?\*\//g, '');
    // 弹窗遮罩是唯一例外:压暗整页,两套主题相同
    const colors = [...components.matchAll(/#[0-9a-f]{3,8}\b|rgba?\([^)]*\)/gi)].map((match) => match[0]);
    expect(colors).toEqual(['rgba(0, 0, 0, 0.74)']);
    expect(scripts).not.toMatch(/['":]#[0-9a-f]{6}\b|rgba?\(/i);
  });

  test('界面图标用 Lumen 图标,不用 emoji', () => {
    expect(scripts + html).not.toMatch(/\p{Emoji_Presentation}|[☀⚙⚠⏸★✓✗]/u);
  });

  test('主按钮与选中的标签页用品牌强调色', () => {
    expect(css).toMatch(/\.button-primary \{[^}]*background: var\(--accent\)/);
    expect(css).toMatch(/\.tabs button\[aria-selected="true"\] \{[^}]*border-bottom-color: var\(--accent\)/);
  });
});

describe('配额历史折线（INV-3564）', () => {
  const MINUTE = 60_000;
  const points = [
    [0, 10, 0, 20, 5],
    [1 * MINUTE, 20, 10, 30, 5],
    [5 * MINUTE, 100, 90, 100, 5],
    [6 * MINUTE, 0, 0, 10, 5],
  ];

  test('相邻两点间隔超过 gapMs 处断线：不插值，各段分别成路', () => {
    // gapMs = 90 秒：第 2、3 点之间空了 4 分钟，是数据空洞
    expect(quotaHistoryChart.segments(points, 1.5 * MINUTE)).toEqual([
      [points[0], points[1]],
      [points[2], points[3]],
    ]);
    // 间隔恰好等于 gapMs 不算空洞
    expect(quotaHistoryChart.segments(points, 4 * MINUTE)).toEqual([points]);
    // 孤立的单点保留成一段
    expect(quotaHistoryChart.segments([points[0]!], 1)).toEqual([[points[0]]]);
    expect(quotaHistoryChart.segments([], 1)).toEqual([]);
  });

  test('nearest 取时间上最近的点；没有点时返回 null', () => {
    expect(quotaHistoryChart.nearest(points, 3 * MINUTE)).toEqual(points[1]);
    expect(quotaHistoryChart.nearest(points, 3.1 * MINUTE)).toEqual(points[2]);
    expect(quotaHistoryChart.nearest([], 0)).toBeNull();
  });

  test('SVG：0–100% 固定纵轴，均值折线与最小—最大区间带，每段各一条路，颜色只靠 class', () => {
    const svg = quotaHistoryChart.chart({ window: 'weekly', gapMs: 1.5 * MINUTE, points }, { from: 0, to: 10 * MINUTE, height: 56 });
    expect(svg).toContain('class="qh-grid"');
    expect(svg.match(/class="qh-line"/g)).toHaveLength(2);
    expect(svg.match(/class="qh-band"/g)).toHaveLength(2);
    // 高 56、上下各留 4px：100% 在 y=4，0% 在 y=52，10% 在 y=4+48×0.9=47.2；
    // 时间 0 在最左（x=0），1 分钟在 10 分钟范围的 10% 处（x=100）
    expect(svg).toMatch(/M0\.0 47\.2 L100\.0 42\.4/);
    // 5 分钟处的 100% 在图顶（y=4）、横坐标 50% 处；6 分钟处的 0% 在图底（y=52）、横坐标 60% 处
    expect(svg).toMatch(/M500\.0 4\.0 L600\.0 52\.0/);
    expect(svg).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    expect(svg).toContain('preserveAspectRatio="none"');
  });

  test('纵轴标签的内边距与图顶图底的留白一致：标签的竖直中心正好落在网格线上', () => {
    const svg = quotaHistoryChart.chart({ window: 'weekly', gapMs: 1.5 * MINUTE, points }, { from: 0, to: 10 * MINUTE, height: 56 });
    // 网格线按 0% / 50% / 100% 的顺序画出，所以 y 是从图底到图顶
    expect([...svg.matchAll(/class="qh-grid"[^>]*y1="([\d.]+)"/g)].map((match) => match[1])).toEqual(['52.0', '28.0', '4.0']);
    // 标签是零高度的行、两端对齐，所以内边距就是它与网格线的偏移
    expect(css.match(/\.qh-axis \{[^}]*\}/)?.[0]).toContain('padding: 4px 0;');
  });

  test('SVG：孤立的单点画成一个圆点，不画区间带', () => {
    const svg = quotaHistoryChart.chart({ window: 'weekly', gapMs: 1, points: [points[0]!] }, { from: 0, to: 10 * MINUTE, height: 56 });
    expect(svg.match(/class="qh-line qh-dot"/g)).toHaveLength(1);
    expect(svg).not.toContain('qh-band');
  });

  test('取数策略：同范围数据 5 分钟内用缓存，失败后 30 秒内不重发，在途的请求不重复发', () => {
    const state = { open: true, days: 7, data: null, fetchedAt: 0, failedAt: 0, error: null, seq: 0, loadingDays: null };
    const data = (days: number) => ({ days, from: 0, to: 0, bucketMs: 0, series: [] });
    const now = 1_000_000;

    // 还没取过、也没在途 → 取
    expect(quotaHistoryChart.shouldFetch(state, now)).toBe(true);
    // 同范围的数据 5 分钟内 → 用缓存；满 5 分钟 → 刷新
    const fresh = { ...state, data: data(7), fetchedAt: now - 4 * MINUTE };
    expect(quotaHistoryChart.shouldFetch(fresh, now)).toBe(false);
    expect(quotaHistoryChart.shouldFetch({ ...fresh, fetchedAt: now - 5 * MINUTE }, now)).toBe(true);
    // 同范围的请求在途 → 不重复发
    expect(quotaHistoryChart.shouldFetch({ ...state, loadingDays: 7 }, now)).toBe(false);
    // 切了范围 → 旧范围的数据再新也要取
    expect(quotaHistoryChart.shouldFetch({ ...fresh, days: 30 }, now)).toBe(true);
    // 上一轮失败：卡片每 30 秒重渲染一次，失败后 30 秒内不重发，过了再试
    const failed = { ...state, error: 'HTTP 500', failedAt: now - 29_000 };
    expect(quotaHistoryChart.shouldFetch(failed, now)).toBe(false);
    expect(quotaHistoryChart.shouldFetch({ ...failed, failedAt: now - 30_000 }, now)).toBe(true);
    // 刷新失败、手里还有同范围的数据：同样退避，退避期间继续显示旧数据
    expect(quotaHistoryChart.shouldFetch({ ...fresh, error: 'HTTP 500', failedAt: now - 10_000 }, now)).toBe(false);
  });

  test('折线脚本在 app.js 之前加载，卡片经全局 QuotaHistoryChart 使用它', () => {
    const historyAt = html.indexOf('<script src="/quota-history.js"></script>');
    expect(historyAt).toBeGreaterThan(-1);
    expect(historyAt).toBeLessThan(html.indexOf('<script src="/app.js"></script>'));
    expect(appJs).toContain('QuotaHistoryChart.');
    expect(appJs).toContain('/api/quota/history?plans=');
    // 取数时机只由上面测过的 shouldFetch 决定；失败要记下时间，退避才有依据
    expect(appJs).toContain('QuotaHistoryChart.shouldFetch(');
    expect(appJs).toContain('state.failedAt = Date.now()');
  });

  test('读数里的百分比只带一个 %：fmtQuotaPercent 的返回值已经带了，模板里不再补', () => {
    // 改成 tr`` 模板时曾在这里多写了一个 %，中英文界面都显示成「6.6%%」
    expect(appJs).not.toMatch(/fmtQuotaPercent\([^()]*\)}%/);
    expect(appJs).toContain('均值 ${fmtQuotaPercent(point[1])} · ${fmtQuotaPercent(point[2])}–${fmtQuotaPercent(point[3])}');
  });
});

describe('Token 页披露无价部分与价格来源（INV-3954 / INV-3955）', () => {
  const slice = (from: string, to: string) => appJs.slice(appJs.indexOf(from), appJs.indexOf(to));
  const enJs = readFileSync(new URL('../web/i18n-en.js', import.meta.url), 'utf8');
  const i18nJs = readFileSync(new URL('../web/i18n.js', import.meta.url), 'utf8');

  /** 用页面自己的 tr 与渲染函数渲染一份报表:只替换 document 与算时间差的 fmtAgo。 */
  const render = (report: Record<string, unknown>, lang: 'en' | 'zh'): string => new Function('localStorage', `
    const el = { innerHTML: '' };
    const document = { getElementById: (id) => (id === 'usageReport' ? el : null), documentElement: { lang: '', dataset: {} } };
    ${enJs.replace("'use strict';", '')}
    ${i18nJs.replace("'use strict';", '')}
    ${slice('function groupedNumber(', '// /plans 拖拽排序')}
    ${slice('function escapeHtml(', '/** 限流冷却')}
    const fmtAgo = () => '';
    ${slice('function fmtTokens(', 'function renderSummary(')}
    renderUsage(${JSON.stringify(report)});
    return el.innerHTML;
  `)({ getItem: () => lang, setItem: () => {} });

  const row = (key: string, model: string, totalTokens: number, estimatedCostUsd: number | null, costUnknownRecords: number, costUnknownTokens: number) => ({
    key, provider: 'codex', model, recordCount: 1, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0,
    outputTokens: 0, reasoningOutputTokens: 0, totalTokens, billableTokens: null, estimatedCostUsd,
    costUnknownRecords, costUnknownTokens, source: 'local', confidence: 'measured',
  });
  const report = (totals: Record<string, unknown>): Record<string, unknown> => ({
    generatedAt: 1, since: 1, until: 2, recordCount: 3, sources: [], daily: [], providers: [], byPlan: [],
    totals: {
      recordCount: 3, inputTokens: 10, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 5,
      reasoningOutputTokens: 0, totalTokens: 15, billableTokens: null, ...totals,
    },
    models: [
      row('a', 'gpt-6.3-astra', 1000, null, 1, 1000),
      row('b', 'gpt-6.1-sol', 2000, 0.5, 1, 500),
    ],
  });

  test('有无价记录:合计带 + 后缀与括注,模型行带 title 说明;没有时页面与之前逐字相同', () => {
    const zh = render(report({ estimatedCostUsd: 405.22, costUnknownRecords: 57_828, costUnknownTokens: 8_330_000_000 }), 'zh');
    expect(zh).toContain('<span>估算成本(另有 8.33B tokens 价格未知)</span><strong title="另有 8.33B tokens(57,828 行)价格未知,未计入">$405.22+</strong>');
    expect(zh).toContain('<span title="另有 1.0K tokens(1 行)价格未知,未计入">--</span>');
    expect(zh).toContain('<span title="另有 500 tokens(1 行)价格未知,未计入">$0.50+</span>');
    const en = render(report({ estimatedCostUsd: 405.22, costUnknownRecords: 57_828, costUnknownTokens: 8_330_000_000 }), 'en');
    expect(en).toContain('<span>Estimated cost (8.33B tokens with unknown price)</span><strong title="8.33B tokens (57,828 rows) have no known price and are not included">$405.22+</strong>');
    expect(en).toContain('<span title="1.0K tokens (1 row) have no known price and are not included">--</span>');
  });

  test('全部无价:合计显示 -- 并带说明;全部有价:不加任何标记', () => {
    const allUnknown = render(report({ estimatedCostUsd: null, costUnknownRecords: 2, costUnknownTokens: 3000 }), 'zh');
    expect(allUnknown).toContain('<span>估算成本(另有 3.0K tokens 价格未知)</span><strong title="另有 3.0K tokens(2 行)价格未知,未计入">--</strong>');
    const priced = render({
      ...report({ estimatedCostUsd: 12, costUnknownRecords: 0, costUnknownTokens: 0 }),
      models: [row('b', 'gpt-6.1-sol', 2000, 12, 0, 0)],
    }, 'zh');
    expect(priced).toContain('<span>估算成本</span><strong>$12.00</strong>');
    expect(priced).toContain('<td>$12.00</td>');
    expect(priced).not.toContain('title="另有');
    expect(priced).not.toContain('+</strong>');
  });

  test('美元里有家族兜底价时:合计与模型行带 ~ 后缀与说明,与无价标记并存 (INV-3955)', () => {
    const totals = {
      estimatedCostUsd: 405.22, costFamilyRecords: 1_200, costFamilyTokens: 9_000_000, costFamilyUsd: 75.8,
      costUnknownRecords: 57_828, costUnknownTokens: 8_330_000_000,
    };
    const fallbackRow = { ...row('c', 'kimi-k2-fallback', 500, 0.5, 0, 0), costFamilyRecords: 1, costFamilyTokens: 500, costFamilyUsd: 0.5 };
    const zh = render({ ...report(totals), models: [row('b', 'gpt-6.1-sol', 2000, 1.5, 0, 0), fallbackRow] }, 'zh');
    expect(zh).toContain('<span>估算成本(其中 $75.80 按家族兜底价)(另有 8.33B tokens 价格未知)</span><strong title="其中 $75.80 按家族兜底价估算,模型不在 LiteLLM 快照里; 另有 8.33B tokens(57,828 行)价格未知,未计入">$405.22~+</strong>');
    // 快照价的行不加任何标记;兜底价的行带 ~ 与说明
    expect(zh).toContain('<td>$1.50</td>');
    expect(zh).toContain('<td><span title="其中 $0.50 按家族兜底价估算,模型不在 LiteLLM 快照里">$0.50~</span></td>');
    const en = render({ ...report(totals), models: [fallbackRow] }, 'en');
    expect(en).toContain('<span>Estimated cost ($75.80 from family fallback prices) (8.33B tokens with unknown price)</span><strong title="$75.80 of this is estimated from family fallback prices; the model is not in the LiteLLM snapshot; 8.33B tokens (57,828 rows) have no known price and are not included">$405.22~+</strong>');
  });

  test('只有家族兜底价、没有无价记录:只出现 ~ 与兜底说明', () => {
    const html = render(report({ estimatedCostUsd: 2, costFamilyRecords: 1, costFamilyTokens: 500, costFamilyUsd: 1, costUnknownRecords: 0, costUnknownTokens: 0 }), 'zh');
    expect(html).toContain('<span>估算成本(其中 $1.00 按家族兜底价)</span><strong title="其中 $1.00 按家族兜底价估算,模型不在 LiteLLM 快照里">$2.00~</strong>');
  });
});
