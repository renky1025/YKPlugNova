import {
  ERROR_HINTS,
  type ActionResultMessage,
  type CoordinatorToContentCommand,
  type DirBlockedMessage,
  type DirectDownloadResolvedMessage,
  type DirFinishedMessage,
  type DownloadIntent,
  type PageContextMessage,
  type PanelCommand,
  type ScanBatchMessage,
  type TabSessionSnapshot,
} from '../shared/types';
import {
  ShareIndexStore,
  type SerializedTabIndexState,
} from '../store/index';
import { hasOptionalDirectDownloadPermission } from '../download/quark-direct-api';

const TAB_STORAGE_PREFIX = 'qse_tab_';
const SCANNER_TABS_KEY = 'qse_scanner_tabs';

export interface SessionStorageLike {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export interface CoordinatorHost {
  storage: SessionStorageLike;
  sendToTab: (tabId: number, cmd: CoordinatorToContentCommand) => Promise<boolean | void>;
  setBadge: (tabId: number, text: string) => Promise<void>;
  broadcastSnapshot: (snapshot: TabSessionSnapshot) => void;
  hasDirectDownloadPermission: () => Promise<boolean>;
  startBrowserDownload?: (opts: { url: string; filename: string }) => Promise<number>;
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export class CoordinatorService {
  private readonly host: CoordinatorHost;
  private readonly cache = new Map<number, ShareIndexStore>();

  constructor(host: CoordinatorHost) {
    this.host = host;
  }

  public async getStore(tabId: number): Promise<ShareIndexStore> {
    const cached = this.cache.get(tabId);
    if (cached) return cached;

    const key = `${TAB_STORAGE_PREFIX}${tabId}`;
    const raw = await this.host.storage.get(key);
    const saved = raw[key] as SerializedTabIndexState | undefined;
    const store = new ShareIndexStore(tabId, saved);
    this.cache.set(tabId, store);
    return store;
  }

  public async saveStore(tabId: number, store: ShareIndexStore): Promise<void> {
    const key = `${TAB_STORAGE_PREFIX}${tabId}`;
    await this.host.storage.set({ [key]: store.serialize() });
    const snap = store.getSnapshot();
    const badge = snap.fileCount > 0 ? String(snap.fileCount) : '';
    await this.host.setBadge(tabId, badge);
    this.host.broadcastSnapshot(snap);
  }

  public async isScannerTab(tabId: number): Promise<boolean> {
    const raw = await this.host.storage.get(SCANNER_TABS_KEY);
    const list = (raw[SCANNER_TABS_KEY] as number[] | undefined) ?? [];
    return list.includes(tabId);
  }

  public async markScannerTab(tabId: number): Promise<void> {
    const raw = await this.host.storage.get(SCANNER_TABS_KEY);
    const list = new Set<number>((raw[SCANNER_TABS_KEY] as number[] | undefined) ?? []);
    list.add(tabId);
    await this.host.storage.set({ [SCANNER_TABS_KEY]: Array.from(list) });
  }

  public async handleTabRemoved(tabId: number): Promise<void> {
    this.cache.delete(tabId);
    await this.host.storage.remove(`${TAB_STORAGE_PREFIX}${tabId}`);
    const raw = await this.host.storage.get(SCANNER_TABS_KEY);
    const list = ((raw[SCANNER_TABS_KEY] as number[] | undefined) ?? []).filter(
      (id) => id !== tabId,
    );
    await this.host.storage.set({ [SCANNER_TABS_KEY]: list });
  }

  public async handlePageContext(
    tabId: number,
    msg: PageContextMessage,
  ): Promise<TabSessionSnapshot> {
    if (msg.isScannerTab || (await this.isScannerTab(tabId))) {
      const store = await this.getStore(tabId);
      return store.getSnapshot();
    }

    const store = await this.getStore(tabId);
    const currentRun = store.getRun();

    // If shareKey changed, isolate immediately and start fresh epoch
    if (!currentRun || currentRun.shareKey !== msg.shareKey) {
      const nextEpoch = currentRun ? currentRun.epoch + 1 : 1;
      const runId = makeId('run');
      store.startRun({
        runId,
        shareKey: msg.shareKey,
        epoch: nextEpoch,
      });

      if (msg.pageState !== 'READY') {
        const code = msg.errorCode ?? (msg.pageState === 'LOADING' ? 'LOAD_TIMEOUT' : msg.pageState);
        if (msg.pageState !== 'LOADING') {
          store.setRunError(
            code,
            msg.errorMessage ?? ERROR_HINTS[code],
            'BLOCKED',
          );
        }
        await this.saveStore(tabId, store);
        return store.getSnapshot();
      }

      await this.saveStore(tabId, store);
      await this.host.sendToTab(tabId, {
        type: 'CMD_START_SCAN',
        runId,
        shareKey: msg.shareKey,
        epoch: nextEpoch,
      });
      return store.getSnapshot();
    }

    // Same shareKey: update error state if page became blocked
    if (
      msg.pageState === 'SHARE_EXPIRED' ||
      msg.pageState === 'ACCESS_REQUIRED' ||
      msg.pageState === 'LAYOUT_CHANGED'
    ) {
      const code = msg.errorCode ?? msg.pageState;
      store.setRunError(code, msg.errorMessage ?? ERROR_HINTS[code], 'BLOCKED');
      await this.saveStore(tabId, store);
    }

    return store.getSnapshot();
  }

  public async handleContentMessage(
    senderTabId: number,
    msg:
      | ScanBatchMessage
      | DirFinishedMessage
      | DirBlockedMessage
      | ActionResultMessage
      | DirectDownloadResolvedMessage
      | PageContextMessage,
  ): Promise<{ accepted: boolean }> {
    if (msg.type === 'PAGE_CONTEXT') {
      await this.handlePageContext(senderTabId, msg);
      return { accepted: true };
    }

    // Enforce sender tab matches envelope tabId
    if (msg.tabId !== senderTabId) {
      return { accepted: false };
    }

    const store = await this.getStore(senderTabId);
    let accepted = false;

    if (msg.type === 'SCAN_BATCH') {
      accepted = store.ingestBatch(msg).accepted;
    } else if (msg.type === 'DIR_FINISHED') {
      accepted = store.ingestDirFinished(msg);
    } else if (msg.type === 'DIR_BLOCKED') {
      accepted = store.ingestDirBlocked(msg);
    } else if (msg.type === 'ACTION_RESULT') {
      accepted = store.applyActionResult(msg);
    } else if (msg.type === 'DIRECT_DOWNLOAD_RESOLVED') {
      if (!store.isEnvelopeValid(msg)) {
        return { accepted: false };
      }
      const dlFn =
        this.host.startBrowserDownload ??
        (async (opts: { url: string; filename: string }) =>
          chrome.downloads.download({
            url: opts.url,
            filename: opts.filename,
            conflictAction: 'uniquify',
            saveAs: false,
          }));

      for (const item of msg.items) {
        if (item.ok && item.downloadUrl && item.filename) {
          try {
            await dlFn({ url: item.downloadUrl, filename: item.filename });
            store.applyActionResult({
              type: 'ACTION_RESULT',
              runId: msg.runId,
              tabId: senderTabId,
              shareKey: msg.shareKey,
              epoch: msg.epoch,
              intentId: item.intentId,
              entryKey: item.entryKey,
              status: 'SUBMITTED',
              officialFeedback: '已提交至浏览器下载队列（未保存直链）。',
              timestamp: new Date().toISOString(),
            });
          } catch (err) {
            store.applyActionResult({
              type: 'ACTION_RESULT',
              runId: msg.runId,
              tabId: senderTabId,
              shareKey: msg.shareKey,
              epoch: msg.epoch,
              intentId: item.intentId,
              entryKey: item.entryKey,
              status: 'UNAVAILABLE',
              officialFeedback: `浏览器下载启动失败：${err instanceof Error ? err.message : '未知错误'}`,
              timestamp: new Date().toISOString(),
            });
          }
        } else {
          store.applyActionResult({
            type: 'ACTION_RESULT',
            runId: msg.runId,
            tabId: senderTabId,
            shareKey: msg.shareKey,
            epoch: msg.epoch,
            intentId: item.intentId,
            entryKey: item.entryKey,
            status: item.status,
            officialFeedback: item.message,
            timestamp: new Date().toISOString(),
          });
        }
      }
      accepted = true;
    }

    if (accepted) {
      await this.saveStore(senderTabId, store);
    }
    return { accepted };
  }

  public async handlePanelCommand(
    cmd: PanelCommand,
    activeTabId?: number,
  ): Promise<TabSessionSnapshot | null> {
    const tabId = cmd.tabId ?? activeTabId;
    if (typeof tabId !== 'number') return null;

    const store = await this.getStore(tabId);

    switch (cmd.type) {
      case 'PANEL_GET_SNAPSHOT':
        return store.getSnapshot();

      case 'PANEL_PAUSE': {
        const run = store.getRun();
        if (!run) return store.getSnapshot();
        store.setPaused(true);
        await this.saveStore(tabId, store);
        await this.host.sendToTab(tabId, {
          type: 'CMD_PAUSE_SCAN',
          runId: run.runId,
          epoch: run.epoch,
        });
        return store.getSnapshot();
      }

      case 'PANEL_RESUME': {
        const run = store.getRun();
        if (!run) return store.getSnapshot();
        store.setPaused(false);
        await this.saveStore(tabId, store);
        await this.host.sendToTab(tabId, {
          type: 'CMD_RESUME_SCAN',
          runId: run.runId,
          epoch: run.epoch,
        });
        return store.getSnapshot();
      }

      case 'PANEL_REFRESH': {
        const prev = store.getRun();
        if (!prev) return store.getSnapshot();
        await this.host.sendToTab(tabId, {
          type: 'CMD_STOP_SCAN',
          runId: prev.runId,
          epoch: prev.epoch,
        });
        const nextEpoch = prev.epoch + 1;
        const runId = makeId('run');
        store.startRun({
          runId,
          shareKey: prev.shareKey,
          epoch: nextEpoch,
          preserveEntries: false,
        });
        await this.saveStore(tabId, store);
        await this.host.sendToTab(tabId, {
          type: 'CMD_START_SCAN',
          runId,
          shareKey: prev.shareKey,
          epoch: nextEpoch,
        });
        return store.getSnapshot();
      }

      case 'PANEL_CONTINUE_REMAINING': {
        const prev = store.getRun();
        if (!prev) return store.getSnapshot();
        const nextEpoch = prev.epoch + 1;
        const runId = makeId('run');
        const resumeQueue = prev.queue.length > 0 ? prev.queue : [[]];
        const completedDirs = [...prev.completedDirs];
        store.startRun({
          runId,
          shareKey: prev.shareKey,
          epoch: nextEpoch,
          preserveEntries: true,
          resumeQueue,
          completedDirs,
        });
        await this.saveStore(tabId, store);
        await this.host.sendToTab(tabId, {
          type: 'CMD_START_SCAN',
          runId,
          shareKey: prev.shareKey,
          epoch: nextEpoch,
          resumeQueue,
          completedDirs,
        });
        return store.getSnapshot();
      }

      case 'PANEL_CLEAR_INDEX': {
        const prev = store.getRun();
        if (prev) {
          await this.host.sendToTab(tabId, {
            type: 'CMD_STOP_SCAN',
            runId: prev.runId,
            epoch: prev.epoch,
          });
        }
        store.clear();
        this.cache.delete(tabId);
        await this.host.storage.remove(`${TAB_STORAGE_PREFIX}${tabId}`);
        await this.host.setBadge(tabId, '');
        const snap = store.getSnapshot();
        this.host.broadcastSnapshot(snap);
        return snap;
      }

      case 'PANEL_REQUEST_DOWNLOAD': {
        const run = store.getRun();
        const entry = store.getEntry(cmd.entryKey);
        if (!run || !entry || entry.kind !== 'file') {
          return store.getSnapshot();
        }
        const intent: DownloadIntent = {
          intentId: makeId('dl'),
          runId: run.runId,
          tabId,
          shareKey: run.shareKey,
          epoch: run.epoch,
          entryKey: entry.entryKey,
          targetPathSegments: [...entry.pathSegments],
          targetName: entry.name,
          targetKind: entry.kind,
          targetPublicId: entry.publicId,
          status: 'PENDING',
          officialFeedback: '正在页面重新核验目标文件...',
          timestamp: new Date().toISOString(),
        };
        store.recordDownloadIntent(intent);
        await this.saveStore(tabId, store);
        await this.host.sendToTab(tabId, {
          type: 'CMD_EXECUTE_DOWNLOAD',
          intent,
        });
        return store.getSnapshot();
      }

      case 'PANEL_CANCEL_DOWNLOAD': {
        await this.host.sendToTab(tabId, {
          type: 'CMD_CANCEL_DOWNLOAD',
          intentId: cmd.intentId,
        });
        return store.getSnapshot();
      }

      case 'PANEL_REQUEST_BATCH_DOWNLOAD': {
        const run = store.getRun();
        if (!run) return store.getSnapshot();

        const intents: DownloadIntent[] = [];
        for (const key of cmd.entryKeys) {
          const entry = store.getEntry(key);
          if (!entry || entry.kind !== 'file') continue;
          const intent: DownloadIntent = {
            intentId: makeId('bdl'),
            runId: run.runId,
            tabId,
            shareKey: run.shareKey,
            epoch: run.epoch,
            entryKey: entry.entryKey,
            targetPathSegments: [...entry.pathSegments],
            targetName: entry.name,
            targetKind: entry.kind,
            targetPublicId: entry.publicId,
            status: 'PENDING',
            officialFeedback:
              cmd.mode === 'DIRECT_API'
                ? '正在通过已授权接口获取直链并提交浏览器下载...'
                : '正在通过官网同目录多选提交下载...',
            timestamp: new Date().toISOString(),
          };
          store.recordDownloadIntent(intent);
          intents.push(intent);
        }

        await this.saveStore(tabId, store);

        if (cmd.mode === 'DIRECT_API') {
          const permitted = await this.host.hasDirectDownloadPermission();
          if (!permitted) {
            for (const intent of intents) {
              store.applyActionResult({
                type: 'ACTION_RESULT',
                runId: run.runId,
                tabId,
                shareKey: run.shareKey,
                epoch: run.epoch,
                intentId: intent.intentId,
                entryKey: intent.entryKey,
                status: 'NEEDS_USER',
                officialFeedback: '尚未授予“批量直下”可选权限，请在侧边栏点击授权或改用官网页面下载。',
                timestamp: new Date().toISOString(),
              });
            }
            await this.saveStore(tabId, store);
            return store.getSnapshot();
          }

          // Delegate API resolution to content script on pan.quark.cn so Origin, Referer,
          // Sec-Fetch-Site, and .quark.cn session cookies are sent by the browser automatically.
          const delivered = await this.host.sendToTab(tabId, {
            type: 'CMD_RESOLVE_DIRECT_DOWNLOAD',
            shareKey: run.shareKey,
            passcode: cmd.passcode,
            intents,
          });
          if (delivered === false) {
            for (const intent of intents) {
              store.applyActionResult({
                type: 'ACTION_RESULT',
                runId: run.runId,
                tabId,
                shareKey: run.shareKey,
                epoch: run.epoch,
                intentId: intent.intentId,
                entryKey: intent.entryKey,
                status: 'UNAVAILABLE',
                officialFeedback: '页面脚本未连接（更新插件后请先刷新夸克页面再重试）。',
                timestamp: new Date().toISOString(),
              });
            }
            await this.saveStore(tabId, store);
          }
          return store.getSnapshot();
        }

        // Default: official same-directory DOM batch handoff
        await this.host.sendToTab(tabId, {
          type: 'CMD_EXECUTE_BATCH_DOWNLOAD',
          dirPath: cmd.dirPath,
          intents,
        });
        return store.getSnapshot();
      }
    }
  }
}

// --- Chrome MV3 Service Worker wiring ---
function bootstrapChromeServiceWorker(): void {
  if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.storage?.session) {
    return;
  }

