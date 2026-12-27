/* planofplan 前端：provider 级 quota command center（无构建，vanilla JS） */
'use strict';

const STATUS_TEXT = {
  ok: tr('正常运行'),
  stale: tr('数据过期'),
  error: tr('拉取失败'),
  not_configured: tr('待配置'),
  auth_error: tr('凭据失效'),
  unavailable: tr('未接入'),
};

const BROWSER_NAMES = {
  safari: 'Safari',
  chrome: 'Chrome',
  firefox: 'Firefox',
  brave: 'Brave',
  arc: 'Arc',
  chromium: 'Chromium',
  comet: 'Comet',
  dia: 'Dia',
};

/** Lumen 图标集(24px 网格、1.8 描边、currentColor),代替颜色随系统变化的 emoji。 */
const LUMEN_ICONS = {
  sun: '<circle cx="12" cy="12" r="3.5"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/>',
  moon: '<path d="M20 15.2A8.6 8.6 0 0 1 8.8 4a8.7 8.7 0 1 0 11.2 11.2Z"/>',
  alert: '<path d="M12 3 2.8 19h18.4L12 3Z"/><path d="M12 9v4M12 16.5v.1"/>',
  check: '<path d="m5 12.5 4.3 4.2L19 7"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5V12l3 2"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  star: '<path d="m12 3.5 2.6 5.27 5.82.85-4.21 4.1.99 5.8L12 16.78l-5.2 2.74.99-5.8-4.21-4.1 5.82-.85L12 3.5Z"/>',
};

function lumenIcon(name) {
  return `<svg class="lm-icon" viewBox="0 0 24 24" aria-hidden="true">${LUMEN_ICONS[name]}</svg>`;
}

// ── 主题切换(Lumen ThemeToggle):Vault 深色 ⇄ Atelier 浅色 ──────────
// 保存过的选择由 index.html 的启动脚本在首屏绘制前套用。
const THEME_KEY = 'lumen-theme';

function currentTheme() {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function renderThemeToggle() {
  const btn = document.getElementById('themeToggle');
  if (!btn) return;
  const dark = currentTheme() === 'dark';
  btn.innerHTML = lumenIcon(dark ? 'sun' : 'moon');
  btn.title = dark ? tr('切换到浅色主题') : tr('切换到深色主题');
  btn.setAttribute('aria-label', btn.title);
}

document.getElementById('themeToggle')?.addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    /* localStorage 不可用:本次仍切换,只是不记住 */
  }
  renderThemeToggle();
});
renderThemeToggle();

// ── 语言切换:English ⇄ 中文 ──────────────────────────────────────
// 译文在 i18n-en.js,选择逻辑在 i18n.js。文案散落在各处渲染函数里,换语言直接重载页面。
document.getElementById('langToggle')?.addEventListener('click', () => {
  if (saveLanguage(UI_LANG === 'zh' ? 'en' : 'zh')) location.reload();
});

let latestOverview = null;
let latestBuildInfo = null;
let latestUsage = null;
let latestSessions = null;
let openSessionId = null;
let sessionVisibleCount = 40;
let sessionIndexPollTimer = null;
let sessionView = 'list';

function fmtTime(ms, withSeconds = false) {
  if (ms == null) return '--';
  const d = new Date(ms);
  return new Intl.DateTimeFormat(UI_LOCALE, {
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
  }).format(d);
}

