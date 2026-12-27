'use strict';

const tabMedia = new Map();
const popupPorts = new Set();
let nativePort = null;
let activeDownload = null;

function isJunkPageTitle(title) {
  const normalized = (title || '').trim().toLowerCase();
  if (!normalized) return true;
  const junk = new Set([
    'cross origin local storage',
    'blank',
    'about:blank',
    'untitled',
  ]);
  return junk.has(normalized);
}

const AD_DOMAIN_PATTERNS = [
  /(^|\.)doubleclick\.net$/i,
  /(^|\.)googlesyndication\.com$/i,
  /(^|\.)googleadservices\.com$/i,
  /(^|\.)imasdk\.googleapis\.com$/i,
  /(^|\.)adnxs\.com$/i,
  /(^|\.)adsrvr\.org$/i,
  /(^|\.)criteo\.(com|net)$/i,
  /(^|\.)taboola\.com$/i,
  /(^|\.)outbrain\.com$/i,
  /(^|\.)mgid\.com$/i,
  /(^|\.)pubmatic\.com$/i,
  /(^|\.)rubiconproject\.com$/i,
  /(^|\.)amazon-adsystem\.com$/i,
  /(^|\.)pos\.baidu\.com$/i,
  /(^|\.)cpro\.baidu\.com$/i,
  /(^|\.)tanx\.com$/i,
  /(^|\.)alimama\.com$/i,
  /(^|\.)e\.qq\.com$/i,
  /(^|\.)adservice\.google\./i,
  /(^|\.)ads\./i,
  /(^|\.)ad\./i,
];

const AD_URL_PATH_PATTERN = /(^|[/?&_=-])(vast|vpaid|preroll|midroll|postroll|adserver|adsystem|adclick|pagead|banner[_-]?ad|doubleclick|googlesyndication|sponsored[_-]?ad)([/?&_=-]|$)/i;

function isAdMediaUrl(url) {
  if (!isValidHttpUrl(url)) return false;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (AD_DOMAIN_PATTERNS.some((re) => re.test(host))) return true;
    if (AD_URL_PATH_PATTERN.test(`${u.pathname}${u.search}`)) return true;
  } catch (e) {}
  return false;
}

function createTabRecord() {
  return {
    urls: new Set(),
    mainVideoUrls: new Set(),
    mediaEntries: new Map(),
    images: [],
    pageTitle: '',
    currentEpisode: '',
    episodeUpdatedAt: 0,
    pageThumbnail: '',
    videoMetas: [],
  };
}

function upsertMediaEntry(record, url, lastSeenAt = Date.now(), inMainContent = false) {
  if (!isValidHttpUrl(url) || isAdMediaUrl(url)) return;
  record.urls.add(url);
  if (inMainContent) record.mainVideoUrls.add(url);
  const prev = record.mediaEntries.get(url);
  record.mediaEntries.set(url, {
    url,
    lastSeenAt: Math.max(prev?.lastSeenAt || 0, lastSeenAt || 0),
    inMainContent: !!(prev?.inMainContent || inMainContent),
  });
}

function buildMediaItems(record) {
  const items = Array.from(record.mediaEntries.values())
    .filter(item => isValidHttpUrl(item.url) && !isAdMediaUrl(item.url))
    .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));

  const latestItem = items[0];
  return items.map((item, index) => ({
    url: item.url,
    lastSeenAt: item.lastSeenAt,
    inMainContent: !!(item.inMainContent || record.mainVideoUrls.has(item.url)),
    episodeText: (
      index === 0
      && latestItem
      && record.currentEpisode
      && record.episodeUpdatedAt
      && (latestItem.lastSeenAt || 0) >= record.episodeUpdatedAt
    ) ? record.currentEpisode : '',
  }));
}

function cloneDownloadState() {
  return activeDownload ? JSON.parse(JSON.stringify(activeDownload)) : null;
}

function persistDownloadState() {
  chrome.storage.local.set({ activeDownload }).catch(() => {});
}

function setActiveDownload(nextState) {
  activeDownload = nextState;
  persistDownloadState();
  broadcastToPopups({ type: 'download_state', state: cloneDownloadState() });
}

function updateActiveDownload(patch) {
  if (!activeDownload) return;
  setActiveDownload({ ...activeDownload, ...patch });
}

chrome.storage.local.get('activeDownload').then((stored) => {
  if (stored?.activeDownload) activeDownload = stored.activeDownload;
}).catch(() => {});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'popup') {
    popupPorts.add(port);
    try {
      port.postMessage({ type: 'download_state', state: cloneDownloadState() });
    } catch (e) {}
    port.onDisconnect.addListener(() => popupPorts.delete(port));
  }
});

function broadcastToPopups(msg) {
  popupPorts.forEach(port => {
    try { port.postMessage(msg); } catch (e) {}
  });
}