  const host: CoordinatorHost = {
    storage: {
      get: (keys) => chrome.storage.session.get(keys),
      set: (items) => chrome.storage.session.set(items),
      remove: (keys) => chrome.storage.session.remove(keys),
    },
    sendToTab: async (tabId, cmd) => {
      try {
        await chrome.tabs.sendMessage(tabId, cmd);
        return true;
      } catch {
        return false;
      }
    },
    setBadge: async (tabId, text) => {
      try {
        await chrome.action.setBadgeText({ tabId, text });
        await chrome.action.setBadgeBackgroundColor({ tabId, color: '#2563eb' });
      } catch {
        // Ignore if tab already closed
      }
    },
    broadcastSnapshot: (snapshot) => {
      chrome.runtime
        .sendMessage({ type: 'SNAPSHOT_UPDATED', snapshot })
        .catch(() => {
          // Side panel might not be open; ignore
        });
    },
    hasDirectDownloadPermission: () => hasOptionalDirectDownloadPermission(),
  };

  const coordinator = new CoordinatorService(host);

  // Open side panel ONLY on user toolbar click (never auto-open)
  chrome.action.onClicked.addListener((tab) => {
    if (typeof tab.id === 'number' && chrome.sidePanel?.open) {
      chrome.sidePanel.open({ tabId: tab.id }).catch(() => {
        // Ignore user gesture / panel errors
      });
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    void coordinator.handleTabRemoved(tabId);
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return false;

    if (message.type.startsWith('PANEL_')) {
      (async () => {
        let activeTabId: number | undefined;
        if (typeof message.tabId !== 'number') {
          const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          activeTabId = tabs[0]?.id;
        }
        const snap = await coordinator.handlePanelCommand(
          message as PanelCommand,
          activeTabId,
        );
        sendResponse({ ok: true, snapshot: snap });
      })().catch((err) => {
        sendResponse({ ok: false, error: String(err) });
      });
      return true;
    }

    const senderTabId = sender.tab?.id;
    if (typeof senderTabId !== 'number') return false;

    // Attach authoritative senderTabId for content messages
    const normalizedMsg =
      message.type === 'PAGE_CONTEXT'
        ? message
        : { ...message, tabId: senderTabId };

    coordinator
      .handleContentMessage(senderTabId, normalizedMsg)
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ accepted: false }));
    return true;
  });
}

bootstrapChromeServiceWorker();
