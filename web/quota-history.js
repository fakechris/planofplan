/* 配额历史折线（INV-3564）：把 /api/quota/history 的序列画成 SVG 的纯计算，不碰 DOM。
   页面里以全局 QuotaHistoryChart 提供给 app.js；bun test 里经 module.exports 直接调用。
   颜色一律由样式表按 class 给出，这里不出现任何色值。 */
(function (root) {
  'use strict';

  /** 横向按容器宽度拉伸（preserveAspectRatio="none"），所以横坐标用满量程；纵向 1 个单位 = 1px。 */
  const VIEWBOX_WIDTH = 1000;
  // 图顶、图底各留的空白：纵轴标签靠同样大小的内边距对齐网格线，走 4px 网格
  const EDGE_PAD = 4;

  function clamp(value, lo, hi) {
    return Math.min(hi, Math.max(lo, value));
  }

  /** 把按时间升序的点在数据空洞处断开：相邻两点间隔超过 gapMs 即断，不插值。 */
  function segments(points, gapMs) {
    const out = [];
    let current = [];
    for (const point of points) {
      if (current.length && point[0] - current[current.length - 1][0] > gapMs) {
        out.push(current);
        current = [];
      }
      current.push(point);
    }
    if (current.length) out.push(current);
    return out;
  }

  /** 时间上离 t 最近的点；没有点时返回 null。 */
  function nearest(points, t) {
    let best = null;
    let bestDistance = Infinity;
    for (const point of points) {
      const distance = Math.abs(point[0] - t);
      if (distance < bestDistance) {
        best = point;
        bestDistance = distance;
      }
    }
    return best;
  }

  function xAt(t, from, to) {
    return to > from ? clamp(((t - from) / (to - from)) * VIEWBOX_WIDTH, 0, VIEWBOX_WIDTH) : 0;
  }

  /** 0–100% 固定刻度：100% 贴着图顶，0% 贴着图底。 */
  function yAt(percent, height) {
    const plot = height - EDGE_PAD * 2;
    return clamp(EDGE_PAD + plot - (percent / 100) * plot, EDGE_PAD, EDGE_PAD + plot);
  }

  function coord(x, y) {
    return `${x.toFixed(1)} ${y.toFixed(1)}`;
  }

  /** 最小—最大区间带：沿最大值从左到右，再沿最小值从右回到左。 */
  function bandPath(segment, from, to, height) {
    if (segment.length < 2) return '';
    const forward = segment.map((point, index) => `${index ? 'L' : 'M'}${coord(xAt(point[0], from, to), yAt(point[3], height))}`);
    const backward = segment.slice().reverse().map((point) => `L${coord(xAt(point[0], from, to), yAt(point[2], height))}`);
    return `${forward.join(' ')} ${backward.join(' ')} Z`;
  }

  function linePath(segment, from, to, height) {
    return segment
      .map((point, index) => `${index ? 'L' : 'M'}${coord(xAt(point[0], from, to), yAt(point[1], height))}`)
      .join(' ');
  }

  /**
   * 一个序列的 SVG 字符串：网格线、区间带、均值折线、悬停参考线。
   * series.points 为 [桶起点 ms, 均值, 最小, 最大, 样本数]；view 为 { from, to, height, index }。
   */
  function chart(series, view) {
    const from = view.from;
    const to = view.to;
    const height = view.height ?? 56;
    const parts = segments(series.points, series.gapMs).map((segment) => {
      // 孤立的单点：零长度线段 + 圆头端点画成一个点，没有区间带可画
      if (segment.length === 1) {
        const [x, y] = [xAt(segment[0][0], from, to), yAt(segment[0][1], height)];
        return `<path class="qh-line qh-dot" d="M${coord(x, y)} l0.01 0"/>`;
      }
      return `<path class="qh-band" d="${bandPath(segment, from, to, height)}"/><path class="qh-line" d="${linePath(segment, from, to, height)}"/>`;
    });
    const grid = [0, 50, 100]
      .map((percent) => `<line class="qh-grid" x1="0" x2="${VIEWBOX_WIDTH}" y1="${yAt(percent, height).toFixed(1)}" y2="${yAt(percent, height).toFixed(1)}"/>`)
      .join('');
    // data-qh-index：悬停时按它在 series 数组里的序号找回原始点，不在 DOM 属性里塞整串数据
    return `<svg class="qh-svg" viewBox="0 0 ${VIEWBOX_WIDTH} ${height}" preserveAspectRatio="none" data-qh-index="${Number(view.index) || 0}" aria-hidden="true">${grid}${parts.join('')}<line class="qh-cursor" x1="0" x2="0" y1="${EDGE_PAD}" y2="${height - EDGE_PAD}"/></svg>`;
  }

  /** 已取到的数据多久算过期；失败后至少隔多久再试。 */
  const REFRESH_MS = 5 * 60 * 1000;
  const RETRY_MS = 30 * 1000;

  /**
   * 卡片展开或重渲染时要不要（重新）取数。state 是卡片按 slug 存的状态：
   * { days 当前所选范围, data 已取到的响应, fetchedAt, error, failedAt, loadingDays 在途请求的范围 }。
   * 失败要退避：卡片每 30 秒重渲染一次，不退避就是接口一挂、每次重渲染都重发一遍。
   * 用户点范围按钮走另一条路直接取数，不受退避影响。
   */
  function shouldFetch(state, now) {
    if (state.loadingDays === state.days) return false;
    if (state.error && now - state.failedAt < RETRY_MS) return false;
    return !(state.data && !state.error && state.data.days === state.days && now - state.fetchedAt < REFRESH_MS);
  }

  const api = { VIEWBOX_WIDTH, REFRESH_MS, RETRY_MS, segments, nearest, chart, shouldFetch };
  root.QuotaHistoryChart = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
