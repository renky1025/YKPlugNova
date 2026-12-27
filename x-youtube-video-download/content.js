(function() {
  'use strict';

  if (window.__DownloadAppContentLoaded) return;
  window.__DownloadAppContentLoaded = true;

  const MC = (typeof globalThis !== 'undefined' && globalThis.__DownloadAppMainContent) || null;
  let lastClickedEpisodeText = '';
  let lastClickedEpisodeAt = 0;
  let sendDebounceTimer = null;

  function looksLikeMedia(url) {
    return /\.(m3u8|mp4|mpd|m4s)(\?|$)/i.test(url);
  }

  function isAdUrl(url) {
    return !!(MC && typeof MC.isAdOrTrackerUrl === 'function' && MC.isAdOrTrackerUrl(url));
  }

  function isValidHttpUrl(url) {
    try {
      const u = new URL(url);
      return u.protocol === 'https:' || u.protocol === 'http:';
    } catch (e) {
      return false;
    }
  }

  function getPageTitle() {
    const og = document.querySelector('meta[property="og:title"]');
    if (og && og.content) return og.content.trim();
    const t = document.title.trim();
    return t || location.hostname;
  }

  // 从页面 DOM 中尝试找当前播放的是第几集
  function getCurrentEpisode() {
    if (lastClickedEpisodeText) return lastClickedEpisodeText;
    const selectors = [
      '.episode-item.active', '.episode-item.current', '.episode-item.on',
      '.playlist-item.active', '.playlist-item.current',
      '.item.active[data-episode]', '.item.current[data-episode]',
      '.active[data-episode-id]', '.current[data-episode-id]',
      '.num.active', '.num.current',
      '.list-item.active', '[class*="episode"][class*="active"]',
      '[class*="episode"][class*="current"]',
      '[aria-current="true"]', '[aria-selected="true"]',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) {
        const text = el.textContent.trim();
        if (text) return text;
        const ep = el.getAttribute('data-episode') || el.getAttribute('data-episode-id');
        if (ep) return `第${ep}集`;
      }
    }
    try {
      const u = new URL(location.href);
      for (const key of ['ep', 'episode', 'num', 'index']) {
        const v = u.searchParams.get(key);
        if (v && /^\d+$/.test(v)) return `第${v}集`;
      }
    } catch (e) {}
    return '';
  }

  function normalizeEpisodeText(text) {
    return (text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  function elementLooksLikeEpisodeButton(el) {
    if (!(el instanceof Element)) return false;
    const text = normalizeEpisodeText(el.textContent);
    if (!text || text.length > 40) return false;
    const attrs = [
      el.className,
      el.id,
      el.getAttribute('data-episode'),
      el.getAttribute('data-episode-id'),
      el.getAttribute('aria-label'),
      el.getAttribute('title'),
    ].join(' ').toLowerCase();
    if (/[集话期章]/.test(text)) return true;
    if (/episode|ep-|playlist|playitem|current|active|selected|tab|btn|num|juji|ju-.*/.test(attrs)) return true;
    return false;
  }

  function rememberClickedEpisode(event) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    for (const node of path) {
      if (!(node instanceof Element)) continue;
      const candidate = node.closest('button, a, li, span, div');
      if (!candidate || !elementLooksLikeEpisodeButton(candidate)) continue;
      const text = normalizeEpisodeText(candidate.textContent)
        || normalizeEpisodeText(candidate.getAttribute('data-episode'))
        || normalizeEpisodeText(candidate.getAttribute('aria-label'))
        || normalizeEpisodeText(candidate.getAttribute('title'));
      if (text) {
        lastClickedEpisodeText = text;
        lastClickedEpisodeAt = Date.now();
        send();
        return;
      }
    }
  }

  function getPageThumbnail() {
    const selectors = [
      'meta[property="og:image"]',
      'meta[name="og:image"]',
      'meta[name="twitter:image"]',
      'meta[property="twitter:image"]',
      'link[rel="image_src"]',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const value = ((el && (el.content || el.href)) || '').trim();
      if (value && isValidHttpUrl(value)) return value;
    }
    return '';
  }

  function getVideoMeta(mainRoots) {
    const metas = [];
    const pageThumb = getPageThumbnail();
    const videos = Array.from(document.querySelectorAll('video'));
    videos.forEach(video => {
      if (MC && typeof MC.isMainContentVideo === 'function' && !MC.isMainContentVideo(video, mainRoots, window)) {
        return;
      }
      const rect = video.getBoundingClientRect();
      const isVisible = rect.width > 100 && rect.height > 50;
      if (!isVisible && videos.length > 1) return;
      const src = video.currentSrc || video.src;
      if (src && (!isValidHttpUrl(src) || isAdUrl(src))) return;
      const poster = (video.getAttribute('poster') || '').trim();
      metas.push({
        src: src || '',
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        duration: isFinite(video.duration) ? Math.round(video.duration) : 0,
        poster: poster && isValidHttpUrl(poster) && !isAdUrl(poster) ? poster : pageThumb,
        inMainContent: true,
      });
    });
    return metas;
  }

  function extractVideoUrls(mainRoots) {
    const urls = new Set();
    const mainVideoUrls = new Set();

    document.querySelectorAll('video, audio').forEach(el => {
      if (MC && typeof MC.isMainContentVideo === 'function' && el.tagName === 'VIDEO' && !MC.isMainContentVideo(el, mainRoots, window)) {
        return;
      }
      if (MC && typeof MC.hasNoiseAncestor === 'function' && MC.hasNoiseAncestor(el, { win: window })) {
        return;
      }
      // currentSrc 是浏览器实际加载的媒体源。部分 CDN（如字节跳动 zjcdn）的
      // 视频 URL 无 .mp4/.m3u8 扩展名，不能用 looksLikeMedia 过滤，否则漏抓。
      const liveSrc = el.currentSrc;
      if (liveSrc && isValidHttpUrl(liveSrc) && !isAdUrl(liveSrc)) {
        urls.add(liveSrc);
        mainVideoUrls.add(liveSrc);
      }
      const src = el.src;
      if (src && src !== liveSrc && looksLikeMedia(src) && isValidHttpUrl(src) && !isAdUrl(src)) {
        urls.add(src);
        mainVideoUrls.add(src);
      }
      el.querySelectorAll('source').forEach(s => {
        if (s.src && looksLikeMedia(s.src) && isValidHttpUrl(s.src) && !isAdUrl(s.src)) {
          urls.add(s.src);
          mainVideoUrls.add(s.src);
        }
      });
    });

    const globals = ['s_video_plays','video_plays','player','videoPlayer','hlsUrl','m3u8Url','videoSrc','playList','videoList'];
    globals.forEach(name => {
      try {
        const val = window[name];
        if (!val) return;
        if (typeof val === 'string' && val.match(/^https?:\/\//) && looksLikeMedia(val) && isValidHttpUrl(val) && !isAdUrl(val)) {
          urls.add(val);
          mainVideoUrls.add(val);
        } else if (Array.isArray(val)) {
          val.forEach(item => {
            if (!item || typeof item !== 'object') return;
            ['play_data','url','src','file'].forEach(k => {
              if (item[k] && looksLikeMedia(item[k]) && isValidHttpUrl(item[k]) && !isAdUrl(item[k])) {
                urls.add(item[k]);
                mainVideoUrls.add(item[k]);
              }
            });
          });
        } else if (typeof val === 'object') {
          ['play_data','url','src','file'].forEach(k => {
            if (val[k] && looksLikeMedia(val[k]) && isValidHttpUrl(val[k]) && !isAdUrl(val[k])) {
              urls.add(val[k]);
              mainVideoUrls.add(val[k]);
            }
          });
        }
      } catch(e) {}
    });

    try {
      performance.getEntriesByType('resource').forEach(r => {
        if (r.name && looksLikeMedia(r.name) && isValidHttpUrl(r.name) && !isAdUrl(r.name)) urls.add(r.name);
      });
    } catch(e) {}

    try {
      document.querySelectorAll('script:not([src])').forEach(script => {
        if (MC && typeof MC.hasNoiseAncestor === 'function' && MC.hasNoiseAncestor(script, { win: window })) return;
        const text = script.textContent || '';
        const matches = text.match(/https?:\/\/[^\s"'<>]+\.(m3u8|mp4|mpd)/gi);
        if (matches) matches.forEach(u => { if (isValidHttpUrl(u) && !isAdUrl(u)) urls.add(u); });
      });
    } catch(e) {}

    return {
      urls: Array.from(urls),
      mainVideoUrls: Array.from(mainVideoUrls),
    };
  }

  // ---- Apple CMS / MacCMS 支持 ----
  // 苹果CMS 站点把播放参数放在 window.player_xxxx 全局变量里（如 player_aaaa）：
  //   var player_aaaa={"flag":"play","encrypt":0,"url":"https://.../index.m3u8", ...}  直链
  //   var player_aaaa={"encrypt":0,"url":"293e74b82798cbb5652daf99dd4f4c37", ...}        MD5 哈希
  // 其中个别播放源（如 ucyunbo）只给 32 位 MD5，真实地址需调 videoparse.html 同款解析接口。
  const APPLE_CMS_PARSE_API = 'https://v.70066.cc/video/v/';

  function base64Decode(str) {
    // content script 运行在隔离环境，页面自带的 base64decode 函数不可见，这里做最小实现
    try {
      const bin = atob(str);
      let out = '';
      for (let i = 0; i < bin.length; i++) out += String.fromCharCode(bin.charCodeAt(i) & 0xff);
      return out;
    } catch (e) { return ''; }
  }

  function looksLikeHash(url) {
    return /^[0-9a-f]{32}$/i.test(url);
  }

  // encrypt: 0=明文, 1=unescape, 2=base64
  function decodeAppleCmsUrl(raw, encrypt) {
    if (!raw) return '';
    let url = raw;
    if (encrypt === '1') {
      try { url = decodeURIComponent(url); } catch (e) {}
    } else if (encrypt === '2') {
      const decoded = base64Decode(url);
      if (decoded) url = decoded;
    }
    return url;
  }

  // 扫描 window 上所有 player_* 变量，返回直链和待解析的 MD5 哈希
  function extractAppleCmsUrls() {
    const found = { urls: [], hashes: [] };
    try {
      for (const key of Object.keys(window)) {
        if (!/^player_[a-z0-9]+$/i.test(key)) continue;
        const p = window[key];
        if (!p || typeof p !== 'object') continue;
        const rawUrl = p.url;
        if (typeof rawUrl !== 'string' || !rawUrl) continue;
        const url = decodeAppleCmsUrl(rawUrl, String(p.encrypt));
        if (looksLikeHash(url)) {
          found.hashes.push(url);
        } else if (isValidHttpUrl(url)) {
          found.urls.push(url);
        }
      }
    } catch (e) {}
    return found;
  }

  const resolvedHashes = new Set();

  // 调 videoparse.html 同款接口把 MD5 换成真实媒体地址（接口允许 CORS）
  async function resolveAppleCmsHashes(hashes) {
    for (const hash of hashes) {
      try {
        const resp = await fetch(APPLE_CMS_PARSE_API + encodeURIComponent(hash), {
          method: 'GET',
          headers: { 'Accept': 'application/json' },
          cache: 'no-store',
        });
        if (!resp.ok) continue;
        const json = await resp.json();
        if (json && json.code === 200 && typeof json.url === 'string' && json.url.trim()) {
          const finalUrl = new URL(json.url.trim(), APPLE_CMS_PARSE_API).href;
          if (isValidHttpUrl(finalUrl)) {
            resolvedHashes.add(hash);
            const data = collect();
            const urls = Array.from(new Set([...(data.urls || []), finalUrl]));
            chrome.runtime.sendMessage({ type: 'page_media', ...data, urls }).catch(() => {});
          }
        }
      } catch (e) {}
    }
  }

  function isTopFrame() {
    try { return window.top === window; } catch (e) { return false; }
  }

  function collect() {
    const top = isTopFrame();
    if (MC && typeof MC.isValidContentFrame === 'function' && !MC.isValidContentFrame(window)) {
      return {
        pageUrl: location.href,
        pageTitle: '',
        currentEpisode: '',
        currentEpisodeUpdatedAt: 0,
        collectedAt: Date.now(),
        pageThumbnail: '',
        videoMetas: [],
        urls: [],
        mainVideoUrls: [],
        images: [],
        isTopFrame: top,
      };
    }

    const mainRoots = MC && typeof MC.findMainContentRoots === 'function'
      ? MC.findMainContentRoots(document, window)
      : [];
    const videoResult = extractVideoUrls(mainRoots);
    const shouldScanImages = top || (window.innerWidth >= 400 && window.innerHeight >= 300);
    let images = [];
    let imageDebug = null;
    if (shouldScanImages && MC) {
      if (typeof MC.extractMainImagesWithDebug === 'function') {
        const scanned = MC.extractMainImagesWithDebug(document, window);
        images = scanned.images;
        imageDebug = scanned.debug;
      } else if (typeof MC.extractMainImages === 'function') {
        images = MC.extractMainImages(document, window);
      }
    }

    return {
      pageUrl: location.href,
      // iframe titles (e.g. "Cross Origin Local Storage") must not overwrite the real page title.
      pageTitle: top ? getPageTitle() : '',
      currentEpisode: top ? getCurrentEpisode() : '',
      currentEpisodeUpdatedAt: top ? lastClickedEpisodeAt : 0,
      collectedAt: Date.now(),
      pageThumbnail: top ? getPageThumbnail() : '',
      videoMetas: getVideoMeta(mainRoots),
      urls: videoResult.urls,
      mainVideoUrls: videoResult.mainVideoUrls,
      images,
      imageDebug,
      hasImageScanner: !!(MC && typeof MC.extractMainImages === 'function'),
      isTopFrame: top,
    };
  }

  function send() {
    const data = collect();
    const cms = extractAppleCmsUrls();
    const urls = Array.from(new Set([...(data.urls || []), ...cms.urls]));
    const mainVideoUrls = Array.from(new Set([...(data.mainVideoUrls || []), ...cms.urls]));
    if (urls.length > 0 || (data.images && data.images.length > 0)) {
      chrome.runtime.sendMessage({ type: 'page_media', ...data, urls, mainVideoUrls }).catch(() => {});
    }
    // 异步解析 MD5 哈希（每个哈希只解析一次，避免 MutationObserver 反复触发）
    const pending = cms.hashes.filter(h => !resolvedHashes.has(h));
    if (pending.length > 0) resolveAppleCmsHashes(pending);
  }

  function scheduleSend() {
    if (sendDebounceTimer) clearTimeout(sendDebounceTimer);
    sendDebounceTimer = setTimeout(() => {
      sendDebounceTimer = null;
      send();
    }, 350);
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'rescan') {
      const data = collect();
      sendResponse(data);
      if (data.urls.length > 0 || (data.images && data.images.length > 0)) {
        chrome.runtime.sendMessage({ type: 'page_media', ...data }).catch(() => {});
      }
    }
    return true;
  });

  send();
  setTimeout(send, 1500);
  setTimeout(send, 4000);
  document.addEventListener('click', rememberClickedEpisode, true);

  if (document.body) {
    const observer = new MutationObserver(() => scheduleSend());
    observer.observe(document.body, { childList: true, subtree: true });
  }
})();
