// 全局状态
let currentTab = 'images';
let isCapturing = false;
let capturedImages = [];
let capturedVideos = [];
let capturedAudios = [];
let selectedImages = new Set(); // 🔥 存储选中的图片索引
let selectedVideos = new Set(); // 🔥 存储选中的视频索引
let currentImageFilter = 'all'; // 🔥 当前图片类型筛选
let streamGroupHelper = new StreamGroupHelper(); // 🔥 视频流分组助手

// DOM 元素
const tabButtons = document.querySelectorAll('.tab-button');
const tabPanels = {
  images: document.getElementById('images-panel'),
  videos: document.getElementById('videos-panel'),
  audios: document.getElementById('audios-panel'),
};
const imageCount = document.getElementById('image-count');
const videoCount = document.getElementById('video-count');
const audioCount = document.getElementById('audio-count');
const imagesList = document.getElementById('images-list');
const videosList = document.getElementById('videos-list');
const audiosList = document.getElementById('audios-list');

// 按钮元素
const captureImagesBtn = document.getElementById('capture-images');
const captureVideosBtn = document.getElementById('capture-videos');
const captureAudiosBtn = document.getElementById('capture-audios');
const downloadAllImagesBtn = document.getElementById('download-all-images');
const downloadAllVideosBtn = document.getElementById('download-all-videos');
const downloadAllAudiosBtn = document.getElementById('download-all-audios');
const clearImagesBtn = document.getElementById('clear-images');
const clearVideosBtn = document.getElementById('clear-videos');
const clearAudiosBtn = document.getElementById('clear-audios');

// 🔥 新增按钮和筛选器
const imageTypeFilter = document.getElementById('image-type-filter');
const downloadSelectedImagesBtn = document.getElementById('download-selected-images');
const deleteSelectedImagesBtn = document.getElementById('delete-selected-images');

// 🔥 图片去重与高清优选（src/image-dedup.js + src/image-quality.js）
const dedupImagesBtn = document.getElementById('dedup-images');
const dedupPanel = document.getElementById('dedup-panel');
const DEDUP_ANALYZE_CONCURRENCY = 3; // 图片字节抓取并发上限（fetchBlob 复用预览通道）


// 初始化
function init() {
  setupEventListeners();
  loadCapturedData();
  checkCaptureStatus(); // 🔥 检查当前捕获状态
  pingContentScriptAndSync(); // 🔥 检测 content script 存活 + 补投暂存资源
}

// 🔥 检测当前标签页的 content script 是否存活（扩展 reload 后已注入的脚本会失联），
// 存活则请求补投 popup 关闭期间捕获的资源，失联则提示用户刷新页面
function pingContentScriptAndSync() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs[0];
    // 特殊页面（chrome:// 等）不注入 content script，不提示
    if (!tab || !tab.id || !/^https?:/i.test(tab.url || '')) {
      return;
    }
    chrome.tabs.sendMessage(tab.id, { action: 'getCaptureStatus' }, (response) => {
      if (chrome.runtime.lastError || !response) {
        showRefreshBanner();
        return;
      }
      // content script 存活：请求补投暂存的媒体
      chrome.tabs.sendMessage(tab.id, { action: 'syncRequest' }, () => {
        void chrome.runtime.lastError; // 无响应等错误忽略（内容已通过 capturedMedia 到达）
      });
    });
  });
}

// 🔥 显示"请刷新页面"横幅（content script 失联时捕获必然无效）
function showRefreshBanner() {
  if (document.getElementById('refresh-banner')) {
    return;
  }
  const banner = document.createElement('div');
  banner.id = 'refresh-banner';
  banner.style.cssText = 'background:#fff3cd;color:#856404;border-bottom:1px solid #ffeeba;padding:8px 12px;font-size:12px;line-height:1.5;';
  banner.textContent = '⚠️ 未检测到页面连接（可能刚重载了扩展）。请刷新网页 (F5) 后重试，否则无法捕获资源。';
  document.body.prepend(banner);
}

// 🔥 检查当前标签页的捕获状态
function checkCaptureStatus() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs[0]) {
      // 向 content script 查询当前状态
      chrome.tabs.sendMessage(
        tabs[0].id,
        { action: 'getCaptureStatus' },
        (response) => {
          if (!chrome.runtime.lastError && response) {
            // 如果已经在捕获，更新UI
            if (response.isCapturingImages) {
              captureImagesBtn.textContent = '停止捕获';
              captureImagesBtn.classList.add('capturing');
            }
            if (response.isCapturingVideos) {
              captureVideosBtn.textContent = '停止捕获';
              captureVideosBtn.classList.add('capturing');
            }
            if (response.isCapturingAudios) {
              captureAudiosBtn.textContent = '停止捕获';
              captureAudiosBtn.classList.add('capturing');
            }
          }
        }
      );
    }
  });
}

// 设置事件监听
function setupEventListeners() {
  // Tab 切换
  tabButtons.forEach(button => {
    button.addEventListener('click', () => {
      const tab = button.dataset.tab;
      switchTab(tab);
    });
  });

  // 捕获按钮
  captureImagesBtn.addEventListener('click', () => toggleCapture('images'));
  captureVideosBtn.addEventListener('click', () => toggleCapture('videos'));
  captureAudiosBtn.addEventListener('click', () => toggleCapture('audios'));

  // 下载全部按钮
  downloadAllImagesBtn.addEventListener('click', () => downloadAll('images'));
  downloadAllVideosBtn.addEventListener('click', () => downloadAll('videos'));
  downloadAllAudiosBtn.addEventListener('click', () => downloadAll('audios'));

  // 清空按钮
  clearImagesBtn.addEventListener('click', () => clearList('images'));
  clearVideosBtn.addEventListener('click', () => clearList('videos'));
  clearAudiosBtn.addEventListener('click', () => clearList('audios'));

  // 🔥 新增：图片类型筛选
  imageTypeFilter.addEventListener('change', (e) => {
    currentImageFilter = e.target.value;
    updateImagesList();
  });

  // 🔥 新增：批量下载选中图片
  downloadSelectedImagesBtn.addEventListener('click', () => {
    downloadSelectedImages();
  });

  // 🔥 新增：批量删除选中图片
  deleteSelectedImagesBtn.addEventListener('click', () => {
    deleteSelectedImages();
  });

  // 🔥 图片去重：分析并展示重复分组（按钮触发，不自动发网络请求）
  dedupImagesBtn.addEventListener('click', () => {
    runImageDedupAnalysis();
  });
  document.getElementById('dedup-close').addEventListener('click', () => {
    dedupPanel.style.display = 'none';
  });

  // 🔥 重复面板内部交互（事件委托：面板内容随分析重渲染）
  // 委托到面板根容器：确认组与疑似组的按钮分属 #dedup-groups / #dedup-suspects 两个兄弟节点
  document.getElementById('dedup-panel').addEventListener('click', handleDedupPanelClick);

  // 🔥 事件委托处理列表点击（适配九宫格布局和分组展开）
  imagesList.addEventListener('click', (e) => {
    // 处理分组标题点击
    const header = e.target.closest('.group-header');
    if (header) {
      const grid = header.nextElementSibling;
      const arrow = header.querySelector('.group-arrow');

      if (grid.style.display === 'none') {
        grid.style.display = 'grid';
        arrow.style.transform = 'rotate(0deg)';
      } else {
        grid.style.display = 'none';
        arrow.style.transform = 'rotate(-90deg)';
      }
      return;
    }

    // 🔥 点击缩略图在列表内原地放大（不弹独立页面）——位于按钮检查之前，
    // 不影响预览/下载/删除按钮与复选框
    if (e.target.tagName === 'IMG' && e.target.classList.contains('lazy-image')) {
      e.preventDefault();
      e.stopPropagation();
      toggleImageZoom(e.target.closest('.grid-thumbnail'));
      return;
    }

    const btn = e.target.closest('.btn-icon');
    if (!btn) return;

    // 九宫格布局
    if (btn.classList.contains('preview')) {
      const url = btn.dataset.url;
      if (url) {
        previewMedia(url);
      }
    } else if (btn.classList.contains('download')) {
      const url = btn.dataset.url;
      const index = parseInt(btn.closest('.grid-item').dataset.index);
      if (url) {
        downloadMedia(url, index, 'image');
      }
    } else if (btn.classList.contains('delete')) {
      const index = parseInt(btn.dataset.index);
      deleteMedia(index, 'image');
    }
  });

  videosList.addEventListener('click', (e) => {
    // 🔥 先尝试找最近的按钮元素（包括被点击的元素本身）
    let clickedBtn = e.target;
    if (!clickedBtn.classList.contains('btn-icon')) {
      clickedBtn = clickedBtn.closest('.btn-icon');
    }

    if (!clickedBtn) return;

    const btn = clickedBtn;
    const playerWrapper = btn.closest('.video-player-wrapper');

    // 🔥 处理新窗口打开
    if (btn.classList.contains('open-new-tab')) {
      e.preventDefault();
      e.stopPropagation();
      const url = btn.dataset.url;
      if (url) {
        chrome.tabs.create({ url: url });
      }
      return;
    }

    // 🔥 处理下载
    if (btn.classList.contains('download')) {
      const url = btn.dataset.url;
      if (playerWrapper) {
        const index = parseInt(playerWrapper.dataset.index);
        if (url) {
          downloadMedia(url, index, 'video');
        }
      }
      return;
    }

    // 🔥 处理删除
    if (btn.classList.contains('delete')) {
      if (playerWrapper) {
        const url = playerWrapper.dataset.url;
        if (url) {
          // 🔥 使用 URL 查找当前索引，避免删除后索引变化导致的问题
          const index = capturedVideos.findIndex(v => normalizeVideoUrl(v.url) === normalizeVideoUrl(url));
          if (index !== -1) {
            deleteVideo(index);
          }
        }
      }
      return;
    }
  });

  audiosList.addEventListener('click', (e) => {
    const btn = e.target.closest('.btn-icon');
    if (!btn) return;

    // 处理流媒体音频（九宫格布局）
    const gridItem = btn.closest('.grid-item');
    const mediaItem = btn.closest('.media-item');

    if (btn.classList.contains('play') || btn.classList.contains('download')) {
      // 播放按钮和下载按钮都触发下载
      const url = btn.dataset.url;
      if (gridItem) {
        // 流媒体音频
        const index = parseInt(gridItem.dataset.index);
        if (url) {
          downloadMedia(url, index, 'audio');
        }
      } else if (mediaItem) {
        // 普通音频
        const index = parseInt(mediaItem.dataset.index);
        const url = mediaItem.querySelector('.media-url').textContent;
        if (url) {
          downloadMedia(url, index, 'audio');
        }
      }
    } else if (btn.classList.contains('delete')) {
      if (gridItem) {
        // 流媒体音频
        const url = gridItem.dataset.url;
        if (url) {
          const index = capturedAudios.findIndex(a => a.url === url);
          if (index !== -1) {
            deleteMedia(index, 'audio');
          }
        }
      } else if (mediaItem) {
        // 普通音频
        const url = mediaItem.querySelector('.media-url').textContent;
        if (url) {
          const index = capturedAudios.findIndex(a => a.url === url);
          if (index !== -1) {
            deleteMedia(index, 'audio');
          }
        }
      }
    }
  });

}

// 切换 Tab
function switchTab(tab) {
  currentTab = tab;

  // 更新按钮状态
  tabButtons.forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });

  // 更新面板显示
  Object.keys(tabPanels).forEach(key => {
    tabPanels[key].classList.toggle('active', key === tab);
  });
}

// 切换捕获状态
function toggleCapture(type) {
  const button = type === 'images' ? captureImagesBtn :
                  type === 'videos' ? captureVideosBtn : captureAudiosBtn;

  // 检查当前按钮状态
  const isCurrentlyCapturing = button.classList.contains('capturing');

  if (isCurrentlyCapturing) {
    // 停止捕获
    button.textContent = '开始捕获';
    button.classList.remove('capturing');
    stopCapture(type);
  } else {
    // 开始捕获
    button.textContent = '停止捕获';
    button.classList.add('capturing');
    startCapture(type);
  }
}

// 开始捕获
function startCapture(type) {
  // 向当前标签页注入内容脚本
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs[0]) {
      chrome.tabs.sendMessage(
        tabs[0].id,
        {
          action: 'startCapture',
          type: type
        },
        (response) => {
          if (chrome.runtime.lastError) {
          } else {
          }
        }
      );
    }
  });
}

// 停止捕获
function stopCapture(type) {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs[0]) {
      chrome.tabs.sendMessage(
        tabs[0].id,
        {
          action: 'stopCapture',
          type: type
        },
        (response) => {
          if (chrome.runtime.lastError) {
          } else {
          }
        }
      );
    }
  });
}

