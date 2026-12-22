# 图标文件说明

本目录包含媒体资源捕获器插件的所有图标文件。

## 📦 插件图标

用于 Chrome 扩展的工具栏图标和应用图标：

- **icon16.png** (16x16) - 浏览器工具栏小图标
- **icon48.png** (48x48) - 扩展管理页面图标
- **icon128.png** (128x128) - Chrome Web Store 图标
- **icon.svg** - SVG 矢量格式（用于进一步编辑）

### 图标设计

- **主题**：采集环（含 25% 高亮弧，象征"捕获中"）+ 圆角播放三角（媒体内容）
- **配色**：紫色渐变 (#667eea → #764ba2)，与 popup 主题一致
- **风格**：全出血圆角方形，无白边（PNG 为 RGBA，圆角外完全透明）
- **源文件**：`icon.svg`（512 viewBox，唯一设计源）

## 🖼️ 默认占位图

当图片加载失败时显示的占位图：

- **placeholder-200x150.png** - 小尺寸（缩略图）
- **placeholder-400x300.png** - 中等尺寸（预览图）
- **placeholder-800x600.png** - 大尺寸（高清图）

### 占位图设计

- **内容**：山形图标 + 圆形太阳 + 提示文字
- **配色**：浅灰色背景 (#f5f5f5)，灰色图标
- **用途**：图片加载失败时的友好提示

## 🔄 重新生成图标

修改 `icon.svg` 后，运行项目根目录的渲染脚本一键重出三尺寸 RGBA PNG：

```bash
cd ~/Public/code/vue/chrome-media-catcher
node render-icons.mjs
```

### 渲染流程

- 使用 Chrome for Testing（Playwright 缓存构建）通过 CDP 渲染
- SVG 矢量栅格化，16/48/128px 均清晰
- `Emulation.setDefaultBackgroundColorOverride` 透明背景 → PNG 保留 Alpha 通道
- 旧版 `generate-icons.py`（Pillow）输出 RGB 无透明通道，导致圆角处出现白色"白边"，
  已废弃，保留仅作参考

## 📝 技术细节

### 插件图标

- **icon.svg** 为唯一设计源（512 viewBox）
- **render-icons.mjs** 渲染三尺寸 RGBA PNG（16/48/128px）
- 圆角半径为尺寸的 22%（512 中 rx=112）
- 白色采集环（r=158，stroke 30，整圈 35% 透明 + 顶部 25% 高亮弧）+ 圆角播放三角

### 默认占位图

- 浅灰色背景 + 灰色边框
- 山形图标（SVG 风格绘制）
- 圆形太阳图标
- "图片加载失败" 文字提示

## 🎨 使用场景

### 插件图标
- Chrome 工具栏
- 扩展管理页面
- Chrome Web Store

### 默认占位图
- 图片缩略图加载失败时
- 网络错误时显示
- CORS 限制无法加载时

## 📚 相关文件

- **manifest.json** - 图标配置文件
- **popup.js** - 占位图使用逻辑
- **popup.css** - 占位图样式定义
- **render-icons.mjs** - 图标渲染脚本（SVG → RGBA PNG）
- **generate-icons.py** - 旧版 Pillow 脚本（已废弃，其 RGB 输出是白边根因）

## ⚠️ 注意事项

1. 插件图标为 RGBA PNG，圆角外完全透明（勿再用无透明通道的工具重新生成）
2. SVG 文件是唯一设计源，修改后运行 `node render-icons.mjs` 重新渲染
3. 修改图标后需重新加载插件才能看到效果
4. 占位图路径在 popup.js 中配置（相对路径）

---

**最后更新**：2026-11-08
**生成工具**：render-icons.mjs（Chrome for Testing CDP 渲染 icon.svg）

