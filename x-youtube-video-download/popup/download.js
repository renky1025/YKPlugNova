import { buildOutputName, detectDirectPlatform, isDirectPlatformPage, isValidHttpUrl, sendMessageWithTimeout } from './utils.js';

export function createDownloadController({ els, getState, setState, log, setStatus, updateProgress, onBusyChange }) {
  let downloadQueue = [];
  let isQueueRunning = false;
  let queueTotal = 0;
  let queueDone = 0;
  let lastRenderedStateKey = '';

  function setDownloadUiBusy(busy) {
    const { selectedIds } = getState();
    setState({ isDownloading: busy });
    els.downloadAllBtn.disabled = busy || selectedIds.size === 0;
    els.proxyToggle.disabled = busy;
    els.refreshBtn.disabled = busy;
    els.probeBtn.disabled = busy;
    els.directDownloadBtn.disabled = busy;
    document.querySelectorAll('.btn-download').forEach(btn => {
      btn.disabled = busy;
    });
    if (busy) {
      els.cancelBtn.classList.remove('hidden');
      els.progressSection.classList.remove('hidden');
    } else {
      els.cancelBtn.classList.add('hidden');
    }
    if (onBusyChange) onBusyChange(busy);
  }

  function continueQueue() {
    if (!isQueueRunning) return;
    if (downloadQueue.length === 0) {
      isQueueRunning = false;
      queueTotal = 0;
      queueDone = 0;
      return;
    }
    queueDone += 1;
    const next = downloadQueue.shift();
    startDownloadWithCandidate(next, { fromQueue: true });
  }

  function startDownloadWithCandidate(candidate, options = {}) {
    const state = getState();
    const isImage = candidate.mediaType === 'image' || candidate.kind === 'image';
    // Platform pages: prefer yt-dlp on the page URL for videos, never rewrite images.
    if (!isImage && isDirectPlatformPage(state.currentPageUrl) && candidate.kind !== 'direct_download') {
      const platform = detectDirectPlatform(state.currentPageUrl) || '平台';
      log(`${platform} 页面优先走直下（yt-dlp），跳过探测到的分片地址`, 'info');
      candidate = {
        ...candidate,
        url: state.currentPageUrl,
        kind: 'direct_download',
      };
    }
    if (!isValidHttpUrl(candidate.url)) {
      log(`下载地址无效: ${candidate.url.substring(0, 100)}`, 'error');
      setStatus('地址无效', 'error');
      if (options.fromQueue) continueQueue();
      return;
    }
    if (candidate.validationStatus === 'bad') {
      log(`提示: 候选地址校验未通过 (${candidate.validationMessage})，仍将尝试下载...`, 'warn');
    }

    const outputName = buildOutputName(candidate, state.pageTitle, state.currentPageUrl);
    setDownloadUiBusy(true);
    const queuePrefix = isQueueRunning && queueTotal > 1 ? `(${queueDone + 1}/${queueTotal}) ` : '';
    setStatus(`${queuePrefix}下载中...`, 'busy');
    const formatHeight = !isImage && Number(candidate.selectedHeight) > 0 ? Number(candidate.selectedHeight) : 0;
    if (formatHeight) {
      log(`${queuePrefix}发送下载请求: ${candidate.url}（${formatHeight}p）`);
    } else {
      log(`${queuePrefix}发送${isImage ? '图片' : ''}下载请求: ${candidate.url}`);
    }

    sendMessageWithTimeout({
      type: 'download',
      request: {
        page_url: state.currentPageUrl,
        resource_url: candidate.url,
        output_dir: '',
        output_name: outputName,
        page_title: state.pageTitle,
        current_episode: state.currentEpisode,
        headers: {
          Referer: state.currentPageUrl || '',
          'User-Agent': navigator.userAgent,
        },
        use_proxy: state.useProxy,
        format_height: formatHeight || undefined,
        candidate: {
          url: candidate.url,
          kind: candidate.kind || 'media',
          score: 0,
          title: '',
          note: '',
          has_drm: false,
          drm_types: [],
        },
      },
    }, 15000).then(res => {
      if (res.success) {
        setState({ activeTaskId: res.taskId || '' });
        log(`下载任务已启动，文件名: ${outputName}`);
      } else {
        setDownloadUiBusy(false);
        setStatus('下载失败', 'error');
        log('下载失败: ' + res.error, 'error');
        if (options.fromQueue) continueQueue();
      }
    }).catch(err => {
      setDownloadUiBusy(false);
      setStatus('下载失败', 'error');
      log('下载错误: ' + err.message, 'error');
      if (options.fromQueue) continueQueue();
    });
  }

  function enqueueDownloads(list) {
    if (!list.length) return;
    downloadQueue = list.slice();
    queueTotal = downloadQueue.length;
    queueDone = 0;
    isQueueRunning = true;
    const first = downloadQueue.shift();
    startDownloadWithCandidate(first, { fromQueue: true });
  }

  function applyDownloadState(state) {
    if (!state) {
      setDownloadUiBusy(false);
      setState({ activeTaskId: '' });
      els.progressSection.classList.add('hidden');
      els.progressBar.style.width = '0%';
      els.progressMessage.textContent = '';
      lastRenderedStateKey = '';
      return;
    }

    setState({ activeTaskId: state.taskId || '' });
    const stateKey = JSON.stringify({
      taskId: state.taskId || '',
      status: state.status || '',
      message: state.message || '',
      error: state.error || '',
      finalPath: state.artifacts?.final_path || '',
    });

    if (state.status === 'running') {
      setDownloadUiBusy(true);
      setStatus('下载中...', 'busy');
      updateProgress(state.stage, state.current, state.total, state.message);
      lastRenderedStateKey = stateKey;
      return;
    }

    setDownloadUiBusy(false);

    if (state.status === 'completed') {
      els.progressSection.classList.remove('hidden');
      updateProgress(state.stage || 'download', state.total || 100, state.total || 100, state.message || '下载完成');
      setStatus('下载完成', 'success');
      if (state.artifacts?.final_path && stateKey !== lastRenderedStateKey) {
        log('下载完成: ' + state.artifacts.final_path, 'success');
      }
      lastRenderedStateKey = stateKey;
      continueQueue();
      return;
    }

    if (state.status === 'failed') {
      setStatus('下载失败', 'error');
      if (state.error && stateKey !== lastRenderedStateKey) log('下载失败: ' + state.error, 'error');
      lastRenderedStateKey = stateKey;
      continueQueue();
      return;
    }

    if (state.status === 'cancelled') {
      setStatus('已取消', 'idle');
      if (stateKey !== lastRenderedStateKey) log('已取消当前下载', 'warn');
      lastRenderedStateKey = stateKey;
      downloadQueue = [];
      isQueueRunning = false;
      queueTotal = 0;
      queueDone = 0;
    }
  }

  function cancelDownloads() {
    chrome.runtime.sendMessage({ type: 'cancel' });
    downloadQueue = [];
    isQueueRunning = false;
    queueTotal = 0;
    queueDone = 0;
    setStatus('已取消', 'idle');
    setDownloadUiBusy(false);
    log('已请求取消当前下载');
  }

  return {
    startDownloadWithCandidate,
    enqueueDownloads,
    applyDownloadState,
    cancelDownloads,
    setDownloadUiBusy,
  };
}