// 监听来自 content script 的消息
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'capturedMedia') {
    const { type, media } = message;

    // 🔥 立即 ACK 确认投递（content script 据此把该资源移出补投队列）
    sendResponse({ ack: true });

    if (type === 'image') {
      // 🔥 O(1) URL 索引去重（替代 capturedImages.some 全量遍历）；
      //    索引未就绪时回退线性查找并回填索引，保证幂等
      let existing = dedupIndex.byUrl.get(media.url);
      if (!existing) {
        existing = capturedImages.find((img) => img.url === media.url) || null;
        if (existing) dedupIndex.byUrl.set(media.url, existing);
      }
      if (existing) {
        // 已存在：只更新来源信息，不重复建记录、不重复下载/计算
        IncrementalDedup.stats.urlHits++;
        if (media.timestamp && !existing.timestamp) existing.timestamp = media.timestamp;
        // 🔥 早到 URL 补查：首次抓取失败（资源尚未就绪/瞬时网络错误）的记录，
        //    在资源重新投递时强制重新入队（URL 命中不代表内容已确认）
        if (existing.analyzeState === 'fetch-failed') {
          existing.dedupRetries = 0;
          IncrementalDedup.enqueue(existing, true);
        }
        return;
      }

      {
        // 🔥 过滤掉 JavaScript bundle 文件和其他非图片内容
        const urlLower = media.url.toLowerCase();

        // 🔥 JavaScript bundle 模式检测
        const jsBundlePatterns = [
          '~loader.',     // webpack loader pattern
          'bundle.',      // bundle pattern
          'chunk.',       // chunk pattern
          '.js.',         // .js.jpg 这种情况
          'vendor.',      // vendor chunk
          'runtime.',     // runtime chunk
          'main.',        // main chunk
          'index.',       // index chunk
          'app.',         // app chunk
          'common.',      // common chunk
          'shared.'       // shared chunk
        ];

        const isJsBundle = jsBundlePatterns.some(pattern => urlLower.includes(pattern));

        // 🔥 完整的视频扩展名列表
        const videoExtensions = [
          '.mp4', '.webm', '.ogg', '.ogv', '.avi', '.mov', '.wmv', '.flv',
          '.m4v', '.mkv', '.3gp', '.3g2', '.f4v', '.mpd', '.dash',
          '.m3u8', '.m3u', '.ts', '.rm', '.rmvb', '.asf', '.vob', '.drc',
          '.mng', '.qt', '.yuv', '.amv', '.m4p', '.mpg', '.mpeg', '.mpe',
          '.mpv', '.m2v', '.svi', '.mxf', '.roq', '.nsv', '.f4p', '.f4a', '.f4b'
        ];

        // 🔥 完整的非图片文件扩展名列表
        const nonImageExtensions = [
          '.js', '.jsx', '.ts', '.tsx', '.css', '.scss', '.sass', '.less',
          '.html', '.htm', '.xhtml', '.json', '.xml', '.woff', '.woff2',
          '.ttf', '.eot', '.otf', '.pdf', '.zip', '.rar', '.tar', '.gz',
          '.map', '.txt', '.md', '.exe', '.dmg', '.apk', '.swf', '.svg'
        ];

        // 🔥 检查 Content-Type 是否为视频
        const contentType = (media.type || '').toLowerCase();
        const isVideoContentType = contentType.startsWith('video/');

        const isVideo = videoExtensions.some(ext => urlLower.includes(ext)) || isVideoContentType;
        const isNonImage = nonImageExtensions.some(ext => urlLower.includes(ext)) || isJsBundle;

        if (!isVideo && !isNonImage) {
          // 🔥 有状态资源（验证码类）：标记终态，绝不进入自动识别管线
          //    （任何自动重取都可能刷新验证码，见 isStatefulResourceUrl 注释）
          if (isStatefulResourceUrl(media.url)) {
            media.analyzeState = 'stateful';
          }
          capturedImages.push(media);
          dedupIndex.byUrl.set(media.url, media);
          // 🔥 自动增量去重：登记后进有界后台队列（快速路径未命中的才可能下载）
          if (media.analyzeState !== 'stateful') IncrementalDedup.enqueue(media);
          // 🔥 渲染/持久化节流：burst 捕获合并重绘与 storage 写入
          scheduleDedupRender();
          scheduleDedupSave();
        } else {
        }
      }
    } else if (type === 'audio') {
      // 🔥 检查是否重复
      const isDuplicate = capturedAudios.some(aud => aud.url === media.url);
      if (!isDuplicate) {
        // 🔥 添加到视频流分组
        streamGroupHelper.addToGroup(media.url, 'audio');
        
        // 🔥 分析流信息
        const streamInfo = streamGroupHelper.analyzeStreamComposition(media.url, 'audio');
        media.streamInfo = streamInfo;

        // 查找相关的视频
        const relatedVideos = streamGroupHelper.findRelatedVideo(media.url, capturedVideos.map(v => v.url));
        if (relatedVideos.length > 0) {
          media.relatedVideos = relatedVideos;
        }

        capturedAudios.push(media);
        updateAudiosList();
        saveCapturedData();
      }
    } else if (type === 'video') {
      // 🔥 标准化 URL 以便检测重复（移除常见的时间戳等无关参数）
      const normalizedUrl = normalizeVideoUrl(media.url);

      // 🔥 检查是否重复（使用标准化后的 URL）
      const isDuplicate = capturedVideos.some(vid => normalizeVideoUrl(vid.url) === normalizedUrl);

      if (!isDuplicate) {
        // 🔥 过滤掉 JavaScript bundle 文件
        const urlLower = media.url.toLowerCase();
        const jsBundlePatterns = [
          '~loader.', 'bundle.', 'chunk.', '.js.',
          'vendor.', 'runtime.', 'main.', 'index.',
          'app.', 'common.', 'shared.'
        ];
        const isJsBundle = jsBundlePatterns.some(pattern => urlLower.includes(pattern));

        if (!isJsBundle) {
          // 🔥 过滤掉只有音频或只有视频的流媒体文件
          const audioOnlyExtensions = ['.m4a', '.aac', '.mp3', '.wav', '.ogg', '.flac', '.ac3', '.wma', '.opus', '.aiff', '.aif', '.aifc', '.amr', '.3ga'];
          const videoOnlyExtensions = ['.m4v', '.h264', '.h265', '.hevc', '.avc', '.vc1', '.vp8', '.vp9', '.av1', '.mv4'];

          const urlLower = media.url.toLowerCase();
          const contentType = (media.type || '').toLowerCase();

          // 🔥 多重检测机制
          let isAudioOnly = audioOnlyExtensions.some(ext => urlLower.includes(ext));
          let isVideoOnly = videoOnlyExtensions.some(ext => urlLower.includes(ext));

          // 🔥 通过 URL 路径关键词检测
          const audioKeywords = ['/audio/', '/sound/', '/voice/', 'audio_only', 'audio-only', '/aud/', 'audonly', 'audiostream'];
          const videoOnlyKeywords = ['/video_only/', 'video-only', 'video_only', 'mute', 'silent', '/vidonly/', 'videoonly'];

          isAudioOnly = isAudioOnly || audioKeywords.some(keyword => urlLower.includes(keyword));
          isVideoOnly = isVideoOnly || videoOnlyKeywords.some(keyword => urlLower.includes(keyword));

          // 🔥 通过 Content-Type 检测
          if (contentType) {
            if (contentType.startsWith('audio/') && !contentType.includes('video')) {
              isAudioOnly = true;
            }
            if (contentType.includes('video') && contentType.includes('only')) {
              isVideoOnly = true;
            }
          }

          // 🔥 检查 URL 参数中是否有 audio_only 或 video_only 标记
          try {
            const urlObj = new URL(media.url);
            if (urlObj.searchParams.has('audio_only') || urlObj.searchParams.has('audio-only')) {
              isAudioOnly = true;
            }
            if (urlObj.searchParams.has('video_only') || urlObj.searchParams.has('video-only') || urlObj.searchParams.has('mute')) {
              isVideoOnly = true;
            }

            // 🔥 流媒体特殊检测：检查路径中包含 audio/video 标记
            const pathname = urlObj.pathname.toLowerCase();
            if (pathname.includes('/audio/') || pathname.includes('/audio_') ||
                pathname.includes('-audio-') || pathname.includes('.audio.')) {
              isAudioOnly = true;
            }
            if (pathname.includes('/video_only/') || pathname.includes('-videoonly-') ||
                pathname.includes('/mute/') || pathname.includes('-mute-')) {
              isVideoOnly = true;
            }
          } catch (e) {
            // URL 解析失败，忽略
          }

          // 🔥 特殊检测：检查文件名模式
          const filename = urlLower.substring(urlLower.lastIndexOf('/') + 1);
          if (filename.match(/^audio/)) {
            isAudioOnly = true;
          }
          if (filename.match(/^video.*only/) || filename.match(/mute/)) {
            isVideoOnly = true;
          }

          // 只保留包含音视频的完整文件
          if (!isAudioOnly && !isVideoOnly) {
            // 🔥 添加到视频流分组
            streamGroupHelper.addToGroup(media.url, 'video');

            // 🔥 分析流信息
            const streamInfo = streamGroupHelper.analyzeStreamComposition(media.url, 'video');
            media.streamInfo = streamInfo;

            // 查找相关的音频
            const relatedAudios = streamGroupHelper.findRelatedAudio(media.url, capturedAudios.map(a => a.url));
            if (relatedAudios.length > 0) {
              media.relatedAudios = relatedAudios;
            }

            capturedVideos.push(media);
            updateVideosList();
            saveCapturedData();
          } else {
            // 🔥 视频/音频不完整，不添加到列表中
          }
        } else {
          // JavaScript bundle，不添加
        }
      }
    }
  } else if (message.action === 'autoCaptureStarted') {
    // 🔥 自动捕获已启动，更新UI状态

    if (message.images) {
      captureImagesBtn.textContent = '停止捕获';
      captureImagesBtn.classList.add('capturing');
    }

    if (message.videos) {
      captureVideosBtn.textContent = '停止捕获';
      captureVideosBtn.classList.add('capturing');
    }

    if (message.audios) {
      captureAudiosBtn.textContent = '停止捕获';
      captureAudiosBtn.classList.add('capturing');
    }
  }
});

// 🔥 图片分类（含加载后按真实尺寸细化的 classKey 覆盖）
function getImageCategory(img) {
  if (img && img.classKey) return img.classKey;
  return imageClassifier.classifyImage(img && img.url).key;
}

// 🔥 分类细化防抖重分组（缩略图 load 事件可能密集触发）
let imageRegroupTimer = null;
function scheduleImageRegroup() {
  if (imageRegroupTimer) return;
  imageRegroupTimer = setTimeout(() => {
    imageRegroupTimer = null;
    updateImagesList();
    saveCapturedData(); // 🔥 细化结果持久化，下次打开保持分组
  }, 400);
}

// 🔥 缩略图按真实尺寸细化归类（naturalWidth/Height）
function refineImageCategory(imgEl) {
  const gridItem = imgEl.closest('.grid-item');
  if (!gridItem) return;
  const index = parseInt(gridItem.dataset.index);
  const item = capturedImages[index];
  if (!item) return;
  const w = imgEl.naturalWidth;
  const h = imgEl.naturalHeight;
  if (!w || !h) return;
  const refined = imageClassifier.classifyImage(item.url, { w, h });
  if (refined.key !== getImageCategory(item)) {
    item.classKey = refined.key;
    scheduleImageRegroup();
  }
}

// 🔥 图片分类已由 image-classifier.js 提供（图标/头像/动图/内容图片，URL 启发式 + 尺寸细化）

// 🔥 获取视频类型（用于分组显示）
function getVideoType(video) {
  const url = video.url.toLowerCase();
  const type = video.type || '';

  if (url.includes('.mp4') || type.includes('mp4')) {
    return 'MP4';
  } else if (url.includes('.webm') || type.includes('webm')) {
    return 'WEBM';
  } else if (url.includes('.m3u8') || url.includes('.m3u') || type.includes('mpegurl')) {
    return 'HLS (M3U8)';
  } else if (url.includes('.mpd') || type.includes('dash')) {
    return 'DASH (MPD)';
  } else if (url.includes('.ts') || type.includes('mpegts')) {
    return 'MPEG-TS';
  } else if (url.includes('.ogg') || url.includes('.ogv') || type.includes('ogg')) {
    return 'OGG';
  } else if (url.includes('.avi') || type.includes('avi')) {
    return 'AVI';
  } else if (url.includes('.mov') || type.includes('quicktime')) {
    return 'MOV';
  } else if (url.includes('.mkv') || type.includes('matroska')) {
    return 'MKV';
  } else {
    return '其他';
  }
}

// 🔥 判断是否为 MP4 格式（用于自动删除）
function isMP4Video(video) {
  const url = video.url.toLowerCase();
  const type = (video.type || '').toLowerCase();

  return url.includes('.mp4') ||
         type.includes('mp4') ||
         type.includes('webm') ||
         url.includes('.webm');
}

// 🔥 判断是否为流媒体格式
// 🔥 判断是否为流媒体格式（更严格的检测）
function isStreamingVideo(url) {
  const urlLower = url.toLowerCase();

  // 🔥 明确的流媒体文件扩展名
  const streamingExtensions = ['.m3u8', '.m3u', '.mpd', '.dash', '.f4m'];

  // 🔥 检查是否有流媒体扩展名
  const hasStreamingExt = streamingExtensions.some(ext => {
    // 检查 pathname 是否以这些扩展名结尾
    try {
      const urlObj = new URL(url);
      const pathname = urlObj.pathname.toLowerCase();
      return pathname.endsWith(ext);
    } catch (e) {
      return urlLower.includes(ext);
    }
  });

  // 🔥 检查 .ts 和 .m4s（这些是流分片，但也可能是普通文件）
  const isFragment = urlLower.includes('.ts') || urlLower.includes('.m4s');

  // 🔥 如果包含明确的流媒体扩展名，或者同时包含多个流分片，才判定为流媒体
  return hasStreamingExt || isFragment;
}

// 🔥 检测流媒体类型
function detectStreamType(url) {
  const urlLower = url.toLowerCase();
  if (urlLower.includes('.m3u8') || urlLower.includes('.m3u')) {
    return 'HLS';
  } else if (urlLower.includes('.ts')) {
    return 'TS';
  } else if (urlLower.includes('.m4s')) {
    return 'M4S';
  } else if (urlLower.includes('stream')) {
    return 'STREAM';
  }
  return 'STREAM';
}

// 🔥 判断是否为流媒体音频
function isStreamingAudio(url) {
  const urlLower = url.toLowerCase();
  return urlLower.includes('.m3u8') ||
         urlLower.includes('.m3u') ||
         urlLower.includes('.ts') ||
         urlLower.includes('.m4s');
}

// 🔥 检测音频流媒体类型
function detectAudioStreamType(url) {
  return detectStreamType(url);
}

// 🔥 标准化视频 URL（移除无关参数以便检测重复）
function normalizeVideoUrl(url) {
  try {
    const urlObj = new URL(url);

    // 🔥 移除常见的无关参数（这些参数不影响视频内容）
    const paramsToRemove = [
      't', 'timestamp', 'time', '_t', '_time', '_ts',
      'rand', 'random', '_rand', '_random',
      'nonce', '_nonce',
      'token', '_token', 'session',
      'expire', 'expires', '_expire',
      'signature', 'sig', '_sig',
      'cache', 'no_cache', 'nocache',
      'v', 'version', '_v',
      'ref', 'referer', 'source',
      'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
      'fbclid', 'gclid',
      'mkt_tok', 'msclkid',
      'idx', 'index', 'i',
      'id', '_id',
      'sq', 'sequence', 'seq',
      'start', 'end',
      'offset',
      'quality', 'qual',
      'profile', 'prof'
    ];

    paramsToRemove.forEach(param => {
      urlObj.searchParams.delete(param);
    });

    // 🔥 对于流媒体 URL（m3u8, mpd, ts 等），移除更多参数
    const pathname = urlObj.pathname.toLowerCase();
    const isStreaming = pathname.includes('.m3u8') || pathname.includes('.m3u') ||
                       pathname.includes('.mpd') || pathname.includes('.ts') ||
                       pathname.includes('.m4s');

    if (isStreaming) {
      // 流媒体特有的参数
      const streamingParamsToRemove = [
        'm3u8', 'ts', 'segment',
        'hdnea', 'mnt', 'cn', 'token',
        'session_id', 'sess_id',
        'pl', 'play_list',
        's', 'server',
        'cdn', 'region'
      ];

      streamingParamsToRemove.forEach(param => {
        urlObj.searchParams.delete(param);
      });

      // 🔥 对于流媒体，只保留关键参数
      const importantParams = ['format', 'type', 'ext', 'mime'];
      const allParams = Array.from(urlObj.searchParams.keys());
      allParams.forEach(param => {
        if (!importantParams.includes(param.toLowerCase())) {
          urlObj.searchParams.delete(param);
        }
      });
    }

    // 🔥 对于某些 CDN，移除所有查询参数（因为它们通常用于缓存控制）
    const hostname = urlObj.hostname.toLowerCase();
    const removeParamsHosts = [
      'googlevideo.com',
      'googleusercontent.com',
      'ytimg.com',
      'video.twimg.com',
      'twimg.com',
      'fbcdn.net',
      'instagram.com',
      'cdn.instagram.com',
      'cloudflare.com',
      'cloudfront.net',
      'akamaihd.net',
      'amazonaws.com'
    ];

    const shouldRemoveAllParams = removeParamsHosts.some(host =>
      hostname.includes(host) || hostname.endsWith('.' + host)
    );

    if (shouldRemoveAllParams) {
      // 保留重要的格式参数
      const formatParam = urlObj.searchParams.get('format');
      const typeParam = urlObj.searchParams.get('type');
      const extParam = urlObj.searchParams.get('ext');

      urlObj.search = '';

      if (formatParam) urlObj.searchParams.set('format', formatParam);
      if (typeParam) urlObj.searchParams.set('type', typeParam);
      if (extParam) urlObj.searchParams.set('ext', extParam);
    }

    return urlObj.toString();
  } catch (e) {
    // URL 解析失败，返回原始 URL
    return url;
  }
}

// 🔥 从URL提取文件名，并添加正确的扩展名
function getFileName(url, mimeType = null) {
  try {
    const urlObj = new URL(url);
    const pathname = urlObj.pathname;
    let fileName = pathname.substring(pathname.lastIndexOf('/') + 1);

    // 移除查询参数
    const lastQuestion = fileName.lastIndexOf('?');
    if (lastQuestion > 0) {
      fileName = fileName.substring(0, lastQuestion);
    }

    // 如果文件名为空或没有扩展名，根据 MIME 类型添加
    if (!fileName || fileName.indexOf('.') === -1) {
      fileName = 'image';
    }

    // 检查是否已有扩展名
    const hasExtension = /\.[a-z0-9]{3,5}$/i.test(fileName);

    if (!hasExtension && mimeType) {
      // 根据 MIME 类型添加扩展名
      const ext = getExtensionFromMimeType(mimeType);
      if (ext) {
        fileName += ext;
      }
    }

    return fileName || 'image.jpg';
  } catch (e) {
    // 如果URL解析失败，尝试直接提取
    const lastSlash = url.lastIndexOf('/');
    const lastQuestion = url.lastIndexOf('?');
    let fileName = url.substring(lastSlash + 1);
    if (lastQuestion > lastSlash) {
      fileName = fileName.substring(0, lastQuestion - lastSlash - 1);
    }

    if (!fileName || fileName.indexOf('.') === -1) {
      fileName = 'image';
      if (mimeType) {
        const ext = getExtensionFromMimeType(mimeType);
        if (ext) {
          fileName += ext;
        }
      }
    }

    return fileName || 'image.jpg';
  }
}

// 🔥 根据 MIME 类型获取文件扩展名
function getExtensionFromMimeType(mimeType) {
  const mimeMap = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/svg+xml': '.svg',
    'image/bmp': '.bmp',
    'image/x-icon': '.ico',
    'image/ico': '.ico',
    'image/avif': '.avif',
    'image/tiff': '.tiff',
    'image/heif': '.heif',
    'image/heic': '.heic',
    'image/jxl': '.jxl'
  };

  return mimeMap[mimeType.toLowerCase()] || '.jpg';
}

// 更新图片列表 - 九宫格布局
// 🔥 待识别徽章：尚未取得内容指纹、正在后台增量队列中的可见候选数
function updatePendingBadge(visibleImages) {
  const badge = document.getElementById('image-pending');
  if (!badge) return;
  const pending = (visibleImages || capturedImages.filter((img) => img.dupState !== 'hidden'))
    .filter((img) => !(img.analyzeState === 'ok' && img.sha256) &&
                     img.analyzeState !== 'unsupported' &&
                     img.analyzeState !== 'decode-failed' &&
                     img.analyzeState !== 'fetch-failed' &&
                     img.analyzeState !== 'stateful').length;
  if (pending > 0) {
    badge.textContent = `⚡${pending}`;
    badge.style.display = '';
    badge.title = `${pending} 张图片正在后台增量识别中`;
  } else {
    badge.style.display = 'none';
  }
}

