#!/usr/bin/env node
// ============================================================
// 自动增量去重 E2E（真实 Chrome + 真实字节）
// 覆盖：查重后新捕获同内容 URL（含早到 404 补查）/ 缩略图变体 /
//       高清晚到切换推荐 / 批内重复并发 / 同 URL 重复投递 / 唯一新图 /
//       失败限次重试 / 重开 popup 恢复（历史指纹匹配）/ 重复手动查重幂等 /
//       大批量滚动有界队列 / 下载恢复不回退
// 夹具：平滑结构图案（渐变底+椭圆），同场景原生 1600×1200 与其下采样
//       版本做"高清晚到"对比（实测 pHash 距离 1 / dHash 0）。
// ============================================================
import { spawn, execSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url))); // 项目根
const CHROME = '~/Library/Caches/ms-playwright/chromium-1248/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const PORT = 8920;
const URLBASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log(`  ✅ ${msg}`); }
  else { failed++; console.log(`  ❌ ${msg}`); }
}
function section(name) { console.log(`\n━━━━━━━━ ${name}`); }

// ============================================================
// 夹具生成
// ============================================================
const MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-incr-'));
const PY_SCRIPT = path.join(MEDIA_DIR, 'gen.py');
fs.writeFileSync(PY_SCRIPT, `
from PIL import Image, ImageDraw
import random, os, shutil
OUT = ${JSON.stringify(MEDIA_DIR)}
def scene(w, h, seed):
    # 平滑结构图案（渐变底 + 椭圆）：同 seed 原生大图与下采样版本低频一致
    r = random.Random(seed)
    img = Image.new('RGB', (w, h))
    d = ImageDraw.Draw(img)
    for y in range(h):
        d.line([(0, y), (w, y)], fill=(30 + int(70 * y / h), 90 + int(50 * y / h), 160))
    for _ in range(9):
        cx, cy = r.randint(0, w), r.randint(0, h)
        rw, rh = r.randint(w // 10, w // 3), r.randint(h // 10, h // 3)
        d.ellipse([cx, cy, cx + rw, cy + rh],
                  fill=(r.randint(0,255), r.randint(0,255), r.randint(0,255)), outline='white', width=max(2, w // 160))
    return img

big = scene(1600, 1200, 7)                                   # 场景 A 原生高清（晚到用）
big.save(os.path.join(OUT, 'base_hd.jpg'), quality=92)
small = big.resize((400, 300), Image.LANCZOS)                # 场景 A 低清版本（历史）
small.save(os.path.join(OUT, 'base_s.jpg'), quality=92)
shutil.copyfile(os.path.join(OUT, 'base_s.jpg'), os.path.join(OUT, 'copy_a.jpg'))            # 同字节副本
big.resize((100, 75), Image.LANCZOS).save(os.path.join(OUT, 'thumb_s.jpg'), quality=75)      # 缩略图变体
small.save(os.path.join(OUT, 'dupx.jpg'), quality=60)        # 批内重复（重编码，字节不同）
for i in range(8):                                           # 滚动批次唯一场景（u0-u7）
    scene(1600, 1200, 100 + i * 13).resize((400, 300), Image.LANCZOS).save(os.path.join(OUT, f'scroll_u{i}.jpg'), quality=88)
scene(1600, 1200, 999).resize((400, 300), Image.LANCZOS).save(os.path.join(OUT, 'photo_new.jpg'), quality=90)  # 真唯一新照片
for i, seed in enumerate([21, 33, 45, 57, 69]):              # 初始唯一照片
    scene(1600, 1200, seed).resize((400, 300), Image.LANCZOS).save(os.path.join(OUT, f'photo_u{i + 1}.jpg'), quality=90)
Image.open(os.path.join(OUT, 'base_s.jpg')).crop((80, 60, 340, 255)).save(os.path.join(OUT, 'crop_new.jpg'), quality=90)  # 70% 裁剪
print('generated:', len(os.listdir(OUT)), 'files')
`);
execSync(`python3 "${PY_SCRIPT}"`, { stdio: 'inherit' });
// 滚动阶段重复副本（与 base_s 同字节）
for (const name of ['roll_d1.jpg', 'roll_d2.jpg', 'roll_d3.jpg', 'roll_d4.jpg', 'roll_d5.jpg']) {
  fs.copyFileSync(path.join(MEDIA_DIR, 'base_s.jpg'), path.join(MEDIA_DIR, name));
}

