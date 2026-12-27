import { parseQuarkShareUrl } from '../shared/url';
import type {
  CoordinatorToContentCommand,
  DirectDownloadResolvedMessage,
  PageContextMessage,
} from '../shared/types';
import { QuarkDomShareAdapter } from './share-adapter';
import { DirectoryWalker } from '../scan/directory-walker';
import { OfficialActionExecutor } from '../download/official-action';
import { resolveDirectDownloadLinks } from '../download/quark-direct-api';

const adapter = new QuarkDomShareAdapter(document);
const actionExecutor = new OfficialActionExecutor(adapter);

let activeWalker: DirectoryWalker | null = null;
let activeRunId: string | null = null;
let activeEpoch = 0;
let lastShareKey: string | null = null;
let lastFragmentRoute = '';

function reportPageContext(): void {
  const parsed = parseQuarkShareUrl(window.location.href);
  if (!parsed.isQuarkShare || !parsed.shareKey) {
    if (activeWalker) {
      activeWalker.stop();
      activeWalker = null;
    }
    return;
  }

  const inspection = adapter.inspectPage(parsed.shareKey);
  const msg: PageContextMessage = {
    type: 'PAGE_CONTEXT',
    shareKey: parsed.shareKey,
    fragmentRoute: parsed.fragmentRoute,
    pageState: inspection.pageState,
    errorCode: inspection.errorCode,
    errorMessage: inspection.errorMessage,
  };

  lastShareKey = parsed.shareKey;
  lastFragmentRoute = parsed.fragmentRoute;

  chrome.runtime.sendMessage(msg).catch(() => {
    // Service worker may be waking up
  });
}

