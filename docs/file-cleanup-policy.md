# 项目文件清理准则与执行记录

> 目的：防止历史开发文件（一次性分析、修复过程记录、废弃脚本）长期滞留，保持项目目录可维护。
> 本文档 = 清理准则 + 每次清理的审计记录。**每次清理后必须更新 §3 记录表**。

---

## 1. 清理准则（后续维护遵循）

### 1.1 应当及时清理的文件类型

| 类型 | 判据 | 示例（本项目历史案例） |
|---|---|---|
| 历史问题文档 | AI/开发生成的临时问题分析、错误排查、Bug 修复过程、问题复盘；内容已固化到代码注释或正式文档 | CORS 三份修复记录、IMAGE-PREVIEW-FIX、TWITTER_DEBUG_GUIDE、FIX_TEST_GUIDE |
| 阶段性总结 | 布局/功能"更新记录"类文档，描述的界面或行为已被后续迭代演进 | GRID-LAYOUT-UPDATE、UPDATE_LOG |
| 重复技术文档 | 同一问题多份记录，无最新最全的唯一权威版本；或与 CHANGELOG/正式文档重复 | 三份 CORS 文档并存、UPDATE_LOG vs CHANGELOG |
| 一次性验证脚本 | console.log 打印式验证（非断言框架）、修完即弃的修补脚本 | test-twitter-url.js、fix_video_list.py、replace_video_function.py |
| 被取代的工具 | 有明确替代实现且旧版被文档标注废弃 | generate-icons.py（被 render-icons.mjs 取代） |
| 功能已移除的残留 | 源码零引用的配套脚本/测试页/文档 | translator.js 与 8 个翻译文件（翻译 Tab 已移除） |
| 备份残留 | `.bak`/`.backup`/`.old`（git 已提供完整历史，备份无价值） | popup.js.bak、popup.js.backup |

### 1.2 必须保留的文件

- 正式项目文档：README、安装部署说明（docs/INSTALL_GUIDE、tools/install.sh）、功能机制说明（docs/REQUEST_HEADERS_GUIDE、docs/URL_NORMALIZATION_GUIDE、docs/STREAM_*、docs/FFMPEG_NATIVE_HOST）、CHANGELOG、`docs/` 下的技术文档
- 有效测试：断言式自动化测试（`tests/test-*.mjs`/`tests/test-p0-scanning-fixes.js`）及其 fixture 生成逻辑；native_host 内的自测脚本
- 运行依赖：manifest.json、popup.html 引用的全部脚本（lib/ 与 src/ 下）、icons/、native_host/
- 生成工具链：tools/render-icons.mjs（图标唯一生成入口）

### 1.3 判定流程（删除前逐条过）

1. **引用检查**：grep 源码/HTML/文档/构建脚本对该文件的所有引用；仅历史注记（"旧版 X 曾导致 Y"）不算活引用
2. **功能存在性检查**：文档描述的功能是否仍在（如翻译 Tab 移除 → 配套文档全废）
3. **内容覆盖检查**：待删信息是否已被正式文档覆盖；重复时保留最新最全版
4. **一致性检查**：文档间互相矛盾（如"新增 m4s" vs "m4s 已移除"）时，以代码现状为准，旧描述视为过时
5. **不可判定** → 保留并列入待确认清单，绝不猜测性删除

### 1.4 硬性禁令

- ❌ 不因文件名含 test/debug/fix 等关键词直接删（以内容与引用为准）
- ❌ 不删运行代码、manifest、构建脚本、依赖、有效测试、CI 配置
- ❌ 不删存在未提交用户修改的文件（先 git status 确认）
- ❌ 不做顺手重构/重命名/大规模移动目录
- ✅ 删除后必须：残留引用扫描 + 语法校验 + 核心测试回归

---

## 2. 新增文件规范（防止再积累）

