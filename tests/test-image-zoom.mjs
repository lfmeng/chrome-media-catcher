#!/usr/bin/env node
/**
 * 图片点击放大（列表内原地缩放）端到端验证
 *
 * 验证目标：
 *   1. updateImagesList 不再因缺失 select-all-images / selected-count 抛 TypeError
 *      （该 TypeError 曾导致图片点击放大、占位符"点击加载"绑定全部失效）
 *   2. 点击图片 → .grid-thumbnail.zoom-open + .grid-item.zoom-host 生效
 *   3. 再次点击 → 放大收回
 *   4. hover 状态下 overlay 空隙穿透（elementFromPoint 命中 img 而非 overlay）
 *   5. 全选工具条工作（勾选后 selected-count 更新）
 *
 * 运行：node test-image-zoom.mjs
 */
'use strict';

import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url))); // tests/ 的父级 = 项目根
const CHROME = '~/Library/Caches/ms-playwright/chromium-1248/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const PORT = 8897;
const URLBASE = `http://127.0.0.1:${PORT}`;

let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✅ ' + msg); }
  else { failed++; console.log('  ❌ ' + msg); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 1x1 红色 PNG
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

// ============================================================
// fixture 服务器：popup.html + 测试图片
// ============================================================
function startServer() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const p = new URL(req.url, URLBASE).pathname;
      if (p === '/pixel.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(PNG_1PX);
      }
      if (p === '/broken.png') { // 404 → 触发占位符路径
        res.writeHead(404); return res.end('nope');
      }
      // 项目根静态服务：popup.js/css、hls.min.js、stream-group-helper.js 等
      const file = path.join(ROOT, p);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200);
        return res.end(fs.readFileSync(file));
      }
      res.writeHead(404); res.end('not found');
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

// ============================================================
// popup.js 所需 chrome API 的最小 mock
// ============================================================
const MOCK_CAPTURED = [
  { url: `${URLBASE}/pixel.png`, type: 'image', size: '1x1', originalIndex: 0, requestHeaders: {} },
  { url: `${URLBASE}/broken.png`, type: 'image', size: '未知', originalIndex: 1, requestHeaders: {} }, // 404 → 占位符
];

function mockChromeScript() {
  const captured = JSON.stringify(MOCK_CAPTURED);
  return `
    window.__chromeErrors = [];
    // ⚠️ 变量名不能叫 capturedImages：addScriptToEvaluateOnNewDocument 与页面脚本
    //    共享全局词法作用域，会与 popup.js 的 let capturedImages 冲突 → SyntaxError
    const __mockCaptured = ${captured};
    window.chrome = {
      runtime: {
        get lastError() { return undefined; },
        sendMessage(msg, cb) { if (cb) setTimeout(() => cb({ isCapturingImages: false }), 0); },
        onMessage: { addListener() {} },
      },
      tabs: {
        query(q, cb) { setTimeout(() => cb([{ id: 1, url: 'https://example.com/' }]), 0); },
        sendMessage(tabId, msg, cb) {
          if (cb) setTimeout(() => cb(undefined), 0); // lastError 路径 → 不误报横幅逻辑走查
        },
        create() {},
      },
      storage: {
        local: {
          get(keys, cb) { setTimeout(() => cb({ capturedImages: __mockCaptured }), 0); },
          set(obj, cb) { if (cb) cb(); },
        },
      },
      downloads: { download(opts, cb) { if (cb) setTimeout(() => cb(1), 0); } },
    };
    window.addEventListener('error', e => window.__chromeErrors.push(String(e.message)));
    window.addEventListener('unhandledrejection', e => window.__chromeErrors.push('rejection: ' + e.reason));
  `;
}

// ============================================================
// 通过 CDP 控制 headless Chrome
// ============================================================
async function getWsAndLaunch() {
  const proc = spawn(CHROME, [
    '--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--window-size=480,800',
    `--remote-debugging-port=9223`, 'about:blank',
  ], { stdio: 'ignore' });
  // 等 DevTools 端口就绪
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch('http://127.0.0.1:9223/json/version');
      if (res.ok) return proc;
    } catch {}
    await sleep(200);
  }
  throw new Error('Chrome DevTools 端口未就绪');
}

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.listeners = []; }
  static async connect() {
    const res = await fetch('http://127.0.0.1:9223/json/list');
    const targets = await res.json();
    const page = targets.find(t => t.type === 'page');
    const ws = new WebSocket(page.webSocketDebuggerUrl); // Node 24 原生 WebSocket
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const cdp = new Cdp(ws);
    ws.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && cdp.pending.has(msg.id)) {
        const { resolve, reject } = cdp.pending.get(msg.id);
        cdp.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method) {
        cdp.listeners.forEach(fn => fn(msg));
      }
    };
    return cdp;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

