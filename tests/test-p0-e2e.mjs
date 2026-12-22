#!/usr/bin/env node
/**
 * P0 修复 + 播放/下载 端到端验证（真实 Chrome for Testing + 真实扩展）
 *
 * 流程：
 *   1. ffmpeg 生成真实可播放的测试媒体（1s H.264 mp4 + 1s MPEG-TS 分段）
 *   2. 本地 fixture 站点（模拟 xiaohuangniao.me 的客户端渲染：延迟注入 img/video + fetch m3u8）
 *   3. Chrome for Testing 加载本扩展（品牌 Chrome 137+ 已移除 --load-extension）
 *   4. tab1 = fixture 页面：content script 自动捕获（popup 未打开 → 全部进入 pendingMedia）
 *   5. tab2 = popup.html：真实 popup.js
 *   6. 验证补投、播放（readyState/currentTime）、下载落盘（含认证请求头）、截图目视
 *
 * 运行：node test-p0-e2e.mjs
 */
'use strict';

import { spawn, execSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname)); // tests/ 的父级 = 项目根
// Chrome for Testing（Playwright 缓存中的自动化构建）：品牌 Chrome 137+ 已移除
// 命令行加载扩展能力（--load-extension 被静默忽略），CfT 仍支持
const CHROME = '~/Library/Caches/ms-playwright/chromium-1248/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const PORT = 8899;
const URLBASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✅ ' + msg); }
  else { failed++; console.log('  ❌ ' + msg); }
}
function section(name) { console.log('\n━━ ' + name); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================
// 真实测试媒体（ffmpeg 运行时生成）
// ============================================================
const MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-media-'));
function generateRealMedia() {
  execSync(`ffmpeg -y -loglevel error -f lavfi -i "testsrc=duration=1:size=160x120:rate=10" -c:v libx264 -pix_fmt yuv420p -movflags +faststart "${path.join(MEDIA_DIR, 'real.mp4')}"`);
  execSync(`ffmpeg -y -loglevel error -f lavfi -i "testsrc=duration=1:size=160x120:rate=10" -c:v libx264 -pix_fmt yuv420p -f mpegts "${path.join(MEDIA_DIR, 'real.ts')}"`);
  // 图片分类测试：320x240 内容图 / 150x150 GIF 动图 / 1px 小徽章
  execSync(`ffmpeg -y -loglevel error -f lavfi -i "testsrc=duration=0.2:size=320x240:rate=1" -frames:v 1 -q:v 3 "${path.join(MEDIA_DIR, 'real.jpg')}"`);
  execSync(`ffmpeg -y -loglevel error -f lavfi -i "testsrc=duration=0.5:size=150x150:rate=10" -vf "split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse" "${path.join(MEDIA_DIR, 'real.gif')}"`);
  return {
    mp4: fs.readFileSync(path.join(MEDIA_DIR, 'real.mp4')),
    ts: fs.readFileSync(path.join(MEDIA_DIR, 'real.ts')),
    jpg320: fs.readFileSync(path.join(MEDIA_DIR, 'real.jpg')),
    gif150: fs.readFileSync(path.join(MEDIA_DIR, 'real.gif')),
  };
}

// 最小合法 JPEG（1x1）
const JPEG_1PX = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
  'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA' +
  'AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==', 'base64');