function updateImagesList() {
  // 🔥 已确认隐藏的重复项（dupState==='hidden'）不进主列表，但记录仍保留、可从面板恢复
  const visibleImages = capturedImages.filter((img) => img.dupState !== 'hidden');
  imageCount.textContent = visibleImages.length;
  // 🔥 待识别徽章：进入增量去重队列但尚未取得内容指纹的可见候选数
  updatePendingBadge(visibleImages);

  if (visibleImages.length === 0) {
    imagesList.innerHTML = `
      <div class="empty-state">
        <p>点击"开始捕获"按钮开始捕获图片</p>
      </div>
    `;
    return;
  }

  // 🔥 根据筛选器过滤图片（图标/头像/动图/内容图片分类筛选）
  const filteredImages = visibleImages.filter((img) => {
    if (currentImageFilter === 'all') return true;
    return getImageCategory(img) === currentImageFilter;
  });

  if (filteredImages.length === 0) {
    imagesList.innerHTML = `
      <div class="empty-state">
        <p>没有找到该类型的图片</p>
      </div>
    `;
    return;
  }

  // 🔥 按内容类型分组（图标/Logo、头像/封面、动图/GIF、内容图片）
  // 小尺寸图与 GIF 会在缩略图加载完成后按真实尺寸/类型细化归类
  const groupedImages = {};
  filteredImages.forEach((img) => {
    const type = imageClassifier.labelFor(getImageCategory(img));
    if (!groupedImages[type]) {
      groupedImages[type] = [];
    }
    // 保存原始索引用于批量操作
    const originalIndex = capturedImages.indexOf(img);
    groupedImages[type].push({ ...img, originalIndex });
  });

  // 🔥 添加全选复选框
  let html = `
    <div class="select-all-container">
      <input type="checkbox" id="select-all-images" class="select-all-checkbox">
      <label for="select-all-images" class="select-all-label">全选当前列表</label>
      <span style="margin-left: auto; font-size: 12px; color: #999;">
        已选中: <span id="selected-count">0</span> / ${filteredImages.length}
      </span>
    </div>
  `;

  // 🔥 生成分组显示的HTML
  Object.keys(groupedImages).sort().forEach(type => {
    const images = groupedImages[type];
    const groupId = `group-${type}`;

    html += `
      <div class="media-group">
        <div class="group-header">
          <span class="group-title">${type}</span>
          <div class="group-info">
            <span class="group-count">${images.length} 张</span>
            <svg class="group-arrow" width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
              <path d="M6 8L2 4h8z"/>
            </svg>
          </div>
        </div>
        <div class="media-items-grid" id="${groupId}">
    `;

    html += images.map(img => {
      const fileName = getFileName(img.url, img.type);
      const isSelected = selectedImages.has(img.originalIndex);
      const loadId = `img-${img.originalIndex}`;
      return `
        <div class="grid-item" data-index="${img.originalIndex}">
          <input type="checkbox"
                 class="grid-checkbox"
                 data-index="${img.originalIndex}"
                 ${isSelected ? 'checked' : ''}>
          <label class="grid-checkbox-label"></label>
          <div class="grid-thumbnail" data-url="${img.url}" data-headers='${JSON.stringify(img.requestHeaders || {})}' data-load-id="${loadId}">
            <img src="${img.url}" alt="${fileName}" data-load-id="${loadId}" class="lazy-image">
            <div class="placeholder lazy-placeholder" style="display:none;">
              <svg class="placeholder-svg" viewBox="0 0 120 120" fill="none" xmlns="http://www.w3.org/2000/svg">
                <rect width="120" height="120" rx="12" fill="url(#pbg)"/>
                <rect x="38" y="36" width="44" height="34" rx="4" stroke="white" stroke-width="2.5" fill="none" opacity="0.85"/>
                <circle cx="49" cy="48" r="5" stroke="white" stroke-width="2" fill="none" opacity="0.85"/>
                <path d="M38 64 L52 52 L62 62 L68 56 L82 68 L82 66 Q82 70 78 70 L42 70 Q38 70 38 66 Z" fill="white" opacity="0.5"/>
                <text x="60" y="88" text-anchor="middle" fill="white" font-size="9" opacity="0.7">点击加载</text>
                <defs><linearGradient id="pbg" x1="0" y1="0" x2="120" y2="120"><stop stop-color="#a8c0ff"/><stop offset="1" stop-color="#3f2b96"/></linearGradient></defs>
              </svg>
            </div>
            <div class="grid-overlay">
              <button class="btn-icon preview" title="预览" data-url="${img.url}">
                <svg viewBox="0 0 16 16" fill="currentColor"><path d="M16 8s-3-5.5-8-5.5S0 8 0 8s3 5.5 8 5.5S16 8 16 8zM1.173 8a13.133 13.133 0 0 1 1.66-2.043C4.12 4.668 5.88 3.5 8 3.5c2.12 0 3.879 1.168 5.168 2.457A13.133 13.133 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755C11.879 11.332 10.119 12.5 8 12.5c-2.12 0-3.879-1.168-5.168-2.457A13.134 13.134 0 0 1 1.172 8z"/></svg>
              </button>
              <button class="btn-icon download" title="下载" data-url="${img.url}">
                <svg viewBox="0 0 16 16" fill="currentColor"><path d="M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5z"/><path d="M7.646 11.854a.5.5 0 0 0 .708 0l3-3a.5.5 0 0 0-.708-.708L8.5 10.293V1.5a.5.5 0 0 0-1 0v8.793L5.354 8.146a.5.5 0 1 0-.708.708l3 3z"/></svg>
              </button>
              <button class="btn-icon delete" title="删除" data-index="${img.originalIndex}">
                <svg viewBox="0 0 16 16" fill="currentColor"><path d="M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm2.5 0a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0V6z"/><path fill-rule="evenodd" d="M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1v1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4H4.118zM2.5 3V2h11v1h-11z"/></svg>
              </button>
            </div>
          </div>
          <div class="grid-filename" title="${img.url}">${fileName}</div>
        </div>
      `;
    }).join('');

    html += `
        </div>
      </div>
    `;
  });

  imagesList.innerHTML = html;

  // 🔥 绑定复选框事件（全选框/计数元素可能不存在，必须判空防御：
  //    一旦此处抛 TypeError，后面图片点击放大、占位符"点击加载"等绑定全部失效）
  const selectAllCheckbox = document.getElementById('select-all-images');
  const selectedCountSpan = document.getElementById('selected-count');
  const checkboxes = imagesList.querySelectorAll('.grid-checkbox');

  // 全选/取消全选
  if (selectAllCheckbox) {
    selectAllCheckbox.addEventListener('change', (e) => {
      const isChecked = e.target.checked;
      checkboxes.forEach(checkbox => {
        checkbox.checked = isChecked;
        const index = parseInt(checkbox.dataset.index);
        if (isChecked) {
          selectedImages.add(index);
        } else {
          selectedImages.delete(index);
        }
      });
      updateSelectedCount();
    });
  }

  // 单个复选框
  checkboxes.forEach(checkbox => {
    checkbox.addEventListener('change', (e) => {
      const index = parseInt(e.target.dataset.index);
      if (e.target.checked) {
        selectedImages.add(index);
      } else {
        selectedImages.delete(index);
      }
      updateSelectedCount();

      // 更新全选复选框状态
      if (selectAllCheckbox) {
        const allChecked = Array.from(checkboxes).every(cb => cb.checked);
        selectAllCheckbox.checked = allChecked && checkboxes.length > 0;
      }
    });
  });

  function updateSelectedCount() {
    if (selectedCountSpan) selectedCountSpan.textContent = selectedImages.size;
  }

  // 🔥 为所有图片添加加载事件监听器
  const lazyImages = imagesList.querySelectorAll('.lazy-image');
  lazyImages.forEach(img => {
    // 🔥 直接在图片元素上绑定点击放大（不依赖集中委托，命中链路最短、
    // 不受任何透明层/悬停层干扰）；stopPropagation 避免集中委托重复触发
    img.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleImageZoom(img.closest('.grid-thumbnail'));
    });

    // 加载成功时隐藏占位符
    img.addEventListener('load', () => {
      const placeholder = img.nextElementSibling;
      if (placeholder && placeholder.classList.contains('lazy-placeholder')) {
        placeholder.style.display = 'none';
      }
      // 🔥 按真实尺寸细化归类（小尺寸图 → 图标组）
      refineImageCategory(img);
    });

    // 加载失败时显示占位符
    img.addEventListener('error', () => {
      img.style.display = 'none';
      const placeholder = img.nextElementSibling;
      if (placeholder && placeholder.classList.contains('lazy-placeholder')) {
        placeholder.style.display = 'flex';
        placeholder.style.cursor = 'pointer';

        // 添加点击加载事件：加载后图片在列表内原地放大（一次点击达成放大查看）
        placeholder.onclick = () => {
          const thumb = placeholder.closest('.grid-thumbnail');
          loadImagePreview(placeholder).then(() => {
            toggleImageZoom(thumb);
          });
        };
      }
    });
  });
}

// 🔥 记录当前已渲染的视频 URL（用于增量更新）
let renderedVideoUrls = new Set();

// 🔥 创建视频元素的辅助函数
function createVideoElement(video) {
  const fileName = getFileName(video.url, video.type);
  const uniqueId = `video-streaming-${video.originalIndex}`;
  const isStreaming = isStreamingVideo(video.url);
  const streamType = isStreaming ? detectStreamType(video.url) : null;

  // 计算关联信息
  let relatedHtml = '';
  const related = video.relatedAudios || video.relatedVideos;
  if (related && related.length > 0) {
    const relatedType = video.relatedAudios ? '音频' : '视频';
    relatedHtml = '<div style="font-size: 10px; color: #4caf50; padding: 4px; background: #e8f5e9; border-radius: 4px; margin-top: 4px;">🔗 关联 ' + relatedType + ': ' + related.length + ' 个</div>';
  }

  // 创建包装器
  const wrapper = document.createElement('div');
  wrapper.className = 'video-player-wrapper';
  wrapper.dataset.index = video.originalIndex;
  wrapper.dataset.url = video.url;

  // 创建视频容器
  const videoContainer = document.createElement('div');
  videoContainer.style.position = 'relative';

  // 创建视频元素
  const videoElement = document.createElement('video');
  videoElement.id = uniqueId;
  videoElement.className = isStreaming ? 'video-player streaming-video' : 'video-player';
  // 🔥 首帧作为封面：不设置 poster 占位图，preload=metadata 让原生 <video>
  // 加载到首个可解码帧后直接显示视频首帧（比 SVG 占位图直观得多）
  videoElement.preload = 'metadata';
  videoElement.controls = true;
  videoElement.playsInline = true;
  // 🔥 不要设置 crossOrigin：CORS 模式下，未返回 Access-Control-Allow-Origin 的
  // 媒体源会在网络层直接加载失败（黑屏无法播放）。no-cors 模式下 <video> 播放
  // 不受 CORS 限制（与网页内嵌视频行为一致）
  videoElement.muted = true; // 🔥 默认静音（满足自动播放策略，声音可手动开启）

  // 🔥 封面懒加载：创建时不发起任何网络请求，卡片进入视口（±200px）才开始加载。
  // 长列表时避免几十个视频同时抢带宽 —— 可见卡片的封面反而秒出。
  // 隐藏的 Tab 面板（display:none）不会触发 IntersectionObserver，
  // 因此停在图片 Tab 时视频 Tab 的封面完全不消耗带宽
  videoElement.dataset.loadState = 'idle';
  const activateVideo = () => {
    if (videoElement.dataset.loadState !== 'idle') return;
    videoElement.dataset.loadState = 'loading';
    if (isStreaming) {
      initializeHlsForVideo(videoElement, video.url);
    } else {
      // 直链：媒体栈自动用 Range 请求只取 metadata + 首帧数据
      videoElement.src = video.url;
    }
  };
  wrapper._activateVideo = activateVideo;

  if (typeof IntersectionObserver !== 'undefined') {
    const lazyObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          lazyObserver.disconnect();
          activateVideo();
        }
      });
    }, { rootMargin: '200px 0px' }); // 提前 200px 预加载：滚动/切 Tab 时封面几乎立即出现
    lazyObserver.observe(wrapper);
  } else {
    // 兜底：极老环境无 IntersectionObserver，直接加载
    activateVideo();
  }

  videoContainer.appendChild(videoElement);

  // 🔥 显式播放按钮覆盖层：无论原生控件是否可用，卡片上永远有可点击的播放入口
  // （部分视频原生控件不出现/不可用时，用户仍能一键播放或跳转新窗口）
  const playOverlay = document.createElement('div');
  playOverlay.className = 'video-play-overlay';
  playOverlay.innerHTML = `
    <div class="video-play-btn">▶</div>
    <div class="video-play-hint">点击播放</div>
  `;
  videoContainer.appendChild(playOverlay);

  playOverlay.addEventListener('click', (e) => {
    e.stopPropagation();
    // 🔥 未激活（尚未进入视口被懒加载）先激活再播放
    if (videoElement.dataset.loadState === 'idle') {
      activateVideo();
    }
    // 🔥 标记用户主动播放：流媒体首帧加载完成时不再自动暂停回封面态
    videoElement._userRequestedPlay = true;
    // 流媒体：恢复分片加载（首帧封面态会 stopLoad 节流）
    if (videoElement._hls) {
      try { videoElement._hls.startLoad(-1); } catch (err) { /* 忽略 */ }
    }
    const p = videoElement.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        playOverlay.classList.add('hidden');
      }).catch(() => {
        // 内嵌播放失败：
        // - 流媒体 → 尝试 hls.js 恢复
        // - 直链 → 用新窗口的完整播放器打开（支持更多格式/无 CORS 限制）
        if (videoElement._hls) {
          try { videoElement._hls.recoverMediaError(); } catch (err) { /* 忽略 */ }
          try { videoElement._hls.startLoad(); } catch (err) { /* 忽略 */ }
          videoElement.play().then(() => playOverlay.classList.add('hidden')).catch(() => { /* 保持覆盖层 */ });
        } else {
          chrome.tabs.create({ url: video.url });
        }
      });
    }
  });

  // 原生播放开始 → 隐藏覆盖层（露出原生控制条）
  videoElement.addEventListener('playing', () => {
    playOverlay.classList.add('hidden');
  });

  // 🔥 加载失败时标记错误状态（卡片变暗 + 文件名变红 + 覆盖层提示改文案）
  videoElement.addEventListener('error', () => {
    wrapper.classList.add('video-error');
    const hint = playOverlay.querySelector('.video-play-hint');
    if (hint) hint.textContent = '无法内嵌播放，点击用新窗口打开';
  });

  // 添加流媒体徽章
  if (isStreaming && streamType) {
    const badge = document.createElement('div');
    badge.style.cssText = 'position: absolute; top: 8px; right: 8px; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; font-size: 10px; padding: 4px 8px; border-radius: 4px; z-index: 5; font-weight: 600;';
    badge.textContent = streamType;
    videoContainer.appendChild(badge);
  }

  wrapper.appendChild(videoContainer);

  // 创建文件名
  const filenameDiv = document.createElement('div');
  filenameDiv.className = 'video-filename';
  filenameDiv.title = video.url;
  filenameDiv.textContent = fileName + (relatedHtml ? relatedHtml : '');
  wrapper.appendChild(filenameDiv);

  // 创建操作按钮容器
  const actionsDiv = document.createElement('div');
  actionsDiv.className = 'video-actions';

  // 新窗口按钮
  const newTabBtn = document.createElement('button');
  newTabBtn.className = 'btn-icon open-new-tab';
  newTabBtn.title = '新窗口播放';
  newTabBtn.dataset.url = video.url;
  newTabBtn.innerHTML = `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M8.636 3.5a.5.5 0 0 0-.5-.5H1.5A1.5 1.5 0 0 0 0 4.5v7A1.5 1.5 0 0 0 1.5 13h6.636a.5.5 0 0 0 .5-.5v-1h1v1a1.5 1.5 0 0 1-1.5 1.5H1.5A1.5 1.5 0 0 1 0 11.5v-7A1.5 1.5 0 0 1 1.5 3.5h6.636a.5.5 0 0 0 .5-.5v-1zM7.5 2a.5.5 0 0 1 .5-.5h5a.5.5 0 0 1 0 1H8a.5.5 0 0 1-.5-.5v-1A1.5 1.5 0 0 1 9 1h1.276a.5.5 0 0 1 0-1H9a2.5 2.5 0 0 0-2.5 2.5v7a2.5 2.5 0 0 0 2.5 2.5h1.276a.5.5 0 0 1 0 1H9a1.5 1.5 0 0 1-1.5-1.5v-7A1.5 1.5 0 0 1 9 1h1.276a.5.5 0 0 1 .5-.5v-1z"/></svg><span>新窗口</span>`;

  // 下载按钮
  const downloadBtn = document.createElement('button');
  downloadBtn.className = 'btn-icon download';
  downloadBtn.title = '下载';
  downloadBtn.dataset.url = video.url;
  downloadBtn.innerHTML = `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5z"/><path d="M7.646 11.854a.5.5 0 0 0 .708 0l3-3a.5.5 0 0 0-.708-.708L8.5 10.293V1.5a.5.5 0 0 0-1 0v8.793L5.354 8.146a.5.5 0 1 0-.708.708l3 3z"/></svg>`;

  // 删除按钮
  const deleteBtn = document.createElement('button');
  deleteBtn.className = 'btn-icon delete';
  deleteBtn.title = '删除';
  deleteBtn.dataset.index = video.originalIndex;
  deleteBtn.innerHTML = `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm2.5 0a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0V6z"/><path fill-rule="evenodd" d="M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1v1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4H4.118zM2.5 3V2h11v1h-11z"/></svg>`;

  actionsDiv.appendChild(newTabBtn);
  actionsDiv.appendChild(downloadBtn);
  actionsDiv.appendChild(deleteBtn);
  wrapper.appendChild(actionsDiv);

  return wrapper;
}