function fmtCountdown(resetAt, now) {
  if (resetAt == null) return tr('恢复时间未知');
  const diff = resetAt - now;
  if (diff <= 0) return tr('已恢复');
  const totalMinutes = Math.max(1, Math.ceil(diff / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return tr`${minutes}分钟后`;
  if (hours < 24) return tr`${hours}小时${minutes}分钟后`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours > 0 ? tr`${days}天${restHours}小时后` : tr`${days}天后`;
}

function fmtAgo(ms, now) {
  if (ms == null) return '';
  const diff = Math.max(0, now - ms);
  const m = Math.round(diff / 60_000);
  if (m < 1) return tr('刚刚');
  if (m < 60) return tr`${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return tr`${h} 小时前`;
  const days = Math.floor(h / 24);
  const restHours = h % 24;
  return restHours > 0 ? tr`${days} 天 ${restHours} 小时前` : tr`${days} 天前`;
}

function groupedNumber(n, digits) {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

// /plans 拖拽排序：localStorage 保存用户自定义顺序。
// 卡片隐藏不存这里：那是 plan 的展示状态，由 daemon 保存，首页与菜单栏读同一份（INV-3307）。
const ORDER_KEY = 'planofplan.planOrder.v1';
// 旧版把隐藏列表存在当前浏览器的 localStorage；这个键只留给一次性迁移，迁完即删。
const HIDE_KEY = 'planofplan.hiddenPlans.v1';

function isPlanConfigured(p) {
  if (p.status === 'not_configured' || p.status === 'unavailable') return false;
  if (p.authStatus === 'missing') return false;
  return true;
}

function loadPlanOrder() {
  try {
    const raw = localStorage.getItem(ORDER_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((s) => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

function savePlanOrder(slugs) {
  try {
    const existing = loadPlanOrder();
    const currentSet = new Set(slugs);
    const retained = existing.filter((s) => !currentSet.has(s));
    localStorage.setItem(ORDER_KEY, JSON.stringify([...slugs, ...retained]));
  } catch {
    /* localStorage 不可用（隐私模式）则静默丢弃 — UI 仍可拖动，只是不持久化 */
  }
}

/** 当前浏览器里还没迁移到 daemon 的旧隐藏列表（通常是空的）。 */
function loadLegacyHiddenPlans() {
  try {
    const raw = localStorage.getItem(HIDE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((s) => typeof s === 'string') : []);
  } catch {
    return new Set();
  }
}

// 在首页之外改了 plan 的展示状态(停用 / 隐藏 / 删除):回首页时重绘一次,
// 否则要等下一轮 30s 轮询才看到卡片变化。
let homeStale = false;
function refreshHome() {
  if (currentTab() === 'plans') {
    if (typeof render === 'function') void render();
  } else {
    homeStale = true;
  }
}

/** daemon 下发的隐藏状态：只影响展示（首页卡片与菜单栏下拉），轮询照常。 */
function hiddenPlanSlugs() {
  return new Set((latestOverview?.plans || []).filter((p) => p.hidden).map((p) => p.slug));
}

/** 首页显示的卡片：停用与隐藏的 plan 都不显示。迁移完成前把旧隐藏列表也算上，
 *  避免升级后第一次渲染把卡片闪出来。 */
function displayedPlans(plans) {
  const hidden = hiddenPlanSlugs();
  const legacy = loadLegacyHiddenPlans();
  return plans.filter((p) => p.enabled !== false && !hidden.has(p.slug) && !legacy.has(p.slug));
}

async function setPlanHidden(plan, hidden) {
  await request(`/api/plans/${encodeURIComponent(plan.slug)}/hidden`, {
    method: 'PUT', body: JSON.stringify({ hidden }),
  });
}

async function hidePlan(slug, name) {
  try {
    await setPlanHidden({ slug }, true);
    showToast(tr`已隐藏 ${name || slug}（首页与菜单栏），可在「设置」中找回`);
    refreshHome();
    if (typeof refreshSettings === 'function') void refreshSettings();
  } catch (error) {
    showToast(tr`隐藏失败:${error.message}`, true);
  }
}

async function unhidePlan(slug, name) {
  try {
    await setPlanHidden({ slug }, false);
    showToast(tr`已恢复显示 ${name || slug}`);
    refreshHome();
    if (typeof refreshSettings === 'function') void refreshSettings();
  } catch (error) {
    showToast(tr`恢复显示失败:${error.message}`, true);
  }
}

async function unhideAllPlans() {
  // 现取最新状态:停在设置页时首页的 latestOverview 不刷新,拿它找「被隐藏的 plan」会漏掉刚隐藏的
  let hiddenPlans;
  try {
    hiddenPlans = (await request('/api/overview')).plans.filter((p) => p.hidden);
  } catch (error) {
    showToast(tr`恢复显示失败:${error.message}`, true);
    return;
  }
  for (const plan of hiddenPlans) {
    try {
      await setPlanHidden(plan, false);
    } catch {
      /* 单个失败不阻塞其余 */
    }
  }
  showToast(tr('已恢复所有隐藏卡片'));
  refreshHome();
  if (typeof refreshSettings === 'function') void refreshSettings();
}

/** 一次性迁移：把旧版只存在当前浏览器的隐藏列表交给 daemon，然后删掉本地键。
 *  迁移失败时保留本地键，下次加载再试。 */
let legacyHiddenMigrated = false;
async function migrateLegacyHiddenPlans() {
  const legacy = loadLegacyHiddenPlans();
  if (legacy.size === 0) {
    try { localStorage.removeItem(HIDE_KEY); } catch { /* 静默 */ }
    return;
  }
  for (const plan of (latestOverview?.plans || []).filter((p) => legacy.has(p.slug) && !p.hidden)) {
    try {
      await setPlanHidden(plan, true);
    } catch {
      return;
    }
  }
  try { localStorage.removeItem(HIDE_KEY); } catch { /* 静默 */ }
  refreshHome();
}

/** 停用 / 启用：与设置页走同一个接口（落库并立即作用于调度器）。
 *  停用后首页卡片与菜单栏都不再显示，重新启用即恢复。 */
async function setPlanEnabled(plan, enabled) {
  try {
    await request('/api/config/plans', {
      method: 'PUT',
      body: JSON.stringify({ slug: plan.slug, name: plan.name, adapter: plan.adapter, enabled }),
    });
    showToast(enabled ? tr`已启用 ${plan.name}` : tr`已停用 ${plan.name}，可在「设置」中重新启用`);
    refreshHome();
    if (typeof refreshSettings === 'function') void refreshSettings();
  } catch (error) {
    showToast(tr`失败:${error.message}`, true);
  }
}

function applyOrder(plans) {
  const order = loadPlanOrder();
  if (!order.length) {
    // 默认排序：已配置的 plan 自动排在前面，未配置的在后面；
    // 组内保持按 adapter 分组和 slug 字典序。
    const rank = new Map([...new Set(plans.map((p) => p.adapter))].sort()
      .map((adapter, i) => [adapter, i]));
    return [...plans].sort((a, b) => {
      const aConf = isPlanConfigured(a) ? 0 : 1;
      const bConf = isPlanConfigured(b) ? 0 : 1;
      if (aConf !== bConf) return aConf - bConf;
      return (rank.get(a.adapter) ?? 99) - (rank.get(b.adapter) ?? 99)
        || String(a.slug).localeCompare(String(b.slug));
    });
  }
  const idx = new Map(order.map((slug, i) => [slug, i]));
  return [...plans].sort((a, b) => {
    const ai = idx.has(a.slug) ? idx.get(a.slug) : Number.POSITIVE_INFINITY;
    const bi = idx.has(b.slug) ? idx.get(b.slug) : Number.POSITIVE_INFINITY;
    if (ai !== bi) return ai - bi;
    const aConf = isPlanConfigured(a) ? 0 : 1;
    const bConf = isPlanConfigured(b) ? 0 : 1;
    if (aConf !== bConf) return aConf - bConf;
    return String(a.slug).localeCompare(String(b.slug));
  });
}

// 拖拽进行中：30s 自动 poll 替换 DOM 会打断拖拽，守卫 render() 跳过替换。
let dragInFlight = false;

function levelClass(percentage) {
  if (percentage == null) return 'unknown';
  if (percentage < 75) return 'ok';
  if (percentage < 90) return 'warn';
  return 'bad';
}

/** 时间进度百分比：窗口已过去的时间占比。 */
function timePacePercentage(w, now) {
  if (w.startedAt == null || w.resetAt == null) return null;
  const total = w.resetAt - w.startedAt;
  if (total <= 0) return null;
  const elapsed = now - w.startedAt;
  const pct = Math.round((elapsed / total) * 100);
  return Math.max(0, Math.min(100, pct));
}

function authLabel(status) {
  return {
    manual: tr('手动 key'),
    auto: tr('自动凭据'),
    missing: tr('无凭据'),
    invalid: tr('凭据失效'),
    unknown: tr('未检测'),
  }[status] ?? status;
}

function tierGlyph(tier) {
  return lumenIcon(tier === 'peak' ? 'sun' : 'moon');
}

function tierLabel(tier) {
  return tier === 'peak' ? tr('高峰') : tr('空闲');
}

function tierMultiplierText(multiplier) {
  if (multiplier == null) return '';
  const rounded = Math.round(multiplier * 100) / 100;
  return `${rounded}×`;
}

function tierCountdownText(nextChangeAt, now) {
  if (nextChangeAt == null) return '';
  const diff = nextChangeAt - now;
  if (diff <= 0) return tr('即将切换');
  const totalMinutes = Math.max(1, Math.ceil(diff / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return tr`${minutes} 分后切换`;
  if (hours < 24) return tr`${hours} 小时${minutes > 0 ? tr` ${minutes} 分` : ''}后切换`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours > 0 ? tr`${days} 天 ${restHours} 小时后切换` : tr`${days} 天后切换`;
}

function renderTierPill(plan, now) {
  const tier = plan.tier;
  if (!tier || !tier.tier) return '';
  const countdown = tierCountdownText(tier.nextChangeAt, now);
  const tooltipParts = [
    trServer(tier.label),
    tier.timezone ? tr`（${tier.timezone}）` : '',
    tier.multiplier != null ? tr`  费率 ${tierMultiplierText(tier.multiplier)}` : '',
    countdown ? `\n${countdown}` : '',
  ].filter(Boolean);
  return `<span class="badge tier tier-${escapeHtml(tier.tier)}" title="${escapeHtml(tooltipParts.join(''))}">
    <i></i>${tierGlyph(tier.tier)} ${tierLabel(tier.tier)}${tier.multiplier != null ? ` ${tierMultiplierText(tier.multiplier)}` : ''}
  </span>`;
}

/** Claude Code 上次用 fable 系模型（claude-fable 前缀）超过 24h 时显示醒目 badge（参考 glm 高峰/低谷 pill）。 */
const FABLE_IDLE_THRESHOLD_MS = 24 * 60 * 60 * 1000;

function renderFableIdlePill(plan, now) {
  if (plan.adapter !== 'claude') return '';
  if (plan.fableLastUsedAt == null) return '';
  const idleMs = now - plan.fableLastUsedAt;
  if (idleMs < FABLE_IDLE_THRESHOLD_MS) return '';
  const label = idleMs < 48 * 60 * 60 * 1000
    ? `${Math.round(idleMs / (60 * 60 * 1000))}h`
    : `${Math.round(idleMs / (24 * 60 * 60 * 1000))}d`;
  return `<span class="badge fable-idle" title="${tr`fable 系模型已 ${escapeHtml(label)} 未使用`}">
    <i></i>${lumenIcon('alert')} ${tr`fable 空闲 ${escapeHtml(label)}`}
  </span>`;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}

/** 限流冷却剩余时间的紧凑文案（INV-466：限流是预期态不是故障）。 */
function cooldownText(untilMs) {
  const sec = Math.max(0, Math.round((untilMs - Date.now()) / 1000));
  if (sec < 60) return tr`${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return tr`${min} 分 ${sec % 60} 秒`;
  return tr`${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}

async function request(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers ?? {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(trServer(data.error) || tr`请求失败（${res.status}）`);
  }
  return data;
}

async function load(includeUsage = false) {
  const days = document.getElementById('usageDays')?.value || '30';
  const [overview, buildInfo, usage] = await Promise.all([
    request('/api/overview'),
    latestBuildInfo ? Promise.resolve(latestBuildInfo) : request('/api/build-info'),
    includeUsage ? request(`/api/usage?days=${encodeURIComponent(days)}`) : Promise.resolve(null),
  ]);
  return { overview, buildInfo, usage };
}

let sessionsLoading = false;

async function loadSessionsBackground(generation, withGraph = false) {
  if (sessionsLoading) return;
  sessionsLoading = true;
  try {
    const baseParams = withGraph ? sessionListParams().replace('&graph=0', '') : sessionListParams();
    const sessions = await request(`/api/sessions?${baseParams}`).catch(() => null);
    if (generation && generation !== renderGeneration) return;
    latestSessions = sessions;
    if (currentTab() === 'sessions') {
      renderSessions(latestSessions);
      maybePollSessionIndex(latestSessions);
    } else if (currentTab() === 'graph' && withGraph) {
      renderGraph(latestSessions);
    }
  } finally {
    sessionsLoading = false;
  }
}

function sessionRepos(session, role) {
  return (session?.repos || []).filter((repo) => !role || repo.role === role);
}

function sessionProjectNames(session) {
  const touch = sessionRepos(session, 'touch').map((repo) => repo.name).filter(Boolean);
  if (touch.length > 0) return [...new Set(touch)];
  if (typeof session === 'string' || session == null) {
    if (!session) return ['(unknown)'];
    return [String(session).replace(/[/\\]+$/, '').split(/[/\\]/).pop() || session];
  }
  if (session.gitName) return [session.gitName];
  if (!session.cwd) return ['(unknown)'];
  return [session.cwd.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || session.cwd];
}

function sessionProjectName(session) {
  return sessionProjectNames(session).join(', ');
}

function fillSessionFilters(list) {
  const providerSel = document.getElementById('sessionProvider');
  const projectSel = document.getElementById('sessionProject');
  const cwdSel = document.getElementById('sessionCwd');
  if (!providerSel || !projectSel || !list) return;
  const provider = providerSel.value;
  const project = projectSel.value;
  const cwd = cwdSel?.value || '';
  // 计数口径与列表一致:先吃「自动化 + 隐藏无标题」两个开关,再现场聚合。
  // facet 惯例:各维度计数互不吃对方的选择,搜索词不影响计数。
  // 服务端 byProvider/byProject 保持全量(图谱用)。
  const hideUntitled = document.getElementById('sessionHideUntitled')?.checked;
  const showAutomated = document.getElementById('sessionShowAutomated')?.checked;
  const base = (list.sessions || []).filter((session) => {
    if (!showAutomated && (session.origin || 'user') !== 'user') return false;
    if (hideUntitled && !(session.title || '').trim()) return false;
    return true;
  });
  const byProvider = new Map();
  const byProject = new Map();
  const byCwd = new Map();
  for (const session of base) {
    byProvider.set(session.provider, (byProvider.get(session.provider) ?? 0) + 1);
    for (const name of sessionProjectNames(session)) {
      byProject.set(name, (byProject.get(name) ?? 0) + 1);
    }
    if (session.cwd) byCwd.set(session.cwd, (byCwd.get(session.cwd) ?? 0) + 1);
  }
  const sortDesc = (a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]));
  providerSel.innerHTML = `<option value="">${tr('全部来源')}</option>` + [...byProvider.entries()].sort(sortDesc).map(([name, count]) => (
    `<option value="${escapeHtml(name)}">${escapeHtml(name)} (${count})</option>`
  )).join('');
  projectSel.innerHTML = `<option value="">${tr('全部项目')}</option>` + [...byProject.entries()].sort(sortDesc).map(([name, count]) => (
    `<option value="${escapeHtml(name)}">${escapeHtml(name)} (${count})</option>`
  )).join('');
  if (cwdSel) {
    // 目录:按 session 数倒排,超 50 截断;显示最后两段路径,全路径放 title
    const cwdLabel = (path) => path.replace(/[/\\]+$/, '').split('/').slice(-2).join('/') || path;
    const cwdEntries = [...byCwd.entries()].sort(sortDesc);
    cwdSel.innerHTML = `<option value="">${tr('全部目录')}</option>` + cwdEntries.slice(0, 50).map(([path, count]) => (
      `<option value="${escapeHtml(path)}" title="${escapeHtml(path)}">${escapeHtml(cwdLabel(path))} (${count})</option>`
    )).join('') + (cwdEntries.length > 50
      ? `<option value="" disabled>${tr`… 还有 ${cwdEntries.length - 50} 个目录,用搜索收窄`}</option>`
      : '');
    if ([...cwdSel.options].some((option) => option.value === cwd)) cwdSel.value = cwd;
    else cwdSel.value = '';
  }
  if ([...providerSel.options].some((option) => option.value === provider)) providerSel.value = provider;
  if ([...projectSel.options].some((option) => option.value === project)) projectSel.value = project;
}

function filteredSessions(list) {
  const provider = document.getElementById('sessionProvider')?.value || '';
  const project = document.getElementById('sessionProject')?.value || '';
  const cwd = document.getElementById('sessionCwd')?.value || '';
  const query = (document.getElementById('sessionSearch')?.value || '').trim().toLowerCase();
  const hideUntitled = document.getElementById('sessionHideUntitled')?.checked;
  const showAutomated = document.getElementById('sessionShowAutomated')?.checked;
  const starredOnly = document.getElementById('sessionStarredOnly')?.checked;
  const kept = (list?.sessions || []).filter((session) => {
    // 默认只看真实用户会话;自动化(subagent/插件/exec/herdr)勾选才显示
    if (!showAutomated && (session.origin || 'user') !== 'user') return false;
    if (starredOnly && !session.starred) return false;
    const title = session.title || '';
    const untitled = !title.trim();
    if (hideUntitled && untitled) return false;
    if (provider && session.provider !== provider) return false;
    if (project && !sessionProjectNames(session).includes(project)) return false;
    // 目录(cwd)和项目(git repo)是两个独立维度,交集生效
    if (cwd && session.cwd !== cwd) return false;
    // 与已发往服务端的 q 一致时,列表已是「元数据 ∪ 消息正文 FTS」的并集,
    // 本地再按元数据过滤会把 FTS 命中的条目误杀
    if (query && query !== sessionServerQuery) {
      const hay = [
        session.provider, title, session.cwd || '', sessionProjectName(session),
        session.gitRoot || '', session.gitUrl || '', session.nativeId || '',
        ...(session.repos || []).flatMap((repo) => [repo.name, repo.url, repo.root, repo.role]),
      ].join(' ').toLowerCase();
      const tokens = query.split(/\s+/).filter(Boolean);
      if (!tokens.every((token) => hay.includes(token))) return false;
    }
    return true;
  });
  // 星标置顶(稳定排序:其余保持服务端的 updatedAt 序)
  return kept.sort((a, b) => Number(b.starred ?? false) - Number(a.starred ?? false));
}

function renderSessions(list) {
  const listEl = document.getElementById('sessionList');
  const readerEl = document.getElementById('sessionReader');
  const foot = document.getElementById('sessionFoot');
  if (!listEl || !readerEl) return;
  fillSessionFilters(list);
  const indexing = list?.indexStatus === 'running';
  const indexedLabel = list?.indexedAt ? tr`上次索引 ${fmtAgo(list.indexedAt, Date.now())}` : tr('尚未索引');
  if (foot) {
    foot.textContent = indexing
      ? tr('正在索引本机对话目录… 不用盯着扫。编好后会出现在左边。')
      : tr`${indexedLabel} · 已监听本机目录，新对话自动出现 · 本机只读 ~/.claude / ~/.codex / ~/.grok / ~/.dsh 等目录 · Token 数字请看 Token 页`;
  }
  if (!list || !list.sessions || list.sessions.length === 0) {
    listEl.innerHTML = `
      <div class="usage-empty">
        <strong>${list === null ? tr('正在读取对话…') : indexing ? tr('正在建立目录') : tr('还没有对话')}</strong>
        <span>${list === null ? tr('正在载入本地会话列表，稍候片刻。') : indexing ? tr('第一次大约几十秒，之后只扫有改动的文件。') : tr('确认 daemon 在跑。打开这页或重启 planofplan 会自动索引。')}</span>
      </div>
    `;
    return;
  }
  const sessions = filteredSessions(list);
  if (sessions.length === 0) {
    listEl.innerHTML = `
      <div class="usage-empty">
        <strong>${tr('没有匹配的对话')}</strong>
        <span>${tr('试试关掉「隐藏无标题」，或清空搜索。')}</span>
      </div>
    `;
    return;
  }
  const visible = sessions.slice(0, sessionVisibleCount);
  const open = sessions.find((session) => session.id === openSessionId)
    || (latestSessions?.sessions || []).find((session) => session.id === openSessionId);
  listEl.innerHTML = sessionView === 'projects'
    ? projectListHtml(visible, sessions.length)
    : sessionListHtml(visible, sessions.length);
  if (document.getElementById('sessionShowHidden')?.checked) void loadDeletedSessions(listEl);
  listEl.querySelectorAll('[data-session-id]').forEach((row) => {
    row.addEventListener('click', () => {
      openSessionId = row.getAttribute('data-session-id');
      renderSessions(latestSessions);
    });
  });
  listEl.querySelectorAll('[data-toggle-subagents]').forEach((row) => {
    row.addEventListener('click', (event) => {
      event.stopPropagation();
      const id = row.getAttribute('data-toggle-subagents');
      if (expandedParents.has(id)) expandedParents.delete(id);
      else expandedParents.add(id);
      renderSessions(latestSessions);
    });
  });
  listEl.querySelector('[data-more]')?.addEventListener('click', () => {
    sessionVisibleCount += 40;
    renderSessions(latestSessions);
  });
  listEl.querySelectorAll('[data-filter-project]').forEach((row) => {
    row.addEventListener('click', () => {
      const projectSel = document.getElementById('sessionProject');
      if (projectSel) projectSel.value = row.getAttribute('data-filter-project') || '';
      resetSessionFilters();
    });
  });
  if (open) {
    readerEl.innerHTML = sessionDetailHtml(open, sessions);
    bindSessionUserActions(readerEl);
    readerEl.querySelector('[data-reveal]')?.addEventListener('click', async (event) => {
      event.stopPropagation();
      const id = event.currentTarget.getAttribute('data-reveal');
      try {
        await request(`/api/sessions/${encodeURIComponent(id)}/reveal`, { method: 'POST' });
        showToast(tr('已在 Finder 中显示日志'));
      } catch (error) {
        showToast(error.message, true);
      }
    });
    readerEl.querySelectorAll('[data-related]').forEach((row) => {
      row.addEventListener('click', () => {
        openSessionId = row.getAttribute('data-related');
        renderSessions(latestSessions);
      });
    });
    void loadSessionTranscript(open.id);
    void loadSessionTrace(open.id);
    void loadSessionAttribution(open);
    void loadSessionLaunch(open);
    void loadSessionTodos(open.id);
    void loadSessionPlans(open.id);
    bindHandoffButton(readerEl);
  } else {
    readerEl.innerHTML = `
      <div class="usage-empty">
        <strong>${sessionView === 'projects' ? tr('从左边选一个项目里的需求') : tr('从左边选一条对话')}</strong>
        <span>${tr('需求来自用户消息流抽取，项目来自 git 仓库。有 CLI 时可以 Resume。')}</span>
      </div>
    `;
  }
}

// 用户数据层动作:星标/隐藏/删除。删除只落墓碑(L0 源文件不动),在「显示已隐藏」
// 的已删除区块里可恢复。动作完成后按当前过滤条件原样重取列表。
function bindSessionUserActions(readerEl) {
  readerEl.querySelector('[data-star]')?.addEventListener('click', async (event) => {
    event.stopPropagation();
    const btn = event.currentTarget;
    const on = btn.getAttribute('data-on') === '1';
    try {
      await request(`/api/sessions/${encodeURIComponent(btn.getAttribute('data-star'))}/star`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ starred: on }),
      });
      showToast(on ? tr('已星标') : tr('已取消星标'));
      await reloadSessionsList();
    } catch (error) { showToast(error.message, true); }
  });
  readerEl.querySelector('[data-hide]')?.addEventListener('click', async (event) => {
    event.stopPropagation();
    const btn = event.currentTarget;
    const on = btn.getAttribute('data-on') === '1';
    try {
      await request(`/api/sessions/${encodeURIComponent(btn.getAttribute('data-hide'))}/hide`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hidden: on }),
      });
      showToast(on ? tr('已隐藏,勾选「显示已隐藏」可找回') : tr('已取消隐藏'));
      await reloadSessionsList();
    } catch (error) { showToast(error.message, true); }
  });
  readerEl.querySelector('[data-delete]')?.addEventListener('click', async (event) => {
    event.stopPropagation();
    const btn = event.currentTarget;
    const id = btn.getAttribute('data-delete');
    if (!confirm(tr('删除这条对话?只从 planofplan 移除(源日志文件不动),可在「显示已隐藏」里恢复。'))) return;
    try {
      await request(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (openSessionId === id) openSessionId = null;
      showToast(tr('已删除'));
      await reloadSessionsList();
    } catch (error) { showToast(error.message, true); }
  });
}

// 已删除(墓碑)列表:只在「显示已隐藏」勾选时挂在列表底部,提供恢复入口
async function loadDeletedSessions(listEl) {
  let deleted = [];
  try {
    deleted = (await request('/api/sessions/deleted')).deleted || [];
  } catch {
    return;
  }
  if (deleted.length === 0) return;
  const box = document.createElement('div');
  box.className = 'session-deleted';
  box.innerHTML = `
    <h3>${tr`已删除(${deleted.length})——源日志未动,可恢复`}</h3>
    ${deleted.map((row) => `
      <div class="session-deleted-row">
        <strong>${escapeHtml(row.sessionId)}</strong>
        <span>${escapeHtml(row.filePath || '')}</span>
        <button class="secondary-btn" type="button" data-restore="${escapeHtml(row.sessionId)}">${tr('恢复')}</button>
      </div>
    `).join('')}
  `;
  listEl.appendChild(box);
  box.querySelectorAll('[data-restore]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await request(`/api/sessions/${encodeURIComponent(btn.getAttribute('data-restore'))}/restore`, { method: 'POST' });
        showToast(tr('已恢复,正在重新扫描'));
        await reloadSessionsList();
      } catch (error) { showToast(error.message, true); }
    });
  });
}

// origin 徽标文案(仅非 user 时显示;判定见 src/session-origin.ts)
const ORIGIN_LABELS = {
  subagent: 'subagent',
  'plugin:claude': tr('claude 插件'),
  exec: 'exec',
  herdr: 'herdr',
};

function sessionItemHtml(session, nested = false) {
  const hit = session.messageHit;
  const hitHtml = hit
    ? `<span class="session-hit">${tr`${highlightHit(hit.snippet)} · ${hit.count} 处命中`}</span>`
    : '';
  const originLabel = ORIGIN_LABELS[session.origin] || '';
  const originHtml = originLabel ? ` · <i class="session-origin">${originLabel}</i>` : '';
  const star = session.starred ? `<i class="session-star" title="${tr('星标')}">${lumenIcon('star')}</i>` : '';
  const hiddenTag = session.hidden ? ` · <i class="session-origin">${tr('已隐藏')}</i>` : '';
  return `
    <button type="button" class="session-item${session.id === openSessionId ? ' active' : ''}${nested ? ' session-item-sub' : ''}" data-session-id="${escapeHtml(session.id)}">
      <strong>${star}${nested ? '↳ ' : ''}${escapeHtml(session.requirement || session.title || tr('无标题'))}</strong>
      <span>${escapeHtml(session.provider)} · ${escapeHtml(sessionProjectName(session))} · ${fmtAgo(session.updatedAt, Date.now())}${session.totalTokens ? ` · ${fmtTokens(session.totalTokens)}` : ''}${originHtml}${hiddenTag}</span>
      ${hitHtml}
    </button>
  `;
}

// snippet 里的 \u0001/\u0002 是服务端 snippet() 的命中标记,转义后再换成高亮标签
function highlightHit(snippet) {
  return escapeHtml(snippet || '').replaceAll('\u0001', '<b>').replaceAll('\u0002', '</b>');
}

// subagent 折叠:parentId 命中同列表父 session 的不独立成行,折叠进父行;
// 展开状态内存级(刷新重置)。父不在列表(窗口外/被过滤)时正常成行。
const expandedParents = new Set();

function sessionListHtml(visible, total) {
  const ids = new Set(visible.map((session) => session.id));
  const childrenOf = new Map();
  const tops = [];
  for (const session of visible) {
    if (session.parentId && ids.has(session.parentId)) {
      const kids = childrenOf.get(session.parentId) ?? [];
      kids.push(session);
      childrenOf.set(session.parentId, kids);
    } else {
      tops.push(session);
    }
  }
  const rows = tops.map((session) => {
    let html = sessionItemHtml(session);
    const kids = childrenOf.get(session.id);
    if (kids?.length) {
      const open = expandedParents.has(session.id);
      html += `<button type="button" class="session-subagent-toggle" data-toggle-subagents="${escapeHtml(session.id)}" aria-expanded="${open}">${tr`${open ? '▾' : '▸'} ${kids.length} 个子代理`}</button>`;
      if (open) html += kids.map((kid) => sessionItemHtml(kid, true)).join('');
    }
    return html;
  }).join('');
  return rows + (total > visible.length
    ? `<button type="button" class="session-more" data-more>${tr`还有 ${total - visible.length} 条，显示更多`}</button>`
    : '');
}

function projectListHtml(visible, total) {
  const groups = [];
  const byName = new Map();
  for (const session of visible) {
    for (const name of sessionProjectNames(session)) {
      let group = byName.get(name);
      if (!group) {
        group = { name, sessions: [] };
        byName.set(name, group);
        groups.push(group);
      }
      group.sessions.push(session);
    }
  }
  return groups.map((group) => `
    <div class="session-group">
      <button type="button" class="session-group-head" data-filter-project="${escapeHtml(group.name)}">
        <strong>${escapeHtml(group.name)}</strong>
        <span>${tr`${group.sessions.length} 条需求`}</span>
      </button>
      ${group.sessions.map(sessionItemHtml).join('')}
    </div>
  `).join('') + (total > visible.length
    ? `<button type="button" class="session-more" data-more>${tr`还有 ${total - visible.length} 条，显示更多`}</button>`
    : '');
}

async function loadSessionTranscript(id) {
  const box = document.getElementById('sessionTranscript');
  if (!box) return;
  box.innerHTML = `<div class="muted">${tr('读取对话…')}</div>`;
  try {
    const data = await request(`/api/sessions/${encodeURIComponent(id)}/transcript`);
    box.innerHTML = transcriptHtml(data);
    box.querySelector('[data-resume]')?.addEventListener('click', async (event) => {
      event.stopPropagation();
      try {
        await request(`/api/sessions/${encodeURIComponent(id)}/resume`, { method: 'POST' });
        showToast(data.resume?.kind === 'url' || data.resume?.kind === 'app' ? tr('已打开') : tr('已在 Terminal 中 resume'));
      } catch (error) {
        showToast(error.message, true);
      }
    });
  } catch (error) {
    box.innerHTML = `<div class="muted">${escapeHtml(error.message)}</div>`;
  }
}

function transcriptHtml(data) {
  const turns = (data.turns || []).map((turn) => {
    const label = turn.role === 'tool'
      ? `tool · ${turn.toolName || 'call'}`
      : turn.role === 'user' ? 'You' : 'Assistant';
    return `<div class="turn turn-${escapeHtml(turn.role)}"><span>${escapeHtml(label)}</span><p>${escapeHtml(turn.text || '')}</p></div>`;
  }).join('');
  const resume = data.resume?.available
    ? `<button class="button-primary" type="button" data-resume>${escapeHtml(trServer(data.resume.label) || 'Resume')}</button>`
    : `<span class="muted">${escapeHtml(trServer(data.resume?.reason) || tr('此来源不能 resume'))}</span>`;
  return `
    <div class="session-actions">${resume}</div>
    <div class="transcript">${turns || `<div class="muted">${tr('没有可读的对话正文')}</div>`}</div>
    ${data.truncated ? `<div class="muted">${tr('正文已截断（大日志只读前若干轮）')}</div>` : ''}
  `;
}

// ── 会话轨迹（INV-3625）：回合 → 模型调用 → 工具调用 ───────────────
// 数据来自 /api/sessions/:id/trace，与 MCP read_session(view=trace) 是同一份投影。曲线由 trace-chart.js
// 画（服务端已降采样）。未知量显示「未知」，不画成 0。一个回合可能有上万次调用：页内的回合只带出
// 前面若干次，「加载更多」先续完这个回合的调用，再续后面的回合。

const TRACE_PAGE = 20;

async function loadSessionTrace(id) {
  const box = document.getElementById('sessionTrace');
  if (!box) return;
  box.innerHTML = `<div class="muted">${tr('读取轨迹…')}</div>`;
  try {
    const view = await request(`/api/sessions/${encodeURIComponent(id)}/trace?limit=${TRACE_PAGE}`);
    if (!view.overview.turns) {
      box.innerHTML = `<h3>${tr('轨迹')}</h3><div class="muted">${tr('没有可重建的调用：索引里没有消息，台账里也没有用量。')}</div>`;
      return;
    }
    box.innerHTML = traceHtml(view);
    bindTraceToggles(box);
    bindTraceMore(box, id);
  } catch (error) {
    box.innerHTML = `<div class="muted">${escapeHtml(error.message)}</div>`;
  }
}

/** 已知就用给定格式，未知写「未知」。 */
function fmtOrUnknown(value, format) {
  return value == null ? tr('未知') : format(value);
}

/** 时长：不到 1 秒 / 秒 / 分秒 / 小时分。 */
function fmtSpan(ms) {
  if (ms == null) return tr('未知');
  if (ms < 1000) return tr('不到 1 秒');
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return tr`${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return tr`${minutes} 分 ${seconds % 60} 秒`;
  return tr`${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

/** 一次模型调用的读数：用量、缓存、时长。供列表行使用。 */
function traceCallText(call) {
  const usage = call.usage || {};
  const unknown = usage.state === 'missing' || usage.state === 'invalid';
  const usageText = unknown
    ? tr('这次调用没有用量记录')
    : `${tr`入 ${fmtOrUnknown(usage.inputTokens, fmtTokens)}`} · ${tr`出 ${fmtOrUnknown(usage.outputTokens, fmtTokens)}`}`;
  const cacheText = !unknown && (usage.cacheReadInputTokens != null || usage.cacheCreationInputTokens != null)
    ? tr`缓存读 ${fmtOrUnknown(usage.cacheReadInputTokens, fmtTokens)} · 缓存写 ${fmtOrUnknown(usage.cacheCreationInputTokens, fmtTokens)}`
    : '';
  const kind = call.durationKind === 'measured' ? tr('实测') : call.durationKind === 'bounded' ? tr('上界') : '';
  return { usageText, cacheText, kind, timeText: `${fmtSpan(call.durationMs)}${kind ? ` · ${kind}` : ''}` };
}

/** 曲线上一根柱的读数（可能合并了几次调用）。 */
function traceBucketText(bucket, index, chart) {
  const first = chart.slice(0, index).reduce((sum, item) => sum + item.calls, 0) + 1;
  const last = first + bucket.calls - 1;
  const label = bucket.calls === 1 ? tr`第 ${first} 次调用` : tr`第 ${first}–${last} 次调用`;
  const input = bucket.inputTokens == null
    ? tr('用量未知')
    : `${tr`入 ${fmtTokens(bucket.inputTokens)}`}${bucket.kind === 'cache-unknown'
      ? ` · ${tr('缓存拆分未知')}`
      : ` · ${tr`缓存读 ${fmtTokens(bucket.cacheReadInputTokens)} · 缓存写 ${fmtTokens(bucket.cacheCreationInputTokens)}`}`}`;
  return `${label} · ${tr`回合 ${bucket.turn}`} · ${input}`;
}

function traceHtml(view) {
  const overview = view.overview;
  const ledger = overview.ledger;
  const { turns } = view;
  const ledgerDiff = overview.modelCalls - ledger.rows;
  const ledgerText = ledgerDiff === 0
    ? `${tr`${overview.modelCalls} 次模型调用`} · ${tr`台账 ${ledger.rows} 行`}`
    : `${tr`${overview.modelCalls} 次模型调用`} · ${tr`台账 ${ledger.rows} 行`} · ${tr`与台账相差 ${Math.abs(ledgerDiff)}`}`;
  const notes = [];
  if (ledger.ledgerOnly + ledger.nativeUsage + ledger.unmeasured > 0) {
    notes.push(tr`台账对照：${ledger.matched} 行对上、${ledger.ledgerOnly} 行只有台账、${ledger.nativeUsage} 次调用只有原生用量、${ledger.unmeasured} 次未计量`);
  }
  if (overview.failures == null) notes.push(tr('工具结果未入索引，失败数未知'));
  const hitRate = overview.cacheHitRate == null ? tr('未知') : `${Math.round(overview.cacheHitRate * 100)}%`;
  const text = {
    label: () => tr('prompt 曲线：每根柱是一次模型调用的输入（含缓存）'),
    title: (bucket, index) => traceBucketText(bucket, index, view.chart || []),
    compaction: (turn) => tr`回合 ${turn} 在这里压缩了上下文`,
  };
  return `
    <h3>${tr('轨迹')}<span class="muted">${tr('回合 → 模型调用 → 工具调用')}</span></h3>
    <div class="trace-overview">
      <span>${tr`回合 ${overview.turns}`}</span>
      <span>${ledgerText}</span>
      <span>${tr`缓存命中率 ${hitRate}`}</span>
      <span>${tr`${overview.toolCalls} 次工具调用`} · ${tr`${overview.subAgents} 个子 Agent`} · ${tr`失败 ${fmtOrUnknown(overview.failures, String)} 次`}</span>
      <span>${tr`模型耗时 ${fmtSpan(overview.modelTimeMs)}`}</span>
      <span>${tr`会话耗时 ${fmtSpan(overview.spanMs)}（上界）`}</span>
      ${overview.compactions > 0 ? `<span>${tr`上下文压缩 ${overview.compactions} 次`}</span>` : ''}
    </div>
    ${TraceChart.chart(view, text)}
    <div class="trace-legend">
      <span><i class="sw-uncached"></i>${tr('未命中')}</span>
      <span><i class="sw-read"></i>${tr('缓存读')}</span>
      <span><i class="sw-write"></i>${tr('缓存写')}</span>
      <span><i class="sw-cache-unknown"></i>${tr('缓存拆分未知')}</span>
      <span><i class="sw-unknown"></i>${tr('用量未知')}</span>
      <span><i class="sw-compact"></i>${tr('上下文压缩')}</span>
    </div>
    ${notes.map((note) => `<div class="trace-warn">${escapeHtml(note)}</div>`).join('')}
    <ol class="trace-turns">${turns.items.map(traceTurnHtml).join('')}</ol>
    ${traceMoreHtml(turns)}
  `;
}

function traceMoreHtml(turns) {
  if (turns.next_offset == null) return '';
  const label = turns.next_call_offset == null ? tr('加载更多回合') : tr('加载更多调用');
  return `<button type="button" class="secondary-btn trace-more" data-trace-more="${turns.next_offset}" data-trace-call="${turns.next_call_offset ?? ''}">${label}</button>`;
}

function traceTurnHtml(turn) {
  const summary = turn.summary;
  const shown = turn.modelCalls.length;
  const partial = shown < turn.calls_total
    ? `<div class="trace-warn">${escapeHtml(tr`显示第 ${turn.calls_from}–${turn.calls_from + shown - 1} 次调用，共 ${turn.calls_total} 次`)}</div>`
    : '';
  return `
    <li class="trace-turn" data-trace-turn="${turn.index}">
      <button type="button" class="trace-turn-head" data-trace-toggle aria-expanded="false">
        <span class="trace-turn-title">${escapeHtml(tr`回合 ${turn.index}`)} ${escapeHtml(turn.userMessage?.preview || tr('没有用户消息'))}</span>
        <span class="trace-turn-meta">${escapeHtml(tr`${summary.steps} 步 · ${summary.toolCalls} 次工具 · ${summary.subAgents} 个子 Agent`)}</span>
        <span class="trace-turn-meta">${escapeHtml(tr`失败 ${fmtOrUnknown(summary.failures, String)} 次`)} · ${escapeHtml(fmtSpan(turn.durationMs))}</span>
      </button>
      <div class="trace-calls" hidden>${partial}${turn.modelCalls.map((call, index) => traceCallHtml(call, turn.calls_from + index - 1)).join('')}</div>
    </li>`;
}

function traceCallHtml(call, index) {
  const { usageText, cacheText, timeText } = traceCallText(call);
  const tools = call.toolCalls
    .map((tool) => `<span class="${tool.isError === true ? 'err' : ''}">${escapeHtml(tool.name)}${tool.isError === true ? ` (${tr('出错')})` : ''}</span>`)
    .join(' · ');
  return `
    <div class="trace-call${call.status === 'error' ? ' is-error' : ''}">
      <span class="trace-call-ordinal">#${index + 1}</span>
      <span class="trace-call-model">${escapeHtml(call.model || tr('未知'))}</span>
      <span class="trace-call-usage">${escapeHtml(usageText)}${cacheText ? ` · ${escapeHtml(cacheText)}` : ''}</span>
      <span class="trace-call-time">${escapeHtml(timeText)}</span>
      ${tools ? `<span class="trace-tools">${tools}</span>` : ''}
    </div>`;
}

function bindTraceToggles(root) {
  root.querySelectorAll('[data-trace-toggle]').forEach((button) => {
    button.addEventListener('click', () => {
      const panel = button.parentElement.querySelector('.trace-calls');
      if (!panel) return;
      panel.hidden = !panel.hidden;
      button.setAttribute('aria-expanded', String(!panel.hidden));
    });
  });
}

/** 追加下一页:续读位置在同一个回合内时,把调用接到那个回合下面;否则追加新的回合。没有下一页时去掉按钮。 */
function bindTraceMore(box, id) {
  box.querySelector('[data-trace-more]')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    const offset = Number(button.getAttribute('data-trace-more'));
    const callOffset = Number(button.getAttribute('data-trace-call')) || 1;
    try {
      const query = `offset=${offset}&limit=${TRACE_PAGE}${callOffset > 1 ? `&call_offset=${callOffset}` : ''}`;
      const view = await request(`/api/sessions/${encodeURIComponent(id)}/trace?${query}`);
      const list = box.querySelector('.trace-turns');
      if (!list) return;
      const fragment = document.createElement('template');
      fragment.innerHTML = view.turns.items.map(traceTurnHtml).join('');
      const [head, ...rest] = [...fragment.content.querySelectorAll('.trace-turn')];
      const first = view.turns.items[0];
      const continuing = first && first.calls_from > 1 && list.querySelector(`.trace-turn[data-trace-turn="${first.index}"] .trace-calls`);
      if (continuing && head) {
        // 续读的那一回合已经画过:只把新的调用行接上去(它是展开状态)
        continuing.hidden = false;
        continuing.insertAdjacentHTML('beforeend', head.querySelector('.trace-calls')?.innerHTML ?? '');
        list.append(...rest);
      } else {
        list.append(fragment.content);
      }
      bindTraceToggles(box);
      const more = traceMoreHtml(view.turns);
      if (more) button.insertAdjacentHTML('afterend', more);
      button.remove();
      if (more) bindTraceMore(box, id);
    } catch (error) {
      showToast(error.message, true);
    } finally {
      button.disabled = false;
    }
  });
}

// ── 归因链展示:文件 touch + commit ─────────────────────────────
// 与 transcript 同一时机加载,但独立请求、独立失败——失败/无数据时区块
// 保持空(session-attrs:empty 隐藏),不影响详情其余部分。

const ATTR_FOLD_LIMIT = 20;

function loadSessionAttribution(session) {
  const filesEl = document.getElementById('sessionFiles');
  const commitsEl = document.getElementById('sessionCommits');
  if (!filesEl || !commitsEl) return;
  // session id 形如 provider:nativeId,按第一个 : 切开
  const sep = session.id.indexOf(':');
  const provider = session.id.slice(0, sep);
  const nativeId = session.id.slice(sep + 1);
  const base = `/api/sessions/${encodeURIComponent(provider)}/${encodeURIComponent(nativeId)}`;
  request(`${base}/touches`)
    .then((data) => {
      filesEl.innerHTML = filesBlockHtml(data.touches || [], session);
      bindAttrFold(filesEl);
    })
    .catch(() => { filesEl.innerHTML = ''; });
  request(`${base}/commits`)
    .then((data) => {
      commitsEl.innerHTML = commitsBlockHtml(data.commits || []);
      bindAttrFold(commitsEl);
    })
    .catch(() => { commitsEl.innerHTML = ''; });
}

function bindAttrFold(el) {
  const btn = el.querySelector('[data-attr-expand]');
  if (!btn) return;
  btn.addEventListener('click', () => {
    el.querySelector('[data-attr-rest]')?.removeAttribute('hidden');
    btn.remove();
  });
}

// 相关计划:该 session 碰过的 plan 文件(对话 → 计划,跨页跳转)。
async function loadSessionPlans(sessionId) {
  const el = document.getElementById('sessionPlansTrail');
  if (!el) return;
  try {
    const data = await request(`/api/sessions/${encodeURIComponent(sessionId)}`);
    const plans = data.plans || [];
    if (plans.length === 0) {
      el.innerHTML = '';
      return;
    }
    const plansHtml = plans.map((plan) => `
      <button type="button" class="session-related-req" data-nav="planfiles" data-nav-id="${escapeHtml(plan.id)}" title="${escapeHtml(plan.path)}">
        ${escapeHtml(plan.title || plan.path.split('/').pop())}
        <span>${escapeHtml(PLAN_KIND_LABELS[plan.kind] || plan.kind)}</span>
      </button>
    `).join('');
    el.innerHTML = `
      <div class="session-attrs"><h3>${tr('相关计划')} <span class="muted">${tr('本会话触碰的 plan 文件')}</span></h3>${plansHtml}</div>
    `;
    el.querySelectorAll('[data-nav]').forEach((row) => {
      row.addEventListener('click', () => {
        navigate(row.getAttribute('data-nav'), row.getAttribute('data-nav-id') || undefined);
      });
    });
  } catch {
    el.innerHTML = '';
  }
}

// 进展块:Todo 轨迹(TodoWrite 自报)+ 尾总结(assistant 自报)+ 对账提示
// (自报完成 vs 归因 commit,§3:自报不可全信,无佐证标黄)。
async function loadSessionTodos(sessionId) {
  const el = document.getElementById('sessionTodoTrail');
  if (!el) return;
  try {
    const [todoData, noteData] = await Promise.all([
      request(`/api/sessions/${encodeURIComponent(sessionId)}/todos`),
      request(`/api/sessions/${encodeURIComponent(sessionId)}/notes`),
    ]);
    const todos = todoData.todos || [];
    const notes = noteData.notes || [];
    const commitCount = noteData.commitCount || 0;
    if (todos.length === 0 && notes.length === 0) {
      el.innerHTML = '';
      return;
    }
    const latest = todos[todos.length - 1];
    let todoHtml = '';
    if (latest) {
      const items = latest.items || [];
      const doneCount = items.filter((item) => item.status === 'completed' || item.status === 'done').length;
      // 对账 v0:有自报完成但零归因 commit → 黄标(METR/Agent-Diff:自报不可全信)
      const unverified = doneCount > 0 && commitCount === 0;
      const auditHtml = doneCount > 0
        ? `<div class="attr-row${unverified ? ' plan-audit-warn' : ''}">
             <span class="attr-path">${tr('对账')}</span>
             <span class="attr-meta">${unverified ? `${lumenIcon('alert')} ${tr`自报完成 ${doneCount} 项 · 无 commit 佐证`}` : tr`自报完成 ${doneCount} 项 · 归因 commit ${commitCount}`}</span>
           </div>`
        : '';
      const itemsHtml = items.map((item) => {
        const done = item.status === 'completed' || item.status === 'done';
        const inProgress = item.status === 'in_progress';
        const icon = done ? '☑' : inProgress ? '◐' : '☐';
        return `
        <div class="attr-row${done ? ' attr-dim' : ''}">
          <span class="attr-path">${icon} ${escapeHtml(item.title)}</span>
        </div>`;
      }).join('');
      todoHtml = `
      <div class="session-attrs"><h3>${tr('Todo 轨迹')} <span class="muted">${tr`最新快照 of ${todos.length} · TodoWrite 自报`}</span></h3>${auditHtml}${itemsHtml}</div>
      `;
    }
    const latestNote = notes[notes.length - 1];
    const noteHtml = latestNote
      ? `
      <div class="session-attrs"><h3>${tr('进展自报')} <span class="muted">${tr`最新 of ${notes.length} · assistant 总结(inferred)`}</span></h3>
        <div class="plan-note-text">${escapeHtml(latestNote.text.slice(0, 600))}</div>
      </div>`
      : '';
    el.innerHTML = todoHtml + noteHtml;
  } catch {
    el.innerHTML = '';
  }
}

// 「启动」行:非 user origin 时显示 Launch 边(谁发起了它)。
// spawned-by 链接优先,其次 origin_detail(herdr pane),兜底 origin 标签。
async function loadSessionLaunch(session) {  const el = document.getElementById('sessionLaunchInfo');
  if (!el) return;
  const originLabel = ORIGIN_LABELS[session.origin] || session.origin || '--';
  try {
    const sep = session.id.indexOf(':');
    const data = await request(`/api/sessions/${encodeURIComponent(session.id.slice(0, sep))}/${encodeURIComponent(session.id.slice(sep + 1))}/links`);
    const parent = (data.spawnedBy || [])[0];
    if (parent) {
      const evidence = ` <i class="session-origin">${escapeHtml(parent.evidenceKind)}</i>`;
      if (parent.dangling) {
        el.innerHTML = tr`由 ${escapeHtml(parent.sessionId)}(已不在库)发起${evidence}`;
      } else {
        const label = `${parent.provider}:${parent.title || parent.sessionId}`;
        el.innerHTML = tr`由 ${`<button type="button" class="inline-link" data-launch-parent="${escapeHtml(parent.sessionId)}">${escapeHtml(label)}</button>`} 发起${evidence}`;
        el.querySelector('[data-launch-parent]')?.addEventListener('click', (event) => {
          event.stopPropagation();
          openSessionId = event.currentTarget.getAttribute('data-launch-parent');
          renderSessions(latestSessions);
        });
      }
    } else if (session.originDetail) {
      el.textContent = session.originDetail;
    } else {
      el.textContent = originLabel;
    }
  } catch {
    el.textContent = originLabel;
  }
}

// 路径显示:能相对项目根(cwd / gitRoot / work repo root)就显示相对部分;
// 太长中间截断;完整路径放 title
function displayPath(filePath, session) {
  const bases = [
    session.cwd,
    session.gitRoot,
    ...(session.repos || []).map((repo) => repo.root),
  ].filter(Boolean);
  for (const base of bases) {
    const prefix = base.endsWith('/') ? base : `${base}/`;
    if (filePath.startsWith(prefix)) return filePath.slice(prefix.length);
  }
  if (filePath.length <= 72) return filePath;
  return `${filePath.slice(0, 40)}…${filePath.slice(-28)}`;
}

function attrFoldHtml(restHtml, restCount, label) {
  if (restCount === 0) return '';
  return `<div data-attr-rest hidden>${restHtml}</div>
    <button type="button" class="session-more" data-attr-expand>${tr`还有 ${restCount} ${label},展开`}</button>`;
}

function filesBlockHtml(touches, session) {
  if (touches.length === 0) return '';
  const byPath = new Map();
  for (const touch of touches) {
    let agg = byPath.get(touch.filePath);
    if (!agg) {
      agg = { ops: new Set(), count: 0, lastTs: 0 };
      byPath.set(touch.filePath, agg);
    }
    agg.ops.add(touch.op);
    agg.count += 1;
    if (touch.ts && touch.ts > agg.lastTs) agg.lastTs = touch.ts;
  }
  const rows = [...byPath.entries()]
    .sort((a, b) => b[1].lastTs - a[1].lastTs);
  const rowHtml = ([filePath, agg]) => `
    <div class="attr-row" title="${escapeHtml(filePath)}">
      <span class="attr-path">${escapeHtml(displayPath(filePath, session))}</span>
      <span class="attr-meta">${tr`${escapeHtml([...agg.ops].sort().join('/'))} · ${agg.count} 次${agg.lastTs ? ` · ${fmtAgo(agg.lastTs, Date.now())}` : ''}`}</span>
    </div>`;
  const shown = rows.slice(0, ATTR_FOLD_LIMIT).map(rowHtml).join('');
  const restRows = rows.slice(ATTR_FOLD_LIMIT);
  const rest = restRows.map(rowHtml).join('');
  return `<h3>${tr('文件')}</h3>${shown}${attrFoldHtml(rest, restRows.length, tr('个文件'))}`;
}

// repo 可能是本地路径、git@host:org/repo.git 或 https://host/org/repo.git;
// 能归一化成 http(s) 的返回 commit 详情页 URL(GitLab 用 /-/commit/),否则 null
function commitUrl(repo, sha) {
  if (!repo || !sha) return null;
  let url = repo.trim().replace(/\/+$/, '').replace(/\.git$/, '');
  const ssh = url.match(/^git@([^:]+):(.+)$/);
  if (ssh) url = `https://${ssh[1]}/${ssh[2]}`;
  if (!/^https?:\/\//.test(url)) return null;
  const path = /gitlab/i.test(url) ? '/-/commit/' : '/commit/';
  return `${url}${path}${encodeURIComponent(sha)}`;
}

function commitsBlockHtml(commits) {
  if (commits.length === 0) return '';
  const rows = [...commits].sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const rowHtml = (commit) => {
    // ● 高置信(trailer 声明 / 文件交集),○ 纯时间窗 candidate
    const strong = commit.kind !== 'candidate' || commit.fileOverlap;
    // 本地未推送的 commit 渲染远端链接必然 404:pushed === false 时只显示纯文本 sha
    const url = commit.pushed === false ? null : commitUrl(commit.repo, commit.sha);
    const sha = escapeHtml(commit.sha.slice(0, 8));
    const shaHtml = url
      ? `<a class="attr-sha" href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${sha}</a>`
      : `<span class="attr-sha${commit.pushed === false ? ' attr-dim' : ''}">${sha}</span>`;
    const titleSuffix = commit.pushed === false ? tr(' · 本地提交,未推送') : '';
    return `
    <div class="attr-row${strong ? '' : ' attr-dim'}" title="${escapeHtml(commit.sha)} · ${escapeHtml(commit.repo)}${titleSuffix}">
      <span class="attr-dot${strong ? ' attr-dot-strong' : ''}">${strong ? '●' : '○'}</span>
      ${shaHtml}
      <span class="attr-summary">${escapeHtml(commit.summary || '(no subject)')}</span>
      <span class="attr-meta">${commit.ts ? fmtAgo(commit.ts, Date.now()) : ''}</span>
    </div>`;
  };
  const shown = rows.slice(0, ATTR_FOLD_LIMIT).map(rowHtml).join('');
  const restRows = rows.slice(ATTR_FOLD_LIMIT);
  const rest = restRows.map(rowHtml).join('');
  return `<h3>${tr('提交')} <span class="muted">${tr('● 声明/文件交集 · ○ 时间窗')}</span></h3>${shown}${attrFoldHtml(rest, restRows.length, tr('条提交'))}`;
}

// ── 图谱页:work graph 全局可视化 ──────────────────────────────
// 三层列式(需求 | 对话 | commit)+ project 泳道。SVG 手写、DOM 构建
// (textContent 赋值,天然免转义)。容器滚动,不做 pan/zoom。

const SVG_NS = 'http://www.w3.org/2000/svg';
const GRAPH_ROW_H = 26;
const GRAPH_LANE_HEAD = 30;
const GRAPH_LANE_GAP = 18;
const GRAPH_COL_X = { req: 8, session: 320, commit: 700 };
const GRAPH_COL_W = { req: 280, session: 340, commit: 350 };
const GRAPH_WIDTH = 1070;
const GRAPH_COMMITS_PER_SESSION = 8;
const GRAPH_NODE_GUARD = 800;

let graphShowCandidates = false;
let graphIncludeSubagents = false;

// subagent 过滤在服务端(buildWorkGraph includeSubagents),切换时需带参重取

async function refreshLineageReport() {
  const box = document.getElementById('lineageReport');
  if (!box) return;
  try {
    const report = await request('/api/lineage-report?days=7');
    renderLineageReport(report);
  } catch {
    box.hidden = true;
  }
}

// 谱系周报 v0:静态聚合卡片(需求 × commit × 额度)
function renderLineageReport(report) {
  const box = document.getElementById('lineageReport');
  if (!box) return;
  const t = report?.totals;
  if (!t || t.requirements === 0) {
    box.hidden = true;
    return;
  }
  const landedPct = Math.round((t.landed / t.requirements) * 100);
  const cost = t.estimatedCostUsd != null ? `$${t.estimatedCostUsd.toFixed(2)}${t.costUnknownSessions ? '+' : ''}` : '--';
  const badge = (item) => {
    if (item.landed) return `<span class="lineage-landed ok" title="${tr`范围内 ${item.commits.length} 个 commit(声明 ${item.declaredCommits}/目击 ${item.witnessedCommits});未验证验收`}">${lumenIcon('check')}</span>`;
    if (item.landedBasis === 'candidate-only') return `<span class="lineage-landed pending" title="${tr`仅时间窗推断关联 ${item.candidateCommits} 个 commit,不算落地`}">?</span>`;
    if (item.landedBasis === 'unknown-time') return `<span class="lineage-landed pending" title="${tr('时间边界不完整,commit 归属 Unknown')}">!</span>`;
    return `<span class="lineage-landed pending" title="${tr('尚未落地(未验证≠未完成)')}">…</span>`;
  };
  const top = (report.items || []).slice(0, 6).map((item) => `
    <div class="lineage-item">
      ${badge(item)}
      <span class="lineage-text">${escapeHtml((item.text || '').slice(0, 80))}</span>
      <span class="muted">${escapeHtml(item.provider)}${item.project ? ` · ${escapeHtml(item.project)}` : ''} · ${fmtAgo(item.updatedAt, Date.now())}${item.totalTokens ? ` · ${fmtTokens(item.totalTokens)}` : ''}</span>
    </div>`).join('');
  // 偏差裁决段(INV-2167):只报差异;全一致输出显式 No drift detected
  // INV-2185:findings 已被服务端截断(findings_limit 默认 100),"另有 N 条"
  // 用全量计数 findings_total,不用本页数组长度(否则截断后会少数)。
  const findings = report.findings || [];
  const findingsTotal = report.findings_total ?? findings.length;
  const rulingLabel = { 'PROPOSE FIX': tr('修'), CONTEST: tr('驳'), ESCALATE: tr('升'), DECLINE: tr('略') };
  const driftHtml = findings.length === 0 && findingsTotal === 0
    ? `<div class="lineage-drift muted" title="${escapeHtml(tr('未检测到漂移(No drift detected):窗口内需求均有 declared/witnessed 级落地见证,且无未分配 commit、时间边界缺口与成本未知记录;验证/验收状态仍为 Unknown'))}">${tr('未检测到漂移(No drift detected)')}</div>`
    : `<div class="lineage-drift"><strong>${tr('偏差(只报差异 · 四分类裁决)')}</strong>${findings.slice(0, 5).map((finding) => `
      <div class="lineage-item" title="${escapeHtml(trServer(finding.note))}">
        <span class="lineage-landed pending">[${escapeHtml(rulingLabel[finding.ruling] || finding.ruling)}]</span>
        <span class="lineage-text">${escapeHtml((finding.text || '').slice(0, 60))}</span>
        <span class="muted">${escapeHtml(finding.ruling)}${finding.evidenceRefs?.length ? tr` · 证据 ${escapeHtml(finding.evidenceRefs[0])}` : ''}</span>
      </div>`).join('')}${findingsTotal > 5 ? `<div class="muted">${tr`… 另有 ${findingsTotal - 5} 条`}</div>` : ''}</div>`;
  box.hidden = false;
  box.innerHTML = `
    <div class="lineage-summary">
      <strong>${tr('本周谱系')}</strong>
      <span>${tr`${t.requirements} 个需求 · ${landedPct}% 落地(${t.commits} commit,${t.declaredCommits} 声明,${t.witnessedCommits ?? 0} 目击,${t.candidateCommits ?? 0} 时间窗推断) · ${fmtTokens(t.totalTokens)} tokens · ${cost}${t.costUnknownSessions ? tr` 估算(另有 ${t.costUnknownSessions} 会话成本未知)` : tr(' 估算')}`}</span>
    </div>
    ${top}
    ${driftHtml}
  `;
}

async function refreshGraph() {
  void refreshLineageReport();
  const days = document.getElementById('usageDays')?.value || '30';
  try {
    const sub = graphIncludeSubagents ? '&subagents=1' : '';
    const data = await request(`/api/sessions?days=${encodeURIComponent(days)}${sub}`);
    if (currentTab() !== 'graph') return;
    if (!graphIncludeSubagents) latestSessions = data;
    renderGraph(data);
    return;
  } catch {
    /* 失败退回缓存数据 */
  }
  renderGraph(latestSessions);
}

function clipLabel(text, max) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function renderGraph(list) {
  const el = document.getElementById('graphCanvas');
  if (!el) return;
  const stats = document.getElementById('graphStats');
  const graph = list?.graph;
  if (!graph || !(graph.nodes || []).length) {
    el.innerHTML = `<div class="usage-empty"><strong>${tr('还没有图数据')}</strong><span>${tr('先让 daemon 完成一轮 session 索引。')}</span></div>`;
    if (stats) stats.textContent = '';
    return;
  }
  const nodesById = new Map(graph.nodes.map((n) => [n.id, n]));
  const reqBySession = new Map();
  const commitsBySession = new Map();
  const projectOfSession = new Map();
  const commitRepo = new Map();
  for (const e of graph.edges || []) {
    if (e.kind === 'has-requirement') {
      const req = nodesById.get(e.to);
      if (req) reqBySession.set(e.from, req);
    } else if (e.kind === 'landed-in') {
      const commit = nodesById.get(e.to);
      if (!commit) continue;
      const arr = commitsBySession.get(e.from) ?? [];
      arr.push({ node: commit, evidence: e.evidenceKind });
      commitsBySession.set(e.from, arr);
    } else if (e.kind === 'worked-in' || e.kind === 'touched') {
      if (!projectOfSession.has(e.from)) projectOfSession.set(e.from, e.to.replace(/^project:/, ''));
    } else if (e.kind === 'in-project' && e.from.startsWith('commit:')) {
      commitRepo.set(e.from, e.to.replace(/^project:/, ''));
    }
  }

  // project 过滤下拉(重绘时保留选择)
  const sel = document.getElementById('graphProject');
  const prevSel = sel?.value || 'all';
  if (sel) {
    sel.innerHTML = `<option value="all">${tr('全部项目')}</option>`
      + (graph.projects || []).map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('');
    sel.value = [...sel.options].some((o) => o.value === prevSel) ? prevSel : 'all';
  }
  const projectFilter = sel?.value || 'all';

  // 泳道分组:session 按 project 归道,未归属垫底
  const laneMap = new Map();
  for (const s of graph.nodes.filter((n) => n.kind === 'session')) {
    const pid = projectOfSession.get(s.id) || null;
    if (projectFilter !== 'all' && pid !== projectFilter) continue;
    if (!laneMap.has(pid)) laneMap.set(pid, []);
    laneMap.get(pid).push(s);
  }
  const projectById = new Map((graph.projects || []).map((p) => [p.id, p]));
  const laneEntries = [...laneMap.entries()].sort((a, b) => {
    if (!a[0]) return 1;
    if (!b[0]) return -1;
    const ac = projectById.get(a[0])?.sessionCount ?? 0;
    const bc = projectById.get(b[0])?.sessionCount ?? 0;
    return bc - ac || a[0].localeCompare(b[0]);
  });

  // 节点数量保护:>800 时强制只画高置信 commit
  const hiConf = (c) => c.evidence === 'declared' || c.evidence === 'observed' || c.node.fileOverlap;
  const countFor = (candidates) => laneEntries.reduce((n, [, sessions]) => (
    n + sessions.length * 2 + sessions.reduce((m, s) => {
      const all = commitsBySession.get(s.id) || [];
      return m + Math.min((candidates ? all : all.filter(hiConf)).length, GRAPH_COMMITS_PER_SESSION);
    }, 0)
  ), 0);
  let effectiveCandidates = graphShowCandidates;
  let guardNote = '';
  if (effectiveCandidates && countFor(true) > GRAPH_NODE_GUARD) {
    effectiveCandidates = false;
    guardNote = tr('节点过多,已收敛到高置信');
  }
  const cb = document.getElementById('graphCandidates');
  if (cb) cb.disabled = !!guardNote;

  // 布局:session 行高 = 其 commit 数(封顶 8)撑开,需求与 session 同水平线
  const pos = new Map();
  const laneHeaders = [];
  const moreLabels = [];
  let y = 10;
  let commitShown = 0;
  let commitTotal = 0;
  for (const [pid, sessions] of laneEntries) {
    const name = pid ? (projectById.get(pid)?.name || pid) : tr('未归属');
    laneHeaders.push({ name, y });
    y += GRAPH_LANE_HEAD;
    for (const s of sessions) {
      const all = commitsBySession.get(s.id) || [];
      commitTotal += all.length;
      const commits = effectiveCandidates ? all : all.filter(hiConf);
      const shown = commits.slice(0, GRAPH_COMMITS_PER_SESSION);
      commitShown += shown.length;
      const rowH = Math.max(1, shown.length) * GRAPH_ROW_H;
      const cy = y + rowH / 2;
      pos.set(s.id, {
        x: GRAPH_COL_X.session, y: cy, w: GRAPH_COL_W.session, kind: 'session',
        label: `${s.provider} · ${clipLabel(s.label, 26)}`, title: s.label,
      });
      const req = reqBySession.get(s.id);
      if (req) {
        pos.set(req.id, {
          x: GRAPH_COL_X.req, y: cy, w: GRAPH_COL_W.req, kind: 'requirement',
          label: clipLabel(req.label, 26), title: req.label,
          originLevel: req.originLevel || null,
        });
      }
      shown.forEach((c, i) => {
        pos.set(c.node.id, {
          x: GRAPH_COL_X.commit, y: y + i * GRAPH_ROW_H + GRAPH_ROW_H / 2, w: GRAPH_COL_W.commit,
          kind: 'commit', label: `${c.node.id.slice(7, 15)} ${clipLabel(c.node.label, 30)}`,
          title: c.node.label, fileOverlap: !!c.node.fileOverlap,
        });
      });
      if (commits.length > shown.length) {
        moreLabels.push({
          x: GRAPH_COL_X.commit,
          y: y + shown.length * GRAPH_ROW_H + GRAPH_ROW_H / 2,
          text: tr`+${commits.length - shown.length} 条`,
        });
      }
      y += rowH;
    }
    y += GRAPH_LANE_GAP;
  }
  const drawnSessions = [...pos.values()].filter((p) => p.kind === 'session').length;
  if (stats) {
    stats.textContent = tr`${laneEntries.length} 个项目 · ${drawnSessions} 对话 · commit ${commitShown}/${commitTotal}${guardNote ? ` · ${guardNote}` : ''}`;
  }

  // 绘制(先边后节点,边压在节点下)
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(GRAPH_WIDTH));
  svg.setAttribute('height', String(Math.max(y, 120)));
  svg.setAttribute('class', 'graph-svg');

  for (const header of laneHeaders) {
    const text = document.createElementNS(SVG_NS, 'text');
    text.setAttribute('x', '8');
    text.setAttribute('y', String(header.y + 16));
    text.setAttribute('class', 'glane-title');
    text.textContent = header.name;
    svg.appendChild(text);
    const rule = document.createElementNS(SVG_NS, 'line');
    rule.setAttribute('x1', '8');
    rule.setAttribute('x2', String(GRAPH_WIDTH - 8));
    rule.setAttribute('y1', String(header.y + 22));
    rule.setAttribute('y2', String(header.y + 22));
    rule.setAttribute('class', 'glane-rule');
    svg.appendChild(rule);
  }

  const adj = new Map();
  const link = (a, b, edgeId) => {
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a).add(b).add(edgeId);
    adj.get(b).add(a).add(edgeId);
  };
  for (const e of graph.edges || []) {
    if (e.kind !== 'has-requirement' && e.kind !== 'landed-in') continue;
    const from = pos.get(e.from);
    const to = pos.get(e.to);
    if (!from || !to) continue; // 被过滤/折叠的端点不画
    const edgeId = `e:${e.from}→${e.to}`;
    const weak = e.kind === 'landed-in' && e.evidenceKind === 'candidate' && !to.fileOverlap;
    const path = document.createElementNS(SVG_NS, 'path');
    const x1 = from.x + from.w;
    const x2 = to.x;
    const mx = x1 + (x2 - x1) / 2;
    path.setAttribute('d', `M ${x1} ${from.y} C ${mx} ${from.y}, ${mx} ${to.y}, ${x2} ${to.y}`);
    path.setAttribute('class', `gedge${weak ? ' gedge-weak' : ''}`);
    path.setAttribute('data-id', edgeId);
    svg.appendChild(path);
    link(e.from, e.to, edgeId);
  }

  for (const [id, p] of pos) {
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', `gnode g-${p.kind}${p.kind === 'requirement' && p.originLevel ? ` g-req-${p.originLevel}` : ''}`);
    g.setAttribute('data-id', id);
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('x', String(p.x));
    rect.setAttribute('y', String(p.y - 11));
    rect.setAttribute('width', String(p.w));
    rect.setAttribute('height', '22');
    rect.setAttribute('rx', '6');
    g.appendChild(rect);
    const text = document.createElementNS(SVG_NS, 'text');
    text.setAttribute('x', String(p.x + 8));
    text.setAttribute('y', String(p.y + 4));
    text.textContent = p.label;
    g.appendChild(text);
    const tip = document.createElementNS(SVG_NS, 'title');
    tip.textContent = p.title || p.label;
    g.appendChild(tip);
    svg.appendChild(g);
  }
  for (const more of moreLabels) {
    const text = document.createElementNS(SVG_NS, 'text');
    text.setAttribute('x', String(more.x + 8));
    text.setAttribute('y', String(more.y + 4));
    text.setAttribute('class', 'g-more');
    text.textContent = more.text;
    svg.appendChild(text);
  }

  // hover 高亮整条链;点击:session → 对话页详情,commit → repo 的 commit 页
  svg.addEventListener('mouseover', (event) => {
    const g = event.target.closest?.('.gnode');
    if (!g) return;
    const id = g.getAttribute('data-id');
    const keep = new Set([id, ...(adj.get(id) || [])]);
    svg.querySelectorAll('.gnode, .gedge').forEach((n) => {
      n.classList.toggle('g-dim', !keep.has(n.getAttribute('data-id')));
    });
  });
  svg.addEventListener('mouseout', () => {
    svg.querySelectorAll('.g-dim').forEach((n) => n.classList.remove('g-dim'));
  });
  svg.addEventListener('click', (event) => {
    const g = event.target.closest?.('.gnode');
    if (!g) return;
    const id = g.getAttribute('data-id') || '';
    const p = pos.get(id);
    if (p?.kind === 'session') {
      navigate('sessions', id);
    } else if (p?.kind === 'requirement') {
      navigate('requirements', id.replace(/^req:/, ''));
    } else if (p?.kind === 'project') {
      navigate('projects', id.replace(/^project:/, ''));
    } else if (p?.kind === 'commit') {
      const url = commitUrl(commitRepo.get(id), id.slice(7));
      if (url) window.open(url, '_blank', 'noopener');
    }
  });

  el.replaceChildren(svg);
}


// ── 图谱页:日历纱线视图(dsh-track calendar-yarn 移植,vanilla SVG)─────

let graphViewMode = 'cols';
let latestCalendar = null;

document.querySelectorAll('[data-graph-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    graphViewMode = btn.getAttribute('data-graph-view');
    document.querySelectorAll('[data-graph-view]').forEach((other) => {
      other.setAttribute('aria-pressed', String(other === btn));
    });
    const colsEl = document.getElementById('graphCanvas');
    const calEl = document.getElementById('calendarCanvas');
    if (colsEl) colsEl.hidden = graphViewMode !== 'cols';
    if (calEl) calEl.hidden = graphViewMode !== 'calendar';
    // 切换过滤条可见性(日历有自己的口径)
    const projectSel = document.getElementById('graphProject');
    const candCheck = document.getElementById('graphCandidates');
    const subCheck = document.getElementById('graphSubagents');
    if (projectSel) projectEl(projectSel, graphViewMode === 'cols');
    if (candCheck) projectEl(candCheck, graphViewMode === 'cols');
    if (subCheck) projectEl(subCheck, graphViewMode === 'cols');
    if (graphViewMode === 'calendar') void refreshCalendar();
  });
});
function projectEl(el, visible) { el.style.display = visible ? '' : 'none'; }