async function main() {
  const server = await startServer();
  const chrome = await getWsAndLaunch();
  try {
    const cdp = await Cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    // 页面文档创建前注入 chrome mock
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: mockChromeScript() });
    await cdp.send('Page.navigate', { url: `${URLBASE}/popup.html` });
    await sleep(1500);

    const evalJs = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
      if (r.exceptionDetails) throw new Error('页面内执行出错: ' + JSON.stringify(r.exceptionDetails.exception));
      return r.result.value;
    };

    console.log('\n━━ 1. 初始化完整性（TypeError 回归验证）');
    const errs = await evalJs('window.__chromeErrors');
    const typeErr = errs.filter(e => e.includes('Cannot read properties of null'));
    assert(typeErr.length === 0, '页面无 null TypeError（修复前: selectAllCheckbox.addEventListener 抛错中断绑定）');
    const items = await evalJs(`document.querySelectorAll('#images-list .grid-item').length`);
    assert(items === 2, `图片卡片渲染 2 张（实际 ${items}）`);
    const selectAll = await evalJs(`!!document.getElementById('select-all-images') && !!document.getElementById('selected-count')`);
    assert(selectAll, '全选框 + 已选计数元素存在');

    console.log('\n━━ 2. 点击图片 → 格子真实变大（占 2x2 格位、推挤其他卡片）');
    // 分组按字母序渲染，broken.png(占位符态) 可能排前；显式取正常加载的图片
    await evalJs(`
      const img = [...document.querySelectorAll('#images-list .grid-item img.lazy-image')]
        .find(i => i.src.includes('pixel.png'));
      img.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    `);
    await sleep(400); // zoom-pop 动画 250ms
    const host1 = await evalJs(`!!document.querySelector('#images-list .grid-item.zoom-host')`);
    assert(host1, '卡片获得 zoom-host');
    const span = await evalJs(`
      (() => {
        const item = document.querySelector('#images-list .grid-item.zoom-host');
        const cs = getComputedStyle(item);
        // grid-column: span 2 展开后 span 值落在 -start 侧（-end 为 auto）
        return { col: cs.gridColumnStart, row: cs.gridRowStart };
      })()
    `);
    assert(span.col.includes('span 2') && span.row.includes('span 2'), `格子跨 2x2（col=${span.col}, row=${span.row}）`);
    const widths = await evalJs(`
      (() => {
        const host = document.querySelector('#images-list .grid-item.zoom-host');
        const normal = [...document.querySelectorAll('#images-list .grid-item')]
          .find(g => g !== host);
        return { host: Math.round(host.getBoundingClientRect().width),
                 normal: Math.round(normal.getBoundingClientRect().width) };
      })()
    `);
    assert(widths.host >= widths.normal * 1.8,
      `放大卡宽度 ${widths.host}px ≈ 普通卡 ${widths.normal}px 的 2 倍`);
    const fit = await evalJs(`getComputedStyle(document.querySelector('.grid-thumbnail.zoom-open img')).objectFit`);
    assert(fit === 'contain', `放大图 contain 完整显示（object-fit=${fit}）`);

    console.log('\n━━ 3. 再点一次 → 格子收回原尺寸');
    await evalJs(`
      [...document.querySelectorAll('.grid-thumbnail.zoom-open img.lazy-image')]
        .find(i => i.src.includes('pixel.png'))
        .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    `);
    await sleep(200);
    const zoom2 = await evalJs(`!!document.querySelector('#images-list .grid-thumbnail.zoom-open')`);
    assert(!zoom2, '放大态已收回');

    console.log('\n━━ 4. hover 状态 overlay 空隙穿透（命中测试）');
    const hit = await evalJs(`
      (() => {
        // 取正常加载图片的缩略图（占位符态的卡片覆盖着 SVG，不适用）
        const thumb = [...document.querySelectorAll('#images-list .grid-thumbnail')]
          .find(t => t.querySelector('img')?.src.includes('pixel.png'));
        thumb.scrollIntoView({ block: 'center' }); // 卡片可能在视口外（popup 内容可滚动）
        const r = thumb.getBoundingClientRect();
        // 模拟 hover：给卡片加 :hover 无法脚本化，直接按真实命中逻辑验证——
        // overlay 仅在 hover 时可见，此处验证 overlay 可见时（手动加内联可见性）
        // 空隙坐标是否穿透到 img
        const overlay = thumb.querySelector('.grid-overlay');
        overlay.style.opacity = '1';
        overlay.style.visibility = 'visible';
        const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        overlay.style.cssText = '';
        return el ? (el.tagName + '.' + el.className) : 'null';
      })()
    `);
    assert(hit.startsWith('IMG'), `overlay 空隙坐标命中 ${hit}（修复前命中 DIV.grid-overlay）`);

    console.log('\n━━ 5. 全选工具条 + 计数联动');
    await evalJs(`
      const cb = document.getElementById('select-all-images');
      cb.checked = true;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
    `);
    await sleep(200);
    const count = await evalJs(`document.getElementById('selected-count').textContent`);
    assert(count === '2', `全选后计数为 2（实际 ${count}）`);
    const checkedBoxes = await evalJs(`document.querySelectorAll('.grid-checkbox:checked').length`);
    assert(checkedBoxes === 2, `2 个卡片复选框被勾选（实际 ${checkedBoxes}）`);

    console.log('\n━━ 6. 加载失败图片 → 占位符"点击加载"绑定（回归）');
    const phBound = await evalJs(`
      (() => {
        const broken = [...document.querySelectorAll('#images-list .grid-item')].find(g => g.querySelector('img')?.src.includes('broken'));
        if (!broken) return 'no-item';
        const img = broken.querySelector('img.lazy-image');
        const ph = broken.querySelector('.lazy-placeholder');
        return { imgHidden: img.style.display === 'none', phVisible: ph.style.display === 'flex', hasOnclick: typeof ph.onclick === 'function' };
      })()
    `);
    if (typeof phBound === 'object') {
      assert(phBound.imgHidden && phBound.phVisible && phBound.hasOnclick,
        `占位符显示且绑定点击加载（imgHidden=${phBound.imgHidden} phVisible=${phBound.phVisible} onclick=${phBound.hasOnclick}）`);
    } else {
      assert(false, '未找到加载失败图片的卡片: ' + phBound);
    }

    console.log(`\n${'━'.repeat(30)}\n结果: ${passed} 通过, ${failed} 失败`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    chrome.kill();
    server.close();
  }
}

main().catch(e => { console.error('测试执行失败:', e.message); process.exit(1); });
