// ============================================================
// 图片去重核心（分层：SHA-256 精确 → pHash/dHash 高置信视觉 → 疑似）
// 纯算法模块：无 popup DOM 依赖；浏览器与 Node 测试环境均可用。
//
// 判定等级：
//   exact   —— SHA-256 完全一致（字节级精确重复）
//   visual  —— pHash 距离 ≤ t1 且 dHash 距离 ≤ t1d 且宽高比一致
//              （缩放/转格式/轻压缩/亮度变化后仍稳定命中）
//   suspect —— pHash 距离 ≤ t2 但不满足 visual（疑似：水印/裁剪/局部编辑），
//              只报告给 UI 供人工确认，绝不自动合并隐藏
//   阈值全部可配置（DEFAULT_DEDUP_OPTIONS），不视任何固定值为绝对标准。
//
// 性能：≤ fullPairwiseCap（默认 1200）张直接全量两两（保证召回，约 30ms）；
//       更大批量用双层 banding（8×8bit + 16×4bit）筛候选对，避免无条件 O(n²)。
// ============================================================
(function () {
  'use strict';

  // ---------- 可配置阈值 ----------
  const DEFAULT_DEDUP_OPTIONS = {
    // 高置信视觉重复：pHash 汉明距离上限（0~64）
    phashVisualThreshold: 10,
    // 高置信视觉重复：dHash 汉明距离上限（辅助校验，双哈希同时满足才合并）
    dhashVisualThreshold: 12,
    // 疑似重复：pHash 距离上限（超过则判为非重复）
    phashSuspectThreshold: 22,
    // 宽高比一致性：|ratioA-ratioB|/max ≤ 该值才允许 visual 合并
    // （拦截"距离近但大幅裁剪"的误合并）
    aspectRatioTolerance: 0.15,
    // 全量两两比较的记录数上限（保证召回）；超过后切换 banding 候选筛选
    fullPairwiseCap: 1200,
  };

  // ---------- 工具：字节魔数嗅探真实格式 ----------
  function sniffImageFormat(bytes) {
    const b = bytes;
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
    if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
    if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'gif';
    if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
    // ISOBMFF ftyp box：brand 含 avif/avis → AVIF
    if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
      const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
      if (brand === 'avif' || brand === 'avis') return 'avif';
      return 'isobmff';
    }
    if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'bmp';
    if (b.length >= 4 && b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00) return 'ico';
    // SVG / XML 文本
    if (b.length >= 5) {
      const head = String.fromCharCode(b[0], b[1], b[2], b[3], b[4]).toLowerCase();
      if (head.includes('<svg') || head.includes('<?xml')) return 'svg';
    }
    return 'unknown';
  }

  // ---------- SHA-256（WebCrypto；无法获取字节时不产生任何伪值）----------
  async function computeSha256Hex(bytes) {
    const subtle = (typeof crypto !== 'undefined' && crypto.subtle)
      ? crypto.subtle
      : (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle);
    if (!subtle) throw new Error('WebCrypto 不可用，无法计算 SHA-256');
    const digest = await subtle.digest('SHA-256', bytes);
    return bytesToHex(new Uint8Array(digest));
  }

  function bytesToHex(arr) {
    let s = '';
    for (let i = 0; i < arr.length; i++) s += arr[i].toString(16).padStart(2, '0');
    return s;
  }

  // ---------- 汉明距离（64bit hex，16 字符 = 8 字节）----------
  const POPCOUNT_TABLE = (() => {
    const t = new Uint8Array(256);
    for (let i = 0; i < 256; i++) {
      let c = 0, v = i;
      while (v) { c += v & 1; v >>= 1; }
      t[i] = c;
    }
    return t;
  })();

  // hex → 字节解析缓存（哈希串在分组期间大量重复比较，省去重复 parseInt）
  const HEX_PARSE_CACHE = new Map();
  const HEX_CACHE_LIMIT = 10000;

  function hexToBytes(hex) {
    let cached = HEX_PARSE_CACHE.get(hex);
    if (cached) return cached;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    if (HEX_PARSE_CACHE.size >= HEX_CACHE_LIMIT) HEX_PARSE_CACHE.clear();
    HEX_PARSE_CACHE.set(hex, out);
    return out;
  }

  function hammingDistanceHex(hexA, hexB) {
    if (!hexA || !hexB || hexA.length !== hexB.length) return Infinity;
    const a = hexToBytes(hexA);
    const b = hexToBytes(hexB);
    let d = 0;
    for (let i = 0; i < a.length; i++) d += POPCOUNT_TABLE[a[i] ^ b[i]];
    return d;
  }

  // ---------- 感知哈希：从灰度矩阵计算 pHash(32x32 DCT) + dHash(9x8) ----------
  // gray: Float64Array/Array，长度 w*h，取值 0~255（0,0 左上）
  const PHASH_SIZE = 32;
  const DHASH_W = 9;
  const DHASH_H = 8;

  // 预计算 DCT-II 余弦表（32x32 一次性）
  const DCT_COS = (() => {
    const N = PHASH_SIZE;
    const t = new Float64Array(N * N);
    for (let u = 0; u < N; u++) {
      for (let x = 0; x < N; x++) {
        t[u * N + x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * N));
      }
    }
    return t;
  })();

  function dct2d32x32(pixels) {
    const N = PHASH_SIZE;
    const tmp = new Float64Array(N * N);
    const out = new Float64Array(N * N);
    // 行变换
    for (let y = 0; y < N; y++) {
      for (let u = 0; u < N; u++) {
        let sum = 0;
        for (let x = 0; x < N; x++) sum += pixels[y * N + x] * DCT_COS[u * N + x];
        tmp[y * N + u] = sum;
      }
    }
    // 列变换
    for (let u = 0; u < N; u++) {
      for (let v = 0; v < N; v++) {
        let sum = 0;
        for (let y = 0; y < N; y++) sum += tmp[y * N + u] * DCT_COS[v * N + y];
        out[v * N + u] = sum;
      }
    }
    return out;
  }

  function phashFromGray32(gray32) {
    const dct = dct2d32x32(gray32);
    // 取左上 8x8 低频系数；排除 DC 项(0,0)后与均值比较生成 64bit
    const lows = new Float64Array(64);
    let mean = 0;
    for (let v = 0; v < 8; v++) {
      for (let u = 0; u < 8; u++) {
        const c = dct[v * 32 + u];
        lows[v * 8 + u] = c;
        if (v > 0 || u > 0) mean += c;
      }
    }
    mean /= 63;
    const bits = new Uint8Array(8);
    for (let i = 0; i < 64; i++) {
      if (lows[i] > mean) bits[i >> 3] |= (1 << (i & 7));
    }
    return bytesToHex(bits);
  }

  function dhashFromGray(gray, w, h) {
    // 9x8 → 相邻横向梯度比较 → 64bit
    const bits = new Uint8Array(8);
    let bit = 0;
    for (let y = 0; y < DHASH_H; y++) {
      for (let x = 0; x < DHASH_W - 1; x++) {
        if (gray[y * w + x] < gray[y * w + x + 1]) {
          bits[bit >> 3] |= (1 << (bit & 7));
        }
        bit++;
      }
    }
    return bytesToHex(bits);
  }

  // ---------- 清晰度：64x64 灰度 Laplacian 方差（标准化相对指标）----------
  function laplacianVariance(gray, w, h) {
    let sum = 0, sumSq = 0, n = 0;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const lap = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
        sum += lap;
        sumSq += lap * lap;
        n++;
      }
    }
    if (n === 0) return 0;
    const mean = sum / n;
    return sumSq / n - mean * mean;
  }

  // ---------- 缩略灰度抽取：由调用方提供（浏览器用 canvas，测试可手工构造）----------
  // 约定：返回 { gray32: Float64Array(32*32), gray64: Float64Array(64*64),
  //            gray9x8: Float64Array(9*8), width, height }
  // gray32 用于 pHash；gray64 用于清晰度；gray9x8 用于 dHash。
  function hashesFromGrayscale(grayscale) {
    const phash = phashFromGray32(grayscale.gray32);
    const dhash = dhashFromGray(grayscale.gray9x8, DHASH_W, DHASH_H);
    const sharpness = laplacianVariance(grayscale.gray64, 64, 64);
    return { phash, dhash, sharpness };
  }

  // ---------- 浏览器完整分析管线：字节 → 全套指纹 ----------
  // 返回：
  //   { state:'ok', sha256, width, height, format, phash, dhash, sharpness }
  //   { state:'unsupported', sha256, bytesLength, format }   // SVG 等无位图语义
  //   { state:'decode-failed', sha256, bytesLength, format } // 损坏/浏览器不支持
  //   任何失败都不伪造哈希字段（缺失即缺失）
  async function analyzeImageBytes(bytes) {
    const format = sniffImageFormat(bytes);
    const sha256 = await computeSha256Hex(bytes);
    const base = { sha256, bytesLength: bytes.length, format };

    if (format === 'svg') {
      return { ...base, state: 'unsupported' };
    }

    let bitmap;
    try {
      if (typeof createImageBitmap === 'function') {
        const copy = new Uint8Array(bytes); // 防止外部缓冲区被 detached
        bitmap = await createImageBitmap(new Blob([copy]));
      } else {
        return { ...base, state: 'decode-failed' };
      }
    } catch (e) {
      return { ...base, state: 'decode-failed' };
    }

    try {
      const grayscale = bitmapToGrayscale(bitmap);
      const { phash, dhash, sharpness } = hashesFromGrayscale(grayscale);
      return {
        ...base,
        state: 'ok',
        width: bitmap.width,
        height: bitmap.height,
        phash,
        dhash,
        sharpness,
      };
    } finally {
      try { bitmap.close(); } catch (e) { /* 忽略 */ }
    }
  }

  // bitmap → 多尺寸灰度矩阵（浏览器 canvas 路径）
  function bitmapToGrayscale(bitmap) {
    // 高质量重采样：极端缩放比（原图→32x32）下避免混叠造成的哈希漂移
    const smooth = (ctx) => {
      ctx.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
      return ctx;
    };

    // pHash 32x32
    const c32 = document.createElement('canvas');
    c32.width = PHASH_SIZE; c32.height = PHASH_SIZE;
    const ctx32 = smooth(c32.getContext('2d', { willReadFrequently: true }));
    ctx32.drawImage(bitmap, 0, 0, PHASH_SIZE, PHASH_SIZE);
    const data32 = ctx32.getImageData(0, 0, PHASH_SIZE, PHASH_SIZE).data;
    const gray32 = new Float64Array(PHASH_SIZE * PHASH_SIZE);
    for (let i = 0; i < gray32.length; i++) {
      const o = i * 4;
      gray32[i] = 0.299 * data32[o] + 0.587 * data32[o + 1] + 0.114 * data32[o + 2];
    }

    // 清晰度 64x64
    const c64 = document.createElement('canvas');
    c64.width = 64; c64.height = 64;
    const ctx64 = smooth(c64.getContext('2d', { willReadFrequently: true }));
    ctx64.drawImage(bitmap, 0, 0, 64, 64);
    const data64 = ctx64.getImageData(0, 0, 64, 64).data;
    const gray64 = new Float64Array(64 * 64);
    for (let i = 0; i < gray64.length; i++) {
      const o = i * 4;
      gray64[i] = 0.299 * data64[o] + 0.587 * data64[o + 1] + 0.114 * data64[o + 2];
    }

    // dHash 9x8
    const c9 = document.createElement('canvas');
    c9.width = DHASH_W; c9.height = DHASH_H;
    const ctx9 = smooth(c9.getContext('2d', { willReadFrequently: true }));
    ctx9.drawImage(bitmap, 0, 0, DHASH_W, DHASH_H);
    const data9 = ctx9.getImageData(0, 0, DHASH_W, DHASH_H).data;
    const gray9x8 = new Float64Array(DHASH_W * DHASH_H);
    for (let i = 0; i < gray9x8.length; i++) {
      const o = i * 4;
      gray9x8[i] = 0.299 * data9[o] + 0.587 * data9[o + 1] + 0.114 * data9[o + 2];
    }

    return { gray32, gray64, gray9x8, width: bitmap.width, height: bitmap.height };
  }

  // ---------- 宽高比一致性 ----------
  function aspectRatioOf(w, h) {
    if (!w || !h) return null;
    return w / h;
  }

  function aspectRatioSimilar(a, b, tolerance) {
    const ra = aspectRatioOf(a.width, a.height);
    const rb = aspectRatioOf(b.width, b.height);
    if (ra === null || rb === null) return true; // 缺尺寸时不因此拦截（交给哈希）
    const bigger = Math.max(ra, rb);
    if (bigger <= 0) return true;
    return Math.abs(ra - rb) / bigger <= tolerance;
  }

  // ---------- 并查集 ----------
  function createDSU(n) {
    const parent = new Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = (x) => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const union = (a, b) => {
      const ra = find(a), rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };
    return { find, union };
  }

  // ---------- 分组主入口 ----------
  // records: [{ id, sha256?, phash?, dhash?, width?, height?, manualGroupId? }, ...]
  // options: 见 DEFAULT_DEDUP_OPTIONS
  // 返回：
  // {
  //   groups:        [{ id, level:'exact'|'visual'|'manual'|'mixed', memberIds:[...] }],
  //   suspectGroups: [{ memberIds:[...], edges:[{a,b,phashDist}] }],   // 仅疑似关系
  //   singles:       [id, ...],           // 无任何重复关系的记录
  //   unanalyzed:    [id, ...],           // 无指纹（fetch 失败/不支持），不参与判定
  // }
  function groupImageRecords(records, options) {
    const opts = { ...DEFAULT_DEDUP_OPTIONS, ...(options || {}) };
    const n = records.length;
    const idxOf = new Map();
    records.forEach((r, i) => idxOf.set(r.id, i));

    const unanalyzed = records.filter((r) => !r.sha256 || !r.phash).map((r) => r.id);
    const analyzableIdx = [];
    records.forEach((r, i) => { if (r.sha256 && r.phash) analyzableIdx.push(i); });

    // DSU-strict：manual ∪ exact ∪ visual（自动可合并的最高等级）
    const dsuStrict = createDSU(n);
    const edgeLevel = new Map(); // 组根 → 最强等级

    // 1) manualGroupId 预合并（用户确认的疑似组 / 手动拆分的单飞组）
    const manualMap = new Map();
    records.forEach((r, i) => {
      if (r.manualGroupId) {
        if (!manualMap.has(r.manualGroupId)) manualMap.set(r.manualGroupId, []);
        manualMap.get(r.manualGroupId).push(i);
      }
    });
    manualMap.forEach((members) => {
      for (let k = 1; k < members.length; k++) dsuStrict.union(members[0], members[k]);
    });

    // 2) SHA-256 精确组（O(n) Map）
    const shaMap = new Map();
    analyzableIdx.forEach((i) => {
      const key = records[i].sha256;
      if (shaMap.has(key)) {
        dsuStrict.union(shaMap.get(key), i);
      } else {
        shaMap.set(key, i);
      }
    });

    // 3) 候选对生成 + 视觉/疑似判定
    //    ≤ FULL_PAIRWISE_CAP 张：全量两两（保证召回，1.1M 对约 30ms）。
    //    超过：双层 banding（8×8bit 高选择性 + 16×4bit 高召回）筛出候选对，
    //    数值键去重；候选对总量超上限时截断（极端数据量的保护性降级）。
    const FULL_PAIRWISE_CAP = opts.fullPairwiseCap;
    const candidatePairs = [];
    if (analyzableIdx.length <= FULL_PAIRWISE_CAP) {
      for (let x = 0; x < analyzableIdx.length; x++) {
        for (let y = x + 1; y < analyzableIdx.length; y++) {
          candidatePairs.push([analyzableIdx[x], analyzableIdx[y]]);
        }
      }
    } else {
      const seen = new Set();
      const CANDIDATE_PAIR_CAP = 3000000;
      const pushPair = (i, j) => {
        if (candidatePairs.length >= CANDIDATE_PAIR_CAP) return;
        const key = i < j ? i * n + j : j * n + i;
        if (!seen.has(key)) { seen.add(key); candidatePairs.push([i, j]); }
      };
      const buildBands = (slots, width) => {
        const m = new Map();
        analyzableIdx.forEach((idx) => {
          const hex = records[idx].phash;
          for (let b = 0; b < slots; b++) {
            const key = hex.substr(b * width, width);
            if (!m.has(key)) m.set(key, []);
            m.get(key).push(idx);
          }
        });
        m.forEach((list) => {
          for (let x = 0; x < list.length; x++) {
            for (let y = x + 1; y < list.length; y++) {
              pushPair(list[x], list[y]);
            }
          }
        });
      };
      buildBands(8, 2);   // 字节级 band
      buildBands(16, 1);  // 半字节级 band
    }

    const suspectEdges = [];
    const considerPair = (i, j) => {
      if (i === j) return;
      const A = records[i], B = records[j];
      // 用户已明确拆分（各自唯一 manualGroupId）→ 不做任何自动关联
      const mgA = A.manualGroupId, mgB = B.manualGroupId;
      if (mgA && mgB && mgA !== mgB) return;
      const d = hammingDistanceHex(A.phash, B.phash);
      if (d > opts.phashSuspectThreshold) return; // 非重复
      if (d <= opts.phashVisualThreshold) {
        const dd = hammingDistanceHex(A.dhash, B.dhash);
        if (dd <= opts.dhashVisualThreshold && aspectRatioSimilar(A, B, opts.aspectRatioTolerance)) {
          dsuStrict.union(i, j); // 高置信视觉重复
          return;
        }
      }
      // 落入疑似区间（或 visual 检验未过）：仅记录，不合并
      suspectEdges.push({ a: i, b: j, phashDist: d });
    };

    candidatePairs.forEach(([i, j]) => considerPair(i, j));

    // 4) 组装 strict 组
    const strictRootMembers = new Map();
    analyzableIdx.forEach((i) => {
      const root = dsuStrict.find(i);
      if (!strictRootMembers.has(root)) strictRootMembers.set(root, []);
      strictRootMembers.get(root).push(i);
    });

    const groups = [];
    // 参与 suspect 边的记录（含已进 strict 组的成员——疑似边的意义正是
    // "确认组里可能混入疑似项"，必须完整进入疑似视图供人工确认）
    const inSuspectEdge = new Set();
    suspectEdges.forEach((e) => { inSuspectEdge.add(e.a); inSuspectEdge.add(e.b); });

    strictRootMembers.forEach((members, root) => {
      if (members.length < 2) return; // 单成员组后续归入 singles
      // 组等级：任一 manual → manual 优先展示；sha 相同 → exact；否则 visual
      let level = 'visual';
      const sha0 = records[members[0]].sha256;
      if (members.every((m) => records[m].manualGroupId)) level = 'manual';
      else if (members.every((m) => records[m].sha256 === sha0)) level = 'exact';
      else if (members.some((m) => records[m].manualGroupId)) level = 'mixed';
      groups.push({
        id: 'g-' + root,
        level,
        memberIds: members.map((m) => records[m].id),
      });
    });

    // 5) 疑似组：把 suspect 边放到 strict 之上的连通分量视图
    const dsuSuspect = createDSU(n);
    analyzableIdx.forEach((i) => {
      // 先把 strict 分量压平到同根
      const root = dsuStrict.find(i);
      dsuSuspect.union(i, root);
    });
    suspectEdges.forEach((e) => dsuSuspect.union(e.a, e.b));

    const suspectRootMembers = new Map();
    inSuspectEdge.forEach((i) => {
      const root = dsuSuspect.find(i);
      if (!suspectRootMembers.has(root)) suspectRootMembers.set(root, []);
      suspectRootMembers.get(root).push(i);
    });

    // strict 组成员集合（用于跳过"无新增信息"的疑似分量）
    const strictMemberSets = groups.map((g) => new Set(g.memberIds));

    const suspectGroups = [];
    suspectRootMembers.forEach((members) => {
      if (members.length < 2) return;
      const memberIds = members.map((m) => records[m].id);
      // 若该分量恰好等于某一个 strict 组（疑似边全部在组内部），
      // 则无新增信息，跳过（该组已在确认组中展示）
      const memberSet = new Set(memberIds);
      const isDuplicateOfStrict = strictMemberSets.some(
        (s) => s.size === memberSet.size && memberIds.every((id) => s.has(id))
      );
      if (isDuplicateOfStrict) return;
      const edges = suspectEdges.filter(
        (e) => members.includes(e.a) && members.includes(e.b)
      );
      suspectGroups.push({
        memberIds,
        edges: edges.map((e) => ({
          a: records[e.a].id, b: records[e.b].id, phashDist: e.phashDist,
        })),
      });
    });

    // 6) singles / unanalyzed
    const groupedIds = new Set();
    groups.forEach((g) => g.memberIds.forEach((id) => groupedIds.add(id)));
    suspectGroups.forEach((g) => g.memberIds.forEach((id) => groupedIds.add(id)));
    const singles = records
      .filter((r) => (r.sha256 && r.phash) && !groupedIds.has(r.id))
      .map((r) => r.id);

    return { groups, suspectGroups, singles, unanalyzed };
  }

  // ---------- 导出（浏览器 + Node 测试双环境）----------
  // pHash band key（与 groupImageRecords 批量 banding 同构：8×字节级 + 16×半字节级）。
  // 增量去重索引用它做候选筛选：新记录只与共享 band 的历史记录比较，
  // 避免每新增一张图就与全部历史哈希做 O(n) 汉明比较。
  function phashBandKeys(hex) {
    const keys = [];
    for (let b = 0; b < 8; b++) keys.push('b' + hex.substr(b * 2, 2));
    for (let b = 0; b < 16; b++) keys.push('n' + hex.substr(b, 1));
    return keys;
  }

  const api = {
    DEFAULT_DEDUP_OPTIONS,
    sniffImageFormat,
    computeSha256Hex,
    hammingDistanceHex,
    hashesFromGrayscale,
    analyzeImageBytes,
    groupImageRecords,
    aspectRatioSimilar,
    phashBandKeys,
    PHASH_SIZE,
    DHASH_W,
    DHASH_H,
  };

  if (typeof window !== 'undefined') {
    window.imageDedup = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