async function refreshCalendar() {
  const el = document.getElementById('calendarCanvas');
  if (!el) return;
  try {
    const days = document.getElementById('usageDays')?.value || '30';
    latestCalendar = await request(`/api/calendar?days=${encodeURIComponent(days)}`);
  } catch {
    latestCalendar = null;
  }
  renderCalendar();
}

function renderCalendar() {
  const el = document.getElementById('calendarCanvas');
  if (!el) return;
  if (!latestCalendar) {
    el.innerHTML = `<div class="usage-empty"><strong>${tr('日历数据不可用')}</strong><span>${tr('daemon 连接失败。')}</span></div>`;
    return;
  }
  const data = latestCalendar;
  if (!data.requirements || data.requirements.length === 0) {
    el.innerHTML = `<div class="usage-empty"><strong>${tr('窗口内没有需求')}</strong><span>${tr('调大天数或先让 agent 干活。')}</span></div>`;
    return;
  }

  // 泳道:活跃项目按需求量排序,零活动的折叠
  const evByProj = {};
  for (const r of data.requirements) evByProj[r.proj] = (evByProj[r.proj] ?? 0) + 1;
  const activeLanes = Object.keys(evByProj).filter((p) => p !== 'unk').sort((a, b) => evByProj[b] - evByProj[a]);
  const lanes = [...activeLanes, ...(evByProj.unk ? ['unk'] : [])];
  const laneIdx = {};
  lanes.forEach((l, i) => { laneIdx[l] = i; });
  const laneOf = (p) => laneIdx[p] !== undefined ? p : 'unk';

  // 布局参数
  const DAY_W = Math.max(64, Math.floor(Math.min(1100, window.innerWidth - 200) / data.days));
  const LANE_H = Math.max(72, Math.min(110, Math.floor(520 / Math.max(1, lanes.length))));
  const TOP = 28;
  const W = data.days * DAY_W + 120;
  const H = TOP + lanes.length * LANE_H + 10;
  const laneY = (i) => TOP + i * LANE_H + LANE_H / 2;

  // 需求节点:格子内贪心螺旋防重叠
  const cells = new Map();
  for (const r of data.requirements) {
    const k = r.day + '|' + laneOf(r.proj);
    const list = cells.get(k) ?? [];
    list.push({ r: 3 + Math.log2((r.events || 1) + 1) * 1.1, req: r });
    cells.set(k, list);
  }
  const pos = new Map();
  for (const [k, items] of cells) {
    const [d, lid] = k.split('|');
    const dd = Number(d), li = laneIdx[lid] ?? lanes.length - 1;
    items.sort((a, b) => b.r - a.r);
    const halfW = DAY_W / 2 - 4, halfH = LANE_H / 2 - 4;
    const placed = [];
    for (const it of items) {
      let ok = false;
      for (let t = 0; t < 200 && !ok; t++) {
        const ang = t * 2.399963, rad = t === 0 ? 0 : 2.0 * Math.sqrt(t) + 2;
        let px = Math.cos(ang) * rad, py = Math.sin(ang) * rad;
        px = Math.max(-halfW + it.r, Math.min(halfW - it.r, px));
        py = Math.max(-halfH + it.r, Math.min(halfH - it.r, py));
        if (!placed.some((q) => { const dx = q.px - px, dy = q.py - py; return dx * dx + dy * dy < (q.r + it.r + 1.5) ** 2; })) {
          it.px = px; it.py = py; placed.push({ px, py, r: it.r }); ok = true;
        }
      }
      if (!ok) { it.px = 0; it.py = 0; }
      pos.set(it.req.id, { x: dd * DAY_W + DAY_W / 2 + (it.px ?? 0), y: laneY(li) + (it.py ?? 0), r: it.r });
    }
  }

  // 纱线:会话的需求序列(≥2 个需求的才画)
  const reqById = new Map(data.requirements.map((r) => [r.id, r]));
  const threads = [];
  for (const session of data.sessions) {
    const list = (session.reqIds ?? []).filter((id) => pos.has(id));
    if (list.length >= 2) threads.push({ sid: session.id, provider: session.provider, list });
  }
  let switchCount = 0;

  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('width', String(W));
  svg.setAttribute('height', String(H));
  svg.setAttribute('class', 'graph-svg calendar-svg');

  // 泳道底色 + 标签
  lanes.forEach((lane, i) => {
    const rect = document.createElementNS(svgNs, 'rect');
    rect.setAttribute('x', '0'); rect.setAttribute('y', String(TOP + i * LANE_H));
    rect.setAttribute('width', String(W)); rect.setAttribute('height', String(LANE_H));
    rect.setAttribute('class', i % 2 === 0 ? 'cal-stripe' : 'cal-stripe-alt');
    svg.appendChild(rect);
    const text = document.createElementNS(svgNs, 'text');
    text.setAttribute('x', '8'); text.setAttribute('y', String(laneY(i) + 3));
    text.setAttribute('class', 'cal-lane-label');
    text.textContent = lane === 'unk' ? tr('未归属') : lane.length > 12 ? lane.slice(0, 12) + '…' : lane;
    svg.appendChild(text);
  });
  // 天分隔线 + 日期标签(每 3 天)
  for (let d = 0; d <= data.days; d += 3) {
    const line = document.createElementNS(svgNs, 'line');
    line.setAttribute('x1', String(d * DAY_W + 120)); line.setAttribute('x2', String(d * DAY_W + 120));
    line.setAttribute('y1', String(TOP)); line.setAttribute('y2', String(H - 10));
    line.setAttribute('class', 'cal-day-line');
    svg.appendChild(line);
    if (d < data.days) {
      const t = new Date(Date.parse(data.dayBase) + d * 86400000);
      const label = document.createElementNS(svgNs, 'text');
      label.setAttribute('x', String(d * DAY_W + 120 + DAY_W / 2));
      label.setAttribute('y', '16');
      label.setAttribute('class', 'cal-day-label');
      label.textContent = `${t.getMonth() + 1}/${t.getDate()}`;
      svg.appendChild(label);
    }
  }
  // 偏移:泳道标签占 120px,所有 x 加 120
  const OX = 120;

  // 纱线(贝塞尔 + 切换菱形)
  for (const t of threads) {
    let g = document.createElementNS(svgNs, 'g');
    g.setAttribute('data-cal-session', t.sid);
    for (let i = 1; i < t.list.length; i++) {
      const a = pos.get(t.list[i - 1]), b = pos.get(t.list[i]);
      if (!a || !b) continue;
      const mx = (a.x + b.x) / 2;
      const path = document.createElementNS(svgNs, 'path');
      path.setAttribute('d', `M ${a.x + OX} ${a.y} C ${mx + OX} ${a.y}, ${mx + OX} ${b.y}, ${b.x + OX} ${b.y}`);
      path.setAttribute('class', 'cal-thread');
      g.appendChild(path);
      const projA = laneOf(reqById.get(t.list[i - 1])?.proj ?? 'unk');
      const projB = laneOf(reqById.get(t.list[i])?.proj ?? 'unk');
      if (projA !== projB) {
        switchCount++;
        const sx = (a.x + b.x) / 2 + OX, sy = (a.y + b.y) / 2;
        const dia = document.createElementNS(svgNs, 'path');
        dia.setAttribute('d', `M ${sx} ${sy - 3.5} L ${sx + 3.5} ${sy} L ${sx} ${sy + 3.5} L ${sx - 3.5} ${sy} Z`);
        dia.setAttribute('class', 'cal-switch');
        g.appendChild(dia);
      }
    }
    svg.appendChild(g);
  }

  // 需求节点
  for (const r of data.requirements) {
    const p = pos.get(r.id);
    if (!p) continue;
    const circle = document.createElementNS(svgNs, 'circle');
    circle.setAttribute('cx', String(p.x + OX)); circle.setAttribute('cy', String(p.y));
    circle.setAttribute('r', String(p.r));
    circle.setAttribute('class', `cal-req cal-req-${r.originLevel}`);
    circle.setAttribute('data-cal-req', r.id);
    const title = document.createElementNS(svgNs, 'title');
    title.textContent = `${r.text} · ${r.events} events · ${r.originLevel}`;
    circle.appendChild(title);
    svg.appendChild(circle);
  }

  // 单监听器事件委托(INV-2208):避免给 3500+ SVG 节点逐一挂闭包引发 Safari 内存暴涨
  svg.addEventListener('click', (event) => {
    const target = event.target;
    const reqEl = target?.closest?.('[data-cal-req]');
    if (reqEl) {
      event.stopPropagation();
      navigate('requirements', reqEl.getAttribute('data-cal-req'));
      return;
    }
    const sessEl = target?.closest?.('[data-cal-session]');
    if (sessEl) {
      event.stopPropagation();
      navigate('sessions', sessEl.getAttribute('data-cal-session'));
    }
  });

  el.replaceChildren(svg);
  const stats = document.getElementById('graphStats');
  if (stats) stats.textContent = tr`${lanes.length} 个项目 · ${data.requirements.length} 需求 · ${threads.length} 纱线 · 切换 ${switchCount}`;
}

// ── 项目页(IA 重设计第一步)────────────────────────────────────
// 列表态 = 项目卡片行;详情态 = agent × 活动 / 需求流 / 产出 commit /
// session 时间线。数据失败静默降级(区块留空,不影响其它 tab)。

let latestProjects = null;
let openProjectId = null;
let latestRequirements = null;
let openRequirementId = null;
let latestPlans = null;
let openPlanId = null;


// ── 文件页:最近被 agent 改动的文件(recent-edits feed) ──────────────
let latestFileEdits = null;

async function refreshFileEdits() {
  const box = document.getElementById('fileEdits');
  if (!box) return;
  try {
    latestFileEdits = await request('/api/recent-edits?days=7&limit=80');
    renderFileEdits(latestFileEdits);
  } catch {
    box.innerHTML = `<div class="usage-empty"><strong>${tr('文件流加载失败')}</strong><span>${tr('daemon 可能正在重启。')}</span></div>`;
  }
}

function renderFileEdits(data) {
  const box = document.getElementById('fileEdits');
  const foot = document.getElementById('fileEditsFoot');
  if (!box) return;
  const files = data?.files || [];
  if (foot) foot.textContent = files.length
    ? tr`最近 7 天 · ${files.length} 个文件 · 数据来自对话里的文件 touch,不是 git diff`
    : tr('最近 7 天没有文件改动记录。跑几轮带编辑工具的对话就有数据。');
  if (files.length === 0) {
    box.innerHTML = `<div class="usage-empty"><strong>${tr('还没有文件改动')}</strong><span>${tr('文件流来自 session 的 tool_use 入参解析。')}</span></div>`;
    return;
  }
  box.innerHTML = files.map((file) => {
    const dir = (file.path || '').split('/');
    const name = dir.pop() || file.path;
    const dirLabel = dir.join('/');
    const chips = (file.sessions || []).map((session) => `
      <button type="button" class="file-edit-chip" data-session="${escapeHtml(session.id)}"
        title="${escapeHtml(session.title || session.id)}">
        ${escapeHtml(session.provider)} · ${escapeHtml((session.title || session.id).slice(0, 40))}
      </button>`).join('');
    const more = file.sessionCount > (file.sessions || []).length
      ? `<span class="muted">${tr`+${file.sessionCount - file.sessions.length} 条`}</span>`
      : '';
    return `
      <div class="file-edit-row">
        <div class="file-edit-path">
          <strong>${escapeHtml(name)}</strong>
          <span class="muted">${escapeHtml(dirLabel)}</span>
          <span class="muted">· ${fmtAgo(file.lastTs ?? data.generatedAt, Date.now())}</span>
        </div>
        <div class="file-edit-sessions">${chips}${more}</div>
      </div>`;
  }).join('');
  box.querySelectorAll('[data-session]').forEach((chip) => {
    chip.addEventListener('click', () => {
      location.hash = `sessions/${chip.getAttribute('data-session')}`;
    });
  });
}

let renderedProjectKey = null;
let projectDetailSeq = 0;
let projectsFetchSeq = 0;

function currentProjectDays() {
  return document.getElementById('projectDays')?.value || document.getElementById('usageDays')?.value || '30';
}

function currentProjectSort() {
  return document.getElementById('projectSort')?.value || 'commit_recent';
}

async function refreshProjects() {
  const listEl = document.getElementById('projectList');
  if (!listEl) return;
  const seq = ++projectsFetchSeq;
  try {
    const days = currentProjectDays();
    const sort = currentProjectSort();
    const codeOnly = document.getElementById('projectCodeOnly')?.checked ?? true;
    const next = await request(`/api/projects?days=${encodeURIComponent(days)}&sort=${encodeURIComponent(sort)}${codeOnly ? '&codeOnly=1' : ''}`);
    if (seq !== projectsFetchSeq) return;
    latestProjects = next;
  } catch {
    if (seq !== projectsFetchSeq) return;
    latestProjects = null;
  }
  renderProjects(false);
}

function projectItemHtml(project) {
  const agents = (project.agents || []).slice(0, 4)
    .map((agent) => escapeHtml(agent.provider))
    .join(' · ');
  const aliasBadge = (project.aliasNames || []).length > 0
    ? ` <span class="muted" title="${tr`已合并: ${escapeHtml(project.aliasNames.join(', '))}`}">+${project.aliasNames.length}</span>`
    : '';
  const commitHint = project.commitSource === 'provenance' ? tr('来自真实 Git 历史归因缓存') : tr('来自会话去重归因');
  const totalExtra = project.totalCommitCount && project.totalCommitCount > project.commitCount
    ? tr` (全量 ${project.totalCommitCount})`
    : '';
  return `
    <button type="button" class="session-item${project.id === openProjectId ? ' active' : ''}" data-project-id="${escapeHtml(project.id)}">
      <strong>${escapeHtml(project.name)}${aliasBadge}</strong>
      <span>${agents || tr('(窗口内无活动)')}</span>
      <span title="${commitHint}">${tr`${project.sessionCount} 对话(${project.userSessionCount} 用户) · ${project.commitCount} commit${totalExtra}${project.lastActive ? ` · ${fmtAgo(project.lastActive, Date.now())}` : ''}`}</span>
    </button>
  `;
}