function handleCommand(cmd: CoordinatorToContentCommand): void {
  switch (cmd.type) {
    case 'CMD_START_SCAN': {
      const parsed = parseQuarkShareUrl(window.location.href);
      if (!parsed.isQuarkShare || parsed.shareKey !== cmd.shareKey) {
        return;
      }

      if (activeWalker) {
        activeWalker.stop();
      }

      activeRunId = cmd.runId;
      activeEpoch = cmd.epoch;

      const walker = new DirectoryWalker({
        runId: cmd.runId,
        tabId: 0,
        shareKey: cmd.shareKey,
        epoch: cmd.epoch,
        adapter,
        budget: cmd.budget,
        initialQueue: cmd.resumeQueue,
        completedDirs: cmd.completedDirs,
        callbacks: {
          onBatch: (batch) => {
            chrome.runtime.sendMessage(batch).catch(() => {});
          },
          onDirFinished: (done) => {
            chrome.runtime.sendMessage(done).catch(() => {});
          },
          onDirBlocked: (blocked) => {
            chrome.runtime.sendMessage(blocked).catch(() => {});
          },
        },
      });

      activeWalker = walker;
      void walker.run();
      break;
    }

    case 'CMD_PAUSE_SCAN': {
      if (activeWalker && activeRunId === cmd.runId && activeEpoch === cmd.epoch) {
        activeWalker.pause();
      }
      break;
    }

    case 'CMD_RESUME_SCAN': {
      if (activeWalker && activeRunId === cmd.runId && activeEpoch === cmd.epoch) {
        activeWalker.resume();
      }
      break;
    }

    case 'CMD_STOP_SCAN': {
      if (activeWalker && activeRunId === cmd.runId && activeEpoch === cmd.epoch) {
        activeWalker.stop();
        activeWalker = null;
      }
      break;
    }

    case 'CMD_CANCEL_DOWNLOAD': {
      actionExecutor.cancelIntent(cmd.intentId);
      break;
    }

    case 'CMD_EXECUTE_DOWNLOAD': {
      void actionExecutor.executeSingle(cmd.intent).then((res) => {
        chrome.runtime.sendMessage(res).catch(() => {});
      });
      break;
    }

    case 'CMD_EXECUTE_BATCH_DOWNLOAD': {
      void actionExecutor
        .executeSameDirectoryBatch(cmd.dirPath, cmd.intents)
        .then((results) => {
          for (const res of results) {
            chrome.runtime.sendMessage(res).catch(() => {});
          }
        });
      break;
    }

    case 'CMD_RESOLVE_DIRECT_DOWNLOAD': {
      const parsed = parseQuarkShareUrl(window.location.href);
      const first = cmd.intents[0];
      if (!first) return;

      if (!parsed.isQuarkShare || parsed.shareKey !== cmd.shareKey) {
        const mismatchMsg: DirectDownloadResolvedMessage = {
          type: 'DIRECT_DOWNLOAD_RESOLVED',
          runId: first.runId,
          tabId: first.tabId,
          shareKey: first.shareKey,
          epoch: first.epoch,
          items: cmd.intents.map((i) => ({
            intentId: i.intentId,
            entryKey: i.entryKey,
            ok: false,
            status: 'UNAVAILABLE',
            message: '当前页面分享链接已变化，请刷新后再试。',
          })),
        };
        chrome.runtime.sendMessage(mismatchMsg).catch(() => {});
        return;
      }

      const sentKeys = new Set<string>();
      const intentByKey = new Map(cmd.intents.map((i) => [i.entryKey, i]));

      void resolveDirectDownloadLinks({
        shareKey: cmd.shareKey,
        passcode: cmd.passcode,
        startFid: parsed.folderFid ?? '0',
        targets: cmd.intents.map((i) => ({
          entryKey: i.entryKey,
          pathSegments: i.targetPathSegments,
          publicId: i.targetPublicId,
        })),
        onChunkResolved: (chunk) => {
          const msg: DirectDownloadResolvedMessage = {
            type: 'DIRECT_DOWNLOAD_RESOLVED',
            runId: first.runId,
            tabId: first.tabId,
            shareKey: first.shareKey,
            epoch: first.epoch,
            items: chunk.map((r) => {
              sentKeys.add(r.entryKey);
              const matched = intentByKey.get(r.entryKey);
              return {
                intentId: matched?.intentId ?? '',
                entryKey: r.entryKey,
                ok: r.ok,
                downloadUrl: r.downloadUrl,
                filename: r.filename,
                status: r.status,
                message: r.message,
              };
            }),
          };
          chrome.runtime.sendMessage(msg).catch(() => {});
        },
      }).catch((err) => {
        const remaining = cmd.intents.filter((i) => !sentKeys.has(i.entryKey));
        if (remaining.length === 0) return;
        const errMsg: DirectDownloadResolvedMessage = {
          type: 'DIRECT_DOWNLOAD_RESOLVED',
          runId: first.runId,
          tabId: first.tabId,
          shareKey: first.shareKey,
          epoch: first.epoch,
          items: remaining.map((i) => ({
            intentId: i.intentId,
            entryKey: i.entryKey,
            ok: false,
            status: 'UNAVAILABLE',
            message: `批量直下异常：${err instanceof Error ? err.message : '未知错误'}`,
          })),
        };
        chrome.runtime.sendMessage(errMsg).catch(() => {});
      });
      break;
    }
  }
}

function initContentScript(): void {
  if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage) return;

  chrome.runtime.onMessage.addListener((message) => {
    if (message && typeof message.type === 'string' && message.type.startsWith('CMD_')) {
      handleCommand(message as CoordinatorToContentCommand);
    }
  });

  const checkRouteChange = () => {
    const parsed = parseQuarkShareUrl(window.location.href);
    if (
      parsed.shareKey !== lastShareKey ||
      parsed.fragmentRoute !== lastFragmentRoute
    ) {
      if (parsed.shareKey !== lastShareKey && activeWalker) {
        activeWalker.stop();
        activeWalker = null;
      }
      reportPageContext();
    }
  };

  window.addEventListener('popstate', checkRouteChange);
  window.addEventListener('hashchange', checkRouteChange);

  setTimeout(reportPageContext, 500);
}

initContentScript();
