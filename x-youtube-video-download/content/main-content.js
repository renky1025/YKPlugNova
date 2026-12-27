(function (root) {
  'use strict';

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

  // Match whole delimiter-separated tokens only so hashed classes like X's `r-ad9z0x` never false-match `ad`.
  const NOISE_ATTR_PATTERN = /(?:^|[\s_-])(ad|ads|adv|advert|advertisement|adbox|adunit|adslot|adsense|adcontainer|adwrapper|adsbygoogle|sponsor|sponsored|promo|promotion|commercial|sidebar|side-bar|sidecol|sidepanel|sider|left-side|right-side|left-bar|right-bar|right-rail|left-rail|recommend|recommended|recommendation|related|related-posts|related-videos|related-articles|hot-list|hot-rank|ranking|rank-list|guess-like|you-may-like|more-like|up-next|next-up|trending|popular|widget|floating-ad|float-ad|fixed-ad|sticky-ad|popup-ad|popover-ad|interstitial|site-footer|site-header|top-nav|navbar|breadcrumb|share-bar|social-share|comment-list|comments-section|comment-area|guanggao|tuijian|xiangguan|cebian|right-container|recommend-list|rec-list|ad-report)(?=$|[\s_-])/i;

  const NOISE_DATA_ATTRS = [
    'data-ad',
    'data-ad-slot',
    'data-ad-client',
    'data-ad-unit',
    'data-google-query-id',
    'data-advert',
    'data-sponsored',
  ];

  const NOISE_TESTIDS = new Set([
    'placementtracking',
    'sidebarcolumn',
    'trend',
    'usercell',
  ]);

  const NOISE_IDS = new Set([
    'secondary',
    'related',
    'sidebar',
    'right-sidebar',
    'left-sidebar',
    'comments',
    'footer',
  ]);

  const NOISE_TAG_NAMES = new Set([
    'ASIDE',
    'YTD-WATCH-NEXT-SECONDARY-RESULTS-RENDERER',
    'YTD-COMPACT-VIDEO-RENDERER',
    'YTD-REEL-SHELF-RENDERER',
    'YTD-AD-SLOT-RENDERER',
    'YTD-PROMOTED-SPARKLES-WEB-RENDERER',
    'YTD-IN-FEED-AD-LAYOUT-RENDERER',
  ]);

  const NOISE_ROLES = new Set([
    'complementary',
    'banner',
    'contentinfo',
  ]);

  const SPECIFIC_MAIN_SELECTORS = [
    '[data-testid="primaryColumn"]',
    '#primary',
    '.rich_media_content',
    '.Post-RichTextContainer',
    '.RichContent-inner',
    '.markdown-body',
    '.article-content',
    '.article-body',
    '.post-content',
    '.entry-content',
    '.detail-content',
    '.main-content',
    '#main-content',
    '.left-container',
    '.video-container-v1',
    '.manga-reader',
    '.comic-list',
    '.gallery-content',
  ];

  const GENERIC_MAIN_SELECTORS = [
    'main',
    '[role="main"]',
    'article',
    '[role="article"]',
  ];

  const DECORATIVE_URL_PATTERN = /(\.(svg|ico)(\?|$)|\/(emoji|emojis|twemoji|avatar|avatars|profile_images|favicon|icon|icons|sprite|sprites|spacer|blank|pixel|loading|spinner|placeholder|badge|badges)\b|1x1\.(gif|png))/i;
  const IMAGE_EXT_PATTERN = /\.(jpe?g|png|webp|gif|avif|bmp|heic)(\?|$)/i;
  const LAZY_SRC_ATTRS = [
    'data-original',
    'data-orig-src',
    'data-actualsrc',
    'data-src',
    'data-lazy-src',
    'data-lazyload',
    'data-url',
    'data-echo',
    'data-img',
    'data-image',
    'data-hi-res-src',
    'data-zoom-src',
    'data-large-file',
  ];

  function isValidHttpUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
      const u = new URL(url);
      return u.protocol === 'https:' || u.protocol === 'http:';
    } catch (e) {
      return false;
    }
  }

  function resolveHttpUrl(raw, baseUrl) {
    if (!raw || typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed || /^data:|^blob:|^javascript:/i.test(trimmed)) return '';
    try {
      const u = new URL(trimmed, baseUrl || (typeof location !== 'undefined' ? location.href : undefined));
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
      return u.href;
    } catch (e) {
      return '';
    }
  }

  function isAdOrTrackerUrl(url) {
    if (!isValidHttpUrl(url)) return false;
    try {
      const u = new URL(url);
      const host = u.hostname.toLowerCase();
      if (AD_DOMAIN_PATTERNS.some((re) => re.test(host))) return true;
      const pathAndQuery = `${u.pathname}${u.search}`;
      if (AD_URL_PATH_PATTERN.test(pathAndQuery)) return true;
    } catch (e) {}
    return false;
  }

  function getElementAttrText(el) {
    if (!el || typeof el.getAttribute !== 'function') return '';
    const className = typeof el.className === 'string'
      ? el.className
      : (el.className && typeof el.className.baseVal === 'string' ? el.className.baseVal : '');
    const id = el.id || '';
    const ariaLabel = el.getAttribute('aria-label') || '';
    return `${id} ${className} ${ariaLabel}`.trim();
  }

  function isElementHidden(el, win, options = {}) {
    if (!el || el.nodeType !== 1) return true;
    if (el.hidden) return true;
    if (!options.ignoreAriaHidden && el.getAttribute && el.getAttribute('aria-hidden') === 'true') return true;
    try {
      const view = win || (typeof window !== 'undefined' ? window : null);
      if (view && typeof view.getComputedStyle === 'function') {
        const style = view.getComputedStyle(el);
        if (style) {
          if (style.display === 'none' || style.visibility === 'hidden') {
            return true;
          }
          // X/Twitter (.css-9pa8cd) and lazy-load fade-ins render real <img> with opacity: 0.
          if (!options.ignoreOpacity && style.opacity === '0') {
            return true;
          }
        }
      }
    } catch (e) {}
    return false;
  }

  function getNoiseReason(el, options = {}) {
    if (!el || el.nodeType !== 1) return '';
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'BODY' || tag === 'HTML') return '';

    if (NOISE_TAG_NAMES.has(tag)) return `tag:${tag}`;

    // Top-level site header/footer/nav are noise, but inside <article> or wrapping tweet/article media
    // (e.g. X photo carousels use <nav>) they are part of the main content.
    const role = ((el.getAttribute && el.getAttribute('role')) || '').trim().toLowerCase();
    if (tag === 'HEADER' || tag === 'FOOTER' || tag === 'NAV' || role === 'navigation') {
      const insideArticle = typeof el.closest === 'function' && !!el.closest('article, [role="article"]');
      const wrapsMainMedia = typeof el.querySelector === 'function'
        && !!el.querySelector('article, [role="article"], [data-testid="tweetPhoto"]');
      if (!insideArticle && !wrapsMainMedia) {
        return tag === 'NAV' || role === 'navigation' ? 'tag:NAV' : `tag:${tag}`;
      }
    }

    if (NOISE_ROLES.has(role)) return `role:${role}`;

    const id = (el.id || '').trim().toLowerCase();
    if (id && NOISE_IDS.has(id)) return `id:${id}`;

    const testId = ((el.getAttribute && el.getAttribute('data-testid')) || '').trim().toLowerCase();
    if (testId && NOISE_TESTIDS.has(testId)) return `testid:${testId}`;

    if (el.getAttribute) {
      for (const attr of NOISE_DATA_ATTRS) {
        if (el.hasAttribute && el.hasAttribute(attr)) return `data:${attr}`;
      }
    }

    const attrText = getElementAttrText(el);
    if (attrText) {
      const match = attrText.match(NOISE_ATTR_PATTERN);
      if (match) return `attr:${match[1]}`;
    }

    // Floating / sticky narrow banners or side widgets (skip large full-bleed players/lightboxes).
    const win = options.win || (typeof window !== 'undefined' ? window : null);
    try {
      if (win && typeof win.getComputedStyle === 'function' && typeof el.getBoundingClientRect === 'function') {
        const style = win.getComputedStyle(el);
        if (style && (style.position === 'fixed' || style.position === 'sticky')) {
          const rect = el.getBoundingClientRect();
          const vw = win.innerWidth || 1280;
          const vh = win.innerHeight || 800;
          const coversMainViewport = rect.width >= vw * 0.55 && rect.height >= vh * 0.45;
          if (!coversMainViewport && rect.width > 0 && rect.height > 0) {
            // Narrow side floating ad or slim top/bottom banner
            if (rect.width <= 360 || rect.height <= 140) {
              return `sticky:${Math.round(rect.width)}x${Math.round(rect.height)}`;
            }
          }
        }
      }
    } catch (e) {}

    return '';
  }

  function isNoiseElement(el, options = {}) {
    return !!getNoiseReason(el, options);
  }

  function findNoiseAncestorReason(el, options = {}) {
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 18) {
      const reason = getNoiseReason(cur, options);
      if (reason) return reason;
      cur = cur.parentElement;
      depth += 1;
    }
    return '';
  }

  function hasNoiseAncestor(el, options = {}) {
    return !!findNoiseAncestorReason(el, options);
  }

  function isInSideColumn(rect, win) {
    if (!rect || !win) return false;
    const vw = win.innerWidth || 0;
    if (vw < 900 || rect.width <= 0) return false;
    const isNarrow = rect.width < vw * 0.34;
    if (!isNarrow) return false;
    const onFarLeft = rect.right <= vw * 0.28;
    const onFarRight = rect.left >= vw * 0.72;
    return onFarLeft || onFarRight;
  }

  function getRect(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') {
      return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
    }
    return el.getBoundingClientRect();
  }

  function collectRootCandidates(documentRef, windowRef, selectors) {
    const candidates = [];
    const seen = new Set();
    for (const selector of selectors) {
      let nodes = [];
      try {
        nodes = documentRef.querySelectorAll(selector);
      } catch (e) {
        continue;
      }
      for (const el of nodes) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (isElementHidden(el, windowRef)) continue;
        if (hasNoiseAncestor(el, { win: windowRef })) continue;
        const rect = getRect(el);
        const hasLayout = rect.width > 0 || rect.height > 0;
        if (hasLayout && (rect.width < 260 || rect.height < 100)) continue;
        if (hasLayout && isInSideColumn(rect, windowRef)) continue;
        candidates.push(el);
      }
    }
    if (!candidates.length) return [];
    const deduped = candidates.filter((el) => {
      return !candidates.some((other) => other !== el && other.contains(el));
    });
    return deduped.length > 0 ? deduped : candidates;
  }

  function findMainContentRoots(doc, win) {
    const documentRef = doc || (typeof document !== 'undefined' ? document : null);
    const windowRef = win || (typeof window !== 'undefined' ? window : null);
    if (!documentRef || !documentRef.body) return [];

    // Prefer specific main-content containers (e.g. X primaryColumn, article-content)
    // before falling back to broader generic <main> / <article>.
    const specific = collectRootCandidates(documentRef, windowRef, SPECIFIC_MAIN_SELECTORS);
    if (specific.length > 0) return specific;

    const generic = collectRootCandidates(documentRef, windowRef, GENERIC_MAIN_SELECTORS);
    if (generic.length > 0) return generic;

    // Heuristic fallback: pick the highest-scoring non-noise block container
    const vw = (windowRef && windowRef.innerWidth) || 1280;
    let bestEl = null;
    let bestScore = 0;

    const blocks = documentRef.querySelectorAll('section, div');
    for (const el of blocks) {
      if (el === documentRef.body) continue;
      if (isElementHidden(el, windowRef)) continue;
      if (hasNoiseAncestor(el, { win: windowRef })) continue;
      const rect = getRect(el);
      const hasLayout = rect.width > 0 || rect.height > 0;
      if (hasLayout && (rect.width < vw * 0.4 || rect.height < 200)) continue;
      if (hasLayout && isInSideColumn(rect, windowRef)) continue;

      const textLen = Math.min((el.textContent || '').trim().length, 6000);
      const mediaCount = el.querySelectorAll('img, video').length;
      if (textLen < 120 && mediaCount < 2) continue;

      const centerDist = hasLayout ? Math.abs((rect.left + rect.right) / 2 - vw / 2) / vw : 0;
      const score = textLen * 0.4 + mediaCount * 120 - centerDist * 300;
      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
      }
    }

    return bestEl ? [bestEl] : [documentRef.body];
  }

  function isInsideAnyRoot(el, roots) {
    if (!el || !roots || !roots.length) return false;
    return roots.some((rootEl) => rootEl && (rootEl === el || (typeof rootEl.contains === 'function' && rootEl.contains(el))));
  }

  function parseBestSrcsetUrl(srcset, baseUrl) {
    if (!srcset || typeof srcset !== 'string') return '';
    let bestUrl = '';
    let bestScore = -1;
    const entries = srcset.split(',');
    for (const rawEntry of entries) {
      const parts = rawEntry.trim().split(/\s+/).filter(Boolean);
      if (!parts.length) continue;
      const resolved = resolveHttpUrl(parts[0], baseUrl);
      if (!resolved) continue;
      const descriptor = parts[1] || '';
      let score = 1;
      if (/^\d+w$/i.test(descriptor)) {
        score = parseInt(descriptor, 10);
      } else if (/^\d+(\.\d+)?x$/i.test(descriptor)) {
        score = Math.round(parseFloat(descriptor) * 1000);
      }
      if (score > bestScore) {
        bestScore = score;
        bestUrl = resolved;
      }
    }
    return bestUrl;
  }

  function upgradeKnownImageUrl(url) {
    if (!isValidHttpUrl(url)) return url;
    try {
      const u = new URL(url);
      // X / Twitter media: upgrade thumbnail size to orig
      if (u.hostname === 'pbs.twimg.com' && u.pathname.startsWith('/media/')) {
        if (u.searchParams.has('name')) {
          u.searchParams.set('name', 'orig');
          return u.href;
        }
      }
    } catch (e) {}
    return url;
  }

  function pickBestImageUrl(img, baseUrl) {
    // 1. If wrapped in a direct link to a full-size image, prefer that link.
    const parentLink = typeof img.closest === 'function' ? img.closest('a[href]') : null;
    if (parentLink) {
      const href = resolveHttpUrl(parentLink.getAttribute('href'), baseUrl);
      if (href && IMAGE_EXT_PATTERN.test(href) && !isAdOrTrackerUrl(href)) {
        return upgradeKnownImageUrl(href);
      }
    }

    // 2. Lazy-load high-res attributes
    for (const attr of LAZY_SRC_ATTRS) {
      const val = img.getAttribute && img.getAttribute(attr);
      const resolved = resolveHttpUrl(val, baseUrl);
      if (resolved && !isAdOrTrackerUrl(resolved)) {
        return upgradeKnownImageUrl(resolved);
      }
    }

    // 3. <picture><source srcset>
    const picture = typeof img.closest === 'function' ? img.closest('picture') : null;
    if (picture) {
      const sources = picture.querySelectorAll('source[srcset]');
      for (const source of sources) {
        const best = parseBestSrcsetUrl(source.getAttribute('srcset'), baseUrl);
        if (best && !isAdOrTrackerUrl(best)) {
          return upgradeKnownImageUrl(best);
        }
      }
    }

    // 4. img srcset
    const srcsetUrl = parseBestSrcsetUrl(img.getAttribute && img.getAttribute('srcset'), baseUrl);
    if (srcsetUrl && !isAdOrTrackerUrl(srcsetUrl)) {
      return upgradeKnownImageUrl(srcsetUrl);
    }

    // 5. currentSrc or src
    const raw = img.currentSrc || (img.getAttribute && img.getAttribute('src')) || img.src || '';
    const resolved = resolveHttpUrl(raw, baseUrl);
    if (!resolved || isAdOrTrackerUrl(resolved)) return '';
    return upgradeKnownImageUrl(resolved);
  }

  function extractImageLabel(img) {
    const alt = ((img.getAttribute && img.getAttribute('alt')) || '').trim();
    if (alt && alt.length > 1) return alt.slice(0, 120);
    const title = ((img.getAttribute && img.getAttribute('title')) || '').trim();
    if (title && title.length > 1) return title.slice(0, 120);
    const figure = typeof img.closest === 'function' ? img.closest('figure') : null;
    if (figure) {
      const caption = figure.querySelector('figcaption');
      const text = (caption && caption.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) return text.slice(0, 120);
    }
    return '';
  }

  function looksLikeDecorativeImage(el, url, width, height) {
    if (DECORATIVE_URL_PATTERN.test(url)) return true;
    const attrs = getElementAttrText(el);
    if (/(?:^|[\s_-])(avatar|icon|logo|emoji|badge|favicon|spinner|loader|qrcode)(?=$|[\s_-])/i.test(attrs)) {
      // Allow large images even if a class contains a loose word, reject small ones.
      if (width < 320 && height < 320) return true;
    }
    if (width > 0 && height > 0) {
      // Tiny icons / tracking pixels
      if (width < 100 || height < 100) return true;
      if (width * height < 18000) return true;
      // Ultra-wide or ultra-tall ad strips / dividers
      const ratio = width / height;
      if ((ratio > 6 || ratio < 1 / 6) && Math.min(width, height) < 160) return true;
    }
    return false;
  }

  function isValidContentFrame(win) {
    const view = win || (typeof window !== 'undefined' ? window : null);
    if (!view) return true;
    try {
      if (view.top === view) return true;
    } catch (e) {}
    try {
      const href = view.location && view.location.href;
      if (href && isAdOrTrackerUrl(href)) return false;
      const w = view.innerWidth || 0;
      const h = view.innerHeight || 0;
      if ((w > 0 && w < 200) || (h > 0 && h < 150)) return false;
    } catch (e) {}
    return true;
  }

  function describeElement(el) {
    if (!el || el.nodeType !== 1) return 'none';
    const tag = (el.tagName || '').toLowerCase();
    const id = el.id ? `#${el.id}` : '';
    const testId = el.getAttribute && el.getAttribute('data-testid');
    if (testId) return `${tag}[data-testid="${testId}"]`;
    if (id) return `${tag}${id}`;
    return tag;
  }

  function extractMainImagesWithDebug(doc, win) {
    const documentRef = doc || (typeof document !== 'undefined' ? document : null);
    const windowRef = win || (typeof window !== 'undefined' ? window : null);
    const debug = {
      roots: [],
      totalImgs: 0,
      hidden: 0,
      noise: 0,
      noiseSample: '',
      smallRect: 0,
      noUrl: 0,
      decorative: 0,
      bgFound: 0,
      kept: 0,
    };
    if (!documentRef || !documentRef.body) return { images: [], debug };
    if (!isValidContentFrame(windowRef)) return { images: [], debug };

    const baseUrl = (documentRef.location && documentRef.location.href)
      || (windowRef && windowRef.location && windowRef.location.href)
      || '';

    const roots = findMainContentRoots(documentRef, windowRef);
    const scanRoots = roots.length > 0 ? roots : [documentRef.body];
    const isFallbackBody = scanRoots.length === 1 && scanRoots[0] === documentRef.body;
    debug.roots = scanRoots.map(describeElement);

    const results = [];
    const seenUrls = new Set();

    function maybeAddImage(el, url, width, height, alt, loaded, isBg = false) {
      if (!url || seenUrls.has(url)) return;
      if (isAdOrTrackerUrl(url)) {
        debug.decorative += 1;
        return;
      }
      if (looksLikeDecorativeImage(el, url, width, height)) {
        debug.decorative += 1;
        return;
      }

      seenUrls.add(url);
      if (isBg) debug.bgFound += 1;
      const area = width * height;
      const isPrimary = (width >= 200 && height >= 140) || area >= 40000 || (width === 0 && height === 0 && !isFallbackBody);
      results.push({
        url,
        thumbUrl: resolveHttpUrl(el.currentSrc || (el.getAttribute && el.getAttribute('src')) || '', baseUrl) || url,
        width,
        height,
        alt: alt || '',
        inMainContent: true,
        isPrimary,
        loaded: !!loaded,
        collectedAt: Date.now(),
      });
    }

    for (const rootEl of scanRoots) {
      const imgs = rootEl.querySelectorAll('img');
      debug.totalImgs += imgs.length;
      for (const img of imgs) {
        if (isElementHidden(img, windowRef, { ignoreOpacity: true, ignoreAriaHidden: true })) {
          debug.hidden += 1;
          continue;
        }
        const noiseReason = findNoiseAncestorReason(img, { win: windowRef });
        if (noiseReason) {
          debug.noise += 1;
          if (!debug.noiseSample) debug.noiseSample = noiseReason;
          continue;
        }

        const rect = getRect(img);
        const hasLayout = rect.width > 0 || rect.height > 0;
        if (isFallbackBody && hasLayout && isInSideColumn(rect, windowRef)) {
          debug.noise += 1;
          if (!debug.noiseSample) debug.noiseSample = 'side-column';
          continue;
        }
        if (hasLayout && (rect.width < 80 || rect.height < 80)) {
          debug.smallRect += 1;
          continue;
        }

        const width = img.naturalWidth || Math.round(rect.width) || parseInt(img.getAttribute('width') || '0', 10) || 0;
        const height = img.naturalHeight || Math.round(rect.height) || parseInt(img.getAttribute('height') || '0', 10) || 0;
        const url = pickBestImageUrl(img, baseUrl);
        if (!url) {
          debug.noUrl += 1;
          continue;
        }

        const loaded = !!(img.complete && img.naturalWidth > 0);
        maybeAddImage(img, url, width, height, extractImageLabel(img), loaded, false);
      }

      // Also check large content background-image elements inside main content
      if (windowRef && typeof windowRef.getComputedStyle === 'function') {
        const bgEls = rootEl.querySelectorAll('[style*="background-image"], [data-testid="tweetPhoto"] div, figure, [data-bg], [data-background-image]');
        for (const el of bgEls) {
          if (isElementHidden(el, windowRef, { ignoreAriaHidden: true })) continue;
          if (hasNoiseAncestor(el, { win: windowRef })) continue;
          const rect = getRect(el);
          if (rect.width < 120 || rect.height < 100) continue;
          if (isFallbackBody && isInSideColumn(rect, windowRef)) continue;

          let rawUrl = (el.getAttribute && (el.getAttribute('data-bg') || el.getAttribute('data-background-image'))) || '';
          if (!rawUrl) {
            const bg = windowRef.getComputedStyle(el).backgroundImage || '';
            const match = bg.match(/url\(["']?([^"')]+)["']?\)/i);
            if (match) rawUrl = match[1];
          }
          const resolved = resolveHttpUrl(rawUrl, baseUrl);
          if (!resolved) continue;
          maybeAddImage(el, upgradeKnownImageUrl(resolved), Math.round(rect.width), Math.round(rect.height), extractImageLabel(el), true, true);
        }
      }
    }

    debug.kept = results.length;
    return { images: results, debug };
  }

  function extractMainImages(doc, win) {
    return extractMainImagesWithDebug(doc, win).images;
  }

  function isMainContentVideo(video, roots, win) {
    if (!video || video.nodeType !== 1) return false;
    if (hasNoiseAncestor(video, { win })) return false;
    const rect = getRect(video);
    const hasLayout = rect.width > 0 || rect.height > 0;
    if (hasLayout && isInSideColumn(rect, win)) return false;
    if (hasLayout && (rect.width < 120 || rect.height < 70)) return false;
    if (roots && roots.length > 0 && roots[0] !== (video.ownerDocument && video.ownerDocument.body)) {
      if (!isInsideAnyRoot(video, roots)) {
        // Allow large primary video players even if they sit above <article> (e.g. player wrapper)
        if (!hasLayout || rect.width < 400 || rect.height < 220) return false;
      }
    }
    return true;
  }

  const api = {
    isValidHttpUrl,
    resolveHttpUrl,
    isAdOrTrackerUrl,
    isNoiseElement,
    hasNoiseAncestor,
    isInSideColumn,
    findMainContentRoots,
    isInsideAnyRoot,
    parseBestSrcsetUrl,
    upgradeKnownImageUrl,
    pickBestImageUrl,
    looksLikeDecorativeImage,
    isValidContentFrame,
    extractMainImages,
    extractMainImagesWithDebug,
    isMainContentVideo,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.__DownloadAppMainContent = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