function renderProjects(forceDetail = false) {
  const listEl = document.getElementById('projectList');
  const readerEl = document.getElementById('projectReader');
  const footEl = document.getElementById('projectCountFoot');
  if (!listEl || !readerEl) return;
  const allProjects = latestProjects?.projects || [];
  if (!latestProjects) {
    renderedProjectKey = null;
    listEl.innerHTML = `<div class="usage-empty"><strong>${tr('项目数据不可用')}</strong><span>${tr('daemon 连接失败。')}</span></div>`;
    return;
  }
  const q = (document.getElementById('projectSearch')?.value || '').trim().toLowerCase();
  const projects = q
    ? allProjects.filter((p) => {
      const hay = `${p.name} ${p.url || ''} ${p.root || ''} ${(p.aliasNames || []).join(' ')}`.toLowerCase();
      return hay.includes(q);
    })
    : allProjects;
  const codeOnly = document.getElementById('projectCodeOnly')?.checked ?? true;
  if (footEl) {
    const total = latestProjects.totalProjects ?? allProjects.length;
    const collapsed = Math.max(0, total - allProjects.length);
    const daysVal = currentProjectDays();
    const winLabel = daysVal === 'all' ? tr('全量窗口') : tr`近 ${daysVal} 天`;
    footEl.textContent = tr`${winLabel} · 显示 ${projects.length} 个项目（共 ${total} 个归并项目${codeOnly && collapsed > 0 ? tr`，已折叠 ${collapsed} 个无 git / 工具 / 零活动目录` : ''}）· 已自动过滤跨仓广播 touch。`;
  }
  if (projects.length === 0) {
    listEl.innerHTML = `<div class="usage-empty"><strong>${q ? tr('没有匹配的项目') : tr('还没有项目')}</strong><span>${q ? tr('换个关键词或取消勾选「仅看活跃代码仓」。') : tr('session 索引出 git 归属后会出现在这里。')}</span></div>`;
    return;
  }
  listEl.innerHTML = projects.map(projectItemHtml).join('');
  if (!listEl.dataset.delegated) {
    listEl.dataset.delegated = '1';
    listEl.addEventListener('click', (event) => {
      const row = event.target?.closest?.('[data-project-id]');
      if (!row || !listEl.contains(row)) return;
      const nextId = row.getAttribute('data-project-id');
      if (!nextId || nextId === openProjectId) return;
      // O(1) 切换左侧选中态,不再重建整棵项目列表 DOM(INV-2198 + INV-2208 事件委托)
      listEl.querySelector('.session-item.active')?.classList.remove('active');
      row.classList.add('active');
      openProjectId = nextId;
      const days = currentProjectDays();
      const wantKey = `${nextId}:${days}`;
      readerEl.innerHTML = `<div class="muted">${tr('读取项目详情…')}</div>`;
      renderedProjectKey = wantKey;
      void loadProjectDetail(nextId, days, wantKey);
    });
  }
  const open = allProjects.find((project) => project.id === openProjectId);
  if (open) {
    const days = currentProjectDays();
    const wantKey = `${open.id}:${days}`;
    // 后台 SSE / 30s 轮询只刷新左侧列表，同一项目同窗口已渲染时绝不重写右侧 DOM，
    // 避免详情区反复闪回「读取项目详情…」或打断历史考古扫描与筛选操作(INV-2197)。
    if (!forceDetail && renderedProjectKey === wantKey) return;
    if (renderedProjectKey !== wantKey) {
      readerEl.innerHTML = `<div class="muted">${tr('读取项目详情…')}</div>`;
    }
    renderedProjectKey = wantKey;
    void loadProjectDetail(open.id, days, wantKey);
  } else if (!openProjectId) {
    renderedProjectKey = null;
    readerEl.innerHTML = `
      <div class="usage-empty">
        <strong>${tr('从左边选一个项目')}</strong>
        <span>${tr('看 agent × 活动、需求流、产出 commit 和 session 时间线。')}</span>
      </div>
    `;
  }
}

document.getElementById('projectDays')?.addEventListener('change', () => { void refreshProjects(); });
document.getElementById('projectSort')?.addEventListener('change', () => { void refreshProjects(); });
document.getElementById('projectSearch')?.addEventListener('input', () => renderProjects(false));
document.getElementById('projectCodeOnly')?.addEventListener('change', () => { void refreshProjects(); });

async function loadProjectDetail(id, daysParam, wantKey) {
  const readerEl = document.getElementById('projectReader');
  if (!readerEl) return;
  const seq = ++projectDetailSeq;
  try {
    const days = daysParam || currentProjectDays();
    const [detail, history] = await Promise.all([
      request(`/api/projects/${encodeURIComponent(id)}?days=${encodeURIComponent(days)}`),
      request(`/api/projects/${encodeURIComponent(id)}/history?days=${encodeURIComponent(days)}`).catch(() => null),
    ]);
    if (seq !== projectDetailSeq || openProjectId !== id) return; // 已切走或有更新请求
    renderedProjectKey = wantKey || `${id}:${days}`;
    readerEl.innerHTML = projectDetailHtml(detail);
    readerEl.querySelectorAll('[data-nav]').forEach((el2) => {
      el2.addEventListener('click', () => {
        const tab = el2.getAttribute('data-nav');
        const navId = el2.getAttribute('data-nav-id');
        navigate(tab, navId || undefined);
      });
    });
    mountProjectHistory(id, detail, history, days);
  } catch {
    if (seq !== projectDetailSeq || openProjectId !== id) return;
    renderedProjectKey = null;
    readerEl.innerHTML = `<div class="usage-empty"><strong>${tr('详情加载失败')}</strong><span>${tr('稍后再试。')}</span></div>`;
  }
}

// Lumen 分类色板,深浅两套主题各有取值;只用于色点和色条,文字保持 --text
const RH_COLORS = {
  claude: 'var(--c-1)',
  codex: 'var(--c-3)',
  devin: 'var(--c-2)',
  factory: 'var(--c-5)',
  cursor: 'var(--c-6)',
  zcode: 'var(--c-7)',
  dependabot: 'var(--c-8)',
  unattributed: 'var(--border-strong)',
};
const RH_PROVIDERS = ['claude', 'codex', 'devin', 'factory', 'cursor', 'zcode', 'dependabot', 'unattributed'];

function rhTierClass(tier) {
  if (!tier) return 'rh-tier-unatt';
  if (tier.startsWith('hunk')) return 'rh-tier-hunk';
  if (tier === 'declared') return 'rh-tier-decl';
  if (tier.startsWith('witnessed')) return 'rh-tier-wit';
  if (tier.includes('touch') || tier.includes('bash')) return 'rh-tier-touch';
  return 'rh-tier-unatt';
}

function mountProjectHistory(projectId, detail, initialReport, initialDays) {
  const container = document.getElementById('projectHistoryBox');
  if (!container) return;
  let report = initialReport;
  let filterProv = '';
  let filterTier = '';
  let filterRelay = false;
  let filterQuery = '';
  let scanning = false;
  let loadingAll = false;
  let currentDays = initialDays || currentProjectDays();

  const render = () => {
    const s = report?.summary;
    const hasData = Boolean(report?.cached && s && s.totalCommits > 0);
    const headerHtml = `
      <div class="rh-header">
        <h3 style="margin:0">${tr('开发历史考古')} <span class="muted">${tr('Commit 级 Agent × Model × 接力（零 LLM · 增量缓存）')}</span></h3>
        <div class="rh-actions">
          <button type="button" class="secondary-btn" data-rh-scan="30" ${scanning ? 'disabled' : ''}>${scanning ? tr('扫描中…') : tr('扫描近 30 天')}</button>
          <button type="button" class="secondary-btn" data-rh-scan="all" ${scanning ? 'disabled' : ''}>${tr('扫描全量历史')}</button>
          <button type="button" class="secondary-btn" data-rh-scan="all" data-rh-refresh="1" ${scanning ? 'disabled' : ''} title="${tr('忽略缓存重新计算全部 commit 归因（含合并别名日志）')}">${tr('强制重扫全量')}</button>
        </div>
      </div>
    `;
    if (!hasData) {
      const hint = !detail.root
        ? tr('该项目未关联本地 .git 目录，无法扫描 commit 历史。')
        : (detail.totalCommitCount > 0 && currentDays !== 'all'
          ? `${tr`当前时间窗（近 ${escapeHtml(currentDays)} 天）内无 commit，全量缓存已有 ${detail.totalCommitCount} 条记录。`}<button type="button" class="secondary-btn" data-rh-show-all style="margin-left:8px">${tr`查看全量 ${detail.totalCommitCount} 条`}</button>`
          : tr('尚无缓存记录，点击上方按钮按需扫描本地 L0 日志与 Git 历史（首次约数秒，后续增量毫秒级）。'));
      container.innerHTML = `${headerHtml}<div class="muted">${hint}</div>`;
      bindScanButtons();
      container.querySelector('[data-rh-show-all]')?.addEventListener('click', async () => {
        currentDays = 'all';
        const next = await request(`/api/projects/${encodeURIComponent(projectId)}/history?days=all`).catch(() => null);
        if (next && openProjectId === projectId) {
          report = next;
          render();
        }
      });
      return;
    }

    const totalRelays = (s.relayCounts?.crossAgentCode || 0) + (s.relayCounts?.crossModelCode || 0) + (s.relayCounts?.multiSessionCode || 0) + (s.relayCounts?.writeThenMerge || 0);
    const kpiHtml = `
      <div class="rh-kpis">
        <div class="rh-kpi"><div class="rh-kpi-label">${tr('作者归因覆盖')}</div><div class="rh-kpi-val">${s.authorAttributed}/${s.totalCommits}</div><div class="rh-kpi-hint">${s.authorPct}% · PR ${s.prCount}</div></div>
        <div class="rh-kpi"><div class="rh-kpi-label">${tr('行级精确匹配')}</div><div class="rh-kpi-val">${s.matchedLinesPct}%</div><div class="rh-kpi-hint">${(s.matchedLines || 0).toLocaleString()}/${(s.totalLines || 0).toLocaleString()}L</div></div>
        <div class="rh-kpi"><div class="rh-kpi-label">${tr('参与 Agent')}</div><div class="rh-kpi-val">${tr`${(s.activeProviders || []).length} 类`}</div><div class="rh-kpi-hint">${escapeHtml((s.activeProviders || []).slice(0, 4).join(', '))}</div></div>
        <div class="rh-kpi"><div class="rh-kpi-label">${tr('多方接力')}</div><div class="rh-kpi-val">${totalRelays}</div><div class="rh-kpi-hint">${tr`跨Agent ${s.relayCounts?.crossAgentCode || 0} · 跨模型 ${s.relayCounts?.crossModelCode || 0}`}</div></div>
      </div>
    `;

    const daily = s.daily || [];
    const maxDay = Math.max(1, ...daily.map((d) => Object.values(d.providers || {}).reduce((a, b) => a + b, 0)));
    const legendHtml = `<div class="rh-legend">${RH_PROVIDERS.filter((p) => p === 'unattributed' ? s.unattributed > 0 : (s.providerCommits?.[p] || 0) > 0).map((p) => `<span><i class="rh-dot" style="background:${RH_COLORS[p] || 'var(--c-8)'}"></i>${escapeHtml(p)} (${p === 'unattributed' ? s.unattributed : s.providerCommits[p]})</span>`).join('')}</div>`;
    const timelineHtml = daily.length > 0 ? `
      ${legendHtml}
      <div class="rh-timeline">${daily.map((d) => {
        const tot = Object.values(d.providers || {}).reduce((a, b) => a + b, 0);
        const tip = `${d.day}: ${tot} commits (` + Object.entries(d.providers || {}).map(([k, v]) => `${k}:${v}`).join(', ') + ')';
        const segs = RH_PROVIDERS.filter((p) => d.providers?.[p]).map((p) => {
          const h = Math.max(2, (d.providers[p] / maxDay) * 100);
          return `<div class="rh-bar-seg" style="height:${h.toFixed(1)}px;background:${RH_COLORS[p] || 'var(--c-8)'}"></div>`;
        }).join('');
        return `<div class="rh-bar-col" title="${escapeHtml(tip)}">${segs}</div>`;
      }).join('')}</div>
      <div class="rh-bar-labels">${daily.map((d, idx) => `<div class="rh-bar-lbl">${idx % Math.ceil(daily.length / 8) === 0 ? escapeHtml(d.day.slice(5)) : ''}</div>`).join('')}</div>
    ` : '';

    const models = s.modelLines || [];
    const maxM = Math.max(1, ...models.map((m) => m.lines));
    const modelHtml = models.slice(0, 8).map((m) => `
      <div class="rh-mod-row">
        <div class="rh-mod-name" title="${escapeHtml(`${m.provider}/${m.model}`)}"><i class="rh-dot" style="background:${RH_COLORS[m.provider] || 'var(--c-8)'}"></i>${escapeHtml(m.model)}</div>
        <div class="rh-mod-bar"><div style="width:${(m.lines / maxM * 100).toFixed(1)}%;background:${RH_COLORS[m.provider] || 'var(--c-8)'}"></div></div>
        <div class="rh-mod-val">${m.lines.toLocaleString()}L</div>
      </div>
    `).join('') || `<div class="muted">${tr('暂无精确行级匹配')}</div>`;

    const dirs = s.dirOwnership || [];
    const dirHtml = dirs.slice(0, 8).map((d) => {
      const tot = Object.values(d.providers || {}).reduce((a, b) => a + b, 0) || 1;
      const segs = RH_PROVIDERS.filter((p) => d.providers?.[p]).map((p) => `<div style="width:${(d.providers[p] / tot * 100).toFixed(1)}%;background:${RH_COLORS[p] || 'var(--c-8)'}" title="${escapeHtml(`${p}: ${d.providers[p]}`)}"></div>`).join('');
      return `
        <div class="rh-mod-row">
          <div class="rh-mod-name" title="${escapeHtml(d.dir)}">${escapeHtml(d.dir)}</div>
          <div class="rh-mod-bar">${segs}</div>
          <div class="rh-mod-val">${d.commits} cmt</div>
        </div>
      `;
    }).join('');

    const allRecs = report.records || [];
    const filtered = allRecs.filter((r) => {
      if (filterProv) {
        const ps = (r.authors || []).map((a) => a.provider);
        if (filterProv === 'unattributed' ? ps.length > 0 : !ps.includes(filterProv)) return false;
      }
      if (filterTier && r.tier !== filterTier) return false;
      if (filterRelay && !r.relayKind) return false;
      if (filterQuery) {
        const q = filterQuery.toLowerCase();
        const hay = `${r.sha} #${r.prNumber || ''} ${r.subject} ${(r.files || []).join(' ')} ${(r.authors || []).map((a) => `${a.provider} ${a.model}`).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const provOpts = (s.activeProviders || []).concat(['unattributed']).map((p) => `<option value="${escapeHtml(p)}"${filterProv === p ? ' selected' : ''}>${escapeHtml(p)}</option>`).join('');
    const totalRecs = report.recordsTotal ?? allRecs.length;
    const isTruncated = Boolean(report.recordsTruncated && totalRecs > allRecs.length);
    const loadAllBtn = isTruncated
      ? `<button type="button" class="secondary-btn" data-rh-load-all ${loadingAll ? 'disabled' : ''}>${loadingAll ? tr('加载中…') : tr`加载全部 ${totalRecs} 条`}</button>`
      : '';
    const countLabel = isTruncated
      ? tr`显示 ${Math.min(filtered.length, 80)} / ${filtered.length}（已拉取最近 ${allRecs.length} / 共 ${totalRecs} 条）`
      : tr`显示 ${Math.min(filtered.length, 80)} / ${filtered.length}`;
    const filtersHtml = `
      <div class="rh-filters">
        <input type="search" data-rh-q value="${escapeHtml(filterQuery)}" placeholder="${tr('搜索 SHA / PR / 标题 / 模型 / 文件…')}" />
        <select data-rh-prov><option value="">${tr('全部 Agent')}</option>${provOpts}</select>
        <select data-rh-tier>
          <option value="">${tr('全部证据档')}</option>
          ${['hunk-matched', 'declared', 'witnessed-author', 'bash-write', 'write-touch', 'merged-only', 'unattributed'].map((t) => `<option value="${t}"${filterTier === t ? ' selected' : ''}>${t}</option>`).join('')}
        </select>
        <label class="session-check"><input type="checkbox" data-rh-relay ${filterRelay ? 'checked' : ''} /> ${tr('仅看接力')}</label>
        <span class="muted">${countLabel}</span>
        ${loadAllBtn}
      </div>
    `;

    const listHtml = filtered.slice(0, 80).map((r) => {
      const prim = r.primaryProvider || 'unattributed';
      const mod = r.primaryModel && r.primaryModel !== 'unknown' ? `/${r.primaryModel}` : '';
      const cov = r.totalDistLines > 0 ? `${Math.round(r.matchedDistLines / r.totalDistLines * 100)}% (${r.matchedDistLines}/${r.totalDistLines}L)` : '—';
      const dt = new Date(r.committedAt).toISOString().slice(5, 16).replace('T', ' ');
      return `
        <div class="rh-commit-row" data-rh-sha="${escapeHtml(r.sha)}">
          <div class="rh-commit-head">
            <span class="muted">${escapeHtml(dt)}</span>
            <span class="attr-sha">${escapeHtml(r.sha.slice(0, 8))}${r.prNumber ? ` #${r.prNumber}` : ''}</span>
            <strong><i class="rh-dot" style="background:${RH_COLORS[prim] || 'var(--c-8)'}"></i>${escapeHtml(prim)}${escapeHtml(mod)}</strong>
            <span class="rh-pill ${rhTierClass(r.tier)}">${escapeHtml(r.tier)}</span>
            ${r.relayKind ? `<span class="rh-pill rh-relay">${escapeHtml(r.relayKind)}</span>` : ''}
            <span class="attr-summary">${escapeHtml(r.subject)}</span>
            <span class="attr-meta">${escapeHtml(cov)}</span>
          </div>
          <div class="rh-commit-detail" hidden>
            <div>${tr`文件 (${r.filesCount}):`} <span class="mono">${escapeHtml((r.files || []).slice(0, 8).join(', '))}${(r.files || []).length > 8 ? ' …' : ''}</span></div>
            ${(r.declared || []).length ? `<div>Git Trailer: <span class="mono">${escapeHtml(r.declared.join(' | '))}</span></div>` : ''}
            ${(r.witnessedAuthor || []).length ? `<div>${tr('作者目击:')} <span class="mono">${escapeHtml(r.witnessedAuthor.join(', '))}</span></div>` : ''}
            ${(r.mergedBy || []).length ? `<div>${tr('合入目击:')} <span class="mono">${escapeHtml(r.mergedBy.join(', '))}</span></div>` : ''}
            ${(r.reviewers || []).length ? `<div>${tr('只读审阅:')} <span class="mono">${escapeHtml(r.reviewers.join(', '))}</span></div>` : ''}
            ${(r.sessions || []).length ? `<div>${tr('行级命中会话:')}${r.sessions.map((ss) => `<div class="mono">  • ${escapeHtml(ss.provider)}/${escapeHtml(ss.model)}: ${ss.lines}L (${ss.strongLines}sL) · ${escapeHtml(ss.sessionId)} · ${escapeHtml(ss.title || '')}</div>`).join('')}</div>` : ''}
          </div>
        </div>
      `;
    }).join('');

    container.innerHTML = `
      ${headerHtml}
      ${kpiHtml}
      ${timelineHtml}
      <div class="rh-two-col">
        <div><div class="rh-subhead">${tr('Agent × Model 行级产出')}</div>${modelHtml}</div>
        <div><div class="rh-subhead">${tr('目录模块归属')}</div>${dirHtml}</div>
      </div>
      ${filtersHtml}
      <div class="rh-commit-list">${listHtml || `<div class="muted">${tr('当前筛选无匹配 commit')}</div>`}</div>
    `;
    bindScanButtons();
    container.querySelector('[data-rh-q]')?.addEventListener('input', (e) => {
      const pos = e.target.selectionStart;
      filterQuery = e.target.value;
      render();
      const next = container.querySelector('[data-rh-q]');
      if (next) {
        next.focus();
        if (typeof pos === 'number') next.setSelectionRange(pos, pos);
      }
    });
    container.querySelector('[data-rh-prov]')?.addEventListener('change', (e) => { filterProv = e.target.value; render(); });
    container.querySelector('[data-rh-tier]')?.addEventListener('change', (e) => { filterTier = e.target.value; render(); });
    container.querySelector('[data-rh-relay]')?.addEventListener('change', (e) => { filterRelay = e.target.checked; render(); });
    container.querySelector('[data-rh-load-all]')?.addEventListener('click', async () => {
      if (loadingAll) return;
      loadingAll = true;
      render();
      try {
        const next = await request(`/api/projects/${encodeURIComponent(projectId)}/history?days=${encodeURIComponent(currentDays)}&limit=0`);
        if (next) report = next;
      } finally {
        loadingAll = false;
        if (openProjectId === projectId) render();
      }
    });
    container.querySelectorAll('.rh-commit-row').forEach((row) => {
      row.addEventListener('click', () => {
        const det = row.querySelector('.rh-commit-detail');
        if (det) det.hidden = !det.hidden;
      });
    });
  };

  const bindScanButtons = () => {
    container.querySelectorAll('[data-rh-scan]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (scanning) return;
        const mode = btn.getAttribute('data-rh-scan');
        const refresh = btn.getAttribute('data-rh-refresh') === '1';
        currentDays = mode === 'all' ? 'all' : String(Number(mode) || 30);
        scanning = true;
        render();
        try {
          const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/history/scan`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ days: mode === 'all' ? 'all' : Number(mode) || 30, ...(refresh ? { refresh: true } : {}) }),
          });
          if (res.ok) {
            report = await res.json();
            void refreshProjects();
          }
        } finally {
          scanning = false;
          if (openProjectId === projectId) render();
        }
      });
    });
  };

  render();
}

function projectDetailHtml(detail) {
  // agent × 活动:本页核心视角,放最上面
  const agentsHtml = (detail.agents || []).map((agent) => `
    <div class="attr-row">
      <span class="attr-path">${escapeHtml(agent.provider)}</span>
      <span class="attr-meta">${tr`${agent.sessions} 对话(${agent.userSessions} 用户${agent.automatedSessions ? tr` + ${agent.automatedSessions} 自动化` : ''}) · ${fmtTokens(agent.tokens)}${agent.lastActive ? ` · ${fmtAgo(agent.lastActive, Date.now())}` : ''}`}</span>
    </div>
  `).join('');

  const allReqs = detail.requirements || [];
  const REQ_CAP = 30;
  const requirementsHtml = allReqs.slice(0, REQ_CAP).map((req) => `
    <button type="button" class="session-related-req" data-nav="requirements" data-nav-id="${escapeHtml(req.id || '')}" data-nav-session="${escapeHtml(req.sessionId)}">
      ${escapeHtml(req.text)}
      <span><i class="req-origin req-origin-${escapeHtml(req.originLevel || 'system_inferred')}">${req.originLevel === 'user_explicit' ? tr('用户原话') : tr('推断')}</i> · ${escapeHtml(req.provider)} · ${fmtAgo(req.updatedAt, Date.now())}</span>
    </button>
  `).join('') + (allReqs.length > REQ_CAP ? `<div class="muted">${tr`仅展示最近 ${REQ_CAP} / 共 ${allReqs.length} 条需求`}</div>` : '');

  const allCommits = detail.commits || [];
  const COMMIT_CAP = 50;
  const commitsHtml = allCommits.slice(0, COMMIT_CAP).map((commit) => {
    const strong = commit.kind !== 'candidate' || commit.fileOverlap;
    const url = commit.pushed === false ? null : commitUrl(commit.repo, commit.sha);
    const sha = escapeHtml(commit.sha.slice(0, 8));
    const shaHtml = url
      ? `<a class="attr-sha" href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${sha}</a>`
      : `<span class="attr-sha${commit.pushed === false ? ' attr-dim' : ''}">${sha}</span>`;
    return `
    <div class="attr-row${strong ? '' : ' attr-dim'}" title="${escapeHtml(commit.sha)}">
      <span class="attr-dot${strong ? ' attr-dot-strong' : ''}">${strong ? '●' : '○'}</span>
      ${shaHtml}
      <span class="attr-summary">${escapeHtml(commit.summary || '(no subject)')}</span>
      <span class="attr-meta">${commit.ts ? fmtAgo(commit.ts, Date.now()) : ''}</span>
    </div>`;
  }).join('') + (allCommits.length > COMMIT_CAP ? `<div class="muted">${tr`仅展示最近 ${COMMIT_CAP} / 共 ${allCommits.length} 条归因 commit（完整历史见上方「开发历史考古」）`}</div>` : '');

  // session 时间线:倒排,上限 50 条防大项目 DOM 膨胀(INV-2208)
  const allSessions = detail.sessions || [];
  const SESSION_CAP = 50;
  const shownSessions = allSessions.slice(0, SESSION_CAP);
  const ids = new Set(shownSessions.map((session) => session.id));
  const sessionsHtml = shownSessions.map((session) => {
    const origin = session.origin && session.origin !== 'user' ? (ORIGIN_LABELS[session.origin] || session.origin) : '';
    const nested = session.parentId && ids.has(session.parentId);
    return `
    <div class="attr-row${nested ? ' project-subagent' : ''}" title="${escapeHtml(session.id)}">
      <span class="attr-path">${nested ? '↳ ' : ''}${escapeHtml(session.title || tr('无标题'))}</span>
      <span class="attr-meta">${escapeHtml(session.provider)}${origin ? ` · ${escapeHtml(origin)}` : ''} · ${fmtAgo(session.updatedAt, Date.now())}</span>
    </div>`;
  }).join('') + (allSessions.length > SESSION_CAP ? `<div class="muted">${tr`仅展示最近 ${SESSION_CAP} / 共 ${allSessions.length} 条对话`}</div>` : '');

  // 计划区(项目 → 计划):该 repo 下的 plan 文件,跳计划详情
  const plansHtml = (detail.plans || []).slice(0, 12).map((plan) => `
    <button type="button" class="session-related-req" data-nav="planfiles" data-nav-id="${escapeHtml(plan.id)}" title="${escapeHtml(plan.path)}">
      ${escapeHtml(plan.title || plan.path.split('/').pop())}
      <span>${escapeHtml(PLAN_KIND_LABELS[plan.kind] || plan.kind)} · ${fmtAgo(plan.activeAt ?? plan.lastSeenAt, Date.now())}</span>
    </button>
  `).join('');
  const aliasRow = (detail.aliasNames || []).length > 0
    ? `<dt>${tr('合并别名')}</dt><dd>${escapeHtml(detail.aliasNames.join(' · '))}</dd>`
    : '';
  return `
    <div class="session-detail-grid">
      <dt>${trc('field', '项目')}</dt><dd>${escapeHtml(detail.name)}</dd>
      <dt>url</dt><dd>${escapeHtml(detail.url)}</dd>
      <dt>${tr('本地根')}</dt><dd>${escapeHtml(detail.root || '--')}</dd>
      ${aliasRow}
    </div>
    <div class="session-attrs" id="projectHistoryBox"><h3>${tr('开发历史考古')}</h3><div class="muted">${tr('加载缓存…')}</div></div>
    <div class="session-attrs"><h3>${tr('Agent × 活动')}</h3>${agentsHtml || `<div class="muted">${tr('窗口内无活动')}</div>`}</div>
    <div class="session-attrs"><h3>${tr('需求流')}</h3>${requirementsHtml || `<div class="muted">${tr('窗口内没有可推导的需求')}</div>`}</div>
    <div class="session-attrs"><h3>${tr('计划')} <span class="muted">${tr`${(detail.plans || []).length} 个 plan 文件`}</span></h3>${plansHtml || `<div class="muted">${tr('该 repo 下没有计划文件')}</div>`}</div>
    <div class="session-attrs"><h3>${tr('产出 commit')} <span class="muted">${tr('● 声明/文件交集 · ○ 时间窗')}</span></h3>${commitsHtml || `<div class="muted">${tr('窗口内无归因 commit')}</div>`}</div>
    <div class="session-attrs"><h3>${tr('Session 时间线')}</h3>${sessionsHtml || `<div class="muted">${tr('窗口内无 session')}</div>`}</div>
  `;
}

// ── 需求页(IA 第三步,ia-redesign §2.3)──────────────────────────

const REQ_LEVEL_LABELS = {
  user_explicit: tr('用户原话'),
  system_inferred: tr('推断'),
};

function reqLevelBadge(level) {
  const key = REQ_LEVEL_LABELS[level] ? level : 'system_inferred';
  return `<i class="req-origin req-origin-${escapeHtml(key)}">${REQ_LEVEL_LABELS[key]}</i>`;
}

// 筛选下推服务端(先筛选后分页,INV-2320):接口默认只返回前 500 条,前端不能在截断后的
// 行上筛选或汇总下拉框。query 记录最近一次成功响应所用的筛选,seq 用来丢弃过期响应。
let requirementsQuery = null;
let requirementsRequestSeq = 0;

function sameFilters(a, b) {
  return Boolean(a) && Boolean(b) && Object.keys(a).length === Object.keys(b).length
    && Object.keys(a).every((key) => a[key] === b[key]);
}

function requirementFilters() {
  return {
    project: document.getElementById('reqProject')?.value || '',
    provider: document.getElementById('reqProvider')?.value || '',
    level: document.getElementById('reqLevel')?.value || '',
  };
}

async function refreshRequirements() {
  const listEl = document.getElementById('reqList');
  if (!listEl) return;
  const days = document.getElementById('usageDays')?.value || '30';
  const query = requirementFilters();
  const params = new URLSearchParams({ days });
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
  const seq = ++requirementsRequestSeq;
  try {
    const data = await request(`/api/requirements?${params}`);
    if (seq !== requirementsRequestSeq) return; // 已被更新的筛选/时间窗请求取代
    latestRequirements = data;
    requirementsQuery = query;
  } catch {
    if (seq !== requirementsRequestSeq) return;
    latestRequirements = null;
  }
  renderRequirements();
}

function fillRequirementFilters(data) {
  const projectSel = document.getElementById('reqProject');
  const providerSel = document.getElementById('reqProvider');
  const levelSel = document.getElementById('reqLevel');
  if (!projectSel || !providerSel || !levelSel) return;
  // facet 口径与对话页一致(c8ed083):各维度计数互不吃对方的选择。选项直接用服务端 facet:
  // 它按整个时间窗口算,不受默认 limit 截断(INV-2320)
  const toFacets = (facets) => new Map((facets || []).map(({ name, count }) => [name, count]));
  const sortDesc = (a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]));
  const fill = (sel, entries, allLabel, labelOf) => {
    const current = sel.value;
    sel.innerHTML = `<option value="">${allLabel}</option>` + [...entries.entries()]
      .sort((a, b) => sortDesc([a[0], a[1]], [b[0], b[1]]))
      .map(([value, count]) => `<option value="${escapeHtml(value)}">${escapeHtml(labelOf(value))} (${count})</option>`)
      .join('');
    sel.value = [...sel.options].some((option) => option.value === current) ? current : '';
  };
  fill(projectSel, toFacets(data.byProject), tr('全部项目'), (name) => name);
  fill(providerSel, toFacets(data.byProvider), tr('全部来源'), (name) => name);
  fill(levelSel, toFacets(data.byLevel), tr('全部证据'), (name) => REQ_LEVEL_LABELS[name] || name);
}

function requirementItemHtml(item) {
  const projects = (item.repoNames || []).slice(0, 2).map(escapeHtml).join(' · ') || tr('(未落到项目)');
  return `
    <button type="button" class="session-item${item.id === openRequirementId ? ' active' : ''}" data-req-open="${escapeHtml(item.id)}">
      <strong>${escapeHtml(item.text)}</strong>
      <span>${reqLevelBadge(item.originLevel)} · ${escapeHtml(item.provider)} · ${projects} · ${fmtAgo(item.ts || item.updatedAt, Date.now())}</span>
    </button>
  `;
}

