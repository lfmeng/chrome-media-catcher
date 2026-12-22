// ============================================================
// 高清版本优选（独立封装，不与抓取/下载代码耦合）
//
// 输入：同一重复组内的候选记录（已通过 image-dedup 分析）
//   [{ id, url, width, height, bytesLength, sharpness, format, analyzeState }]
// 输出：每组推荐 + 每项评分明细 + 待确认标记
//
// 评分维度（组内相对，0~100）：
//   完整性 20：真实解码成功且可追溯到字节 → 满分；仅 URL 元数据 → 5
//   分辨率 40：sqrt(px/maxPx) 折算（平方根缓和线性差距，避免大图碾压一切）
//   清晰度 25：Laplacian 方差 / 组内最大值（归一化）
//   原始来源 10：URL 启发式（orig/original/raw/full 等原始资源特征）
//   格式 5：无损格式在分辨率接近时略优先
//
// 放大图检测：像素数显著更大（≥4×）但清晰度明显更低（<0.55×组内基准）
//   → 标记 upscaled，不自动推荐；若最高分恰为放大图 → 整组 needsReview。
//   算法无法可靠判断时一律标记待确认，不强行自动选择。
// ============================================================
(function () {
  'use strict';

  const DEFAULT_QUALITY_OPTIONS = {
    // 放大判定：组内像素数倍数下限
    upscalePixelRatio: 4,
    // 放大判定：清晰度相对组内最大值的下限
    upscaleSharpnessRatio: 0.55,
    // 待确认：组内前两名分差 < 该值且来源互斥时，标记 needsReview
    needsReviewScoreGap: 6,
  };

  // URL 原始资源特征启发式（0~10）
  function sourceHeuristicScore(url) {
    const u = String(url || '').toLowerCase();
    let score = 0;
    // 常见"原图/原始/全尺寸"命名特征
    if (/(^|[/_.-])(orig|original|raw|full|fullsize|source|master|xl|xxl|xxlarge)([/_.-]|$)/.test(u)) score += 5;
    // Twitter pbs.twimg.com: name=orig 是原图；name=NxN 是服务端缩放
    const nameParam = /[?&]name=([^&]+)/.exec(u);
    if (nameParam) {
      if (/^orig$/i.test(nameParam[1])) score += 5;
      else if (/^\d+x\d+$/.test(nameParam[1])) score += 2;
    }
    // WordPress/CDN 缩放痕迹：-1024x768、_600x400 等尾缀 → 非原始尺寸
    if (/[-_]\d{2,5}x\d{2,5}(\.[a-z0-9]{3,5})?($|[?&/])/i.test(u)) score -= 3;
    // 尺寸限制参数（w=/h=/width=/resize=）→ 服务端缩放图
    if (/[?&](w|h|width|height|maxwidth|maxheight|resize|fit)=\d+/i.test(u)) score -= 2;
    return Math.max(0, Math.min(10, score));
  }

  // 格式加分（0~5）：无损格式在分辨率接近时略优先
  function formatScore(format) {
    switch (format) {
      case 'png': return 4;
      case 'webp': return 3;
      case 'avif': return 3;
      case 'jpeg': return 2;
      case 'gif': return 1;
      case 'bmp': return 2;
      default: return 0;
    }
  }

  // 记录身份键：popup 原始记录只有 url，测试记录用 id —— 统一经由此函数取键
  function identityOf(m) {
    return m && m.id != null ? m.id : m && m.url;
  }

  /**
   * 为一组候选挑选推荐版本
   * @param {Array} members 组内候选记录
   * @param {Object} [options]
   * @returns {{
   *   recommendedId: string|null,
   *   needsReview: boolean,
   *   reason: string,
   *   scores: Map<id, {total, resolution, sharpness, completeness, source, format, flags:[]}>
   * }}
   */
  function pickBestCandidate(members, options) {
    const opts = { ...DEFAULT_QUALITY_OPTIONS, ...(options || {}) };
    const scores = new Map();

    if (!members || members.length === 0) {
      return { recommendedId: null, needsReview: false, reason: '空组', scores };
    }

    const okMembers = members.filter((m) => m.analyzeState === 'ok');
    // 组内统计基准（仅在真实解码成功的成员上计算）
    const pool = okMembers.length > 0 ? okMembers : members;
    const maxPx = Math.max(...pool.map((m) => (m.width || 0) * (m.height || 0)), 1);
    const maxSharp = Math.max(...pool.map((m) => m.sharpness || 0), 0.0001);
    const minPx = Math.min(...pool.map((m) => (m.width || 0) * (m.height || 0)));

    members.forEach((m) => {
      const flags = [];
      const px = (m.width || 0) * (m.height || 0);

      // 完整性
      const complete = m.analyzeState === 'ok';
      const completeness = complete ? 20 : 5;
      if (!complete) flags.push('未解码');

      // 分辨率（sqrt 折算）
      const resolution = Math.round(40 * Math.sqrt(px / maxPx));

      // 清晰度（归一化）
      const sharpRatio = (m.sharpness || 0) / maxSharp;
      const sharpness = Math.round(25 * sharpRatio);

      // 放大图检测：像素显著更大但清晰度塌陷
      if (complete && members.length > 1 &&
          px >= opts.upscalePixelRatio * minPx &&
          sharpRatio < opts.upscaleSharpnessRatio) {
        flags.push('疑似放大');
      }

      const source = sourceHeuristicScore(m.url);
      const format = formatScore(m.format);
      const total = completeness + resolution + sharpness + source + format;

      scores.set(identityOf(m), {
        total,
        resolution,
        sharpness,
        completeness,
        source,
        format,
        flags,
      });
    });

    // 推荐选择：排除"疑似放大"，取最高分
    const ranked = members
      .map((m) => ({ m, s: scores.get(identityOf(m)) }))
      .filter((x) => x.s)
      .sort((a, b) => {
        const aUpscaled = a.s.flags.includes('疑似放大');
        const bUpscaled = b.s.flags.includes('疑似放大');
        if (aUpscaled !== bUpscaled) return aUpscaled ? 1 : -1;
        if (b.s.total !== a.s.total) return b.s.total - a.s.total;
        // 平分时分辨率高者优先（相同分数下 sqrt 分数一致，此处兜底）
        const px = (x) => (x.m.width || 0) * (x.m.height || 0);
        return px(b) - px(a);
      });

    if (ranked.length === 0) {
      return { recommendedId: null, needsReview: true, reason: '无有效评分', scores };
    }

    const top = ranked[0];
    let needsReview = false;
    let reason = top.s.flags.length
      ? `综合最高分（注意标记：${top.s.flags.join('、')}）`
      : '综合最高分';

    if (top.s.flags.includes('疑似放大')) {
      needsReview = true;
      reason = '最高分项疑似由低清图放大，请人工确认';
    } else if (ranked.length > 1) {
      const second = ranked[1];
      const gap = top.s.total - second.s.total;
      const pxTop = (top.m.width || 0) * (top.m.height || 0);
      const pxSecond = (second.m.width || 0) * (second.m.height || 0);
      // 分差小且分辨率接近 → 难分优劣，交人工
      if (gap < opts.needsReviewScoreGap &&
          pxTop > 0 && pxSecond > 0 &&
          Math.max(pxTop, pxSecond) / Math.min(pxTop, pxSecond) < 1.3) {
        needsReview = true;
        reason = `前两名分差仅 ${gap} 分且分辨率接近，推荐项仅供参考`;
      }
    }

    return {
      recommendedId: top.m.id != null ? top.m.id : top.m.url,
      needsReview,
      reason,
      scores,
    };
  }

  const api = {
    DEFAULT_QUALITY_OPTIONS,
    pickBestCandidate,
    sourceHeuristicScore,
    identityOf,
  };
  if (typeof window !== 'undefined') {
    window.imageQuality = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
