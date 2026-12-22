#!/usr/bin/env node
/**
 * P0 修复验证测试
 *
 * 加载真实的 src/content.js 与 background.js，用 mock 的 chrome API
 * 组装出与 Chrome 一致的消息总线：
 *   content --runtime.sendMessage--> background监听器 + popup（先应答者胜出）
 *   background --tabs.sendMessage--> content监听器
 *
 * 验证内容：
 *   P0-1 pendingMedia 补投：popup 关闭期间捕获的资源，popup 打开后补投成功
 *   P0-2 m3u8/mpd Content-Type 归类为 video（含 audio/mpegurl 变体）
 *   P0-3 background 不再劫持 capturedMedia 的 ACK
 *
 * 运行：node test-p0-scanning-fixes.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.dirname(__dirname); // tests/ 的父级 = 项目根
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) {
    passed++;
    console.log('  ✅ ' + msg);
  } else {
    failed++;
    console.log('  ❌ ' + msg);
  }
}
function section(name) {
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('━━ ' + name);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
}

const silentConsole = { log: () => {}, warn: () => {}, error: () => {} };

// ============================================================
// Chrome API Mock（共享一个 state，模拟同一条扩展消息总线）
// ============================================================
function createChromeMock() {
  const state = {
    popupOpen: false,
    popupReceived: [],          // popup 收到的 {type, media}
    contentListeners: [],       // content script 的 onMessage 监听器
    backgroundListeners: [],    // background 的 onMessage 监听器
    backgroundWebRequestListener: null,
    sentToTab: [],              // background → tab 的消息
    tabUrl: 'https://xiaohuangniao.me/tweets',
    downloadCalls: [],          // chrome.downloads.download 调用参数记录
    downloadFailFirst: false,   // 模拟第一次下载失败（走降级）
    cookiesFound: [],           // chrome.cookies.getAll 返回值
  };

  const chrome = {
    runtime: {
      id: 'test-extension-id',
      lastError: null,
      // content → 扩展上下文（background + popup，先应答者胜出）
      sendMessage(message, callback) {
        let settled = false;
        const finish = (response, withError) => {
          if (settled) return;
          settled = true;
          setTimeout(() => {
            if (withError) chrome.runtime.lastError = { message: 'Receiving end does not exist.' };
            callback(response);
            chrome.runtime.lastError = null;
          }, 0);
        };

        // background 侧监听器（同步调用，第一个 sendResponse 胜出）
        let bgResponded = false;
        for (const fn of state.backgroundListeners) {
          const keepOpen = fn(message, { id: 'background' }, (r) => {
            if (!bgResponded) { bgResponded = true; finish(r, false); }
          });
          void keepOpen;
        }

        // popup 侧：仅 popup 打开时接收 capturedMedia 并 ACK
        if (state.popupOpen && message.action === 'capturedMedia') {
          state.popupReceived.push({ type: message.type, media: message.media });
          finish({ ack: true }, false);
          return;
        }

        // 无人应答 → lastError（与 Chrome 行为一致）
        setTimeout(() => finish(undefined, true), 50);
      },
      onMessage: {
        // 注册目标在 loadContentScript / loadBackgroundScript 中按上下文切换
        addListener() {},
      },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      connectNative: () => { throw new Error('connectNative 不应在此测试中被调用'); },
    },
    tabs: {
      get(tabId, cb) { cb({ id: tabId, url: state.tabUrl }); },
      // background → content（MV3 Promise 风格）
      sendMessage(tabId, message) {
        state.sentToTab.push(message);
        return new Promise((resolve) => {
          let responded = false;
          const sendResponse = (r) => { if (!responded) { responded = true; resolve(r); } };
          for (const fn of state.contentListeners) {
            fn(message, { tab: { id: tabId } }, sendResponse);
          }
          if (!responded) resolve(undefined);
        });
      },
      query: (q, cb) => cb([{ id: 1, url: state.tabUrl }]),
    },
    webRequest: {
      onHeadersReceived: {
        addListener(fn) { state.backgroundWebRequestListener = fn; },
      },
    },
    cookies: {
      // MV3 中 chrome.cookies.getAll 返回 Promise
      getAll: (q) => Promise.resolve(state.cookiesFound.slice()),
    },
    downloads: {
      download(opts, cb) {
        state.downloadCalls.push(opts);
        const fail = state.downloadFailFirst && state.downloadCalls.length === 1;
        // 🔥 按 Chrome 真实语义模拟：每个回调拥有独立的 lastError 作用域，
        // 嵌套同步调用链中必须保存/恢复，否则上一层的 lastError 会泄漏到下一层
        const prev = chrome.runtime.lastError;
        if (fail) {
          chrome.runtime.lastError = { message: '模拟失败' };
          cb();
        } else {
          chrome.runtime.lastError = null;
          cb(state.downloadCalls.length);
        }
        chrome.runtime.lastError = prev;
      },
    },
  };
  return { chrome, state };
}

// ============================================================
// 加载真实源码
// ============================================================
function loadContentScript(chrome, state, domFixtures) {
  // content script 上下文：onMessage 注册进 contentListeners
  chrome.runtime.onMessage = { addListener: (fn) => state.contentListeners.push(fn) };
  const sandbox = {
    chrome,
    console: silentConsole,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    navigator: { userAgent: 'TestAgent/1.0' },
    window: {
      location: { href: domFixtures.pageUrl, protocol: 'https:' },
      PerformanceObserver: class { observe() {} },
      getComputedStyle: () => ({ backgroundImage: 'none' }),
      fetch: async () => ({ headers: { get: () => null } }),
    },
    document: {
      readyState: 'complete',
      addEventListener: () => {},
      documentElement: {},
      querySelectorAll: (sel) => {
        if (sel === 'img') return domFixtures.imgs.slice();
        return [];
      },
    },
    performance: { getEntriesByType: () => [] },
    PerformanceObserver: class { observe() {} },
    MutationObserver: class { constructor() {} observe() {} disconnect() {} },
    XMLHttpRequest: function XMLHttpRequest() {},
    fetch: async () => ({ headers: { get: () => null } }),
  };
  // window 自引用（content.js 中 window.xxx 与裸标识符混用）
  sandbox.window.chrome = chrome;
  sandbox.window.setTimeout = setTimeout;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/content.js'), 'utf8'), ctx, { filename: 'src/content.js' });
}

function loadBackgroundScript(chrome, state) {
  // background 上下文：onMessage 注册进 backgroundListeners
  chrome.runtime.onMessage = { addListener: (fn) => state.backgroundListeners.push(fn) };
  const sandbox = {
    chrome,
    console: silentConsole,
    URL,
    URLSearchParams,
    setTimeout,
    fetch: async () => { throw new Error('fetch 不应在此测试中被调用'); },
    FileReader: function FileReader() {},
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8'), ctx, { filename: 'background.js' });
}

// 向 content script 派发消息（模拟 popup/background → tab）
function sendToContent(state, message) {
  return new Promise((resolve) => {
    let responded = false;
    const sendResponse = (r) => { if (!responded) { responded = true; resolve(r); } };
    for (const fn of state.contentListeners) {
      fn(message, { tab: { id: 1 } }, sendResponse);
    }
    setTimeout(() => { if (!responded) resolve(undefined); }, 100);
  });
}

// ============================================================
// 测试夹具：xiaohuangniao.me 实测的媒体 URL 形状
// ============================================================
const FIXTURE = {
  pageUrl: 'https://xiaohuangniao.me/tweets',
  imgs: [
    { src: 'https://pbs.twimg.com/amplify_video_thumb/2030993723589582848/img/iTrITXZM4sumdhxa.jpg', currentSrc: '', srcset: '' },
    { src: 'https://pbs.twimg.com/profile_banners/1515363792804204549/1688133441', currentSrc: '', srcset: '' }, // 无扩展名
    { src: 'https://pbs.twimg.com/media/GxYzAbCdEfG?format=jpg&name=large', currentSrc: '', srcset: '' },
  ],
  mp4: 'https://video.twimg.com/ext_tw_video/2030993723589582848/pu/vid/avc1/720x1280/2030993723589582848.mp4?tag=12',
  m3u8: 'https://video.twimg.com/ext_tw_video/2030993723589582848/pu/pl/2030993723589582848.m3u8',
};

async function main() {
  const { chrome, state } = createChromeMock();
  loadContentScript(chrome, state, { pageUrl: FIXTURE.pageUrl, imgs: FIXTURE.imgs });
  loadBackgroundScript(chrome, state);
  await sleep(300); // 让 content.js 自动捕获（DOM 3 张图）与消息时序稳定

  // ============================================================
  section('P0-1 场景A：先浏览后开 popup —— popup 关闭期间捕获的资源补投成功');
  assert(state.popupReceived.length === 0, `popup 关闭期间不丢失也不虚报（收到 ${state.popupReceived.length} 条，应暂存于补投队列）`);

  // 模拟 popup 打开：ACK 生效 + 请求补投
  state.popupOpen = true;
  const syncResp1 = await sendToContent(state, { action: 'syncRequest' });
  await sleep(200);
  assert(syncResp1 && syncResp1.count === 3, `syncRequest 返回补投数量 3（实际 ${syncResp1 && syncResp1.count}）`);
  assert(state.popupReceived.length === 3, `popup 收到全部 3 张图（实际 ${state.popupReceived.length}）`);
  const receivedUrls = state.popupReceived.map((r) => r.media.url);
  for (const img of FIXTURE.imgs) {
    assert(receivedUrls.includes(img.src), `补投包含: ${img.src.slice(-46)}`);
  }
  assert(state.popupReceived.every((r) => r.type === 'image'), '全部以 image 类型投递');

  // 再次 sync 不应重复投递（ACK 已清队列）
  const syncResp2 = await sendToContent(state, { action: 'syncRequest' });
  await sleep(200);
  assert(syncResp2 && syncResp2.count === 0, `第二次 syncRequest 补投数量为 0（ACK 清队列生效，实际 ${syncResp2 && syncResp2.count}）`);
  assert(state.popupReceived.length === 3, 'popup 无重复投递');

  // ============================================================
  section('P0-1 场景B：popup 打开时实时捕获照常推送（push 路径回归）');
  const before = state.popupReceived.length;
  await chrome.tabs.sendMessage(1, {
    action: 'mediaResourceDetected',
    url: FIXTURE.mp4,
    type: 'video',
    contentType: 'video/mp4',
    pageInfo: { referer: FIXTURE.pageUrl, tabId: 1 },
  });
  await sleep(200);
  assert(state.popupReceived.length === before + 1, 'popup 打开时新捕获立即推送');
  const videoItem = state.popupReceived[state.popupReceived.length - 1];
  assert(videoItem.type === 'video' && videoItem.media.url === FIXTURE.mp4, '视频 URL 原样投递（含 ?tag= 参数）');

  // 去重回归：同一 URL 再次推送不重复
  await chrome.tabs.sendMessage(1, {
    action: 'mediaResourceDetected',
    url: FIXTURE.mp4,
    type: 'video',
    contentType: 'video/mp4',
    pageInfo: { referer: FIXTURE.pageUrl, tabId: 1 },
  });
  await sleep(200);
  assert(state.popupReceived.length === before + 1, '重复 URL 不重复投递');

  // ============================================================
  section('P0-1 场景C：popup 不可达 → 投递失败重新入队 → 恢复后补投');
  state.popupOpen = false;
  await chrome.tabs.sendMessage(1, {
    action: 'mediaResourceDetected',
    url: FIXTURE.m3u8,
    type: 'video',
    contentType: 'application/vnd.apple.mpegurl',
    pageInfo: { referer: FIXTURE.pageUrl, tabId: 1 },
  });
  await sleep(200);
  assert(state.popupReceived.length === before + 1, 'popup 关闭时不投递（暂存）');

  // 模拟 popup 已发出 syncRequest 但在 ACK 前不可达（中途关闭/崩溃）
  const syncResp3 = await sendToContent(state, { action: 'syncRequest' });
  assert(syncResp3 && syncResp3.count === 1, `m3u8 进入补投（实际 ${syncResp3 && syncResp3.count}）`);
  await sleep(250); // 等失败的投递回调完成重新入队
  assert(state.popupReceived.length === before + 1, 'popup 不可达时补投未送达');

  // popup 恢复：重新入队的资源再次补投
  state.popupOpen = true;
  const syncResp4 = await sendToContent(state, { action: 'syncRequest' });
  await sleep(250);
  assert(syncResp4 && syncResp4.count === 1, `投递失败后重新入队，再次补投（实际 ${syncResp4 && syncResp4.count}）`);
  assert(state.popupReceived.length === before + 2, 'm3u8 最终送达 popup');

  // ============================================================
  section('P0-2 m3u8 被归类为 video（经真实 background 分类链路）');
  const m3u8Item = state.popupReceived[state.popupReceived.length - 1];
  assert(m3u8Item.type === 'video', `m3u8 投递类型为 video（实际 ${m3u8Item.type}）`);
  assert(m3u8Item.media.type === 'application/x-mpegURL', `m3u8 MIME 保留 HLS 类型（实际 ${m3u8Item.media.type}）`);

  // ============================================================
  section('P0-2 background Content-Type 分类单元测试');
  async function classify(url, contentType) {
    const details = {
      url,
      tabId: 1,
      responseHeaders: contentType ? [{ name: 'Content-Type', value: contentType }] : [],
    };
    state.backgroundWebRequestListener(details);
    await sleep(60);
    return state.sentToTab.map((m) => m.type);
  }
  // 注意：每个用例用不同 URL —— 同名 m3u8 会被 background 的变体去重正确过滤
  state.sentToTab.length = 0;
  assert((await classify('https://cdn.example.com/a.m3u8', 'application/vnd.apple.mpegurl'))[0] === 'video', 'application/vnd.apple.mpegurl → video');
  state.sentToTab.length = 0;
  assert((await classify('https://cdn.example.com/b.m3u8', 'audio/mpegurl'))[0] === 'video', 'audio/mpegurl（服务器变体）→ video，不再误判为 audio');
  state.sentToTab.length = 0;
  assert((await classify('https://cdn.example.com/c.m3u8', 'application/x-mpegURL'))[0] === 'video', 'application/x-mpegURL → video');
  state.sentToTab.length = 0;
  assert((await classify('https://cdn.example.com/a.mpd', 'application/dash+xml'))[0] === 'video', 'application/dash+xml → video');
  state.sentToTab.length = 0;
  assert((await classify('https://cdn.example.com/a.mp3', 'audio/mpeg'))[0] === 'audio', 'audio/mpeg → audio（正常音频不受影响）');
  state.sentToTab.length = 0;
  assert((await classify('https://cdn.example.com/a.jpg', 'image/jpeg'))[0] === 'image', 'image/jpeg → image');
  state.sentToTab.length = 0;
  assert((await classify('https://cdn.example.com/a.mp4?tag=12', 'video/mp4'))[0] === 'video', 'video/mp4 → video');

  // 分片过滤回归
  state.sentToTab.length = 0;
  const tsTypes = await classify('https://cdn.example.com/seg001.ts', 'video/mp2t');
  assert(tsTypes.length === 0, '.ts 分片仍被过滤（不投递）');

  // m3u8 视频/音频变体去重回归
  state.sentToTab.length = 0;
  await classify('https://cdn.example.com/stream.m3u8', 'application/x-mpegURL');
  const first = state.sentToTab.length;
  await classify('https://cdn.example.com/stream_audio.m3u8', 'application/x-mpegURL');
  assert(first === 1 && state.sentToTab.length === 1, 'm3u8 视频变体去重仍生效（_audio 变体被过滤）');

  // ============================================================
  section('P0-3 background 不劫持 capturedMedia 的 ACK');
  {
    let spyCalled = false;
    const spy = () => { spyCalled = true; };
    const msg = { action: 'capturedMedia', type: 'image', media: { url: 'https://x/y.jpg' } };
    for (const fn of state.backgroundListeners) fn(msg, { id: 'background' }, spy);
    assert(!spyCalled, 'background 对 capturedMedia 不应答（popup 的 ACK 不被抢占）');
  }

  // ============================================================
  section('下载链路：downloads API 原生 headers（不依赖 SW 缺失的 createObjectURL）');
  {
    // 用例1：saveAs:false + 认证头 + Cookie → 原始 URL 直接下载（非 blob:），headers 原样携带
    state.downloadCalls.length = 0;
    state.downloadFailFirst = false;
    state.cookiesFound = [{ name: 'sid', value: 'abc123' }];
    const resp1 = await new Promise((resolve) => {
      let done = false;
      const sendResponse = (r) => { if (!done) { done = true; resolve(r); } };
      for (const fn of state.backgroundListeners) {
        fn({
          action: 'downloadFile',
          url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/720x1280/real.mp4?tag=12',
          requestHeaders: { referer: 'https://xiaohuangniao.me/tweets', userAgent: 'UA-TEST/1.0' },
          saveAs: false,
        }, { id: 'background' }, sendResponse);
      }
      setTimeout(() => { if (!done) resolve(undefined); }, 200);
    });
    await sleep(150);
    assert(resp1 && resp1.success === true, `downloadFile 返回成功（实际 ${JSON.stringify(resp1 && resp1.success)}）`);
    assert(state.downloadCalls.length >= 1, `downloads.download 被调用（${state.downloadCalls.length} 次）`);
    const firstCall = state.downloadCalls[0];
    assert(firstCall && firstCall.url === 'https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/720x1280/real.mp4?tag=12',
      '下载 URL 为原始 URL（不再尝试 blob: objectURL）');
    const hdrs = (firstCall && firstCall.headers) || [];
    assert(hdrs.some((h) => h.name === 'Referer' && h.value === 'https://xiaohuangniao.me/tweets'), 'headers 携带 Referer');
    assert(hdrs.some((h) => h.name === 'User-Agent' && h.value === 'UA-TEST/1.0'), 'headers 携带 User-Agent');
    assert(hdrs.some((h) => h.name === 'Cookie' && h.value.includes('sid=abc123')), 'headers 携带 Cookie（含 cookies API 结果）');
    assert(firstCall.saveAs === false, 'saveAs 透传（false）');
    assert(firstCall.filename === 'real.mp4', `文件名取自 URL 路径（${firstCall && firstCall.filename}）`);

    // 用例2：默认 saveAs（未传）→ true（保持交互式另存为的产品行为）
    state.downloadCalls.length = 0;
    state.cookiesFound = [];
    await new Promise((resolve) => {
      let done = false;
      const sendResponse = (r) => { if (!done) { done = true; resolve(r); } };
      for (const fn of state.backgroundListeners) {
        fn({ action: 'downloadFile', url: 'https://cdn.example.com/a.jpg', requestHeaders: {} }, { id: 'background' }, sendResponse);
      }
      setTimeout(() => { if (!done) resolve(undefined); }, 200);
    });
    await sleep(150);
    assert(state.downloadCalls[0] && state.downloadCalls[0].saveAs === true, '未传 saveAs 时默认 true');
    assert((state.downloadCalls[0].headers || []).length === 0, '无认证信息时 headers 为空（不发送空头）');

    // 用例3：带头下载失败 → 降级重试（不带 headers）→ 成功并带 note
    state.downloadCalls.length = 0;
    state.downloadFailFirst = true;
    const resp3 = await new Promise((resolve) => {
      let done = false;
      const sendResponse = (r) => { if (!done) { done = true; resolve(r); } };
      for (const fn of state.backgroundListeners) {
        fn({ action: 'downloadFile', url: 'https://cdn.example.com/b.mp4', requestHeaders: { referer: 'https://x.example/' } }, { id: 'background' }, sendResponse);
      }
      setTimeout(() => { if (!done) resolve(undefined); }, 200);
    });
    await sleep(150);
    state.downloadFailFirst = false;
    assert(resp3 && resp3.success === true && resp3.note && resp3.note.includes('降级'),
      '带头失败后自动降级重试成功（实际 ' + JSON.stringify(resp3) + '）');
    assert(state.downloadCalls.length === 2 && !state.downloadCalls[1].headers, '降级调用不带 headers');
  }

  // ============================================================
  section('图片内容分类：图标/头像 与 内容图片 分离');
  {
    const sandbox = { window: {}, console: silentConsole };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/image-classifier.js'), 'utf8'), sandbox, { filename: 'src/image-classifier.js' });
    const classify = sandbox.window.imageClassifier.classifyImage;

    // 图标/Logo
    assert(classify('https://xiaohuangniao.me/favicon.ico').key === 'icon', 'favicon.ico → 图标');
    assert(classify('https://xiaohuangniao.me/favicon-32x32.png').key === 'icon', 'favicon-32x32.png → 图标');
    assert(classify('https://xiaohuangniao.me/apple-touch-icon-precomposed.png').key === 'icon', 'apple-touch-icon → 图标');
    assert(classify('https://xiaohuangniao.me/img/logo.png').key === 'icon', 'logo.png → 图标');
    assert(classify('https://cdn.example.com/icons/search.svg').key === 'icon', '/icons/ 路径 → 图标');
    assert(classify('https://cdn.example.com/img/home-icon.svg').key === 'icon', 'home-icon.svg → 图标');

    // 头像/封面（优先于图标规则）
    assert(classify('https://pbs.twimg.com/profile_images/12345/abc_normal.jpg').key === 'avatar', 'Twitter profile_images → 头像');
    assert(classify('https://pbs.twimg.com/profile_banners/1515363792804204549/1688133441').key === 'avatar', 'Twitter profile_banners → 头像/封面');
    assert(classify('https://site.com/img/avatar_01.png').key === 'avatar', 'avatar 路径 → 头像');
    assert(classify('https://site.com/userpic/u1.jpg').key === 'avatar', 'userpic → 头像');

    // 内容图片
    assert(classify('https://pbs.twimg.com/amplify_video_thumb/2030993723589582848/img/iTrITXZM4sumdhxa.jpg').key === 'content', 'twimg 内容图 → 内容图片');
    assert(classify('https://pbs.twimg.com/media/GxYzAbCdEfG?format=jpg&name=large').key === 'content', 'media 大图 → 内容图片');
    assert(classify('https://site.com/photos/sunset.jpg').key === 'content', '普通照片 → 内容图片');

    // 🔥 GIF 独立分组（URL 判定，加载前即可分类）
    assert(classify('https://pbs.twimg.com/media/abc.gif').key === 'gif', '.gif → 动图/GIF');
    assert(classify('https://site.com/img/anim.GIF?w=100').key === 'gif', '.GIF 大写带参数 → 动图/GIF');
    assert(classify('https://site.com/img/gallery.gifx').key === 'content', '.gifx 不是 gif');

    // 🔥 尺寸细化：URL 无特征的小图归入图标组
    assert(classify('https://site.com/img/badge.png', { w: 24, h: 24 }).key === 'icon', '24px 小徽章 → 图标');
    assert(classify('https://site.com/img/divider.jpg', { w: 64, h: 8 }).key === 'icon', '64x8 分隔线 → 图标');
    assert(classify('https://site.com/photos/sunset.jpg', { w: 320, h: 240 }).key === 'content', '320px 正常内容图不受影响');
    assert(classify('https://site.com/photos/sunset.jpg', { w: 65, h: 65 }).key === 'content', '65px 仍算内容图（阈值 64）');

    // 🔥 尺寸细化与 URL 规则的优先级
    assert(classify('https://site.com/favicon.ico', { w: 256, h: 256 }).key === 'icon', 'favicon 256px 仍是图标（URL 规则优先）');
    assert(classify('https://pbs.twimg.com/profile_images/1/a.jpg', { w: 400, h: 400 }).key === 'avatar', '头像 400px 仍是头像（URL 规则优先）');
    assert(classify('https://site.com/img/loading.gif', { w: 16, h: 16 }).key === 'icon', '16px loading.gif → 图标（小尺寸优先于 gif）');
    assert(classify('https://site.com/img/sticker.gif', { w: 150, h: 150 }).key === 'gif', '150px sticker.gif → 动图');

    // labelFor
    assert(classify('https://x/a.gif').label === '🎞️ 动图/GIF', 'gif 分组标签正确');
  }

  // ============================================================
  section('静态契约检查');
  const popupSrc = fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8');
  const contentSrc = fs.readFileSync(path.join(ROOT, 'src/content.js'), 'utf8');
  const bgSrc = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'popup.css'), 'utf8');
  assert(popupSrc.includes("sendResponse({ ack: true })"), 'popup.js 对 capturedMedia 回 ACK');
  assert(popupSrc.includes("action: 'syncRequest'"), 'popup.js 打开时发送 syncRequest 补投请求');
  assert(popupSrc.includes('showRefreshBanner'), 'popup.js 包含失联提示横幅');
  assert(contentSrc.includes("message.action === 'syncRequest'"), 'content.js 处理 syncRequest');
  assert(contentSrc.includes('pendingMedia'), 'content.js 维护补投队列');
  assert(bgSrc.includes("message.action === 'capturedMedia'"), 'background.js 跳过 capturedMedia 应答');

  // 首帧封面
  assert(!popupSrc.includes('videoElement.poster = "data:image/svg'), '视频卡片不再用 SVG 占位 poster（原生渲染首帧）');
  assert(popupSrc.includes("preload = 'metadata'"), 'mp4 使用 preload=metadata（够首帧即可，不整片下载）');
  assert(popupSrc.includes('autoStartLoad: false'), 'hls.js autoStartLoad:false（不自动播放整个流）');
  assert(popupSrc.includes('FRAG_BUFFERED'), 'hls.js 首分片缓冲后停在首帧');
  assert(popupSrc.includes('_userRequestedPlay'), '用户点击 ▶ 后不再自动暂停回封面态');

  // 封面懒加载提速
  assert(popupSrc.includes("rootMargin: '200px 0px'"), '封面懒加载：进入视口 ±200px 才发起网络请求');
  assert(popupSrc.includes("loadState = 'idle'"), '视频卡片创建时零网络请求（loadState=idle）');
  assert(popupSrc.includes('startFragPrefetch: true'), 'hls.js manifest 解析期间预取首分片（省一个串行往返）');

  // 批量下载提速
  assert(popupSrc.includes('function runWithConcurrency'), '批量下载并发执行器（不再串行等待）');
  assert(popupSrc.includes('function downloadViaDownloadsApi'), '批量走原生下载栈通道（与单下载同源）');
  assert(popupSrc.includes('saveAs: false'), '批量下载不弹另存为对话框');
  assert(popupSrc.includes('filenamePrefix'), '批量文件带序号前缀（下载目录按列表顺序排列）');
  assert(!popupSrc.includes('async function fetchViaBackground'), '已移除 base64→Blob 串行慢通道死代码');
  assert(bgSrc.includes("conflictAction: 'uniquify'"), '下载防重名覆盖（uniquify）');
  assert(bgSrc.includes('filenamePrefix'), 'background 支持序号前缀');

  // 图片列表内原地放大
  assert(popupSrc.includes('function toggleImageZoom'), '图片：点击缩略图在列表内原地放大');
  assert(popupSrc.includes('function collapseImageZoom'), '图片：再点/ESC/点击列表外收回');
  assert(!popupSrc.includes('openImageLightbox'), '灯箱浮层已移除（用户要求列表内放大而非新开页面）');
  assert(!htmlSrc.includes('imageLightbox'), 'popup.html 无灯箱 DOM');
  assert(popupSrc.includes("action: 'fetchBlob'"), '预览加载兜底走 background fetchBlob（防盗链站可看）');

  // 🔥 CSP 合规 + 点击穿透（真实点击有效性）
  assert(!htmlSrc.includes('onclick='), 'popup.html 无内联事件处理器（MV3 CSP 会拦截）');
  assert(htmlSrc.includes('id="videoModalOverlay"') && popupSrc.includes("getElementById('videoModalOverlay')"), '视频模态框关闭改为 JS 绑定');
  const overlayBlock = cssSrc.substring(cssSrc.indexOf('.grid-overlay {'), cssSrc.indexOf('.grid-item:hover .grid-overlay'));
  assert(overlayBlock.includes('pointer-events: none') && overlayBlock.includes('visibility: hidden'),
    '透明 grid-overlay 非悬停时不参与点击命中（修复点击图片无反应）');
  assert(cssSrc.includes('.grid-item:hover .grid-overlay'), '悬停时操作按钮恢复显示与可点击');
  assert(cssSrc.includes('.grid-thumbnail.zoom-open'), '放大态样式（contain 完整显示 + 置顶 + 阴影）');
  assert(cssSrc.includes('.grid-item.zoom-host'), '放大图片所在卡片置顶（盖过相邻卡片）');
  assert(cssSrc.includes('.grid-thumbnail:not(.zoom-open):hover img.lazy-image'), '悬停微放大反馈（新代码生效指示器）');

  // ============================================================
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`测试结果: ${passed} 通过, ${failed} 失败`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('测试框架异常:', e);
  process.exit(2);
});