function renderRequirements() {
  const listEl = document.getElementById('reqList');
  const readerEl = document.getElementById('reqReader');
  if (!listEl || !readerEl) return;
  if (!latestRequirements) {
    listEl.innerHTML = `<div class="usage-empty"><strong>${tr('需求数据不可用')}</strong><span>${tr('daemon 连接失败。')}</span></div>`;
    return;
  }
  // 服务端已按当前筛选返回(先筛选后分页),这里不再二次筛选
  const visible = latestRequirements.requirements || [];
  const total = latestRequirements.total ?? visible.length;
  fillRequirementFilters(latestRequirements);
  // facet 可能把已选值回落成「全部」(该值在其他筛选下没有记录):按回落后的筛选补一次
  // 请求,列表才和下拉框一致。回落只会从有值变空,最多补请求数 = 筛选个数。
  if (requirementsQuery && !sameFilters(requirementFilters(), requirementsQuery)) {
    void refreshRequirements();
    return;
  }
  if (visible.length === 0) {
    listEl.innerHTML = `<div class="usage-empty"><strong>${tr('窗口内没有需求')}</strong><span>${tr('调大天数或放松过滤。')}</span></div>`;
  } else {
    listEl.innerHTML = visible.slice(0, 200).map(requirementItemHtml).join('')
      + (total > 200 ? `<div class="session-more" disabled>${tr`… 还有 ${total - 200} 条,用过滤收窄`}</div>` : '');
    listEl.querySelectorAll('[data-req-open]').forEach((row) => {
      row.addEventListener('click', () => {
        openRequirementId = row.getAttribute('data-req-open');
        renderRequirements();
      });
    });
  }
  const open = (latestRequirements.requirements || []).find((item) => item.id === openRequirementId);
  if (open) {
    readerEl.innerHTML = `<div class="muted">${tr('读取需求详情…')}</div>`;
    void loadRequirementDetail(open.id);
  } else {
    readerEl.innerHTML = `
      <div class="usage-empty">
        <strong>${tr('从左边选一条需求')}</strong>
        <span>${tr('看原话、span 内触碰的文件和产出的 commit。')}</span>
      </div>
    `;
  }
}

async function loadRequirementDetail(id) {
  const readerEl = document.getElementById('reqReader');
  if (!readerEl) return;
  try {
    const detail = await request(`/api/requirements/${encodeURIComponent(id)}`);
    if (openRequirementId !== id) return; // 已切走
    // 请求期间列表换成了不含这一条的结果(筛选/时间窗变化):不把已被排除的详情盖回占位
    if (latestRequirements && !(latestRequirements.requirements || []).some((item) => item.id === id)) return;
    readerEl.innerHTML = requirementDetailHtml(detail);
    readerEl.querySelectorAll('[data-nav]').forEach((el2) => {
      el2.addEventListener('click', () => {
        const tab = el2.getAttribute('data-nav');
        const navId = el2.getAttribute('data-nav-id');
        navigate(tab, navId || undefined);
      });
    });
    bindHandoffButton(readerEl);
    bindKnowledgeCaptureButton(readerEl, detail);
  } catch {
    readerEl.innerHTML = `<div class="usage-empty"><strong>${tr('详情加载失败')}</strong><span>${tr('稍后再试。')}</span></div>`;
  }
}

function requirementDetailHtml(detail) {
  const req = detail.requirement || {};
  const session = detail.session || {};
  const reposHtml = (req.repoNames || []).length
    ? req.repoNames.map(escapeHtml).join(' · ')
    : tr('(span 内没碰到已知 repo)');
  const filesHtml = (detail.files || []).map((file) => `
    <div class="attr-row" title="${escapeHtml(file.path)}">
      <span class="attr-path">${escapeHtml(file.path.split('/').slice(-2).join('/'))}</span>
      <span class="attr-meta">${escapeHtml((file.ops || []).join('/'))} ×${file.count}</span>
    </div>
  `).join('');
  const commitsHtml = (detail.commits || []).map((commit) => `
    <div class="attr-row${commit.kind !== 'candidate' ? '' : ' attr-dim'}">
      <span class="attr-dot${commit.kind !== 'candidate' ? ' attr-dot-strong' : ''}">${commit.kind !== 'candidate' ? '●' : '○'}</span>
      <span class="attr-sha">${escapeHtml((commit.sha || '').slice(0, 8))}</span>
      <span class="attr-summary">${escapeHtml(commit.summary || '(no subject)')}</span>
      <span class="attr-meta">${commit.pushed === false ? tr('未推送') : ''}</span>
    </div>
  `).join('');
  const plansHtml = (detail.plans || []).map((plan) => `
    <button type="button" class="session-related-req" data-nav="planfiles" data-nav-id="${escapeHtml(plan.id)}" title="${escapeHtml(plan.path)}">
      ${escapeHtml(plan.title || plan.path.split('/').pop())}
      <span>${escapeHtml(PLAN_KIND_LABELS[plan.kind] || plan.kind)}</span>
    </button>
  `).join('');
  return `
    <div class="session-detail-grid">
      <dt>${trc('field', '需求')}</dt><dd>${escapeHtml(req.text || '')}</dd>
      <dt>${tr('证据')}</dt><dd>${reqLevelBadge(req.originLevel)}</dd>
      <dt>${trc('field', '项目')}</dt><dd>${escapeHtml(reposHtml)}</dd>
      <dt>${tr('源对话')}</dt><dd><button type="button" class="inline-link" data-nav="sessions" data-nav-id="${escapeHtml(session.id || '')}">${escapeHtml(session.provider || '')}:${escapeHtml(session.title || session.id || '')}</button></dd>
      <dt>${tr('时间')}</dt><dd>${req.ts ? fmtAgo(req.ts, Date.now()) : '--'}</dd>
    </div>
    <div class="session-attrs"><h3>${tr('相关计划')} <span class="muted">${tr('span 内触碰的 plan 文件')}</span></h3>${plansHtml || `<div class="muted">${tr('span 内没有触碰计划文件')}</div>`}</div>
    <div class="session-attrs"><h3>${tr('span 内文件')} <span class="muted">${tr`${detail.filesTotal || 0} 个,按触碰次数`}</span></h3>${filesHtml || `<div class="muted">${tr('span 内没有文件触碰')}</div>`}</div>
    <div class="session-attrs"><h3>${tr('span 内 commit')} <span class="muted">${tr('● 声明 · ○ 时间窗')}</span></h3>${commitsHtml || `<div class="muted">${tr('span 内没有归因 commit')}</div>`}</div>
    <button type="button" class="secondary-btn handoff-btn" data-handoff="requirement" data-handoff-id="${escapeHtml(req.id || '')}">${tr('交接…')}</button>
    <button type="button" class="secondary-btn handoff-btn" data-knowledge-capture>${tr('存为经验卡')}</button>
    <div id="handoffPanel"></div>
    <div id="knowledgeCapturePanel"></div>
  `;
}

['reqProject', 'reqProvider', 'reqLevel'].forEach((id) => {
  document.getElementById(id)?.addEventListener('change', () => { void refreshRequirements(); });
});

// ── 经验卡(INV-485):约束/决定/失败尝试的人工证据沉淀 ─────────────
// 边界:candidate 不进 agent 默认查询;审核(reviewer 署名)是唯一晋级路径;
// 过期由查询层按时间推导。这里只做管理与人工核对。

let latestKnowledge = null;
let openKnowledgeId = null;
const KNOWLEDGE_KIND_LABELS = { constraint: tr('约束'), decision: tr('决定'), 'failed-attempt': tr('失败尝试') };

// notice:操作成功的提示。重渲染会换掉 #kcResult,所以渲染完再写一次。
async function refreshKnowledge(notice = '') {
  if (!document.getElementById('knowledgeList')) return;
  try {
    const view = document.getElementById('knowledgeView')?.value || 'effective';
    latestKnowledge = await request(`/api/knowledge/cards?view=${encodeURIComponent(view)}&limit=100`);
  } catch {
    latestKnowledge = null;
  }
  renderKnowledge();
  const resultEl = notice && document.getElementById('knowledgeReader')?.querySelector('#kcResult');
  if (resultEl) resultEl.textContent = notice;
}

function knowledgeStatusBadge(card, now = Date.now()) {
  if (card.status === 'reviewed' && card.expiresAt && card.expiresAt <= now) return `<span class="muted">${tr('已过期')}</span>`;
  if (card.status === 'reviewed') return `<span class="lineage-landed ok" title="${tr('已人工审核')}">${lumenIcon('check')}</span>`;
  if (card.status === 'rejected') return `<span class="muted">${trc('state', '驳回')}</span>`;
  return `<span class="plan-audit-warn">${tr('待审核')}</span>`;
}

function knowledgeCardHtml(card) {
  const now = Date.now();
  const scope = [card.repo, (card.scopePaths || []).join(', '), card.versionRange].filter(Boolean).join(' · ');
  const sourcesHtml = (card.sourceRefs || []).map((ref) => `
    <div class="attr-row"><span class="attr-path">${escapeHtml(ref.ref)}</span>${ref.note ? `<span class="attr-meta">${escapeHtml(ref.note)}</span>` : ''}</div>
  `).join('');
  const counterHtml = (card.counterexamples || []).map((cx) => `
    <div class="attr-row attr-dim"><span class="attr-summary">${lumenIcon('alert')} ${escapeHtml(cx.text)}</span><span class="attr-meta">${cx.at ? fmtAgo(cx.at, now) : ''}</span></div>
  `).join('');
  const actionsHtml = card.status === 'candidate'
    ? `
      <div class="handoff-actions">
        <input id="kcReviewer" type="text" placeholder="${tr('审核人署名')}" size="10" />
        <button type="button" class="secondary-btn" data-kc-review>${tr('审核通过')}</button>
        <button type="button" class="secondary-btn" data-kc-reject>${tr('驳回')}</button>
      </div>`
    : card.status === 'reviewed'
      ? `
      <div class="handoff-actions">
        <button type="button" class="secondary-btn" data-kc-reopen>${tr('退回待审核')}</button>
      </div>`
      : '';
  return `
    <div class="session-detail-grid">
      <dt>${tr('类型')}</dt><dd>${KNOWLEDGE_KIND_LABELS[card.kind] || card.kind} ${knowledgeStatusBadge(card)}</dd>
      <dt>${tr('问题/场景')}</dt><dd>${escapeHtml(card.problem)}</dd>
      <dt>${tr('结论/动作')}</dt><dd>${escapeHtml(card.action)}</dd>
      ${card.preconditions ? `<dt>${tr('前置条件')}</dt><dd>${escapeHtml(card.preconditions)}</dd>` : ''}
      ${scope ? `<dt>${tr('适用范围')}</dt><dd>${escapeHtml(scope)}</dd>` : ''}
      ${card.expiresAt ? `<dt>${tr('到期')}</dt><dd>${fmtAgo(card.expiresAt, now)}${card.expiresAt <= now ? tr('(已过期,不再作为建议)') : ''}</dd>` : ''}
      <dt>${tr('审核')}</dt><dd>${card.reviewer ? `${escapeHtml(card.reviewer)} · ${card.reviewedAt ? fmtAgo(card.reviewedAt, now) : '--'}` : tr('未审核')}</dd>
    </div>
    <div class="session-attrs"><h3>${tr('来源证据')} <span class="muted">${tr`${(card.sourceRefs || []).length} 条`}</span></h3>${sourcesHtml || `<div class="muted">${tr('无')}</div>`}</div>
    ${counterHtml ? `<div class="session-attrs"><h3>${tr('反例')} <span class="muted">${tr`${card.counterexamples.length} 条`}</span></h3>${counterHtml}</div>` : ''}
    ${actionsHtml}
    <div class="handoff-actions">
      <input id="kcCounterText" type="text" placeholder="${tr('记录反例:什么情况下这条不成立')}" size="28" />
      <button type="button" class="secondary-btn" data-kc-counter>${tr('加反例')}</button>
    </div>
    <div id="kcResult" class="muted"></div>
  `;
}

function knowledgeFormHtml(prefill = {}) {
  return `
    <div class="session-attrs">
      <h3>${tr('新建经验卡')} <span class="muted">${tr('创建后为待审核,不进默认建议')}</span></h3>
      <div class="handoff-llm">
        <select id="kcKind" aria-label="${tr('类型')}">
          <option value="constraint"${prefill.kind === 'constraint' ? ' selected' : ''}>${tr('约束(什么不允许)')}</option>
          <option value="decision"${prefill.kind === 'decision' ? ' selected' : ''}>${tr('决定(为什么选 A 不选 B)')}</option>
          <option value="failed-attempt"${prefill.kind === 'failed-attempt' ? ' selected' : ''}>${tr('失败尝试(什么条件下不行)')}</option>
        </select>
      </div>
      <div class="session-attrs" style="margin-top:8px">
        <textarea id="kcProblem" rows="2" placeholder="${tr('问题/场景:什么情况下查这张卡')}" style="width:100%">${escapeHtml(prefill.problem || '')}</textarea>
        <textarea id="kcAction" rows="3" placeholder="${tr('结论/动作:约束是什么、决定了什么、什么尝试失败')}" style="width:100%">${escapeHtml(prefill.action || '')}</textarea>
        <textarea id="kcPreconditions" rows="2" placeholder="${tr('前置条件/适用范围说明(可空)')}" style="width:100%">${escapeHtml(prefill.preconditions || '')}</textarea>
        <div class="handoff-llm">
          <input id="kcRepo" type="text" placeholder="${tr('适用仓库(可空=不限)')}" value="${escapeHtml(prefill.repo || '')}" size="18" />
          <input id="kcVersionRange" type="text" placeholder="${tr('适用版本(可空)')}" size="14" />
          <input id="kcExpiresDays" type="number" placeholder="${tr('N 天后到期(可空)')}" min="1" size="10" />
        </div>
        <textarea id="kcSources" rows="2" placeholder="${tr('来源(必填,每行一条:session id / 需求 id / commit sha)')}" style="width:100%">${escapeHtml((prefill.sources || []).join('\n'))}</textarea>
      </div>
      <div class="handoff-actions">
        <button type="button" class="button-primary" data-kc-create>${tr('创建候选卡')}</button>
        <span id="kcResult" class="muted"></span>
      </div>
    </div>
  `;
}

function bindKnowledgeReaderActions(readerEl, cardId) {
  const result = () => readerEl.querySelector('#kcResult');
  readerEl.querySelector('[data-kc-review]')?.addEventListener('click', async () => {
    const reviewer = readerEl.querySelector('#kcReviewer')?.value?.trim();
    if (!reviewer) { result().textContent = tr('审核需要署名。'); return; }
    try {
      await request(`/api/knowledge/cards/${encodeURIComponent(cardId)}/status`, {
        method: 'POST', body: JSON.stringify({ status: 'reviewed', reviewer }),
      });
      const notice = tr('已审核通过。');
      result().textContent = notice;
      void refreshKnowledge(notice);
    } catch (error) { result().textContent = tr`审核失败:${error?.message || error}`; }
  });
  readerEl.querySelector('[data-kc-reject]')?.addEventListener('click', async () => {
    try {
      await request(`/api/knowledge/cards/${encodeURIComponent(cardId)}/status`, {
        method: 'POST', body: JSON.stringify({ status: 'rejected' }),
      });
      const notice = tr('已驳回(保留存档,不再作为建议)。');
      result().textContent = notice;
      void refreshKnowledge(notice);
    } catch (error) { result().textContent = tr`驳回失败:${error?.message || error}`; }
  });
  readerEl.querySelector('[data-kc-reopen]')?.addEventListener('click', async () => {
    try {
      await request(`/api/knowledge/cards/${encodeURIComponent(cardId)}/status`, {
        method: 'POST', body: JSON.stringify({ status: 'candidate' }),
      });
      const notice = tr('已退回待审核。');
      result().textContent = notice;
      void refreshKnowledge(notice);
    } catch (error) { result().textContent = tr`退回失败:${error?.message || error}`; }
  });
  readerEl.querySelector('[data-kc-counter]')?.addEventListener('click', async () => {
    const text = readerEl.querySelector('#kcCounterText')?.value?.trim();
    if (!text) return;
    try {
      await request(`/api/knowledge/cards/${encodeURIComponent(cardId)}/counterexamples`, {
        method: 'POST', body: JSON.stringify({ text }),
      });
      const notice = tr('已记录反例。');
      result().textContent = notice;
      void refreshKnowledge(notice);
    } catch (error) { result().textContent = tr`记录失败:${error?.message || error}`; }
  });
}

async function submitKnowledgeForm(readerEl, extra = {}) {
  const result = readerEl.querySelector('#kcResult');
  const kind = readerEl.querySelector('#kcKind')?.value || 'constraint';
  const problem = readerEl.querySelector('#kcProblem')?.value?.trim() || '';
  const action = readerEl.querySelector('#kcAction')?.value?.trim() || '';
  const sources = (readerEl.querySelector('#kcSources')?.value || '')
    .split('\n').map((line) => line.trim()).filter(Boolean);
  if (!problem || !action || sources.length === 0) {
    result.textContent = tr('问题、结论、来源都必填(经验卡必须可回溯)。');
    return;
  }
  const expiresDays = Number(readerEl.querySelector('#kcExpiresDays')?.value);
  try {
    const res = await request('/api/knowledge/cards', {
      method: 'POST',
      body: JSON.stringify({
        kind,
        problem,
        action,
        preconditions: readerEl.querySelector('#kcPreconditions')?.value?.trim() || undefined,
        repo: readerEl.querySelector('#kcRepo')?.value?.trim() || extra.repo || undefined,
        versionRange: readerEl.querySelector('#kcVersionRange')?.value?.trim() || undefined,
        sourceRefs: sources.map((ref) => ({ ref, note: extra.note })),
        expiresAt: expiresDays >= 1 ? Date.now() + expiresDays * 86_400_000 : undefined,
      }),
    });
    const notice = tr`已创建候选卡 ${res?.card?.id || ''},待人工审核。`;
    result.textContent = notice;
    void refreshKnowledge(notice);
  } catch (error) {
    result.textContent = tr`创建失败:${error?.message || error}`;
  }
}

function bindKnowledgeCreateForm(readerEl, extra = {}) {
  readerEl.querySelector('[data-kc-create]')?.addEventListener('click', () => {
    void submitKnowledgeForm(readerEl, extra);
  });
}

function renderKnowledge() {
  const listEl = document.getElementById('knowledgeList');
  const readerEl = document.getElementById('knowledgeReader');
  if (!listEl || !readerEl) return;
  const footEl = document.getElementById('knowledgeFoot');
  if (!latestKnowledge) {
    listEl.innerHTML = `<div class="usage-empty"><strong>${tr('经验卡数据不可用')}</strong><span>${tr('daemon 连接失败。')}</span></div>`;
    return;
  }
  const counts = latestKnowledge.counts || {};
  if (footEl) {
    footEl.textContent = tr`有效 ${counts.reviewed || 0} · 待审核 ${counts.candidate || 0} · 已过期 ${counts.expired || 0} · 已驳回 ${counts.rejected || 0}。未审核卡不进 agent 默认查询。`;
  }
  const cards = latestKnowledge.cards || [];
  listEl.innerHTML = cards.length > 0
    ? cards.map((card) => `
      <button type="button" class="session-item${card.id === openKnowledgeId ? ' active' : ''}" data-knowledge-open="${escapeHtml(card.id)}">
        <strong>${knowledgeStatusBadge(card)} ${escapeHtml((card.problem || '').slice(0, 70))}</strong>
        <span>${KNOWLEDGE_KIND_LABELS[card.kind] || card.kind} · ${escapeHtml(card.repo || tr('不限仓库'))} · ${fmtAgo(card.updatedAt, Date.now())}</span>
      </button>`).join('')
    : `<div class="usage-empty"><strong>${tr('这个视图没有卡片')}</strong><span>${tr('从需求详情「存为经验卡」,或点右上「新建」。')}</span></div>`;
  listEl.querySelectorAll('[data-knowledge-open]').forEach((row) => {
    row.addEventListener('click', () => {
      openKnowledgeId = row.getAttribute('data-knowledge-open');
      renderKnowledge();
    });
  });
  const open = (latestKnowledge.cards || []).find((card) => card.id === openKnowledgeId);
  if (open) {
    readerEl.innerHTML = knowledgeCardHtml(open);
    bindKnowledgeReaderActions(readerEl, open.id);
  } else {
    readerEl.innerHTML = `
      <div class="usage-empty">
        <strong>${tr('从左边选一张卡')}</strong>
        <span>${tr('或在这里新建。')}</span>
      </div>
      ${knowledgeFormHtml()}
    `;
    bindKnowledgeCreateForm(readerEl);
  }
}

document.getElementById('knowledgeView')?.addEventListener('change', () => {
  openKnowledgeId = null;
  void refreshKnowledge();
});
document.getElementById('knowledgeCreateBtn')?.addEventListener('click', () => {
  openKnowledgeId = null;
  renderKnowledge();
});

// 需求详情 → 沉淀经验卡(预填来源:需求 id + 源 session 引用)
function bindKnowledgeCaptureButton(readerEl, detail) {
  const btn = readerEl.querySelector('[data-knowledge-capture]');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const panel = readerEl.querySelector('#knowledgeCapturePanel');
    if (!panel) return;
    if (panel.innerHTML) { panel.innerHTML = ''; return; }
    const req = detail.requirement || {};
    const session = detail.session || {};
    panel.innerHTML = knowledgeFormHtml({
      problem: req.text || '',
      repo: (req.repoNames || [])[0] || '',
      sources: [
        req.id,
        session.id ? `@session:{${session.id}}` : '',
      ].filter(Boolean),
    });
    bindKnowledgeCreateForm(panel, { note: 'requirement capture' });
  });
}

// ── Handoff(§2.5:指针 + 摘要,三通道交付)────────────────────────

async function loadHandoffPanel(type, sourceId) {
  const wrap = document.getElementById('handoffPanel');
  if (!wrap) return;
  try {
    const [data, llm] = await Promise.all([
      request(`/api/handoff/${encodeURIComponent(type)}/${encodeURIComponent(sourceId)}`),
      request('/api/llm/config').catch(() => null),
    ]);
    const providerOptions = [`<option value="">${tr('关闭')}</option>`]
      .concat((llm?.providers || []).map((p) => (
        `<option value="${escapeHtml(p.id)}"${llm?.llm?.provider === p.id ? ' selected' : ''}>${escapeHtml(p.label)}${p.hasKey ? '' : tr('(无 key)')}</option>`
      )))
      .join('');
    // 额度感知(INV-1427):按可用度排序(ok → tight → unknown),下拉带窗口
    // 摘要;不同订阅单位不等价,只展示真实窗口与重置时间,不折算 token。
    const QUOTA_RANK = { ok: 0, tight: 1, unknown: 2 };
    const quotaByProvider = new Map((data.providerQuota || []).map((q) => [q.provider, q]));
    const injectProviders = (data.providers || ['claude'])
      .map((p) => ({ provider: p, quota: quotaByProvider.get(p) || { availability: 'unknown', quotaLabel: '', windows: [] } }))
      .sort((a, b) => (QUOTA_RANK[a.quota.availability] ?? 2) - (QUOTA_RANK[b.quota.availability] ?? 2));
    const quotaTip = (q) => (q.windows || []).map((w) =>
      `${escapeHtml(w.plan || '')} ${escapeHtml(trServer(w.label))}:${w.percentage != null ? `${Math.round(w.percentage)}%` : '?'}${w.resetAt ? tr` · ${fmtAgo(w.resetAt, Date.now())}重置` : ''}`).join('\n');
    const injectOptions = injectProviders.map(({ provider, quota }) => {
      const badge = quota.availability === 'ok' ? '' : quota.availability === 'tight' ? tr(' (紧张)') : '';
      return `<option value="${escapeHtml(provider)}"${quota.availability === 'unknown' ? ' data-unknown="1"' : ''}>${escapeHtml(provider)} · ${escapeHtml(trServer(quota.quotaLabel) || tr('额度未知'))}${badge}</option>`;
    }).join('');
    const historyRow = data.history?.[0];
    const historyHtml = data.history?.length ? `
      <div class="muted">
        ${tr`交接记录 ${data.history.length} 次(最近 ${fmtAgo(historyRow.createdAt, Date.now())} · ${escapeHtml(historyRow.mode)}${historyRow.provider ? ` · ${escapeHtml(historyRow.provider)}` : ''})`}
        ${historyRow.targetSessionId
          ? ` ${tr('· 已接手:')}<button type="button" class="inline-link" data-nav="sessions" data-nav-id="${escapeHtml(historyRow.targetSessionId)}">${escapeHtml(historyRow.targetSessionId.slice(0, 24))}…</button>`
          : tr(' · 接手会话:待扫描回链')}
      </div>` : '';
    wrap.innerHTML = `
      <div class="session-attrs">
        <h3>${tr('交接')} <span class="muted">${tr('指针 + 摘要,不搬运 transcript')}</span></h3>
        <div class="handoff-llm">
          <span class="muted">${tr('AI 摘要:')}</span>
          <select id="llmProvider" aria-label="LLM provider">${providerOptions}</select>
          <input id="llmModel" type="text" placeholder="${tr('模型 id')}" value="${escapeHtml(llm?.llm?.model || '')}" size="14" />
          <button type="button" class="secondary-btn" data-llm-save>${tr('保存并重生成')}</button>
          ${data.summaryError ? `<span class="plan-audit-warn">${escapeHtml(trServer(data.summaryError))}</span>` : (data.llmUsed ? `<span class="muted">${tr('已启用')}</span>` : '')}
        </div>
        <div class="handoff-actions">
          <button type="button" class="secondary-btn" data-handoff-copy>${tr('复制包')}</button>
          <button type="button" class="secondary-btn" data-handoff-file>${tr('导出 .md')}</button>
          <select id="handoffProvider" aria-label="${tr('注入的 agent(按额度可用度排序)')}" title="${escapeHtml(injectProviders.map(({ provider, quota }) => `${provider}: ${quotaTip(quota) || tr('无窗口')}`).join('\n\n'))}">
            ${injectOptions}
          </select>
          <input id="handoffDir" type="text" placeholder="${tr('目标目录')}" value="${escapeHtml(data.defaultDir || '~/Downloads')}" size="24" />
          <button type="button" class="secondary-btn" data-handoff-agent>${tr('起新会话')}</button>
        </div>
        <div id="handoffResult" class="muted"></div>
        <details class="handoff-preview">
          <summary>${tr('预览包内容')}</summary>
          <pre>${escapeHtml(data.markdown)}</pre>
        </details>
        ${historyHtml}
      </div>
    `;
    wrap.querySelectorAll('[data-nav]').forEach((el) => {
      el.addEventListener('click', () => {
        navigate(el.getAttribute('data-nav'), el.getAttribute('data-nav-id') || undefined);
      });
    });
    wrap.querySelector('[data-llm-save]')?.addEventListener('click', async () => {
      const result = () => document.getElementById('handoffResult');
      try {
        await request('/api/llm/config', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            provider: document.getElementById('llmProvider')?.value || '',
            model: document.getElementById('llmModel')?.value || '',
          }),
        });
        result().textContent = tr('已保存,重新生成交接包…');
        wrap.dataset.open = '1';
        void loadHandoffPanel(type, sourceId);
      } catch (error) {
        result().textContent = tr`保存失败:${error.message}`;
      }
    });
    const result = () => document.getElementById('handoffResult');
    wrap.querySelector('[data-handoff-copy]')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(data.markdown);
        result().textContent = tr('已复制到剪贴板。');
      } catch {
        result().textContent = tr('复制失败(浏览器权限),用导出。');
      }
    });
    wrap.querySelector('[data-handoff-file]')?.addEventListener('click', async () => {
      const dir = document.getElementById('handoffDir')?.value?.trim();
      const res = await request(`/api/handoff/${encodeURIComponent(type)}/${encodeURIComponent(sourceId)}/deliver`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'file', targetDir: dir || undefined }),
      });
      result().textContent = res.ok ? tr`已导出:${res.path}` : tr`导出失败:${trServer(res.error)}`;
    });
    wrap.querySelector('[data-handoff-agent]')?.addEventListener('click', async () => {
      const dir = document.getElementById('handoffDir')?.value?.trim();
      const provider = document.getElementById('handoffProvider')?.value;
      try {
        const res = await request(`/api/handoff/${encodeURIComponent(type)}/${encodeURIComponent(sourceId)}/deliver`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'agent', provider, targetDir: dir || undefined }),
        });
        result().textContent = res.ok
          ? tr`已在 Terminal 启动 ${provider}(包作为首条消息注入)。`
          : tr`启动失败:${trServer(res.error)}`;
      } catch (errorRes) {
        result().textContent = tr`启动失败:${trServer(errorRes?.error) || tr('未知错误')}(包文件已生成,可手动注入)`;
      }
    });
  } catch {
    wrap.innerHTML = `<div class="session-attrs"><h3>${tr('交接')}</h3><div class="muted">${tr('包生成失败')}</div></div>`;
  }
}

function bindHandoffButton(readerEl) {
  const btn = readerEl.querySelector('[data-handoff]');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const panel = document.getElementById('handoffPanel');
    if (!panel) return;
    if (panel.dataset.open === '1') {
      panel.dataset.open = '0';
      panel.innerHTML = '';
      return;
    }
    panel.dataset.open = '1';
    panel.innerHTML = `<div class="muted">${tr('生成交接包…')}</div>`;
    void loadHandoffPanel(btn.getAttribute('data-handoff'), btn.getAttribute('data-handoff-id'));
  });
}

// ── 计划页(计划态实体:PlanFile + 快照序列)───────────────────────

const PLAN_KIND_LABELS = {
  task_plan: 'task_plan',
  progress: 'progress',
  findings: 'findings',
  plan: 'plan',
  todo: 'todo',
  backlog: 'backlog',
  detailed_plan: 'docs/plans',
  handoff: 'handoff',
  unknown: 'markdown',
};

// 同需求页:筛选下推服务端(先筛选后分页,INV-2320),默认响应只有前 300 个文件。
let plansQuery = null;
let plansRequestSeq = 0;

function planFilters() {
  return {
    repo: document.getElementById('planRepo')?.value || '',
    kind: document.getElementById('planKind')?.value || '',
  };
}

async function refreshPlans() {
  const listEl = document.getElementById('planList');
  if (!listEl) return;
  const days = document.getElementById('usageDays')?.value || '30';
  const query = planFilters();
  const params = new URLSearchParams({ days });
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
  const seq = ++plansRequestSeq;
  try {
    const data = await request(`/api/planfiles?${params}`);
    if (seq !== plansRequestSeq) return; // 已被更新的筛选/时间窗请求取代
    latestPlans = data;
    plansQuery = query;
  } catch {
    if (seq !== plansRequestSeq) return;
    latestPlans = null;
  }
  renderPlans();
}

