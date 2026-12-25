import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const appJs = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');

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
    for (const [, name] of (css + appJs + html).matchAll(/var\((--[\w-]+)/g)) expect(defined).toContain(name!);
    const components = css.slice(css.indexOf('── base')).replace(/\/\*[\s\S]*?\*\//g, '');
    // 弹窗遮罩是唯一例外:压暗整页,两套主题相同
    const colors = [...components.matchAll(/#[0-9a-f]{3,8}\b|rgba?\([^)]*\)/gi)].map((match) => match[0]);
    expect(colors).toEqual(['rgba(0, 0, 0, 0.74)']);
    expect(appJs).not.toMatch(/['":]#[0-9a-f]{6}\b|rgba?\(/i);
  });

  test('界面图标用 Lumen 图标,不用 emoji', () => {
    expect(appJs + html).not.toMatch(/\p{Emoji_Presentation}|[☀⚙⚠⏸★✓✗]/u);
  });

  test('主按钮与选中的标签页用品牌强调色', () => {
    expect(css).toMatch(/\.button-primary \{[^}]*background: var\(--accent\)/);
    expect(css).toMatch(/\.tabs button\[aria-selected="true"\] \{[^}]*border-bottom-color: var\(--accent\)/);
  });
});
