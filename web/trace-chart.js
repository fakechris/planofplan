/* 会话轨迹的 prompt 曲线（INV-3625）。
 *
 * 纯计算 + SVG 字符串：不碰 DOM、不取数。app.js 把 /api/sessions/:id/trace 返回的视图交给 chart()，
 * 画的是视图里的 chart 序列——服务端已降采样到最多几百根柱（大会话有一万八千次调用，一根柱可能是
 * 相邻几次调用的合并）。文案（悬停标题、无障碍标签）由 app.js 译好后以函数传入，这里不含任何界面文字。
 *
 * 每根柱是一些模型调用的 prompt（含缓存），自下而上：未命中 / 缓存读 / 缓存写。
 * 未知不是 0：用量未知的画成虚线空柱；prompt 总数已知但缓存拆分未知（cache-unknown）画成中性柱。
 * 竖虚线标出发生过上下文压缩的回合。
 * 颜色只靠 class（styles.css 的 .tc-*），这里不写任何颜色值。 */
(function (root) {
  'use strict';

  const VIEWBOX_WIDTH = 600;
  const HEIGHT = 112;
  const PAD = 4;

  function esc(value) {
    return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  }

  function count(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  }

  /**
   * 一根柱的 prompt 怎么画（kind 来自服务端）。
   * - unknown：含缓存的输入未知（missing / invalid）。
   * - cache-unknown：输入已知，缓存读 / 写未知——不把未知当 0 拆成「全是未命中」。
   * - split：三段都知道。
   */
  function promptParts(bucket) {
    const kind = bucket && bucket.kind;
    if (kind === 'cache-unknown') {
      const total = count(bucket.inputTokens);
      return total == null ? { kind: 'unknown', total: 0, uncached: 0, read: 0, write: 0 } : { kind, total, uncached: 0, read: 0, write: 0 };
    }
    if (kind !== 'split') return { kind: 'unknown', total: 0, uncached: 0, read: 0, write: 0 };
    const input = count(bucket.inputTokens);
    const read = count(bucket.cacheReadInputTokens);
    const write = count(bucket.cacheCreationInputTokens);
    if (input == null || read == null || write == null) return { kind: 'unknown', total: 0, uncached: 0, read: 0, write: 0 };
    return {
      kind: 'split',
      total: Math.max(input, read + write),
      uncached: Math.max(0, input - read - write),
      read,
      write,
    };
  }

  /**
   * view 是轨迹视图（取 view.chart）。text 提供 label()、title(bucket, index)、compaction(turn)
   * 三段已经译好的文字，这里只负责转义。
   */
  function chart(view, text) {
    const chartData = view && Array.isArray(view.chart) ? view.chart : [];
    const parts = chartData.map(promptParts);
    const max = parts.reduce((highest, part) => Math.max(highest, part.total), 0);
    const inner = HEIGHT - PAD * 2;
    const slot = (VIEWBOX_WIDTH - PAD * 2) / Math.max(1, chartData.length);
    const barWidth = Math.max(0.5, slot * 0.8);
    const xAt = (index) => PAD + index * slot;
    const heightOf = (value) => (max > 0 ? (value / max) * inner : 0);
    const out = [];
    let markedTurn = null;
    parts.forEach((part, index) => {
      const x = xAt(index).toFixed(2);
      const width = barWidth.toFixed(2);
      if (part.kind !== 'split') {
        out.push(`<rect class="tc-bar tc-${part.kind}" x="${x}" y="${PAD}" width="${width}" height="${inner}"/>`);
      } else {
        let y = HEIGHT - PAD;
        for (const [segment, value] of [['uncached', part.uncached], ['read', part.read], ['write', part.write]]) {
          const segmentHeight = heightOf(value);
          if (segmentHeight <= 0) continue;
          y -= segmentHeight;
          out.push(`<rect class="tc-bar tc-${segment}" x="${x}" y="${y.toFixed(2)}" width="${width}" height="${segmentHeight.toFixed(2)}"/>`);
        }
      }
      // 悬停区盖满整个槽位（柱子可能很细），标题里是这根柱的读数
      out.push(`<rect class="tc-hit" x="${x}" y="${PAD}" width="${slot.toFixed(2)}" height="${inner}"><title>${esc(text.title(chartData[index], index))}</title></rect>`);
      // 压缩标记:发生压缩的回合各一条,画在该回合第一根柱的左沿
      const turn = chartData[index] && chartData[index].turn;
      if (chartData[index] && chartData[index].compacted && turn !== markedTurn) {
        out.push(`<line class="tc-compact" x1="${x}" x2="${x}" y1="${PAD}" y2="${HEIGHT - PAD}"><title>${esc(text.compaction(turn))}</title></line>`);
        markedTurn = turn;
      }
    });
    return `<svg class="tc-svg" viewBox="0 0 ${VIEWBOX_WIDTH} ${HEIGHT}" preserveAspectRatio="none" role="img" aria-label="${esc(text.label())}">${out.join('')}</svg>`;
  }

  const api = { VIEWBOX_WIDTH, HEIGHT, promptParts, chart };
  root.TraceChart = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
