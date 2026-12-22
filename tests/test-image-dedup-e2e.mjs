#!/usr/bin/env node
/**
 * 图片去重与高清优选 —— 真实 Chrome 端到端测试
 *
 * 真实环节：PIL 生成真实图片字节 → 本地 HTTP 服务 → Chrome for Testing
 * 加载真实 popup.html/popup.js → 真实 fetch/canvas/WebCrypto 分析管线
 * → 面板交互（隐藏/恢复/换推荐/疑似确认）→ 下载过滤验证
 *
 * 运行：node test-image-dedup-e2e.mjs
 */
'use strict';

import { spawn, execSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname)); // tests/ 的父级 = 项目根
const CHROME = '~/Library/Caches/ms-playwright/chromium-1248/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const PORT = 8901;
const URLBASE = `http://127.0.0.1:${PORT}`;

let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✅ ' + msg); }
  else { failed++; console.log('  ❌ ' + msg); }
}
function section(name) { console.log('\n━━━━━━━━ ' + name); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================
// PIL 生成真实测试图片（含全部任务书要求的变体场景）
// ============================================================
const MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-dedup-'));
const PY_SCRIPT = path.join(MEDIA_DIR, 'gen_images.py');
fs.writeFileSync(PY_SCRIPT, `
import base64, os
from PIL import Image, ImageDraw, ImageFilter, ImageEnhance, ImageChops
import random

OUT = ${JSON.stringify(MEDIA_DIR)}
random.seed(42)

def photo(w, h, seed, palette=(30, 90, 160)):
    """生成带纹理/渐变/形状的拟真照片"""
    r = random.Random(seed)
    img = Image.new('RGB', (w, h))
    px = img.load()
    pr, pg, pb = palette
    for y in range(h):
        for x in range(w):
            t = (x / w + y / h)
            px[x, y] = (
                max(0, min(255, int(pr + 80 * r.random() + 60 * t))),
                max(0, min(255, int(pg + 70 * r.random() + 30 * t))),
                max(0, min(255, int(pb + 90 * r.random()))),
            )
    d = ImageDraw.Draw(img)
    for _ in range(8):
        cx, cy = r.randint(0, w), r.randint(0, h)
        rw, rh = r.randint(w // 10, w // 3), r.randint(h // 10, h // 3)
        c = (r.randint(0, 255), r.randint(0, 255), r.randint(0, 255))
        if r.random() > 0.5:
            d.ellipse([cx, cy, cx + rw, cy + rh], fill=c, outline='white', width=3)
        else:
            d.rectangle([cx, cy, cx + rw, cy + rh], fill=c, outline='black', width=2)
    for _ in range(3):
        x0, y0 = r.randint(0, w), r.randint(0, h)
        d.line([x0, y0, x0 + r.randint(-200, 200), y0 + r.randint(-200, 200)],
               fill='yellow', width=5)
    return img

base = photo(800, 600, 7)
base.save(os.path.join(OUT, 'base.jpg'), quality=92)                      # 基准高清 JPEG
base.save(os.path.join(OUT, 'copy_a.jpg'), quality=92)                    # 1. 完全相同字节、不同文件名
base.save(os.path.join(OUT, 'same.jpg'), quality=92)                      # 2. 同字节、URL 参数不同（/same.jpg?v=1 v2）
base.save(os.path.join(OUT, 'base.png'))                                  # 4. PNG 版本
base.save(os.path.join(OUT, 'base.webp'), quality=88)                     # 4. WebP 版本
base.resize((160, 120), Image.LANCZOS).save(os.path.join(OUT, 'thumb.jpg'), quality=75)  # 3. 缩略图
ImageEnhance.Brightness(base).enhance(1.22).save(os.path.join(OUT, 'base_bright.jpg'), quality=88)  # 5. 亮度变化
base.save(os.path.join(OUT, 'base_q60.jpg'), quality=60)                  # 5. 轻微压缩

wm = base.copy()                                                          # 6. 水印
d = ImageDraw.Draw(wm)
d.text((430, 520), 'WATERMARK-2026', fill='white')
d.text((436, 524), 'WATERMARK-2026', fill='black')
wm.save(os.path.join(OUT, 'base_watermark.jpg'), quality=90)

crop = base.crop((120, 90, 680, 510))                                     # 6. 轻微裁剪（70%）
crop.save(os.path.join(OUT, 'base_crop.jpg'), quality=90)

photo(800, 600, 99).save(os.path.join(OUT, 'photo2.jpg'), quality=90)     # 7. 相似构图但内容不同的照片
for i in range(3, 13):                                                    # 11. 批量填充（性能）
    photo(640, 480, i * 13).save(os.path.join(OUT, f'photo{i}.jpg'), quality=88)

base.filter(ImageFilter.GaussianBlur(4)).save(os.path.join(OUT, 'blurry.jpg'), quality=90)  # 8. 同分辨率不同清晰度
base.resize((160, 120), Image.LANCZOS).filter(ImageFilter.GaussianBlur(1.5)).resize((800, 600), Image.BICUBIC).save(
    os.path.join(OUT, 'tiny_upscaled.jpg'), quality=85)                   # 5b. 放大图（低清软边缘平滑放大，高频塌陷，模拟真实放大图）

open(os.path.join(OUT, 'broken.png'), 'wb').write(b'\\x89PNGRNDR Broken bytes not an image at all')  # 损坏图片
open(os.path.join(OUT, 'icon.svg'), 'w').write(
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="blue"/></svg>')  # SVG
print('generated:', len(os.listdir(OUT)), 'files')
`);
execSync(`python3 "${PY_SCRIPT}"`, { stdio: 'inherit' });

// notfound.jpg 故意不创建文件 → 服务器自然 404（fetch-failed 场景）

// ============================================================
// 捕获列表（模拟 content script 投递的记录）
// ============================================================
const M = (f, type = 'image/jpeg') => `${URLBASE}/test-media/${f}`;
const MOCK_CAPTURED = [
  { url: M('base.jpg'), type: 'image/jpeg', size: '未知大小' },
  { url: M('copy_a.jpg'), type: 'image/jpeg', size: '未知大小' },
  { url: M('same.jpg?v=1'), type: 'image/jpeg', size: '未知大小' },
  { url: M('same.jpg?v=2&token=abc'), type: 'image/jpeg', size: '未知大小' },
  { url: M('base.png'), type: 'image/png', size: '未知大小' },
  { url: M('base.webp'), type: 'image/webp', size: '未知大小' },
  { url: M('thumb.jpg'), type: 'image/jpeg', size: '未知大小' },
  { url: M('base_bright.jpg'), type: 'image/jpeg', size: '未知大小' },
  { url: M('base_q60.jpg'), type: 'image/jpeg', size: '未知大小' },
  { url: M('base_watermark.jpg'), type: 'image/jpeg', size: '未知大小' },
  { url: M('base_crop.jpg'), type: 'image/jpeg', size: '未知大小' },
  { url: M('blurry.jpg'), type: 'image/jpeg', size: '未知大小' },
  { url: M('tiny_upscaled.jpg'), type: 'image/jpeg', size: '未知大小' },
  { url: M('photo2.jpg'), type: 'image/jpeg', size: '未知大小' },
  ...Array.from({ length: 10 }, (_, i) => ({ url: M(`photo${i + 3}.jpg`), type: 'image/jpeg', size: '未知大小' })),
  { url: M('broken.png'), type: 'image/png', size: '未知大小' },
  { url: M('icon.svg'), type: 'image/svg+xml', size: '未知大小' },
  { url: M('notfound.jpg'), type: 'image/jpeg', size: '未知大小' }, // 404 → fetch-failed
];
MOCK_CAPTURED.forEach((m, i) => { m.requestHeaders = null; m.timestamp = 1700000000000 + i; });

// ============================================================
// 本地服务：仓库根目录（popup.html）+ /test-media/（生成图片）
// ============================================================
const MIME = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(new URL(req.url, URLBASE).pathname);
      let filePath;
      if (urlPath.startsWith('/test-media/')) {
        filePath = path.join(MEDIA_DIR, urlPath.slice('/test-media/'.length));
      } else {
        filePath = path.join(ROOT, urlPath === '/' ? 'popup.html' : urlPath);
      }
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

// ============================================================
// popup.js 所需 chrome API 的最小 mock（fetchBlob 用真实页内 fetch）
// ============================================================
function mockChromeScript() {
  const captured = JSON.stringify(MOCK_CAPTURED);
  return `
    window.__downloads = [];       // downloadFile 调用记录
    window.__fetchCalls = [];      // fetchBlob 调用记录（缓存复用验证）
    window.__storageSets = [];     // storage.local.set 记录（指纹持久化验证）
    const __mockCaptured = ${captured};
    window.chrome = {
      runtime: {
        get lastError() { return undefined; },
        sendMessage(msg, cb) {
          if (msg.action === 'fetchBlob') {
            window.__fetchCalls.push(msg.url);
            fetch(msg.url).then(async (r) => {
              if (!r.ok) throw new Error('HTTP ' + r.status);
              const blob = await r.blob();
              const data = await new Promise((res) => {
                const fr = new FileReader();
                fr.onloadend = () => res(fr.result.split(',')[1]);
                fr.readAsDataURL(blob);
              });
              cb({ success: true, data, type: blob.type });
            }).catch((e) => cb({ success: false, error: String(e.message) }));
            return;
          }
          if (msg.action === 'downloadFile') {
            window.__downloads.push(msg.url);
            cb({ success: true, filename: 'f' });
            return;
          }
          if (cb) setTimeout(() => cb({ success: true }), 0);
        },
        onMessage: { addListener() {} },
      },
      tabs: {
        query(q, cb) { setTimeout(() => cb([{ id: 1, url: 'https://example.com/' }]), 0); },
        sendMessage(t, m, cb) { if (cb) setTimeout(() => cb(undefined), 0); },
        create() {},
      },
      storage: {
        local: {
          get(keys, cb) { setTimeout(() => cb({ capturedImages: __mockCaptured }), 0); },
          set(obj, cb) { window.__storageSets.push(obj); if (cb) cb(); },
        },
      },
      downloads: { download(opts, cb) { if (cb) setTimeout(() => cb(1), 0); } },
    };
    window.addEventListener('error', (e) => window.__pageErrors = (window.__pageErrors || []).concat(String(e.message)));
    window.addEventListener('unhandledrejection', (e) => window.__pageErrors = (window.__pageErrors || []).concat('rejection: ' + e.reason));
  `;
}

// ============================================================
// Chrome for Testing + CDP（复用 test-image-zoom.mjs 的通道）
// ============================================================
async function getWsAndLaunch() {
  const proc = spawn(CHROME, [
    '--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--window-size=520,900',
    '--remote-debugging-port=9224', 'about:blank',
  ], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch('http://127.0.0.1:9224/json/version');
      if (res.ok) return proc;
    } catch {}
    await sleep(200);
  }
  throw new Error('Chrome DevTools 端口未就绪');
}

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }
  static async connect() {
    const res = await fetch('http://127.0.0.1:9224/json/list');
    const targets = await res.json();
    const page = targets.find(t => t.type === 'page');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const cdp = new Cdp(ws);
    ws.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && cdp.pending.has(msg.id)) {
        const { resolve, reject } = cdp.pending.get(msg.id);
        cdp.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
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
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: mockChromeScript() });
    await cdp.send('Page.navigate', { url: `${URLBASE}/popup.html` });
    await sleep(1800);

    const evalJs = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error('页面内执行出错: ' + JSON.stringify(r.exceptionDetails.exception));
      return r.result.value;
    };

    // 等待后台增量队列收敛（自动增量去重空闲）
    // 🔥 先确认续跑已真正启动再判收敛：resumePending 有 resumeDelayMs=800ms 延迟，
    // 打开初期队列尚空，若直接判收敛会在识别开始前误判（曾致"打开即自动隐藏"断言间歇失败）
    const waitIncrementalIdle = async (maxMs = 90000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < maxMs) {
        const started = await evalJs(`IncrementalDedup.queue.length > 0 || IncrementalDedup.running > 0 || IncrementalDedup.stats.processed > 0 || IncrementalDedup.stats.failures > 0 || IncrementalDedup.stats.autoRetries > 0`);
        if (started) break;
        await sleep(200);
      }
      while (Date.now() - t0 < maxMs) {
        if (await evalJs(`IncrementalDedup.queue.length === 0 && IncrementalDedup.running === 0`)) return true;
        await sleep(300);
      }
      return false;
    };

    section('1. 初始化完整性 + 打开自动续跑');
    const errs = (await evalJs('window.__pageErrors || []')).filter(e => !e.includes('net::'));
    assert(errs.length === 0, `页面无未捕获异常（实际 ${errs.length}: ${errs.slice(0, 2).join('; ')}）`);
    assert(await waitIncrementalIdle(), '后台增量队列收敛（打开 popup 自动续跑，无需手动触发）');
    const autoHidden0 = await evalJs(`capturedImages.filter(i => i.dupState === 'hidden').length`);
    assert(autoHidden0 === 11, `打开即自动识别：家族组冗余 11 张已自动隐藏（实际 ${autoHidden0}）`);
    const items = await evalJs(`document.querySelectorAll('#images-list .grid-item').length`);
    assert(items === MOCK_CAPTURED.length - autoHidden0,
      `主列表只展示有效实体（${items} = ${MOCK_CAPTURED.length} - ${autoHidden0} 冗余）`);
    assert(await evalJs(`!!document.getElementById('dedup-images') && !!document.getElementById('dedup-panel')`), '查找重复按钮 + 面板存在');

    section('2. 运行分析管线（真实字节→SHA256/pHash/清晰度）');
    const t0 = Date.now();
    await evalJs(`runImageDedupAnalysis()`);
    // 轮询等待完成；若状态回退 idle（catch 分支）立即抓取面板错误信息
    let state = '';
    let panelError = '';
    for (let i = 0; i < 120; i++) {
      state = await evalJs('dedupAnalysisState');
      if (state === 'done') break;
      if (state === 'idle') {
        panelError = await evalJs(`document.getElementById('dedup-groups').textContent.trim()`);
        break;
      }
      await sleep(500);
    }
    const elapsed = Date.now() - t0;
    assert(state === 'done', `分析完成（状态=${state}${panelError ? '，错误: ' + panelError : ''}，耗时 ${(elapsed / 1000).toFixed(1)}s / ${MOCK_CAPTURED.length} 张）`);
    assert(elapsed < 60000, `分析耗时 ${(elapsed / 1000).toFixed(1)}s < 60s（并发受限性能）`);

    const fp = await evalJs(`capturedImages.filter(i => i.analyzeState === 'ok').length`);
    const ff = await evalJs(`capturedImages.filter(i => i.analyzeState === 'fetch-failed').length`);
    const df = await evalJs(`capturedImages.filter(i => i.analyzeState === 'decode-failed').length`);
    const us = await evalJs(`capturedImages.filter(i => i.analyzeState === 'unsupported').length`);
    assert(fp >= 20, `成功分析 ${fp} 张（含 SHA-256 + pHash）`);
    assert(ff === 1, `fetch-failed 1 张（404 图保留记录、不等同重复）`);
    assert(df === 1, `decode-failed 1 张（损坏 PNG）`);
    assert(us === 1, `unsupported 1 张（SVG）`);
    const noFake = await evalJs(`capturedImages.filter(i => i.analyzeState !== 'ok' && (i.phash || i.dhash)).length`);
    assert(noFake === 0, '失败记录均未伪造感知哈希');
    const persisted = await evalJs(`__storageSets.some(s => (s.capturedImages || []).some(i => i.sha256 && i.phash))`);
    assert(persisted, '指纹已持久化到 storage（重开免重算）');

    section('3. 分层分组正确性');
    const groupsInfo = await evalJs(`
      dedupGroupResults.groups.map(g => ({ level: g.level, members: g.memberIds.map(u => u.split('/test-media/')[1]), rec: g.best.recommendedId ? g.best.recommendedId.split('/test-media/')[1] : null, needsReview: g.best.needsReview, flags: g.members.flatMap(m => (g.best.scores.get(m.url)||{flags:[]}).flags) }))
    `);
    const suspectsInfo = await evalJs(`
      dedupGroupResults.suspectGroups.map(g => g.memberIds.map(u => u.split('/test-media/')[1]))
    `);
    const unanalyzed = await evalJs(`dedupGroupResults.unanalyzedIds.map(u => u.split('/test-media/')[1])`);
    const allGrouped = new Set([...groupsInfo.flatMap(g => g.members), ...suspectsInfo.flat()]);

    // 3.1 精确重复：base + copy_a + same?v=1 + same?v=2（不同文件名/URL 参数）
    //（与视觉变体经 DSU 传递合并进同一连通分量，level 可为 exact/visual/mixed）
    const famWithExact = groupsInfo.find(g =>
      ['base.jpg', 'copy_a.jpg', 'same.jpg?v=1', 'same.jpg?v=2&token=abc'].every(f => g.members.includes(f)));
    assert(!!famWithExact, `精确重复 4 张归组：不同文件名 + URL 参数变体（${famWithExact ? famWithExact.members.slice(0, 6).join(', ') : '无'}）`);

    // 3.2 变体组：PNG/WebP/亮度/压缩/水印/缩略图 全部归组不丢失
    const variants = ['base.png', 'base.webp', 'base_bright.jpg', 'base_q60.jpg', 'base_watermark.jpg', 'thumb.jpg'];
    const missing = variants.filter(v => !allGrouped.has(v));
    assert(missing.length === 0, `6 个内容变体（格式/亮度/压缩/水印/缩略图）全部归组（缺失: ${missing.join(', ') || '无'}）`);

    // 3.3 不同照片不进确认组；大幅裁剪不强行合并（防误判）
    const photo2InConfirmed = groupsInfo.some(g => g.members.includes('photo2.jpg'));
    assert(!photo2InConfirmed, '不同照片 photo2.jpg 未进确认组（防误合并）');
    const cropInConfirmed = groupsInfo.some(g => g.members.includes('base_crop.jpg'));
    assert(!cropInConfirmed, '大幅裁剪（70% 裁剪）未被强行合并进确认组（防误判优先）');
    const cropIntact = await evalJs(`capturedImages.some(i => i.url.includes('base_crop.jpg'))`);
    assert(cropIntact, '裁剪图记录完整保留（未被删除）');

    // 3.4 无法分析项在 unanalyzed
    assert(unanalyzed.includes('notfound.jpg') && unanalyzed.includes('broken.png') && unanalyzed.includes('icon.svg'),
      `无法识别项（404/损坏/SVG）进入说明区（${unanalyzed.join(', ')}）`);

    section('4. 高清优选');
    // 变体族组（含 thumb/blurry）：groupsInfo.members 是短文件名数组
    const famGroup = groupsInfo.find(g => g.members.includes('thumb.jpg'));
    const famSuspect = suspectsInfo.find(s => s.includes('thumb.jpg'));
    const famMembers = famGroup ? famGroup.members : (famSuspect || []);
    if (famMembers.length) {
      if (famGroup && famGroup.rec) {
        assert(famGroup.rec !== 'thumb.jpg', `缩略图不被推荐为保留版本（推荐=${famGroup.rec}）`);
        assert(famGroup.rec !== 'blurry.jpg', `模糊版本不被推荐（推荐=${famGroup.rec}）`);
      }
      const blurryId = famMembers.find(u => u.includes('blurry.jpg'));
      assert(!!blurryId || allGrouped.has('blurry.jpg'), '同分辨率模糊版本与清晰版同组（清晰度可比）');
    }
    // 放大图标记（memberIds 为字符串 URL，统一从原始记录字段断言）
    const upscaledFlag = await evalJs(`
      (() => {
        const rec = capturedImages.find(i => i.url.includes('tiny_upscaled'));
        const g = [...dedupGroupResults.groups, ...dedupGroupResults.suspectGroups]
          .find(g => g.memberIds.includes(rec.url));
        return !!(g && g.best.scores.get(rec.url) && g.best.scores.get(rec.url).flags.includes('疑似放大'));
      })()
    `);
    assert(upscaledFlag, '低清放大图（tiny_upscaled 800x600）被标记"疑似放大"');
    if (!upscaledFlag) {
      const upDump = await evalJs(`
        capturedImages.filter(i => ['tiny_upscaled','thumb','base.jpg','blurry'].some(f => i.url.includes(f)))
          .map(i => i.url.split('/').pop() + ':sharp=' + (i.sharpness && Math.round(i.sharpness)) + ',px=' + (i.width * i.height)).join(', ')
      `);
      console.log(`  ⚠ 清晰度/像素对照: ${upDump}`);
    }
    const upscaledRec = await evalJs(`
      [...dedupGroupResults.groups].some(g => g.best.recommendedId && g.best.recommendedId.includes('tiny_upscaled'))
    `);
    assert(!upscaledRec, '放大图不被推荐');

    // 清晰度对比：同分辨率下清晰版本指标更高（原始记录字段直查）
    const baseSharpness = await evalJs(`capturedImages.find(i => i.url.includes('base.jpg')).sharpness`);
    const blurrySharpness = await evalJs(`capturedImages.find(i => i.url.includes('blurry.jpg')).sharpness`);
    assert(typeof baseSharpness === 'number' && typeof blurrySharpness === 'number' && blurrySharpness < baseSharpness,
      `同分辨率清晰度指标：模糊(${blurrySharpness?.toFixed(0)}) < 清晰(${baseSharpness?.toFixed(0)})`);

    section('5. 自动保留推荐版本 + 面板交互');
    // 5.0 自动保留：分析完成后每组推荐版本自动可见，冗余副本自动隐藏（记录保留）
    const exactGroup = await evalJs(`
      (() => {
        const rec = capturedImages.find(i => i.url.includes('copy_a.jpg'));
        const g = dedupGroupResults.groups.find(g => g.memberIds.includes(rec.url));
        return g ? { id: g.id, size: g.memberIds.length } : null;
      })()
    `);
    assert(!!exactGroup, '精确定位到 copy_a 所在组（含 id 与组大小）');
    const before = await evalJs(`capturedImages.length`);
    const redundant = exactGroup.size - 1;
    const autoState = await evalJs(`({
      total: capturedImages.length,
      hidden: capturedImages.filter(i => i.dupState === 'hidden').length,
      visible: capturedImages.filter(i => i.dupState !== 'hidden').length,
      rendered: document.querySelectorAll('#images-list .grid-item').length,
    })`);
    assert(autoState.hidden === redundant,
      `分析完成后自动保留推荐版本：冗余 ${redundant} 张已自动隐藏（实际 ${autoState.hidden}）`);
    assert(autoState.total === before, `自动隐藏不删除：记录总数不变（${autoState.total}）`);
    assert(autoState.rendered === autoState.visible,
      `主列表只渲染可见记录（${autoState.rendered}/${autoState.visible}）`);

    // 5.1 恢复全部 → 手动"仅保留推荐"路径仍可用
    await evalJs(`
      (() => { const b = document.querySelector('[data-dedup-action="restore-all"]'); b && b.click(); })()
    `);
    await sleep(300);
    const restoredMid = await evalJs(`capturedImages.filter(i => i.dupState === 'hidden').length`);
    assert(restoredMid === 0, '恢复全部 → 无隐藏项');
    await evalJs(`
      (() => {
        const btn = document.querySelector('[data-dedup-action="keep-recommended"][data-group-id="' + ${JSON.stringify(exactGroup.id)} + '"]');
        if (btn) btn.click();
        return !!btn;
      })()
    `);
    await sleep(300);
    const afterKeep = await evalJs(`({
      total: capturedImages.length,
      hidden: capturedImages.filter(i => i.dupState === 'hidden').length,
      visible: capturedImages.filter(i => i.dupState !== 'hidden').length,
      rendered: document.querySelectorAll('#images-list .grid-item').length,
    })`);
    assert(afterKeep.total === before, `手动隐藏后记录总数不变（${afterKeep.total}，元数据无丢失）`);
    assert(afterKeep.hidden === redundant, `组内冗余 ${redundant} 张被隐藏（实际 ${afterKeep.hidden}）`);
    assert(afterKeep.rendered === before - redundant, `主列表少渲染 ${redundant} 张（实际 ${afterKeep.rendered}）`);

    // 5.2 隐藏项不参与全部下载（下载 URL 不变）
    await evalJs(`downloadAll('images')`);
    await sleep(800);
    const downloadedUrls = await evalJs(`__downloads`);
    const hiddenUrls = await evalJs(`capturedImages.filter(i => i.dupState === 'hidden').map(i => i.url)`);
    const leaked = hiddenUrls.filter(u => downloadedUrls.includes(u));
    assert(leaked.length === 0, `全部下载跳过已隐藏项（泄漏 ${leaked.length} 个）`);
    assert(downloadedUrls.length > 0 && downloadedUrls.every(u => MOCK_CAPTURED.some(m => m.url === u)),
      `下载仍使用原始 URL（${downloadedUrls.length} 个请求，无改写）`);

    // 5.3 恢复全部
    await evalJs(`
      (() => { const b = document.querySelector('[data-dedup-action="restore-all"]'); b && b.click(); })()
    `);
    await sleep(300);
    const afterRestore = await evalJs(`capturedImages.filter(i => i.dupState === 'hidden').length`);
    assert(afterRestore === 0, '恢复全部 → 无隐藏项');

    // 5.4 换推荐（手动指定持久化）—— raw 组 members 是记录对象，用 memberIds（URL）定位
    const setRec = await evalJs(`
      (() => {
        const g = dedupGroupResults.groups.find(g => g.memberIds.some(u => u.endsWith('/base.jpg')));
        if (!g) return 'no-group';
        const other = g.memberIds.find(u => u !== g.best.recommendedId);
        const b = document.querySelector('[data-dedup-action="set-recommended"][data-url="' + CSS.escape(other) + '"]');
        if (!b) return 'no-btn';
        b.click();
        return 'ok';
      })()
    `);
    await sleep(300);
    if (setRec === 'ok') {
      const marked = await evalJs(`capturedImages.some(i => i.manualPreferred)`);
      assert(marked, '换推荐标记 manualPreferred 已持久化');
    } else {
      assert(false, `换推荐交互失败: ${setRec}`);
    }

    section('6. 疑似组人工确认');
    const suspectCount = suspectsInfo.length;
    console.log(`  ℹ️ 疑似组 ${suspectCount} 个: ${JSON.stringify(suspectsInfo)}`);
    if (suspectCount > 0) {
      await evalJs(`
        (() => { const b = document.querySelector('[data-dedup-action="confirm-suspect"]'); b && b.click(); })()
      `);
      await sleep(300);
      const confirmed = await evalJs(`
        dedupGroupResults.groups.some(g => g.level === 'manual' || g.level === 'mixed')
      `);
      if (!confirmed) {
        const lv = await evalJs(`dedupGroupResults.groups.map(g => g.level + '(' + g.memberIds.length + ')').join(', ')`);
        console.log(`  ⚠ confirm 后 groups levels: ${lv}`);
        const mgDump = await evalJs(`
          capturedImages.filter(i => i.manualGroupId).map(i => i.url.split('/').pop() + '→' + i.manualGroupId).join(', ') || '(无任何 manualGroupId)'
        `);
        console.log(`  ⚠ manualGroupId 持有者: ${mgDump}`);
        const btnDump = await evalJs(`
          (() => {
            const btns = document.querySelectorAll('[data-dedup-action="confirm-suspect"]');
            return 'confirm按钮数=' + btns.length + ', idx=' + [...btns].map(b => b.dataset.suspectIndex).join('/');
          })()
        `);
        console.log(`  ⚠ ${btnDump}`);
      }
      assert(confirmed, '疑似组确认后转为人工确认组');
    } else {
      assert(true, '本轮无疑似组（阈值内全部精确/视觉判定）');
    }

    section('7. 多次扫描幂等（指纹缓存复用）');
    const fetchBefore = await evalJs(`__fetchCalls.length`);
    await evalJs(`runImageDedupAnalysis()`);
    for (let i = 0; i < 60; i++) {
      if (await evalJs('dedupAnalysisState') === 'done') break;
      await sleep(500);
    }
    const fetchAfter = await evalJs(`__fetchCalls.length`);
    const fetchTail = await evalJs(`__fetchCalls.slice(-4).map(u => u.replace(/.*\\//, '')).join(', ')`);
    const groupCount2 = await evalJs(`dedupGroupResults.groups.length`);
    // 语义不变量：窗口内新增请求只允许指向失败候选（notfound 的手动补查 1 次；
    // 第 1 段自动续跑遗留的限次重试定时器 [retryDelayMs=5s] 可能落进本窗口，+1 次亦合法）。
    // 硬条件：成功分析的图片绝不重复下载（指纹缓存幂等）。
    const windowOk = await evalJs(`
      (() => {
        const win = __fetchCalls.slice(${fetchBefore});
        return win.length <= 2 && win.every(u => u.includes('notfound'));
      })()
    `);
    assert(windowOk,
      `二次扫描只补查失败候选、成功图零重复下载（${fetchBefore} → ${fetchAfter}，尾部: ${fetchTail}）`);
    assert(groupCount2 > 0, `二次扫描分组结果稳定（${groupCount2} 组）`);

    // 汇总
    console.log('\n════════════════════════════════════════');
    console.log(`结果: ${passed} 通过, ${failed} 失败`);
    console.log('════════════════════════════════════════');
  } finally {
    try { chrome.kill(); } catch {}
    server.close();
  }
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('测试执行异常:', e);
  process.exit(1);
});