function getNativePort() {
  if (!nativePort) {
    try {
      nativePort = chrome.runtime.connectNative('com.signalfoundry.downloadapp');
      nativePort.onMessage.addListener((msg) => {
        if (msg.type === 'progress') {
          const taskId = msg.task_id || activeDownload?.taskId;
          // 只更新与当前活动任务匹配的进度，避免多任务进度互相覆盖在同一根进度条上。
          if (activeDownload?.status === 'running' && (!msg.task_id || msg.task_id === activeDownload.taskId)) {
            updateActiveDownload({
              stage: msg.stage,
              current: msg.current,
              total: msg.total,
              message: msg.message,
              updatedAt: Date.now(),
            });
          }
          broadcastToPopups({ type: 'progress', task_id: taskId, stage: msg.stage, current: msg.current, total: msg.total, message: msg.message });
        }
      });
      nativePort.onDisconnect.addListener(() => {
        const err = chrome.runtime.lastError;
        if (err) {
          if (activeDownload?.status === 'running') {
            updateActiveDownload({
              status: 'failed',
              error: err.message || 'Native host disconnected',
              updatedAt: Date.now(),
            });
          }
          broadcastToPopups({ type: 'native_error', message: err.message || 'Native host disconnected' });
        }
        nativePort = null;
      });
    } catch (e) {
      return null;
    }
  }
  return nativePort;
}

function isValidHttpUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch (e) {
    return false;
  }
}

// Intercept network media URLs
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId > 0) {
      const url = details.url;
      if (url && /\.(m3u8|mp4|mpd|m4s)(\?|$)/i.test(url) && isValidHttpUrl(url) && !isAdMediaUrl(url)) {
        const record = tabMedia.get(details.tabId) || createTabRecord();
        upsertMediaEntry(record, url, details.timeStamp || Date.now());
        tabMedia.set(details.tabId, record);
      }
    }
  },
  { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other'] }
);