// 🔥 更新视频列表 - 增量更新，避免重渲染导致播放中断
function updateVideosList() {
  videoCount.textContent = capturedVideos.length;

  if (capturedVideos.length === 0) {
    videosList.innerHTML = `
      <div class="empty-state">
        <p>点击"开始捕获"按钮开始捕获视频</p>
      </div>
    `;
    renderedVideoUrls.clear();
    return;
  }

  // 🔥 需要重建分组的情形：
  // 1) 首次渲染；2) 出现了当前 DOM 中没有对应容器的新分组类型。
  // 修复：增量更新时若先收到 mp4（只建"普通视频"组），后到的 m3u8 因
  // #streaming-videos-grid 不存在而被静默丢弃（标记为已渲染但未挂载 DOM）
  const hasStreaming = capturedVideos.some((v) => isStreamingVideo(v.url));
  const hasRegular = capturedVideos.some((v) => !isStreamingVideo(v.url));
  const streamingGroupMissing = hasStreaming && !videosList.querySelector('#streaming-group');
  const regularGroupMissing = hasRegular && !videosList.querySelector('#regular-group');

  if (renderedVideoUrls.size === 0 || streamingGroupMissing || regularGroupMissing) {
    videosList.innerHTML = '';
    renderedVideoUrls.clear();
    createVideoGroups();
    updateGroupCounts();
    return;
  }

  // 🔥 增量更新：只添加新视频（此时两类分组容器都已存在）
  capturedVideos.forEach((video, index) => {
    const normalizedUrl = normalizeVideoUrl(video.url);
    if (!renderedVideoUrls.has(normalizedUrl)) {
      // 这是新视频，需要添加
      const videoWithIndex = { ...video, originalIndex: index };
      const videoElement = createVideoElement(videoWithIndex);

      // 找到对应的容器并添加
      const isStreaming = isStreamingVideo(video.url);
      const gridId = isStreaming ? 'streaming-videos-grid' : 'regular-videos-grid';
      const grid = videosList.querySelector(`#${gridId}`);

      if (grid) {
        grid.appendChild(videoElement);
        // 🔥 网络加载由封面懒加载（IntersectionObserver）在卡片进入视口时触发，
        // 此处不再立即初始化 HLS
      }

      renderedVideoUrls.add(normalizedUrl);
    }
  });

  // 🔥 更新分组标题的计数
  updateGroupCounts();
}

// 🔥 创建视频分组结构
function createVideoGroups() {
  const streamingVideos = [];
  const regularVideos = [];

  capturedVideos.forEach((video, index) => {
    const videoWithIndex = { ...video, originalIndex: index };
    if (isStreamingVideo(video.url)) {
      streamingVideos.push(videoWithIndex);
    } else {
      regularVideos.push(videoWithIndex);
    }
  });

  let html = '';

  // 流媒体视频分组
  if (streamingVideos.length > 0) {
    html += `
      <div class="media-group" id="streaming-group">
        <div class="group-header">
          <span class="group-title">🎬 流媒体视频 (<span id="streaming-count">${streamingVideos.length}</span>)</span>
          <div class="group-info">
            <span class="group-count">HLS/m3u8/TS/M4S</span>
            <svg class="group-arrow" width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
              <path d="M6 8L2 4h8z"/>
            </svg>
          </div>
        </div>
        <div class="media-videos-grid" id="streaming-videos-grid">
        </div>
      </div>
    `;
  }

  // 普通视频分组
  if (regularVideos.length > 0) {
    html += `
      <div class="media-group" id="regular-group">
        <div class="group-header">
          <span class="group-title">📹 普通视频 (<span id="regular-count">${regularVideos.length}</span>)</span>
          <div class="group-info">
            <span class="group-count">MP4/WEBM</span>
            <svg class="group-arrow" width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
              <path d="M6 8L2 4h8z"/>
            </svg>
          </div>
        </div>
        <div class="media-videos-grid" id="regular-videos-grid">
        </div>
      </div>
    `;
  }

  videosList.innerHTML = html;

  // 初始化所有现有视频
  [...streamingVideos, ...regularVideos].forEach(video => {
    const normalizedUrl = normalizeVideoUrl(video.url);
    renderedVideoUrls.add(normalizedUrl);
    const videoElement = createVideoElement(video);
    const isStreaming = isStreamingVideo(video.url);
    const gridId = isStreaming ? 'streaming-videos-grid' : 'regular-videos-grid';
    const grid = videosList.querySelector(`#${gridId}`);

    if (grid) {
      grid.appendChild(videoElement);
      // 🔥 网络加载由封面懒加载（IntersectionObserver）在卡片进入视口时触发，
      // 此处不再立即初始化 HLS
    }
  });
}

// 🔥 更新分组计数
function updateGroupCounts() {
  const streamingCount = capturedVideos.filter(v => isStreamingVideo(v.url)).length;
  const regularCount = capturedVideos.length - streamingCount;

  const streamingCountEl = videosList.querySelector('#streaming-count');
  const regularCountEl = videosList.querySelector('#regular-count');

  if (streamingCountEl) streamingCountEl.textContent = streamingCount;
  if (regularCountEl) regularCountEl.textContent = regularCount;
}

// 🔥 为单个视频初始化 HLS（由封面懒加载在卡片进入视口时调用）
function initializeHlsForVideo(videoElement, url) {
  if (!url.includes('.m3u8') && !url.includes('.m3u')) {
    return;
  }

  if (typeof Hls !== 'undefined' && Hls.isSupported()) {
    try {
      const hls = new Hls({
        debug: false,
        // 🔥 MV3 扩展页面 CSP 为 script-src 'self'，hls.js 的 blob: worker 会被
        // CSP 拦截，必须禁用 worker（hls.js 在主线程 demux，功能不受影响）
        enableWorker: false,
        // 🔥 首帧作为封面：不自动加载/播放整个流，只加载首个分片展示首帧，
        // 点击 ▶ 后再恢复加载（避免列表里 N 个视频同时自动播放 + 浪费带宽）
        autoStartLoad: false,
        // 🔥 加速首帧：manifest 解析期间并行预取首个分片，省一个串行往返
        startFragPrefetch: true,
        lowLatencyMode: true,
        backBufferLength: 90
      });

      hls.loadSource(url);
      hls.attachMedia(videoElement);

      hls.on(Hls.Events.MANIFEST_PARSED, function() {
        // 加载首个分片以渲染首帧封面（不自动播放）
        hls.startLoad(-1);
      });

      hls.on(Hls.Events.FRAG_BUFFERED, function() {
        // 🔥 首个分片缓冲完成：若用户未主动点击播放，停在第 0 帧作为封面
        // 并停止继续拉取分片（带宽最小化）；用户点击 ▶ 后 startLoad + play
        if (!videoElement._userRequestedPlay && videoElement.paused) {
          videoElement.pause();
          if (typeof hls.pauseLoading === 'function') {
            hls.pauseLoading();
          } else {
            hls.stopLoad();
          }
        }
      });

      hls.on(Hls.Events.ERROR, function(event, data) {
        if (data.fatal) {
          switch (data.type) {
            case Hls.ErrorTypes.NETWORK_ERROR:
              hls.startLoad();
              break;
            case Hls.ErrorTypes.MEDIA_ERROR:
              hls.recoverMediaError();
              break;
            default:
              break;
          }
        }
      });

      videoElement._hls = hls;
    } catch (error) {
      // hls.js 初始化失败
    }
  } else if (videoElement.canPlayType('application/vnd.apple.mpegurl')) {
    // Safari 原生支持 HLS
    videoElement.src = url;
    videoElement.addEventListener('loadedmetadata', function() {
      videoElement.play().catch(err => {
        // 静默处理自动播放失败
      });
    });
  }
}

// 🔥 显示通知提示
function showNotification(message, type = 'info') {
  // 创建通知元素
  const notification = document.createElement('div');
  notification.className = `notification notification-${type}`;
  notification.textContent = message;
  notification.style.cssText = `
    position: fixed;
    top: 20px;
    right: 20px;
    background: ${type === 'warning' ? '#ff9800' : '#4caf50'};
    color: white;
    padding: 12px 20px;
    border-radius: 8px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
    z-index: 10000;
    animation: slideIn 0.3s ease;
    max-width: 300px;
    font-size: 13px;
  `;

  document.body.appendChild(notification);

  // 3秒后自动消失
  setTimeout(() => {
    notification.style.animation = 'slideOut 0.3s ease';
    setTimeout(() => {
      if (notification.parentNode) {
        notification.parentNode.removeChild(notification);
      }
    }, 300);
  }, 3000);
}

// 删除视频
function deleteVideo(index) {
  capturedVideos.splice(index, 1);
  // 🔥 清空已渲染的视频缓存，强制完全重新渲染
  renderedVideoUrls.clear();
  updateVideosList();
  saveCapturedData();
}
// 🔥 更新音频列表 - 支持九宫格布局
function updateAudiosList() {
  audioCount.textContent = capturedAudios.length;

  if (capturedAudios.length === 0) {
    audiosList.innerHTML = `
      <div class="empty-state">
        <p>点击"开始捕获"按钮开始捕获音频</p>
      </div>
    `;
    return;
  }

  // 🔥 分离流媒体音频和普通音频
  const streamingAudios = [];
  const regularAudios = [];

  capturedAudios.forEach((audio, index) => {
    const audioWithIndex = { ...audio, originalIndex: index };
    // 检查是否为流媒体格式
    if (isStreamingAudio(audio.url)) {
      streamingAudios.push(audioWithIndex);
    } else {
      regularAudios.push(audioWithIndex);
    }
  });

  let html = '';

  // 🔥 渲染流媒体音频（使用播放器布局）
  if (streamingAudios.length > 0) {
    html += `
      <div class="media-group">
        <div class="group-header">
          <span class="group-title">🎵 流媒体音频 (${streamingAudios.length})</span>
          <div class="group-info">
            <span class="group-count">HLS/TS/M4S</span>
            <svg class="group-arrow" width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
              <path d="M6 8L2 4h8z"/>
            </svg>
          </div>
        </div>
        <div class="media-videos-grid">
    `;

    html += streamingAudios.map(audio => {
      const fileName = getFileName(audio.url, audio.type);

      // 计算关联信息
      let relatedHtml = '';
      if (audio.relatedVideos && audio.relatedVideos.length > 0) {
        relatedHtml = '<div style="font-size: 10px; color: #4caf50; padding: 4px; background: #e8f5e9; border-radius: 4px; margin-top: 4px;">🔗 关联视频: ' + audio.relatedVideos.length + ' 个</div>';
      }

      // 检测流格式类型
      const streamType = detectAudioStreamType(audio.url);
      const streamBadge = `<div style="position: absolute; top: 8px; right: 8px; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; font-size: 10px; padding: 4px 8px; border-radius: 4px; z-index: 5; font-weight: 600;">${streamType}</div>`;

      return `
        <div class="video-player-wrapper" data-index="${audio.originalIndex}" data-url="${audio.url}">
          <div style="position: relative; width: 100%; height: 200px; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); display: flex; align-items: center; justify-content: center;">
            ${streamBadge}
            <div style="color: white; text-align: center;">
              <div style="font-size: 64px; margin-bottom: 12px;">🎵</div>
              <div style="font-size: 14px; font-weight: 600; margin-bottom: 4px;">${streamType} 流媒体音频</div>
              <div style="font-size: 12px; opacity: 0.9;">点击下方按钮下载</div>
            </div>
          </div>
          <div class="video-filename" title="${audio.url}">${fileName}${relatedHtml}</div>
          <div class="video-actions">
            <button class="btn-icon download" title="下载音频" data-url="${audio.url}">
              <svg viewBox="0 0 16 16" fill="currentColor"><path d="M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5z"/><path d="M7.646 11.854a.5.5 0 0 0 .708 0l3-3a.5.5 0 0 0-.708-.708L8.5 10.293V1.5a.5.5 0 0 0-1 0v8.793L5.354 8.146a.5.5 0 1 0-.708.708l3 3z"/></svg>
              <span>下载</span>
            </button>
            <button class="btn-icon delete" title="删除" data-index="${audio.originalIndex}">
              <svg viewBox="0 0 16 16" fill="currentColor"><path d="M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm2.5 0a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0V6z"/><path fill-rule="evenodd" d="M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1v1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4H4.118zM2.5 3V2h11v1h-11z"/></svg>
              <span>删除</span>
            </button>
          </div>
        </div>
      `;
    }).join('');

    html += `
        </div>
      </div>
    `;
  }

  // 🔥 渲染普通音频（列表布局）
  if (regularAudios.length > 0) {
    html += `
      <div class="media-group">
        <div class="group-header">
          <span class="group-title">🎵 普通音频 (${regularAudios.length})</span>
          <div class="group-info">
            <span class="group-count">MP3/AAC</span>
            <svg class="group-arrow" width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
              <path d="M6 8L2 4h8z"/>
            </svg>
          </div>
        </div>
        <div class="regular-media-list">
    `;

    html += regularAudios.map((audio, index) => `
      <div class="media-item" data-index="${index}">
        <div class="media-thumbnail">
          <div class="placeholder">🎵</div>
        </div>
        <div class="media-info">
          <div class="media-url">${audio.url}</div>
          <div class="media-size">${audio.size || '未知大小'}</div>
          <span class="media-type">${audio.type || 'audio'}</span>
        </div>
        <div class="media-actions">
          <button class="btn-icon download" title="下载" data-url="${audio.url}">
            <svg viewBox="0 0 16 16" fill="currentColor"><path d="M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5z"/><path d="M7.646 11.854a.5.5 0 0 0 .708 0l3-3a.5.5 0 0 0-.708-.708L8.5 10.293V1.5a.5.5 0 0 0-1 0v8.793L5.354 8.146a.5.5 0 1 0-.708.708l3 3z"/></svg>
          </button>
          <button class="btn-icon delete" title="删除" data-index="${index}">
            <svg viewBox="0 0 16 16" fill="currentColor"><path d="M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm2.5 0a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0V6z"/><path fill-rule="evenodd" d="M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1v1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4H4.118zM2.5 3V2h11v1h-11z"/></svg>
          </button>
        </div>
      </div>
    `).join('');

    html += `
        </div>
      </div>
    `;
  }

  audiosList.innerHTML = html;

  // 🔥 绑定事件
  const audioDeleteBtns = audiosList.querySelectorAll('.delete');
  audioDeleteBtns.forEach(btn => {
    btn.addEventListener('click', (e) => {
      const index = parseInt(e.currentTarget.dataset.index);
      if (!isNaN(index)) {
        deleteAudio(index);
      }
    });
  });

  const audioDownloadBtns = audiosList.querySelectorAll('.download');
  audioDownloadBtns.forEach(btn => {
    btn.addEventListener('click', (e) => {
      const url = e.currentTarget.dataset.url;
      if (url) {
        handleDownload(url);
      }
    });
  });
}

// 预览媒体
function previewMedia(url) {
  window.open(url, '_blank');
}

// 🔥 打开视频模态框
function openVideoModal(videoUrl, videoType) {
  const modal = document.getElementById('videoModal');
  const videoPlayer = document.getElementById('videoPlayer');
  const videoSource = document.getElementById('videoSource');
  const videoInfo = document.getElementById('videoInfo');

  // 设置视频源
  videoSource.src = videoUrl;
  videoSource.type = videoType || 'video/mp4';

  // 显示视频信息
  videoInfo.innerHTML = `
    <p><strong>视频地址:</strong> ${videoUrl}</p>
    <p><strong>视频类型:</strong> ${videoType || 'video/mp4'}</p>
  `;

  // 显示模态框
  modal.classList.add('active');

  // 加载并播放视频
  videoPlayer.load();
  videoPlayer.play().catch(err => {
  });

  // 阻止事件冒泡
  modal.querySelector('.modal-content').addEventListener('click', (e) => {
    e.stopPropagation();
  });
}

// 🔥 关闭视频模态框
function closeVideoModal() {
  const modal = document.getElementById('videoModal');
  const videoPlayer = document.getElementById('videoPlayer');

  // 暂停视频
  videoPlayer.pause();
  videoPlayer.currentTime = 0;

  // 隐藏模态框
  modal.classList.remove('active');
}

// ============================================================
// 🔥 图片列表内原地缩放：点击缩略图在原格子放大（contain 完整显示、
//    盖过相邻卡片、带阴影浮起），再点/ESC/点击列表外收回；同时只有一张放大
// ============================================================
let zoomedThumbnail = null;

function collapseImageZoom() {
  if (!zoomedThumbnail) return;
  zoomedThumbnail.classList.remove('zoom-open');
  const host = zoomedThumbnail.closest('.grid-item');
  if (host) host.classList.remove('zoom-host');
  zoomedThumbnail = null;
}

function toggleImageZoom(thumb) {
  if (!thumb) return;
  if (zoomedThumbnail === thumb) {
    collapseImageZoom();
    return;
  }
  collapseImageZoom();
  thumb.classList.add('zoom-open');
  const host = thumb.closest('.grid-item');
  if (host) host.classList.add('zoom-host');
  zoomedThumbnail = thumb;
}

