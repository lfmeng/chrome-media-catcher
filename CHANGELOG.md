# 🔥 更新说明

## v1.2.1 (2026-11-08) - 扫描补投机制修复

### 🔍 图片列表内放大（本轮新增）

- 🖼️ **点击图片缩略图在列表内原地放大**：不弹独立页面/浮层，图片在原格子放大 2 倍
  （contain 完整显示、不再被 1:1 裁剪）、圆角 + 阴影浮起、置顶盖过相邻卡片
- 🔁 **再点一次收回**；点击其它图片自动切换；**ESC / 点击列表空白处**也可收回；
  同一时间只有一张处于放大态
- 🐛 **修复"点击图片没反应"**：悬停操作层（预览/下载/删除按钮）以 opacity:0 透明状态
  铺满缩略图并拦截点击 —— 点击图片实际点在透明的"下载"按钮 SVG 上；改为
  `visibility:hidden + pointer-events:none`（非悬停时不参与命中测试），
  悬停时恢复显示与可点击（elementFromPoint 像素级断言验证穿透）
- 🛡️ **修复扩展程序 CSP 报错**：popup.html 的内联 `onclick="closeVideoModal()"`
  违反 MV3 CSP `script-src 'self'` 被拦截；改为 popup.js 中 JS 绑定
- 🖼️ 未加载的图片点击占位符 = 加载预览 + 自动原地放大（一次点击完成）
- 🎯 **点击绑定双保险**：除了集中事件委托，图片元素上再直接绑定 click（命中链路最短，
  不受任何透明层/委托逻辑影响），stopPropagation 防止重复触发
- 👀 **悬停微放大反馈**：鼠标悬停图片轻微放大 1.06 倍 —— 同时充当"新代码已生效"的
  直观指示器（悬停无此效果 = 扩展未重载）
- （上一版的全屏灯箱浮层按用户要求移除，改为列表内放大效果）

### ⚡ 批量下载提速

- 🚀 **批量下载改走原生下载栈**：与单下载同源（`chrome.downloads.download` + Cookie 认证），
  **并发 8** 执行，不再走"SW fetch → base64(+33%) → 消息搬运 → 逐字节解码 → Blob →
  JSZip DEFLATE"的串行慢通道（旧通道对已是压缩格式的图片白耗 CPU）
- 🔢 **序号前缀保序**：批量文件命名 `001_xxx`，下载目录内按列表顺序排列；
  `conflictAction: uniquify` 防同名覆盖；批量不再弹"另存为"对话框
- 🎬 视频批量分流：直链视频并行下载；流媒体（m3u8）保持 FFmpeg 顺序转换
  （转换失败自动降级浏览器直接下载），进度条实时反馈"成功 x/N"
- 🖼️ 图片"下载选中"与三个 Tab 的"全部下载"按钮统一走新通道，按钮文案更新

### 🖼️ 图片分类完善

- 🎞️ **GIF 独立分组**：`.gif` 归入"🎞️ 动图/GIF"，不再与静态内容图片混在一起
- 📐 **真实尺寸细化**：缩略图加载后按 `naturalWidth/Height` 重新归类 —— 最长边 ≤64px
  的小图（按钮/徽章/分隔线等，URL 无 icon 特征）自动归入"🧩 图标/Logo"；
  URL 规则（favicon/logo/头像）优先级更高不受影响；16px 的 loading.gif 归图标而非动图
- 💾 细化结果（classKey）持久化到 storage，重开 popup 分组不回退；
  仅存"与 URL 基础分类不同"的覆盖项
- 🗂️ 预览缓存：分类细化触发重分组后，已加载的图片预览不再重新请求
- 🔍 筛选下拉新增"动图/GIF"选项

### 🎨 图标重设计（本轮新增）

- 🎨 全新图标：紫渐变圆角方形 + 采集环（25% 高亮弧）+ 圆角播放三角，
  与 popup 主题一致，16px 下清晰可辨
