import { getTabCandidates, getVisibleCandidates, isPrimaryCandidate } from './candidates.js';
import {
  candidateTitle,
  detectDirectPlatform,
  formatDuration,
  formatResolution,
  formatTimestamp,
  getHostLabel,
  isValidHttpUrl,
  qualityLabel,
  shortMediaName,
} from './utils.js';

export function createUiController({ els, getState, setState, onDownloadOne }) {
  function log(msg, type = '') {
    const line = document.createElement('div');
    line.className = 'log-line' + (type ? ` log-${type}` : '');
    line.textContent = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`;
    els.logs.appendChild(line);
    els.logs.scrollTop = els.logs.scrollHeight;
  }

  function setStatus(text, tone = 'idle') {
    els.status.textContent = text;
    const map = {
      idle: { bg: '#eef2ff', color: '#4557c7' },
      busy: { bg: 'rgba(79,110,247,0.14)', color: '#3450d4' },
      error: { bg: 'rgba(217,72,65,0.12)', color: '#c0392b' },
      success: { bg: 'rgba(31,157,99,0.12)', color: '#1b7a4d' },
    };
    const style = map[tone] || map.idle;
    els.status.style.background = style.bg;
    els.status.style.color = style.color;
  }

  function updateProgress(stage, current, total, message) {
    const pct = total > 0 ? Math.round((current / total) * 100) : 0;
    els.progressBar.style.width = pct + '%';
    els.progressMessage.textContent = message || `${stage}: ${current}/${total}`;
  }

  function updateDownloadAllButton() {
    const { candidates, activeTab, selectedIds, isDownloading } = getState();
    const tabSelected = getTabCandidates(candidates, activeTab).filter(c => selectedIds.has(c.id));
    const count = tabSelected.length;
    const label = activeTab === 'images' ? '下载选中图片' : '全部下载';
    els.downloadAllBtn.textContent = `${label} (${count})`;
    els.downloadAllBtn.disabled = isDownloading || count === 0;
  }

  function updateSiteHeader() {
    const { currentPageUrl, candidates } = getState();
    const host = getHostLabel(currentPageUrl);
    els.siteHost.textContent = host;
    const videoCount = getTabCandidates(candidates, 'videos').length;
    const imageCount = getTabCandidates(candidates, 'images').length;
    const platform = detectDirectPlatform(currentPageUrl);
    els.siteSummary.textContent = (videoCount > 0 || imageCount > 0)
      ? `${videoCount} 个视频 · ${imageCount} 张图片`
      : (platform ? `检测到 ${platform}，可直接下载` : '准备扫描当前页面');

    if (currentPageUrl && isValidHttpUrl(currentPageUrl)) {
      const faviconUrl = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64`;
      els.siteFavicon.hidden = false;
      els.siteFaviconFallback.style.display = 'none';
      els.siteFavicon.src = faviconUrl;
      els.siteFavicon.onerror = () => {
        els.siteFavicon.hidden = true;
        els.siteFaviconFallback.style.display = 'grid';
      };
    } else {
      els.siteFavicon.hidden = true;
      els.siteFaviconFallback.style.display = 'grid';
    }
  }

  function updateFilterCounts() {
    const { candidates, activeTab } = getState();
    const videos = getTabCandidates(candidates, 'videos');
    const images = getTabCandidates(candidates, 'images');
    const currentList = activeTab === 'images' ? images : videos;
    const primaryCount = currentList.filter(isPrimaryCandidate).length || currentList.length;
    els.primaryCount.textContent = String(primaryCount);
    els.allCount.textContent = String(currentList.length);
    els.videoCountBadge.textContent = String(videos.length);
    els.imageCountBadge.textContent = String(images.length);
  }

  function syncSelectAllState() {
    const { candidates, activeTab, activeFilter, selectedIds } = getState();
    const visible = getVisibleCandidates(candidates, activeTab, activeFilter);
    if (!visible.length) {
      els.selectAll.checked = false;
      els.selectAll.indeterminate = false;
      return;
    }
    const selectedVisible = visible.filter(c => selectedIds.has(c.id)).length;
    els.selectAll.checked = selectedVisible === visible.length;
    els.selectAll.indeterminate = selectedVisible > 0 && selectedVisible < visible.length;
  }

  function createThumbFallback(isImage = false) {
    const fallback = document.createElement('div');
    fallback.className = 'thumb-fallback';
    fallback.innerHTML = isImage
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
    return fallback;
  }

  function createRowCheckbox(candidate) {
    const { selectedIds } = getState();
    const check = document.createElement('button');
    check.type = 'button';
    check.className = 'row-check' + (selectedIds.has(candidate.id) ? ' checked' : '');
    check.setAttribute('aria-label', '选择');
    check.innerHTML = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"></polyline></svg>';
    check.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleSelection(candidate.id);
    });
    return check;
  }

  function createImageCard(candidate, displayIndex) {
    const { selectedIds, pageTitle, isDownloading } = getState();
    const card = document.createElement('div');
    card.className = 'media-row image-row';
    if (selectedIds.has(candidate.id)) card.classList.add('is-selected');

    card.appendChild(createRowCheckbox(candidate));

    const thumb = document.createElement('div');
    thumb.className = 'row-thumb row-thumb--image';

    const previewUrl = candidate.thumbUrl || candidate.url;
    if (previewUrl && isValidHttpUrl(previewUrl)) {
      const img = document.createElement('img');
      img.className = 'thumb-image';
      img.alt = candidate.alt || '';
      img.src = previewUrl;
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.onerror = () => {
        img.remove();
        thumb.appendChild(createThumbFallback(true));
      };
      thumb.appendChild(img);
    } else {
      thumb.appendChild(createThumbFallback(true));
    }

    const indexTag = document.createElement('span');
    indexTag.className = 'thumb-badge';
    indexTag.textContent = `#${String(displayIndex + 1).padStart(2, '0')}`;
    thumb.appendChild(indexTag);
    card.appendChild(thumb);

    const info = document.createElement('div');
    info.className = 'row-info';

    const title = document.createElement('div');
    title.className = 'row-title';
    title.textContent = candidateTitle(candidate, pageTitle);
    title.title = candidate.alt || candidate.url;
    info.appendChild(title);

    const metaRow = document.createElement('div');
    metaRow.className = 'row-meta';

    const resolution = formatResolution(candidate);
    if (resolution) {
      const pill = document.createElement('span');
      pill.className = 'meta-pill';
      pill.textContent = resolution;
      metaRow.appendChild(pill);
    }
    if (candidate.format) {
      const fmtPill = document.createElement('span');
      fmtPill.className = 'meta-pill';
      fmtPill.textContent = candidate.format;
      metaRow.appendChild(fmtPill);
    }
    const timeText = formatTimestamp(candidate.lastSeenAt);
    if (timeText) {
      const timeEl = document.createElement('span');
      timeEl.className = 'row-time';
      timeEl.textContent = timeText;
      metaRow.appendChild(timeEl);
    }
    info.appendChild(metaRow);

    const subName = shortMediaName(candidate.url);
    if (subName && subName !== title.textContent) {
      const sub = document.createElement('div');
      sub.className = 'row-sub';
      sub.textContent = subName;
      sub.title = candidate.url;
      info.appendChild(sub);
    }
    card.appendChild(info);

    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const downloadBtn = document.createElement('button');
    downloadBtn.className = 'btn-download row-btn-download';
    downloadBtn.textContent = '下载';
    downloadBtn.disabled = isDownloading;
    downloadBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      const latest = getState().candidates.find(item => item.id === candidate.id) || candidate;
      onDownloadOne(latest);
    });
    actions.appendChild(downloadBtn);
    card.appendChild(actions);

    card.addEventListener('click', () => toggleSelection(candidate.id));
    return card;
  }

  function createMediaCard(candidate, displayIndex, totalVisible) {
    const { selectedIds, pageTitle, isDownloading } = getState();
    const card = document.createElement('div');
    card.className = 'media-row video-row';
    if (selectedIds.has(candidate.id)) card.classList.add('is-selected');
    if (candidate.validationStatus === 'bad') card.classList.add('is-invalid');

    const topLine = document.createElement('div');
    topLine.className = 'row-top';
    topLine.appendChild(createRowCheckbox(candidate));

    const thumb = document.createElement('div');
    thumb.className = 'row-thumb row-thumb--video';

    if (candidate.poster && isValidHttpUrl(candidate.poster)) {
      const img = document.createElement('img');
      img.className = 'thumb-image';
      img.alt = '';
      img.src = candidate.poster;
      img.referrerPolicy = 'no-referrer';
      img.onerror = () => {
        img.remove();
        thumb.appendChild(createThumbFallback(false));
      };
      thumb.appendChild(img);
    } else {
      thumb.appendChild(createThumbFallback(false));
    }

    const play = document.createElement('div');
    play.className = 'play-overlay play-overlay--compact';
    play.innerHTML = '<span><svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></span>';
    thumb.appendChild(play);

    const duration = formatDuration(candidate.duration);
    const thumbLabel = duration || (totalVisible > 1 ? `#${displayIndex + 1}` : '');
    if (thumbLabel) {
      const badge = document.createElement('span');
      badge.className = 'thumb-badge';
      badge.textContent = thumbLabel;
      thumb.appendChild(badge);
    }
    topLine.appendChild(thumb);

    const info = document.createElement('div');
    info.className = 'row-info';

    const baseTitle = candidateTitle(candidate, pageTitle);
    const title = document.createElement('div');
    title.className = 'row-title';
    title.textContent = totalVisible > 1 ? `#${displayIndex + 1} · ${baseTitle}` : baseTitle;
    title.title = candidate.url;
    info.appendChild(title);

    const metaRow = document.createElement('div');
    metaRow.className = 'row-meta';

    const resolution = formatResolution(candidate);
    if (resolution) {
      const pill = document.createElement('span');
      pill.className = 'meta-pill';
      pill.textContent = resolution;
      metaRow.appendChild(pill);
    }

    if (duration) {
      const durPill = document.createElement('span');
      durPill.className = 'meta-pill';
      durPill.textContent = duration;
      metaRow.appendChild(durPill);
    }

    const statusPill = document.createElement('span');
    statusPill.className = `meta-pill ${candidate.validationStatus || 'pending'}`;
    statusPill.textContent = candidate.validationStatus === 'ok'
      ? '可用'
      : (candidate.validationStatus === 'bad' ? (candidate.validationMessage || '无效') : '待校验');
    metaRow.appendChild(statusPill);

    const timeText = formatTimestamp(candidate.lastSeenAt);
    if (timeText) {
      const timeEl = document.createElement('span');
      timeEl.className = 'row-time';
      timeEl.textContent = timeText;
      metaRow.appendChild(timeEl);
    }
    info.appendChild(metaRow);

    const sub = document.createElement('div');
    sub.className = 'row-sub';
    sub.textContent = candidate.isPageDirect
      ? (candidate.validationMessage || '页面直下')
      : (shortMediaName(candidate.url) || candidate.url);
    sub.title = candidate.url;
    info.appendChild(sub);

    topLine.appendChild(info);

    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const downloadBtn = document.createElement('button');
    downloadBtn.className = 'btn-download row-btn-download';
    downloadBtn.textContent = '下载';
    downloadBtn.disabled = isDownloading;
    downloadBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      const latest = getState().candidates.find(item => item.id === candidate.id) || candidate;
      setState({ selectedIds: new Set([latest.id]) });
      renderWorkspace();
      onDownloadOne(latest);
    });
    actions.appendChild(downloadBtn);
    topLine.appendChild(actions);

    card.appendChild(topLine);

    const qualities = Array.isArray(candidate.qualities) ? candidate.qualities : [];
    if (qualities.length > 0) {
      const qualityRow = document.createElement('div');
      qualityRow.className = 'quality-row quality-row--compact';

      const qualityLabelEl = document.createElement('label');
      qualityLabelEl.className = 'quality-label';
      qualityLabelEl.textContent = '清晰度';
      qualityRow.appendChild(qualityLabelEl);

      const select = document.createElement('select');
      select.className = 'quality-select quality-select--compact';
      select.disabled = isDownloading;
      qualities.forEach((item) => {
        const option = document.createElement('option');
        option.value = String(item.height);
        option.textContent = item.label || qualityLabel(item.height);
        if (Number(candidate.selectedHeight) === Number(item.height)) option.selected = true;
        select.appendChild(option);
      });
      select.addEventListener('click', (event) => event.stopPropagation());
      select.addEventListener('mousedown', (event) => event.stopPropagation());
      select.addEventListener('change', (event) => {
        event.stopPropagation();
        const selectedHeight = Number(select.value) || 0;
        const { candidates } = getState();
        const next = candidates.map((item) => {
          if (item.id !== candidate.id) return item;
          return {
            ...item,
            selectedHeight,
            height: selectedHeight || item.height || 0,
            validationMessage: selectedHeight
              ? `页面直下 · ${qualityLabel(selectedHeight)}`
              : (item.validationMessage || '页面直下'),
          };
        });
        setState({ candidates: next, selectedIds: new Set([candidate.id]) });
        renderWorkspace();
      });
      qualityRow.appendChild(select);
      card.appendChild(qualityRow);
    }

    card.addEventListener('click', () => toggleSelection(candidate.id));
    return card;
  }

  function toggleSelection(id) {
    const { selectedIds } = getState();
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setState({ selectedIds: next });
    renderWorkspace();
  }

  function renderWorkspace() {
    const state = getState();
    updateSiteHeader();
    updateFilterCounts();

    const hasMedia = state.candidates.length > 0;
    els.emptyState.classList.toggle('hidden', hasMedia);
    els.mediaWorkspace.classList.toggle('hidden', !hasMedia);

    if (!hasMedia) {
      updateDownloadAllButton();
      return;
    }

    els.tabVideos.classList.toggle('active', state.activeTab === 'videos');
    els.tabImages.classList.toggle('active', state.activeTab === 'images');
    els.tabVideos.setAttribute('aria-selected', state.activeTab === 'videos' ? 'true' : 'false');
    els.tabImages.setAttribute('aria-selected', state.activeTab === 'images' ? 'true' : 'false');
    els.filterPrimary.classList.toggle('active', state.activeFilter === 'primary');
    els.filterAll.classList.toggle('active', state.activeFilter === 'all');

    els.mediaList.innerHTML = '';
    els.mediaList.classList.remove('media-list--grid');
    const visible = getVisibleCandidates(state.candidates, state.activeTab, state.activeFilter);
    if (!visible.length) {
      els.imagesEmpty.textContent = state.activeTab === 'images'
        ? '当前页面正文暂未采集到图片资源'
        : '当前页面暂未采集到视频资源';
      els.imagesEmpty.classList.remove('hidden');
      els.mediaList.classList.add('hidden');
    } else {
      els.imagesEmpty.classList.add('hidden');
      els.mediaList.classList.remove('hidden');
      visible.forEach((candidate, idx) => {
        const card = candidate.mediaType === 'image'
          ? createImageCard(candidate, idx)
          : createMediaCard(candidate, idx, visible.length);
        els.mediaList.appendChild(card);
      });
    }

    syncSelectAllState();
    updateDownloadAllButton();
  }

  function showDirectPlatformState() {
    const { currentPageUrl } = getState();
    const platform = detectDirectPlatform(currentPageUrl);
    if (!platform) {
      els.directDownloadBtn.classList.add('hidden');
      return;
    }
    els.directDownloadBtn.classList.remove('hidden');
    els.emptyHint.textContent = `检测到 ${platform}，可直接下载当前页，或刷新扫描页面媒体。`;
    setStatus(`${platform} 直下`, 'success');
  }

  return {
    log,
    setStatus,
    updateProgress,
    updateDownloadAllButton,
    updateSiteHeader,
    renderWorkspace,
    showDirectPlatformState,
    toggleSelection,
  };
}