// 点击列表空白区域或其它卡片时收回（点击缩略图本身由 toggle 逻辑处理）
document.addEventListener('click', (e) => {
  if (zoomedThumbnail && !e.target.closest('.grid-thumbnail')) {
    collapseImageZoom();
  }
});

// 🔥 监听 ESC 键：收回放大图片 / 关闭视频模态框
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    collapseImageZoom();
    const modal = document.getElementById('videoModal');
    if (modal.classList.contains('active')) {
      closeVideoModal();
    }
  }
});

// 🔥 视频模态框关闭绑定（原先用内联 onclick，被 MV3 CSP 拦截导致关闭失效）
document.getElementById('videoModalOverlay').addEventListener('click', closeVideoModal);
document.getElementById('videoModalCloseBtn').addEventListener('click', closeVideoModal);


// 下载单个媒体
async function downloadMedia(url, index, type) {

  // 🔥 如果是视频，检查是否为流媒体格式
  if (type === 'video') {
    const downloader = new StreamVideoDownloader();
    const streamType = downloader.detectStreamType(url);


    if (downloader.isStreamUrl(url)) {

      // 显示进度提示
      const progress = document.getElementById('downloadProgress');
      const progressText = document.getElementById('progressText');
      const progressFill = document.getElementById('progressFill');

      progress.classList.add('active');
      progressText.textContent = '正在检测视频格式...';
      progressFill.style.width = '0%';

      try {
        // 🔥 获取当前标签页的 Cookie 和 User-Agent
        const currentTab = await new Promise((resolve) => {
          chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            resolve(tabs[0]);
          });
        });

        if (!currentTab) {
          throw new Error('无法获取当前标签页信息');
        }


        // 🔥 通过 background script 获取 Cookie（因为 popup 可能没有 cookies 权限）
        const cookies = await new Promise((resolve) => {
          chrome.runtime.sendMessage(
            {
              action: 'getCookies',
              url: currentTab.url
            },
            (response) => {
              resolve(response?.cookies || []);
            }
          );
        });

        // 转换 Cookie 为格式字符串
        const cookieString = cookies.map(c => `${c.name}=${c.value}`).join('; ');

        // 下载并处理流媒体（传递 Cookie 和 UA）
        const result = await downloader.download(url, ({ type: msgType, percent, message }) => {

          if (msgType === 'progress') {
            progressText.textContent = `${message} (${percent}%)`;
            progressFill.style.width = `${percent}%`;
          } else if (msgType === 'info') {
            progressText.textContent = message;
          }
        }, {
          cookie: cookieString,
          userAgent: navigator.userAgent,
          referer: currentTab.url
        });


        if (result.success) {
          progressText.textContent = '下载完成！';

          // 触发浏览器下载
          downloader.triggerDownload(result.blob, result.filename);

          // 🔥 显示成功信息
          if (result.conversionTip) {
            setTimeout(() => {
              alert(`⚠️ FFmpeg转换失败，已下载原始文件\n\n${result.conversionTip}\n\n提示：请确保已安装 FFmpeg 和 Native Host。\n运行: cd native_host && ./install.sh`);
            }, 500);
          } else if (result.isZip) {
            setTimeout(() => {
              alert('⚠️ FFmpeg不可用，已下载ZIP文件\n\nZIP文件包含：\n- m3u8播放列表\n- 所有TS视频分片\n- README说明文档\n\n请安装 FFmpeg 以自动转换为 MP4。\n运行: cd native_host && ./install.sh');
            }, 500);
          } else {
            // ✅ 成功转换为 MP4
            setTimeout(() => {
            }, 500);
          }

          // 延迟关闭进度提示
          setTimeout(() => {
            progress.classList.remove('active');
          }, 3000);
        }

      } catch (error) {

        const errorMsg = error.message || '未知错误';
        alert(`❌ 流媒体下载失败！\n\n错误信息: ${errorMsg}\n\n可能的原因：\n1. Native Host 未安装\n2. FFmpeg 未安装\n3. 网络连接问题\n\n解决方案：\ncd native_host\n./install.sh\n\n将尝试使用浏览器直接下载。`);

        // 降级方案：使用浏览器直接下载
        progress.classList.remove('active');
        chrome.downloads.download({
          url: url,
          saveAs: true
        });
      }

      return;
    } else {
    }
  }

  // 非流媒体或非视频，使用浏览器直接下载

  // 🔥 查找媒体对象的请求头信息
  const mediaItem = [...capturedImages, ...capturedVideos, ...capturedAudios].find(m => m.url === url);
  const requestHeaders = mediaItem?.requestHeaders;

  // 🔥 通过background script下载（绕过CORS）
  try {

    // 发送消息到background script进行下载
    const response = await new Promise((resolve) => {
      chrome.runtime.sendMessage(
        {
          action: 'downloadFile',
          url: url,
          requestHeaders: requestHeaders
        },
        (response) => {
          resolve(response);
        }
      );
    });

    if (response && response.success) {
    } else {
      throw new Error(response?.error || '下载失败');
    }
  } catch (error) {

    // 降级方案：使用chrome.downloads.download
    chrome.downloads.download({
      url: url,
      saveAs: true
    });
  }
}

// 🔥 从URL中提取文件名的辅助函数
function extractFileName(url) {
  try {
    const urlObj = new URL(url);
    const pathname = urlObj.pathname;

    // 提取文件名
    let fileName = pathname.split('/').pop();

    // 如果没有扩展名，根据URL或其他信息添加扩展名
    if (fileName && !fileName.includes('.')) {
      // 可能是Twitter格式（如?format=jpg）
      const urlParams = new URLSearchParams(urlObj.search);
      const format = urlParams.get('format');
      if (format) {
        fileName += '.' + format;
      } else {
        // 默认扩展名
        fileName = 'download';
      }
    }

    // 如果文件名为空，使用默认名称
    if (!fileName) {
      const timestamp = Date.now();
      fileName = `download_${timestamp}`;
    }

    return fileName;
  } catch (e) {
    return `download_${Date.now()}`;
  }
}

// 🔥 通过background script下载文件（绕过CORS）
// 🔥 并发执行器：批量下载不再串行等待，limit 路并发跑完所有任务
async function runWithConcurrency(tasks, limit, onProgress) {
  const results = new Array(tasks.length);
  let next = 0;
  let done = 0;
  const workers = Array.from({ length: Math.min(limit, Math.max(tasks.length, 1)) }, async () => {
    while (next < tasks.length) {
      const i = next++;
      try {
        results[i] = await tasks[i]();
      } catch (e) {
        results[i] = { success: false, error: e && e.message };
      }
      done++;
      if (onProgress) onProgress(done, tasks.length);
    }
  });
  await Promise.all(workers);
  return results;
}

// 🔥 批量下载：走与单下载相同的原生下载栈（chrome.downloads），
// 并发执行 + Cookie 认证 + 序号前缀保序，不再走 base64→Blob→ZIP 的慢通道
function downloadViaDownloadsApi(item, ordinal) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      {
        action: 'downloadFile',
        url: item.url,
        requestHeaders: item.requestHeaders,
        saveAs: false, // 批量下载不弹另存为对话框
        filenamePrefix: `${String(ordinal).padStart(3, '0')}_`
      },
      (response) => {
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(response || { success: false, error: '无响应' });
        }
      }
    );
  });
}

// 下载全部 - 🔥 原生下载栈并行批量（不再打包 base64→ZIP）
async function downloadAll(type) {
  // 🔥 图片：跳过已确认为重复而隐藏的项（隐藏≠删除，恢复后可再下载）
  const items = type === 'images' ? capturedImages.filter((img) => img.dupState !== 'hidden') :
                  type === 'videos' ? capturedVideos : capturedAudios;

  if (items.length === 0) {
    alert('没有可下载的媒体文件');
    return;
  }

  // 显示进度提示
  const progress = document.getElementById('downloadProgress');
  const progressText = document.getElementById('progressText');
  const progressFill = document.getElementById('progressFill');

  progress.classList.add('active');
  progressFill.style.width = '0%';

  try {
    if (type === 'videos') {
      // 🔥 视频分流：直链走原生下载栈并行；流媒体走 FFmpeg 顺序转换（本身耗时）
      const downloader = new StreamVideoDownloader();
      const streams = items.filter((v) => downloader.isStreamUrl(v.url));
      const directs = items.filter((v) => !downloader.isStreamUrl(v.url));
      const total = items.length;
      let done = 0;
      const tick = () => {
        progressText.textContent = `正在下载 ${done}/${total} 个视频...`;
        progressFill.style.width = `${Math.round((done / total) * 100)}%`;
      };

      // 直链视频：并发 8 原生下载
      const directResults = await runWithConcurrency(
        directs.map((item, idx) => () => downloadViaDownloadsApi(item, idx + 1)),
        8,
        () => { done++; tick(); }
      );

      // 流媒体：逐个 FFmpeg 转换（顺序，避免并发转换互相抢 CPU）
      let streamOk = 0;
      for (let i = 0; i < streams.length; i++) {
        done++;
        tick();
        progressText.textContent = `正在转换流媒体 ${i + 1}/${streams.length}（FFmpeg，耗时较长）...`;
        try {
          // 获取当前标签页的 Cookie / UA / Referer（与单个下载流程一致）
          const currentTab = await new Promise((resolve) => {
            chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve(tabs[0]));
          });
          const cookies = await new Promise((resolve) => {
            chrome.runtime.sendMessage({ action: 'getCookies', url: currentTab.url }, (r) => resolve(r?.cookies || []));
          });
          const cookieString = cookies.map((c) => `${c.name}=${c.value}`).join('; ');

          const result = await downloader.download(streams[i].url, () => {}, {
            cookie: cookieString,
            userAgent: navigator.userAgent,
            referer: currentTab.url
          });
          if (result.success) {
            downloader.triggerDownload(result.blob, result.filename);
            streamOk++;
          }
        } catch (e) {
          // 转换失败：降级为浏览器直接下载该流
          chrome.downloads.download({ url: streams[i].url, saveAs: false, conflictAction: 'uniquify' });
        }
      }

      const directOk = directResults.filter((r) => r && r.success).length;
      progressText.textContent = `✅ 完成！直链成功 ${directOk}/${directs.length}，流媒体成功 ${streamOk}/${streams.length}`;
      progressFill.style.width = '100%';
      setTimeout(() => progress.classList.remove('active'), 3000);
      return;
    }

    // 图片 / 音频：全部并发 8 原生下载
    const results = await runWithConcurrency(
      items.map((item, idx) => () => downloadViaDownloadsApi(item, idx + 1)),
      8,
      (d, n) => {
        progressText.textContent = `正在下载 ${d}/${n} 个文件...`;
        progressFill.style.width = `${Math.round((d / n) * 100)}%`;
      }
    );
    const ok = results.filter((r) => r && r.success).length;
    progressText.textContent = `✅ 完成！成功 ${ok}/${items.length} 个文件`;
    progressFill.style.width = '100%';
    setTimeout(() => progress.classList.remove('active'), 3000);

  } catch (error) {
    progress.classList.remove('active');
    alert('批量下载失败: ' + error.message);
  }
}

// 删除媒体
function deleteMedia(index, type) {
  if (type === 'image') {
    const removed = capturedImages[index];
    capturedImages.splice(index, 1);
    if (removed) dropBytesCacheFor(removed.url); // 字节持久缓存同步清理
    rebuildDedupIndexes(); // 单条删除后同步内存索引
    updateImagesList();
  } else if (type === 'video') {
    capturedVideos.splice(index, 1);
    // 🔥 清空已渲染的视频缓存，强制完全重新渲染
    renderedVideoUrls.clear();
    updateVideosList();
  } else if (type === 'audio') {
    capturedAudios.splice(index, 1);
    updateAudiosList();
  }
  saveCapturedData();
}

// ============================================================
// 🔥 图片去重与高清优选（src/image-dedup.js + src/image-quality.js）
// 流程：字节抓取（复用 previewBlobCache / fetchBlob 通道）→ SHA-256 +
//       pHash/dHash 感知指纹 → 分层分组（精确/视觉/疑似）→ 组内高清优选
//       → 面板展示。
// 原则：判定重复 ≠ 删除。候选项仅标记 dupState='hidden' 从主列表隐藏，
//       记录与其全部元数据（原始 URL、requestHeaders）完整保留，可随时
//       恢复；疑似组必须人工确认；无法分析的记录保留并单独说明。
// ============================================================

let dedupAnalysisState = 'idle'; // idle | running | done
let dedupGroupResults = null;    // buildDedupGroups() 的结果

// base64 → Uint8Array（fetchBlob/预览缓存均为 base64 传输）
function base64ToUint8(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// 字节数格式化（去重面板元信息展示用）
function formatFileSize(n) {
  if (!Number.isFinite(n) || n < 0) return '未知';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

// HTML 属性转义（面板中渲染任意站点 URL 时防属性截断）
function escapeDedupAttr(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// 取单张图片字节：优先复用预览缓存 → 持久字节缓存，未命中走 background fetchBlob（带认证头）
async function fetchImageBytes(url, requestHeaders) {
  let cached = previewBlobCache.get(url);
  if (!cached) {
    // 持久字节缓存（超小图跨会话复用）：命中则回填内存预览缓存，零下载
    const persisted = bytesCache.get(url);
    if (persisted) {
      cached = { data: persisted.d, type: persisted.t };
      cachePreview(url, cached.data, cached.type);
    }
  }
  if (cached) {
    return base64ToUint8(cached.data);
  }
  const response = await new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { action: 'fetchBlob', url: url, requestHeaders: requestHeaders || {} },
      (r) => resolve(r)
    );
  });
  if (!response || !response.success) {
    throw new Error(response?.error || 'fetchBlob 失败');
  }
  // 写回预览缓存：面板缩略图直接复用，零额外网络请求
  cachePreview(url, response.data, response.type);
  // 超小图额外写持久字节缓存（重开 popup 后未完成识别可零下载续跑）
  cacheBytesPersistent(url, response.data, response.type);
  return base64ToUint8(response.data);
}

// 分析单条图片记录：指纹以兼容字段写回记录；已有有效指纹则跳过（防重复计算）
async function analyzeImageRecord(item) {
  if (item.analyzeState === 'ok' && item.sha256 && item.phash) return 'cached';
  try {
    const bytes = await fetchImageBytes(item.url, item.requestHeaders);
    const result = await imageDedup.analyzeImageBytes(bytes);
    item.bytes = result.bytesLength;
    item.sha256 = result.sha256;
    item.format = result.format;
    if (result.state === 'ok') {
      item.analyzeState = 'ok';
      item.width = result.width;
      item.height = result.height;
      item.phash = result.phash;
      item.dhash = result.dhash;
      item.sharpness = result.sharpness;
    } else {
      // SVG / 解码失败：保留记录与 SHA-256（精确去重仍有效），不伪造感知哈希
      item.analyzeState = result.state;
    }
    return result.state;
  } catch (e) {
    // 跨域/网络读取失败：保留原记录，标明无法进行内容识别（绝不等同于重复）
    item.analyzeState = 'fetch-failed';
    item.fetchError = String(e && e.message ? e.message : e); // 失败原因（调试/面板展示用）
    return 'fetch-failed';
  }
}

// 主入口：全量分析 → 分组 → 优选 → 渲染面板（并发受限）
async function runImageDedupAnalysis() {
  if (dedupAnalysisState === 'running') return;
  if (capturedImages.length === 0) {
    alert('没有可分析的图片');
    return;
  }
  dedupAnalysisState = 'running';
  dedupImagesBtn.disabled = true;
  dedupImagesBtn.textContent = '⏳ 分析中...';
  dedupPanel.style.display = 'block';
  document.getElementById('dedup-suspects').innerHTML = '';
  document.getElementById('dedup-notes').innerHTML = '';
  document.getElementById('dedup-groups').innerHTML =
    `<div class="dedup-progress">正在抓取图片字节并计算指纹（并发 ${DEDUP_ANALYZE_CONCURRENCY}）...</div>`;

  try {
    // 🔥 先重建内存索引（修复锚点/候选索引），再与后台队列互斥（防双重下载）
    rebuildDedupIndexes();
    await IncrementalDedup.pauseAndWait();
    const targets = capturedImages.filter((img) =>
      !(img.analyzeState === 'ok' && img.phash) && img.analyzeState !== 'stateful');
    let done = 0;
    const total = capturedImages.length;
    const tick = () => {
      done++;
      const p = document.querySelector('#dedup-groups .dedup-progress');
      if (p) p.textContent = `正在抓取图片字节并计算指纹... ${done}/${total}`;
    };
    // 🔥 补查与自动增量走同一处理流程（processRecord：缓存复用 + 指纹跳过 + 结果应用）
    await runWithConcurrency(
      targets.map((img) => () => IncrementalDedup.processRecord(img, true).then(tick)),
      DEDUP_ANALYZE_CONCURRENCY
    );

    // 指纹持久化：多次扫描/重开 popup 不重算（只存小字段，不存字节）
    saveCapturedData();
    dedupGroupResults = buildDedupGroups();
    // 自动保留：每组仅推荐版本可见，其余副本隐藏（记录保留、可恢复；疑似组不动）
    const autoHidden = autoKeepRecommended(dedupGroupResults);
    if (autoHidden > 0) {
      saveCapturedData();
      updateImagesList(); // 主列表同步隐藏冗余副本（与手动 keep-recommended 行为一致）
    }
    // 🔥 全量规范化内存索引（锚点与分组视图对齐），再恢复后台增量队列
    rebuildDedupIndexes();
    renderDedupPanel();
    dedupAnalysisState = 'done';
    IncrementalDedup.resume();
  } catch (e) {
    document.getElementById('dedup-groups').innerHTML =
      `<div class="dedup-progress">分析失败：${e.message}<br><span style="color:#99a">${String(e.stack || '').split('\n').slice(1, 4).join('<br>')}</span></div>`;
    dedupAnalysisState = 'idle';
  } finally {
    dedupImagesBtn.disabled = false;
    dedupImagesBtn.textContent = '🔍 查重';
  }
}