- ✅ **修复白边**：旧 Pillow 脚本输出 RGB 无透明通道导致圆角白色；新图标为
  RGBA，像素级验证四角 alpha=0
- 🛠️ 新增 `render-icons.mjs`：`icons/icon.svg` 为唯一设计源，一键渲染三尺寸 RGBA PNG

### ⚡ 封面加载提速

- 🚀 **封面懒加载**：视频卡片创建时零网络请求，进入视口（±200px 预加载边距）才拉起
  媒体请求 —— 长列表不再几十个视频同时抢带宽，可见卡片的封面秒出；
  图片 Tab 停留期间视频 Tab 的封面完全不消耗带宽（display:none 不触发加载）
- ⚡ **hls.js `startFragPrefetch`**：manifest 解析期间并行预取首个分片，省一个串行往返
- 🧹 hls.js 初始化去掉 100ms 人为延迟，激活即加载

### 🖼️ 视频首帧封面

- 🎞️ **视频卡片取视频首帧作为封面**：移除 SVG 占位 poster，
  mp4/webm 直链用 `preload="metadata"` 由原生 `<video>` 渲染真实首帧
- ⏸️ **流媒体不再自动播放**：hls.js `autoStartLoad:false`，只加载首个分片
  停在第 0 帧作为封面（带宽最小化），避免列表里 N 个视频同时自动播放
- ▶️ 点击卡片 ▶ 按钮：流媒体恢复分片加载（`startLoad`）并开始播放；
  用户主动播放后不会被自动暂停回封面态
- 📉 直链视频 preload 从 auto 降为 metadata：够渲染首帧即可，不整片下载

### 🎬 视频播放体验

- ▶️ **每张视频卡片都有显式播放按钮覆盖层**：无论原生控件是否可用，卡片中央始终有
  可点击的 ▶ 按钮；点击开始播放后覆盖层自动隐藏露出原生控制条
- 🪄 **内嵌播放失败自动降级**：直链视频播放失败 → 自动用新窗口完整播放器打开；
  流媒体 → 尝试 hls.js 恢复（recoverMediaError/startLoad）；不再出现"黑屏无按钮"
- 🚨 加载失败时卡片变暗、文件名变红、覆盖层提示改为"无法内嵌播放，点击用新窗口打开"

### 🖼️ 图片内容分类

- 🧩 **图标/Logo、头像/封面 与 内容图片 分离**：favicon.ico、logo、雪碧图、
  apple-touch-icon 等界面元素不再与正文图片混在一起（URL 启发式分类，无需加载图片）
- 👤 Twitter `profile_images`/`profile_banners` 归入 头像/封面 分组
- 🔍 筛选下拉同步更新：全部类型 / 内容图片 / 图标/Logo / 头像/封面
- 分类逻辑独立为 `image-classifier.js`

### 🐛 修复问题

- 🎯 **先浏览后开 popup 列表为空** - 重构投递链路：content script 新增 `pendingMedia` 补投队列，
  popup 未打开时捕获的资源先暂存，popup 打开后自动请求补投（`syncRequest`），
  只有收到 popup ACK 才移出队列；投递失败（popup 中途关闭）自动重新入队
- 🎬 **m3u8/DASH 被误判为音频** - background 的 Content-Type 分类将 `mpegurl`/`dash+xml`
  从音频分支移到视频分支（含服务器返回 `audio/mpegurl` 的变体），HLS 流媒体清单现在正确
  出现在视频列表
- 🚫 **background 兜底应答劫持 ACK** - background 的 onMessage 兜底 `{success:true}` 会抢在
  popup 之前应答 `capturedMedia`，导致补投队列永远清不掉；现对 `capturedMedia` 不再应答
- ⚠️ **扩展重载后静默失效** - popup 打开时 ping 当前页面的 content script，失联时显示
  "请刷新网页"横幅（此前是零提示的静默失败）

### 🎞️ 视频播放修复

- 🔓 **视频无法播放（黑屏）** - 移除视频卡片的 `crossOrigin='anonymous'`：CORS 模式下
  未返回 ACAO 头的媒体源在网络层直接加载失败；no-cors 模式与网页内嵌视频行为一致
