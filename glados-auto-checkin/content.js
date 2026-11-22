/**
 * Glados Auto Check-in — page-side adapter.
 *
 * Scope: main-frame Checkin button discovery and page state reading only.
 * The Turnstile widget lives in a closed shadow root and is unreachable from
 * here; background.js locates it through the CDP DOM domain instead.
 */
(() => {
  'use strict';
  if (window.__gcContentReady) return;
  window.__gcContentReady = true;

  const CHECKIN_URL = /^https:\/\/glados\.network\/console\/checkin\b/;
  const CHECKIN_LABEL = /^\s*(?:[\u2713\u2714\u2611]\s*)?check\s*-?\s*in\s*$/i;

  function findCheckinButton() {
    const buttons = Array.from(document.querySelectorAll('button'));
    return (
      buttons.find((b) => CHECKIN_LABEL.test((b.textContent || '').trim()) && !b.disabled) ||
      buttons.find((b) => CHECKIN_LABEL.test((b.textContent || '').trim())) ||
      null
    );
  }

  function collectTargets() {
    const button = findCheckinButton();
    // Minimal scroll only; the widget sits directly above the button and must
    // stay inside the viewport for CDP clicks to land.
    if (button) button.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const r = button ? button.getBoundingClientRect() : null;

    return {
      url: location.href,
      isCheckinPage: CHECKIN_URL.test(location.href),
      checkin:
        r && r.width && r.height
          ? {
              rect: { x: r.left, y: r.top, width: r.width, height: r.height },
              center: { x: r.left + r.width / 2, y: r.top + r.height / 2 },
              label: (button.textContent || '').trim(),
            }
          : null,
      diagnostics: {
        viewport: `${window.innerWidth}x${window.innerHeight}`,
        scrollY: Math.round(window.scrollY),
        buttons: Array.from(document.querySelectorAll('button'))
          .map((b) => (b.textContent || '').trim())
          .filter(Boolean)
          .slice(0, 30),
      },
    };
  }

  function readState() {
    const button = findCheckinButton();
    const body = document.body ? (document.body.innerText || '').slice(0, 8000) : '';
    const notice = body
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /already|checked in|success|complete|verify|error|failed|too soon/i.test(line))
      .slice(0, 8);
    return {
      url: location.href,
      isCheckinPage: CHECKIN_URL.test(location.href),
      checkinLabel: button ? (button.textContent || '').trim() : null,
      checkinDisabled: button ? button.disabled : null,
      notice,
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (!message || typeof message.type !== 'string') return;
    switch (message.type) {
      case 'GC_PING':
        reply({ ok: true, ready: true });
        break;
      case 'GC_GET_TARGETS':
        try {
          reply({ ok: true, data: collectTargets() });
        } catch (err) {
          reply({ ok: false, error: err.message || String(err) });
        }
        break;
      case 'GC_GET_STATE':
        reply({ ok: true, data: readState() });
        break;
      default:
        break;
    }
  });
})();