// 自动保留：分析完成后每组仅保留推荐版本（推荐项可见，其余副本隐藏而非删除）。
// 疑似组（待人工确认）不参与；用户手动恢复过的记录（dupRestored）尊重用户意愿不再自动隐藏。
function autoKeepRecommended(results) {
  let hiddenCount = 0;
  results.groups.forEach((g) => {
    if (!g.best || !g.best.recommendedId) return;
    g.members.forEach((m) => {
      if (m.url === g.best.recommendedId) {
        delete m.dupState; // 推荐版本始终可见
      } else if (!m.dupRestored && m.dupState !== 'hidden') {
        m.dupState = 'hidden';
        hiddenCount++;
      }
    });
  });
  return hiddenCount;
}

// ============================================================
// 🔥 自动增量去重（IncrementalDedup）
// 捕获时 O(1) URL 索引快速过滤 → 有界后台队列（并发受限 + 节流限速）
// → 复用 analyzeImageRecord（previewBlobCache 命中零下载）→ 与会话索引/
//   历史持久化指纹匹配（bySha 精确 + pHash band 候选索引）→ 自动归组 →
//   reevalEntity 重评高清推荐（新候选更优时切换展示实体，旧推荐隐藏可恢复）。
// 原则：疑似不自动隐藏；用户恢复/手动指定优先；页面交互永不阻塞；
//       记录删除后结果作废；popup 关闭后由下次打开 resumePending 续跑。
// ============================================================

// ---------- 有状态资源豁免（验证码类）----------
// 验证码等有状态资源的每次请求都可能改变服务器侧状态（刷新验证码导致
// 页面显示与 session 不一致，历史案例：Discuz misc.php?mod=seccode）。
// 识别管线对它们必须零主动请求：命中 URL 特征的记录标记 stateful 终态，
// 不入增量队列、不被手动查重补取；记录保留，预览（用户点击）与下载不受影响。
// 匹配限定 pathname+search（host 命中不算，避免 vcode.dev 之类域名误伤），
// 且要求词边界（前后非字母数字），降低误伤概率。
const STATEFUL_URL_PATTERNS = [
  'seccode', 'captcha', 'recaptcha', 'verifycode', 'validatecode',
  'checkcode', 'imagecode', 'randcode', 'vcode', 'getcode',
];

function isStatefulResourceUrl(url) {
  try {
    const u = new URL(url, 'http://example.invalid');
    const s = (u.pathname + u.search).toLowerCase();
    return STATEFUL_URL_PATTERNS.some((word) => {
      let i = s.indexOf(word);
      while (i !== -1) {
        const before = i > 0 ? s[i - 1] : '';
        const after = i + word.length < s.length ? s[i + word.length] : '';
        if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
        i = s.indexOf(word, i + 1);
      }
      return false;
    });
  } catch (e) {
    return false;
  }
}

const DEDUP_INDEX_VERSION = 1;
const dedupIndex = {
  version: 0,
  byUrl: new Map(),         // url → 捕获记录（捕获入口 O(1) 去重，替代 some 全量遍历）
  bySha: new Map(),         // sha256 → 实体锚点记录（内容指纹 → 展示实体）
  bands: new Map(),         // pHash band key → Set<url>（候选索引：新记录只与共享 band 者比较）
  entityOf: new Map(),      // url → 锚点 url（记录所属展示实体）
  entityMembers: new Map(), // 锚点 url → Set<url>（实体全部成员）
};

const DEDUP_BG_OPTIONS = {
  concurrency: 3,       // 后台并发上限（与手动查重一致，可按需调整）
  minGapMs: 250,        // 相邻任务启动最小间隔：滚动加载时限速，避免请求风暴
  maxQueue: 600,        // 有界队列上限：溢出记录保留（无指纹），由 topUp/手动查重兜底
  retryDelayMs: 5000,   // fetch 失败自动重试延迟
  maxAutoRetries: 1,    // 自动重试次数上限（更多重试交给手动查重）
  resumeDelayMs: 800,   // popup 打开后延迟启动续跑（等 loadCapturedData 完成）
};

const IncrementalDedup = {
  queue: [],            // 待处理 url 队列（FIFO，有界）
  queued: new Set(),    // 队列内 url（防重复入队）
  inflight: new Map(),  // 处理中 url → Promise（in-flight 任务合并）
  running: 0,
  paused: false,        // 手动查重期间暂停后台（互斥，防双重下载）
  timer: null,
  lastStart: 0,
  stats: {
    urlHits: 0, cacheHits: 0, downloads: 0, shaComputed: 0, phashComputed: 0,
    linkedBySha: 0, linkedByVisual: 0, uniqueNew: 0, suspects: 0,
    failures: 0, autoRetries: 0, queuePeak: 0, processed: 0, totalMs: 0,
  },

  // 入队（幂等：in-flight/已排队/已完成/终态均跳过；队列有界）
  enqueue(record, force) {
    const url = record.url;
    if (this.inflight.has(url)) return;
    if (this.queued.has(url) && !force) return;
    if (record.analyzeState === 'ok' && record.sha256 && record.phash) return;
    if (record.analyzeState === 'unsupported') return; // SVG 等：无需内容识别
    if (record.analyzeState === 'stateful') return;    // 验证码类：禁止自动重取
    if (isStatefulResourceUrl(url)) return;            // URL 特征兜底（含改造前的历史记录）
    if (this.queue.length >= DEDUP_BG_OPTIONS.maxQueue) return;
    this.queued.add(url);
    this.queue.push(url);
    this.stats.queuePeak = Math.max(this.stats.queuePeak, this.queue.length);
    this.pump();
  },

  // 后台泵：并发上限 + 启动节流（minGapMs）
  pump() {
    if (this.paused) return;
    clearTimeout(this.timer);
    const startNext = () => {
      if (this.paused) return;
      if (!this.queue.length || this.running >= DEDUP_BG_OPTIONS.concurrency) {
        if (!this.queue.length && this.running === 0) this.topUp();
        return;
      }
      const url = this.queue.shift();
      this.queued.delete(url);
      const rec = dedupIndex.byUrl.get(url);
      this.running++;
      this.lastStart = Date.now();
      const p = (rec ? this.processRecord(rec, false) : Promise.resolve())
        .catch(() => { /* 后台任务永不阻塞页面 */ })
        .then(() => {
          this.running--;
          const wait = Math.max(0, DEDUP_BG_OPTIONS.minGapMs - (Date.now() - this.lastStart));
          this.timer = setTimeout(() => this.pump(), wait);
        });
      this.inflight.set(url, p);
      p.then(() => this.inflight.delete(url));
    };
    startNext();
  },

  // 单条处理（手动/后台共用同一流程；manual=true 时不自动重试）
  async processRecord(record, manual) {
    const url = record.url;
    if (this.inflight.has(url) && !manual) return; // in-flight 合并
    if (record.analyzeState === 'ok' && record.sha256 && record.phash) return; // 幂等
    const t0 = performance.now();
    try {
      const wasCached = previewBlobCache.has(url);
      const state = await analyzeImageRecord(record); // 复用现有管线：缓存命中零下载
      // 记录可能已被删除（清空/选中删除）→ 结果作废，不写回
      if (dedupIndex.byUrl.get(url) !== record) return;
      if (wasCached) this.stats.cacheHits++;
      else if (state === 'ok') this.stats.downloads++;
      if (state === 'ok') {
        this.stats.processed++;
        this.stats.totalMs += performance.now() - t0;
        this.applyContentResult(record);
      } else if (state === 'fetch-failed') {
        // 跨域/网络失败：保留记录（绝不等同于重复），限次自动重试
        this.stats.failures++;
        record.dedupRetries = (record.dedupRetries || 0) + 1;
        if (!manual && record.dedupRetries <= DEDUP_BG_OPTIONS.maxAutoRetries) {
          this.stats.autoRetries++;
          setTimeout(() => this.enqueue(record, true), DEDUP_BG_OPTIONS.retryDelayMs);
        }
        scheduleDedupSave();
        scheduleDedupRender();
      } else {
        // decode-failed / unsupported：状态已写回，保留记录，不再重试
        scheduleDedupSave();
        scheduleDedupRender();
      }
    } catch (e) { /* 任何异常都不阻塞捕获与页面交互 */ }
  },

  // 内容级识别结果应用：历史指纹匹配 → 归组 / 自建实体（阶段 C+D）
  applyContentResult(record) {
    this.stats.shaComputed++;
    // 1) SHA-256 精确命中：直接关联历史实体（免感知比较、免下载历史）
    const shaHit = dedupIndex.bySha.get(record.sha256);
    if (shaHit && shaHit !== record) {
      this.stats.linkedBySha++;
      this.linkToEntity(record, shaHit);
      scheduleDedupSave();
      scheduleDedupRender();
      return;
    }
    if (record.phash && record.dhash) {
      // 2) pHash band 候选索引：只与共享 band 的历史记录比较（缩小比较范围）
      this.stats.phashComputed++;
      const candUrls = new Set();
      for (const key of imageDedup.phashBandKeys(record.phash)) {
        const bucket = dedupIndex.bands.get(key);
        if (bucket) for (const u of bucket) { if (u !== record.url) candUrls.add(u); }
      }
      const opts = imageDedup.DEFAULT_DEDUP_OPTIONS;
      let visualHit = null;
      let suspectHit = false;
      for (const u of candUrls) {
        const cand = dedupIndex.byUrl.get(u);
        if (!cand || cand.analyzeState !== 'ok' || !cand.phash || !cand.dhash) continue;
        const dp = imageDedup.hammingDistanceHex(record.phash, cand.phash);
        if (dp > opts.phashSuspectThreshold) continue; // 非重复
        if (dp <= opts.phashVisualThreshold &&
            imageDedup.hammingDistanceHex(record.dhash, cand.dhash) <= opts.dhashVisualThreshold &&
            imageDedup.aspectRatioSimilar(record, cand, opts.aspectRatioTolerance)) {
          visualHit = cand; // 高置信视觉重复（双哈希 + 宽高比三重校验，与批量判定同阈值）
          break;
        }
        suspectHit = true; // 疑似区间：不合并、不隐藏，等面板人工确认
      }
      // 登记索引（供后续新记录匹配）
      for (const key of imageDedup.phashBandKeys(record.phash)) {
        if (!dedupIndex.bands.has(key)) dedupIndex.bands.set(key, new Set());
        dedupIndex.bands.get(key).add(record.url);
      }
      if (visualHit) {
        this.stats.linkedByVisual++;
        this.linkToEntity(record, visualHit);
      } else {
        // 3) 唯一图片：自建实体 + 指纹已随记录持久化
        dedupIndex.bySha.set(record.sha256, record);
        if (!dedupIndex.entityOf.has(record.url)) {
          dedupIndex.entityOf.set(record.url, record.url);
          dedupIndex.entityMembers.set(record.url, new Set([record.url]));
        }
        if (suspectHit) this.stats.suspects++;
        this.stats.uniqueNew++;
      }
    } else if (record.sha256) {
      // SVG/解码失败：SHA 仍可用于精确去重
      const hit = dedupIndex.bySha.get(record.sha256);
      if (hit && hit !== record) {
        this.stats.linkedBySha++;
        this.linkToEntity(record, hit);
      } else {
        dedupIndex.bySha.set(record.sha256, record);
        if (!dedupIndex.entityOf.has(record.url)) {
          dedupIndex.entityOf.set(record.url, record.url);
          dedupIndex.entityMembers.set(record.url, new Set([record.url]));
        }
        this.stats.uniqueNew++;
      }
    }
    scheduleDedupSave();
    scheduleDedupRender();
  },

  // 关联到已有实体（不新建展示卡片）
  linkToEntity(record, hit) {
    const anchor = dedupIndex.entityOf.get(hit.url) || hit.url;
    dedupIndex.entityOf.set(record.url, anchor);
    if (!dedupIndex.entityMembers.has(anchor)) dedupIndex.entityMembers.set(anchor, new Set([anchor]));
    dedupIndex.entityMembers.get(anchor).add(record.url);
    this.reevalEntity(anchor);
  },

  // 实体重评：新候选加入后重跑高清优选（复用 pickBestCandidate），
  // 推荐变化时切换展示实体：新推荐可见，旧推荐隐藏（可恢复；用户意愿优先）
  reevalEntity(anchor) {
    const members = [...(dedupIndex.entityMembers.get(anchor) || [anchor])]
      .map((u) => dedupIndex.byUrl.get(u))
      .filter(Boolean);
    const scored = members.filter((m) => m.analyzeState === 'ok' && m.width);
    if (!scored.length) return;
    const best = imageQuality.pickBestCandidate(scored);
    let recUrl = best.recommendedId;
    const preferred = scored.find((m) => m.manualPreferred);
    if (preferred && best.scores.has(preferred.url)) recUrl = preferred.url;
    if (!recUrl) return;
    members.forEach((m) => {
      if (m.url === recUrl) {
        delete m.dupState; // 推荐版本始终可见
      } else if (!m.dupRestored && !m.manualPreferred && m.dupState !== 'hidden') {
        m.dupState = 'hidden'; // 冗余副本隐藏而非删除（与 autoKeepRecommended 同语义）
      }
    });
    scheduleDedupRender();
  },

  // 兜底补录：扫描漏网候选（队列溢出等），防记录滞留无指纹状态。
  // fetch-failed 不在此补扫：重试只走「自动重试链 / 捕获重投触发 / 手动查重」，
  // 避免空闲补扫与重试链并行造成多余请求。
  topUp() {
    for (const img of capturedImages) {
      if (this.queue.length >= DEDUP_BG_OPTIONS.maxQueue) break;
      if (img.analyzeState === 'ok' && img.sha256 && img.phash) continue;
      if (img.analyzeState === 'unsupported') continue;
      if (img.analyzeState === 'fetch-failed') continue;
      if (img.analyzeState === 'stateful') continue;
      if (isStatefulResourceUrl(img.url)) continue;
      if (this.queued.has(img.url) || this.inflight.has(img.url)) continue;
      this.enqueue(img);
    }
  },

  // popup 打开：从持久化记录续跑（无指纹的候选重新入队，已完成的幂等跳过）
  resumePending() {
    this.paused = false;
    this.topUp();
  },

  // 手动查重互斥：暂停后台泵并等待在途任务收尾
  async pauseAndWait() {
    this.paused = true;
    clearTimeout(this.timer);
    while (this.running > 0) {
      await new Promise((r) => setTimeout(r, 50));
    }
  },

  resume() {
    this.paused = false;
    this.pump();
  },
};

// 内存索引（重）建：捕获/删除/清空/打开后同步。
// 复用全量分组（纯哈希计算，零下载）从组结果恢复实体锚点，保证与
// 手动查重的分组视图、autoKeepRecommended 的可见性语义一致。
function rebuildDedupIndexes() {
  dedupIndex.version = DEDUP_INDEX_VERSION;
  dedupIndex.byUrl = new Map();
  dedupIndex.bySha = new Map();
  dedupIndex.bands = new Map();
  dedupIndex.entityOf = new Map();
  dedupIndex.entityMembers = new Map();
  const analyzable = [];
  for (const img of capturedImages) {
    dedupIndex.byUrl.set(img.url, img);
    if (img.analyzeState === 'ok' && img.sha256 && img.phash && img.dhash) analyzable.push(img);
  }
  if (!analyzable.length) return;
  const records = analyzable.map((img) => ({
    id: img.url, url: img.url, sha256: img.sha256, phash: img.phash, dhash: img.dhash,
    width: img.width, height: img.height, manualGroupId: img.manualGroupId,
  }));
  const result = imageDedup.groupImageRecords(records);
  const byId = new Map(analyzable.map((img) => [img.url, img]));
  const anchorFor = new Map();
  for (const g of result.groups) {
    const members = g.memberIds.map((id) => byId.get(id)).filter(Boolean);
    const best = imageQuality.pickBestCandidate(members);
    let anchor = best.recommendedId || g.memberIds[0];
    const preferred = members.find((m) => m.manualPreferred);
    if (preferred && best.scores.has(preferred.url)) anchor = preferred.url;
    for (const id of g.memberIds) anchorFor.set(id, anchor);
  }
  for (const img of analyzable) {
    if (!anchorFor.has(img.url)) anchorFor.set(img.url, img.url); // 单飞记录：锚点=自己
  }
  for (const [id, anchor] of anchorFor) {
    dedupIndex.entityOf.set(id, anchor);
    if (!dedupIndex.entityMembers.has(anchor)) dedupIndex.entityMembers.set(anchor, new Set());
    dedupIndex.entityMembers.get(anchor).add(id);
  }
  for (const img of analyzable) {
    const anchor = byId.get(anchorFor.get(img.url)) || img;
    if (!dedupIndex.bySha.has(img.sha256)) dedupIndex.bySha.set(img.sha256, anchor);
    for (const key of imageDedup.phashBandKeys(img.phash)) {
      if (!dedupIndex.bands.has(key)) dedupIndex.bands.set(key, new Set());
      dedupIndex.bands.get(key).add(img.url);
    }
  }
}

