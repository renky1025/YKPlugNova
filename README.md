# YKPlugNova

YKPlugNova is a Chrome extension toolkit focused on enhancing productivity in content creation, social interaction, and media processing.

---

## 1. Twitter/X Bilingual Reply Assistant
![AI auto-reply](/assets/autoreply.png)
`twitter-reply-ai-assistant/`

Extract tweets and generate bilingual (Chinese/English) replies with one click via AI.

- Supports OpenAI, Claude, custom API endpoints
- API keys stored locally only, privacy-first
- No build step required — load as unpacked extension directly

[Details →](twitter-reply-ai-assistant/README.md)

---

## 2. DownloadApp — Video & Image Downloader
![One-click video and image download](/assets/autodownload.png)
`x-youtube-video-download/`

Detect main-content videos (HLS / MP4 / DASH) and images while filtering out sidebars, ads, and recommendation feeds, then download them through a local Python service.

- Main-content scoping & ad/sidebar exclusion for both videos and images
- Compact Videos / Images tabs with thumbnails, names, dimensions, duration, and timestamps
- M3U8 multi-threaded segmented download + AES-128 decryption + ffmpeg muxing
- YouTube / Twitter(X) / Bilibili video direct download (yt-dlp) with YouTube quality selection
- High-res image download with magic-byte format detection, proxy toggle, and 403 no-Referer retry
- Real-time progress and logs, cancellation supported

[Details →](x-youtube-video-download/README.md)

---

## 3. Web Page Markdown Extractor
![Markdown Extractor](/assets/htmlpreview.png)
`md-extractor-html-preview/`

Extract main content from web pages and convert it into clean Markdown with a real-time, side-by-side rich text preview.

- Robust content extraction using Readability and Turndown
- Dual-pane interface (Editor and Preview) with real-time Markdown rendering
- Theme-specific styling for the Markdown preview area (including Neon Poster, Swiss Deck, etc.)
- One-click copy for both raw Markdown and rendered Rich Text (HTML)
- **Download as Markdown (.md)** — auto-names the file using the page title
- **Download as Image (PNG)** — capture the rendered preview in high resolution
- **Lazy-loaded dependencies** — heavy libraries (marked, DOMPurify, highlight.js, juice, html-to-image) are loaded on demand, keeping popup startup near-instant
- **Optimized syntax highlighting** — only 10 key languages bundled, reducing payload vs. the full highlight.js

**Build Instructions:**
1. Navigate to the directory: `cd md-extractor-html-preview`
2. Install dependencies: `npm install`
3. Build the extension: `node build.js`
4. Load the generated `dist/` directory as an unpacked extension in Chrome.

---

## 4. Glados Auto Check-in
![Glados auto check-in](/assets/glados-auto-checkin.png)
`glados-auto-checkin/`

One-click daily check-in on the Glados console: click the Cloudflare Turnstile checkbox and the Checkin button for you.

- Trusted input via `chrome.debugger` + CDP `Input.dispatchMouseEvent` (`isTrusted=true`), which Turnstile accepts
- Locates the widget by walking the CDP node tree through closed shadow roots — `querySelectorAll` cannot reach it
- Four-tier fallback: exact checkbox node → widget iframe geometry → text anchor → point probe upward from the Checkin button
- Built-in diagnose view dumping every candidate it found, plus a configurable verification wait

[Details →](glados-auto-checkin/README.md)

---

## 5. Gemini & ChatGPT MCP Bridge
![Gemini & ChatGPT MCP Bridge](/assets/gemini-mcp-bridge.png)
`gemini-mcp-bridge/`

Bridge a local Node.js / TypeScript MCP stdio server to `https://gemini.google.com/` and `https://chatgpt.com/` through a Chrome Manifest V3 extension over WebSocket (`ws://127.0.0.1:8085`).

- MCP `stdio` server built with `@modelcontextprotocol/sdk` and `ws` (`query_gemini`, `query_chatgpt`, `get_bridge_status`)
- MV3 Service Worker (`background.js`) with heartbeat pings and `chrome.alarms` keepalive
- Content script (`content.js`) automating prompt input, Send click, `MutationObserver` completion detection (Stop button gone + 1.5s text silence), and Markdown extraction on both Gemini and ChatGPT

[Details →](gemini-mcp-bridge/README.md)

---

## 6. Quark Share Explorer
`quark-share-explorer/`

Chrome Manifest V3 Side Panel extension for indexing authorized Quark share folders (`https://pan.quark.cn/s/*`), searching across subdirectories, exporting JSON/CSV inventories, and handing off single or batch downloads.

- Serial read-only directory walker with completion evidence
- Cross-subdirectory search and JSON/CSV inventory export
- Official UI download handoff plus optional opt-in direct batch download

[Details →](quark-share-explorer/README.md)

---

## General Installation

All extensions are loaded via Chrome developer mode:

1. Open `chrome://extensions/`
2. Enable "Developer mode" (top right)
3. Click "Load unpacked"
4. Select the extension's directory

Each extension may have additional dependencies (e.g. API key or Native Host). See their respective README for details.
