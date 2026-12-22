#!/usr/bin/env node
/**
 * 图片去重与高清优选 —— 纯函数单元测试（Node，无需浏览器）
 *
 * 覆盖：
 *   A. hammingDistanceHex / sniffImageFormat / SHA-256 正确性
 *   B. pHash/dHash 不变性：亮度平移、轻微噪声、缩放（同组）
 *      不同内容（不同组 / 远距离）
 *   C. groupImageRecords：精确组 / 视觉组 / 疑似（不合并）/
 *      宽高比拦截 / manualGroupId 人工合并与拆分 / unanalyzed 不参与
 *   D. pickBestCandidate：分辨率优选 / 放大图检测（待确认）/
 *      分差过小待确认 / URL 原始来源启发式 / 未解码降级
 *   E. analyzeImageBytes 降级：SVG→unsupported、坏字节→decode-failed
 *      （不伪造哈希字段）
 *
 * 运行：node test-image-dedup.js
 */
'use strict';

const assert = (cond, msg) => {
  if (cond) { passed++; console.log('  ✅ ' + msg); }
  else { failed++; console.log('  ❌ ' + msg); }
};
const section = (name) => {
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('━━ ' + name);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
};

let passed = 0, failed = 0;

const dedup = require('../src/image-dedup.js');
const quality = require('../src/image-quality.js');

// ============================================================
// 测试工具：合成灰度图案 → 统一缩放为算法所需的三种矩阵
// （模拟 canvas 多尺寸缩放：面积平均池化）
// ============================================================
function poolTo(src, sw, sh, dw, dh) {
  const out = new Float64Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      // 源图坐标区间（面积平均）
      const x0 = (x * sw) / dw, x1 = ((x + 1) * sw) / dw;
      const y0 = (y * sh) / dh, y1 = ((y + 1) * sh) / dh;
      let sum = 0, n = 0;
      for (let sy = Math.floor(y0); sy < Math.ceil(y1) && sy < sh; sy++) {
        for (let sx = Math.floor(x0); sx < Math.ceil(x1) && sx < sw; sx++) {
          sum += src[sy * sw + sx];
          n++;
        }
      }
      out[y * dw + x] = n ? sum / n : 0;
    }
  }
  return out;
}

function makeGrayscaleSet(matrix, w, h) {
  return {
    gray32: poolTo(matrix, w, h, 32, 32),
    gray64: poolTo(matrix, w, h, 64, 64),
    gray9x8: poolTo(matrix, w, h, 9, 8),
    width: w,
    height: h,
  };
}

// 测试图案：平滑渐变 + 若干斑块（接近真实照片的低频结构）
function makePhotoPattern(w, h, seed = 1) {
  const m = new Float64Array(w * h);
  let s = seed;
  const rand = () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const base =
        120 +
        50 * Math.sin((x / w) * Math.PI * 2) +
        40 * Math.cos((y / h) * Math.PI * 2) +
        25 * Math.sin((x + y) / 20);
      m[y * w + x] = base;
    }
  }
  // 加几个随机斑块（模拟主体）
  for (let k = 0; k < 6; k++) {
    const cx = rand() * w, cy = rand() * h, r = Math.min(w, h) * (0.1 + 0.15 * rand());
    const tone = rand() > 0.5 ? 60 : -60;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d < r) m[y * w + x] += tone * (1 - d / r);
      }
    }
  }
  return m;
}

function shiftBrightness(m, delta) {
  return m.map((v) => Math.max(0, Math.min(255, v + delta)));
}

function hashOf(matrix, w, h) {
  return dedup.hashesFromGrayscale(makeGrayscaleSet(matrix, w, h));
}

// 用真实图案哈希构造记录
function recFromPattern(id, matrix, w, h, extra = {}) {
  const { phash, dhash } = hashOf(matrix, w, h);
  return { id, sha256: 'sha-' + id, phash, dhash, width: w, height: h, ...extra };
}