// 渲染/持久化节流：burst 捕获时合并重绘与 storage 写入（从处理流程降开销）
let dedupRenderTimer = null;
let dedupSaveTimer = null;
function scheduleDedupRender() {
  if (dedupRenderTimer) return;
  dedupRenderTimer = setTimeout(() => { dedupRenderTimer = null; updateImagesList(); }, 120);
}
function scheduleDedupSave() {
  if (dedupSaveTimer) return;
  dedupSaveTimer = setTimeout(() => { dedupSaveTimer = null; saveCapturedData(); }, 500);
}
// popup 卸载前冲刷未落盘状态（尽力而为；丢失部分由下次打开 resumePending 续跑）
window.addEventListener('pagehide', () => {
  if (dedupSaveTimer) {
    clearTimeout(dedupSaveTimer);
    dedupSaveTimer = null;
    try { saveCapturedData(); } catch (e) { /* 忽略 */ }
  }
});

// 分组 + 每组高清优选（记录标识沿用 URL，与下载/UI 依赖保持一致）
function buildDedupGroups() {  const records = capturedImages.map((img) => ({
    id: img.url,
    url: img.url,
    sha256: img.sha256,
    phash: img.phash,
    dhash: img.dhash,
    width: img.width,
    height: img.height,
    manualGroupId: img.manualGroupId,
  }));
  const result = imageDedup.groupImageRecords(records);

  const byId = new Map(capturedImages.map((img) => [img.url, img]));
  const decorate = (g) => {
    const members = g.memberIds.map((id) => byId.get(id)).filter(Boolean);
    const best = imageQuality.pickBestCandidate(members);
    // 用户手动指定的推荐（manualPreferred 持久化在记录上）覆盖算法推荐
    const preferred = members.find((m) => m.manualPreferred);
    if (preferred && best.scores.has(preferred.url)) {
      best.recommendedId = preferred.url;
      best.reason = '使用手动指定的推荐版本';
    }
    return { ...g, members, best };
  };
  return {
    groups: result.groups.map(decorate),
    suspectGroups: result.suspectGroups.map(decorate),
    unanalyzedIds: result.unanalyzed,
    singles: result.singles,
  };
}

// ---------- 面板渲染 ----------
// best: pickBestCandidate 结果（recommendedId + scores，键为记录 url）
function dedupMemberCardHtml(m, best) {
  const isRec = !!best && best.recommendedId === m.url;
  const hidden = m.dupState === 'hidden';
  const score = best && best.scores ? best.scores.get(m.url) : null;
  const dims = m.width && m.height ? `${m.width}×${m.height}` : '尺寸未知';
  const sizeTxt = typeof m.bytes === 'number' ? formatFileSize(m.bytes) : '字节未知';
  const fmt = (m.format || '未知').toUpperCase();
  const flagTxt = score && score.flags.length ? ` ⚠${score.flags.join('、')}` : '';
  const stateBadge = hidden
    ? `<span class="dedup-hidden-badge">已隐藏</span>`
    : (isRec ? `<span class="dedup-rec-badge">★ 推荐</span>` : '');
  const shortUrl = m.url.length > 46 ? m.url.slice(0, 43) + '…' : m.url;

  return `
    <div class="dedup-member ${isRec ? 'dedup-member-rec' : ''} ${hidden ? 'dedup-member-hidden' : ''}"
         data-url="${escapeDedupAttr(m.url)}" title="${escapeDedupAttr(m.url)}">
      <img class="dedup-thumb" data-url="${escapeDedupAttr(m.url)}" alt="">
      <div class="dedup-meta">
        ${stateBadge}
        <div class="dedup-meta-line">${dims} · ${fmt} · ${sizeTxt}${flagTxt}</div>
        <div class="dedup-meta-line dedup-meta-url">${shortUrl}</div>
      </div>
      <div class="dedup-member-actions">
        ${isRec ? '' : `<button class="btn-mini" data-dedup-action="set-recommended" data-url="${escapeDedupAttr(m.url)}">设为推荐</button>`}
        ${hidden
          ? `<button class="btn-mini" data-dedup-action="restore-one" data-url="${escapeDedupAttr(m.url)}">恢复</button>`
          : `<button class="btn-mini" data-dedup-action="hide-one" data-url="${escapeDedupAttr(m.url)}">隐藏</button>`}
      </div>
    </div>
  `;
}

function renderDedupGroupHtml(g) {
  const levelLabel = {
    exact: '精确重复',
    visual: '视觉重复',
    manual: '人工确认组',
    mixed: '重复组',
  }[g.level] || '重复组';
  const reviewBadge = g.best.needsReview
    ? `<span class="dedup-review-badge">⚠ 待确认：${g.best.reason}</span>` : '';
  const recMember = g.members.find((m) => m.url === g.best.recommendedId);
  const others = g.members.filter((m) => m !== recMember);

  return `
    <div class="dedup-group" data-group-id="${g.id}">
      <div class="dedup-group-header">
        <span class="dedup-badge dedup-badge-${g.level}">${levelLabel}</span>
        <span class="dedup-group-count">${g.members.length} 张（冗余 ${g.members.length - 1} 张）</span>
        ${reviewBadge}
      </div>
      <div class="dedup-member-row">
        ${recMember ? dedupMemberCardHtml(recMember, g.best) : ''}
        ${others.map((m) => dedupMemberCardHtml(m, g.best)).join('')}
      </div>
      <div class="dedup-group-actions">
        <button class="btn-mini btn-mini-primary" data-dedup-action="keep-recommended" data-group-id="${g.id}">仅保留推荐版本</button>
        <button class="btn-mini" data-dedup-action="restore-all" data-group-id="${g.id}">全部恢复</button>
        <button class="btn-mini" data-dedup-action="dissolve" data-group-id="${g.id}">解散分组</button>
      </div>
    </div>
  `;
}

function renderDedupSuspectHtml(g, index) {
  return `
    <div class="dedup-group dedup-suspect-group" data-suspect-index="${index}">
      <div class="dedup-group-header">
        <span class="dedup-badge dedup-badge-suspect">疑似重复</span>
        <span class="dedup-group-count">${g.members.length} 张 · 最小感知距离 ${g.edges.length ? Math.min(...g.edges.map((e) => e.phashDist)) : '?'} bit</span>
        <span class="dedup-review-badge">默认不隐藏，请人工确认</span>
      </div>
      <div class="dedup-member-row">
        ${g.members.map((m) => dedupMemberCardHtml(m, g.best)).join('')}
      </div>
      <div class="dedup-group-actions">
        <button class="btn-mini btn-mini-primary" data-dedup-action="confirm-suspect" data-suspect-index="${index}">✓ 确认为同一图片</button>
        <button class="btn-mini" data-dedup-action="reject-suspect" data-suspect-index="${index}">✗ 不是重复</button>
      </div>
    </div>
  `;
}

function renderDedupPanel() {
  if (!dedupGroupResults) return;
  const { groups, suspectGroups, unanalyzedIds } = dedupGroupResults;

  const redundant = groups.reduce((acc, g) => {
    return acc + Math.max(0, g.members.length - 1);
  }, 0);

  document.getElementById('dedup-summary').textContent =
    groups.length === 0 && suspectGroups.length === 0
      ? `未发现重复图片（已分析 ${capturedImages.length} 张）`
      : `发现 ${groups.length} 组重复 · 已自动保留各组推荐版本（冗余 ${redundant} 张已隐藏，可恢复）· ${suspectGroups.length} 组疑似待确认`;

  const groupsEl = document.getElementById('dedup-groups');
  const suspectsEl = document.getElementById('dedup-suspects');
  const notesEl = document.getElementById('dedup-notes');

  groupsEl.innerHTML = groups.length
    ? groups.map(renderDedupGroupHtml).join('')
    : `<div class="dedup-progress">没有发现确认的重复组。</div>`;
  suspectsEl.innerHTML = suspectGroups.length
    ? `<div class="dedup-suspect-title">疑似重复（可能存在水印/裁剪/编辑，需人工确认）</div>` +
      suspectGroups.map(renderDedupSuspectHtml).join('')
    : '';

  if (unanalyzedIds.length > 0) {
    notesEl.innerHTML =
      `<div class="dedup-note">ℹ️ ${unanalyzedIds.length} 张图片无法进行内容识别` +
      `（跨域读取失败、不支持的格式或验证码等有状态资源），已保留原记录并参与 URL 去重，不影响下载。</div>`;
  } else {
    notesEl.innerHTML = '';
  }
  // 🔥 增量去重统计（真实计数：下载/缓存命中/指纹命中/队列峰值/单张均耗时）
  const s = IncrementalDedup.stats;
  const statsHtml =
    `<div class="dedup-note">📊 增量统计：新增下载 ${s.downloads} 次（字节缓存命中 ${s.cacheHits}）· ` +
    `SHA×${s.shaComputed} / pHash×${s.phashComputed} · 指纹命中去重 ${s.linkedBySha + s.linkedByVisual}` +
    `（精确 ${s.linkedBySha} / 视觉 ${s.linkedByVisual}）· 新实体 ${s.uniqueNew} · 疑似 ${s.suspects} · ` +
    `URL 命中拦截 ${s.urlHits} · 队列峰值 ${s.queuePeak} · 平均 ${s.processed ? Math.round(s.totalMs / s.processed) : '-'}ms/张</div>`;
  notesEl.innerHTML += statsHtml;

  // 填充缩略图（优先复用分析时的字节缓存 → blob URL；失败回退直链）
  groupsEl.querySelectorAll('.dedup-thumb').forEach(applyDedupThumb);
  suspectsEl.querySelectorAll('.dedup-thumb').forEach(applyDedupThumb);
}

function applyDedupThumb(imgEl) {
  const url = imgEl.dataset.url;
  const cached = previewBlobCache.get(url);
  if (cached) {
    applyPreviewToImg(imgEl, cached.data, cached.type);
  } else {
    imgEl.src = url;
    imgEl.addEventListener('error', () => { imgEl.style.visibility = 'hidden'; }, { once: true });
  }
}

// ---------- 面板交互（事件委托）----------
function handleDedupPanelClick(e) {
  const btn = e.target.closest('[data-dedup-action]');
  if (!btn || !dedupGroupResults) return;
  const action = btn.dataset.dedupAction;

  const persistAndRefresh = () => {
    saveCapturedData();
    dedupGroupResults = buildDedupGroups();
    renderDedupPanel();
    updateImagesList();
  };

  if (action === 'set-recommended' || action === 'hide-one' || action === 'restore-one') {
    const url = btn.dataset.url;
    const item = capturedImages.find((img) => img.url === url);
    if (!item) return;
    if (action === 'set-recommended') {
      // 手动推荐：清除同组成员的旧标记，仅当前项生效（持久化，重开保留）
      const group = dedupGroupResults.groups.find((g) => g.members.some((m) => m.url === url)) ||
                    dedupGroupResults.suspectGroups.find((g) => g.members.some((m) => m.url === url));
      if (group) {
        group.members.forEach((m) => { delete m.manualPreferred; });
      }
      item.manualPreferred = true;
      delete item.dupState; // 推荐项必须可见
    } else if (action === 'hide-one') {
      item.dupState = 'hidden';
    } else {
      delete item.dupState;
      item.dupRestored = true; // 用户手动恢复：后续扫描不再自动隐藏
    }
    persistAndRefresh();
    return;
  }

  if (action === 'keep-recommended') {
    const group = dedupGroupResults.groups.find((g) => g.id === btn.dataset.groupId);
    if (!group || !group.best.recommendedId) return;
    group.members.forEach((m) => {
      if (m.url === group.best.recommendedId) {
        delete m.dupState; // 推荐项保持可见
      } else {
        m.dupState = 'hidden'; // 隐藏而非删除：记录与元数据完整保留
      }
    });
    persistAndRefresh();
    return;
  }

  if (action === 'restore-all') {
    const group = dedupGroupResults.groups.find((g) => g.id === btn.dataset.groupId);
    if (!group) return;
    group.members.forEach((m) => {
      delete m.dupState;
      m.dupRestored = true; // 用户手动恢复：后续扫描不再自动隐藏
    });
    persistAndRefresh();
    return;
  }

  if (action === 'dissolve') {
    // 解散：给每个成员一个唯一 manualGroupId，强制单独成组（持久化）
    const group = dedupGroupResults.groups.find((g) => g.id === btn.dataset.groupId);
    if (!group) return;
    const stamp = Date.now();
    group.members.forEach((m, i) => {
      m.manualGroupId = `solo-${stamp}-${i}`;
      delete m.manualPreferred;
      m.dupRestored = true; // 用户否决分组结果：成员不再自动隐藏
    });
    persistAndRefresh();
    return;
  }

  if (action === 'confirm-suspect' || action === 'reject-suspect') {
    const idx = parseInt(btn.dataset.suspectIndex);
    const group = dedupGroupResults.suspectGroups[idx];
    if (!group) return;
    if (action === 'confirm-suspect') {
      // 共享同一 manualGroupId → 分组算法将合并为人工确认组
      const manualId = `manual-${Date.now()}`;
      group.members.forEach((m) => { m.manualGroupId = manualId; });
    } else {
      // 每个成员独立 manualGroupId → 强制拆开
      const stamp = Date.now();
      group.members.forEach((m, i) => { m.manualGroupId = `solo-${stamp}-${i}`; });
    }
    persistAndRefresh();
    return;
  }
}

// 🔥 删除重复项（旧版：仅按 URL 精确去重，保留向后兼容）
function removeDuplicates(type) {
  if (type === 'image') {
    const uniqueUrls = new Set();
    const uniqueImages = [];

    capturedImages.forEach(img => {
      if (!uniqueUrls.has(img.url)) {
        uniqueUrls.add(img.url);
        uniqueImages.push(img);
      }
    });

    const removedCount = capturedImages.length - uniqueImages.length;
    capturedImages = uniqueImages;
    updateImagesList();
    saveCapturedData();

    if (removedCount > 0) {
      alert(`已删除 ${removedCount} 张重复图片`);
    } else {
      alert('没有重复的图片');
    }
  } else if (type === 'video') {
    const uniqueUrls = new Set();
    const uniqueVideos = [];

    capturedVideos.forEach(vid => {
      if (!uniqueUrls.has(vid.url)) {
        uniqueUrls.add(vid.url);
        uniqueVideos.push(vid);
      }
    });

    const removedCount = capturedVideos.length - uniqueVideos.length;
    capturedVideos = uniqueVideos;
    updateVideosList();
    saveCapturedData();

    if (removedCount > 0) {
      alert(`已删除 ${removedCount} 个重复视频`);
    } else {
      alert('没有重复的视频');
    }
  } else if (type === 'audio') {
    const uniqueUrls = new Set();
    const uniqueAudios = [];

    capturedAudios.forEach(aud => {
      if (!uniqueUrls.has(aud.url)) {
        uniqueUrls.add(aud.url);
        uniqueAudios.push(aud);
      }
    });

    const removedCount = capturedAudios.length - uniqueAudios.length;
    capturedAudios = uniqueAudios;
    updateAudiosList();
    saveCapturedData();

    if (removedCount > 0) {
      alert(`已删除 ${removedCount} 个重复音频`);
    } else {
      alert('没有重复的音频');
    }
  }
}

// 清空列表
function clearList(type) {
  if (type === 'images') {
    capturedImages = [];
    IncrementalDedup.queue = [];
    IncrementalDedup.queued.clear();
    bytesCache.clear();
    scheduleBytesCacheSave(); // 持久字节缓存同步清空
    rebuildDedupIndexes();
    updateImagesList();
  } else if (type === 'videos') {
    capturedVideos = [];
    // 🔥 清空已渲染的视频缓存，强制完全重新渲染
    renderedVideoUrls.clear();
    updateVideosList();
  } else if (type === 'audios') {
    capturedAudios = [];
    updateAudiosList();
  }
  saveCapturedData();
}

// 保存捕获的数据
function saveCapturedData() {
  // 🔥 保存前过滤不完整的视频
  const filteredVideos = filterIncompleteVideos(capturedVideos);

  chrome.storage.local.set({
    capturedImages,
    capturedVideos: filteredVideos,
    capturedAudios,
    capturedImagesVersion: CAPTURED_IMAGES_VERSION
  });
}

// 🔥 点击加载图片预览（通过 background script 绕过 CORS）
// 🔥 预览缓存：url → base64 数据（重分组重建 DOM 后不再重新拉取）
const previewBlobCache = new Map();
const PREVIEW_CACHE_LIMIT = 200;

