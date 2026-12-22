# 图片捕获、增量去重与高清优选 —— 技术文档

> 适用版本：manifest.json `1.2.1`（MV3）
> 文档基线：2026-12-22，基于当前工作区代码逐文件核实编写。
> 所有文件行号均指当前代码实际位置，重构后请以方法名为准重新定位。

---

## 目录

1. [功能背景与设计目标](#1-功能背景与设计目标)
2. [整体架构与模块职责](#2-整体架构与模块职责)
3. [完整处理流程](#3-完整处理流程)
4. [网络请求安全与资源复用](#4-网络请求安全与资源复用)
5. [去重规则与高清优选策略](#5-去重规则与高清优选策略)
6. [状态管理与持久化](#6-状态管理与持久化)
7. [性能设计](#7-性能设计)
8. [异常场景与限制](#8-异常场景与限制)
9. [测试与验收](#9-测试与验收)
10. [关键代码索引与后续维护建议](#10-关键代码索引与后续维护建议)

---

## 1. 功能背景与设计目标

### 1.1 业务目标

| 能力 | 目标 |
|---|---|
| 图片捕获 | 在用户浏览网页时被动观察媒体请求与 DOM 变化，把图片资源收录进 popup 列表，不干扰页面、不重复收录 |
| 重复识别 | 同一图片以不同 URL（CDN、查询参数、缩略图变体）出现时，内容级识别为同一实体，只展示一张 |
| 高清优选 | 同一实体的多个版本（缩略图 / 压缩图 / 原图）中自动保留质量最高者，且晚到的高清版本能替换现有推荐 |
| 缓存复用 | 图片字节与会话内/跨会话指纹复用，避免为计算哈希重复下载；popup 重开后不重算 |
| 请求安全 | 插件绝不因"探测/识别"目的对同一资源重复发起网络请求，尤其是验证码等有状态资源 |

### 1.2 改造前后行为差异

| 维度 | 改造前 | 改造后（当前实现） |
|---|---|---|
| 捕获去重 | `capturedImages.some()` 全量线性遍历（popup.js 旧实现） | `dedupIndex.byUrl` Map O(1) 查找（popup.js:410-414），索引未就绪回退线性查找并回填 |
| 内容级去重 | 无（仅 URL 精确匹配）；需手动点"查重"且全量重新下载 | 捕获即自动增量识别（`IncrementalDedup`），指纹持久化，重开不重算 |
| 高清优选 | 手动查重时一次性分组优选，晚到高清版本无处理 | `reevalEntity`（popup.js:2566）新候选加入即重评推荐，可切换展示实体 |
| 字节缓存 | 预览缓存存在 O(n²) 的 base64 转 Blob bug（大图卡死数十秒） | `applyPreviewToImg`（popup.js:3073）一次性分配 O(n) 重写 |
| 验证码安全 | content script 曾用 `fetch(no-cors)` 探测文件大小，导致验证码被重复请求而刷新失效（src/content.js:550-554 注释） | 已移除该 fetch，捕获阶段零主动请求 |
| 控制台噪音 | `background.js` webRequest 回调对每个请求（含每秒一次的长轮询）无条件打调试日志 | 热路径日志已全部移除，仅保留捕获成功与错误日志（2026-12-22 清理，共 9 处） |

---

## 2. 整体架构与模块职责

### 2.1 模块总览

```mermaid
flowchart LR
    subgraph 网页
        A1[页面媒体请求] --> B1
        A2[DOM img/srcset] --> B2
    end
    subgraph background.js
        B1[webRequest.onHeadersReceived<br/>被动观察·不发起请求] -->|tabs.sendMessage| B2
        B2[content.js mediaResourceDetected]
        B3[fetchBlob<br/>带 Cookie/Referer 认证头] 
        B4[downloadFile<br/>带头下载+降级]
    end
    subgraph src/content.js
        B2 --> C1[captureImage<br/>不 fetch·仅构造记录]
        C1 --> C2[pendingMedia Map<br/>ACK 补投队列]
    end
    subgraph popup.js 图片链路
        C2 -->|capturedMedia + ACK| D1[捕获入口 popup.js:400]
        D1 --> D2[dedupIndex.byUrl O(1) 去重]
        D2 --> D3[IncrementalDedup.enqueue]
        D3 --> D4[pump 并发泵 3/250ms]
        D4 --> D5[fetchImageBytes<br/>previewBlobCache 优先]
        D5 --> D6[imageDedup.analyzeImageBytes<br/>SHA+pHash+dHash+sharpness]
        D6 --> D7[applyContentResult<br/>bySha/bands 匹配归组]
        D7 --> D8[linkToEntity→reevalEntity<br/>高清优选+切换推荐]
    end
    B3 -.->|字节| D5
    D6 --> F[(chrome.storage.local<br/>capturedImages)]
    D8 --> G[去重面板 + 主列表]
```

### 2.2 各文件职责

| 文件 | 职责 | 关键入口 |
|---|---|---|
| `manifest.json` | MV3 声明：权限 `activeTab/storage/downloads/webRequest/scripting/cookies`，`host_permissions: <all_urls>`；content script 注入所有 http(s) 页面（`document_start`、`all_frames`） | — |
| `background.js` | ① `webRequest.onHeadersReceived` 被动观察所有 http(s) 响应头，识别媒体类型后转发给 content script（**不下载**）；② `fetchBlob`/`downloadFile`/`getCookies` 消息处理（认证头下载）；③ FFmpeg native host 转发 | `background.js:24`（监听器）、`background.js:456`（handleFetchBlob） |
| `src/content.js` | ① 接收 background 检测消息 + MutationObserver 观察 DOM `img`/`srcset`；② `captureImage` **不发起任何网络请求**，仅构造记录；③ `pendingMedia`（≤300 条）ACK 补投队列，popup 未打开时暂存 | `src/content.js:47`（sendMediaToPopup）、`src/content.js:540`（captureImage） |
| `popup.js` | 图片列表渲染、去重面板、增量去重队列、持久化调度（本图链路的核心编排层） | `popup.js:400`（捕获入口）、`popup.js:2391`（IncrementalDedup） |
| `src/image-dedup.js` | 纯算法模块（无 DOM 依赖）：魔数嗅探、SHA-256、pHash(32×32 DCT)/dHash(9×8)、Laplacian 清晰度、分组（DSU + banding）、band 键生成 | `DEFAULT_DEDUP_OPTIONS`（src/image-dedup.js:20）、`groupImageRecords`（:347）、`phashBandKeys` |
| `src/image-quality.js` | 组内高清优选评分（纯函数）：完整性/分辨率/清晰度/来源/格式五维评分 + 放大图否决 | `pickBestCandidate`（src/image-quality.js:79 起） |
| `image-classifier.js` | 图片列表分类（图标/头像/内容图），URL 启发式 + naturalWidth 细化。与去重无关，仅影响展示分组 | — |

### 2.3 URL 去重与内容级去重的关系

两者是**串联的两道闸门**，不是并列关系：

1. **URL 精确去重（捕获时，零成本）**：`dedupIndex.byUrl.get(url)`（popup.js:410）。同一 URL 重复投递直接拦截（`stats.urlHits++`），不建记录、不下载。URL 是记录主键，持久化、下载、展示都以 URL 为身份。
2. **内容级去重（识别时，需字节）**：URL 不同但内容相同的记录（CDN 多域名、缩略图变体），由增量管线下载字节 → 算指纹 → `bySha` 精确 / pHash band 视觉匹配 → 合并为一个**展示实体**。

URL 未命中的记录**并不代表内容唯一**——这正是内容级去重存在的原因（见 §8.1）。

### 2.4 手动"查重"与自动增量的关系

- **自动增量**是常态路径：捕获入列即入队，后台低优先级处理，页面交互永不阻塞。
- **手动查重**（按钮 `🔍 查重`，`runImageDedupAnalysis`，popup.js:2287）降级为**补查入口**：补齐增量漏网记录（队列溢出、重试耗尽）、强制全量重分组、重建面板。
- 两者**互斥**：手动查重开始时 `rebuildDedupIndexes()` + `IncrementalDedup.pauseAndWait()`（popup.js:2304-2305），等待在途任务收尾后才跑补查（`processRecord(img, true)`）；结束后 `IncrementalDedup.resume()`（popup.js:2333）。目的是**防止同一 URL 被两条链路同时下载**。
- 补查与增量**共用同一处理函数** `processRecord`（popup.js:2316），缓存/幂等/指纹跳过逻辑完全一致，不存在两套行为。

---

## 3. 完整处理流程

### 3.1 捕获新图片

- **触发时机**：① background `onHeadersReceived` 识别出 `image/*`（或 URL 特征兜底）→ `tabs.sendMessage('mediaResourceDetected')` → content script；② content script MutationObserver 发现新增 `img`/`srcset` 节点。
- **输入**：URL + Content-Type + 页面上下文（referer/UA/document.cookie 存入 `mediaRequestHeaders`，src/content.js:731-737）。
- **处理**：content `checkMediaResource`（URL 标准化、已捕获集合 `capturedUrls` 过滤）→ `captureImage`（src/content.js:540）——**只构造记录，不发 fetch**（移除原因见 §4.6）→ `sendMediaToPopup`。
- **投递可靠性**：记录先入 `pendingMedia` Map（≤300，超限丢最旧），`deliverPending` 发送 `capturedMedia`，**只有 popup 回 ACK（popup.js:405 `sendResponse({ack:true})`）才移出队列**；popup 未打开/中途关闭/上下文失效都保留待补投。popup 打开时发 `syncRequest`（popup.js:71，`pingContentScriptAndSync`），content script 一次性补投暂存记录（src/content.js:751-758；src/content.js:404-420 注释解释了 background 不得抢答 ACK 的原因）。
- **输出**：popup 捕获入口（popup.js:400-483）过滤 JS bundle / 视频扩展 / 非图片扩展（含 `.svg`，popup.js:459-464）后 `capturedImages.push(media)`，登记 `byUrl`，`IncrementalDedup.enqueue(media)`，节流渲染与保存。
- **跳过条件**：视频/非图片扩展名、JS bundle 模式、`byUrl` 已存在（走早到补查分支，见 §3.9）。

### 3.2 URL 精确去重

- **触发**：popup 收到 `capturedMedia`。
- **逻辑**（popup.js:408-426）：`dedupIndex.byUrl.get(media.url)` 命中 → `stats.urlHits++`，仅补充来源信息（timestamp），**立即 return**（不 push、不 enqueue）。索引未命中时回退 `capturedImages.find` 线性查找并回填索引（保证 rebuild 前的投递也幂等）。
- **输出**：列表无新增，零网络请求。

### 3.3 复用已有图片字节并计算指纹

- **触发**：`IncrementalDedup.pump` 取出队列记录 → `processRecord` → `analyzeImageRecord`。
- **输入**：记录（url + requestHeaders）。
- **逻辑**（popup.js:2238-2284）：
  1. `analyzeImageRecord` 幂等头：`analyzeState === 'ok' && sha256 && phash` 直接返回 `'cached'`（popup.js:2259），**永不为同一 URL 重复计算**；
  2. `fetchImageBytes`：`previewBlobCache.get(url)` 命中 → base64 解码返回（零网络）；未命中 → background `fetchBlob`（认证头下载，§4.5）→ 成功后 `cachePreview` 写回缓存（popup.js:2253）；
  3. `imageDedup.analyzeImageBytes(bytes)`：魔数嗅探格式 → WebCrypto SHA-256 → `createImageBitmap` 解码 → 64×64 灰度 → pHash(32×32 DCT 取低频符号) + dHash(9×8 梯度) + sharpness(64×64 Laplacian 方差)。
- **输出**：指纹以字段写回记录（`sha256/phash/dhash/sharpness/width/height/format/bytes`），随 `saveCapturedData` 持久化。
- **异常**：SVG/无法解码 → `analyzeState='unsupported'|'decode-failed'`（SHA 保留，感知哈希不伪造，src/image-dedup.js:213-224）；网络/跨域失败 → `fetch-failed` + `fetchError` 原因串（popup.js:2278-2283）。

### 3.4 增量识别新图片与历史图片的重复关系

`applyContentResult`（popup.js:2483-2553），三级匹配：

1. **SHA-256 精确**：`bySha.get(sha256)` 命中 → 直接 `linkToEntity`（免感知比较、免下载历史记录）。
2. **pHash band 候选索引**：用 `phashBandKeys(phash)`（8 个字节级 + 16 个半字节键）从 `dedupIndex.bands` 取候选集，**只与共享 band 的历史记录做汉明距离比较**；命中高置信视觉重复（§3.7 三重校验）→ `linkToEntity`。
3. **唯一图片**：自建实体（`entityOf/entityMembers` 登记自己为锚点），`bySha.set(sha256, record)`，band 登记。
4. SVG/解码失败记录走 SHA-only 路径（popup.js:2536-2550）：仍可精确去重，不参与视觉匹配。

### 3.5 同批图片之间的重复识别

同批并发（并发 3）下，先后处理的记录天然经过上述索引串联：先到者自建实体并登记 band，后到者经 band 候选与之比较。**批内不需要特殊逻辑**——band 登记发生在 `applyContentResult` 内（popup.js:2519-2522），处理顺序即建立比较关系。E2E 有"批内重复并发"专项场景（test-incremental-dedup.mjs）。

### 3.6 SHA-256 精确重复识别

- **输入**：图片原始字节。
- **判定**：`computeSha256Hex`（WebCrypto `subtle.digest`，src/image-dedup.js:59）。哈希一致 ⇒ 字节级完全一致，零误判。
- **边界**：只能覆盖"同一字节流"；转码/重压缩/缩放后的同图落入视觉识别（§3.7）。
- **特殊价值**：SVG 与 decode-failed 记录虽无感知指纹，SHA 仍有效（popup.js:2536 分支）。

### 3.7 pHash/dHash 视觉相似识别

判定边界（src/image-dedup.js:20-31，`DEFAULT_DEDUP_OPTIONS`）：

| 区间 | 条件 | 结果 |
|---|---|---|
| 高置信视觉重复 | pHash 距离 ≤ 10 **且** dHash 距离 ≤ 12 **且** 宽高比容差 ≤ 0.15 | 自动合并进实体 |
| 疑似重复 | 10 < pHash 距离 ≤ 22 | **只报告不隐藏**，进面板疑似区人工确认 |
| 非重复 | pHash 距离 > 22 | 不比较 |

三重校验（pHash + dHash + 宽高比）的设计原因：pHash 单独使用时，"距离近但大幅裁剪"的图（海报与海报局部）会误合并；宽高比校验专拦这一类（`aspectRatioTolerance`，popup.js:2510-2512 与批量判定同阈值）。

批量分组同阈值同构：`groupImageRecords`（src/image-dedup.js:347）≤1200 张全量两两，>1200 张切换双层 banding（8×8bit + 16×4bit）筛候选对（上限 300 万对保护性截断）。

### 3.8 高清版本优选及已有实体更新

- **优选算法**：`imageQuality.pickBestCandidate`（src/image-quality.js）。五维组内相对评分（0~100）：完整性 20（真实解码成功）/ 分辨率 40（`sqrt(px/maxPx)` 折算，平方根缓和差距）/ 清晰度 25（Laplacian 方差组内归一）/ 原始来源 10（URL 启发式：`orig`/`name=orig`/`-1024x768` 尾缀扣分等）/ 格式 5（png>webp>jpeg）。
- **放大图否决**：像素 ≥4× 组内最小且清晰度 <0.55× 组内基准 → 标记 `疑似放大`，排除推荐；若最高分恰为放大图 → 整组 `needsReview`（src/image-quality.js:23-27 头注）。
- **已有实体更新（高清晚到）**：新记录 `linkToEntity`（popup.js:2556）→ 挂到锚点实体（`entityOf` 链解析，防锚点自身是副本的传递问题）→ `reevalEntity(anchor)`（popup.js:2566-2585）：取实体全部成员重跑 `pickBestCandidate`；`manualPreferred` 用户意愿优先覆盖算法推荐；推荐切换时**新推荐可见、旧推荐置 `dupState='hidden'`（可恢复）**——不新建展示卡片，一图一实体。
- **零额外请求**：重评只用已写回记录的指纹与尺寸字段，不产生任何网络请求（§4.9）。

### 3.9 手动查重、失败重试、索引修复及副本恢复

- **手动查重**（popup.js:2287-2342）：rebuild → pauseAndWait 互斥 → 过滤已分析记录 → 并发 3 补查（`processRecord(img, true)`）→ 保存 → `buildDedupGroups` 全量重分组 → `autoKeepRecommended`（popup.js:2346，每组仅推荐可见，其余隐藏；疑似组不动；`dupRestored` 记录不自动隐藏）→ 再 rebuild → 渲染 → resume。重复点按幂等（按钮置灰 + `dedupAnalysisState` 守卫）。
- **失败重试**（三层，互不并行）：
  1. 后台自动重试：`fetch-failed` 时 `dedupRetries++`，≤1 次则 5 秒后强制重入队（popup.js:2467-2471）；
  2. 早到 URL 补查：资源首次 404/未就绪但后来可用的场景——同一 URL 再次投递时若 `analyzeState==='fetch-failed'`，重置 `dedupRetries=0` 并强制重新入队（popup.js:421-424）；
  3. 手动查重兜底：`processRecord(img, manual=true)` 不自动重试，但会当场再抓一次。
  `topUp` 空闲补扫**明确排除 fetch-failed**（popup.js:2595），避免与重试链并行造成多余请求（实测曾因此多耗请求，test-incremental-dedup.mjs 覆盖）。
- **索引修复**：`rebuildDedupIndexes`（popup.js:2625-2669）在捕获删除/清空/手动查重前后/popup 加载时全量重建：复用 `groupImageRecords`（纯哈希，零下载）恢复锚点与实体，`bySha` 指向锚点，band 全量登记。锚点选取与面板语义一致（`pickBestCandidate` + `manualPreferred` 覆盖）。
- **副本恢复**：面板"恢复"按钮 → `delete item.dupState; item.dupRestored = true`（popup.js:2895-2897）；"全部恢复"同语义逐成员设置；`dupRestored` 保证后续所有自动隐藏路径（`autoKeepRecommended`/`reevalEntity`）尊重用户意愿。

---

## 4. 网络请求安全与资源复用

> 本章逐项对照任务要求描述**实际实现**；未实现的机制明确标注。

### 4.1 插件主动发起网络请求的全部触发点

| # | 触发点 | 位置 | 性质 |
|---|---|---|---|
| 1 | 捕获/识别管线下载字节：`fetchImageBytes` 缓存未命中 → `fetchBlob` | popup.js:2243-2248 | 自动，但幂等（每 URL 至多成功一次，见 §4.4） |
| 2 | 列表预览加载：`loadImagePreview` 缓存未命中 → `fetchBlob` | popup.js:3107-3118 | 用户点击触发的懒加载 |
| 3 | 用户下载动作：`downloadMedia` / `handleDownloadFile`（带头下载，失败降级 downloads API） | background.js:550-680 | 用户显式操作 |
| 4 | webRequest 检测、content script 捕获 | background.js:24、src/content.js:540 | **零网络请求**（纯观察/构造记录） |

**不存在**的请求路径：捕获阶段探测（已删除，见 §4.6）、识别阶段的"二次确认下载"、定时轮询。

### 4.2 `previewBlobCache` 的复用逻辑

- 结构：`Map url → {data(base64), type}`，LRU 200 条（`PREVIEW_CACHE_LIMIT`，popup.js），`cachePreview` 先 delete 再 set 保持插入序，超限淘汰最旧。
- **二级持久字节缓存 `imageBytesCache`（2026-12-22 新增）**：超小图（≤100KB，条目 ≤150、base64 总量 ≤4MB 双上限 LRU）写入 `chrome.storage.local`，popup 重开后 `fetchImageBytes`/`loadImagePreview` 查询链为：内存 `previewBlobCache` → 持久 `bytesCache`（命中回填内存）→ `fetchBlob` 下载。未完成识别的记录重开 popup 可**零下载**续跑；验证码类（stateful）永不缓存。缓存为纯加速项，读写失败安全降级。
- **写入口**：`fetchImageBytes` 成功后写回（popup.js）+ `loadImagePreview` 成功后写回；分析管线下载一次，面板渲染零额外请求。
- **读取方有四类**：① 识别管线（`fetchImageBytes`）；② 去重面板缩略图（`applyDedupThumb`）；③ 主列表预览（`loadImagePreview`）；④ 三者共享同一份字节。
- 限制：内存 `previewBlobCache` popup 关闭即失；**持久层只覆盖 ≤100KB 小图**，大图重开后仍需重新下载（指纹已持久化不需重算）。

### 4.3 请求合并 / in-flight 去重 / 并发限制

| 机制 | 实现 | 位置 |
|---|---|---|
| in-flight 合并 | `inflight: Map url→Promise`；`enqueue` 对 in-flight 记录直接跳过；`processRecord` 非 manual 模式遇 in-flight 返回 | popup.js:2394、2408、2450 |
| 队列防重 | `queued: Set`，已在队列不重复入队（`force` 可越过，仅早到补查/自动重试使用） | popup.js:2409 |
| 并发上限 | `concurrency: 3`，与手动查重一致 | popup.js:2383 |
| 启动节流 | 相邻任务启动最小间隔 `minGapMs: 250`，滚动加载时避免请求风暴 | popup.js:2384、2438-2439 |
| 有界队列 | `maxQueue: 600`，溢出记录保留（无指纹），由 `topUp`/手动查重兜底 | popup.js:2385、2412 |
| 互斥 | 手动查重期间 `paused=true` + `pauseAndWait` 等待在途收尾 | popup.js:2305、2608 |

**"多任务合并为一次请求"的显式请求合并（dedupe 多调用方共享同一 fetch Promise）已实现的范围仅限 in-flight 合并**；没有跨 URL 的批量下载合并，无此需求（每 URL 一个资源）。

### 4.4 缓存未命中时的真实处理策略

1. 先查 `previewBlobCache`（内存）；
2. 未命中 → `fetchBlob`（带认证头）下载；
3. 下载结果写回缓存 + 指纹写回记录并持久化；
4. 下载失败 → `analyzeState='fetch-failed'` + `fetchError`，记录保留，走 §3.9 的限次重试，**绝不把失败当作"重复"或删除记录**。

### 4.5 如何避免为计算哈希重新请求原始图片

- **会话内**：`previewBlobCache` 命中零下载；`analyzeImageRecord` 幂等头跳过已分析记录（popup.js:2259）。
- **跨会话**：指纹（sha256/phash/dhash/sharpness/width/height）作为**小字段持久化在记录上**（`saveCapturedData`，popup.js:3048-3057）；popup 重开 `loadCapturedData` → `rebuildDedupIndexes` **纯哈希重建全部索引，零下载**（popup.js:2622-2624 注释与实现）；`resumePending` 只对**无指纹**的记录补下载（popup.js:2602）。
- 实测：29 条记录完整会话（含重开 popup 后续跑）全程仅 31 次图片请求，重开 popup 后 0 次新请求（§9）。

### 4.6 验证码、动态图片、一次性 Token、签名 URL 等有状态资源

- **捕获零请求（已实现）**：content script 的 `captureImage` 曾包含 `fetch(url, {mode:'no-cors'})` 探测大小，会对验证码接口（如 Discuz `misc.php?mod=seccode`）发起**第二次请求**导致验证码刷新、页面 session 与用户所见不一致。该 fetch 已移除（src/content.js:549-554 注释保留完整因果）。当前捕获阶段**零主动请求**。
- **识别阶段豁免清单（2026-12-22 已实现）**：`isStatefulResourceUrl`（popup.js，`STATEFUL_URL_PATTERNS` 特征表：`seccode/captcha/recaptcha/verifycode/validatecode/checkcode/imagecode/randcode/vcode/getcode`）——
  - 匹配限定 pathname+search（host 命中不算，避免 `vcode.dev` 类域名误伤），且要求词边界（前后非字母数字）；
  - 捕获入口命中即标记 `analyzeState='stateful'` 终态：不入增量队列（`enqueue` 双保险：状态 + URL 特征兜底，历史记录同样拦截）、不被手动查重补取（`runImageDedupAnalysis` targets 排除）、不进 `topUp`、不计入 ⚡ 待识别徽章；
  - 记录保留，参与 URL 去重，预览（用户点击）与下载不受影响；**字节持久缓存也拒收 stateful 记录**（防止展示过期验证码）；
  - 面板 unanalyzed 提示文案已覆盖"验证码等有状态资源"。
- **仍存在的边界（如实标注）**：豁免依赖 URL 特征，**未做 Content-Type 级识别**（验证码与普通图同为 image/*，无从区分）；特征表未覆盖的自建验证码接口（URL 无特征词）仍会走常规识别——此时幂等 + 限次重试（1 次）+ `topUp` 排除失败项把重复请求压到最低；无真实验证码站点的专项自动化测试（历史场景为手动验证，见 §9.3）。

### 4.7 网页自身请求与插件主动请求的区分

- `webRequest.onHeadersReceived` 回调第一行 `if (details.tabId < 0) return`（background.js:27）——**插件 background/service worker 自身发起的 fetch 没有 tabId（-1），天然被排除**，插件下载的字节流不会回环进入捕获列表造成自我反馈。
- 页面请求：有 tabId → 进入检测；特殊页面（chrome://、扩展页等）按 tab.url 过滤（background.js:35-43）。

### 4.8 高清版本识别是否产生额外网络请求

**不产生**。`reevalEntity` / `pickBestCandidate` 只读取记录上已持久化的字段（width/height/sharpness/format/url）。高清候选的下载发生在**它作为新 URL 首次入列时的一次性分析**（本来就要做），优选本身零请求。

### 4.9 无法安全获取图片字节时的保留策略

- `analyzeState='fetch-failed'` + `fetchError`（失败原因），记录**完整保留**（URL、requestHeaders、时间戳），继续参与 URL 去重与正常下载。
- 面板统一提示："N 张图片无法进行内容识别（跨域读取失败或不支持的格式），已保留原记录并参与 URL 去重，不影响下载"（popup.js:2834-2837）。
- 徽章 `⚡N`（`updatePendingBadge`，popup.js:942-958）显示后台待识别数量；fetch-failed/unsupported/decode-failed 不计入（已终态）。

---

## 5. 去重规则与高清优选策略

### 5.1 判定层次总表

| 层次 | 键/算法 | 阈值（配置位置） | 动作 |
|---|---|---|---|
| URL 精确 | 完整 URL 字符串（含查询参数） | — | 捕获入口 O(1) 拦截，不入列 |
| SHA-256 精确 | WebCrypto SHA-256 hex | 完全一致 | 自动合并为同一实体（SVG 亦适用） |
| 视觉重复 | pHash(64bit) ≤ 10 且 dHash(64bit) ≤ 12 且宽高比差 ≤ 0.15 | `DEFAULT_DEDUP_OPTIONS`（src/image-dedup.js:20-31） | 自动合并 |
| 疑似 | 10 < pHash ≤ 22 | 同上 | 仅面板疑似区，人工确认，**绝不自动隐藏** |
| 非重复 | pHash > 22 | 同上 | 独立实体 |

配置项无 UI 暴露，修改需改代码常量。阈值设计原则（源码头注）："不视任何固定值为绝对标准"，全部可配置。

### 5.2 高清优选评估依据（仅列代码真实使用的指标）

`pickBestCandidate`（src/image-quality.js）实际评分：

| 维度 | 权重 | 计算方式 |
|---|---|---|
| 完整性 | 20 | `analyzeState==='ok'` 满分，否则 5 |
| 分辨率 | 40 | `40 × sqrt(px / 组内最大px)` |
| 清晰度 | 25 | Laplacian 方差 / 组内最大值 |
| 原始来源 | 10 | URL 启发式（`sourceHeuristicScore`：orig/original/raw/full 命名 +5；Twitter `name=orig` +5、`name=NxN` +2；`-1024x768` 尺寸尾缀 −3；`w=/resize=` 参数 −2） |
| 格式 | 5 | png 4 / webp·avif 3 / jpeg 2 / bmp 2 / gif 1 |

**未使用**的指标：文件大小（`bytes` 仅展示，不参与评分）、下载耗时、页面出现顺序。

### 5.3 推荐保留、冲突处理与误合并防护

- **推荐规则**：排除`疑似放大`后取最高分；`manualPreferred`（用户点"设为推荐"，popup.js:2883-2891）覆盖算法推荐，且同组内互斥（设新清旧）。
- **可见性语义**：推荐项始终可见（`delete dupState`）；其余副本 `dupState='hidden'`——**隐藏而非删除**，记录与全部元数据（含 requestHeaders）完整保留，可随时恢复。
- **用户意愿优先级**：`dupRestored`（用户恢复过）> 自动隐藏；`manualPreferred` > 算法推荐；用户 `dissolve`/`reject-suspect` 通过唯一 `manualGroupId` 永久拆分组，且成员获 `dupRestored` 不再自动隐藏（popup.js:2927-2939、2941-2956）。
- **误合并防护**：
  - 宽高比容差拦截"距离近但大幅裁剪"；
  - 放大图检测（像素 ≥4× 但清晰度塌陷 <0.55）拦截"低清放大图冒充高清"；
  - 分差 <6 且分辨率比 <1.3 的前两名 → `needsReview` 整组标注，推荐仅供参考；
  - 疑似区间（10~22）永不自动操作。
- **残余误判风险（如实标注）**：pHash 对"同主题不同拍摄"（如连拍、纯色背景商品图）存在假阳性可能；宽高比校验只拦裁剪比例差异大的情形；sharpness 在不同分辨率间不可直接比较（组内归一化缓解但不根除）。误合并发生时用户可通过"解散分组"人工纠正并持久化否决。

### 5.4 被隐藏副本的数据保留与恢复

- `dupState='hidden'` 仅是标记：记录仍在 `capturedImages`、仍持久化、仍参与后续分组与重评、仍可下载（选中下载不过滤 hidden）。
- 恢复入口：面板单卡"恢复"/组级"全部恢复"（写入 `dupRestored`）；`removeDuplicates`（popup.js:2960，旧版仅 URL 去重）为向后兼容保留。

---

## 6. 状态管理与持久化

### 6.1 记录字段与状态机

图片记录（`capturedImages[]` 元素）关键字段：

| 字段 | 类型 | 含义 |
|---|---|---|
| `url` | string | **记录主键**（索引键、下载依赖、面板 data-url 均基于它） |
| `analyzeState` | 枚举 | 未设置（初始）→ `ok` / `unsupported` / `decode-failed` / `fetch-failed`；`fetch-failed` 可经重试回未设置路径再分析 |
| `sha256/phash/dhash/sharpness/width/height/format/bytes` | 值 | 指纹与元数据（`ok` 时写回；unsupported 仅有 sha256/format/bytes） |
| `dupState` | `'hidden'` | 冗余副本标记（缺省=可见） |
| `dupRestored` | bool | 用户恢复过，后续自动隐藏路径跳过 |
| `manualPreferred` | bool | 用户手动指定推荐 |
| `manualGroupId` | string | 人工确认组 / 强制拆分组 ID（分组算法 union/互斥依据） |
| `dedupRetries` | number | fetch 失败自动重试计数（早到补查时重置为 0） |
| `fetchError` | string | 最近一次抓取失败原因 |
| `timestamp` / `requestHeaders` / `type` | — | 捕获来源信息 |

### 6.2 展示实体与记录的关系

- **一图一实体**：`dedupIndex.entityOf: url→锚点url`、`entityMembers: 锚点url→Set<url>`。锚点=推荐版本（`pickBestCandidate` + `manualPreferred`），实体是**纯展示概念**——主列表按 `dupState` 过滤渲染（`updateImagesList` 调 `updatePendingBadge`，popup.js:959），面板按实体分组渲染。
- `bySha` 指向**锚点**（而非首条记录），保证 SHA 命中直接挂到正确实体；`linkToEntity` 经 `entityOf` 链解析锚点，防"锚点自己是副本"的传递错误（popup.js:2557）。

### 6.3 持久化结构

- 存储：`chrome.storage.local`，键 `capturedImages`（`saveCapturedData`，popup.js:3048-3057；保存时对 videos 过滤不完整流）。图片记录**整体保存**（含指纹与状态字段）；**不保存**图片字节（体积考虑）与 `previewBlobCache`（内存缓存）。
- 写入节流：`scheduleDedupSave` 500ms 合并 burst（popup.js:2678）；popup `pagehide` 冲刷未落盘状态（popup.js:2683-2689，尽力而为）。

### 6.4 Popup 关闭 / Service Worker 休眠后的恢复

| 场景 | 恢复机制 |
|---|---|
| popup 关闭（增量队列中断） | 指纹已写回的字段随 storage 保留；下次打开 `loadCapturedData` → `rebuildDedupIndexes`（零下载重建索引）→ `setTimeout(resumePending, 800ms)`（popup.js:3228-3231）→ 无指纹记录重新入队续跑 |
| popup 关闭（捕获投递中断） | content script `pendingMedia` ACK 队列保留记录，popup 重开时 `syncRequest` 补投（src/content.js:751-758） |
| background service worker 休眠/重启 | webRequest 监听器随 SW 重启重新注册；检测是**无状态被动观察**（`capturedM3u8Names` 等 Set 会清空，属流媒体链路的已知限制，不影响图片链路——图片检测不依赖 background 内存状态） |
| 手动查重进行中关闭 | `pagehide` 冲刷已处理部分；剩余由 `resumePending` 续跑 |

### 6.5 并发一致性与幂等保障

| 竞态 | 保障 |
|---|---|
| 同 URL 并发投递 | `byUrl` O(1) 幂等 + `enqueue` in-flight/queued 去重 |
| 处理中记录被删除 | `processRecord` 结果作废校验：`dedupIndex.byUrl.get(url) !== record` 则丢弃结果不写回（popup.js:2456-2457） |
| 手动查重与增量并行 | `pauseAndWait` 互斥（等待在途收尾），完成后 resume |
| 同批并发建实体 | band 登记在 `applyContentResult` 内顺序进行；SHA 命中挂锚点，无重复实体创建路径（E2E"批内重复并发"专项覆盖） |
| `manualPreferred` 与重评 | `reevalEntity` 每次重评都检查 `manualPreferred`（popup.js:2574-2575），高清晚到不覆盖用户选择 |
| 指数溢出 | `enqueue` 对 `ok+sha256+phash` 与 `unsupported` 终态直接跳过（popup.js:2410-2411） |

### 6.6 索引不一致与异常恢复

- 索引是**可丢弃的派生结构**：任何时候 `rebuildDedupIndexes` 都能从持久化记录纯哈希重建（零下载、零外部依赖）。所有结构性变更（删除、清空、手动查重前后、加载）后都触发 rebuild（调用点见 `rebuildDedupIndexes()` 全部调用处）。
- **持久化记录版本迁移框架（2026-12-22 已就位）**：`CAPTURED_IMAGES_VERSION`（当前 1）+ `IMAGE_RECORD_MIGRATIONS` 迁移链 + `migrateCapturedImages`。`loadCapturedData` 读取 `capturedImagesVersion`，低于代码版本时逐步迁移并**立即连同版本号落盘**（失败幂等重放）；内存索引（`dedupIndex`）是纯派生结构，自身无需迁移。未来记录结构不兼容变更时只需 `CAPTURED_IMAGES_VERSION + 1` 并 append 迁移函数，不改历史步骤。
- 缓存失效自愈：`previewBlobCache`/`bytesCache` 是内存加速结构无损坏概念；storage 里的指纹字段若异常（如 phash 缺失），记录会被视为"无指纹"重新入队分析；`imageBytesCache` 结构异常时安全降级为空缓存（`loadCapturedData` 逐条校验）。

---

## 7. 性能设计

### 7.1 实际采用的优化措施

| 措施 | 位置/参数 |
|---|---|
| O(1) URL 索引替代 O(n) 遍历 | `dedupIndex.byUrl`（popup.js:2375、410） |
| 有界队列 + 并发限制 + 启动节流 | `concurrency 3 / minGapMs 250 / maxQueue 600`（popup.js:2382-2389） |
| 字节缓存跨场景复用（分析/缩略图/预览） | `previewBlobCache` LRU 200 |
| 超小图字节持久化（重开零下载续跑） | `imageBytesCache`：≤100KB/条，150 条 + 4MB 双上限 LRU，节流 800ms 落盘（2026-12-22 新增） |
| 指纹持久化，重开零重算 | 记录字段 + `rebuildDedupIndexes` 纯哈希 |
| pHash band 候选索引（增量） | 24 键/记录，只比较共享 band 者（popup.js:2496-2501） |
| 批量分组 banding（>1200 张） | 双层 8×8bit + 16×4bit，候选对上限 300 万（src/image-dedup.js:390-427） |
| hex 解析缓存 + POPCOUNT 表 | `hammingDistanceHex`（src/image-dedup.js:83-108） |
| DCT 余弦表预计算 | src/image-dedup.js:125 起 |
| 渲染/保存节流 | 120ms 渲染合并 + 500ms 保存合并（popup.js:2674-2681） |
| base64→Blob O(n) 修复 | `applyPreviewToImg`（popup.js:3073-3080，注释含旧 bug 实测 40s/5 张） |
| in-flight 合并 | `IncrementalDedup.inflight` |
| `topUp` 排除 fetch-failed 防重试链并行多耗请求 | popup.js:2595 |
| 检测热路径日志清零 | background.js（2026-12-22 清理 9 处） |

### 7.2 实测数据

来源：`test-incremental-dedup.mjs` 真实 Chrome E2E（2026-12 运行，29 条记录场景：历史 + 同内容新 URL + 缩略图变体 + 高清晚到 + 唯一新图 + 滚动批量 + 重开续跑）：

- 全程图片请求 **31 次**（29 条记录 + 早到 404 补查等合法重抓），**每 URL 恰好 1 次成功下载**；
- 重开 popup 续跑 **0 次新请求**（指纹命中）；
- URL 命中拦截 6 次、指纹命中去重 12+ 次；
- 平均 **27ms/张**（含下载+解码+双哈希+SHA）；
- 队列峰值 8（滚动批量场景远低于 600 上限）。

> 注：以上为单场景实测值，不代表所有网站的表现；无其他场景基线数据，不在此 extrapolate。

---

## 8. 异常场景与限制

| # | 场景 | 当前行为 | 保护措施 | 仍存在的限制 |
|---|---|---|---|---|
| 1 | 同图不同 URL/CDN/查询参数 | URL 去重不命中 → 各自入列 → 内容级识别合并为一个实体 | SHA/视觉双层匹配 | URL 为记录主键，实体成员在列表层仍各自占位（靠 dupState 隐藏），下载选中项时可能重复下载同内容 |
| 2 | 缩略图与原图同时出现 | 视觉识别命中（缩放不变性）合并；优选保留原图 | 分辨率 sqrt 评分 + 放大图否决 | 缩略图清晰度可能反超高分辨率图（重采样锐化），触发 `needsReview` 时需人工确认 |
| 3 | 字节不可获取（跨域/失效/防盗链） | `fetch-failed` 保留记录 + fetchError | 限次重试（自动 1 次 + 早到补查 + 手动）；绝不误判为重复 | `fetchBlob` 认证头尽力而为（Cookie+Referer+UA），部分站点仍会 403 |
| 4 | 指纹计算失败/损坏 | `decode-failed` 保留 SHA；指纹缺失 → 视为无指纹重新分析（自愈） | 不伪造哈希字段（src/image-dedup.js:217） | — |
| 5 | 视觉相似但内容不同（连拍/同模板商品图） | 可能进视觉组（误合并）或疑似区 | 宽高比 + dHash + 疑似区人工确认 + 解散分组持久化否决 | pHash 对同模板图族假阳性风险无法根除 |
| 6 | 动态验证码/一次性 Token | 捕获零请求；URL 特征命中即豁免（`stateful` 终态，识别管线零请求） | `isStatefulResourceUrl` 豁免清单（2026-12-22）+ 幂等 + `topUp` 排除失败项 + 字节缓存拒收 stateful | 特征表未覆盖的自建验证码接口仍走常规识别（幂等+限次兜底）；无 Content-Type 级识别；未做真实站点专项自动化测试 |
| 7 | 新图片在一次手动查重结束后才被捕获 | 走自动增量管线（手动查重已 `resume`） | 捕获入口 enqueue 即时 | 队列溢出（>600）场景下靠 `topUp` 兜底，可能延迟 |
| 8 | 后台任务中断（popup 关闭） | 指纹已持久化部分不丢失；剩余 `resumePending` 续跑 | `pagehide` 冲刷 + 幂等 | 进程级中断（浏览器崩溃）丢失的是 500ms 保存窗口内未落盘的处理结果，记录本身不丢 |
| 9 | 早到 URL（先投递 404，后文件可用） | 再次投递时检测 `fetch-failed` → 重置重试计数强制重新入队 | popup.js:421-424 | 若资源永不恢复，停在 fetch-failed（面板可识别） |
| 10 | SVG 图片 | popup 捕获入口直接过滤（`nonImageExtensions` 含 `.svg`，popup.js:463） | — | 算法层的 `unsupported` 路径（src/image-dedup.js:213-224、popup.js:2536）目前实际入口被过滤，主要服务于手动喂入与测试路径 |
| 11 | 每秒长轮询等非媒体请求 | 不入列表（Content-Type 判定 + URL 兜底均不命中媒体） | 热路径日志已清零（background.js） | 每请求仍有一次 `chrome.tabs.get` 异步开销（既有设计，未优化） |
| 12 | 同名 m3u8 音视频流 | `capturedM3u8Names` 基础名去重（background.js:112-117） | — | background 重启后 Set 清空，可能重复记录流媒体（图片链路不受影响） |

---

## 9. 测试与验收

### 9.1 自动化测试清单（全部真实 Chrome/Node 执行）

| 测试文件 | 类型 | 覆盖 |
|---|---|---|
| `test-incremental-dedup.mjs` | E2E（Chrome for Testing + PIL 真实图片字节） | 历史建立→同内容新 URL、早到 404 补查、同 URL 重复投递 O(1) 拦截、批内重复、缩略图变体、高清晚到切换推荐、唯一新图+裁剪防误判、下载失败限次重试、大批量有界队列、统计快照、重开 popup 恢复、手动查重幂等+下载恢复不回退（11 段） |
| `test-image-dedup-e2e.mjs` | E2E（同上） | 批量分组/优选/面板交互（隐藏/恢复/换推荐/疑似确认）/下载过滤，40 断言 |
| `test-image-dedup.js` | Node 纯函数单测 | 汉明距离/魔数嗅探/SHA 正确性、pHash/dHash 不变性（亮度/噪声/缩放）、不同内容分组、banding、优选评分、放大检测、**decode-failed 不伪造感知哈希**，60 断言 |
| `test-p0-e2e.mjs` | E2E（ffmpeg 真实媒体） | 媒体捕获/播放/下载链路 P0 修复 |
| `test-image-zoom.mjs` | E2E | 图片点击放大与列表渲染回归，12 断言 |
| `test-p0-scanning-fixes.js` | Node（mock chrome 消息总线，加载真实 content.js/background.js） | 捕获扫描与消息链路 P0 修复 |

### 9.2 已执行结果（本文档编写时重跑核实）

- `test-image-dedup.js`：**60 通过 0 失败**（2026-12-22 重跑）。
- `test-incremental-dedup.mjs`：**53 通过 0 失败**（2026-12-22 重跑，含重开续跑、早到补查、高清晚到、dupRestored 保护全链路）。
- `test-image-dedup-e2e.mjs`：**40 通过 0 失败**（2026-12-22；期间修复两处预存测试时序缺陷后稳定全绿，详见文末验证记录）。
- `test-p0-e2e.mjs` / `test-image-zoom.mjs` / `test-p0-scanning-fixes.js`：本次未重跑；此前最近一次基线全绿（99 / 12 / 99 断言，2026-12 上旬）。
- 实测性能数据（§7.2）来自 `test-incremental-dedup.mjs` 运行时输出的统计快照。

### 9.3 任务要求场景的覆盖对照

| 验收场景 | 覆盖状态 |
|---|---|
| 同 URL 不重复入列 | ✅ 自动化（test-incremental-dedup.mjs"同 URL 重复投递"段 + 捕获入口断言） |
| 不同 URL 相同图片识别重复 | ✅ 自动化（同内容新 URL / 缩略图变体段；批量 E2E） |
| 新图与历史指纹增量比对 | ✅ 自动化（重开 popup 恢复段：历史指纹匹配零下载） |
| 同批图片正确去重 | ✅ 自动化（批内重复并发段） |
| 高清候选不创建重复实体 | ✅ 自动化（高清晚到切换推荐段：断言实体数不变、推荐切换） |
| 重复任务不产生多余请求 | ✅ 自动化（`__fetchCalls` 请求计数断言：每 URL 恰 1 次） |
| 验证码等有状态资源不被重新请求 | ⚠️ **部分覆盖**：代码级保护已实现且有历史修复证据（src/content.js:549-554）；E2E 覆盖了"fetch 失败不无限重试"，但**无真实验证码站点专项自动化测试**——标注为"已手动验证历史场景（Discuz seccode 修复时），未自动化" |
| 缓存未命中处理符合安全策略 | ✅ 自动化（失败限次重试段 + fetch-failed 保留断言） |
| 隐藏副本可恢复 | ✅ 自动化（批量 E2E 面板交互段） |
| popup/后台中断后正确恢复 | ✅ 自动化（重开 popup 恢复段：sessionStorage 持久化 + resumePending 续跑断言） |

### 9.4 手动验证记录（非自动化）

- 工具栏两行布局与去重面板视觉效果：截图人工确认（2026-12）。
- background.js 热路径日志清理：真实浏览器重载后确认长轮询日志消失（2026-12-22）。
- "查重后自动保留推荐"：`autoKeepRecommended` 于批量 E2E 有断言，实际浏览场景人工抽查通过。

---

## 10. 关键代码索引与后续维护建议

### 10.1 关键代码索引

| 文件:行号（约） | 方法/结构 | 职责 |
|---|---|---|
| background.js:24-145 | `onHeadersReceived` 监听器 | 被动媒体检测 → content 转发；`tabId<0` 防自我回环 |
| background.js:456-545 | `handleFetchBlob` | 认证头（完整 Cookie + Referer + Origin + UA）字节下载 → base64 |
| background.js:551-680 | `handleDownloadFile` | 带头下载，失败降级 downloads API |
| src/content.js:47-110 | `sendMediaToPopup`(:56)/`deliverPending`(:75) | ACK 补投队列（≤300） |
| src/content.js:540 | `captureImage` | 捕获记录构造（**无 fetch**；549-554 注释=验证码历史案例） |
| src/content.js:722-758 | `mediaResourceDetected`/`syncRequest` | 检测消息处理 / popup 重开补投 |
| popup.js:400-483 | `capturedMedia` 处理 | ACK、O(1) URL 去重、早到补查、过滤入列 |
| popup.js:2238-2255 | `fetchImageBytes` | 字节获取（缓存优先→fetchBlob→写回缓存） |
| popup.js:2258-2284 | `analyzeImageRecord` | 幂等分析（指纹写回/失败分类） |
| popup.js:2287-2342 | `runImageDedupAnalysis` | 手动查重入口（互斥/补查/autoKeep/resume） |
| popup.js:2346-2360 | `autoKeepRecommended` | 批量自动保留推荐 |
| popup.js:2373-2380（约） | `dedupIndex` | 内存索引（byUrl/bySha/bands/entityOf/entityMembers） |
| popup.js（DEDUP_INDEX_VERSION 前） | `STATEFUL_URL_PATTERNS` + `isStatefulResourceUrl` | 有状态资源豁免清单：捕获标记 stateful / enqueue·topUp·手动查重 targets 全链路拦截（2026-12-22 新增） |
| popup.js（loadCapturedData 前） | `CAPTURED_IMAGES_VERSION` + `IMAGE_RECORD_MIGRATIONS` + `migrateCapturedImages` | 持久化记录版本迁移框架（2026-12-22 新增，当前 v1 无迁移步骤） |
| popup.js（loadCapturedData 前） | `BYTES_CACHE_*` + `bytesCache` + `cacheBytesPersistent`/`dropBytesCacheFor` | 超小图字节持久缓存（≤100KB/150 条/4MB 双上限 LRU，节流落盘；stateful 拒收）（2026-12-22 新增） |
| popup.js:2382-2389 | `DEDUP_BG_OPTIONS` | 增量管线全部可调参数 |
| popup.js:2391-2620 | `IncrementalDedup` | 队列/泵/processRecord/匹配归组/重评/topUp/互斥 |
| popup.js:2625-2669 | `rebuildDedupIndexes` | 索引全量重建（纯哈希零下载） |
| popup.js:2671-2689 | `scheduleDedupRender/Save` + pagehide | 节流与冲刷 |
| popup.js:2692-2722 | `buildDedupGroups` | 全量分组 + 优选装饰 |
| popup.js:2809-2853 | `renderDedupPanel` | 面板渲染 + 增量统计行 |
| popup.js:2867-2957 | `handleDedupPanelClick` | 面板全部交互（推荐/隐藏/恢复/解散/疑似确认） |
| popup.js:942-958 | `updatePendingBadge` | ⚡N 待识别徽章 |
| popup.js:3060-3094 | `previewBlobCache`/`applyPreviewToImg` | LRU 200 字节缓存 + O(n) Blob 转换 |
| popup.js:3224-3241 | `loadCapturedData` | 加载 + rebuild + 延迟续跑 |
| src/image-dedup.js:20-31 | `DEFAULT_DEDUP_OPTIONS` | 全部去重阈值 |
| src/image-dedup.js:218-255 | `analyzeImageBytes` | 字节→全套指纹（不伪造哈希） |
| src/image-dedup.js:347+ | `groupImageRecords` | DSU 分组（manual ∪ exact ∪ visual）+ 疑似边 |
| src/image-dedup.js:533 | `phashBandKeys` | 8×字节 + 16×半字节 band 键 |
| src/image-quality.js:79+ | `pickBestCandidate` | 五维评分 + 放大否决 + needsReview |
| image-classifier.js | （顶部常量） | 列表分类（图标/头像/内容图），与去重解耦 |

### 10.2 已知限制与风险（现状，非建议）

1. **豁免清单依赖 URL 特征**（§4.6）：无 Content-Type 级识别（验证码与普通图同为 image/* 无法区分）；特征表未覆盖的自建验证码接口仍走常规识别（幂等+限次兜底）。
2. **持久字节缓存只覆盖 ≤100KB 小图**：大图重开后仍需重新下载字节（指纹不重算）；150 条/4MB 上限是有意保守（storage.local 默认 10MB 配额，未申请 unlimitedStorage）。
3. **实体成员在主列表各自占位**：同一实体的隐藏副本仍占 `capturedImages` 数组槽位，选中下载不去重内容（URL 级已去重）。
4. **每请求一次 `chrome.tabs.get`**：检测回调对每个匹配请求做异步 tab 查询，高流量页面存在理论开销（未量化，未优化）。
5. **sharpness 跨分辨率可比性有限**：组内归一化缓解，缩略图锐化可能干扰放大检测（有 `needsReview` 兜底）。
6. **pHash 同模板假阳性**：连拍/模板图族可能误合并（§5.3 残余风险）。
7. **background 流媒体去重 Set 不持久化**：SW 重启后 `capturedM3u8Names` 清空（图片链路不受影响）。

> 历史限制已解决记录：索引版本迁移框架（2026-12-22 就位，见 §6.6）；验证码类识别管线豁免（2026-12-22，见 §4.6）；超小图重开零下载（2026-12-22，见 §4.2）。

### 10.3 后续优化建议（未实现，勿当现状）

| 方向 | 说明 | 优先级参考 |
|---|---|---|
| 检测回调降开销 | `chrome.tabs.get` 结果按 tabId 短 TTL 缓存 | 低 |
| 主列表实体折叠展示 | 按实体折叠渲染，替代 dupState 隐藏的占位模式 | 低（体验类） |
| 误合并反馈闭环 | "解散分组"案例积累后评估阈值调整 | 低 |
| 豁免清单运行时可配置 | 特征表开放到 options 存储，用户/规则可追加 | 低 |
| 字节缓存配额自适应 | 依据 storage 配额实际余量动态调整 4MB 预算 | 低 |

---

## 验证记录

- 2026-12-22：`node --check background.js / popup.js` 通过；重跑三套核心测试全绿——`test-image-dedup.js` 60/60、`test-incremental-dedup.mjs` 53/53、`test-image-dedup-e2e.mjs` 40/40。
- 2026-12-22：新增 `isStatefulResourceUrl` / `bytesCache` 纯逻辑验证 **18/18 通过**（Discuz seccode 命中、vcode.dev 域名不误伤、词边界拦截、stateful 拒收、单条上限拒收、150 条 LRU 淘汰、定点删除、节流落盘）。
- 2026-12-22：`test-image-dedup-e2e.mjs` 修复两处**预存时序缺陷**（均非业务回归，诊断过程有 dump 证据）：
  1. `waitIncrementalIdle` 在 `resumePending` 的 800ms 延迟启动前误判"队列收敛" → 先确认续跑已启动（出现过任一队列活动）再判收敛；
  2. 第 7 段请求计数断言 `delta === 1` 把"第 1 段自动续跑遗留的 5s 限次重试定时器落点"当成确定值（dump 证实窗口内 2 次请求全为 notfound.jpg）→ 改为语义不变量：窗口内新增请求 ≤2 且全部指向失败候选（成功图零重复下载）。
- 2026-12-22：background.js 热路径调试日志清理后 `grep "检查图片 URL|识别为分片|分片属于|过滤"` 零残留，真实浏览器重载确认长轮询刷屏消失。
- 2026-12-22：文档中全部函数行号经当日 Grep 逐一定位核实；popup.js 行号在三项修复（豁免清单/迁移框架/字节缓存，共 19 处编辑）后以方法名+区域描述为准。
- 本文档全部机制描述均经当日代码 Read/Grep 核实；§4.6、§8-6 的"仍存在的边界"为如实标注，非实现遗漏的掩饰。