- 🧩 **增量视频卡片被静默丢弃** - `updateVideosList` 增量更新时若新到视频的类型分组容器
  不存在（如先收到 mp4 只建"普通视频"组，后到的 m3u8 无处挂载），卡片被标记已渲染但
  不在 DOM 中；现检测到分组缺失时自动重建并重挂全部卡片
- 🛠️ **hls.js worker 被 CSP 拦截** - MV3 扩展页面 CSP 为 `script-src 'self'`，
  hls.js 的 blob: worker 必被禁，改 `enableWorker:false`（主线程 demux，功能不受影响）

### 📥 视频下载修复

- 💾 **下载永远走无认证头的降级路径** - MV3 Service Worker 中 `URL.createObjectURL`
  不存在（实测确认），旧实现 fetch→blob→objectURL 必然抛 TypeError；改用
  `chrome.downloads.download` 的 `headers` 参数原生携带认证头
  （实测：Cookie 正常随下载请求发送；Referer/User-Agent 为 Chrome 受保护头会被剥离）
- 🍪 Cookie 按 URL 精确匹配（含 HttpOnly，与真实请求将携带的 Cookie 一致）

### 🔧 技术细节

**补投协议：**
- Content Script → Popup: `capturedMedia`（带 ACK 确认，失败重新入队，队列上限 300 条防溢出）
- Popup → Content Script: `syncRequest`（popup 打开时请求补投暂存资源）
- 修改文件：`src/content.js`、`background.js`、`popup.js`、`popup.css`、`popup.html`、`image-classifier.js`（新增）

### 🧪 测试

- `node test-p0-scanning-fixes.js` — 92 项单元/集成测试（vm 加载真实源码 + mock chrome 消息总线，
  含图片分类器 26 项、批量下载链路 headers/前缀断言、灯箱与懒加载静态契约）
- `node test-p0-e2e.mjs` — 55 项端到端测试（Chrome for Testing 加载真实扩展 + ffmpeg 生成
  真实可播放媒体 + 全链路：补投/懒加载零请求/首帧封面态/覆盖层点击播放/恢复播放/
  单个+批量下载落盘/认证请求头/序号前缀/图片分类细化持久化/灯箱缩放平移关闭/截图目视）

## v1.1.0 (2024-01-29) - 自动捕获功能

### ✨ 新增功能

- 🚀 **页面加载自动捕获** - 插件会在页面加载时自动开始捕获图片和视频
- 📊 **智能状态同步** - 打开插件时自动显示当前捕获状态
- 🎯 **无缝用户体验** - 无需手动点击"开始捕获"按钮

### 🔧 如何使用

#### 自动捕获模式（默认开启）
1. 安装插件后，访问任何网页
2. 插件会自动开始捕获图片和视频
3. 点击插件图标查看捕获的媒体资源
4. 可以随时点击"停止捕获"按钮暂停

#### 手动控制模式
如果想要手动控制：
1. 打开 `src/content.js`
2. 找到第 8 行：`const AUTO_CAPTURE_ON_LOAD = true;`
3. 改为：`const AUTO_CAPTURE_ON_LOAD = false;`
4. 重新加载插件

### 📝 技术细节

**自动捕获流程：**
1. Content Script 在页面加载时自动启动
2. 同时捕获图片和视频资源
3. 通知 Background 和 Popup 更新状态
4. 实时显示捕获进度

**状态同步：**
- Content Script → Background: 自动捕获启动通知
- Content Script → Popup: 状态更新
- Popup → Content Script: 状态查询

### 🎨 优化点

- ✅ 减少用户操作步骤
- ✅ 提升使用体验
- ✅ 智能状态管理
- ✅ 保持向后兼容（可关闭自动捕获）

### 📸 快速测试

1. 打开任意图片网站
2. 插件会自动开始捕获
3. 点击插件图标
4. 查看已捕获的图片列表
5. 可以下载或删除

---

**享受自动捕获的便捷！** 🎉