function cachePreview(url, data, type) {
  previewBlobCache.delete(url);
  previewBlobCache.set(url, { data, type });
  if (previewBlobCache.size > PREVIEW_CACHE_LIMIT) {
    const oldestKey = previewBlobCache.keys().next().value;
    previewBlobCache.delete(oldestKey);
  }
}

function applyPreviewToImg(imgEl, data, type) {
  // 🔥 修复预存的二次方复杂度 bug：旧实现 `new Uint8Array(byteArrays)` 把累积
  // 数组误当数据源——每个分片被 toString 后转 NaN→0（blob 字节错误），且
  // 分片数组规模线性增长导致 O(n²) 内存/字符串开销，大图（>1MB）预览会
  // 卡死 popup 数十秒（去重面板批量渲染缩略图时实测 40s/5 张）。
  // 改为一次性分配 + charCodeAt 直填（正确性 + O(n)）。
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }

  const blob = new Blob([bytes], { type: type });
  const blobUrl = URL.createObjectURL(blob);
  imgEl.src = blobUrl;
  imgEl.style.display = 'block';

  // 释放旧的 blob URL（如果存在）
  if (imgEl.dataset.blobUrl) {
    URL.revokeObjectURL(imgEl.dataset.blobUrl);
  }
  imgEl.dataset.blobUrl = blobUrl;
}

async function loadImagePreview(placeholderElement) {
  const thumbnail = placeholderElement.parentElement;
  const url = thumbnail.dataset.url;
  const headers = JSON.parse(thumbnail.dataset.headers || '{}');
  const loadId = thumbnail.dataset.loadId;

  // 显示加载中
  placeholderElement.innerHTML = `<svg class="placeholder-svg" viewBox="0 0 120 120" fill="none" xmlns="http://www.w3.org/2000/svg"><rect width="120" height="120" rx="12" fill="url(#pld)"/><circle cx="60" cy="52" r="14" stroke="white" stroke-width="2.5" fill="none" opacity="0.8"><animateTransform attributeName="transform" type="rotate" from="0 60 52" to="360 60 52" dur="1s" repeatCount="indefinite"/></circle><path d="M54 52 L60 46 L66 52" stroke="white" stroke-width="2" fill="none" opacity="0.8" stroke-linecap="round" stroke-linejoin="round"><animate attributeName="opacity" values="0.4;1;0.4" dur="1.5s" repeatCount="indefinite"/></path><text x="60" y="80" text-anchor="middle" fill="white" font-size="10" opacity="0.8">加载中...</text><defs><linearGradient id="pld" x1="0" y1="0" x2="120" y2="120"><stop stop-color="#667eea"/><stop offset="1" stop-color="#764ba2"/></linearGradient></defs></svg>`;

  // 🔥 命中缓存：直接应用（重分组后不重复请求；含持久字节缓存回填）
  let cached = previewBlobCache.get(url);
  if (!cached) {
    const persisted = bytesCache.get(url);
    if (persisted) {
      cached = { data: persisted.d, type: persisted.t };
      cachePreview(url, cached.data, cached.type);
    }
  }
  const img = thumbnail.querySelector(`img[data-load-id="${loadId}"]`);
  if (cached && img) {
    applyPreviewToImg(img, cached.data, cached.type);
    placeholderElement.style.display = 'none';
    return;
  }

  try {
    // 通过 background script 获取图片
    const response = await new Promise((resolve) => {
      chrome.runtime.sendMessage(
        {
          action: 'fetchBlob',
          url: url,
          requestHeaders: headers
        },
        (response) => resolve(response)
      );
    });

    if (response && response.success) {
      cachePreview(url, response.data, response.type);
      cacheBytesPersistent(url, response.data, response.type);
      if (img) {
        applyPreviewToImg(img, response.data, response.type);
        placeholderElement.style.display = 'none';
      }
    } else {
      throw new Error(response?.error || '加载失败');
    }
  } catch (error) {
    placeholderElement.innerHTML = `<svg class="placeholder-svg" viewBox="0 0 120 120" fill="none" xmlns="http://www.w3.org/2000/svg"><rect width="120" height="120" rx="12" fill="url(#perr)"/><circle cx="60" cy="48" r="16" stroke="white" stroke-width="2" fill="none" opacity="0.8"/><path d="M52 40 L68 56 M68 40 L52 56" stroke="white" stroke-width="2.5" stroke-linecap="round" opacity="0.8"/><text x="60" y="80" text-anchor="middle" fill="white" font-size="9" opacity="0.7">加载失败</text><text x="60" y="94" text-anchor="middle" fill="white" font-size="8" opacity="0.5">点击重试</text><defs><linearGradient id="perr" x1="0" y1="0" x2="120" y2="120"><stop stop-color="#f093fb"/><stop offset="1" stop-color="#f5576c"/></linearGradient></defs></svg>`;
  }
}

// 🔥 批量下载选中的图片
async function downloadSelectedImages() {
  if (selectedImages.size === 0) {
    alert('请先选择要下载的图片');
    return;
  }

  const items = Array.from(selectedImages)
    .map((index) => capturedImages[index])
    .filter(Boolean);

  if (items.length === 0) {
    alert('没有可下载的图片');
    return;
  }

  // 显示进度提示
  const progress = document.getElementById('downloadProgress');
  const progressText = document.getElementById('progressText');
  const progressFill = document.getElementById('progressFill');

  progress.classList.add('active');
  progressFill.style.width = '0%';

  try {
    // 🔥 原生下载栈并行批量（与单下载同源：Cookie 认证 + 并发 8 + 序号前缀保序），
    // 不再走 base64→Blob→JSZip 的串行慢通道
    const results = await runWithConcurrency(
      items.map((item, idx) => () => downloadViaDownloadsApi(item, idx + 1)),
      8,
      (d, n) => {
        progressText.textContent = `正在下载 ${d}/${n} 张图片...`;
        progressFill.style.width = `${Math.round((d / n) * 100)}%`;
      }
    );

    const ok = results.filter((r) => r && r.success).length;
    const fail = items.length - ok;
    progressText.textContent = fail > 0
      ? `✅ 完成！成功 ${ok}/${items.length} 张（失败 ${fail} 张，可重试）`
      : `✅ 完成！成功下载 ${ok} 张图片`;
    progressFill.style.width = '100%';
    setTimeout(() => progress.classList.remove('active'), 3000);

    // 清空选择
    selectedImages.clear();
    updateImagesList();

  } catch (error) {
    progress.classList.remove('active');
    alert('批量下载失败: ' + error.message);
  }
}

// 🔥 批量删除选中的图片
function deleteSelectedImages() {

  if (selectedImages.size === 0) {
    alert('请先选择要删除的图片');
    return;
  }

  if (!confirm(`确定要删除选中的 ${selectedImages.size} 张图片吗？`)) {
    return;
  }

  // 将索引转为数组并降序排列（从后往前删除，避免索引变化）
  const indexesToDelete = Array.from(selectedImages).sort((a, b) => b - a);

  const removedUrls = [];
  indexesToDelete.forEach(index => {
    const removed = capturedImages[index];
    if (removed) removedUrls.push(removed.url);
    capturedImages.splice(index, 1);
  });
  dropBytesCacheFor(removedUrls); // 字节持久缓存同步清理

  // 清空选择并更新列表
  selectedImages.clear();
  rebuildDedupIndexes(); // 批量删除后同步内存索引
  saveCapturedData();
  updateImagesList();
}

// 加载捕获的数据
// ---------- 持久化记录版本迁移 ----------
// 内存索引（dedupIndex）由 rebuildDedupIndexes 从记录全量重建，是纯派生结构，
// 自身无需迁移；需要版本化的是 storage 里的 capturedImages 字段结构。
// 升级记录结构时：CAPTURED_IMAGES_VERSION +1，并在 IMAGE_RECORD_MIGRATIONS
// 注册「旧版本 → 新版本」迁移函数（只 append，不改历史步骤）。
const CAPTURED_IMAGES_VERSION = 1;
const IMAGE_RECORD_MIGRATIONS = {
  // 示例（未来版本 2，含 newField 时）：
  // 2: (imgs) => imgs.map((img) => ({ ...img, newField: 0 })),
};

function migrateCapturedImages(imgs, fromVersion) {
  if (!Array.isArray(imgs)) return [];
  let v = Number.isInteger(fromVersion) ? fromVersion : CAPTURED_IMAGES_VERSION;
  if (v < 1) v = CAPTURED_IMAGES_VERSION; // 无版本标记的旧数据视为当前版本
  while (v < CAPTURED_IMAGES_VERSION) {
    const step = IMAGE_RECORD_MIGRATIONS[v + 1];
    if (typeof step !== 'function') break; // 缺步骤：保留原样，绝不破坏数据
    imgs = step(imgs);
    v++;
  }
  return imgs;
}

// ---------- 超小图字节持久缓存 ----------
// 目的：popup 重开后，未完成识别的记录直接复用上次下载的字节（零下载续跑）。
// 只缓存小图（≤ BYTES_CACHE_ITEM_MAX），条目数与总量双上限 + LRU（重插序淘汰）；
// 有状态资源（验证码类）永不缓存（缓存会导致展示过期验证码）。
// 缓存是纯加速项：写入失败 / 被淘汰 / 结构异常都安全降级，不影响正确性。
const BYTES_CACHE_KEY = 'imageBytesCache';
const BYTES_CACHE_ITEM_MAX = 100 * 1024;              // 单条原始字节上限
const BYTES_CACHE_COUNT_MAX = 150;                    // 条目数上限
const BYTES_CACHE_TOTAL_BASE64_MAX = 4 * 1024 * 1024; // base64 总字符预算
const bytesCache = new Map(); // url → { d: base64, t: mime }
let bytesCacheTimer = null;

function scheduleBytesCacheSave() {
  if (bytesCacheTimer) return;
  bytesCacheTimer = setTimeout(() => {
    bytesCacheTimer = null;
    try {
      const plain = {};
      for (const [url, entry] of bytesCache) plain[url] = entry;
      chrome.storage.local.set({ [BYTES_CACHE_KEY]: plain }, () => {
        void chrome.runtime.lastError; // 配额不足等失败：放弃本轮，不影响正确性
      });
    } catch (e) { /* 缓存写入失败可安全忽略 */ }
  }, 800);
}

function cacheBytesPersistent(url, base64Data, mimeType) {
  if (!url || typeof base64Data !== 'string' || !base64Data) return;
  if (base64Data.length > Math.floor(BYTES_CACHE_ITEM_MAX * 4 / 3) + 4) return; // 超单条上限
  const rec = dedupIndex.byUrl.get(url);
  if (rec && rec.analyzeState === 'stateful') return; // 验证码类永不缓存
  bytesCache.delete(url); // 先删再插：LRU 重插序
  bytesCache.set(url, { d: base64Data, t: mimeType || 'image/jpeg' });
  let total = 0;
  for (const entry of bytesCache.values()) total += entry.d.length;
  // 双上限淘汰（Map 迭代序 = 插入序，最旧在前）
  while (bytesCache.size > BYTES_CACHE_COUNT_MAX || total > BYTES_CACHE_TOTAL_BASE64_MAX) {
    const oldestKey = bytesCache.keys().next().value;
    if (oldestKey === undefined) break;
    total -= bytesCache.get(oldestKey).d.length;
    bytesCache.delete(oldestKey);
  }
  scheduleBytesCacheSave();
}

function dropBytesCacheFor(urls) {
  let changed = false;
  (Array.isArray(urls) ? urls : [urls]).forEach((u) => {
    if (u && bytesCache.delete(u)) changed = true;
  });
  if (changed) scheduleBytesCacheSave();
}

function loadCapturedData() {
  chrome.storage.local.get(['capturedImages', 'capturedVideos', 'capturedAudios', 'capturedImagesVersion', BYTES_CACHE_KEY], (result) => {
    if (result.capturedImages) {
      const migrated = migrateCapturedImages(result.capturedImages, result.capturedImagesVersion);
      capturedImages = migrated;
      if (migrated !== result.capturedImages) {
        // 迁移产生新结构：立即连同版本号落盘（失败则下次打开重放迁移，幂等）
        try {
          chrome.storage.local.set({ capturedImages: migrated, capturedImagesVersion: CAPTURED_IMAGES_VERSION });
        } catch (e) { /* 忽略 */ }
      }
      // 字节持久缓存载入内存（结构异常时安全降级为空）
      bytesCache.clear();
      const savedBytes = result[BYTES_CACHE_KEY];
      if (savedBytes && typeof savedBytes === 'object') {
        for (const [url, entry] of Object.entries(savedBytes)) {
          if (entry && typeof entry.d === 'string') bytesCache.set(url, { d: entry.d, t: entry.t || 'image/jpeg' });
        }
      }
      updateImagesList();
      // 🔥 重建内存索引 + 断点续跑：上会话未完成识别的候选自动进有界后台队列
      rebuildDedupIndexes();
      setTimeout(() => IncrementalDedup.resumePending(), DEDUP_BG_OPTIONS.resumeDelayMs);
    }
    if (result.capturedVideos) {
      // 🔥 加载时也过滤不完整的视频
      capturedVideos = filterIncompleteVideos(result.capturedVideos);
      updateVideosList();
    }
    if (result.capturedAudios) {
      capturedAudios = result.capturedAudios;
      updateAudiosList();
    }
  });
}

// 🔥 过滤不完整的视频（只有音频或只有视频）
function filterIncompleteVideos(videos) {
  if (!Array.isArray(videos)) return [];

  const audioOnlyExtensions = ['.m4a', '.aac', '.mp3', '.wav', '.ogg', '.flac', '.ac3', '.wma', '.opus', '.aiff', '.aif', '.aifc', '.amr', '.3ga'];
  const videoOnlyExtensions = ['.m4v', '.h264', '.h265', '.hevc', '.avc', '.vc1', '.vp8', '.vp9', '.av1', '.mv4'];
  const audioKeywords = ['/audio/', '/sound/', '/voice/', 'audio_only', 'audio-only', '/aud/', 'audonly', 'audiostream'];
  const videoOnlyKeywords = ['/video_only/', 'video-only', 'video_only', 'mute', 'silent', '/vidonly/', 'videoonly'];

  return videos.filter(video => {
    if (!video || !video.url) return false;

    const urlLower = video.url.toLowerCase();
    const contentType = (video.type || '').toLowerCase();

    // 检查扩展名
    const isAudioOnly = audioOnlyExtensions.some(ext => urlLower.includes(ext));
    const isVideoOnly = videoOnlyExtensions.some(ext => urlLower.includes(ext));

    // 检查 URL 关键词
    const hasAudioKeyword = audioKeywords.some(keyword => urlLower.includes(keyword));
    const hasVideoOnlyKeyword = videoOnlyKeywords.some(keyword => urlLower.includes(keyword));

    // 检查 Content-Type
    let isAudioByType = false;
    let isVideoOnlyByType = false;
    if (contentType) {
      if (contentType.startsWith('audio/') && !contentType.includes('video')) {
        isAudioByType = true;
      }
      if (contentType.includes('video') && contentType.includes('only')) {
        isVideoOnlyByType = true;
      }
    }

    // 检查 URL 参数
    let isAudioByParam = false;
    let isVideoOnlyByParam = false;
    try {
      const urlObj = new URL(video.url);
      if (urlObj.searchParams.has('audio_only') || urlObj.searchParams.has('audio-only')) {
        isAudioByParam = true;
      }
      if (urlObj.searchParams.has('video_only') || urlObj.searchParams.has('video-only') ||
          urlObj.searchParams.has('mute') || urlObj.searchParams.has('silent')) {
        isVideoOnlyByParam = true;
      }

      // 🔥 流媒体特殊检测：检查路径中包含 audio/video 标记
      const pathname = urlObj.pathname.toLowerCase();
      if (pathname.includes('/audio/') || pathname.includes('/audio_') ||
          pathname.includes('-audio-') || pathname.includes('.audio.')) {
        isAudioByParam = true;
      }
      if (pathname.includes('/video_only/') || pathname.includes('-videoonly-') ||
          pathname.includes('/mute/') || pathname.includes('-mute-')) {
        isVideoOnlyByParam = true;
      }
    } catch (e) {
      // URL 解析失败，忽略
    }

    // 🔥 特殊检测：检查文件名模式
    const filename = urlLower.substring(urlLower.lastIndexOf('/') + 1);
    if (filename.match(/^audio/)) {
      isAudioByParam = true;
    }
    if (filename.match(/^video.*only/) || filename.match(/mute/)) {
      isVideoOnlyByParam = true;
    }

    // 如果是任何一种不完整的情况，则过滤掉
    const isIncomplete = isAudioOnly || isVideoOnly ||
                        hasAudioKeyword || hasVideoOnlyKeyword ||
                        isAudioByType || isVideoOnlyByType ||
                        isAudioByParam || isVideoOnlyByParam;

    // 返回 true 表示保留（不是不完整的）
    return !isIncomplete;
  });
}

// 初始化
init();

// 🔥 将 loadImagePreview 暴露到全局作用域（供 HTML onclick 调用）
window.loadImagePreview = loadImagePreview;