function planItemHtml(plan) {
  const kind = PLAN_KIND_LABELS[plan.kind] || plan.kind;
  const progress = plan.checkboxTotal > 0 ? ` · ☑ ${plan.checkboxChecked}/${plan.checkboxTotal}` : '';
  const dir = plan.path.slice(0, plan.path.lastIndexOf('/'));
  return `
    <button type="button" class="session-item${plan.id === openPlanId ? ' active' : ''}" data-plan-open="${escapeHtml(plan.id)}" title="${escapeHtml(plan.path)}">
      <strong>${escapeHtml(plan.title || plan.path.split('/').pop() || plan.path)}</strong>
      <span><i class="req-origin req-origin-${plan.missingSince ? 'system_inferred' : 'user_explicit'}">${plan.missingSince ? tr('已消失') : kind}</i>${progress} · ${escapeHtml(dir.split('/').slice(-2).join('/'))} · ${fmtAgo(plan.activeAt ?? plan.lastSeenAt, Date.now())}</span>
    </button>
  `;
}

function fillPlanFilters(data) {
  const repoSel = document.getElementById('planRepo');
  const kindSel = document.getElementById('planKind');
  if (!repoSel || !kindSel) return;
  // facet 口径(c8ed083):各维度计数互不吃对方的选择。选项直接用服务端 facet:
  // 它按整个时间窗口算,不受默认 limit 截断(INV-2320)
  const toFacets = (facets) => new Map((facets || []).map(({ name, count }) => [name, count]));
  const sortDesc = (a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]));
  const fill = (sel, entries, allLabel, labelOf) => {
    const current = sel.value;
    sel.innerHTML = `<option value="">${allLabel}</option>` + [...entries.entries()].sort(sortDesc)
      .map(([value, count]) => `<option value="${escapeHtml(value)}">${escapeHtml(labelOf(value))} (${count})</option>`)
      .join('');
    sel.value = [...sel.options].some((option) => option.value === current) ? current : '';
  };
  fill(repoSel, toFacets(data.byRepo), tr('全部项目'), trServer);
  fill(kindSel, toFacets(data.byKind), tr('全部类型'), (value) => PLAN_KIND_LABELS[value] || value);
}

function renderPlans() {
  const listEl = document.getElementById('planList');
  const readerEl = document.getElementById('planReader');
  if (!listEl || !readerEl) return;
  if (!latestPlans) {
    listEl.innerHTML = `<div class="usage-empty"><strong>${tr('计划数据不可用')}</strong><span>${tr('daemon 连接失败。')}</span></div>`;
    return;
  }
  // 服务端已按当前筛选返回(先筛选后分页,最近活跃在前),这里不再二次筛选
  const visible = latestPlans.plans || [];
  const repo = document.getElementById('planRepo')?.value || '';
  fillPlanFilters(latestPlans);
  // facet 把已选值回落成「全部」时,按回落后的筛选补一次请求(同需求页)
  if (plansQuery && !sameFilters(planFilters(), plansQuery)) {
    void refreshPlans();
    return;
  }
  if (visible.length === 0) {
    listEl.innerHTML = `<div class="usage-empty"><strong>${tr('窗口内没有计划文件')}</strong><span>${tr('agent 用 planning-with-files 写计划后会出现在这里。')}</span></div>`;
  } else if (repo) {
    // 已选项目:平铺,最近活跃在前
    listEl.innerHTML = visible.slice(0, 300).map(planItemHtml).join('');
  } else {
    // 默认按项目分组;大组截断,用类型/项目过滤收窄
    const byRepo = new Map();
    for (const plan of visible) {
      const list = byRepo.get(plan.repoName) ?? [];
      list.push(plan);
      byRepo.set(plan.repoName, list);
    }
    // 组头的计数用全窗口 facet:默认响应只带前 300 个文件,组内行数不是项目总数
    const repoTotals = new Map((latestPlans.byRepo || []).map(({ name, count }) => [name, count]));
    const groups = [...byRepo.entries()].sort((a, b) => Math.max(...b[1].map((p) => p.activeAt ?? p.lastSeenAt)) - Math.max(...a[1].map((p) => p.activeAt ?? p.lastSeenAt)));
    const GROUP_CAP = 30;
    const TOTAL_CAP = 250;
    let rendered = 0;
    const chunks = [];
    for (const [name, items] of groups) {
      if (rendered >= TOTAL_CAP) break;
      const take = Math.min(GROUP_CAP, TOTAL_CAP - rendered);
      // 默认响应被截断时,跨在截断点上的项目装进来的行会少于配额:按实际展示的行数计
      const shown = Math.min(take, items.length);
      rendered += shown;
      const groupTotal = repoTotals.get(name) ?? items.length;
      chunks.push(`
        <div class="plan-group-head" title="${items[0]?.repo || ''}">${escapeHtml(trServer(name))}<span>${tr`${groupTotal} 个文件`}</span></div>
        ${items.slice(0, shown).map(planItemHtml).join('')}
        ${groupTotal > shown ? `<div class="session-more" disabled>${tr`… 该项目还有 ${groupTotal - shown} 个,选项目或类型收窄`}</div>` : ''}
      `);
    }
    if (visible.length > rendered) {
      chunks.push(`<div class="session-more" disabled>${tr`… 窗口内共 ${latestPlans.total ?? visible.length} 个计划文件,已展示前 ${rendered} 个`}</div>`);
    }
    listEl.innerHTML = chunks.join('');
  }
  if (!listEl.dataset.delegated) {
    listEl.dataset.delegated = '1';
    listEl.addEventListener('click', (event) => {
      const row = event.target?.closest?.('[data-plan-open]');
      if (!row || !listEl.contains(row)) return;
      openPlanId = row.getAttribute('data-plan-open');
      renderPlans();
    });
  }
  const open = (latestPlans.plans || []).find((plan) => plan.id === openPlanId);
  if (open) {
    readerEl.innerHTML = `<div class="muted">${tr('读取计划详情…')}</div>`;
    void loadPlanDetail(open.id);
  } else {
    readerEl.innerHTML = `
      <div class="usage-empty">
        <strong>${tr('从左边选一个计划文件')}</strong>
        <span>${tr('看快照时间线、当前阶段和谁在推进。')}</span>
      </div>
    `;
  }
}

['planRepo', 'planKind'].forEach((id) => {
  document.getElementById(id)?.addEventListener('change', () => { void refreshPlans(); });
});

async function loadPlanDetail(id) {
  const readerEl = document.getElementById('planReader');
  if (!readerEl) return;
  try {
    const detail = await request(`/api/planfiles/${encodeURIComponent(id)}`);
    if (openPlanId !== id) return; // 已切走
    // 同需求页:请求期间列表已不含这一条时,不把详情盖回占位
    if (latestPlans && !(latestPlans.plans || []).some((plan) => plan.id === id)) return;
    readerEl.innerHTML = planDetailHtml(detail);
    readerEl.querySelectorAll('[data-nav]').forEach((el2) => {
      el2.addEventListener('click', () => {
        const tab = el2.getAttribute('data-nav');
        const navId = el2.getAttribute('data-nav-id');
        navigate(tab, navId || undefined);
      });
    });
    bindHandoffButton(readerEl);
  } catch {
    readerEl.innerHTML = `<div class="usage-empty"><strong>${tr('详情加载失败')}</strong><span>${tr('稍后再试。')}</span></div>`;
  }
}

function planDetailHtml(detail) {
  const plan = detail.plan || {};
  const snapshots = detail.snapshots || [];
  const latest = snapshots[0] || null;
  const sections = latest?.sections || [];
  const sectionsHtml = sections.slice(0, 12).map((section) => {
    const status = section.status ? ` · ${escapeHtml(section.status)}` : '';
    const boxes = section.total > 0 ? ` · ☑ ${section.checked}/${section.total}` : '';
    return `
    <div class="attr-row" title="${escapeHtml(section.heading)}">
      <span class="attr-path">${escapeHtml(section.heading.slice(0, 60))}</span>
      <span class="attr-meta">${boxes}${status}</span>
    </div>`;
  }).join('');
  const timelineHtml = snapshots.slice(0, 20).map((snapshot) => `
    <div class="attr-row" title="commit ${escapeHtml(snapshot.commitSha || '--')}">
      <span class="attr-path">${fmtAgo(snapshot.capturedAt, Date.now())}</span>
      <span class="attr-meta">☑ ${snapshot.checkboxChecked}/${snapshot.checkboxTotal}${snapshot.currentPhase ? ` · ${escapeHtml(snapshot.currentPhase.slice(0, 30))}` : ''}${snapshot.commitSha ? ` · <span class="attr-sha">${escapeHtml(snapshot.commitSha.slice(0, 7))}</span>` : ''}</span>
    </div>
  `).join('');
  const sessionsHtml = (detail.sessions || []).slice(0, 10).map((session) => `
    <button type="button" class="session-related-req" data-nav="sessions" data-nav-id="${escapeHtml(session.id)}" title="${escapeHtml(session.id)}">
      ${escapeHtml(session.requirement?.text || session.title || session.id)}
      <span>${escapeHtml(session.provider)} · ${fmtAgo(session.updatedAt, Date.now())}</span>
    </button>
  `).join('');
  const requirementsHtml = (detail.requirements || []).slice(0, 8).map((req) => `
    <button type="button" class="session-related-req" data-nav="requirements" data-nav-id="${escapeHtml(req.id)}">
      ${escapeHtml(req.text)}
      <span><i class="req-origin req-origin-${escapeHtml(req.originLevel)}">${req.originLevel === 'user_explicit' ? tr('用户原话') : tr('推断')}</i> · ${escapeHtml(req.provider)}</span>
    </button>
  `).join('');
  const planCommitsHtml = (detail.commits || []).slice(0, 10).map((commit) => `
    <div class="attr-row${commit.kind !== 'candidate' ? '' : ' attr-dim'}">
      <span class="attr-dot${commit.kind !== 'candidate' ? ' attr-dot-strong' : ''}">${commit.kind !== 'candidate' ? '●' : '○'}</span>
      <span class="attr-sha">${escapeHtml((commit.sha || '').slice(0, 8))}</span>
      <span class="attr-summary">${escapeHtml(commit.summary || '(no subject)')}</span>
      <span class="attr-meta">${commit.pushed === false ? tr('未推送') : ''}</span>
    </div>
  `).join('');
  const projectHtml = detail.project
    ? `<dt>${trc('field', '项目')}</dt><dd><button type="button" class="inline-link" data-nav="projects" data-nav-id="${escapeHtml(detail.project.id)}">${escapeHtml(detail.project.name)}</button></dd>`
    : (plan.repo ? `<dt>${trc('field', '项目')}</dt><dd>${tr`${escapeHtml(plan.repo)}(未物化)`}</dd>` : '');
  return `
    <div class="session-detail-grid">
      <dt>${trc('field', '文件')}</dt><dd title="${escapeHtml(plan.path)}">${escapeHtml(plan.path)}</dd>
      <dt>${tr('类型')}</dt><dd>${escapeHtml(PLAN_KIND_LABELS[plan.kind] || plan.kind)}${plan.missingSince ? ` · <i class="req-origin req-origin-system_inferred">${tr`已消失 ${fmtAgo(plan.missingSince, Date.now())}`}</i>` : ''}</dd>
      <dt>Goal</dt><dd>${escapeHtml(plan.goal || '--')}</dd>
      <dt>${tr('当前阶段')}</dt><dd>${escapeHtml(latest?.currentPhase || plan.currentPhase || '--')}</dd>
      <dt>${tr('进度')}</dt><dd>${tr`☑ ${latest ? latest.checkboxChecked : 0}/${latest ? latest.checkboxTotal : 0} · ${snapshots.length} 个快照`}</dd>
      ${projectHtml}
    </div>
    <div class="session-attrs"><h3>${tr('阶段/小节(最新快照)')}</h3>${sectionsHtml || `<div class="muted">${tr('无小节结构')}</div>`}</div>
    <div class="session-attrs"><h3>${tr('快照时间线')} <span class="muted">${tr('演进态,只观察不推断')}</span></h3>${timelineHtml || `<div class="muted">${tr('只有一份快照')}</div>`}</div>
    <div class="session-attrs"><h3>${tr('关联需求')} <span class="muted">${tr('触碰 session 的需求实体')}</span></h3>${requirementsHtml || `<div class="muted">${tr('没有关联需求')}</div>`}</div>
    <div class="session-attrs"><h3>${tr('关联 commit')} <span class="muted">${tr('触碰 session 的归因产出')}</span></h3>${planCommitsHtml || `<div class="muted">${tr('没有归因 commit')}</div>`}</div>
    <div class="session-attrs"><h3>${tr('谁在推进')} <span class="muted">${tr('按文件触碰归因')}</span></h3>${sessionsHtml || `<div class="muted">${tr('窗口内没有 session 触碰过该文件')}</div>`}</div>
    <button type="button" class="secondary-btn handoff-btn" data-handoff="planfile" data-handoff-id="${escapeHtml(plan.id)}">${tr('交接…')}</button>
    <div id="handoffPanel"></div>
  `;
}

function sessionDetailHtml(session, pool) {
  const mine = new Set(sessionProjectNames(session));
  const related = (pool || []).filter((row) => (
    row.id !== session.id && sessionProjectNames(row).some((name) => mine.has(name))
  )).slice(0, 8);
  const relatedHtml = related.length
    ? `<div class="session-related">
        <h3>${tr('同项目其它需求')}</h3>
        ${related.map((row) => `
          <button type="button" data-related="${escapeHtml(row.id)}">
            ${escapeHtml(row.title || tr('无标题'))}
            <span>${escapeHtml(row.provider)} · ${fmtAgo(row.updatedAt, Date.now())}</span>
          </button>
        `).join('')}
      </div>`
    : '';
  return `
    <div class="session-detail-grid">
      <dt>${trc('field', '需求')}</dt><dd>${escapeHtml(session.requirement || session.title || tr('（未抽出）'))}</dd>
      <dt>${tr('需求项目')}</dt><dd>${escapeHtml(sessionRepos(session, 'touch').map((repo) => repo.name).join(', ') || tr('（未触碰仓库）'))}</dd>
      <dt>${tr('工作 git')}</dt><dd>${escapeHtml(sessionRepos(session, 'work').map((repo) => repo.name).join(', ') || session.gitName || '--')}</dd>
      <dt>${tr('提交 git')}</dt><dd>${escapeHtml(sessionRepos(session, 'commit').map((repo) => `${repo.name} (${repo.evidenceKind})`).join(', ') || '--')}</dd>
      <dt>Id</dt><dd>${escapeHtml(session.id)}</dd>
      <dt>cwd</dt><dd>${escapeHtml(session.cwd || '--')}</dd>
      ${session.origin && session.origin !== 'user'
        ? `<dt>${tr('启动')}</dt><dd id="sessionLaunchInfo" class="muted">${tr('读取中…')}</dd>`
        : ''}
      <dt>git</dt><dd>${escapeHtml(session.gitRoot || '--')}</dd>
      <dt>${tr('日志')}</dt><dd>${escapeHtml(session.sourceFile || '--')}</dd>
      <dt>${tr('开始')}</dt><dd>${session.startedAt ? fmtTime(session.startedAt, true) : '--'}</dd>
    </div>
    <div id="sessionTodoTrail"></div>
    <div id="sessionPlansTrail"></div>
    <button type="button" class="secondary-btn handoff-btn" data-handoff="session" data-handoff-id="${escapeHtml(session.id)}">${tr('交接…')}</button>
    <div id="handoffPanel"></div>
    <div class="session-actions">
      <button class="secondary-btn" type="button" data-star="${escapeHtml(session.id)}" data-on="${session.starred ? '0' : '1'}">${session.starred ? tr('取消星标') : tr('星标')}</button>
      <button class="secondary-btn" type="button" data-hide="${escapeHtml(session.id)}" data-on="${session.hidden ? '0' : '1'}">${session.hidden ? tr('取消隐藏') : tr('隐藏')}</button>
      <button class="secondary-btn" type="button" data-delete="${escapeHtml(session.id)}">${tr('删除')}</button>
      ${session.sourceFile ? `<button class="secondary-btn" type="button" data-reveal="${escapeHtml(session.id)}">${tr('在 Finder 中显示')}</button>` : ''}
    </div>
    <div id="sessionFiles" class="session-attrs"></div>
    <div id="sessionCommits" class="session-attrs"></div>
    ${relatedHtml}
    <div id="sessionTrace" class="session-trace"></div>
    <div id="sessionTranscript" class="session-transcript"></div>
  `;
}

function fmtTokens(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return Math.round(n).toLocaleString('en-US');
  if (n < 1_000_000) return `${groupedNumber(n / 1000, n >= 10_000 ? 0 : 1)}K`;
  if (n < 1_000_000_000) return `${groupedNumber(n / 1_000_000, n >= 10_000_000 ? 1 : 2)}M`;
  return `${groupedNumber(n / 1_000_000_000, 2)}B`;
}

/** 货币代码表，与后端 src/adapters/util.ts 的 CURRENCY_SYMBOLS 对齐；
 * 前端独立维护一份以避免在 web 里跑一份 Bun。未知币种走 "CODE 1,234.56" 后缀。 */
const CURRENCY_SYMBOLS = {
  CNY: '¥', USD: '$', EUR: '€', GBP: '£', JPY: '¥',
  HKD: 'HK$', TWD: 'NT$', KRW: '₩',
};

/** 单位是否是货币。3 位大写字母且不在 known 枚举里即认作 ISO 4217 货币码。 */
const NON_CURRENCY_UNITS = new Set(['percent', 'requests', 'credits', 'prompts', 'tokens', 'usd']);
function isCurrencyUnit(unit) {
  if (!unit || typeof unit !== 'string') return false;
  if (NON_CURRENCY_UNITS.has(unit.toLowerCase())) return false;
  return /^[A-Z]{3}$/.test(unit.toUpperCase());
}

/** 金额格式化:千分位 + 2 位小数 + 货币符号;非金额走 groupedNumber(0)。 */
function formatWindowValue(value, unit) {
  if (value == null) return '--';
  const n = Number(value);
  if (!Number.isFinite(n)) return '--';
  if (isCurrencyUnit(unit)) {
    const code = unit.toUpperCase();
    const symbol = CURRENCY_SYMBOLS[code] || '';
    const formatted = (Math.round(n * 100) / 100).toLocaleString('en-US', {
      minimumFractionDigits: 2, maximumFractionDigits: 2,
    });
    return symbol ? `${symbol}${formatted}` : `${code} ${formatted}`;
  }
  return groupedNumber(n, 0);
}