// ============================================================
// 捕获列表：初始 10 张（模拟"已有历史已查重"）
// ============================================================
const M = (f) => `${URLBASE}/test-media/${f}`;
const INITIAL = ['base_s.jpg', 'copy_a.jpg', 'thumb_s.jpg', 'photo_u1.jpg', 'photo_u2.jpg',
  'photo_u3.jpg', 'photo_u4.jpg', 'photo_u5.jpg', 'scroll_u0.jpg', 'scroll_u1.jpg']
  .map((f, i) => ({ url: M(f), type: 'image/jpeg', size: '未知大小', requestHeaders: null, timestamp: 1700000000000 + i }));

// ============================================================
// 本地服务
// ============================================================
const MIME = { '.jpg': 'image/jpeg', '.png': 'image/png', '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(new URL(req.url, URLBASE).pathname);
      const filePath = urlPath.startsWith('/test-media/')
        ? path.join(MEDIA_DIR, urlPath.slice('/test-media/'.length))
        : path.join(ROOT, urlPath === '/' ? 'popup.html' : urlPath);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return;
      }
      const stat = fs.statSync(filePath);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Content-Length': stat.size,
      });
      const stream = fs.createReadStream(filePath);
      stream.on('error', () => { try { res.destroy(); } catch {} });
      stream.pipe(res);
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

// ============================================================
// chrome mock（storage 用 sessionStorage 持久化 → 支持重开 popup 恢复测试）
// ============================================================
function mockChromeScript() {
  const captured = JSON.stringify(INITIAL);
  return `
    window.__pageErrors = [];
    window.__downloads = [];
    window.__fetchCalls = [];
    window.__msgListeners = [];
    window.__storageSets = [];
    window.__dispatchCaptured = (records) => {
      records.forEach((m) => {
        window.__msgListeners.forEach((fn) => {
          try { fn({ action: 'capturedMedia', type: 'image', media: m }, {}, () => {}); } catch (e) { window.__pageErrors.push('dispatch: ' + e.message); }
        });
      });
    };
    const __initial = ${captured};
    const __store = {
      get() {
        const raw = sessionStorage.getItem('__cmc_storage');
        if (raw) { try { return JSON.parse(raw); } catch (e) {} }
        return { capturedImages: __initial, capturedVideos: [], capturedAudios: [] };
      },
      set(obj) {
        const cur = this.get();
        const next = Object.assign(cur, obj);
        sessionStorage.setItem('__cmc_storage', JSON.stringify(next));
      },
    };
    window.chrome = {
      runtime: {
        get lastError() { return undefined; },
        sendMessage(msg, cb) {
          if (msg && msg.action === 'fetchBlob') {
            window.__fetchCalls.push(msg.url);
            fetch(msg.url).then(async (r) => {
              if (!r.ok) throw new Error('HTTP ' + r.status);
              const blob = await r.blob();
              const data = await new Promise((res) => { const fr = new FileReader(); fr.onloadend = () => res(fr.result.split(',')[1]); fr.readAsDataURL(blob); });
              cb({ success: true, data, type: blob.type });
            }).catch((e) => cb({ success: false, error: String(e.message) }));
            return;
          }
          if (cb) setTimeout(() => cb({ success: true }), 0);
        },
        onMessage: { addListener(fn) { window.__msgListeners.push(fn); } },
      },
      tabs: { query(q, cb) { setTimeout(() => cb([{ id: 1, url: 'https://example.com/' }]), 0); }, sendMessage(t, m, cb) { if (cb) setTimeout(() => cb(undefined), 0); }, create() {} },
      storage: { local: {
        get(keys, cb) { const v = __store.get(); setTimeout(() => cb(v), 0); },
        set(obj, cb) { __store.set(obj); window.__storageSets.push(Object.keys(obj)); if (cb) setTimeout(cb, 0); },
      } },
      downloads: { download(o, cb) { window.__downloads.push(o.url); if (cb) setTimeout(() => cb(1), 0); } },
    };
  `;
}

