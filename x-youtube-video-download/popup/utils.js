export function isValidHttpUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch (e) {
    return false;
  }
}

export function sendMessageWithTimeout(msg, timeoutMs = 30000) {
  return Promise.race([
    chrome.runtime.sendMessage(msg),
    new Promise((_, reject) => setTimeout(() => reject(new Error('请求超时')), timeoutMs)),
  ]);
}

export function detectDirectPlatform(url) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    const map = {
      'youtube.com': 'YouTube',
      'youtu.be': 'YouTube',
      'twitter.com': 'Twitter/X',
      'x.com': 'Twitter/X',
      'bilibili.com': 'Bilibili',
      'b23.tv': 'Bilibili',
    };
    for (const [d, l] of Object.entries(map)) {
      if (host === d || host.endsWith('.' + d)) return l;
    }
  } catch (e) {}
  if (/\.(m3u8|mpd)(\?|$)/i.test(url)) return 'HLS/DASH 直链';
  return null;
}

export function getHostLabel(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch (e) {
    return 'DownloadApp';
  }
}

export function isLikelyPlaylistUrl(url) {
  return /\.(m3u8|mpd)(\?|$)/i.test(url);
}

export function isMeaninglessTitle(title) {
  const normalized = (title || '').trim().toLowerCase();
  if (!normalized) return true;
  const boringTitles = new Set([
    'new message!',
    'new message',
    'message',
    'messages',
    'home',
    'index',
    'video',
    'play',
    '播放',
    '在线播放',
    'cross origin local storage',
    'image',
    'img',
    'photo',
    'picture',
    'pic',
    '图片',
    '照片',
    '图像',
  ]);
  return boringTitles.has(normalized) || normalized.length <= 2;
}

function prettifySlug(value) {
  return (value || '')
    .replace(/\.(m3u8|mp4|mpd|m4s|jpe?g|png|webp|gif|avif|bmp)$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function inferImageFormat(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    const fmt = (u.searchParams.get('format') || u.searchParams.get('wx_fmt') || '').toLowerCase();
    if (/^(jpg|jpeg|png|webp|gif|avif|bmp)$/.test(fmt)) {
      return fmt === 'jpeg' ? 'JPG' : fmt.toUpperCase();
    }
    const match = u.pathname.match(/\.(jpe?g|png|webp|gif|avif|bmp)$/i);
    if (match) {
      const ext = match[1].toLowerCase();
      return ext === 'jpeg' ? 'JPG' : ext.toUpperCase();
    }
  } catch (e) {}
  return '';
}

export function deriveNameFromUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    const parts = pathname.split('/').filter(Boolean).reverse();
    for (const rawPart of parts) {
      const part = prettifySlug(rawPart);
      if (!part) continue;
      if (/^(index|video|play|playlist|master|status|watch|embed|reel|shorts|live|post|p)$/i.test(part)) continue;
      if (/^[0-9a-f]{8,}$/i.test(part) && /[a-f]/i.test(part)) continue;
      return part;
    }
  } catch (e) {}
  return '';
}

export function derivePlatformName(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const parts = u.pathname.split('/').filter(Boolean);

    if (host === 'x.com' || host === 'twitter.com') {
      const username = parts[0] || '';
      const tweetId = parts[2] || '';
      if (username && tweetId) return `X ${username} ${tweetId}`;
      if (tweetId) return `X ${tweetId}`;
      if (username) return `X ${username}`;
      return 'X video';
    }

    if (host === 'youtube.com' || host === 'youtu.be') {
      const videoId = u.searchParams.get('v') || parts[parts.length - 1] || '';
      if (videoId) return `YouTube ${videoId}`;
      return 'YouTube video';
    }

    if (host === 'bilibili.com' || host === 'b23.tv') {
      const bvid = parts.find(p => /^[Bb][Vv]/.test(p)) || parts[parts.length - 1] || '';
      if (bvid) return `Bilibili ${bvid}`;
      return 'Bilibili video';
    }
  } catch (e) {}
  return '';
}

export function extractNameFromPlaylistText(text) {
  const lines = (text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (line.startsWith('#EXTINF:') && line.includes(',')) {
      const title = prettifySlug(line.split(',', 2)[1]);
      if (title && !isMeaninglessTitle(title)) return title;
    }
    if (line.startsWith('#EXT-X-MEDIA:') && /NAME="/i.test(line)) {
      const match = line.match(/NAME="([^"]+)"/i);
      const title = prettifySlug(match?.[1] || '');
      if (title && !isMeaninglessTitle(title)) return title;
    }
  }
  return '';
}