function fmtUsd(value) {
  if (value == null) return '--';
  const n = Number(value);
  if (!Number.isFinite(n)) return '--';
  // USD 截到两位小数，避免 0.39999… 之类浮点尾巴
  const rounded = Math.round(n * 100) / 100;
  return `$${rounded.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function usageSourceLabel(source, confidence) {
  if (source === 'official') return confidence === 'official' ? tr('官方 Analytics') : tr('官方');
  return tr('本地日志');
}

function usageRangeLabel(report) {
  if (!report?.since || !report?.until) return tr('所选范围');
  const pad = (n) => String(n).padStart(2, '0');
  const format = (value) => {
    const d = new Date(value);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  return `${format(report.since)} – ${format(report.until)}`;
}

function renderUsage(report) {
  const el = document.getElementById('usageReport');
  if (!el) return;
  const scanNote = report?.scanStatus?.state === 'running'
    ? tr('本地日志扫描中，当前显示上次已保存的数据。')
    : report?.scanStatus?.state === 'error'
      ? tr`本地日志扫描失败：${escapeHtml(trServer(report.scanStatus.error) || tr('未知错误'))}`
      : tr('配额百分比与 token 消耗分开统计。本地成本是模型价格表估算，官方数据保留官方来源标记。');
  if (!report || report.recordCount === 0) {
    el.innerHTML = `
      <div class="usage-empty">
        <strong>${tr('还没有 token usage')}</strong>
        <span>${tr`${scanNote} 点击“扫描本地日志”读取 Codex、Claude、ZCode、Kimi CLI、Grok CLI 和 DSH；官方 Analytics 需要对应的 Admin/API key。`}</span>
      </div>
    `;
    return;
  }
  const totals = report.totals;
  const sourceHtml = report.sources.map((source) => `
    <span class="source-chip source-${escapeHtml(source.source)}">
      ${escapeHtml(usageSourceLabel(source.source, source.confidence))}
      <b>${fmtTokens(source.totalTokens)}</b>
      <small>${source.fetchedAt ? fmtAgo(source.fetchedAt, Date.now()) : ''}</small>
    </span>
  `).join('');
  const models = report.models.map((model) => `
    <tr>
      <td>${escapeHtml(model.provider)}</td>
      <td class="model-cell">${escapeHtml(model.model)}</td>
      <td>${fmtTokens(model.inputTokens)}</td>
      <td>${fmtTokens(model.cachedInputTokens)}</td>
      <td>${fmtTokens(model.cacheCreationInputTokens)}</td>
      <td>${fmtTokens(model.outputTokens)}</td>
      <td>${fmtTokens(model.reasoningOutputTokens)}</td>
      <td>${fmtTokens(model.totalTokens)}</td>
      <td>${fmtUsd(model.estimatedCostUsd)}</td>
      <td><span class="source-label">${escapeHtml(usageSourceLabel(model.source, model.confidence))}</span></td>
    </tr>
  `).join('');
  const dailyMax = Math.max(1, ...report.daily.map((day) => day.totalTokens));
  const dailyHtml = report.daily.map((day) => `
    <div class="daily-row">
      <span>${escapeHtml(day.day || '--')}</span>
      <div class="daily-track"><i style="width:${Math.max(2, day.totalTokens / dailyMax * 100)}%"></i></div>
      <b>${fmtTokens(day.totalTokens)}</b>
    </div>
  `).join('');
  el.innerHTML = `
    <div class="usage-topline">
      <div class="usage-metric"><span>${tr('总 token')}</span><strong>${fmtTokens(totals.totalTokens)}</strong></div>
      <div class="usage-metric"><span>Input</span><strong>${fmtTokens(totals.inputTokens)}</strong></div>
      <div class="usage-metric"><span>Output</span><strong>${fmtTokens(totals.outputTokens)}</strong></div>
      <div class="usage-metric"><span>${tr('估算成本')}</span><strong>${fmtUsd(totals.estimatedCostUsd)}</strong></div>
      <div class="usage-sources">${sourceHtml}</div>
    </div>
    <div class="usage-grid">
      <div class="usage-panel">
        <div class="panel-title">Daily activity <span>${tr`${usageRangeLabel(report)} · 按本地日期`}</span></div>
        <div class="daily-list">${dailyHtml || `<span class="muted">${tr('暂无日数据')}</span>`}</div>
      </div>
      <div class="usage-panel usage-table-panel">
        <div class="panel-title">Model breakdown <span>${tr`${report.models.length} 个模型 · 全部显示`}</span></div>
        <div class="table-scroll">
          <table>
            <thead><tr><th>Provider</th><th>Model</th><th>Input</th><th>Cache read</th><th>Cache create</th><th>Output</th><th>Reasoning</th><th>Total</th><th>Cost</th><th>Source</th></tr></thead>
            <tbody>${models}</tbody>
          </table>
        </div>
      </div>
    </div>
    <div class="usage-note">${tr`${scanNote} 范围：${usageRangeLabel(report)}；左侧配额窗口单独计算。`}</div>
  `;
}

function renderSummary(ov, visiblePlans) {
  const now = Date.now();
  const el = document.getElementById('summary');
  const plans = visiblePlans || ov.plans;
  const okCount = plans.filter((p) => p.status === 'ok').length;
  const issueCount = plans.filter((p) => p.status !== 'ok').length;
  const windows = plans.flatMap((plan) => plan.windows
    .filter((w) => w.percentage != null)
    .map((w) => {
      const isReset = w.resetAt != null && w.resetAt <= now;
      const effectivePercentage = isReset ? 0 : w.percentage;
      return { plan, w, effectivePercentage };
    }))
    .sort((a, b) => (100 - a.effectivePercentage) - (100 - b.effectivePercentage));
  const tight = windows[0];
  const nextReset = plans.flatMap((plan) => plan.windows
    .filter((w) => w.resetAt != null && w.resetAt > now)
    .map((w) => ({ plan, w })))
    .sort((a, b) => a.w.resetAt - b.w.resetAt)[0];

  el.innerHTML = `
    <div class="summary-item">
      <span class="summary-label">${tr('可用 plans')}</span>
      <strong>${okCount}<small> / ${plans.length}</small></strong>
      <span class="summary-detail">${tr('当前可正常读取')}</span>
    </div>
    <div class="summary-item ${issueCount ? 'has-issue' : ''}">
      <span class="summary-label">${tr('需要关注')}</span>
      <strong>${issueCount}</strong>
      <span class="summary-detail">${issueCount ? tr('凭据或数据状态异常') : tr('所有 provider 状态稳定')}</span>
    </div>
    <div class="summary-item">
      <span class="summary-label">${tr('最紧张额度')}</span>
      <strong>${tight ? `${Math.max(0, 100 - tight.effectivePercentage).toFixed(0)}%` : '--'}</strong>
      <span class="summary-detail">${tight ? tr`${escapeHtml(tight.plan.name)} · ${escapeHtml(trServer(tight.w.label))} 剩余` : tr('等待额度数据')}</span>
    </div>
    <div class="summary-item summary-next">
      <span class="summary-label">${tr('下一个恢复')}</span>
      <strong class="summary-countdown" ${nextReset ? `data-reset-at="${nextReset.w.resetAt}"` : ''}>${nextReset ? fmtCountdown(nextReset.w.resetAt, now) : '--'}</strong>
      <span class="summary-detail">${nextReset ? `${escapeHtml(nextReset.plan.name)} · ${fmtTime(nextReset.w.resetAt)}` : tr('暂无可用 reset 时间')}</span>
    </div>
  `;
}

function renderCredentialSettings(card, p) {
  if (p.adapter === 'factory') {
    return `
      <div class="settings-section">
        <div class="settings-title">Factory API key</div>
        <p class="settings-copy">${tr('优先使用 FACTORY_API_KEY 或 <code>~/.factory/.env</code>。也可在 Factory API keys 页面创建 key。')}</p>
        <form class="key-form" data-auth-form>
          <input type="password" name="apiKey" autocomplete="new-password" placeholder="${tr('粘贴 Factory API key')}" aria-label="Factory API key" />
          <button type="submit" class="button-primary">${tr('保存并验证')}</button>
          <button type="button" class="button-quiet" data-auth-auto>${tr('使用自动凭据')}</button>
        </form>
        <div class="settings-links"><a href="https://app.factory.ai/settings/api-keys" target="_blank" rel="noreferrer">${tr('打开 Factory API keys ↗')}</a></div>
      </div>
    `;
  }
  if (p.adapter === 'minimax') {
    return `
      <div class="settings-section">
        <div class="settings-title">MiniMax API key</div>
        <p class="settings-copy">${tr('支持环境变量 <code>MINIMAX_CODING_API_KEY</code>（coding plan 的 <code>sk-cp-*</code> key），但环境变量只对启动 menubar app 的那个 shell 生效，重启 app 后可能丢失；保存在这里则永久生效。')}</p>
        <form class="key-form" data-auth-form>
          <input type="password" name="apiKey" autocomplete="new-password" placeholder="${tr('粘贴 sk-cp-* API key')}" aria-label="MiniMax API key" />
          <button type="submit" class="button-primary">${tr('保存并验证')}</button>
          <button type="button" class="button-quiet" data-auth-auto>${tr('使用环境变量')}</button>
        </form>
      </div>
    `;
  }
  if (p.adapter !== 'glm') {
    if (!p.manualKey) {
      return p.credentialHint ? `<div class="credential-hint">${escapeHtml(trServer(p.credentialHint))}</div>` : '';
    }
    // 通用手动 key 入口：后端 PUT /api/plans/:slug/auth 对所有 adapter 生效，
    // 文案直接用 adapter 的 credentialHint，新增 provider 不需要改这里。
    return `
      <div class="settings-section">
        <div class="settings-title">${escapeHtml(p.name)} API key / token</div>
        <p class="settings-copy">${p.credentialHint ? escapeHtml(trServer(p.credentialHint)) : tr('粘贴凭据后保存并验证；也可回到自动检测。')}</p>
        <form class="key-form" data-auth-form>
          <input type="password" name="apiKey" autocomplete="new-password" placeholder="${tr('粘贴 API key / token')}" aria-label="${escapeHtml(p.name)} API key" />
          <button type="submit" class="button-primary">${tr('保存并验证')}</button>
          <button type="button" class="button-quiet" data-auth-auto>${tr('使用自动凭据')}</button>
        </form>
      </div>
    `;
  }
  return `
    <div class="settings-section">
      <div class="settings-title">GLM API key</div>
      <p class="settings-copy">${tr('GLM quota 使用 API key，不读取 Safari 登录态。支持环境变量 <code>Z_AI_API_KEY</code> 或 <code>ZAI_API_KEY</code>。')}</p>
      <form class="key-form" data-auth-form>
        <input type="password" name="apiKey" autocomplete="new-password" placeholder="${tr('粘贴 Z.ai API key')}" aria-label="GLM API key" />
        <button type="submit" class="button-primary">${tr('保存并验证')}</button>
        <button type="button" class="button-quiet" data-auth-auto>${tr('使用环境变量')}</button>
      </form>
      <div class="settings-links"><a href="https://z.ai/manage-apikey" target="_blank" rel="noreferrer">${tr('打开 z.ai API keys ↗')}</a></div>
    </div>
  `;
}

function renderBrowserSettings(card, p) {
  if (!p.browserSupported) return '';
  const selected = p.browser || 'safari';
  const options = Object.entries(BROWSER_NAMES)
    .map(([id, name]) => `<option value="${id}" ${selected === id ? 'selected' : ''}>${name}</option>`)
    .join('');
  return `
    <div class="settings-section browser-settings">
      <div class="settings-title">${tr('浏览器会话')}</div>
      <div class="browser-row">
        <label>${tr`读取 ${escapeHtml(p.name)} 的登录态`}
          <select data-browser-select aria-label="${tr`${escapeHtml(p.name)} 浏览器`}">${options}</select>
        </label>
        ${p.adapter === 'factory'
          ? `<span class="muted browser-native-note">${tr('由 menubar 自动读取')}</span>`
          : `<button type="button" class="button-quiet" data-browser-auth>${tr('读取并刷新')}</button>`}
      </div>
      <p class="settings-copy">${p.adapter === 'factory' ? tr('Factory 浏览器会话由原生 menubar 读取，token 只保存在当前 daemon 内存。') : tr('仅此 provider 使用该浏览器，会话 token 只保存在当前 daemon 内存。')}</p>
    </div>
  `;
}

/** dsh-track 深链跳转（docs/deep-link-handoff.md）：plan 卡片展示最近活跃会话，
 * 点击打开 http://<DSH_WEB_URL>/s/<sessionId>。url 由 daemon 按 DSH_WEB_URL 生成。 */
function renderSessionJumps(p, now) {
  const byPlan = latestUsage?.byPlan?.find((row) => row.plan === p.slug);
  const sessions = (byPlan?.recentSessions ?? []).filter((s) => s.url);
  if (sessions.length === 0) return '';
  const links = sessions.map((s) =>
    `<a class="session-jump" href="${escapeHtml(s.url)}" target="_blank" rel="noreferrer"
        title="${escapeHtml(s.project ?? s.sessionId)}">↗ ${escapeHtml(fmtAgo(s.timestamp, now))}</a>`)
    .join('');
  return `<div class="session-jumps"><span class="muted">${tr('最近会话')}</span>${links}</div>`;
}

function renderPlan(p, now) {
  const card = document.createElement('article');
  card.className = `card status-${p.status}`;
  const browser = p.browser ? BROWSER_NAMES[p.browser] || p.browser : null;
  const hasSettings = Boolean(p.manualKey) || Boolean(p.browserSupported);
  card.innerHTML = `
    <div class="card-head">
      <div class="provider-title">
        <span class="provider-pip"></span>
        <div>
          <div class="card-name">${escapeHtml(p.name)}</div>
          <div class="card-sub">${escapeHtml(p.slug)} · ${escapeHtml(p.adapter)}${browser ? ` · ${escapeHtml(browser)}` : ''}</div>
        </div>
      </div>
      <div class="card-actions">
        <button type="button" class="card-action-btn" data-disable-plan title="${tr('停止轮询，首页卡片与菜单栏都不再显示；可在「设置」中重新启用')}">${tr('停用')}</button>
        <button type="button" class="card-action-btn" data-hide-plan title="${tr('在首页与菜单栏隐藏此卡片（轮询照常）；可在「设置」中恢复')}">${tr('隐藏')}</button>
        ${hasSettings ? `<button type="button" class="settings-trigger" data-open-settings>${tr('设置')}</button>` : ''}
      </div>
      <div class="badges">
        ${renderTierPill(p, now)}
        ${renderFableIdlePill(p, now)}
        <span class="badge st-${p.status}"><i></i>${STATUS_TEXT[p.status] ?? p.status}</span>
        <span class="badge auth ${p.authStatus}">${authLabel(p.authStatus)}</span>
      </div>
    </div>
    <div class="card-body">
      <div class="wins"></div>
      ${renderSessionJumps(p, now)}
      ${renderQuotaHistory(p)}
      <div class="card-foot">
        <span class="muted">${p.lastFetchedAt ? tr`更新于 ${fmtAgo(p.lastFetchedAt, now)} · ${fmtTime(p.lastFetchedAt, true)}` : tr('暂无成功数据')}</span>
        <button type="button" class="inline-action" data-qh-toggle aria-expanded="${quotaHistoryFor(p.slug).open}">${quotaHistoryFor(p.slug).open ? tr('收起历史') : tr('历史走势')}</button>
        <button type="button" class="inline-action" data-refresh>${tr('刷新 provider')}</button>
      </div>
      <dialog class="settings-dialog" data-settings-dialog>
        <div class="dialog-head">
          <div>
            <div class="dialog-kicker">PROVIDER SETTINGS</div>
            <div class="dialog-title">${escapeHtml(p.name)}</div>
          </div>
          <button type="button" class="dialog-close" data-close-settings aria-label="${tr('关闭设置')}">×</button>
        </div>
        <div class="settings">
        ${renderBrowserSettings(card, p)}
        ${renderCredentialSettings(card, p)}
        <div class="settings-section">
          <div class="settings-title">${tr('网络代理')}</div>
          <p class="settings-copy">${tr`该 provider 的额度请求经此 HTTP(S) 代理出站（可带用户名密码）${p.proxyConfigured ? tr('，<strong>已配置</strong>') : ''}。留空保存=清除（直连）。仅影响 planofplan 自身轮询；终端里的 claude/codex CLI 请在 shell 设 HTTPS_PROXY。`}</p>
          <form class="key-form" data-proxy-form>
            <input type="password" name="proxy" autocomplete="new-password" placeholder="http://user:pass@host:port" aria-label="${tr('HTTP(S) 代理')}" />
            <button type="submit" class="button-primary">${p.proxyConfigured ? tr('更新代理') : tr('保存代理')}</button>
            ${p.proxyConfigured ? `<button type="button" class="button-quiet" data-proxy-clear>${tr('清除代理')}</button>` : ''}
          </form>
        </div>
        <div class="settings-section">
          <div class="settings-title">${tr('卡片展示')}</div>
          <p class="settings-copy">${tr('暂不使用此 provider：<strong>停用</strong>会停止轮询，首页卡片与菜单栏都不显示；<strong>隐藏</strong>只收起卡片，轮询照常。两者都可在全局「设置」随时找回。')}</p>
          <button type="button" class="secondary-btn" data-dialog-disable-plan>${tr('停用此 provider')}</button>
          <button type="button" class="secondary-btn" data-dialog-hide-plan>${tr('仅隐藏卡片（轮询照常）')}</button>
        </div>
        </div>
      </dialog>
      ${p.cooldownUntil && p.cooldownUntil > Date.now()
        ? `<div class="error-line cooldown-line">${p.authStatus === 'invalid'
            ? `${lumenIcon('alert')} ${tr`凭据待修复，约 ${cooldownText(p.cooldownUntil)} 后重试`}`
            : `${lumenIcon('clock')} ${tr`限流冷却中，约 ${cooldownText(p.cooldownUntil)} 后自动恢复`}`}</div>` : ''}
      ${p.lastError ? `<div class="error-line">${escapeHtml(trServer(p.lastError))}</div>` : ''}
    </div>
  `;

  const wins = card.querySelector('.wins');
  if (p.windows.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.innerHTML = `<span class="empty-mark">!</span><span>${escapeHtml(
      p.status === 'not_configured' ? (trServer(p.credentialHint) || tr('请在下方完成凭据配置')) : (trServer(p.lastError) || tr('暂无数据')),
    )}</span>`;
    wins.appendChild(empty);
  } else {
    const tpl = document.getElementById('winTpl');
    for (const w of p.windows) {
      const node = tpl.content.cloneNode(true);
      node.querySelector('.win-label').textContent = trServer(w.label);
      const meta = node.querySelector('.win-meta');
      const isReset = w.resetAt != null && w.resetAt <= now;
      const rawPct = isReset && w.percentage != null ? 0 : w.percentage;
      const rawUsed = isReset && w.used != null ? 0 : w.used;
      const unlimited = w.note === '不限量' && rawPct == null;
      const hasPct = Number.isFinite(rawPct);
      const pct = unlimited ? '∞' : hasPct ? `${rawPct}%` : '';
      // 余额型 provider(used==total 且无 percentage)只显示金额一次,不当配额刻度;
      // 其它场景保留 "used / total" 的习惯(单位由 formatWindowValue 自动识别货币)。
      const sameBalance = w.used != null && w.total != null && Math.abs(w.used - w.total) < 1e-9 && !hasPct;
      const frac = unlimited || sameBalance
        ? (rawUsed != null ? formatWindowValue(rawUsed, w.unit) : '')
        : rawUsed != null && w.total != null
          ? `${formatWindowValue(rawUsed, w.unit)}/${formatWindowValue(w.total, w.unit)}`
          : rawUsed != null ? formatWindowValue(rawUsed, w.unit) : '';
      // 渲染策略——balance-only 主数字走 <b>(白 + 大号,跟 usage-metric 同档);
      // pct-provider 主数字是百分比,used/total 是次要灰字;无 pct 又无值时退回 '--'。
      if (sameBalance) {
        meta.innerHTML = frac ? `<b>${escapeHtml(frac)}</b>` : '<b>--</b>';
      } else if (hasPct || unlimited) {
        meta.innerHTML = `<b>${escapeHtml(pct)}</b>${frac ? `<span class="sep">·</span>${escapeHtml(frac)}` : ''}`;
      } else {
        meta.innerHTML = frac ? `<b>--</b><span class="sep">·</span>${escapeHtml(frac)}` : '<b>--</b>';
      }
      const fill = node.querySelector('.fill');
      fill.className = `fill ${levelClass(rawPct)}`;
      // 余额型 provider 没有百分比刻度,进度条 0 宽、不抢戏。
      fill.style.width = hasPct ? `${rawPct}%` : '0';
      // 时间进度参考线：按窗口时长估算当前时间应到的位置。已重置窗口不显示旧参考线。
      const marker = node.querySelector('.pace-marker');
      if (marker) {
        const pace = timePacePercentage(w, now);
        if (pace != null && hasPct && !isReset) {
          marker.style.left = `${pace}%`;
          marker.hidden = false;
          marker.title = tr`时间进度 ${pace}%`;
        } else {
          marker.hidden = true;
        }
      }
      const reset = node.querySelector('.win-reset');
      const countdown = node.querySelector('.win-countdown');
      // 余额型 provider(无 percentage 概念)不存在"恢复"概念,把整行隐藏,只剩底部 note;
      // 其它 provider 即使 resetAt==null 也保留"恢复时间未知"作为有用提示。
      if (sameBalance) {
        reset.style.display = 'none';
        countdown.style.display = 'none';
        reset.textContent = '';
        countdown.removeAttribute('data-reset-at');
      } else if (w.resetAt == null) {
        reset.style.display = '';
        countdown.style.display = 'none';
        reset.textContent = tr('恢复时间未知');
        countdown.removeAttribute('data-reset-at');
      } else {
        reset.style.display = '';
        countdown.style.display = '';
        reset.textContent = tr`恢复 ${fmtTime(w.resetAt)}`;
        countdown.dataset.resetAt = w.resetAt;
        countdown.textContent = fmtCountdown(w.resetAt, now);
      }
      // 粘性窗口（kimi 月/周）可能沿用上一批成功快照：数据时间明显落后整卡时显式标注来源批次。
      const staleMs = p.lastFetchedAt != null && w.fetchedAt != null ? p.lastFetchedAt - w.fetchedAt : 0;
      const staleLabel = staleMs > 120_000 ? tr`数据 ${fmtAgo(w.fetchedAt, now)}` : '';
      node.querySelector('.win-note').textContent = [trServer(w.note) || '', staleLabel].filter(Boolean).join(' · ');
      wins.appendChild(node);
    }
  }
  bindPlanActions(card, p);
  bindDragReorder(card, p);
  bindQuotaHistory(card, p);
  return card;
}

// ── 配额历史（INV-3564）：plan 卡片内可展开的历史折线 ──────────────────
// 卡片每轮渲染都会被整批 replaceChildren，所以展开状态与已取的数据按 slug 存在这里：
// 重渲染时用缓存同步画出来，数据过期再在后台静默刷新，不闪「加载中」；取数时机由
// QuotaHistoryChart.shouldFetch 决定（含失败退避）。折线本身也由 quota-history.js 计算，
// 这里只管取数与交互。
const QUOTA_HISTORY_RANGES = [
  { days: 1, label: tr('24 小时') },
  { days: 7, label: tr('7 天') },
  { days: 30, label: tr('30 天') },
  { days: 90, label: tr('90 天') },
];
const QH_DATE = new Intl.DateTimeFormat(UI_LOCALE, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const quotaHistoryState = new Map(); // slug → { open, days, data, fetchedAt, error, failedAt, seq, loadingDays }

function quotaHistoryFor(slug) {
  let state = quotaHistoryState.get(slug);
  if (!state) {
    state = { open: false, days: 7, data: null, fetchedAt: 0, error: null, failedAt: 0, seq: 0, loadingDays: null };
    quotaHistoryState.set(slug, state);
  }
  return state;
}

/** 轴标与读数共用的数字格式：整数不带小数位，其余保留一位。 */
function fmtQuotaNumber(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function fmtQuotaPercent(value) {
  return `${fmtQuotaNumber(value)}%`;
}

function quotaHistoryBucketLabel(bucketMs) {
  const minutes = Math.round(bucketMs / 60_000);
  if (minutes < 60) return tr`${minutes} 分钟一桶`;
  const hours = minutes / 60;
  return hours < 24 ? tr`${fmtQuotaNumber(hours)} 小时一桶` : tr`${hours / 24} 天一桶`;
}

function quotaHistoryRangeLabel(days) {
  return QUOTA_HISTORY_RANGES.find((range) => range.days === days)?.label ?? tr`${days} 天`;
}

/** 不悬停时的读数：最新一个桶的均值，和这段时间到过的最高值。 */
function quotaHistoryDefaultReadout(series) {
  const last = series.points[series.points.length - 1];
  const peak = series.points.reduce((top, point) => Math.max(top, point[3]), 0);
  return tr`末值 ${fmtQuotaPercent(last[1])} · 最高 ${fmtQuotaPercent(peak)}`;
}

function renderQuotaHistorySeries(series, index, view) {
  return `<div class="qh-series">
    <div class="qh-head">
      <span class="qh-label">${escapeHtml(trServer(series.label ?? series.window))}</span>
      <span class="qh-readout" data-qh-readout>${quotaHistoryDefaultReadout(series)}</span>
    </div>
    <div class="qh-body">
      <div class="qh-axis" aria-hidden="true"><span>100%</span><span>50%</span><span>0%</span></div>
      ${QuotaHistoryChart.chart(series, { ...view, index })}
    </div>
  </div>`;
}

/** 卡片里的历史区；没展开时什么都不画。只用缓存同步渲染，不发请求。 */
function renderQuotaHistory(p) {
  const state = quotaHistoryFor(p.slug);
  if (!state.open) return '';
  let notice = '';
  let charts = '';
  if (!state.data) {
    notice = state.error ? escapeHtml(state.error) : tr('加载中…');
  } else {
    const view = { from: state.data.from, to: state.data.to };
    charts = state.data.series.map((series, index) => renderQuotaHistorySeries(series, index, view)).join('');
    if (state.loadingDays != null && state.data.days !== state.days) notice = tr('加载中…');
    else if (state.error) {
      // 换范围失败时手里还是旧范围的数据：说清楚失败的是哪一步、画的是哪个范围。
      // 变量各自转义过，整句不再转义（否则会把已转义的部分再转一遍）。
      const ago = escapeHtml(fmtAgo(state.fetchedAt, Date.now()));
      const reason = escapeHtml(state.error);
      notice = state.data.days === state.days
        ? tr`刷新失败，显示的是${ago}：${reason}`
        : tr`切换到「${quotaHistoryRangeLabel(state.days)}」失败，显示的是「${quotaHistoryRangeLabel(state.data.days)}」${ago}的数据：${reason}`;
    } else if (state.data.series.length === 0) notice = tr('这段时间没有可画的数据：窗口没有百分比，或还没采到');
  }
  const ranges = QUOTA_HISTORY_RANGES.map((range) =>
    `<button type="button" class="qh-range" data-qh-days="${range.days}" aria-pressed="${range.days === state.days}">${range.label}</button>`,
  ).join('');
  const meta = state.data
    ? `${quotaHistoryBucketLabel(state.data.bucketMs)} · ${QH_DATE.format(state.data.from)} – ${QH_DATE.format(state.data.to)}`
    : '';
  return `<section class="quota-history" data-quota-history aria-label="${escapeHtml(tr`${p.name} 配额历史`)}">
    <div class="qh-toolbar">
      <div class="qh-ranges" role="group" aria-label="${tr('历史范围')}">${ranges}</div>
      <span class="qh-meta muted">${meta}</span>
    </div>
    ${notice ? `<div class="qh-note">${notice}</div>` : ''}
    ${charts}
  </section>`;
}

/** 只重画这一张卡片的历史区，不动卡片其余部分（悬停读数、设置弹窗都不受影响）。 */
function redrawQuotaHistory(card, p) {
  const state = quotaHistoryFor(p.slug);
  const toggle = card.querySelector('[data-qh-toggle]');
  if (toggle) {
    toggle.textContent = state.open ? tr('收起历史') : tr('历史走势');
    toggle.setAttribute('aria-expanded', String(state.open));
  }
  const previous = card.querySelector('[data-quota-history]');
  const holder = document.createElement('div');
  holder.innerHTML = renderQuotaHistory(p);
  const next = holder.firstElementChild;
  if (!next) previous?.remove();
  else if (previous) previous.replaceWith(next);
  else card.querySelector('.card-foot')?.before(next);
  bindQuotaHistoryPanel(card, p);
}

function bindQuotaHistoryPanel(card, p) {
  const state = quotaHistoryFor(p.slug);
  card.querySelectorAll('[data-qh-days]').forEach((button) => {
    button.addEventListener('click', () => {
      state.days = Number(button.dataset.qhDays);
      redrawQuotaHistory(card, p);
      void loadQuotaHistory(p);
    });
  });
  card.querySelectorAll('.qh-svg[data-qh-index]').forEach((svg) => {
    const readout = svg.closest('.qh-series')?.querySelector('[data-qh-readout]');
    const cursor = svg.querySelector('.qh-cursor');
    svg.addEventListener('mousemove', (event) => {
      const series = state.data?.series[Number(svg.dataset.qhIndex)];
      const rect = svg.getBoundingClientRect();
      if (!series || rect.width <= 0) return;
      const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      const point = QuotaHistoryChart.nearest(series.points, state.data.from + ratio * (state.data.to - state.data.from));
      if (!point) return;
      const x = String(ratio * QuotaHistoryChart.VIEWBOX_WIDTH);
      cursor?.setAttribute('x1', x);
      cursor?.setAttribute('x2', x);
      if (readout) {
        readout.textContent = tr`${QH_DATE.format(point[0])} · 均值 ${fmtQuotaPercent(point[1])} · ${fmtQuotaPercent(point[2])}–${fmtQuotaPercent(point[3])}`;
      }
    });
    svg.addEventListener('mouseleave', () => {
      const series = state.data?.series[Number(svg.dataset.qhIndex)];
      if (series && readout) readout.textContent = quotaHistoryDefaultReadout(series);
    });
  });
}

/** 展开或渲染时调用：要不要（重新）取由 QuotaHistoryChart.shouldFetch 判断（缓存、在途、失败退避）。 */
function maybeLoadQuotaHistory(p) {
  if (QuotaHistoryChart.shouldFetch(quotaHistoryFor(p.slug), Date.now())) void loadQuotaHistory(p);
}

async function loadQuotaHistory(p) {
  const state = quotaHistoryFor(p.slug);
  const seq = ++state.seq;
  state.loadingDays = state.days;
  try {
    const data = await request(`/api/quota/history?plans=${encodeURIComponent(p.slug)}&days=${state.days}`);
    if (seq !== state.seq) return; // 期间又切了范围，丢弃迟到的响应
    state.data = data;
    state.fetchedAt = Date.now();
    state.error = null;
  } catch (error) {
    if (seq !== state.seq) return;
    state.error = error.message;
    state.failedAt = Date.now();
  } finally {
    if (seq === state.seq) state.loadingDays = null;
  }
  const card = document.querySelector(`#grid .card[data-slug="${CSS.escape(p.slug)}"]`);
  if (card && state.open) redrawQuotaHistory(card, p);
}

function bindQuotaHistory(card, p) {
  card.querySelector('[data-qh-toggle]')?.addEventListener('click', () => {
    const state = quotaHistoryFor(p.slug);
    state.open = !state.open;
    redrawQuotaHistory(card, p);
    if (state.open) maybeLoadQuotaHistory(p);
  });
  bindQuotaHistoryPanel(card, p);
  if (quotaHistoryFor(p.slug).open) maybeLoadQuotaHistory(p);
}

/** 拖拽重排：HTML5 DnD，松开后写 localStorage。 */
function bindDragReorder(card, p) {
  card.dataset.slug = p.slug;
  card.draggable = true;
  card.addEventListener('dragstart', (event) => {
    dragInFlight = true;
    event.dataTransfer.setData('text/plain', p.slug);
    event.dataTransfer.effectAllowed = 'move';
    card.classList.add('dragging');
  });
  card.addEventListener('dragend', () => {
    dragInFlight = false;
    card.classList.remove('dragging');
    document.querySelectorAll('.card.drop-before, .card.drop-after')
      .forEach((el) => el.classList.remove('drop-before', 'drop-after'));
  });
  card.addEventListener('dragover', (event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const rect = card.getBoundingClientRect();
    const before = (event.clientY - rect.top) < rect.height / 2;
    card.classList.toggle('drop-before', before);
    card.classList.toggle('drop-after', !before);
  });
  card.addEventListener('dragleave', () => {
    card.classList.remove('drop-before', 'drop-after');
  });
  card.addEventListener('drop', (event) => {
    event.preventDefault();
    const fromSlug = event.dataTransfer.getData('text/plain');
    if (!fromSlug || fromSlug === p.slug) return;
    const grid = card.parentElement;
    if (!grid) return;
    const rect = card.getBoundingClientRect();
    const before = (event.clientY - rect.top) < rect.height / 2;
    const fromEl = grid.querySelector(`[data-slug="${CSS.escape(fromSlug)}"]`);
    if (!fromEl) return;
    grid.insertBefore(fromEl, before ? card : card.nextSibling);
    savePlanOrder([...grid.children].map((c) => c.dataset.slug).filter(Boolean));
  });
}

function bindPlanActions(card, p) {
  const setBusy = (element, busy, label) => {
    if (!element) return;
    if (busy) {
      element.dataset.originalLabel = element.textContent;
      element.textContent = label;
      element.disabled = true;
    } else {
      element.textContent = element.dataset.originalLabel || element.textContent;
      element.disabled = false;
    }
  };
  const select = card.querySelector('[data-browser-select]');
  const browserAuth = card.querySelector('[data-browser-auth]');
  const settingsDialog = card.querySelector('[data-settings-dialog]');
  card.querySelector('[data-open-settings]')?.addEventListener('click', () => settingsDialog?.showModal());
  card.querySelector('[data-close-settings]')?.addEventListener('click', () => settingsDialog?.close());
  settingsDialog?.addEventListener('click', (event) => {
    if (event.target === settingsDialog) settingsDialog.close();
  });
  card.querySelector('[data-hide-plan]')?.addEventListener('click', (event) => {
    event.stopPropagation();
    hidePlan(p.slug, p.name);
  });
  card.querySelector('[data-disable-plan]')?.addEventListener('click', (event) => {
    event.stopPropagation();
    void setPlanEnabled(p, false);
  });
  card.querySelector('[data-dialog-hide-plan]')?.addEventListener('click', () => {
    settingsDialog?.close();
    hidePlan(p.slug, p.name);
  });
  card.querySelector('[data-dialog-disable-plan]')?.addEventListener('click', () => {
    settingsDialog?.close();
    void setPlanEnabled(p, false);
  });
  if (select) {
    select.addEventListener('change', async () => {
      try {
        await request(`/api/plans/${encodeURIComponent(p.slug)}/browser`, {
          method: 'PUT',
          body: JSON.stringify({ browser: select.value }),
        });
        showToast(tr`${p.name} 已切换到 ${BROWSER_NAMES[select.value] || select.value}`);
      } catch (error) {
        showToast(error.message, true);
      }
    });
  }
  if (browserAuth) {
    browserAuth.addEventListener('click', async () => {
      setBusy(browserAuth, true, tr('读取中…'));
      try {
        await request(`/api/plans/${encodeURIComponent(p.slug)}/browser-auth`, {
          method: 'POST',
          body: JSON.stringify({ browser: select.value }),
        });
        showToast(tr`${p.name} 已读取并刷新`);
        await render();
      } catch (error) {
        showToast(error.message, true);
      } finally {
        setBusy(browserAuth, false);
      }
    });
  }
  // 网络代理（INV-2015）：保存/清除后立即触发一次刷新，代理下一轮即生效
  const proxyForm = card.querySelector('[data-proxy-form]');
  if (proxyForm) {
    const saveProxy = async (value, button, busyText) => {
      setBusy(button, true, busyText);
      try {
        await request(`/api/plans/${encodeURIComponent(p.slug)}/proxy`, {
          method: 'PUT',
          body: JSON.stringify({ proxy: value }),
        });
        proxyForm.reset();
        showToast(value ? tr`${p.name} 代理已保存` : tr`${p.name} 已恢复直连`);
        request(`/api/plans/${encodeURIComponent(p.slug)}/refresh`, { method: 'POST' }).catch(() => {});
        await render();
      } catch (error) {
        showToast(error.message, true);
      } finally {
        setBusy(button, false);
      }
    };
    proxyForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const value = proxyForm.elements.proxy.value.trim();
      if (!value) {
        showToast(tr('填写代理地址，或点「清除代理」'), true);
        return;
      }
      await saveProxy(value, proxyForm.querySelector('[type=submit]'), tr('保存中…'));
    });
    proxyForm.querySelector('[data-proxy-clear]')?.addEventListener('click', async (event) => {
      await saveProxy('', event.currentTarget, tr('清除中…'));
    });
  }

  const form = card.querySelector('[data-auth-form]');
  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = form.querySelector('[type=submit]');
      const apiKey = form.elements.apiKey.value.trim();
      if (!apiKey) {
        showToast(tr('请先粘贴 API key'), true);
        return;
      }
      setBusy(button, true, tr('验证中…'));
      try {
        await request(`/api/plans/${encodeURIComponent(p.slug)}/auth`, {
          method: 'PUT',
          body: JSON.stringify({ mode: 'manual', apiKey }),
        });
        form.reset();
        showToast(tr`${p.name} API key 已保存`);
        await render();
      } catch (error) {
        showToast(error.message, true);
      } finally {
        setBusy(button, false);
      }
    });
    form.querySelector('[data-auth-auto]')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      setBusy(button, true, tr('切换中…'));
      try {
        await request(`/api/plans/${encodeURIComponent(p.slug)}/auth`, {
          method: 'PUT',
          body: JSON.stringify({ mode: 'auto' }),
        });
        showToast(tr`${p.name} 将使用环境变量`);
        await render();
      } catch (error) {
        showToast(error.message, true);
      } finally {
        setBusy(button, false);
      }
    });
  }
  card.querySelector('[data-refresh]')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    setBusy(button, true, tr('刷新中…'));
    try {
      await request(`/api/plans/${encodeURIComponent(p.slug)}/refresh`, { method: 'POST' });
      showToast(tr`${p.name} 已刷新`);
      await render();
    } catch (error) {
      showToast(error.message, true);
    } finally {
      setBusy(button, false);
    }
  });
}

function showToast(message, error = false) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.className = `toast visible ${error ? 'toast-error' : ''}`;
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => { toast.className = 'toast'; }, 3200);
}