// ============================================================
// CDP 连接
// ============================================================
async function launchAndGetCdp(userDataDir) {
  const chrome = spawn(CHROME,
    ['--headless=new', '--no-first-run', '--remote-debugging-port=9236', `--user-data-dir=${userDataDir}`, 'about:blank'],
    { stdio: 'ignore' });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch('http://127.0.0.1:9236/json/version'); if (r.ok) break; } catch {}
    await sleep(250);
  }
  const targets = await (await fetch('http://127.0.0.1:9236/json/list')).json();
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id); pending.delete(m.id);
      m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
    }
  };
  return {
    send: (method, params = {}) => new Promise((resolve, reject) => {
      const i = ++id; pending.set(i, { resolve, reject });
      ws.send(JSON.stringify({ id: i, method, params }));
    }),
    chrome,
  };
}

async function main() {
  const server = await startServer();
  const { send, chrome } = await launchAndGetCdp(fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-incr-prof-')));
  try {
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: mockChromeScript() });

    const evalJs = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error('页面内执行出错: ' + JSON.stringify(r.exceptionDetails.exception));
      return r.result.value;
    };
    const waitIncrementalIdle = async (maxMs = 120000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < maxMs) {
        if (await evalJs(`IncrementalDedup.queue.length === 0 && IncrementalDedup.running === 0`)) {
          await sleep(150); // 等最后一轮节流渲染/保存落定
          if (await evalJs(`IncrementalDedup.queue.length === 0 && IncrementalDedup.running === 0`)) return true;
        }
        await sleep(250);
      }
      return false;
    };
    const fetchCount = () => evalJs(`__fetchCalls.length`);
    const openPopup = async () => {
      await send('Page.navigate', { url: `${URLBASE}/popup.html` });
      await sleep(1200);
    };

    // ==========================================================
    section('0. 建立历史状态：初始 10 张手动查重完成');
    await openPopup();
    const errs0 = (await evalJs('window.__pageErrors || []')).filter((e) => !e.includes('net::'));
    assert(errs0.length === 0, `页面无未捕获异常`);
    await evalJs(`runImageDedupAnalysis()`);
    for (let i = 0; i < 120; i++) { if (await evalJs('dedupAnalysisState') === 'done') break; await sleep(300); }
    assert(await evalJs('dedupAnalysisState') === 'done', '初始 10 张查重完成');
    const histOk = await evalJs(`capturedImages.filter(i => i.analyzeState === 'ok').length`);
    assert(histOk === 10, `历史指纹就绪 10 张（实际 ${histOk}）`);
    const histHidden = await evalJs(`capturedImages.filter(i => i.dupState === 'hidden').length`);
    // copy_a（字节副本）+ thumb_s（100×75 缩略，探针实测与 base_s pHash 距离 2/dHash 8 → visual 命中）进确认组
    assert(histHidden === 2, `历史冗余自动隐藏（copy_a 精确 + thumb_s 视觉）= 2（实际 ${histHidden}）`);
    console.log(`  ℹ️ 历史建立阶段网络请求：${await fetchCount()} 次（10 张记录）`);

    // ==========================================================
    section('1. 查重后捕获同内容新 URL（早到 404 → 重投补查）：自动关联历史实体');
    // 先投递（资源未就绪 → 404），稍后资源可用再重投 → 验证早到 URL 补查
    await evalJs(`__dispatchCaptured([{ url: ${JSON.stringify(M('copy_new.jpg'))}, type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 1 }])`);
    await sleep(1200); // 首次分析 404 落 fetch-failed
    fs.copyFileSync(path.join(MEDIA_DIR, 'base_s.jpg'), path.join(MEDIA_DIR, 'copy_new.jpg'));
    await evalJs(`__dispatchCaptured([{ url: ${JSON.stringify(M('copy_new.jpg'))}, type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 2 }])`);
    assert(await waitIncrementalIdle(), '新捕获自动进入增量队列并收敛（含早到补查）');
    assert(await evalJs(`capturedImages.length`) === 11, `新 URL 建立记录（11）`);
    const hidden1 = await evalJs(`capturedImages.filter(i => i.dupState === 'hidden').length`);
    assert(hidden1 === 3, `同内容新 URL 自动隐藏、不新增卡片（hidden=2历史+1新，实际 ${hidden1}）`);
    const rec1 = await evalJs(`capturedImages.find(i => i.url.includes('copy_new'))`);
    assert(rec1.analyzeState === 'ok', `早到失败后重投补查成功（analyzeState=${rec1.analyzeState}）`);

    // ==========================================================
    section('2. 同 URL 重复投递：O(1) 拦截，零下载零新记录');
    const before2 = await fetchCount();
    const recBefore2 = await evalJs(`capturedImages.length`);
    await evalJs(`__dispatchCaptured([0,1,2].map(i => ({ url: ${JSON.stringify(M('copy_new.jpg'))}, type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 3 + i })))`);
    await sleep(700);
    assert(await evalJs(`capturedImages.length`) === recBefore2, `重复投递不新建记录（${recBefore2}）`);
    assert((await fetchCount()) === before2, `重复投递零网络请求`);
    assert(await evalJs(`IncrementalDedup.stats.urlHits`) === 4, `URL 命中拦截计数 = 4（copy_new 重投 1 + 本段 3 次，实际 ${await evalJs('IncrementalDedup.stats.urlHits')}）`);

    // ==========================================================
    section('3. 批内重复并发：同内容多 URL 全部归入历史实体');
    await evalJs(`__dispatchCaptured([
      { url: ${JSON.stringify(M('dupx.jpg'))}, type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 10 },
      { url: ${JSON.stringify(M('dupx.jpg'))}, type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 11 },
    ])`);
    fs.copyFileSync(path.join(MEDIA_DIR, 'dupx.jpg'), path.join(MEDIA_DIR, 'dupx_b.jpg'));
    await evalJs(`__dispatchCaptured([{ url: ${JSON.stringify(M('dupx_b.jpg'))}, type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 12 }])`);
    assert(await waitIncrementalIdle(), '批内重复处理收敛');
    const dupxRecords = await evalJs(`capturedImages.filter(i => i.url.includes('dupx')).length`);
    assert(dupxRecords === 2, `同 URL 重复投递被拦截（dupx 记录 2 条，实际 ${dupxRecords}）`);
    const dupxAllHidden = await evalJs(`capturedImages.filter(i => i.url.includes('dupx')).every(i => i.dupState === 'hidden')`);
    assert(dupxAllHidden, `重编码副本（q60）视觉匹配 + 同字节副本精确匹配，全部自动隐藏不新增卡片`);
    const contentAVisible = await evalJs(`capturedImages.filter(i => ['base_s.jpg','copy_a.jpg','dupx.jpg','dupx_b.jpg'].some(f => i.url.endsWith(f)) && i.dupState !== 'hidden').length`);
    assert(contentAVisible === 1, `场景 A 内容仍只有 1 个可见实体（实际 ${contentAVisible}）`);

    // ==========================================================
    section('4. 缩略图变体晚到（早到补查）：精确匹配归组，不新增卡片');
    await evalJs(`__dispatchCaptured([{ url: ${JSON.stringify(M('thumb_s2.jpg'))}, type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 20 }])`);
    await sleep(1200);
    fs.copyFileSync(path.join(MEDIA_DIR, 'thumb_s.jpg'), path.join(MEDIA_DIR, 'thumb_s2.jpg'));
    await evalJs(`__dispatchCaptured([{ url: ${JSON.stringify(M('thumb_s2.jpg'))}, type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 21 }])`);
    assert(await waitIncrementalIdle(), '缩略图变体处理收敛');
    const thumbRec = await evalJs(`capturedImages.find(i => i.url.includes('thumb_s2'))`);
    assert(thumbRec.analyzeState === 'ok', `早到失败重投补查成功`);
    assert(thumbRec.dupState === 'hidden', `缩略图变体自动隐藏（dupState=${thumbRec.dupState}）`);

    // ==========================================================
    section('5. 高清版本晚到：自动切换推荐，实体不新增');
    const visibleBefore5 = await evalJs(`capturedImages.filter(i => i.dupState !== 'hidden').length`);
    await evalJs(`__dispatchCaptured([{ url: ${JSON.stringify(M('base_hd.jpg'))}, type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 30 }])`);
    assert(await waitIncrementalIdle(), '高清晚到处理收敛');
    const hdRec = await evalJs(`capturedImages.find(i => i.url.includes('base_hd'))`);
    assert(hdRec.analyzeState === 'ok', `高清版本取得指纹`);
    assert(!hdRec.dupState, `更高清版本成为可见展示实体`);
    assert(hdRec.width === 1600, `新实体为高清版本（${hdRec.width}×${hdRec.height}）`);
    const oldRec = await evalJs(`capturedImages.find(i => i.url.endsWith('base_s.jpg'))`);
    assert(oldRec.dupState === 'hidden', `旧低清推荐自动退位隐藏`);
    const visibleAfter5 = await evalJs(`capturedImages.filter(i => i.dupState !== 'hidden').length`);
    assert(visibleAfter5 === visibleBefore5, `实体卡片数不变（${visibleBefore5} → ${visibleAfter5}）`);

    // ==========================================================
    section('6. 唯一新照片正常新增 + 大幅裁剪不误隐藏');
    await evalJs(`__dispatchCaptured([
      { url: ${JSON.stringify(M('photo_new.jpg'))}, type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 40 },
      { url: ${JSON.stringify(M('crop_new.jpg'))}, type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 41 },
    ])`);
    assert(await waitIncrementalIdle(), '新照片/裁剪样本处理收敛');
    const newRec = await evalJs(`capturedImages.find(i => i.url.includes('photo_new'))`);
    assert(newRec.analyzeState === 'ok' && !newRec.dupState, `唯一新照片正常可见（新实体）`);
    const cropRec = await evalJs(`capturedImages.find(i => i.url.includes('crop_new'))`);
    assert(cropRec.analyzeState === 'ok' && !cropRec.dupState, `大幅裁剪保持可见（实测 pHash 距离 35 > 疑似阈值 22，判非重复；防误判）`);

    // ==========================================================
    section('7. 下载失败：自动限次重试，记录保留、不阻塞');
    const before7 = await fetchCount();
    await evalJs(`__dispatchCaptured([{ url: ${JSON.stringify(M('ghost_404.jpg'))}, type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 50 }])`);
    await waitIncrementalIdle();
    await sleep(6000); // 覆盖自动重试窗口（retryDelayMs=5000）
    await waitIncrementalIdle();
    const ghost = await evalJs(`capturedImages.find(i => i.url.includes('ghost_404'))`);
    assert(!!ghost, `失败记录保留（不删除）`);
    assert(ghost.analyzeState === 'fetch-failed', `状态标记 fetch-failed（实际 ${ghost.analyzeState}）`);
    const ghostFetches = (await fetchCount()) - before7;
    assert(ghostFetches === 2, `失败限次重试：恰好初次 + 1 次自动重试（实际 ${ghostFetches}）`);
    assert(ghost.dupState !== 'hidden', `失败记录不等同重复（保持可见）`);

    // ==========================================================
    section('8. 大批量滚动捕获：有界队列、全部收敛、冗余全部隐藏');
    const before8 = await fetchCount();
    const batch = [];
    for (let i = 2; i < 8; i++) batch.push({ url: M(`scroll_u${i}.jpg`), type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 100 + i });
    for (const f of ['roll_d1.jpg', 'roll_d2.jpg', 'roll_d3.jpg', 'roll_d4.jpg', 'roll_d5.jpg']) {
      batch.push({ url: M(f), type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 200 });
    }
    await evalJs(`__dispatchCaptured(${JSON.stringify(batch)})`);
    assert(await waitIncrementalIdle(), `批量（${batch.length} 条投递）队列收敛`);
    const rollHidden = await evalJs(`capturedImages.filter(i => i.url.includes('roll_d') && i.dupState === 'hidden').length`);
    assert(rollHidden === 5, `滚动批次 5 张同内容副本全部精确匹配自动隐藏（实际 ${rollHidden}）`);
    const newUnique = await evalJs(`capturedImages.filter(i => /scroll_u[2-7]/.test(i.url) && i.dupState !== 'hidden').length`);
    assert(newUnique === 6, `6 张唯一新图正常可见（实际 ${newUnique}）`);
    const queuePeak = await evalJs(`IncrementalDedup.stats.queuePeak`);
    assert(queuePeak <= 600, `队列有界（峰值 ${queuePeak} ≤ 600）`);
    const batchFetches = (await fetchCount()) - before8;
    assert(batchFetches === 11, `批量网络请求恰为新 URL 数 11（6 唯一 + 5 重复副本不同 URL 各算一次指纹；实际 ${batchFetches}）`);
    const rendered8 = await evalJs(`document.querySelectorAll('#images-list .grid-item').length`);
    const visible8 = await evalJs(`capturedImages.filter(i => i.dupState !== 'hidden').length`);
    assert(rendered8 === visible8, `渲染与可见记录一致（${rendered8}/${visible8}）`);

    // ==========================================================
    section('9. 改造效果统计（真实计数，重开前快照）');
    const stats = await evalJs(`IncrementalDedup.stats`);
    const totalRecs = await evalJs(`capturedImages.length`);
    const totalHidden = await evalJs(`capturedImages.filter(i => i.dupState === 'hidden').length`);
    const totalFetch = await fetchCount();
    console.log(`  📊 记录 ${totalRecs} 张（隐藏冗余 ${totalHidden}，可见实体 ${totalRecs - totalHidden}）`);
    console.log(`  📊 网络请求总计 ${totalFetch} 次（历史建立 10 + 各场景新 URL + 404 初次/重试）`);
    console.log(`  📊 SHA×${stats.shaComputed} pHash×${stats.phashComputed} · 指纹命中去重 ${stats.linkedBySha + stats.linkedByVisual}（精确 ${stats.linkedBySha}/视觉 ${stats.linkedByVisual}）`);
    console.log(`  📊 URL 命中拦截 ${stats.urlHits} 次（0 下载 0 计算） · 字节缓存命中 ${stats.cacheHits}`);
    console.log(`  📊 队列峰值 ${stats.queuePeak} · 平均 ${Math.round(stats.totalMs / Math.max(1, stats.processed))}ms/张 · 失败 ${stats.failures}（自动重试 ${stats.autoRetries}）`);
    assert(stats.linkedBySha + stats.linkedByVisual >= 10, `指纹命中去重 ≥10（精确${stats.linkedBySha}+视觉${stats.linkedByVisual}）`);
    assert(stats.urlHits >= 4, `URL 拦截 ≥4 次`);
    assert(stats.phashComputed >= 3, `pHash 仅对新候选计算（≥3，历史 10 张未重算）`);
    assert(totalFetch < totalRecs + 12, `网络请求 ${totalFetch} < 记录数+12（请求开销受控）`);
    const fetchDist = await evalJs(`__fetchCalls.reduce((m,u)=>{const k=u.split('/').pop();m[k]=(m[k]||0)+1;return m;},{})`);
    console.log(`  🔍 fetch 分布: ${JSON.stringify(fetchDist)}`);
    const retryDump = await evalJs(`capturedImages.filter(i=>i.dedupRetries).map(i=>i.url.split('/').pop()+':'+i.analyzeState+':r'+i.dedupRetries).join(', ')`);
    console.log(`  🔍 重试记录: ${retryDump || '(无)'}`);

    // ==========================================================
    section('10. 重开 popup：持久化恢复 + 历史指纹继续匹配');
    await openPopup(); // 同 tab 重新导航（sessionStorage 持久化生效）
    const base10 = await fetchCount(); // 新会话计数从 0 起
    assert(await waitIncrementalIdle(), '重开后增量队列收敛');
    const reopenFetches = (await fetchCount()) - base10;
    assert(reopenFetches === 0, `重开零重复下载（已完成记录全部走持久化指纹；新增请求 ${reopenFetches}）`);
    const reopenHidden = await evalJs(`capturedImages.filter(i => i.dupState === 'hidden').length`);
    assert(reopenHidden === totalHidden, `隐藏状态持久化一致（${reopenHidden}）`);
    assert(await evalJs(`dedupIndex.byUrl.size`) === totalRecs, `内存索引重建完整（byUrl=${await evalJs('dedupIndex.byUrl.size')}/${totalRecs}）`);
    // 重开后新捕获 → 仍匹配历史指纹
    fs.copyFileSync(path.join(MEDIA_DIR, 'base_s.jpg'), path.join(MEDIA_DIR, 'copy_reopen.jpg'));
    await evalJs(`__dispatchCaptured([{ url: ${JSON.stringify(M('copy_reopen.jpg'))}, type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 300 }])`);
    assert(await waitIncrementalIdle(), '重开后新捕获收敛');
    const reopenDup = await evalJs(`capturedImages.find(i => i.url.includes('copy_reopen')).dupState`);
    assert(reopenDup === 'hidden', `重开后新副本匹配历史指纹自动隐藏`);

    // ==========================================================
    section('11. 重复手动查重幂等 + 下载/恢复不回退');
    const before11 = await fetchCount();
    const failedBeforeManual = await evalJs(`capturedImages.filter(i => i.analyzeState === 'fetch-failed').length`);
    for (let round = 0; round < 2; round++) {
      await evalJs(`runImageDedupAnalysis()`);
      for (let i = 0; i < 120; i++) { if (await evalJs('dedupAnalysisState') === 'done') break; await sleep(300); }
    }
    const manualFetches = (await fetchCount()) - before11;
    // 手动查重 = 补查全部失败候选（每轮各 ≤1 次请求）+ 幂等跳过已完成项
    assert(manualFetches <= failedBeforeManual * 2,
      `两次手动查重仅补查失败候选（${manualFetches} ≤ 失败 ${failedBeforeManual} × 2 轮）`);
    const recovered = await evalJs(`capturedImages.filter(i => i.analyzeState === 'ok').length`);
    const totalNow = await evalJs(`capturedImages.length`);
    const failDump = await evalJs(`capturedImages.filter(i => i.analyzeState === 'fetch-failed').map(i => i.url.split('/').pop() + ' → ' + (i.fetchError || '?')).join(' | ')`);
    console.log(`  🔍 手动补查后仍失败: ${failDump || '(无)'}`);
    assert(recovered === totalNow - 1, `手动查重补查恢复失败候选（ok ${recovered}/${totalNow}，仅 404 图保留失败态）`);
    await evalJs(`downloadAll('images')`);
    await sleep(800);
    const dl = await evalJs(`__downloads`);
    const hiddenUrls = await evalJs(`capturedImages.filter(i => i.dupState === 'hidden').map(i => i.url)`);
    const leaked = hiddenUrls.filter((u) => dl.includes(u));
    assert(leaked.length === 0, `批量下载跳过全部隐藏副本（泄漏 ${leaked.length}）`);
    // 恢复一张 + dupRestored 保护
    await evalJs(`
      (() => {
        const m = capturedImages.find(i => i.url.includes('roll_d1'));
        if (m) { delete m.dupState; m.dupRestored = true; saveCapturedData(); }
        return !!m;
      })()
    `);
    fs.copyFileSync(path.join(MEDIA_DIR, 'base_s.jpg'), path.join(MEDIA_DIR, 'copy_after_restore.jpg'));
    await evalJs(`__dispatchCaptured([{ url: ${JSON.stringify(M('copy_after_restore.jpg'))}, type: 'image/jpeg', size: '', requestHeaders: null, timestamp: 400 }])`);
    assert(await waitIncrementalIdle(), '恢复后新副本处理收敛');
    const restoredRec = await evalJs(`capturedImages.find(i => i.url.includes('roll_d1'))`);
    assert(!restoredRec.dupState, `用户恢复的副本不被再次自动隐藏（dupRestored 保护）`);
    const hdVisible = await evalJs(`capturedImages.find(i => i.url.includes('base_hd') && i.dupState !== 'hidden')`);
    const afterRestoreVisible = await evalJs(`capturedImages.filter(i => i.url.includes('copy_after_restore') && i.dupState !== 'hidden').length`);
    assert(!!hdVisible && afterRestoreVisible === 0, `推荐实体（高清版）仍可见；恢复后新副本仍隐藏（${afterRestoreVisible}）`);

    console.log(`\n════════════════════════════════════════`);
    console.log(`结果: ${passed} 通过, ${failed} 失败`);
    console.log(`════════════════════════════════════════`);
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