function guessMime(p) {
  if (p.endsWith('.jpg') || p.endsWith('.jpeg')) return 'image/jpeg';
  if (p.endsWith('.ico')) return 'image/x-icon';
  if (p.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (p.endsWith('.mp4')) return 'video/mp4';
  if (p.endsWith('.ts')) return 'video/mp2t';
  return 'application/octet-stream';
}

// ============================================================
// Fixture 站点（模拟 Next.js 客户端渲染 + Twitter CDN URL 形状）
// ============================================================
function startFixtureServer(media) {
  // 记录所有请求头（用于验证下载请求携带认证头）
  const requestLog = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const p = new URL(req.url, URLBASE).pathname;
      requestLog.push({ path: p, headers: req.headers, time: Date.now() });
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
      if (p === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>CMC E2E Fixture</title>
<link rel="icon" href="/favicon.ico">
</head>
<body><div id="list"></div>
<script>
document.cookie = 'cmc_test=1; path=/';
setTimeout(() => {
  const list = document.getElementById('list');
  // 内容图(320x240)
  ['/amplify_video_thumb/2030993723589582848/img/iTrITXZM4sumdhxa.jpg',
   '/media/GxYzAbCdEfG?format=jpg&name=large'].forEach(u => {
    const im = document.createElement('img'); im.src = u; im.loading = 'lazy'; list.appendChild(im);
  });
  // 小徽章(1px，URL 无 icon 特征 → 靠尺寸细化归入图标组)
  const badge = document.createElement('img'); badge.src = '/img/badge.png'; list.appendChild(badge);
  // GIF 动图(150x150)
  const gif = document.createElement('img'); gif.src = '/img/sticker.gif'; list.appendChild(gif);
  const v = document.createElement('video');
  v.src = '/ext_tw_video/2030993723589582848/pu/vid/avc1/720x1280/real.mp4?tag=12';
  v.muted = true; v.preload = 'metadata'; list.appendChild(v);
  fetch('/ext_tw_video/2030993723589582848/pu/pl/real.m3u8');
}, 600);
</script></body></html>`);
        return;
      }
      if (p.startsWith('/media/')) {
        // Next.js 风格无扩展名内容图
        res.writeHead(200, { 'Content-Type': 'image/jpeg', ...cors });
        res.end(media.jpg320);
        return;
      }
      if (p.endsWith('.gif')) {
        res.writeHead(200, { 'Content-Type': 'image/gif', ...cors });
        res.end(media.gif150);
        return;
      }
      if (p.endsWith('.m3u8')) {
        res.writeHead(200, { 'Content-Type': guessMime(p), ...cors });
        res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:1.0,\nseg0.ts\n#EXT-X-ENDLIST\n');
        return;
      }
      if (p.endsWith('.ts')) {
        res.writeHead(200, { 'Content-Type': guessMime(p), ...cors });
        res.end(media.ts);
        return;
      }
      if (p.endsWith('.mp4')) {
        res.writeHead(200, { 'Content-Type': guessMime(p), ...cors });
        res.end(media.mp4);
        return;
      }
      if (p.endsWith('.jpg') || p.endsWith('.jpeg')) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', ...cors });
        res.end(media.jpg320);
        return;
      }
      if (p.endsWith('.png') || p.endsWith('.ico')) {
        // 1px 小图（badge.png / favicon.ico）
        res.writeHead(200, { 'Content-Type': p.endsWith('.ico') ? 'image/x-icon' : 'image/png', ...cors });
        res.end(JPEG_1PX);
        return;
      }
      if (p === '/__request_log.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(requestLog));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    server.listen(PORT, '127.0.0.1', () => resolve({ server, requestLog }));
  });
}

// ============================================================
// CDP 轻量客户端
// ============================================================
async function connectWs(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('WS 连接失败: ' + wsUrl)); });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res) => {
    const id = ++seq;
    pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params }));
  });
  return { ws, send };
}

async function evalIn(page, expression, awaitPromise = false) {
  const r = await page.send('Runtime.evaluate', {
    expression, awaitPromise, returnByValue: true,
  });
  if (r.result?.exceptionDetails) {
    throw new Error('evaluate 异常: ' + JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails));
  }
  return r.result?.result?.value;
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(300);
  }
  throw new Error('等待超时: ' + label);
}

// ============================================================
// 主流程
// ============================================================
async function main() {
  const media = generateRealMedia();
  console.log(`✅ ffmpeg 测试媒体已生成 (mp4 ${media.mp4.length}B / ts ${media.ts.length}B)`);
  const { server, requestLog } = await startFixtureServer(media);
  console.log(`✅ fixture 站点已启动: ${URLBASE}`);

  const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-e2e-dl-'));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-e2e-'));
  // 🔥 用 Preferences 预设下载目录（不能用 CDP Browser.setDownloadBehavior —— 它会
  // 忽略 chrome.downloads.download 的 filename/conflictAction 参数，导致按 URL
  // 推导文件名、丢失批量序号前缀，这不是产品行为）
  fs.mkdirSync(path.join(userDataDir, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(userDataDir, 'Default', 'Preferences'), JSON.stringify({
    download: { default_directory: dlDir, prompt_for_download: false },
  }));
  const chromeProc = spawn(CHROME, [
    `--remote-debugging-port=0`,
    `--user-data-dir=${userDataDir}`,
    `--load-extension=${ROOT}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: 'ignore' });

  try {
    let port = null;
    await waitFor(async () => {
      const f = path.join(userDataDir, 'DevToolsActivePort');
      if (fs.existsSync(f)) { port = fs.readFileSync(f, 'utf8').split('\n')[0].trim(); return true; }
      return false;
    }, 15000, 'DevToolsActivePort');
    console.log(`✅ Chrome for Testing 已启动 (CDP 端口 ${port}, 下载目录 ${dlDir})`);

    const browserWs = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl;
    const browser = await connectWs(browserWs);

    // 通过 manifest 版本号识别我们的扩展 SW（组件扩展也注册 SW，不能取第一个）
    const pkgManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
    let extId = null;
    await waitFor(async () => {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      for (const sw of list.filter((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'))) {
        try {
          const page = await connectWs(sw.webSocketDebuggerUrl);
          const mver = await evalIn(page, 'chrome.runtime.getManifest().version');
          if (mver === pkgManifest.version) { extId = new URL(sw.url).host; return true; }
        } catch { /* 下一个 */ }
      }
      return false;
    }, 20000, '扩展 service worker');
    console.log(`✅ 扩展已加载, id=${extId} (v${pkgManifest.version})`);

    // tab1：fixture 页面
    const list1 = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const tab1Info = list1.find((t) => t.type === 'page' && t.url === 'about:blank');
    if (!tab1Info) throw new Error('tab1 未找到');
    const tab1 = await connectWs(tab1Info.webSocketDebuggerUrl);
    await tab1.send('Page.enable');
    await tab1.send('Page.navigate', { url: `${URLBASE}/` });
    await sleep(2500); // hydration 注入 + 捕获（popup 未打开 → 全部暂存 pendingMedia）

    // tab2：真实 popup.html
    const created = await browser.send('Target.createTarget', { url: `chrome-extension://${extId}/popup.html` });
    const targetId2 = created.result.targetId;
    await sleep(500);
    const list2 = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const tab2Info = list2.find((t) => t.id === targetId2);
    if (!tab2Info || !tab2Info.webSocketDebuggerUrl) throw new Error('tab2 未找到');
    const tab2 = await connectWs(tab2Info.webSocketDebuggerUrl);
    await tab2.send('Page.enable');
    await sleep(1000);

    // 激活 fixture tab → popup 的 ping 查询 active tab
    await tab1.send('Page.bringToFront');
    await sleep(300);

    // ============ 复用上一轮的补投验证 ============
    section('E2E-1 popup.js 真实加载与存活检测');
    const fnType = await evalIn(tab2, 'typeof pingContentScriptAndSync');
    assert(fnType === 'function', 'popup.js 在真实 Chrome 中加载成功');
    const pingResult = await evalIn(tab2, `
      new Promise((resolve) => {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
          if (!tabs[0] || !/^https?:/i.test(tabs[0].url || '')) return resolve({ stage: 'skipped' });
          chrome.tabs.sendMessage(tabs[0].id, { action: 'getCaptureStatus' }, (response) => {
            resolve({ stage: 'pinged', alive: !chrome.runtime.lastError && !!response, url: tabs[0].url });
          });
        });
      })
    `, true);
    assert(pingResult.stage === 'pinged' && pingResult.alive === true, `content script 存活检测通过 (${pingResult.url})`);
    const bannerAbsent = await evalIn(tab2, `document.getElementById('refresh-banner') === null`);
    assert(bannerAbsent, 'content script 存活时不显示刷新横幅');

    section('E2E-2 补投协议（popup 关闭期间捕获的资源）');
    await evalIn(tab2, 'pingContentScriptAndSync()');
    await sleep(2000);
    const storage = await evalIn(tab2, 'chrome.storage.local.get(null)', true);
    const imgs = storage.capturedImages || [];
    const vids = storage.capturedVideos || [];
    const auds = storage.capturedAudios || [];
    assert(imgs.length >= 2, `图片落库（实际 ${imgs.length} 张）`);
    assert(vids.length >= 2, `视频落库（实际 ${vids.length} 条）`);
    const mp4Item = vids.find((m) => m.url.includes('real.mp4?tag=12'));
    const m3u8Item = vids.find((m) => m.url.includes('real.m3u8'));
    assert(!!mp4Item, 'mp4 直链（?tag=12）补投成功');
    assert(!!m3u8Item, '🔴 关键：m3u8 出现在视频列表（修复前会被误判为音频）');
    if (m3u8Item) assert(m3u8Item.type === 'application/x-mpegURL', `m3u8 MIME 正确（${m3u8Item.type}）`);
    assert(auds.length === 0, `音频列表为空（实际 ${auds.length} 条）`);

    section('E2E-2b 图片内容分组（图标/头像/动图 与 内容图片 分离 + 尺寸细化）');
    await tab2.send('Page.bringToFront');
    // 🔥 等待尺寸细化完成：缩略图 load → refine → 防抖重分组（动图/GIF 组出现）
    await waitFor(async () => {
      const titles = await evalIn(tab2, `Array.from(document.querySelectorAll('#images-panel .group-title')).map((t) => t.textContent.trim())`, true);
      return titles.some((t) => t.includes('动图/GIF'));
    }, 12000, '尺寸细化重分组');
    const groupTitles = await evalIn(tab2, `Array.from(document.querySelectorAll('#images-panel .group-title')).map((t) => t.textContent.trim())`, true);
    console.log('  🔍 图片分组:', JSON.stringify(groupTitles));
    assert(groupTitles.some((t) => t.includes('图标/Logo')), '存在 图标/Logo 分组');
    assert(groupTitles.some((t) => t.includes('内容图片')), '存在 内容图片 分组');
    assert(groupTitles.some((t) => t.includes('动图/GIF')), '存在 动图/GIF 分组');

    // 🔥 各图片归组断言
    const groupMembership = await evalIn(tab2, `
      (() => {
        const result = {};
        document.querySelectorAll('#images-panel .media-group').forEach((g) => {
          const title = g.querySelector('.group-title').textContent.trim();
          const items = Array.from(g.querySelectorAll('.grid-item')).map((el) => el.textContent.trim());
          if (title.includes('图标')) result.icon = items;
          if (title.includes('内容图片')) result.content = items;
          if (title.includes('动图')) result.gif = items;
        });
        return result;
      })()
    `, true);
    console.log('  🔍 分组成员:', JSON.stringify(groupMembership));
    const hasItem = (list, kw) => (list || []).some((t) => t.includes(kw));
    assert(hasItem(groupMembership.icon, 'favicon'), 'favicon.ico → 图标/Logo（URL 规则）');
    assert(hasItem(groupMembership.icon, 'badge'), '🔴 1px 小徽章 → 图标/Logo（尺寸细化，URL 无 icon 特征）');
    assert(hasItem(groupMembership.gif, 'sticker'), '🔴 sticker.gif → 动图/GIF 独立分组');
    assert(hasItem(groupMembership.content, 'iTrITXZM'), '320x240 内容图 → 内容图片');
    assert(!hasItem(groupMembership.content, 'favicon') && !hasItem(groupMembership.content, 'sticker'), '内容图片组不再混入图标/动图');

    // 🔥 细化结果持久化（classKey 写入 storage）
    // 注意：只有与 URL 基础分类不同的细化才写 classKey（sticker.gif 的 URL 分类
    // 本身就是 gif，无需覆盖）；badge.png 靠尺寸细化 → 必须持久化
    const classKeyCount = await evalIn(tab2, `
      chrome.storage.local.get(['capturedImages']).then((r) =>
        (r.capturedImages || []).filter((i) => i.classKey).map((i) => ({ url: i.url.slice(-24), classKey: i.classKey }))
      )
    `, true);
    console.log('  🔍 持久化的细化分类:', JSON.stringify(classKeyCount));
    assert((classKeyCount || []).some((c) => c.classKey === 'icon' && c.url.includes('badge')),
      `尺寸细化分类已持久化（badge→icon，重开 popup 保持分组；实际 ${(classKeyCount && classKeyCount.length) || 0} 条覆盖记录）`);

    const shotImages = await tab2.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/cmc-popup-images.png', Buffer.from(shotImages.result.data, 'base64'));
    console.log('  📸 popup 图片 Tab 截图已保存: /tmp/cmc-popup-images.png');

    section('E2E-2c 图片列表内原地放大');
    // 🔥 真实点击模拟：elementFromPoint 取缩略图中心的实际顶元素再点击。
    // 修复前顶元素是透明 grid-overlay（拦截点击，用户点图片无反应）；
    // 修复后非悬停时不参与命中，顶元素应是 img 本身
    const clickThumb = (keyword) => `
      (() => {
        const img = Array.from(document.querySelectorAll('#images-panel img.lazy-image'))
          .find((i) => (i.getAttribute('src') || '').includes('${keyword}'));
        if (!img) return 'img-not-found';
        img.scrollIntoView({ block: 'center' });
        const r = img.getBoundingClientRect();
        const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (!topEl) return 'no-top-element';
        const cls = typeof topEl.className === 'string' ? topEl.className : (topEl.className && topEl.className.baseVal) || '';
        if (typeof topEl.click === 'function') { topEl.click(); } else { topEl.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); }
        return topEl.tagName + '.' + cls;
      })()
    `;
    const open1 = await evalIn(tab2, clickThumb('iTrITXZM'), true);
    console.log('  🔍 缩略图中心实际顶元素:', open1);
    assert(open1.startsWith('IMG'), `点击穿透到图片本身（实际顶元素: ${open1}，修复前是拦截点击的 grid-overlay）`);

    // 🔥 悬停微放大规则已随新代码加载（生效指示器）
    const hoverRule = await evalIn(tab2, `
      Array.from(document.styleSheets).some((sheet) => {
        try { return Array.from(sheet.cssRules).some((r) => r.selectorText && r.selectorText.includes(':not(.zoom-open):hover img')); }
        catch (e) { return false; }
      })
    `, true);
    assert(hoverRule === true, '悬停微放大 CSS 规则已生效（用户悬停即可看到反馈）');

    // 🔥 放大态断言：zoom-open + transform scale(2) + contain 完整显示 + 置顶
    await waitFor(async () => {
      const st = await evalIn(tab2, `
        (() => {
          const img = Array.from(document.querySelectorAll('#images-panel img.lazy-image'))
            .find((i) => (i.getAttribute('src') || '').includes('iTrITXZM'));
          const thumb = img.closest('.grid-thumbnail');
          return {
            open: thumb.classList.contains('zoom-open'),
            transform: getComputedStyle(img).transform,
            natural: img.naturalWidth,
          };
        })()
      `, true);
      return st.open && st.transform.startsWith('matrix(2,') && st.natural > 0;
    }, 8000, '图片原地放大');
    const zoomState = await evalIn(tab2, `
      (() => {
        const img = Array.from(document.querySelectorAll('#images-panel img.lazy-image'))
          .find((i) => (i.getAttribute('src') || '').includes('iTrITXZM'));
        return {
          transform: getComputedStyle(img).transform,
          objectFit: getComputedStyle(img).objectFit,
          z: getComputedStyle(img.closest('.grid-item')).zIndex,
        };
      })()
    `, true);
    console.log('  🔍 放大态:', JSON.stringify(zoomState));
    assert(zoomState.objectFit === 'contain', '放大后完整显示（object-fit: contain，不再被 1:1 裁剪）');
    assert(parseInt(zoomState.z) >= 90, `放大图片置顶盖过相邻卡片（grid-item z=${zoomState.z}）`);

    // 截图目视（放大态）
    const shotZoom = await tab2.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/cmc-popup-zoom.png', Buffer.from(shotZoom.result.data, 'base64'));
    console.log('  📸 列表内放大截图已保存: /tmp/cmc-popup-zoom.png');

    // 再点同一张 → 收回
    await evalIn(tab2, clickThumb('iTrITXZM'), true);
    await sleep(350);
    const collapsed = await evalIn(tab2, `
      (() => {
        const img = Array.from(document.querySelectorAll('#images-panel img.lazy-image'))
          .find((i) => (i.getAttribute('src') || '').includes('iTrITXZM'));
        return !img.closest('.grid-thumbnail').classList.contains('zoom-open');
      })()
    `, true);
    assert(collapsed, '再点一次收回放大');

    // 点另一张 → 切换（旧的收回，新的放大）
    await evalIn(tab2, clickThumb('badge'), true);
    await sleep(350);
    const switched = await evalIn(tab2, `
      (() => {
        const imgs = Array.from(document.querySelectorAll('#images-panel img.lazy-image'));
        const first = imgs.find((i) => (i.getAttribute('src') || '').includes('iTrITXZM'));
        const second = imgs.find((i) => (i.getAttribute('src') || '').includes('badge'));
        return {
          firstClosed: !first.closest('.grid-thumbnail').classList.contains('zoom-open'),
          secondOpen: second.closest('.grid-thumbnail').classList.contains('zoom-open'),
        };
      })()
    `, true);
    assert(switched.firstClosed && switched.secondOpen,
      `点另一张切换放大（旧收回=${switched.firstClosed}, 新放大=${switched.secondOpen}）`);

    // ESC → 收回
    await evalIn(tab2, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); void 0`);
    await sleep(200);
    const escCollapsed = await evalIn(tab2, `
      (() => {
        const second = Array.from(document.querySelectorAll('#images-panel img.lazy-image'))
          .find((i) => (i.getAttribute('src') || '').includes('badge'));
        return !second.closest('.grid-thumbnail').classList.contains('zoom-open');
      })()
    `, true);
    assert(escCollapsed, 'ESC 收回放大');

    section('E2E-6 视频卡片真实渲染与播放');
    await tab2.send('Page.bringToFront');
    await sleep(300);
    // 等视频卡片渲染
    await waitFor(async () => {
      const n = await evalIn(tab2, `document.querySelectorAll('video.video-player').length`);
      return n >= 2;
    }, 8000, '视频卡片渲染');
    const cardInfo = await evalIn(tab2, `
      Array.from(document.querySelectorAll('video.video-player')).map(v => ({
        id: v.id,
        isStreaming: v.className.includes('streaming'),
        hasControls: v.controls,
        crossOrigin: v.crossOrigin,
      }))
    `);
    const mp4Card = cardInfo.find((c) => !c.isStreaming);
    const m3u8Card = cardInfo.find((c) => c.isStreaming);
    assert(!!mp4Card && !!m3u8Card, `两类视频卡片都已渲染（mp4=${!!mp4Card}, m3u8=${!!m3u8Card}）`);
    assert(mp4Card && mp4Card.hasControls === true, 'mp4 卡片带原生控制条（controls=true）');
    assert(mp4Card && (mp4Card.crossOrigin === null || mp4Card.crossOrigin === undefined),
      `mp4 卡片不再设置 crossOrigin（修复 CORS 加载失败，实际 ${JSON.stringify(mp4Card && mp4Card.crossOrigin)}）`);

    // 🔥 显式播放覆盖层：每张视频卡都有可点击的 ▶ 播放入口
    const overlayCount = await evalIn(tab2, `document.querySelectorAll('.video-play-overlay').length`);
    assert(overlayCount === 2, `每张视频卡片都有显式播放覆盖层（${overlayCount}/2）`);

    // 🔴 封面懒加载：当前图片 Tab 激活、视频面板 display:none → IntersectionObserver
    // 不触发 → 卡片应保持 idle（零网络请求），可见卡片的封面才不会被抢带宽
    const lazyStates = await evalIn(tab2, `
      Array.from(document.querySelectorAll('video.video-player')).map((v) => v.dataset.loadState)
    `, true);
    assert(lazyStates.length === 2 && lazyStates.every((s) => s === 'idle'),
      `封面懒加载生效：未进入视口时零网络请求（loadState=${JSON.stringify(lazyStates)}）`);

    // 切到视频 Tab → 面板可见 → 懒加载触发
    await evalIn(tab2, `document.querySelector('.tab-button[data-tab="videos"]').click(); void 0`);
    await sleep(500);

    // 播放状态 dump 表达式（含 poster 检查）
    const dumpExpr = `
      Promise.resolve(Array.from(document.querySelectorAll('video.video-player')).map((v) => ({
        isStreaming: v.className.includes('streaming'),
        readyState: v.readyState,
        networkState: v.networkState,
        error: v.error ? v.error.code : null,
        poster: v.poster,
        currentSrc: (v.currentSrc || '').slice(-36),
        hls: !!v._hls,
        paused: v.paused,
        t: v.currentTime,
      })))
    `;

    // 🔥 等待两类视频的首帧就绪（mp4: preload=metadata 原生渲染；m3u8: 首分片 buffered 停在 0 帧）
    await waitFor(async () => {
      const st = await evalIn(tab2, dumpExpr, true);
      const mp4 = st.find((s) => !s.isStreaming);
      const m3u8 = st.find((s) => s.isStreaming);
      return mp4 && mp4.readyState >= 2 && !mp4.error && m3u8 && m3u8.readyState >= 2 && !m3u8.error;
    }, 15000, '视频首帧就绪');
    const coverStates = await evalIn(tab2, dumpExpr, true);
    console.log('  🔍 首帧封面态:', JSON.stringify(coverStates));
    const mp4Cover = coverStates.find((s) => !s.isStreaming);
    const m3u8Cover = coverStates.find((s) => s.isStreaming);
    assert(mp4Cover && mp4Cover.poster === '', 'mp4 不再用 SVG 占位 poster（原生渲染真实首帧）');
    assert(mp4Cover && mp4Cover.readyState >= 2 && !mp4Cover.error, 'mp4 首帧已加载（readyState>=2）');
    assert(m3u8Cover && m3u8Cover.paused === true && m3u8Cover.t === 0,
      `🔴 m3u8 停在首帧作为封面（不再自动播放：paused=${m3u8Cover && m3u8Cover.paused}, t=${m3u8Cover && m3u8Cover.t}）`);
    assert(m3u8Cover && m3u8Cover.hls === true, 'm3u8 已挂载 hls.js（enableWorker:false 在 MV3 CSP 下正常初始化）');

    // 封面态截图（首帧画面 + ▶ 覆盖层）
    await tab2.send('Page.bringToFront');
    await evalIn(tab2, `document.querySelector('.tab-button[data-tab="videos"]').click(); void 0`);
    await sleep(600);
    const shotCover = await tab2.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/cmc-popup-cover.png', Buffer.from(shotCover.result.data, 'base64'));
    console.log('  📸 首帧封面态截图已保存: /tmp/cmc-popup-cover.png');

    // 🔴 通过覆盖层点击驱动播放（真实用户操作路径）：点击 mp4 卡的 ▶
    const overlayClick = await evalIn(tab2, `
      (() => {
        const wrapper = Array.from(document.querySelectorAll('.video-player-wrapper'))
          .find((w) => (w.dataset.url || '').includes('real.mp4'));
        if (!wrapper) return 'wrapper-not-found';
        const overlay = wrapper.querySelector('.video-play-overlay');
        if (!overlay) return 'overlay-not-found';
        overlay.click();
        return 'clicked';
      })()
    `);
    assert(overlayClick === 'clicked', `点击 mp4 卡片播放覆盖层（${overlayClick}）`);
    await sleep(2500);
    const afterMp4 = await evalIn(tab2, dumpExpr, true);
    console.log('  🔍 mp4 点击覆盖层后:', JSON.stringify(afterMp4));
    const mp4Play = afterMp4.find((s) => !s.isStreaming);
    assert(mp4Play && mp4Play.readyState >= 2 && mp4Play.t > 0 && !mp4Play.error,
      `mp4 通过 ▶ 覆盖层点击真实播放（readyState=${mp4Play && mp4Play.readyState}, currentTime=${mp4Play && Math.round(mp4Play.t * 100) / 100}s）`);

    // 🔴 点击 m3u8 卡覆盖层 → 从封面态恢复加载并播放
    const m3u8Click = await evalIn(tab2, `
      (() => {
        const wrapper = Array.from(document.querySelectorAll('.video-player-wrapper'))
          .find((w) => (w.dataset.url || '').includes('real.m3u8'));
        if (!wrapper) return 'wrapper-not-found';
        const overlay = wrapper.querySelector('.video-play-overlay');
        if (!overlay) return 'overlay-not-found';
        overlay.click();
        return 'clicked';
      })()
    `);
    assert(m3u8Click === 'clicked', `点击 m3u8 卡片播放覆盖层（${m3u8Click}）`);
    await sleep(3000);
    const afterM3u8 = await evalIn(tab2, dumpExpr, true);
    console.log('  🔍 m3u8 点击覆盖层后:', JSON.stringify(afterM3u8));
    const m3u8Play = afterM3u8.find((s) => s.isStreaming);
    assert(m3u8Play && m3u8Play.t > 0 && !m3u8Play.error,
      `m3u8 从封面态点击 ▶ 恢复播放成功（currentTime=${m3u8Play && Math.round(m3u8Play.t * 100) / 100}s）`);
    assert(m3u8Play && m3u8Play.readyState >= 2 && !m3u8Play.error, 'm3u8 恢复加载后正常解码（readyState>=2）');
    // 播放开始后覆盖层隐藏（露出原生控制条）
    const overlayHidden = await evalIn(tab2, `
      Array.from(document.querySelectorAll('.video-player-wrapper')).map((w) => ({
        mp4: (w.dataset.url || '').includes('real.mp4'),
        hidden: w.querySelector('.video-play-overlay').classList.contains('hidden'),
      }))
    `, true);
    const mp4OverlayHidden = overlayHidden.find((o) => o.mp4);
    const m3u8OverlayHidden = overlayHidden.find((o) => !o.mp4);
    assert(mp4OverlayHidden && mp4OverlayHidden.hidden === true, 'mp4 播放后覆盖层隐藏（露出原生控制条）');
    assert(m3u8OverlayHidden && m3u8OverlayHidden.hidden === true, 'm3u8 播放后覆盖层隐藏');

    // 截图目视验证（切到视频 Tab）
    await evalIn(tab2, `document.querySelector('.tab-button[data-tab="videos"]').click(); void 0`);
    await sleep(800);
    const shot = await tab2.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/cmc-popup-videos.png', Buffer.from(shot.result.data, 'base64'));
    console.log('  📸 popup 视频 Tab 截图已保存: /tmp/cmc-popup-videos.png');

    // ============ 新增：下载落盘验证 ============
    section('E2E-7 视频下载落盘（含认证请求头）');
    // 在 popup 页 monkey-patch sendMessage 注入 saveAs:false（真实按钮点击走完整链路，但不弹另存为对话框）
    await evalIn(tab2, `
      (() => {
        if (window.__origSendMessage) return 'already';
        window.__origSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = function (msg, cb) {
          if (msg && msg.action === 'downloadFile') msg = { ...msg, saveAs: false };
          return window.__origSendMessage(msg, cb);
        };
        return 'patched';
      })()
    `);
    const mp4Url = mp4Item.url;
    const beforeLog = requestLog.length;
    const clickOk = await evalIn(tab2, `
      (() => {
        const wrapper = Array.from(document.querySelectorAll('.video-player-wrapper'))
          .find((w) => (w.dataset.url || '').includes('real.mp4'));
        if (!wrapper) return 'wrapper-not-found';
        const btn = wrapper.querySelector('.btn-icon.download');
        if (!btn) return 'btn-not-found';
        btn.click();
        return 'clicked';
      })()
    `);
    assert(clickOk === 'clicked', `真实点击 mp4 卡片下载按钮（${clickOk}）`);

    // 等下载完成（包括可能出现的 interrupted 条目，便于诊断降级路径）
    let downloadDone = null;
    await waitFor(async () => {
      downloadDone = await evalIn(tab2, `
        new Promise((resolve) => {
          chrome.downloads.search({}, (items) => {
            const list = (items || []).map((it) => ({ url: it.url.slice(-30), state: it.state, error: it.error || null, id: it.id }));
            resolve({ list, mp4: list.find((it) => it.url.includes('real.mp4')) || null });
          });
        })
      `, true);
      return downloadDone && downloadDone.mp4 && downloadDone.mp4.state === 'complete';
    }, 15000, '下载完成');
    console.log('  🔍 downloads.search 原始数据:', JSON.stringify(downloadDone.list));
    assert(downloadDone.mp4 && downloadDone.mp4.state === 'complete', `chrome.downloads 状态 complete（错误条目: ${JSON.stringify(downloadDone.list.filter((it) => it.error))}）`);

    // 文件确实落盘
    const dlFiles = fs.readdirSync(dlDir).filter((f) => f.endsWith('.mp4'));
    const dlFile = dlFiles.length ? path.join(dlDir, dlFiles[0]) : null;
    assert(!!dlFile && fs.statSync(dlFile).size === media.mp4.length,
      `文件真实落盘（${dlFiles[0] || '无'}，${dlFile ? fs.statSync(dlFile).size : 0}B，期望 ${media.mp4.length}B）`);

    // 下载请求验证（服务端日志核对：点击之后的新请求）
    // 🔥 实测结论：downloads API 的 headers 参数可携带 Cookie，但 Referer/User-Agent
    // 是 Chrome 受保护头会被剥离（sec-fetch-mode: navigate 是下载栈请求的标志）
    const newReqs = requestLog.slice(beforeLog).filter((r) => r.path.includes('real.mp4'));
    console.log('  🔍 点击后的请求头原始数据:', JSON.stringify(newReqs.map((r) => r.headers), null, 0).slice(0, 600));
    assert(newReqs.length > 0, `下载请求到达 fixture 服务器（点击后新增 ${newReqs.length} 个请求）`);
    const dlReq = newReqs[0];
    assert(dlReq && dlReq.headers['sec-fetch-mode'] === 'navigate', '下载请求由浏览器下载栈发起（sec-fetch-mode: navigate）');
    assert(dlReq && (dlReq.headers['cookie'] || '').includes('cmc_test=1'),
      `🔴 下载请求携带认证 Cookie（${(dlReq && dlReq.headers['cookie']) || '无'}）—— 需要登录态的站点可正常下载`);

    section('E2E-7b 批量下载（全部图片，原生下载栈并发 8）');
    // 🔍 探针1：浏览器内 popup.js 是否为最新代码
    const codeProbe = await evalIn(tab2, `({
      hasApi: typeof downloadViaDownloadsApi === 'function' && downloadViaDownloadsApi.toString().includes('filenamePrefix'),
      hasConcurrency: typeof runWithConcurrency === 'function',
      allUsesApi: typeof downloadAll === 'function' && downloadAll.toString().includes('downloadViaDownloadsApi'),
    })`);
    console.log('  🔍 popup 代码探针:', JSON.stringify(codeProbe));
    assert(codeProbe.hasApi && codeProbe.hasConcurrency && codeProbe.allUsesApi, '浏览器内 popup.js 为批量下载新代码');

    // 🔍 探针2：直接调用批量通道（隔离验证前缀链路）
    const probeResp = await evalIn(tab2, `
      downloadViaDownloadsApi({ url: 'http://127.0.0.1:8899/img/badge.png', requestHeaders: {} }, 77)
        .then((r) => JSON.stringify(r))
    `, true);
    console.log('  🔍 探针下载响应:', probeResp);
    await sleep(1500);
    const probeItem = await evalIn(tab2, `
      new Promise((resolve) => chrome.downloads.search({}, (items) => {
        const it = items.filter((x) => x.url.includes('badge.png')).pop();
        resolve(it ? { filename: it.filename.split('/').pop(), state: it.state } : null);
      }))
    `, true);
    console.log('  🔍 探针下载结果文件名:', JSON.stringify(probeItem));
    assert(probeItem && /^077_/.test(probeItem.filename || ''),
      `批量通道序号前缀生效（探针文件名: ${probeItem && probeItem.filename}）`);

    // 基线：当前 downloads 数量
    const dlBefore = await evalIn(tab2, `
      new Promise((resolve) => chrome.downloads.search({}, (items) => resolve(items.length)))
    `, true);
    // 切到图片 Tab，点击"全部下载"（真实按钮路径）
    await evalIn(tab2, `document.querySelector('.tab-button[data-tab="images"]').click(); void 0`);
    await sleep(300);
    await evalIn(tab2, `document.getElementById('download-all-images').click(); void 0`);
    // 等待批量完成（5 张图：记录数够 且 无 in_progress）
    await waitFor(async () => {
      const st = await evalIn(tab2, `
        new Promise((resolve) => chrome.downloads.search({}, (items) => {
          const mine = items.filter((it) => it.url.includes('127.0.0.1:8899'));
          resolve({ delta: mine.length - ${dlBefore}, inprog: mine.filter((it) => it.state === 'in_progress').length });
        }))
      `, true);
      return st.delta >= 5 && st.inprog === 0;
    }, 30000, '批量下载全部完成');
    const batch = await evalIn(tab2, `
      new Promise((resolve) => chrome.downloads.search({}, (items) => {
        const mine = items.filter((it) => it.url.includes('127.0.0.1:8899'));
        resolve({
          total: mine.length,
          complete: mine.filter((it) => it.state === 'complete').length,
          failed: mine.filter((it) => it.state === 'interrupted').length,
          detail: mine.map((it) => ({ state: it.state, filename: it.filename.split('/').pop(), id: it.id })),
        });
      }))
    `, true);
    console.log('  🔍 downloads 明细:', JSON.stringify(batch.detail));
    assert(batch.failed === 0 && batch.complete >= 5,
      `批量下载 5 张图片全部走 downloads API 并完成（total=${batch.total}, complete=${batch.complete}, failed=${batch.failed}）`);
    // 文件落盘 + 序号前缀（001_/002_... 按列表顺序）
    const batchFiles = fs.readdirSync(dlDir).filter((f) => /^\d{3}_/.test(f)).sort();
    assert(batchFiles.length >= 5,
      `批量文件真实落盘且带序号前缀（batch=${batchFiles.length}, dlDir 全部文件=[${fs.readdirSync(dlDir).join(', ')}]）`);
    // 内容校验：小徽章/内容图字节数与 fixture 一致
    const badgeFile = batchFiles.find((f) => f.includes('badge'));
    assert(badgeFile && fs.statSync(path.join(dlDir, badgeFile)).size === JPEG_1PX.length,
      `批量下载内容逐字节一致（${badgeFile}: ${fs.statSync(path.join(dlDir, badgeFile)).size}B）`);
    // 服务端收到全部携带 Cookie 的下载请求（单个 + 批量）
    const cookieDl = requestLog.filter((r) => (r.headers['cookie'] || '').includes('cmc_test=1')).length;
    assert(cookieDl >= 6, `下载请求全部携带认证 Cookie（含单个+批量共 ${cookieDl} 次）`);

    // ============ 回归：重复 sync 无重复 ============
    section('E2E-8 重复 sync 不产生重复数据（ACK 清队列）');
    await evalIn(tab2, 'pingContentScriptAndSync()');
    await sleep(1500);
    const storage2 = await evalIn(tab2, 'chrome.storage.local.get(null)', true);
    assert((storage2.capturedImages || []).length === imgs.length, `图片无重复（${imgs.length} → ${(storage2.capturedImages || []).length}）`);
    assert((storage2.capturedVideos || []).length === vids.length, `视频无重复（${vids.length} → ${(storage2.capturedVideos || []).length}）`);

    section('E2E-9 失联横幅（content script 无响应时）');
    await evalIn(tab2, 'showRefreshBanner()');
    const bannerShown = await evalIn(tab2, `!!document.getElementById('refresh-banner')`);
    assert(bannerShown, '横幅函数正常创建 DOM 提示');

  } finally {
    chromeProc.kill('SIGKILL');
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(dlDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(MEDIA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`E2E 结果: ${passed} 通过, ${failed} 失败`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('E2E 框架异常:', e.message);
  process.exit(2);
});
