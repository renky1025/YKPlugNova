import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mc = require('../content/main-content.js');
import {
  buildCandidates,
  buildImageCandidates,
  getTabCandidates,
  getVisibleCandidates,
  isPrimaryCandidate,
} from '../popup/candidates.js';
import {
  buildOutputName,
  candidateTitle,
  formatResolution,
  formatTimestamp,
  inferImageFormat,
  shortMediaName,
} from '../popup/utils.js';

// Minimal DOM mock for testing main-content heuristics without external dependencies.
class MockElement {
  constructor(tagName, opts = {}) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.id = opts.id || '';
    this.className = opts.className || '';
    this.attrs = { ...(opts.attrs || {}) };
    this.hidden = !!opts.hidden;
    this.children = [];
    this.parentElement = null;
    this.ownerDocument = null;
    this._rect = opts.rect || { left: 260, right: 1020, top: 0, bottom: 600, width: 760, height: 600 };
    this._style = opts.style || { display: 'block', visibility: 'visible', opacity: '1', position: 'static', backgroundImage: 'none' };
    this.naturalWidth = opts.naturalWidth ?? 0;
    this.naturalHeight = opts.naturalHeight ?? 0;
    this.complete = opts.complete ?? (this.naturalWidth > 0);
    this.src = opts.src || this.attrs.src || '';
    this.currentSrc = opts.currentSrc || this.src;
    this.textContent = opts.textContent || '';
  }

  appendChild(child) {
    child.parentElement = this;
    child.ownerDocument = this.ownerDocument;
    this.children.push(child);
    return child;
  }

  getAttribute(name) {
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name);
  }

  getBoundingClientRect() {
    return this._rect;
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  matches(selector) {
    return selector.split(',').map(s => s.trim()).some(sel => this._matchesSingle(sel));
  }

  _matchesSingle(sel) {
    if (!sel) return false;
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    if (sel.startsWith('.')) return this.className.split(/\s+/).includes(sel.slice(1));
    const attrEq = sel.match(/^([a-z0-9_-]*)\[([a-z0-9_-]+)="([^"]+)"\]$/i);
    if (attrEq) {
      const [, tag, attr, val] = attrEq;
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      return this.getAttribute(attr) === val;
    }
    const attrHas = sel.match(/^([a-z0-9_-]*)\[([a-z0-9_-]+)\]$/i);
    if (attrHas) {
      const [, tag, attr] = attrHas;
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      return this.hasAttribute(attr);
    }
    return this.tagName === sel.toUpperCase();
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function createMockEnv() {
  const body = new MockElement('body', { rect: { left: 0, right: 1440, top: 0, bottom: 2000, width: 1440, height: 2000 } });
  const doc = {
    body,
    location: { href: 'https://news.example.com/articles/42' },
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    querySelector: (sel) => body.querySelector(sel),
  };
  body.ownerDocument = doc;
  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    location: doc.location,
    getComputedStyle: (el) => el._style,
  };
  win.top = win;
  return { doc, win, body };
}

test('extractMainImages keeps article images and excludes sidebars, ads, recommendations, and icons', () => {
  const { doc, win, body } = createMockEnv();

  // Left ad sidebar
  const leftAd = body.appendChild(new MockElement('aside', {
    className: 'left-sidebar ad-wrap',
    rect: { left: 10, right: 210, top: 100, bottom: 700, width: 200, height: 600 },
  }));
  leftAd.appendChild(new MockElement('img', {
    src: 'https://cdn.example.com/ad-left.jpg',
    naturalWidth: 300,
    naturalHeight: 600,
    rect: { left: 10, right: 210, top: 120, bottom: 520, width: 200, height: 400 },
  }));

  // Main article
  const article = body.appendChild(new MockElement('article', {
    className: 'article-content',
    rect: { left: 260, right: 1020, top: 100, bottom: 1800, width: 760, height: 1700 },
  }));
  // Normal content image
  article.appendChild(new MockElement('img', {
    src: 'https://cdn.example.com/photo-1.jpg',
    attrs: { alt: 'Main Photo 1' },
    naturalWidth: 1200,
    naturalHeight: 800,
    rect: { left: 280, right: 1000, top: 200, bottom: 680, width: 720, height: 480 },
  }));
  // Lazy-loaded image with data-original
  article.appendChild(new MockElement('img', {
    src: 'https://cdn.example.com/placeholder.gif',
    attrs: { 'data-original': 'https://cdn.example.com/photo-2-hd.webp', alt: 'Main Photo 2' },
    naturalWidth: 1080,
    naturalHeight: 720,
    rect: { left: 280, right: 1000, top: 700, bottom: 1180, width: 720, height: 480 },
  }));
  // X/Twitter image should upgrade name=small to name=orig
  article.appendChild(new MockElement('img', {
    src: 'https://pbs.twimg.com/media/abc123?format=jpg&name=small',
    naturalWidth: 680,
    naturalHeight: 450,
    rect: { left: 280, right: 960, top: 1200, bottom: 1650, width: 680, height: 450 },
  }));
  // Tiny author avatar inside article -> excluded
  article.appendChild(new MockElement('img', {
    className: 'author-avatar',
    src: 'https://cdn.example.com/avatar/user1.png',
    naturalWidth: 48,
    naturalHeight: 48,
    rect: { left: 280, right: 328, top: 110, bottom: 158, width: 48, height: 48 },
  }));
  // Inline sponsored ad slot inside article -> excluded
  const inlineAd = article.appendChild(new MockElement('div', {
    className: 'adslot-inline',
    attrs: { 'data-ad-slot': '999' },
    rect: { left: 280, right: 1000, top: 1660, bottom: 1780, width: 720, height: 120 },
  }));
  inlineAd.appendChild(new MockElement('img', {
    src: 'https://cdn.example.com/sponsored-banner.jpg',
    naturalWidth: 728,
    naturalHeight: 120,
    rect: { left: 280, right: 1000, top: 1660, bottom: 1780, width: 720, height: 120 },
  }));

  // Right recommendation sidebar
  const rightRec = body.appendChild(new MockElement('div', {
    id: 'secondary',
    className: 'recommend-list',
    rect: { left: 1060, right: 1400, top: 100, bottom: 1200, width: 340, height: 1100 },
  }));
  rightRec.appendChild(new MockElement('img', {
    src: 'https://cdn.example.com/recommended-1.jpg',
    naturalWidth: 640,
    naturalHeight: 360,
    rect: { left: 1070, right: 1390, top: 120, bottom: 300, width: 320, height: 180 },
  }));

  const images = mc.extractMainImages(doc, win);
  const urls = images.map(i => i.url);

  assert.deepEqual(urls, [
    'https://cdn.example.com/photo-1.jpg',
    'https://cdn.example.com/photo-2-hd.webp',
    'https://pbs.twimg.com/media/abc123?format=jpg&name=orig',
  ]);
  assert.equal(images[0].alt, 'Main Photo 1');
  assert.equal(images[0].isPrimary, true);
});

test('isMainContentVideo keeps main player and rejects sidebar/ad videos', () => {
  const { doc, win, body } = createMockEnv();

  const main = body.appendChild(new MockElement('main', {
    rect: { left: 240, right: 1040, top: 80, bottom: 900, width: 800, height: 820 },
  }));
  const mainVideo = main.appendChild(new MockElement('video', {
    src: 'https://video.example.com/main.mp4',
    rect: { left: 260, right: 1020, top: 100, bottom: 520, width: 760, height: 420 },
  }));

  const adBox = main.appendChild(new MockElement('div', {
    className: 'ad-container',
    rect: { left: 260, right: 1020, top: 540, bottom: 840, width: 760, height: 300 },
  }));
  const adVideo = adBox.appendChild(new MockElement('video', {
    src: 'https://cdn.example.com/promo.mp4',
    rect: { left: 260, right: 620, top: 540, bottom: 740, width: 360, height: 200 },
  }));

  const rightSidebar = body.appendChild(new MockElement('div', {
    className: 'right-rail',
    rect: { left: 1080, right: 1400, top: 100, bottom: 800, width: 320, height: 700 },
  }));
  const recVideo = rightSidebar.appendChild(new MockElement('video', {
    src: 'https://video.example.com/rec.mp4',
    rect: { left: 1090, right: 1390, top: 120, bottom: 290, width: 300, height: 170 },
  }));

  const roots = mc.findMainContentRoots(doc, win);
  assert.equal(mc.isMainContentVideo(mainVideo, roots, win), true);
  assert.equal(mc.isMainContentVideo(adVideo, roots, win), false);
  assert.equal(mc.isMainContentVideo(recVideo, roots, win), false);
});

test('isAdOrTrackerUrl blocks known ad domains and paths while allowing normal CDNs', () => {
  assert.equal(mc.isAdOrTrackerUrl('https://googleads.g.doubleclick.net/pagead/video.mp4'), true);
  assert.equal(mc.isAdOrTrackerUrl('https://imasdk.googleapis.com/js/sdkloader/ima3.mp4'), true);
  assert.equal(mc.isAdOrTrackerUrl('https://cdn.example.com/vast/preroll.mp4'), true);
  assert.equal(mc.isAdOrTrackerUrl('https://v26-web.zjcdn.com/stream/12345'), false);
  assert.equal(mc.isAdOrTrackerUrl('https://cdn.example.com/uploads/article-header.jpg'), false);
});

test('popup image candidates, filtering, naming, and format inference work cleanly', () => {
  const images = buildImageCandidates([
    {
      url: 'https://pbs.twimg.com/media/xyz?format=webp&name=orig',
      width: 1600,
      height: 900,
      alt: 'Sunset View',
      inMainContent: true,
      isPrimary: true,
      loaded: true,
    },
    {
      url: 'https://cdn.example.com/small-thumb.png',
      width: 140,
      height: 120,
      alt: '',
      inMainContent: true,
      isPrimary: false,
      loaded: true,
    },
  ]);

  assert.equal(images.length, 2);
  assert.equal(images[0].mediaType, 'image');
  assert.equal(images[0].kind, 'image');
  assert.equal(images[0].format, 'WEBP');
  assert.equal(formatResolution(images[0]), '1600×900');
  assert.equal(inferImageFormat('https://cdn.example.com/pic.jpeg?v=1'), 'JPG');
  assert.equal(buildOutputName(images[0], 'My Travel Article', 'https://example.com/post'), 'My Travel Article - 01');

  const videos = buildCandidates(
    [{ url: 'https://cdn.example.com/main.m3u8', lastSeenAt: 100, inMainContent: true }],
    [{ src: 'https://cdn.example.com/main.m3u8', width: 1920, height: 1080, duration: 120, inMainContent: true }],
    '',
  );
  const all = [...videos, ...images];

  assert.equal(getTabCandidates(all, 'videos').length, 1);
  assert.equal(getTabCandidates(all, 'images').length, 2);
  assert.equal(getVisibleCandidates(all, 'images', 'primary').length, 1);
  assert.equal(getVisibleCandidates(all, 'images', 'all').length, 2);
  assert.equal(isPrimaryCandidate(videos[0]), true);

  // Generic alt="Image" on X should fall back to URL media name instead of repeating "Image"
  assert.equal(candidateTitle({ mediaType: 'image', alt: 'Image', url: 'https://pbs.twimg.com/media/G9xYz123?format=jpg&name=orig' }, 'X'), 'G9xYz123');
  assert.equal(shortMediaName('https://cdn.example.com/path/clip_02.m3u8?token=1'), 'clip_02.m3u8');
  assert.match(formatTimestamp(Date.now()), /^\d{2}:\d{2}:\d{2}$/);
});

test('extractMainImages handles X/Twitter opacity:0 tweetPhoto images and rejects sidebarColumn & profile_images', () => {
  const { doc, win, body } = createMockEnv();
  win.innerWidth = 1280;

  const main = body.appendChild(new MockElement('main', {
    attrs: { role: 'main' },
    rect: { left: 260, right: 1260, top: 0, bottom: 1600, width: 1000, height: 1600 },
  }));

  const primaryCol = main.appendChild(new MockElement('div', {
    attrs: { 'data-testid': 'primaryColumn' },
    rect: { left: 280, right: 880, top: 0, bottom: 1600, width: 600, height: 1600 },
  }));

  const tweet = primaryCol.appendChild(new MockElement('article', {
    attrs: { 'data-testid': 'tweet' },
    rect: { left: 280, right: 880, top: 60, bottom: 520, width: 600, height: 460 },
  }));

  // Author avatar (profile_images) should be excluded even if large
  tweet.appendChild(new MockElement('img', {
    src: 'https://pbs.twimg.com/profile_images/12345/avatar_400x400.jpg',
    naturalWidth: 400,
    naturalHeight: 400,
    rect: { left: 290, right: 330, top: 70, bottom: 110, width: 40, height: 40 },
  }));

  // Tweet photo carousel wrapped in <nav> inside <article> (real X multi-image carousel!)
  const carouselNav = tweet.appendChild(new MockElement('nav', {
    rect: { left: 300, right: 860, top: 140, bottom: 480, width: 560, height: 340 },
  }));
  const photoWrap = carouselNav.appendChild(new MockElement('div', {
    className: 'css-175oi2r r-ad9z0x r-1udh08x',
    attrs: { 'data-testid': 'tweetPhoto' },
    rect: { left: 300, right: 860, top: 140, bottom: 480, width: 560, height: 340 },
  }));
  photoWrap.appendChild(new MockElement('img', {
    src: 'https://pbs.twimg.com/media/TweetPic01?format=jpg&name=medium',
    attrs: { alt: 'Image' },
    style: { display: 'block', visibility: 'visible', opacity: '0', position: 'absolute', backgroundImage: 'none' },
    naturalWidth: 1200,
    naturalHeight: 675,
    rect: { left: 300, right: 860, top: 140, bottom: 480, width: 560, height: 340 },
  }));

  // Right sidebar column inside <main> must be excluded
  const sidebarCol = main.appendChild(new MockElement('div', {
    attrs: { 'data-testid': 'sidebarColumn' },
    rect: { left: 900, right: 1250, top: 0, bottom: 1200, width: 350, height: 1200 },
  }));
  sidebarCol.appendChild(new MockElement('img', {
    src: 'https://pbs.twimg.com/media/SidebarPromo99?format=jpg&name=small',
    naturalWidth: 600,
    naturalHeight: 400,
    rect: { left: 910, right: 1240, top: 200, bottom: 420, width: 330, height: 220 },
  }));

  const images = mc.extractMainImages(doc, win);
  assert.deepEqual(images.map(i => i.url), [
    'https://pbs.twimg.com/media/TweetPic01?format=jpg&name=orig',
  ]);
});
