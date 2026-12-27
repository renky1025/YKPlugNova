# Quark Share Explorer (v0.1)

Chrome Manifest V3 extension for indexing authorized Quark share folders (`https://pan.quark.cn/s/*`), searching across subdirectories, exporting JSON/CSV inventories, and handing off single or batch downloads.

## Architecture

- Default mode follows the v0.1 DOM specification:
  - Static content script matches only `https://pan.quark.cn/s/*`.
  - Required permissions: `sidePanel` and `storage` (session-scoped index storage via `chrome.storage.session`).
  - Serial read-only directory walker with completion evidence (`EXPLICIT_EMPTY`, `SITE_TOTAL_MATCH`, `LAST_PAGE_CONSUMED`, `NO_EVIDENCE`).
  - Official UI action handoff for single files and same-directory multi-select batches, with target re-verification and debounce lock.
- Optional Direct Batch Download mode (opt-in):
  - Declared under `optional_permissions` (`downloads`) and `optional_host_permissions` (`https://drive-pc.quark.cn/*`).
  - Only activates after the user explicitly clicks the permission grant button in the Side Panel.
  - Resolves `share/sharepage/token` -> `share/sharepage/detail` -> `file/download` using the browser's authenticated session (`credentials: 'include'`) and submits files to `chrome.downloads.download` under `QuarkShare/<shareKey>/...`.
  - Never stores download URLs, tokens, or cookies in storage or exports.

## Build and Test

```bash
cd quark-share-explorer
npm install
npm test
npm run build
```

## Load in Chrome

1. Open `chrome://extensions/`.
2. Enable Developer mode.
3. Click Load unpacked and select `quark-share-explorer/dist`.
4. Open a Quark share page (`https://pan.quark.cn/s/...`) and click the toolbar icon to open the Side Panel.