export function formatDuration(seconds) {
  if (!seconds || seconds <= 0) return '';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatTimestamp(ts) {
  if (!ts || !Number.isFinite(Number(ts))) return '';
  try {
    return new Date(Number(ts)).toLocaleTimeString('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch (e) {
    return '';
  }
}

export function shortMediaName(url) {
  try {
    const u = new URL(url);
    const segs = u.pathname.split('/').filter(Boolean);
    const last = segs[segs.length - 1] || '';
    if (last && last.length <= 42) return decodeURIComponent(last);
    if (last) return decodeURIComponent(last).slice(0, 38) + '…';
    return u.hostname.replace(/^www\./, '');
  } catch (e) {
    return '';
  }
}

export function formatResolution(candidate) {
  if (candidate.width && candidate.height) {
    if (candidate.mediaType === 'image' || candidate.kind === 'image') {
      return `${candidate.width}×${candidate.height}`;
    }
    if (candidate.height >= 2160) return '4K';
    if (candidate.height >= 1440) return '1440p';
    if (candidate.height >= 1080) return '1080p';
    if (candidate.height >= 720) return '720p';
    if (candidate.height >= 480) return '480p';
    return `${candidate.width}x${candidate.height}`;
  }
  return '';
}

function sanitizeFileNamePart(value) {
  return (value || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}\u{E0020}-\u{E007F}]/gu, '')
    .replace(/[\u201C\u201D\u2018\u2019\u300C\u300D\u300E\u300F\uFF02\uFF07"]/g, ' ')
    .replace(/[<>:\/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/[#@]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateToByteLength(str, maxBytes) {
  if (new TextEncoder().encode(str).length <= maxBytes) return str;
  let truncated = str;
  while (new TextEncoder().encode(truncated).length > maxBytes) {
    truncated = truncated.slice(0, -1);
  }
  return truncated.trim();
}

export function buildOutputName(candidate, pageTitle, currentPageUrl) {
  const MAX_FILENAME_CHARS = 120;
  const MAX_FILENAME_BYTES = 200;
  const isImage = candidate?.mediaType === 'image' || candidate?.kind === 'image';
  const parts = [];
  let titleSource;
  if (isImage) {
    if (!isMeaninglessTitle(pageTitle)) {
      titleSource = pageTitle;
    } else if (candidate?.alt && !isMeaninglessTitle(candidate.alt)) {
      titleSource = candidate.alt;
    } else {
      titleSource = deriveNameFromUrl(candidate?.url || '') || 'image';
    }
  } else if (!isMeaninglessTitle(pageTitle)) {
    titleSource = pageTitle;
  } else {
    titleSource = candidate?.inferredTitle
      || derivePlatformName(candidate?.url || currentPageUrl)
      || deriveNameFromUrl(candidate?.url || '');
  }
  let title = sanitizeFileNamePart(titleSource);
  const episode = sanitizeFileNamePart(candidate?.episodeText || '');

  if (title.length > MAX_FILENAME_CHARS) {
    title = title.substring(0, MAX_FILENAME_CHARS).trim();
    const lastSpace = title.lastIndexOf(' ', MAX_FILENAME_CHARS);
    if (lastSpace > MAX_FILENAME_CHARS * 0.5) {
      title = title.substring(0, lastSpace).trim();
    }
  }

  if (title) parts.push(title);
  if (isImage && candidate?.imageIndex) {
    parts.push(String(candidate.imageIndex).padStart(2, '0'));
  } else if (episode && episode !== title) {
    parts.push(episode);
  }
  let result = parts.join(' - ') || (isImage ? 'image' : 'video');
  result = truncateToByteLength(result, MAX_FILENAME_BYTES);
  return result.replace(/[.\s]+$/, '') || (isImage ? 'image' : 'video');
}

export function candidateTitle(candidate, pageTitle) {
  if (candidate.mediaType === 'image' || candidate.kind === 'image') {
    if (candidate.alt && !isMeaninglessTitle(candidate.alt)) return candidate.alt;
    const fromUrl = deriveNameFromUrl(candidate.url) || shortMediaName(candidate.url);
    if (fromUrl) return fromUrl;
    return candidate.imageIndex ? `正文图片 #${candidate.imageIndex}` : '正文图片';
  }
  if (candidate.episodeText) return candidate.episodeText;
  if (candidate.inferredTitle && !isMeaninglessTitle(candidate.inferredTitle)) return candidate.inferredTitle;
  if (!isMeaninglessTitle(pageTitle)) return pageTitle;
  return derivePlatformName(candidate.url) || deriveNameFromUrl(candidate.url) || shortMediaName(candidate.url) || '未命名视频';
}

function getNormalizedHost(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch (e) {
    return '';
  }
}

function hostMatches(host, domains) {
  return domains.some(domain => host === domain || host.endsWith('.' + domain));
}

export function isBilibiliPage(url) {
  return hostMatches(getNormalizedHost(url), ['bilibili.com', 'b23.tv']);
}

export function isYouTubePage(url) {
  return hostMatches(getNormalizedHost(url), ['youtube.com', 'youtu.be', 'm.youtube.com']);
}

export function isXPage(url) {
  return hostMatches(getNormalizedHost(url), ['x.com', 'twitter.com', 'mobile.twitter.com']);
}

/** Platforms that should download via page URL + yt-dlp, not sniffed CDN fragments. */
export function isDirectPlatformPage(url) {
  return isYouTubePage(url) || isXPage(url) || isBilibiliPage(url);
}

export function qualityLabel(height) {
  const h = Number(height) || 0;
  if (h >= 2160) return '2160p (4K)';
  if (h >= 1440) return '1440p';
  if (h >= 1080) return '1080p';
  if (h >= 720) return '720p';
  if (h >= 480) return '480p';
  if (h >= 360) return '360p';
  if (h > 0) return `${h}p`;
  return '最佳';
}

export async function fetchYoutubeQualities(pageUrl, { useProxy = true, headers = {} } = {}) {
  const res = await sendMessageWithTimeout({
    type: 'list_formats',
    page_url: pageUrl,
    use_proxy: useProxy,
    headers,
  }, 60000);
  if (!res?.success) {
    throw new Error(res?.error || '获取清晰度失败');
  }
  const qualities = Array.isArray(res.qualities) ? res.qualities : [];
  return {
    title: res.title || '',
    id: res.id || '',
    bestHeight: res.bestHeight || (qualities[0]?.height || 0),
    qualities,
  };
}