function tickClock() {
  if (document.hidden) return; // 后台标签页不唤醒 DOM 写入(INV-2208)
  const clock = document.getElementById('heroClock');
  if (clock) clock.textContent = new Intl.DateTimeFormat(UI_LOCALE, {
    hourCycle: 'h23',
    weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(new Date());
  if (latestOverview && currentTab() === 'plans') {
    let hasNewlyReset = false;
    const now = Date.now();
    document.querySelectorAll('[data-reset-at]').forEach((el) => {
      const resetAt = Number(el.dataset.resetAt);
      el.textContent = fmtCountdown(resetAt, now);
      if (Number.isFinite(resetAt) && resetAt <= now && !el.dataset.resetHandled) {
        el.dataset.resetHandled = 'true';
        hasNewlyReset = true;
      }
    });
    if (hasNewlyReset) {
      void render();
    }
  }
}

let renderGeneration = 0;
let lastRenderAt = 0;

async function render(force = false) {
  if (!force && document.hidden) return; // 后台暂停轮询与重绘,防止 Safari 内存持续膨胀(INV-2208)
  const generation = ++renderGeneration;
  lastRenderAt = Date.now();
  const tab = currentTab();
  try {
    const result = await load(tab === 'usage');
    if (generation !== renderGeneration) return;
    latestOverview = result.overview;
    latestBuildInfo = result.buildInfo;
    if (!legacyHiddenMigrated) {
      legacyHiddenMigrated = true;
      void migrateLegacyHiddenPlans();
    }
    if (result.usage) latestUsage = result.usage;
    const now = Date.now();
    document.getElementById('connectionState').className = 'connection connected';
    document.getElementById('connectionState').innerHTML = '<i></i> live';
    document.getElementById('generatedAt').textContent = tr`上次同步 ${fmtTime(latestOverview.generatedAt, true)}`;
    const build = document.getElementById('buildIdentity');
    build.textContent = latestBuildInfo ? `build ${latestBuildInfo.shortCommitSha}` : '';
    build.title = latestBuildInfo
      ? `${latestBuildInfo.commitSha} · ${latestBuildInfo.buildTimestamp}`
      : tr('当前运行构建');
    const orderedPlans = applyOrder(latestOverview.plans);
    const visiblePlans = displayedPlans(orderedPlans);

    renderSummary(latestOverview, visiblePlans);
    // 仅刷新当前激活 Tab(INV-2208):避免停留在 #projects 时每 30s 重拉 1.7MB /api/sessions 或重绘隐藏 Tab DOM
    if (tab === 'usage' && latestUsage) {
      renderUsage(latestUsage);
    } else if (tab === 'sessions') {
      void loadSessionsBackground(generation, false);
    } else if (tab === 'graph') {
      void refreshGraph();
    } else if (tab === 'projects') {
      void refreshProjects();
    } else if (tab === 'requirements') {
      void refreshRequirements();
    } else if (tab === 'planfiles') {
      void refreshPlans();
    } else if (tab === 'files') {
      void refreshFileEdits();
    }
    if (tab !== 'plans') return;
    if (dragInFlight) return;
    // 设置弹窗打开时不替换卡片 DOM：弹窗挂在卡片里，整批 replaceChildren
    // 会把它连根拔掉——表现为「点开设置一闪而关」（恰逢后台轮询渲染时必现，
    // 30s 自动 poll/SSE 都会触发）。弹窗关闭后的下一轮渲染自然补上数据。
    if (document.querySelector('#grid dialog[open]')) return;
    const grid = document.getElementById('grid');
    // 多账号凭据冲突等配置警告(daemon 侧计算)
    const warnEl = document.getElementById('configWarnings');
    if (warnEl) {
      const warns = latestOverview.warnings || [];
      warnEl.hidden = warns.length === 0;
      warnEl.textContent = warns.map(trServer).join(tr('；'));
    }
    const nextGrid = document.createDocumentFragment();
    if (visiblePlans.length === 0 && orderedPlans.length > 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-hidden-prompt';
      const hiddenCount = orderedPlans.filter((p) => p.hidden).length;
      empty.innerHTML = `<span>${tr('首页没有可显示的卡片：都已停用或隐藏')}</span>
        <span class="empty-hidden-actions">
          ${hiddenCount > 0 ? `<button type="button" class="secondary-btn" id="emptyUnhideAllBtn">${tr('全部恢复显示')}</button>` : ''}
          <button type="button" class="secondary-btn" id="emptyOpenSettingsBtn">${tr('在设置里管理')}</button>
        </span>`;
      nextGrid.appendChild(empty);
      empty.querySelector('#emptyUnhideAllBtn')?.addEventListener('click', () => {
        unhideAllPlans();
      });
      empty.querySelector('#emptyOpenSettingsBtn')?.addEventListener('click', () => {
        navigate('settings');
      });
    } else {
      for (const p of visiblePlans) nextGrid.appendChild(renderPlan(p, now));
    }
    grid.replaceChildren(nextGrid);
    syncResetOrderVisibility();
    syncRestoreHiddenVisibility();
  } catch (error) {
    if (generation !== renderGeneration) return;
    document.getElementById('connectionState').className = 'connection disconnected';
    document.getElementById('connectionState').innerHTML = '<i></i> offline';
    document.getElementById('generatedAt').textContent = tr('无法连接本地 daemon');
    document.getElementById('buildIdentity').textContent = '';
    showToast(error.message, true);
  }
}

document.getElementById('refreshBtn').addEventListener('click', async () => {
  const btn = document.getElementById('refreshBtn');
  btn.disabled = true;
  try {
    await request('/api/refresh', { method: 'POST' });
    await render();
  } catch (error) {
    showToast(error.message, true);
  } finally {
    btn.disabled = false;
  }
});

let launchOnStartupEnabled = null; // null = 不可用/未知，按钮保持隐藏

/** 根据 localStorage 是否有用户自定义顺序，显示「恢复默认顺序」入口。 */
function syncResetOrderVisibility() {
  const btn = document.getElementById('resetOrder');
  if (!btn) return;
  btn.hidden = loadPlanOrder().length === 0;
}

/** 根据是否有被隐藏的卡片，显示「恢复已隐藏卡片」入口。 */
function syncRestoreHiddenVisibility() {
  const btn = document.getElementById('restoreHidden');
  if (!btn) return;
  const count = new Set([...hiddenPlanSlugs(), ...loadLegacyHiddenPlans()]).size;
  btn.hidden = count === 0;
  const countEl = document.getElementById('hiddenCount');
  if (countEl) countEl.textContent = String(count);
}

document.getElementById('restoreHidden')?.addEventListener('click', () => {
  unhideAllPlans();
});

document.getElementById('resetOrder')?.addEventListener('click', () => {
  try {
    localStorage.removeItem(ORDER_KEY);
  } catch { /* 静默 */ }
  if (typeof render === 'function') void render();
  syncResetOrderVisibility();
});

function renderStartupToggle(enabled) {
  launchOnStartupEnabled = enabled;
  const btn = document.getElementById('startupToggle');
  btn.innerHTML = `<i></i>${tr('开机自启')}`;
  btn.hidden = false;
  btn.setAttribute('aria-pressed', String(enabled));
  btn.classList.toggle('on', enabled);
}

async function loadStartupSettings() {
  try {
    const settings = await request('/api/settings');
    if (settings.launchOnStartup?.available) {
      renderStartupToggle(Boolean(settings.launchOnStartup.enabled));
    }
  } catch {
    // 离线时保持现有状态，30s 轮询重连后自然恢复
  }
}

document.getElementById('startupToggle')?.addEventListener('click', async (event) => {
  const btn = event.currentTarget;
  if (btn.disabled || launchOnStartupEnabled == null) return;
  const next = !launchOnStartupEnabled;
  btn.disabled = true;
  try {
    const result = await request('/api/settings/launch-on-startup', {
      method: 'PUT',
      body: JSON.stringify({ enabled: next }),
    });
    renderStartupToggle(result.enabled);
    showToast(next
      ? tr('开机自启已开启：已注册登录项与后台守护，页面会短暂重连')
      : tr('开机自启已关闭：注销/重启后不再自动启动，当前服务继续运行'));
    if (next) {
      // 开启会让 daemon 在 launchd 下重启接管，连接短暂中断，稍后重连刷新
      setTimeout(() => { void render(); void loadStartupSettings(); }, 2500);
      setTimeout(() => { void render(); void loadStartupSettings(); }, 7000);
    }
  } catch (error) {
    showToast(error.message, true);
  } finally {
    btn.disabled = false;
  }
});

render();
loadStartupSettings();
tickClock();
setInterval(tickClock, 1000);
setInterval(render, 30_000);

document.getElementById('usageDays')?.addEventListener('change', () => { void render(); });
function resetSessionFilters() {
  sessionVisibleCount = 40;
  if (latestSessions) renderSessions(latestSessions);
}

// 列表请求的公共参数:窗口天数 + 「显示已隐藏」时带 hidden=1 + graph=0 跳过大 work graph(INV-2208)
function sessionListParams() {
  const days = document.getElementById('usageDays')?.value || '30';
  const hidden = document.getElementById('sessionShowHidden')?.checked ? '&hidden=1' : '';
  return `days=${encodeURIComponent(days)}${hidden}&graph=0`;
}

// 用户动作(星标/隐藏/删除/恢复)后按当前过滤条件原样重取列表
async function reloadSessionsList() {
  try {
    const q = (document.getElementById('sessionSearch')?.value || '').trim();
    latestSessions = await request(`/api/sessions?${sessionListParams()}&q=${encodeURIComponent(q)}`);
    sessionServerQuery = q.toLowerCase();
    renderSessions(latestSessions);
  } catch {
    /* daemon restarting */
  }
}
document.getElementById('sessionProvider')?.addEventListener('change', resetSessionFilters);
document.getElementById('sessionProject')?.addEventListener('change', resetSessionFilters);
document.getElementById('sessionCwd')?.addEventListener('change', resetSessionFilters);
document.getElementById('sessionHideUntitled')?.addEventListener('change', resetSessionFilters);
document.getElementById('sessionShowAutomated')?.addEventListener('change', resetSessionFilters);
document.getElementById('sessionStarredOnly')?.addEventListener('change', resetSessionFilters);
document.getElementById('sessionShowHidden')?.addEventListener('change', () => { void reloadSessionsList(); });
// 搜索框:输入即本地过滤元数据,停顿 300ms 后带 q 问服务端(并集消息正文 FTS)
let sessionSearchTimer = null;
let sessionServerQuery = '';
document.getElementById('sessionSearch')?.addEventListener('input', () => {
  resetSessionFilters();
  if (sessionSearchTimer != null) clearTimeout(sessionSearchTimer);
  sessionSearchTimer = setTimeout(refetchSessionsForSearch, 300);
});
async function refetchSessionsForSearch() {
  const q = (document.getElementById('sessionSearch')?.value || '').trim();
  if (q === sessionServerQuery) return;
  try {
    latestSessions = await request(`/api/sessions?${sessionListParams()}&q=${encodeURIComponent(q)}`);
    sessionServerQuery = q.toLowerCase();
    renderSessions(latestSessions);
  } catch {
    /* daemon restarting */
  }
}
document.querySelectorAll('[data-session-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    sessionView = btn.getAttribute('data-session-view') || 'list';
    document.querySelectorAll('[data-session-view]').forEach((other) => {
      other.setAttribute('aria-pressed', String(other === btn));
    });
    resetSessionFilters();
  });
});

function currentTab() {
  const raw = (location.hash || '#plans').replace('#', '');
  return ['plans', 'sessions', 'files', 'projects', 'requirements', 'planfiles', 'knowledge', 'graph', 'usage', 'settings'].includes(raw.split('/')[0])
    ? raw.split('/')[0] : 'plans';
}

// 深链导航:#<tab>/<id>(如 #requirements/req:claude:x:3)。任何位置的
// 跳转按钮都走 navigate,hashchange 路由器负责打开实体。
function navigate(tab, id) {
  location.hash = `#${tab}${id ? `/${encodeURIComponent(id)}` : ''}`;
}

function applyRoute() {
  const raw = (location.hash || '#plans').replace('#', '');
  const [tab, ...rest] = raw.split('/');
  const id = rest.length > 0 ? decodeURIComponent(rest.join('/')) : null;
  showTab(tab);
  if (!id) return;
  if (tab === 'sessions') {
    openSessionId = id;
    renderSessions(latestSessions);
  } else if (tab === 'projects') {
    openProjectId = id;
    renderProjects();
  } else if (tab === 'requirements') {
    openRequirementId = id;
    renderRequirements();
  } else if (tab === 'planfiles') {
    openPlanId = id;
    renderPlans();
  }
}

let activeTabName = null;

/** 切离重型 Tab 时释放离屏 DOM 与全局大缓存,防止 Safari 多 Tab 累积触发 Jetsam 重载(INV-2208)。 */
function releaseHiddenTabMemory(prevTab, nextTab) {
  if (!prevTab || prevTab === nextTab) return;
  const clear = (id) => {
    const el = document.getElementById(id);
    if (el) el.replaceChildren();
  };
  if (prevTab === 'requirements') {
    latestRequirements = null;
    clear('reqList');
    clear('reqReader');
  } else if (prevTab === 'planfiles') {
    latestPlans = null;
    clear('planList');
    clear('planReader');
  } else if (prevTab === 'graph') {
    latestCalendar = null;
    clear('graphCanvas');
    clear('calendarCanvas');
    if (nextTab !== 'sessions') latestSessions = null;
  } else if (prevTab === 'sessions') {
    clear('sessionList');
    clear('sessionReader');
    if (nextTab !== 'graph') latestSessions = null;
  } else if (prevTab === 'files') {
    latestFileEdits = null;
    clear('fileEdits');
  } else if (prevTab === 'projects') {
    renderedProjectKey = null;
    latestProjects = null;
    clear('projectList');
    clear('projectReader');
  }
}

function showTab(name) {
  if (!['plans', 'sessions', 'files', 'projects', 'requirements', 'planfiles', 'knowledge', 'graph', 'usage', 'settings'].includes(name)) name = 'plans';
  releaseHiddenTabMemory(activeTabName, name);
  activeTabName = name;
  const hash = `#${name}`;
  // 深链(#tab/id)不回写成裸 #tab,避免路由器丢 id 死循环
  if (location.hash !== hash && !location.hash.startsWith(`${hash}/`)) location.hash = hash;
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.getAttribute('data-tab') === name));
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.hidden = panel.getAttribute('data-panel') !== name;
  });
  if (name === 'plans' && (homeStale || !document.getElementById('grid')?.children.length)) {
    homeStale = false;
    void render(true);
  }
  if (name === 'usage') void render(true);
  if (name === 'sessions') void loadSessionsBackground(undefined, false);
  if (name === 'graph') void refreshGraph();
  if (name === 'files') void refreshFileEdits();
  if (name === 'projects') void refreshProjects();
  if (name === 'requirements') void refreshRequirements();
  if (name === 'planfiles') void refreshPlans();
  if (name === 'knowledge') void refreshKnowledge();
  if (name === 'settings') void refreshSettings();
}

document.getElementById('graphCandidates')?.addEventListener('change', (event) => {
  graphShowCandidates = event.target.checked;
  renderGraph(latestSessions);
});
document.getElementById('graphProject')?.addEventListener('change', () => renderGraph(latestSessions));
document.getElementById('graphSubagents')?.addEventListener('change', (event) => {
  graphIncludeSubagents = event.target.checked;
  void refreshGraph();
});

document.querySelectorAll('[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => showTab(btn.getAttribute('data-tab')));
});

// ── 设置页(plans/凭据/LLM)────────────────────────────────────────

let latestSettings = null;

async function refreshSettings() {
  if (!document.getElementById('settingsPlanList')) return;
  try {
    const [config, llm, overview] = await Promise.all([
      request('/api/config'),
      request('/api/llm/config'),
      request('/api/overview').catch(() => null),
    ]);
    latestSettings = { config, llm, overview };
  } catch {
    latestSettings = null;
  }
  renderSettings();
  void refreshAlertSettings();
}

// ── 额度告警(INV-922)────────────────────────────────────────────
const NOTIFIER_TEXT = {
  authorized: tr('菜单栏 app 已获得通知权限'),
  denied: tr('通知权限被拒绝：告警不会弹出，请在 系统设置 › 通知 › planofplan 中允许'),
  not_determined: tr('菜单栏 app 尚未请求通知权限'),
  unavailable: tr('菜单栏 app 无法使用系统通知'),
};

async function refreshAlertSettings() {
  const usageInput = document.getElementById('alertUsageInput');
  if (!usageInput) return;
  let data;
  try {
    data = await request('/api/alerts');
  } catch {
    return;
  }
  const balanceInput = document.getElementById('alertBalanceInput');
  if (document.activeElement !== usageInput) usageInput.value = data.settings.usagePercent ?? '';
  if (balanceInput && document.activeElement !== balanceInput) balanceInput.value = data.settings.balance ?? '';
  const hint = document.getElementById('alertNotifierHint');
  if (hint) {
    hint.textContent = data.notifier
      ? (NOTIFIER_TEXT[data.notifier.status] || data.notifier.status)
      : tr('尚未收到菜单栏 app 的状态：未运行菜单栏 app 时不会弹出通知');
  }
  const list = document.getElementById('alertRecentList');
  if (list) {
    list.innerHTML = (data.recent || []).slice(0, 5).map((alert) => (
      `<div>${escapeHtml(new Date(alert.createdAt).toLocaleString(UI_LOCALE, { hour12: false }))} · ${escapeHtml(trServer(alert.message))}${alert.deliveredAt ? '' : tr('(待通知)')}</div>`
    )).join('');
  }
}

document.getElementById('saveAlertsBtn')?.addEventListener('click', async () => {
  const read = (id) => {
    const raw = document.getElementById(id)?.value?.trim();
    return raw === '' || raw == null ? null : Number(raw);
  };
  try {
    await request('/api/alerts/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ usagePercent: read('alertUsageInput'), balance: read('alertBalanceInput') }),
    });
    showToast(tr('额度告警阈值已保存'));
    void refreshAlertSettings();
  } catch (error) {
    showToast(tr`保存失败:${error.message}`, true);
  }
});

function renderSettings() {
  const listEl = document.getElementById('settingsPlanList');
  const result = () => document.getElementById('settingsResult');
  if (!listEl) return;
  if (!latestSettings) {
    listEl.innerHTML = `<div class="muted">${tr('配置读取失败')}</div>`;
    return;
  }
  const { config, llm, overview } = latestSettings;
  // 隐藏状态以 daemon 下发为准(overview);配置里的 plan.hidden 是同一份状态的落盘形态
  const hiddenSlugs = new Set([
    ...(overview?.plans || []).filter((p) => p.hidden).map((p) => p.slug),
    ...(config.plans || []).filter((plan) => plan.hidden === true).map((plan) => plan.slug),
  ]);
  const hiddenCount = hiddenSlugs.size;
  const bannerEl = document.getElementById('settingsHiddenBanner');
  if (bannerEl) {
    bannerEl.hidden = hiddenCount === 0;
    const countEl = document.getElementById('settingsHiddenCount');
    if (countEl) countEl.textContent = String(hiddenCount);
    const unhideBtn = document.getElementById('settingsUnhideAllBtn');
    if (unhideBtn) {
      unhideBtn.onclick = () => {
        unhideAllPlans();
      };
    }
  }

  // 运行时状态合入:authStatus 是「检测/抓取后」的真值,credRef 只是配置态
  const runtimeBySlug = new Map((overview?.plans || []).map((row) => [row.slug, row]));
  const rows = (config.plans || []).map((plan) => {
    const rt = runtimeBySlug.get(plan.slug);
    const auth = rt?.authStatus ?? 'unknown';
    const isHidden = hiddenSlugs.has(plan.slug);
    void llm;
    const credBadge = plan.credRef
      ? `<i class="settings-cred settings-cred-set">${lumenIcon('check')} ${tr('专属凭据')}</i>`
      : auth === 'auto' || auth === 'manual'
        ? `<i class="settings-cred settings-cred-set" title="${escapeHtml(trServer(rt?.credentialHint) || tr('自动检测已找到凭据'))}">${lumenIcon('check')} ${tr('自动检测')}</i>`
        : auth === 'missing'
          ? `<i class="settings-cred settings-cred-bad">${lumenIcon('close')} ${tr('无凭据')}</i>`
          : auth === 'invalid'
            ? `<i class="settings-cred settings-cred-bad">${lumenIcon('alert')} ${tr('凭据失效')}</i>`
            : `<i class="settings-cred" title="${tr('尚未抓取验证')}">${tr('? 未验证')}</i>`;
    const fetchBadge = rt?.lastError
      ? `<i class="settings-cred settings-cred-bad" title="${escapeHtml(trServer(String(rt.lastError)).slice(0, 120))}">${lumenIcon('close')} ${tr('抓取失败')}</i>`
      : rt?.lastFetchedAt
        ? `<i class="settings-cred settings-cred-set" title="${fmtTime(rt.lastFetchedAt, true)}">${lumenIcon('check')} ${tr`${fmtAgo(rt.lastFetchedAt, Date.now())}抓取`}</i>`
        : `<i class="settings-cred">${tr('未抓取')}</i>`;
    const hiddenBadge = isHidden
      ? `<i class="settings-cred settings-cred-off" title="${tr('首页与菜单栏都不显示；轮询照常')}">${tr('○ 已隐藏')}</i>`
      : '';
    return `
    <div class="attr-row settings-plan-row" data-plan-slug="${escapeHtml(plan.slug)}">
      <span class="attr-path">${escapeHtml(plan.name)} <span class="muted">${escapeHtml(plan.slug)}</span></span>
      <span class="settings-plan-badges">
        <i class="settings-adapter">${escapeHtml(plan.adapter)}</i>
        ${plan.enabled ? `<i class="settings-cred settings-cred-on">${tr('● 启用')}</i>` : `<i class="settings-cred settings-cred-off">${tr('○ 已停用')}</i>`}
        ${hiddenBadge}
        ${credBadge}
        ${fetchBadge}
      </span>
      <span class="settings-plan-actions">
        ${plan.enabled ? `<button type="button" class="secondary-btn" data-toggle-hide="${escapeHtml(plan.slug)}">${isHidden ? tr('恢复显示') : tr('隐藏')}</button>` : ''}
        <button type="button" class="secondary-btn" data-auth-plan="${escapeHtml(plan.slug)}">${plan.credRef ? tr('换 key') : tr('配 key')}</button>
        <button type="button" class="secondary-btn" data-toggle-plan="${escapeHtml(plan.slug)}" data-enabled="${plan.enabled ? '1' : '0'}">${plan.enabled ? tr('停用') : tr('启用')}</button>
        <button type="button" class="secondary-btn" data-del-plan="${escapeHtml(plan.slug)}">${tr('删除')}</button>
      </span>
    </div>
  `;
  }).join('');
  listEl.innerHTML = rows || `<div class="muted">${tr('还没有 plan')}</div>`;
  listEl.querySelectorAll('[data-toggle-hide]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const slug = btn.getAttribute('data-toggle-hide');
      const plan = (config.plans || []).find((row) => row.slug === slug);
      if (!slug) return;
      if (hiddenSlugs.has(slug)) {
        unhidePlan(slug, plan?.name);
      } else {
        hidePlan(slug, plan?.name);
      }
    });
  });
  // 凭据配置:额度页同款 dialog(password 输入 + 保存 / 回自动),不再用 prompt
  listEl.querySelectorAll('[data-auth-plan]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const slug = btn.getAttribute('data-auth-plan');
      const plan = (config.plans || []).find((row) => row.slug === slug);
      const dialog = document.getElementById('planKeyDialog');
      if (!dialog || !plan) return;
      document.getElementById('planKeyTitle').textContent = plan.name;
      const form = document.getElementById('planKeyForm');
      form.dataset.slug = slug;
      form.querySelector('input[name=apiKey]').value = '';
      dialog.showModal();
    });
  });
  listEl.querySelectorAll('[data-toggle-plan]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const slug = btn.getAttribute('data-toggle-plan');
      const plan = (config.plans || []).find((row) => row.slug === slug);
      if (!plan) return;
      await setPlanEnabled(plan, !plan.enabled);
    });
  });
  listEl.querySelectorAll('[data-del-plan]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const slug = btn.getAttribute('data-del-plan');
      // 删除 = 整个项删除:首页、菜单栏、轮询、配置里都不再有
      if (!confirm(tr`删除 plan ${slug}？会从首页、菜单栏和轮询里一并移除，之后可在本页重新添加。`)) return;
      try {
        await request(`/api/config/plans/${encodeURIComponent(slug)}`, { method: 'DELETE' });
        result().textContent = tr`${slug} 已删除`;
        void refreshSettings();
        refreshHome();
      } catch (error) { result().textContent = tr`失败:${error.message}`; }
    });
  });

  const adapterSel = document.getElementById('newPlanAdapter');
  if (adapterSel && adapterSel.options.length === 0) {
    adapterSel.innerHTML = (config.adapters || []).map((a) => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join('');
  }
  const providerSel = document.getElementById('settingsLlmProvider');
  if (providerSel) {
    providerSel.innerHTML = `<option value="">${tr('关闭')}</option>` + (llm.providers || []).map((p) => (
      `<option value="${escapeHtml(p.id)}"${llm.llm?.provider === p.id ? ' selected' : ''}>${escapeHtml(p.label)}${p.hasKey ? '' : tr('(无 key)')}</option>`
    )).join('');
  }
  const modelInput = document.getElementById('settingsLlmModel');
  if (modelInput && document.activeElement !== modelInput) modelInput.value = llm.llm?.model || '';
  const hint = document.getElementById('settingsLlmHint');
  if (hint) hint.textContent = llm.llm?.provider ? tr`当前:${llm.llm.provider} · ${llm.llm.model || tr('(默认模型)')}` : tr('未启用');
}

document.getElementById('planKeyClose')?.addEventListener('click', () => {
  document.getElementById('planKeyDialog')?.close();
});
document.getElementById('planKeyForm')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const slug = form.dataset.slug;
  const key = form.querySelector('input[name=apiKey]').value.trim();
  if (!key) { showToast(tr('请先粘贴 API key'), true); return; }
  await savePlanKey(slug, key);
});
document.getElementById('planKeyAuto')?.addEventListener('click', async () => {
  const form = document.getElementById('planKeyForm');
  await savePlanKey(form.dataset.slug, '');
});
async function savePlanKey(slug, key) {
  try {
    await request(`/api/config/plans/${encodeURIComponent(slug)}/auth`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    document.getElementById('planKeyDialog')?.close();
    showToast(key ? tr`${slug} 专属凭据已保存` : tr`${slug} 已回退自动检测`);
    void refreshSettings();
  } catch (error) {
    showToast(tr`保存失败:${error.message}`, true);
  }
}

document.getElementById('addPlanBtn')?.addEventListener('click', async () => {
  const slug = document.getElementById('newPlanSlug')?.value?.trim();
  const adapter = document.getElementById('newPlanAdapter')?.value;
  const result = () => document.getElementById('settingsResult');
  if (!slug) { result().textContent = tr('slug 必填'); return; }
  try {
    await request('/api/config/plans', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug, adapter, name: slug }),
    });
    result().textContent = tr`${slug} 已添加,点「配 key」绑定账号凭据`;
    document.getElementById('newPlanSlug').value = '';
    void refreshSettings();
  } catch (error) { result().textContent = tr`失败:${error.message}`; }
});

document.getElementById('saveLlmBtn')?.addEventListener('click', async () => {
  const provider = document.getElementById('settingsLlmProvider')?.value || '';
  const model = document.getElementById('settingsLlmModel')?.value || '';
  const result = () => document.getElementById('settingsResult');
  try {
    await request('/api/llm/config', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, model }),
    });
    result().textContent = tr('LLM 配置已保存');
    void refreshSettings();
  } catch (error) { result().textContent = tr`失败:${error.message}`; }
});

// ── 接入 Agent (MCP)：复制按钮 + 一键安装 deeplink（INV-467）────────
// 端点用 location.host 动态拼——daemon 自己就是 web 宿主,端口天然正确。
function mcpSnippets() {
  const endpoint = `http://${location.host}/mcp`;
  return {
    endpoint,
    claude: `claude mcp add --transport http planofplan ${endpoint}`,
    cursor: JSON.stringify({ mcpServers: { planofplan: { type: 'http', url: endpoint } } }),
    codex: `[mcp_servers.planofplan]\nurl = "${endpoint}"`,
    url: endpoint,
  };
}

function bindMcpSection() {
  const snippets = mcpSnippets();
  const hint = document.getElementById('mcpCopyHint');
  const endpointHint = document.getElementById('mcpEndpointHint');
  if (endpointHint) endpointHint.textContent = snippets.endpoint;

  const flash = (button, label) => {
    const original = button.textContent;
    button.textContent = label;
    button.disabled = true;
    setTimeout(() => { button.textContent = original; button.disabled = false; }, 1400);
  };

  document.querySelectorAll('[data-mcp-copy]').forEach((button) => {
    button.addEventListener('click', async () => {
      const kind = button.dataset.mcpCopy;
      const text = snippets[kind] ?? snippets.url;
      try {
        await navigator.clipboard.writeText(text);
        flash(button, tr('已复制'));
        if (hint) hint.textContent = tr('已复制到剪贴板,粘贴到对应客户端配置即可');
      } catch {
        // 非 https/老浏览器的 clipboard 降级:弹原生 prompt 让用户手动复制
        window.prompt(tr('复制以下配置:'), text);
      }
    });
  });

  document.querySelectorAll('[data-mcp-deeplink]').forEach((button) => {
    button.addEventListener('click', () => {
      const endpoint = encodeURIComponent(snippets.endpoint);
      const link = button.dataset.mcpDeeplink === 'cursor'
        // Cursor: anysphere deeplink,name+url 直装(sourcebot clients.ts 同款)
        ? `cursor://anysphere.cursor-deeplink/mcp/install?name=planofplan&url=${endpoint}`
        // VS Code: vscode:mcp/install 携带 urlencoded 配置 JSON
        : `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: 'planofplan', server: { type: 'http', url: snippets.endpoint } }))}`;
      window.location.href = link;
      if (hint) hint.textContent = tr('已请求唤起客户端,请在客户端弹窗中确认安装');
    });
  });
}
bindMcpSection();

window.addEventListener('hashchange', () => applyRoute());
// 冷启动走路由器:支持 #tab/id 深链直接打开实体
applyRoute();

// ── SSE 实时刷新 ────────────────────────────────────────────────────
// daemon 侧 watcher 监听本机 session 目录,索引完成广播 sessions-indexed。
// 事件驱动重拉合并到 30s 一档(与下方 setInterval 轮询同节奏):连续扫描
// 不会把界面刷得抖动,也不会反过来制造请求风暴,轮询本身就是兜底。
let lastEventRenderAt = 0;

function refreshFromLiveEvent() {
  if (document.hidden) return; // 后台暂停 SSE 重绘(INV-2208)
  const now = Date.now();
  if (now - lastEventRenderAt >= 30_000) {
    lastEventRenderAt = now;
    void render();
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - lastRenderAt >= 20_000) {
    tickClock();
    void render(true);
  }
});

function initLiveEvents() {
  if (!('EventSource' in window)) return;
  let es;
  try {
    es = new EventSource('/api/events');
  } catch {
    return; // 无 SSE 就退回轮询,功能不缺
  }
  es.addEventListener('sessions-indexed', () => refreshFromLiveEvent());
  es.addEventListener('sessions-changed', () => refreshFromLiveEvent());
  es.addEventListener('index', (event) => {
    // 索引开始时立刻同步 footer 状态,不等下一次 render
    try {
      const detail = JSON.parse(event.data || '{}');
      if (detail.state === 'running' && latestSessions) {
        latestSessions = { ...latestSessions, indexStatus: 'running' };
        renderSessions(latestSessions);
        maybePollSessionIndex(latestSessions);
      }
    } catch { /* malformed payload */ }
  });
}

initLiveEvents();

function maybePollSessionIndex(list) {
  if (list?.indexStatus !== 'running') return;
  if (document.hidden || currentTab() !== 'sessions') return;
  if (sessionIndexPollTimer != null) return;
  sessionIndexPollTimer = setTimeout(async () => {
    sessionIndexPollTimer = null;
    try {
      const days = document.getElementById('usageDays')?.value || '30';
      const q = (document.getElementById('sessionSearch')?.value || '').trim();
      latestSessions = await request(`/api/sessions?${sessionListParams()}&q=${encodeURIComponent(q)}`);
      renderSessions(latestSessions);
      maybePollSessionIndex(latestSessions);
    } catch {
      /* daemon restarting */
    }
  }, 1500);
}

let usageScanPollTimer = null;

function stopUsageScanPolling() {
  if (usageScanPollTimer != null) {
    clearTimeout(usageScanPollTimer);
    usageScanPollTimer = null;
  }
}

function finishUsageScan(state) {
  stopUsageScanPolling();
  const btn = document.getElementById('usageScanBtn');
  if (btn) {
    btn.disabled = false;
    btn.textContent = tr('扫描本地日志');
  }
  if (state === 'error') showToast(tr('本地日志扫描失败，请查看 Usage 提示。'), true);
  else showToast(tr('本地日志扫描完成，Usage & Spend 已更新。'));
}

async function pollUsageScan(days) {
  try {
    const report = await request(`/api/usage?days=${encodeURIComponent(days)}`);
    latestUsage = report;
    renderUsage(report);
    if (report.scanStatus?.state === 'running') {
      usageScanPollTimer = setTimeout(() => { void pollUsageScan(days); }, 1500);
      return;
    }
    await render();
    finishUsageScan(report.scanStatus?.state);
  } catch (error) {
    finishUsageScan('error');
    showToast(error.message, true);
  }
}

document.getElementById('usageScanBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('usageScanBtn');
  const days = document.getElementById('usageDays')?.value || '30';
  stopUsageScanPolling();
  btn.disabled = true;
  btn.textContent = tr('扫描中…');
  try {
    const report = await request(`/api/usage?days=${encodeURIComponent(days)}&refresh=1`);
    latestUsage = report;
    renderUsage(report);
    if (report.scanStatus?.state === 'running') {
      usageScanPollTimer = setTimeout(() => { void pollUsageScan(days); }, 1500);
    } else {
      await render();
      finishUsageScan(report.scanStatus?.state);
    }
  } catch (error) {
    finishUsageScan('error');
    showToast(error.message, true);
  }
});