// 兜底：部分 CDN（如字节跳动 zjcdn）的视频 URL 无 .mp4/.m3u8 扩展名，
// onBeforeRequest 的扩展名正则抓不到，改为观察响应头 content-type 是否为 video/* 补录。
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId <= 0) return;
    const url = details.url;
    if (!url || !isValidHttpUrl(url) || isAdMediaUrl(url)) return;
    const ct = (details.responseHeaders || []).find(h => (h.name || '').toLowerCase() === 'content-type');
    if (ct && /^video\//i.test(ct.value || '')) {
      const record = tabMedia.get(details.tabId) || createTabRecord();
      upsertMediaEntry(record, url, details.timeStamp || Date.now());
      tabMedia.set(details.tabId, record);
    }
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] },
  ['responseHeaders']
);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'page_media') {
    if (sender.tab?.id) {
      const record = tabMedia.get(sender.tab.id) || createTabRecord();
      const collectedAt = msg.collectedAt || Date.now();
      const mainSet = new Set(msg.mainVideoUrls || []);
      (msg.urls || []).forEach(u => {
        upsertMediaEntry(record, u, collectedAt, mainSet.has(u));
      });
      if (msg.pageTitle && !isJunkPageTitle(msg.pageTitle) && (msg.isTopFrame !== false)) record.pageTitle = msg.pageTitle;
      if (msg.currentEpisode && (msg.currentEpisodeUpdatedAt || 0) >= (record.episodeUpdatedAt || 0)) {
        record.currentEpisode = msg.currentEpisode;
        record.episodeUpdatedAt = msg.currentEpisodeUpdatedAt || collectedAt;
      }
      if (msg.pageThumbnail && (msg.isTopFrame !== false)) record.pageThumbnail = msg.pageThumbnail;
      if (msg.videoMetas) record.videoMetas = msg.videoMetas;
      if (Array.isArray(msg.images) && (msg.isTopFrame !== false || msg.images.length > 0)) {
        const cleanImages = msg.images.filter(img => img && isValidHttpUrl(img.url) && !isAdMediaUrl(img.url));
        if (msg.isTopFrame !== false) {
          record.images = cleanImages;
        } else if (cleanImages.length > 0 && record.images.length === 0) {
          record.images = cleanImages;
        }
      }
      tabMedia.set(sender.tab.id, record);
    }
    return false;
  }

  if (msg.type === 'get_detected_urls') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tabId = tabs[0]?.id;
      const record = tabMedia.get(tabId) || createTabRecord();
      const pageUrl = tabs[0]?.url || '';
      const mediaItems = buildMediaItems(record);
      sendResponse({
        urls: mediaItems.map(item => item.url),
        mediaItems,
        images: record.images || [],
        mainVideoUrls: Array.from(record.mainVideoUrls || []),
        pageUrl: isValidHttpUrl(pageUrl) ? pageUrl : '',
        pageTitle: record.pageTitle,
        currentEpisode: record.currentEpisode,
        pageThumbnail: record.pageThumbnail,
        videoMetas: record.videoMetas,
      });
    });
    return true;
  }

  if (msg.type === 'validate_url') {
    const { url, isPlaylist } = msg;
    if (isPlaylist) {
      fetch(url, { method: 'GET', cache: 'no-store' })
        .then(async (response) => {
          const text = await response.text();
          sendResponse({
            success: true,
            ok: response.ok,
            status: response.status,
            text: text
          });
        })
        .catch((error) => {
          sendResponse({
            success: false,
            error: error.message
          });
        });
    } else {
      fetch(url, { method: 'HEAD', cache: 'no-store' })
        .then((response) => {
          sendResponse({
            success: true,
            ok: response.ok,
            status: response.status
          });
        })
        .catch((error) => {
          sendResponse({
            success: false,
            error: error.message
          });
        });
    }
    return true;
  }

  if (msg.type === 'get_download_state') {
    sendResponse({ success: true, state: cloneDownloadState() });
    return false;
  }

  if (msg.type === 'list_formats') {
    const port = getNativePort();
    if (!port) {
      sendResponse({ success: false, error: '无法连接本地下载服务' });
      return false;
    }

    const listener = (response) => {
      const isResult = response.type === 'result' && response.cmd === 'list_formats';
      const isError = response.type === 'error';
      if (!isResult && !isError) return;
      port.onMessage.removeListener(listener);
      if (isResult) {
        sendResponse({
          success: true,
          pageUrl: response.page_url || '',
          title: response.title || '',
          id: response.id || '',
          qualities: response.qualities || [],
          bestHeight: response.best_height || 0,
        });
      } else {
        sendResponse({ success: false, error: response.message || '获取清晰度失败' });
      }
    };

    port.onMessage.addListener(listener);
    port.postMessage({
      cmd: 'list_formats',
      page_url: msg.page_url || msg.pageUrl || '',
      headers: msg.headers || {},
      use_proxy: typeof msg.use_proxy === 'boolean' ? msg.use_proxy : true,
      request: msg.request || {},
    });
    return true;
  }

  if (msg.type === 'download') {
    if (activeDownload?.status === 'running') {
      sendResponse({ success: false, error: '已有下载任务正在进行' });
      return false;
    }

    const isImageDownload = msg.request?.candidate?.kind === 'image';
    const port = getNativePort();
    if (!port) {
      if (isImageDownload && chrome.downloads && typeof chrome.downloads.download === 'function') {
        const taskId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const url = msg.request.resource_url || msg.request.candidate?.url;
        const outputName = (msg.request.output_name || 'image').replace(/[<>:"/\\|?*]+/g, '_');
        const extMatch = (url || '').match(/\.(jpe?g|png|webp|gif|avif|bmp)(?=[?#]|$)/i);
        const ext = extMatch ? `.${extMatch[1].toLowerCase().replace('jpeg', 'jpg')}` : '.jpg';
        const filename = `downloadapp-chrome/${outputName}${ext}`;
        setActiveDownload({
          taskId,
          status: 'running',
          request: msg.request,
          stage: 'image',
          current: 0,
          total: 100,
          message: '正在通过浏览器下载图片...',
          startedAt: Date.now(),
          updatedAt: Date.now(),
          artifacts: null,
          error: '',
        });
        chrome.downloads.download({ url, filename, conflictAction: 'uniquify' }, (downloadId) => {
          if (chrome.runtime.lastError || !downloadId) {
            updateActiveDownload({
              status: 'failed',
              error: chrome.runtime.lastError?.message || '浏览器图片下载失败',
              updatedAt: Date.now(),
            });
          } else {
            updateActiveDownload({
              status: 'completed',
              artifacts: { final_path: filename },
              message: '下载完成',
              updatedAt: Date.now(),
            });
          }
        });
        sendResponse({ success: true, taskId });
        return false;
      }
      sendResponse({ success: false, error: '无法连接本地下载服务' });
      return false;
    }
    const taskId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const listener = (response) => {
      if (response.type === 'result' && response.cmd === 'download') {
        port.onMessage.removeListener(listener);
        updateActiveDownload({
          status: 'completed',
          artifacts: response.artifacts,
          message: '下载完成',
          updatedAt: Date.now(),
        });
      } else if (response.type === 'error') {
        port.onMessage.removeListener(listener);
        if (activeDownload?.status === 'cancelled') {
          updateActiveDownload({ updatedAt: Date.now() });
          return;
        }
        updateActiveDownload({
          status: 'failed',
          error: response.message,
          updatedAt: Date.now(),
        });
      }
    };
    port.onMessage.addListener(listener);
    setActiveDownload({
      taskId,
      status: 'running',
      request: msg.request,
      stage: 'prepare',
      current: 0,
      total: 0,
      message: '已提交下载任务',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      artifacts: null,
      error: '',
    });
    port.postMessage({ cmd: 'download', request: msg.request, task_id: taskId });
    sendResponse({ success: true, taskId });
    return false;
  }

  if (msg.type === 'cancel') {
    const port = getNativePort();
    if (port) port.postMessage({ cmd: 'cancel' });
    if (activeDownload?.status === 'running') {
      updateActiveDownload({
        status: 'cancelled',
        message: '已请求取消',
        updatedAt: Date.now(),
      });
    }
    sendResponse({ success: true });
    return false;
  }
  if (msg.type === 'clear_download_state') {
    // 仅在非 running 状态时清理，防止误清活跃任务
    if (!activeDownload || activeDownload.status !== 'running') {
      setActiveDownload(null);
    }
    sendResponse({ success: true });
    return false;
  }

  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => tabMedia.delete(tabId));
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' || changeInfo.url) tabMedia.delete(tabId);
});