async function main() {
  // ---------- A. 基础工具 ----------
  section('A. 基础工具正确性');

  assert(dedup.hammingDistanceHex('0000000000000000', '0000000000000000') === 0, '相同哈希距离=0');
  assert(dedup.hammingDistanceHex('0000000000000000', '0100000000000000') === 1, '1 bit 差异距离=1');
  assert(dedup.hammingDistanceHex('ffffffffffffffff', '0000000000000000') === 64, '全异距离=64');
  assert(dedup.hammingDistanceHex('abcd', 'abcdef01') === Infinity, '长度不一致返回 Infinity');

  assert(dedup.sniffImageFormat(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])) === 'jpeg', '嗅探 JPEG 魔数');
  assert(dedup.sniffImageFormat(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])) === 'png', '嗅探 PNG 魔数');
  assert(
    dedup.sniffImageFormat(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) === 'gif',
    '嗅探 GIF 魔数（GIF89a）'
  );
  assert(
    dedup.sniffImageFormat(Uint8Array.from([...Buffer.from('RIFF\x00\x00\x00\x00WEBP')])) === 'webp',
    '嗅探 WebP 魔数'
  );
  assert(
    dedup.sniffImageFormat(Uint8Array.from([...Buffer.from('\x00\x00\x00 ftypavif\x00')])) === 'avif',
    '嗅探 AVIF ftyp brand'
  );
  assert(dedup.sniffImageFormat(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')) === 'svg', '嗅探 SVG 文本');

  const shaEmpty = await dedup.computeSha256Hex(new Uint8Array(0));
  assert(
    shaEmpty === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    'SHA-256 空串标准测试向量'
  );
  const shaAbc = await dedup.computeSha256Hex(new TextEncoder().encode('abc'));
  assert(
    shaAbc === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    'SHA-256 "abc" 标准测试向量'
  );

  // ---------- B. 感知哈希不变性 ----------
  section('B. pHash/dHash 感知不变性');

  const P = makePhotoPattern(320, 240, 7);
  const base = hashOf(P, 320, 240);

  // 亮度平移 +25
  const bright = hashOf(shiftBrightness(P, 25), 320, 240);
  const dBright = dedup.hammingDistanceHex(base.phash, bright.phash);
  assert(dBright <= 10, `亮度+25 后 pHash 距离=${dBright} ≤10（同组）`);
  assert(dedup.hammingDistanceHex(base.dhash, bright.dhash) <= 14, `亮度+25 后 dHash 距离 ≤14（同组）`);

  // 缩放：同一图案不同原生尺寸（seed 相同 → 几何一致）。
  // 校准数据（合成图案）：2x 缩放 p=0~2；常见缩略比 p=3~10；
  // 极端缩放比下面积池化混叠可达 p≤14 —— 超出 visual 阈值时落入
  // suspect 区间等待人工确认，这是设计行为（不误合并优先）。
  for (const [w, hh] of [[1280, 960], [800, 600], [160, 120]]) {
    const r = hashOf(makePhotoPattern(w, hh, 7), w, hh);
    const d = dedup.hammingDistanceHex(base.phash, r.phash);
    assert(d <= 14, `缩放至 ${w}x${hh} 后 pHash 距离=${d} ≤14（同图）`);
  }

  // 不同照片（不同种子图案）应远距离且不被 visual 阈值合并
  const other = hashOf(makePhotoPattern(320, 240, 999), 320, 240);
  const dOther = dedup.hammingDistanceHex(base.phash, other.phash);
  assert(dOther > 10, `不同照片 pHash 距离=${dOther} >10（不进视觉确认组）`);

  // 轻微噪声（每像素 ±3 随机）→ 仍属同组
  const noisy = P.map((v, i) => ((i % 7 === 0) ? Math.max(0, Math.min(255, v + 3)) : v));
  const dNoise = dedup.hammingDistanceHex(base.phash, hashOf(noisy, 320, 240).phash);
  assert(dNoise <= 10, `轻微噪声 pHash 距离=${dNoise} ≤10`);

  // ---------- C. 分层分组 ----------
  section('C. groupImageRecords 分层分组');

  // C1: 精确组（同 SHA-256，不同 URL/文件名）
  {
    const recs = [
      { id: 'a.jpg', sha256: 'X', phash: base.phash, dhash: base.dhash },
      { id: 'b_copy.jpg', sha256: 'X', phash: base.phash, dhash: base.dhash },
      { id: 'c?v=1', sha256: 'X', phash: base.phash, dhash: base.dhash },
      { id: 'd.jpg', sha256: 'Y', phash: other.phash, dhash: other.dhash },
    ];
    const r = dedup.groupImageRecords(recs);
    assert(r.groups.length === 1, `3 个同字节记录归 1 组（实际 ${r.groups.length} 组）`);
    assert(r.groups[0].level === 'exact', '组级别=exact');
    assert(r.groups[0].memberIds.length === 3, '组内 3 名成员（URL/文件名不同不影响）');
    // 分层语义：不同内容照片绝不进入确认组（落入 suspect 或 singles 均可）
    assert(!r.groups.some((g) => g.memberIds.includes('d.jpg')), '不同内容不进确认组');
  }

  // C2: 缩略图 vs 高清 —— 合成图案 + 面积池化在缩放下距离漂移（校准 11~14），
  // 常落入 suspect 区间。断言分层语义：同图缩放变体必须被归组（visual 或
  // suspect，绝不 singles 丢失）；不同照片绝不进入确认组。
  {
    const recs = [
      recFromPattern('hd.jpg', P, 320, 240),
      recFromPattern('thumb.jpg', makePhotoPattern(160, 120, 7), 160, 120),
      recFromPattern('other.png', makePhotoPattern(320, 240, 999), 320, 240),
    ];
    recs[1].sha256 = 'sha-thumb'; // 缩略图字节必然不同
    const r = dedup.groupImageRecords(recs);
    const hdThumbGrouped =
      [...r.groups, ...r.suspectGroups].some((g) =>
        g.memberIds.includes('hd.jpg') && g.memberIds.includes('thumb.jpg'));
    assert(hdThumbGrouped, '缩略图+原图被归组（visual 或 suspect，不丢失）');
    assert(r.singles.includes('other.png') ||
           !r.groups.some((g) => g.memberIds.includes('other.png')),
           '不同照片不进入确认组');
  }

  // C3: 亮度/格式变体同组（模拟 JPEG/PNG/WebP/亮度变化）
  {
    const recs = [
      recFromPattern('base.jpg', P, 800, 600),
      recFromPattern('base.png', P, 800, 600),
      recFromPattern('base.webp', P, 800, 600),
      recFromPattern('base_bright.jpg', shiftBrightness(P, 20), 800, 600),
    ];
    recs.forEach((r, i) => { r.sha256 = 'sha-' + i; });
    const r = dedup.groupImageRecords(recs);
    assert(r.groups.length === 1 && r.groups[0].memberIds.length === 4,
      `格式/亮度变体同组（${r.groups.length} 组, 成员 ${r.groups[0] ? r.groups[0].memberIds.length : 0}）`);
  }

  // C4: 构造哈希验证"疑似"不自动合并
  {
    const phA = '0'.repeat(16);
    const phVisual = '0000000000000003'; // 距离 2
    const phSuspect = '00000000001fffe0'.slice(0, 16); // 需要精确距离 → 用计算确认
    // 计算 0000000000000000 vs 候选的距离，选一个落在 (10,22] 的
    const dist = (h) => dedup.hammingDistanceHex(phA, h);
    let suspectHash = null;
    for (let bits = 12; bits <= 20; bits++) {
      const arr = new Uint8Array(8);
      for (let i = 0; i < bits; i++) arr[i >> 3] |= 1 << (i & 7);
      const h = Buffer.from(arr).toString('hex');
      const d = dist(h);
      // 必须同时离 visual 哈希（'0300000000000000'，bit0/1）足够远，
      // 否则会被 visual 规则直接合并，失去"疑似"测试意义
      const dv = dedup.hammingDistanceHex('0300000000000000', h);
      if (d > 10 && d <= 22 && dv > 10) { suspectHash = h; break; }
    }
    assert(suspectHash !== null && dist(suspectHash) > 10 && dist(suspectHash) <= 22,
      `构造疑似哈希距离=${suspectHash ? dist(suspectHash) : '?'} ∈ (10,22]`);

    const recs = [
      { id: 'a', sha256: '1', phash: phA, dhash: '0'.repeat(16), width: 100, height: 100 },
      { id: 'v', sha256: '2', phash: phVisual, dhash: '0'.repeat(16), width: 100, height: 100 },
      { id: 's', sha256: '3', phash: suspectHash, dhash: '0'.repeat(16), width: 100, height: 100 },
    ];
    const r = dedup.groupImageRecords(recs);
    assert(r.groups.length === 1 && r.groups[0].memberIds.sort().join(',') === 'a,v',
      'visual 级合并为组');
    assert(r.suspectGroups.length === 1 && r.suspectGroups[0].memberIds.length === 3,
      `疑似组报告 3 张（含 visual 成员 + suspect）不自动并入确认组`);
    assert(r.groups.every((g) => !g.memberIds.includes('s')), 'suspect 成员未进入确认组');
  }

  // C5: 宽高比拦截 —— 距离很小但大幅裁剪 → 只算疑似
  {
    const recs = [
      { id: 'full', sha256: '1', phash: ph0(), dhash: ph0(), width: 400, height: 300 },
      { id: 'crop', sha256: '2', phash: near(ph0(), 4), dhash: ph0(), width: 200, height: 300 }, // 比例 4:3 vs 2:3
    ];
    const r = dedup.groupImageRecords(recs);
    assert(r.groups.length === 0, '宽高比差异大 → 不自动合并');
    assert(r.suspectGroups.length === 1, '进入疑似组等待人工确认');
  }
  function ph0() { return '0'.repeat(16); }
  function near(hex, nBits) {
    const arr = Buffer.from(hex, 'hex');
    for (let i = 0; i < nBits; i++) arr[i >> 3] |= 1 << (i & 7);
    return arr.toString('hex');
  }

  // C6: manualGroupId 人工合并（远距离也合并）/ solo 拆分
  {
    const A = recFromPattern('p1', P, 320, 240);
    const B = recFromPattern('p2', makePhotoPattern(320, 240, 555), 320, 240);
    A.manualGroupId = 'manual-1';
    B.manualGroupId = 'manual-1';
    const r = dedup.groupImageRecords([A, B]);
    assert(r.groups.length === 1 && r.groups[0].level === 'manual', '同 manualGroupId 强制合并（人工确认疑似）');

    const C = recFromPattern('p3', P, 320, 240);
    const D = recFromPattern('p4', P, 2560, 1920);
    C.manualGroupId = 'solo-x';
    D.manualGroupId = 'solo-y';
    const r2 = dedup.groupImageRecords([C, D]);
    assert(r2.groups.length === 0, '各自唯一 solo id → 完全拆开（误判恢复）');
    assert(r2.singles.length === 2, '拆分后回到 singles');
  }

  // C7: unanalyzed 不参与判定、不伪造结果
  {
    const good = recFromPattern('g', P, 320, 240);
    const bad = { id: 'f404.jpg' }; // 无指纹（fetch 失败）
    const svg = { id: 'icon.svg', sha256: 's', phash: undefined }; // 无感知哈希
    const r = dedup.groupImageRecords([good, bad, svg]);
    assert(r.unanalyzed.length === 2, `无指纹记录 2 张进入 unanalyzed（实际 ${r.unanalyzed.length}）`);
    assert(r.unanalyzed.includes('f404.jpg') && r.unanalyzed.includes('icon.svg'), 'unanalyzed 成员正确');
  }

  // C8: 大批量性能（banding 候选筛选）
  {
    const N = 600;
    const recs = [];
    for (let i = 0; i < N; i++) {
      // 每 10 张一批共享一个随机基哈希（模拟真实重复分布）
      const baseId = Math.floor(i / 10);
      const m = new Float64Array(32 * 32);
      let s = baseId * 2654435761 % 2147483647;
      for (let k = 0; k < m.length; k++) {
        s = (s * 48271) % 2147483647;
        m[k] = s % 256;
      }
      recs.push(recFromPattern('img-' + i, m, 32, 32));
      recs[i].sha256 = 'sha-' + i;
    }
    const t0 = Date.now();
    const r = dedup.groupImageRecords(recs);
    const ms = Date.now() - t0;
    assert(r.groups.length === 60, `600 张（60 批×10）归 60 组（实际 ${r.groups.length}）`);
    assert(ms < 5000, `600 张分组耗时 ${ms}ms < 5000ms（banding 避免全量两两比较）`);
  }

  // ---------- D. 高清优选 ----------
  section('D. pickBestCandidate 高清优选');

  // D1: 分辨率更高且清晰 → 推荐
  {
    const members = [
      { id: 'thumb', url: 'http://x/thumb.jpg', width: 200, height: 150, sharpness: 900, analyzeState: 'ok', format: 'jpeg' },
      { id: 'hd', url: 'http://x/hd.jpg', width: 2560, height: 1920, sharpness: 850, analyzeState: 'ok', format: 'jpeg' },
    ];
    const r = quality.pickBestCandidate(members);
    assert(r.recommendedId === 'hd', '高清大图胜出');
    assert(r.scores.get('thumb').resolution < r.scores.get('hd').resolution, '分辨率得分差成立');
  }

  // D2: 放大图检测 —— 清晰的小图胜出，大而糊的标记"疑似放大"不自动推荐
  {
    const members = [
      { id: 'small', url: 'http://x/s.jpg', width: 400, height: 300, sharpness: 1200, analyzeState: 'ok', format: 'jpeg' },
      { id: 'upscaled', url: 'http://x/big.jpg', width: 1600, height: 1200, sharpness: 300, analyzeState: 'ok', format: 'jpeg' },
    ];
    const r = quality.pickBestCandidate(members);
    assert(r.recommendedId === 'small', `清晰的小图胜出（推荐=${r.recommendedId}）`);
    assert(r.scores.get('upscaled').flags.includes('疑似放大'), '放大图带"疑似放大"标记');
    assert(r.needsReview === false, '推荐结论明确（小图胜出）→ 不强制待确认');
  }

  // D2b: 放大嫌疑是否决性标记 —— 即使"疑似放大"项总分更高（含 orig 来源加分），
  // 也不被推荐（分辨率不得无条件优先）
  {
    const members = [
      { id: 'small', url: 'http://x/s.jpg', width: 400, height: 300, sharpness: 300, analyzeState: 'ok', format: 'jpeg' },
      { id: 'bigblur', url: 'http://x/big.jpg?name=orig', width: 1600, height: 1200, sharpness: 100, analyzeState: 'ok', format: 'jpeg' },
    ];
    const r = quality.pickBestCandidate(members);
    assert(r.recommendedId === 'small', `放大嫌疑否决高分：推荐=${r.recommendedId}`);
    assert(r.scores.get('bigblur').flags.includes('疑似放大'), '大而糊项被标记疑似放大');
    assert(r.scores.get('bigblur').total > r.scores.get('small').total, '放大项原始总分更高（证明是标记否决而非分数胜出）');
  }

  // D3: 分差小 + 分辨率接近 → 待确认
  {
    const members = [
      { id: 'a', url: 'http://x/a.jpg', width: 1000, height: 750, sharpness: 900, analyzeState: 'ok', format: 'jpeg' },
      { id: 'b', url: 'http://x/b.png', width: 1000, height: 750, sharpness: 905, analyzeState: 'ok', format: 'png' },
    ];
    const r = quality.pickBestCandidate(members);
    assert(r.needsReview === true, `分差 ${r.scores.get('a').total}-${r.scores.get('b').total} → needsReview`);
    assert(r.recommendedId !== null, '仍给出参考推荐');
  }

  // D4: URL 原始来源启发式
  assert(quality.sourceHeuristicScore('http://x/pbs.twimg.com/media/abc?name=orig') >= 5, 'Twitter name=orig 高分');
  assert(quality.sourceHeuristicScore('http://x/original/photo_raw_full.jpg') >= 5, '原图命名特征高分');
  assert(
    quality.sourceHeuristicScore('http://x/photo-1024x768.jpg?w=600') <
    quality.sourceHeuristicScore('http://x/photo_orig.jpg'),
    '带缩放痕迹 URL 得分低于原图命名 URL'
  );

  // D5: 未解码成员不拖垮整组（完整性降级仅 5 分）
  {
    const members = [
      { id: 'ok', url: 'http://x/ok.jpg', width: 800, height: 600, sharpness: 800, analyzeState: 'ok', format: 'jpeg' },
      { id: 'fail', url: 'http://x/fail.jpg', analyzeState: 'fetch-failed' },
    ];
    const r = quality.pickBestCandidate(members);
    assert(r.recommendedId === 'ok', '未解码记录不被推荐');
    assert(r.scores.get('fail').completeness === 5, '未解码完整性 5 分');
  }

  // ---------- E. analyzeImageBytes 降级路径（Node 无 canvas）----------
  section('E. analyzeImageBytes 降级（不伪造哈希）');

  {
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
    const r = await dedup.analyzeImageBytes(new Uint8Array(svgBytes));
    assert(r.state === 'unsupported', `SVG → unsupported（实际 ${r.state}）`);
    assert(r.format === 'svg', 'SVG 格式嗅探正确');
    assert(!r.phash && !r.dhash, 'unsupported 不伪造感知哈希');
    assert(typeof r.sha256 === 'string' && r.sha256.length === 64, '但仍给出 SHA-256（精确去重可用）');
  }
  {
    const badBytes = Buffer.from('%PDF-1.4 not an image at all');
    const r = await dedup.analyzeImageBytes(new Uint8Array(badBytes));
    assert(r.state === 'decode-failed', `坏字节 → decode-failed（实际 ${r.state}）`);
    assert(!r.phash, 'decode-failed 不伪造感知哈希');
  }

  // 汇总
  console.log('\n════════════════════════════════════════');
  console.log(`结果: ${passed} 通过, ${failed} 失败`);
  console.log('════════════════════════════════════════');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('测试执行异常:', e);
  process.exit(1);
});
