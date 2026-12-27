import {
  deriveNameFromUrl,
  derivePlatformName,
  extractNameFromPlaylistText,
  inferImageFormat,
  isDirectPlatformPage,
  isLikelyPlaylistUrl,
  isValidHttpUrl,
} from './utils.js';

export async function validateCandidateUrl(candidate) {
  try {
    const isPlaylistUrl = isLikelyPlaylistUrl(candidate.url);
    const res = await chrome.runtime.sendMessage({
      type: 'validate_url',
      url: candidate.url,
      isPlaylist: isPlaylistUrl,
    });

    if (!res || !res.success) {
      return {
        ...candidate,
        validationStatus: 'bad',
        validationMessage: res?.error || '校验请求失败',
        inferredTitle: deriveNameFromUrl(candidate.url),
      };
    }

    if (isPlaylistUrl) {
      const text = res.text || '';
      const isPlaylist = res.ok && /#EXTM3U|#EXTINF|#EXT-X-STREAM-INF/.test(text);
      return {
        ...candidate,
        validationStatus: isPlaylist ? 'ok' : 'bad',
        validationMessage: isPlaylist ? 'M3U8 有效' : `返回内容不是 M3U8 (${res.status})`,
        inferredTitle: extractNameFromPlaylistText(text) || deriveNameFromUrl(candidate.url),
      };
    }

    return {
      ...candidate,
      validationStatus: res.ok ? 'ok' : 'bad',
      validationMessage: res.ok ? '地址可访问' : `HTTP ${res.status}`,
      inferredTitle: deriveNameFromUrl(candidate.url),
    };
  } catch (error) {
    return {
      ...candidate,
      validationStatus: 'bad',
      validationMessage: error.message || '校验失败',
      inferredTitle: deriveNameFromUrl(candidate.url),
    };
  }
}

export async function enrichCandidates(rawCandidates, token, scanToken) {
  const enriched = await Promise.all(rawCandidates.map(candidate => validateCandidateUrl(candidate)));
  if (token !== scanToken) return [];
  return enriched.sort((a, b) => {
    const aScore = a.validationStatus === 'ok' ? 1 : 0;
    const bScore = b.validationStatus === 'ok' ? 1 : 0;
    if (bScore !== aScore) return bScore - aScore;
    return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
  });
}

export function buildCandidates(mediaItems, videoMetas, pageThumbnail, onInvalidUrl) {
  const seen = new Set();
  const list = [];
  for (const item of mediaItems) {
    const url = item.url;
    if (seen.has(url)) continue;
    if (!isValidHttpUrl(url)) {
      if (onInvalidUrl) onInvalidUrl(url);
      continue;
    }
    seen.add(url);
    let meta = videoMetas.find(m => m.src && (url.includes(m.src) || m.src.includes(url)));
    if (!meta) meta = {};
    list.push({
      id: url,
      url,
      mediaType: 'video',
      videoIndex: list.length + 1,
      width: meta.width || 0,
      height: meta.height || 0,
      duration: meta.duration || 0,
      poster: meta.poster || pageThumbnail || '',
      episodeText: item.episodeText || '',
      lastSeenAt: item.lastSeenAt || Date.now(),
      inMainContent: !!(item.inMainContent || meta.inMainContent),
      inferredTitle: '',
      validationStatus: 'pending',
      validationMessage: '待校验',
    });
  }
  return list;
}

export function buildImageCandidates(rawImages, onInvalidUrl) {
  const seen = new Set();
  const list = [];
  for (const img of (rawImages || [])) {
    const url = img?.url;
    if (!url || seen.has(url)) continue;
    if (!isValidHttpUrl(url)) {
      if (onInvalidUrl) onInvalidUrl(url);
      continue;
    }
    seen.add(url);
    const width = Number(img.width) || 0;
    const height = Number(img.height) || 0;
    const isPrimary = typeof img.isPrimary === 'boolean'
      ? img.isPrimary
      : ((width >= 200 && height >= 140) || width * height >= 40000);
    list.push({
      id: `img:${url}`,
      url,
      thumbUrl: isValidHttpUrl(img.thumbUrl) ? img.thumbUrl : url,
      mediaType: 'image',
      kind: 'image',
      width,
      height,
      alt: (img.alt || '').trim(),
      format: inferImageFormat(url),
      imageIndex: list.length + 1,
      lastSeenAt: img.collectedAt || Date.now(),
      inMainContent: img.inMainContent !== false,
      isPrimary,
      validationStatus: 'ok',
      validationMessage: img.loaded ? '已加载' : '正文图片',
    });
  }
  return list;
}

export function isPrimaryCandidate(candidate) {
  if (candidate.mediaType === 'image' || candidate.kind === 'image') {
    return !!candidate.isPrimary;
  }
  if (candidate.kind === 'direct_download' || candidate.isPageDirect) return true;
  if (candidate.inMainContent) return true;
  return candidate.validationStatus === 'ok'
    && (!!(candidate.width && candidate.height) || !!candidate.duration);
}

/**
 * On YouTube/X/Bilibili, many distinct CDN fragment URLs map to one logical video.
 * Collapse them into a single page-URL direct_download card so the UI matches reality.
 */
export function collapsePlatformCandidates(candidates, pageUrl, pageTitle, pageThumbnail) {
  if (!isDirectPlatformPage(pageUrl)) return candidates;

  const bestMeta = (candidates || []).reduce((best, item) => {
    if (!best) return item;
    const bestScore = (best.width || 0) * (best.height || 0) + (best.duration || 0);
    const itemScore = (item.width || 0) * (item.height || 0) + (item.duration || 0);
    if (itemScore > bestScore) return item;
    if (itemScore === bestScore && (item.lastSeenAt || 0) > (best.lastSeenAt || 0)) return item;
    return best;
  }, null);

  const fragmentCount = (candidates || []).length;
  return [{
    id: `page-direct:${pageUrl}`,
    url: pageUrl,
    mediaType: 'video',
    kind: 'direct_download',
    isPageDirect: true,
    inMainContent: true,
    width: bestMeta?.width || 0,
    height: bestMeta?.height || 0,
    duration: bestMeta?.duration || 0,
    poster: bestMeta?.poster || pageThumbnail || '',
    episodeText: bestMeta?.episodeText || '',
    lastSeenAt: Date.now(),
    inferredTitle: pageTitle ? '' : (derivePlatformName(pageUrl) || bestMeta?.inferredTitle || ''),
    validationStatus: 'ok',
    validationMessage: fragmentCount > 1
      ? `页面直下（已折叠 ${fragmentCount} 个分片地址）`
      : '页面直下',
    collapsedFrom: fragmentCount,
  }];
}

export function getTabCandidates(candidates, activeTab) {
  const targetType = activeTab === 'images' ? 'image' : 'video';
  return (candidates || []).filter(c => (c.mediaType || 'video') === targetType);
}

export function getVisibleCandidates(candidates, activeTab, activeFilter) {
  const tabItems = getTabCandidates(candidates, activeTab);
  if (activeFilter === 'all') return tabItems;
  const primary = tabItems.filter(isPrimaryCandidate);
  return primary.length > 0 ? primary : tabItems;
}
