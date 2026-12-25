/* planofplan 界面语言(无构建,vanilla JS)。
 *
 * 中文原文就是文案的 key,留在 index.html 与 app.js 里;英文译文在 i18n-en.js。
 * - 固定文案:tr('正常运行')
 * - 带变量:  tr`${n} 分钟前`,对应 key「{0} 分钟前」
 * - 同词异义:trc('field', '项目'),先查「field|项目」,没有再查「项目」
 * - 服务端下发的文字(窗口名、报错、凭据提示):trServer(text)
 * 查不到译文时显示中文原文,不会空白。用户自己的数据与模型输出不经过这里。 */
'use strict';

const LANG_KEY = 'planofplan.lang.v1';

/** Lumen 规范:英文默认,中文完整可选。选择保存在当前浏览器。 */
function detectLanguage() {
  try {
    const saved = localStorage.getItem(LANG_KEY);
    if (saved === 'en' || saved === 'zh') return saved;
  } catch { /* localStorage 不可用时用默认语言 */ }
  return 'en';
}

function saveLanguage(lang) {
  try {
    localStorage.setItem(LANG_KEY, lang);
    return true;
  } catch {
    return false; // 存不下就不重载,否则会原样回到旧语言
  }
}

const UI_LANG = detectLanguage();
const UI_LOCALE = UI_LANG === 'zh' ? 'zh-CN' : 'en-US';
const CJK_TEXT = /[\p{Script=Han}，。（）：；「」、！？“”]/u;

/** 把 {0} 换成变量;{0|file|files} 按第 0 个变量是否为 1 选单复数。 */
function fillTranslation(template, values) {
  return template.replace(/\{(\d+)(?:\|([^|}]*)\|([^}]*))?\}/g, (_, index, one, many) => {
    const value = values[Number(index)];
    if (many === undefined) return String(value);
    return Number(value) === 1 ? one : many;
  });
}

function translateKey(key, values, context) {
  // 首尾空白不进 key:模板里的缩进和拼接用的空格原样保留
  const [, lead, core, tail] = key.match(/^(\s*)([\s\S]*?)(\s*)$/);
  const english = (context && EN_TEXT[`${context}|${core}`]) ?? EN_TEXT[core];
  if (english === undefined) return null;
  return lead + fillTranslation(english, values) + tail;
}

/** 既是普通函数也是模板标签。 */
function tr(source, ...values) {
  const strings = typeof source === 'string' ? [source] : source;
  const original = strings.reduce((text, part, i) => text + String(values[i - 1]) + part);
  if (UI_LANG === 'zh') return original;
  const key = strings.reduce((text, part, i) => `${text}{${i - 1}}${part}`);
  return translateKey(key, values) ?? original;
}

function trc(context, text) {
  return UI_LANG === 'zh' ? text : translateKey(text, [], context) ?? text;
}

let serverPatterns = null;

/** 服务端同一份中文还供菜单栏 app 与 CLI 使用,所以在页面这一侧翻译。 */
function trServer(text) {
  if (UI_LANG === 'zh' || typeof text !== 'string' || !CJK_TEXT.test(text)) return text;
  if (EN_SERVER_TEXT[text] !== undefined) return EN_SERVER_TEXT[text];
  // 「赠额 ¥1 · 充值 ¥2」这类拼接文案逐段翻译
  if (text.includes(' · ')) return text.split(' · ').map(trServer).join(' · ');
  serverPatterns ??= Object.entries(EN_SERVER_TEXT)
    .filter(([key]) => /\{\d+\}/.test(key))
    .map(([key, english]) => ({
      english,
      pattern: new RegExp(`^${key.split(/\{\d+\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('([\\s\\S]+?)')}$`),
    }));
  for (const { pattern, english } of serverPatterns) {
    const match = text.match(pattern);
    if (match) return fillTranslation(english, match.slice(1).map(trServer));
  }
  // 「slug: 报错」
  const prefixed = text.match(/^([\w-]+: )([\s\S]+)$/);
  return prefixed ? prefixed[1] + trServer(prefixed[2]) : text;
}

/** 翻译 index.html 里的静态文案:文本节点与三个会被看到或读出的属性。 */
function localizePage() {
  try {
    const toggle = document.getElementById('langToggle');
    if (toggle) {
      const other = UI_LANG === 'zh' ? 'en' : 'zh-CN';
      toggle.textContent = other === 'en' ? 'English' : '中文';
      toggle.lang = other;
      toggle.title = other === 'en' ? 'Switch to English' : '切换到中文';
    }
    if (UI_LANG === 'zh') return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (parent === toggle || parent.tagName === 'SCRIPT' || !CJK_TEXT.test(node.data)) continue;
      node.data = trc(parent.dataset.i18nContext, node.data);
    }
    for (const attribute of ['title', 'placeholder', 'aria-label']) {
      for (const el of document.body.querySelectorAll(`[${attribute}]`)) {
        const value = el.getAttribute(attribute);
        if (el !== toggle && CJK_TEXT.test(value)) el.setAttribute(attribute, trc(el.dataset.i18nContext, value));
      }
    }
  } finally {
    delete document.documentElement.dataset.localizing;
  }
}

document.documentElement.lang = UI_LANG === 'zh' ? 'zh-CN' : 'en';
// 译完再显示,避免先闪一下中文(样式见 styles.css 的 [data-localizing])
if (UI_LANG !== 'zh') document.documentElement.dataset.localizing = '';
