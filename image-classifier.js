// 图片分类器：把 图标/Logo、头像/封面、动图/GIF 与 内容图片 区分开
// 两级分类：
//   1) URL 启发式（无需加载图片即可分类，保持列表秒开）
//   2) 真实尺寸细化（缩略图加载完成后按 naturalWidth/Height 修正，
//      小尺寸按钮/徽章/分隔线即使 URL 无 icon 特征也能归入图标组）
(function () {
  'use strict';

  // 🔥 头像/封面：优先判断（profile_images 等路径可能同时含 icon 字样）
  const AVATAR_PATTERNS = [
    /avatar/i,                 // /avatar.png、avatar_01.jpg
    /头像/i,
    /profile_images/i,         // Twitter 头像 pbs.twimg.com/profile_images/...
    /profile_banners/i,        // Twitter 个人页横幅
    /user[_-]?pic/i,           // userpic / user-pic
    /portrait/i,
    /face[_-]?image/i,
    /\/face\//i,
  ];

  // 🔥 图标/Logo
  const ICON_PATTERNS = [
    /\.ico(\?|#|$)/i,          // favicon.ico
    /favicon/i,                // favicon / favicon-16x16.png / favicon-256x256.png
    /apple-touch-icon/i,       // apple-touch-icon-precomposed.png
    /sprite/i,                 // 雪碧图 iconsprite
    /\/icons?\//i,             // /icon/、/icons/ 路径
    /logo/i,                   // logo.png、logo-white.svg
    /icon[-_.@][a-z0-9]/i,     // icon-home.png、icon.x.png
    /[-_.@]icon([-.?/#]|$)/i,  // home-icon.png、home-icon.svg
    /\/ui[-_]?(icon|img)/i,    // 界面装饰图
  ];

  // 🔥 GIF 动图（按 URL，加载前即可分类）
  const GIF_PATTERN = /\.gif(\?|#|$)/i;

  // 🔥 小尺寸阈值：最长边 ≤ 64px 视为图标类元素（按钮/徽章/分隔线/小表情）
  const TINY_DIMENSION = 64;

  const LABELS = {
    avatar: '👤 头像/封面',
    icon: '🧩 图标/Logo',
    gif: '🎞️ 动图/GIF',
    content: '🖼️ 内容图片',
  };

  /**
   * 分类一张图片
   * @param {string} url
   * @param {{w:number,h:number}} [dims] 可选：图片真实尺寸（naturalWidth/Height）
   * @returns {{key: string, label: string}} key 用于筛选，label 用于分组展示
   */
  function classifyImage(url, dims) {
    const u = String(url || '');
    for (const re of AVATAR_PATTERNS) {
      if (re.test(u)) return { key: 'avatar', label: LABELS.avatar };
    }
    for (const re of ICON_PATTERNS) {
      if (re.test(u)) return { key: 'icon', label: LABELS.icon };
    }
    // 🔥 尺寸细化：URL 无特征但实际尺寸很小的图（按钮/徽章等）归入图标组
    if (dims && dims.w > 0 && dims.h > 0 && Math.max(dims.w, dims.h) <= TINY_DIMENSION) {
      return { key: 'icon', label: LABELS.icon };
    }
    if (GIF_PATTERN.test(u)) return { key: 'gif', label: LABELS.gif };
    return { key: 'content', label: LABELS.content };
  }

  function labelFor(key) {
    return LABELS[key] || LABELS.content;
  }

  window.imageClassifier = { classifyImage, labelFor, LABELS, TINY_DIMENSION };
})();
