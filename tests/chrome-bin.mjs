// Chrome 可执行文件探测（测试与图标渲染工具共用）。
// 优先级：CHROME_BIN 环境变量 > 系统 Chrome > Playwright 缓存中的 Chrome for Testing（取最高版本）。
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function findChromeBin() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;

  // Chrome for Testing（Playwright 缓存布局，取最高版本；与 E2E 隔离环境一致）
  const cacheRoot = process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Caches', 'ms-playwright')
    : join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(cacheRoot)) {
    const versions = readdirSync(cacheRoot)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.slice('chromium-'.length)) - Number(a.slice('chromium-'.length)));
    const archDirs = process.platform === 'darwin'
      ? ['chrome-mac-x64', 'chrome-mac-arm64', 'chrome-mac']
      : ['chrome-linux', 'chrome-linux64'];
    for (const ver of versions) {
      for (const arch of archDirs) {
        const bin = process.platform === 'darwin'
          ? join(cacheRoot, ver, arch, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
          : join(cacheRoot, ver, arch, 'chrome');
        if (existsSync(bin)) return bin;
      }
    }
  }

  const systemCandidates = process.platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ]
    : [
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
      ];
  for (const p of systemCandidates) {
    if (existsSync(p)) return p;
  }

  throw new Error('未找到 Chrome 可执行文件；请安装 Chrome，或通过 CHROME_BIN 环境变量指定路径');
}