1. **分析/排查结论**：写入代码注释（就地）或 `docs/` 对应技术文档；**不新建根目录专题 md**
2. **根目录新增 .md 需过审**：仅允许正式文档（安装/机制说明），且先检查是否可并入既有文档；CHANGELOG 是唯一的变更记录入口
3. **一次性脚本**：验证完即删，不留"以后可能有用"
4. **备份**：依赖 git，不创建 `.bak` 文件
5. **修复完成即固化**：修复说明写进代码注释（含因果），过程文档不留存

---

## 3. 清理执行记录

### 2026-12-22 清理（本次）

工作区状态：干净（无未提交用户修改，全部删除可安全进行）。

**已删除（28 项）**：

| 类别 | 文件 | 原因 |
|---|---|---|
| 翻译功能残留（功能已移除，源码零引用） | translator.js、translation-fixer.js、test-translator.html | 代码零引用 |
| | CONTENT_TRANSLATOR_GUIDE.md、LOCAL_TRANSLATION_GUIDE.md、TRANSLATION_FIX_GUIDE.md、TRANSLATION_FIX_VERIFICATION.md、TRANSLATION_LINE_BREAK_GUIDE.md、TRANSLATION_SPEED_GUIDE.md、TRANSLATOR_GUIDE.md、TRANSLATOR_TEST.md | 描述的功能已不存在 |
| CORS 修复过程记录（修复固化于 handleFetchBlob，机制已由 REQUEST_HEADERS_GUIDE 与 docs/image-capture-deduplication.md §4.5 覆盖） | CORS_FIX_GUIDE.md、CORS-FIX-GUIDE.md、CORS-COMPLETE-FIX.md | 三份同类过程记录，无独立维护价值 |
| 修复/阶段记录（内容固化于代码注释或已被演进取代） | FIX_TEST_GUIDE.md、IMAGE-PREVIEW-FIX.md、TWITTER_DEBUG_GUIDE.md、GRID-LAYOUT-UPDATE.md、UPDATE_LOG.md、test-twitter-images.md | 一次性过程记录；UPDATE_LOG 与 CHANGELOG 重复且含过时描述（宣称新增 m4s，实际已移除） |
| 一次性验证脚本（console 打印式，非断言回归） | test-twitter-url.js、test-url-normalization.js、test-cors-fix.py | 逻辑已有 E2E 覆盖 |
| 一次性修补脚本（产出已合入 popup.js） | fix_video_list.py、replace_video_function.py | 使命已完成 |
| 被取代/废弃工具 | generate-icons.py（icons/README 标注废弃，被 render-icons.mjs 取代）、icons-preview.html（临时预览页，零引用） | — |
| 备份残留与空目录 | popup.js.bak、popup.js.backup（gitignore 已忽略）、out/（空） | git 提供完整历史 |
| 过时项目配置记录 | PROJECT_CONFIG.md | 内容大量引用已删除的翻译功能，为翻译时代历史快照 |

**同步修正的活文档引用**（2 处）：
- `URL_NORMALIZATION_GUIDE.md`：移除对已删 test-url-normalization.js 的运行指引，标注验证结论以 src/content.js 为准
- `icons/README.md`：移除废弃脚本列表行，白边教训改为历史注记保留

**保留待确认（D 类，1 项）**：无（PROJECT_CONFIG 经内容核实后升级为可删项）

**验证结果**：
- 残留引用扫描：零活引用（仅 icons/README 历史教训注记，有意保留）
- 语法：popup.js/background.js/src/* 等 9 个 JS `node --check` 全过
- 回归全绿：`test-image-dedup.js` 60/60、`test-incremental-dedup.mjs` 53/53、`test-image-dedup-e2e.mjs` 40/40（2026-12-22 实测）

**清理后目录结构**：根目录 md 从 28 → 10，全部为正式文档；根目录无一次性脚本。

### 历史记录

（后续清理在此 append，格式：日期 / 删除数 / 类别摘要 / 验证结果）
