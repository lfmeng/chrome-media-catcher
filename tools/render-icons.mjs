#!/usr/bin/env node
/**
 * 图标渲染脚本：icons/icon.svg → icons/icon16/48/128.png
 *
 * 使用 Chrome for Testing（Playwright 缓存构建）通过 CDP 渲染：
 * - SVG 矢量栅格化，各尺寸都清晰
 * - Emulation.setDefaultBackgroundColorOverride 透明 → PNG 带 Alpha 通道，
 *   圆角外完全透明（修复旧 Pillow 脚本输出 RGB 导致的白色圆角"白边"）
 *
 * 运行：node render-icons.mjs
 */
'use strict';

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname)); // tools/ 的父级 = 项目根
const SVG_PATH = path.join(ROOT, 'icons', 'icon.svg');
const CHROME = '~/Library/Caches/ms-playwright/chromium-1248/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const SIZES = [16, 48, 128];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connectWs(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('WS 连接失败')); });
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

async function main() {
  const svg = fs.readFileSync(SVG_PATH, 'utf8');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-icons-'));
  const chromeProc = spawn(CHROME, [
    '--headless=new', // 渲染 PNG 不需要扩展 UI，headless 即可
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--hide-scrollbars', '--no-first-run', '--disable-gpu',
    '--window-size=400,400',
    'about:blank',
  ], { stdio: 'ignore' });

  try {
    let port = null;
    for (let i = 0; i < 50; i++) {
      const f = path.join(userDataDir, 'DevToolsActivePort');
      if (fs.existsSync(f)) { port = fs.readFileSync(f, 'utf8').split('\n')[0].trim(); break; }
      await sleep(300);
    }
    if (!port) throw new Error('Chrome 启动超时');

    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const tab = list.find((t) => t.type === 'page');
    const page = await connectWs(tab.webSocketDebuggerUrl);
    await page.send('Page.enable');
    // 🔥 页面背景完全透明 → 截图 PNG 保留 Alpha 通道（圆角外透明，无白边）
    await page.send('Emulation.setDefaultBackgroundColorOverride', {
      color: { r: 0, g: 0, b: 0, a: 0 },
    });

    for (const size of SIZES) {
      const sizedSvg = svg.replace('width="512" height="512"', `width="${size}" height="${size}"`);
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent;}</style></head><body>${sizedSvg}</body></html>`;
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
      await page.send('Page.navigate', { url: dataUrl });
      await sleep(500);
      const shot = await page.send('Page.captureScreenshot', {
        format: 'png',
        clip: { x: 0, y: 0, width: size, height: size, scale: 1 },
      });
      const out = path.join(ROOT, 'icons', `icon${size}.png`);
      fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
      console.log(`✅ 已生成 ${out} (${size}x${size})`);
    }
  } finally {
    chromeProc.kill('SIGKILL');
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  console.log('完成');
}

main().catch((e) => {
  console.error('渲染失败:', e.message);
  process.exit(2);
});
