import { buildCandidates, buildImageCandidates, collapsePlatformCandidates, enrichCandidates, getTabCandidates, getVisibleCandidates, isPrimaryCandidate } from './popup/candidates.js';
import { createDownloadController } from './popup/download.js';
import { createUiController } from './popup/ui.js';
import { detectDirectPlatform, fetchYoutubeQualities, isDirectPlatformPage, isXPage, isYouTubePage, isValidHttpUrl, qualityLabel } from './popup/utils.js';

document.addEventListener('DOMContentLoaded', () => {
  const els = {
    siteHost: document.getElementById('site-host'),
    siteSummary: document.getElementById('site-summary'),
    siteFavicon: document.getElementById('site-favicon'),
    siteFaviconFallback: document.getElementById('site-favicon-fallback'),
    status: document.getElementById('status'),
    refreshBtn: document.getElementById('refresh-btn'),
    probeBtn: document.getElementById('probe-btn'),
    directDownloadBtn: document.getElementById('direct-download-btn'),
    emptyState: document.getElementById('empty-state'),
    emptyHint: document.getElementById('empty-hint'),
    mediaWorkspace: document.getElementById('media-workspace'),
    mediaList: document.getElementById('media-list'),
    imagesEmpty: document.getElementById('images-empty'),
    tabVideos: document.getElementById('tab-videos'),
    tabImages: document.getElementById('tab-images'),
    videoCountBadge: document.getElementById('video-count-badge'),
    imageCountBadge: document.getElementById('image-count-badge'),
    filterPrimary: document.getElementById('filter-primary'),
    filterAll: document.getElementById('filter-all'),
    primaryCount: document.getElementById('primary-count'),
    allCount: document.getElementById('all-count'),
    selectAll: document.getElementById('select-all'),
    downloadAllBtn: document.getElementById('download-all-btn'),
    progressSection: document.getElementById('progress-section'),
    progressBar: document.getElementById('progress-bar'),
    progressMessage: document.getElementById('progress-message'),
    cancelBtn: document.getElementById('cancel-btn'),
    logs: document.getElementById('logs'),
    proxyToggle: document.getElementById('proxy-toggle'),
  };

  const state = {
    currentPageUrl: '',
    pageTitle: '',
    currentEpisode: '',
    pageThumbnail: '',
    candidates: [],
    selectedIds: new Set(),
    activeTab: 'videos',
    activeFilter: 'primary',
    isDownloading: false,
    activeTaskId: '',
    useProxy: true,
    scanToken: 0,
  };

  const getState = () => state;
  const setState = (patch) => Object.assign(state, patch);

  let download = null;
  const ui = createUiController({
    els,
    getState,
    setState,
    onDownloadOne: (candidate) => download.startDownloadWithCandidate(candidate),
  });

  download = createDownloadController({
    els,
    getState,
    setState,
    log: ui.log,
    setStatus: ui.setStatus,
    updateProgress: ui.updateProgress,
    onBusyChange: () => ui.updateDownloadAllButton(),
  });

  const port = chrome.runtime.connect({ name: 'popup' });
  port.onMessage.addListener((msg) => {
    if (msg.type === 'progress') {
      if (!msg.task_id || !state.activeTaskId || msg.task_id === state.activeTaskId) {
        ui.updateProgress(msg.stage, msg.current, msg.total, msg.message);
      }
    } else if (msg.type === 'download_state') {
      download.applyDownloadState(msg.state);
    } else if (msg.type === 'native_error') {
      ui.setStatus('服务未连接', 'error');
      ui.log('本地下载服务未连接', 'error');
    }
  });

  function sendRescanMessage(tabId) {
    return new Promise((resolve) => {
      chrome.tabs.sendMessage(tabId, { type: 'rescan' }, { frameId: 0 }, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message, data: null });
          return;
        }
        resolve({ ok: true, error: '', data: res || null });
      });
    });
  }

  async function requestTabRescan(tabId) {
    let result = await sendRescanMessage(tabId);
    if (result.ok && result.data?.hasImageScanner) {
      return result.data;
    }
    if (chrome.scripting && typeof chrome.scripting.executeScript === 'function') {
      try {
        await chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          files: ['content/main-content.js', 'content.js'],
        });
        result = await sendRescanMessage(tabId);
        if (result.ok) return result.data;
      } catch (err) {
        ui.log(`自动注入内容脚本失败: ${err.message}`, 'warn');
      }
    }
    if (!result.ok) {
      ui.log('内容脚本未响应，请刷新页面后重试', 'warn');
    }
    return result.data;
  }

  async function runProbe() {
    state.scanToken += 1;
    const token = state.scanToken;
    if (!state.currentPageUrl) {
      ui.log('无法获取当前页面地址', 'error');
      return;
    }

    ui.setStatus('探测中...', 'busy');
    els.refreshBtn.disabled = true;
    els.probeBtn.disabled = true;
    els.emptyHint.textContent = '正在扫描页面媒体资源...';
    ui.log(`开始扫描: ${state.currentPageUrl}`);

    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      const tabId = tabs[0]?.id;
      if (!tabId) {
        els.refreshBtn.disabled = false;
        els.probeBtn.disabled = false;
        ui.setStatus('获取标签页失败', 'error');
        return;
      }

      const res = await requestTabRescan(tabId);
      chrome.runtime.sendMessage({ type: 'get_detected_urls' }).then(async detected => {
          const mediaMap = new Map();
          const detectedItems = detected.mediaItems || [];
          const mainVideoSet = new Set([...(detected.mainVideoUrls || []), ...(res?.mainVideoUrls || [])]);
          const resItems = (res?.urls || []).map(url => ({
            url,
            lastSeenAt: Date.now(),
            episodeText: '',
            inMainContent: mainVideoSet.has(url),
          }));
          for (const item of detectedItems.concat(resItems)) {
            if (!item?.url) continue;
            const prev = mediaMap.get(item.url);
            const inMainContent = !!(prev?.inMainContent || item.inMainContent || mainVideoSet.has(item.url));
            if (!prev || (item.lastSeenAt || 0) >= (prev.lastSeenAt || 0)) {
              mediaMap.set(item.url, { ...item, inMainContent });
            } else if (inMainContent !== prev.inMainContent) {
              mediaMap.set(item.url, { ...prev, inMainContent });
            }
          }

          state.currentPageUrl = isValidHttpUrl(detected.pageUrl) ? detected.pageUrl : state.currentPageUrl;
          state.pageTitle = res?.pageTitle || detected.pageTitle || state.pageTitle;
          state.currentEpisode = res?.currentEpisode || detected.currentEpisode || state.currentEpisode;
          state.pageThumbnail = res?.pageThumbnail || detected.pageThumbnail || state.pageThumbnail;

          const metas = res?.videoMetas || detected.videoMetas || [];
          const rawCandidates = buildCandidates(
            Array.from(mediaMap.values()).sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0)),
            metas,
            state.pageThumbnail,
            (url) => ui.log(`过滤无效地址: ${url.substring(0, 80)}`, 'warn'),
          );

          const rawImages = (Array.isArray(res?.images) && res.images.length > 0)
            ? res.images
            : (detected.images || []);
          const imageCandidates = buildImageCandidates(
            rawImages,
            (url) => ui.log(`过滤无效图片地址: ${url.substring(0, 80)}`, 'warn'),
          );

          if (imageCandidates.length === 0 && res?.imageDebug) {
            const d = res.imageDebug;
            ui.log(
              `图片诊断: roots=[${(d.roots || []).join(',')}] img=${d.totalImgs} hidden=${d.hidden} noise=${d.noise}${d.noiseSample ? '(' + d.noiseSample + ')' : ''} small=${d.smallRect} deco=${d.decorative} noUrl=${d.noUrl}`,
              'info',
            );
          }

          let videoCandidates;
          const hasMainDomVideo = metas.length > 0 || mainVideoSet.size > 0;
          if (isDirectPlatformPage(state.currentPageUrl)) {
            if (isXPage(state.currentPageUrl) && !hasMainDomVideo) {
              // X/Twitter photo or text tweets have no video; do not fabricate a yt-dlp video card.
              videoCandidates = [];
              ui.log('Twitter/X 当前帖子未检测到正文视频，已跳过视频直下卡片', 'info');
            } else {
              // Skip per-URL validation; platform pages download via page URL + yt-dlp.
              const collapsed = collapsePlatformCandidates(
                rawCandidates,
                state.currentPageUrl,
                state.pageTitle,
                state.pageThumbnail,
              );
              // If probe found nothing, still offer the page-direct card.
              videoCandidates = collapsed.length > 0
                ? collapsed
                : collapsePlatformCandidates(
                  [{ url: state.currentPageUrl, lastSeenAt: Date.now() }],
                  state.currentPageUrl,
                  state.pageTitle,
                  state.pageThumbnail,
                );
              const platform = detectDirectPlatform(state.currentPageUrl) || '平台';
              const folded = rawCandidates.length;
              if (folded > 1) {
                ui.log(`${platform} 页面：已将 ${folded} 个分片地址折叠为 1 个页面直下卡片`, 'info');
              } else {
                ui.log(`${platform} 页面：使用页面直下（yt-dlp）`, 'info');
              }
            }

            if (isYouTubePage(state.currentPageUrl) && videoCandidates.length > 0) {
              ui.log('正在获取 YouTube 可用清晰度...', 'info');
              try {
                const info = await fetchYoutubeQualities(state.currentPageUrl, {
                  useProxy: state.useProxy,
                  headers: {
                    Referer: state.currentPageUrl,
                    'User-Agent': navigator.userAgent,
                  },
                });
                if (token !== state.scanToken) return;
                const qualities = info.qualities || [];
                const selectedHeight = info.bestHeight || qualities[0]?.height || 0;
                videoCandidates = videoCandidates.map((item) => ({
                  ...item,
                  qualities,
                  selectedHeight,
                  height: selectedHeight || item.height || 0,
                  validationMessage: selectedHeight
                    ? `页面直下 · 默认 ${qualityLabel(selectedHeight)}`
                    : (item.validationMessage || '页面直下'),
                }));
                if (qualities.length) {
                  ui.log(`YouTube 清晰度已就绪：${qualities.map(q => q.label || qualityLabel(q.height)).join(' / ')}`, 'success');
                } else {
                  ui.log('未解析到清晰度列表，将按最佳画质下载', 'warn');
                }
              } catch (err) {
                ui.log(`获取清晰度失败，将按最佳画质下载: ${err.message}`, 'warn');
              }
            }
          } else {
            videoCandidates = await enrichCandidates(rawCandidates, token, state.scanToken);
          }
          if (token !== state.scanToken) return;
          state.candidates = [...videoCandidates, ...imageCandidates];

          const preferredVideo = videoCandidates.filter(isPrimaryCandidate).slice(0, 1);
          const defaultSelected = preferredVideo[0]
            ? preferredVideo
            : (videoCandidates.slice(0, 1));
          state.selectedIds = new Set(defaultSelected.map(c => c.id));

          if (state.candidates.length > 0) {
            if (videoCandidates.length > 0 && imageCandidates.length === 0) {
              state.activeTab = 'videos';
            } else if (videoCandidates.length === 0 && imageCandidates.length > 0) {
              state.activeTab = 'images';
            }
            state.activeFilter = 'primary';
            ui.renderWorkspace();
            ui.setStatus('扫描完成', 'success');
            const okVideos = videoCandidates.filter(item => item.validationStatus === 'ok').length;
            ui.log(`扫描完成：${videoCandidates.length} 个视频（可用 ${okVideos} 个），${imageCandidates.length} 张正文图片`);
          } else {
            ui.renderWorkspace();
            ui.showDirectPlatformState();
            ui.setStatus('未找到候选', 'error');
            ui.log('未找到任何正文视频或图片。请尝试刷新页面后再次扫描。', 'error');
          }

          els.refreshBtn.disabled = false;
          els.probeBtn.disabled = false;
        }).catch(err => {
          els.refreshBtn.disabled = false;
          els.probeBtn.disabled = false;
          ui.setStatus('扫描失败', 'error');
          ui.log('扫描错误: ' + err.message, 'error');
        });
    });
  }

  chrome.runtime.sendMessage({ type: 'get_detected_urls' }).then(res => {
    state.currentPageUrl = isValidHttpUrl(res.pageUrl) ? res.pageUrl : '';
    state.pageTitle = res.pageTitle || '';
    state.currentEpisode = res.currentEpisode || '';
    state.pageThumbnail = res.pageThumbnail || '';
    ui.updateSiteHeader();

    const detectedVideos = res.urls?.length || 0;
    const detectedImages = res.images?.length || 0;
    if (detectedVideos > 0 || detectedImages > 0) {
      els.emptyHint.textContent = `页面已发现 ${detectedVideos} 个视频、${detectedImages} 张正文图片，点击扫描生成下载卡片。`;
    }
    ui.showDirectPlatformState();
  }).catch(e => ui.log('获取页面信息失败: ' + e.message, 'error'));

  chrome.runtime.sendMessage({ type: 'get_download_state' }).then(res => {
    if (res?.success && res.state) {
      if (res.state.status === 'running') {
        download.applyDownloadState(res.state);
      } else {
        chrome.runtime.sendMessage({ type: 'clear_download_state' });
        download.applyDownloadState(null);
      }
    }
  }).catch(() => {});

  chrome.storage.local.get('useProxy').then((result) => {
    if (result && Object.prototype.hasOwnProperty.call(result, 'useProxy')) {
      state.useProxy = result.useProxy;
      els.proxyToggle.checked = state.useProxy;
    }
  }).catch(() => {});

  els.proxyToggle.addEventListener('change', () => {
    state.useProxy = els.proxyToggle.checked;
    chrome.storage.local.set({ useProxy: state.useProxy }).catch(() => {});
    ui.log(`代理已${state.useProxy ? '启用' : '禁用'}`, 'info');
  });

  els.refreshBtn.addEventListener('click', runProbe);
  els.probeBtn.addEventListener('click', runProbe);

  els.tabVideos.addEventListener('click', () => {
    state.activeTab = 'videos';
    ui.renderWorkspace();
  });

  els.tabImages.addEventListener('click', () => {
    state.activeTab = 'images';
    ui.renderWorkspace();
  });

  els.filterPrimary.addEventListener('click', () => {
    state.activeFilter = 'primary';
    ui.renderWorkspace();
  });

  els.filterAll.addEventListener('click', () => {
    state.activeFilter = 'all';
    ui.renderWorkspace();
  });

  els.selectAll.addEventListener('change', () => {
    const visible = getVisibleCandidates(state.candidates, state.activeTab, state.activeFilter);
    const next = new Set(state.selectedIds);
    if (els.selectAll.checked) visible.forEach(c => next.add(c.id));
    else visible.forEach(c => next.delete(c.id));
    state.selectedIds = next;
    ui.renderWorkspace();
  });

  els.downloadAllBtn.addEventListener('click', () => {
    const selected = getTabCandidates(state.candidates, state.activeTab)
      .filter(c => state.selectedIds.has(c.id));
    if (!selected.length) {
      ui.log(`请先选择要下载的${state.activeTab === 'images' ? '图片' : '视频'}`, 'error');
      return;
    }
    download.enqueueDownloads(selected);
  });

  els.directDownloadBtn.addEventListener('click', () => {
    if (!isValidHttpUrl(state.currentPageUrl)) {
      ui.log(`页面地址无效，无法直接下载: ${state.currentPageUrl.substring(0, 100)}`, 'error');
      ui.setStatus('地址无效', 'error');
      return;
    }
    const preferred = state.candidates.find(item => item.kind === 'direct_download' || item.isPageDirect);
    download.startDownloadWithCandidate({
      url: state.currentPageUrl,
      kind: 'direct_download',
      width: preferred?.width || 0,
      height: preferred?.height || 0,
      duration: preferred?.duration || 0,
      selectedHeight: preferred?.selectedHeight || 0,
      qualities: preferred?.qualities || [],
    });
  });

  els.cancelBtn.addEventListener('click', () => download.cancelDownloads());

  ui.renderWorkspace();
});
