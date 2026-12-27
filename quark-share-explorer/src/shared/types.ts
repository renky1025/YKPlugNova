export const ADAPTER_VERSION = '0.1.0';
export const EXPORT_SCHEMA_VERSION = '1.0';

export interface ScanBudget {
  maxConcurrency: number;
  maxEntries: number;
  maxDurationMs: number;
  maxDirRetries: number;
  batchChunkSize: number;
}

export const DEFAULT_SCAN_BUDGET: ScanBudget = {
  maxConcurrency: 1,
  maxEntries: 5000,
  maxDurationMs: 5 * 60 * 1000,
  maxDirRetries: 1,
  batchChunkSize: 100,
};

export type EntryKind = 'file' | 'dir';

export type DownloadCapability =
  | 'READY'
  | 'NEEDS_USER'
  | 'NEEDS_CLIENT'
  | 'SAVE_ONLY'
  | 'UNAVAILABLE';

export type DownloadActionStatus =
  | 'IDLE'
  | 'PENDING'
  | 'READY'
  | 'NEEDS_USER'
  | 'NEEDS_CLIENT'
  | 'SUBMITTED'
  | 'UNKNOWN'
  | 'UNAVAILABLE'
  | 'VERIFIED_LOCAL';

export type ScanErrorCode =
  | 'SHARE_EXPIRED'
  | 'ACCESS_REQUIRED'
  | 'LAYOUT_CHANGED'
  | 'LOAD_TIMEOUT'
  | 'SCAN_LIMIT'
  | 'CYCLE_DETECTED'
  | 'CLIENT_REQUIRED'
  | 'NAV_MISMATCH';

export type CompletionBasis =
  | 'EXPLICIT_EMPTY'
  | 'SITE_TOTAL_MATCH'
  | 'LAST_PAGE_CONSUMED'
  | 'NO_EVIDENCE';

export type DirStatus = 'COMPLETE' | 'PARTIAL' | 'BLOCKED';

export type RunState =
  | 'IDLE'
  | 'SCANNING'
  | 'PAUSED'
  | 'COMPLETE'
  | 'PARTIAL'
  | 'BLOCKED';

export interface Entry {
  entryKey: string;
  shareKey: string;
  parentPath: string[];
  pathSegments: string[];
  name: string;
  kind: EntryKind;
  publicId?: string;
  sizeLabel: string;
  sizeBytes?: number;
  modifiedLabel?: string;
  capability: DownloadCapability;
  ambiguous?: boolean;
  observedAt: string;
}

export interface DirectoryEvidence {
  pathSegments: string[];
  pathKey: string;
  discoveredCount: number;
  siteTotalCount?: number;
  siteTotalScope?: 'DIRECTORY' | 'SHARE_ROOT' | 'UNKNOWN';
  completionBasis: CompletionBasis;
  status: DirStatus;
  reasonCode?: ScanErrorCode;
  reasonMessage?: string;
  observedAt: string;
}

export interface IncompleteDirRecord {
  pathSegments: string[];
  reasonCode: ScanErrorCode;
  reasonMessage: string;
}

export interface ScanRun {
  runId: string;
  tabId: number;
  shareKey: string;
  epoch: number;
  adapterVersion: string;
  state: RunState;
  queue: string[][];
  completedDirs: string[];
  incompleteDirs: IncompleteDirRecord[];
  errorCode?: ScanErrorCode;
  errorMessage?: string;
  startedAt: string;
  updatedAt: string;
  scanMode: 'FOREGROUND' | 'ISOLATED_TAB';
  scannerTabId?: number;
}

export interface DownloadIntent {
  intentId: string;
  runId: string;
  tabId: number;
  shareKey: string;
  epoch: number;
  entryKey: string;
  targetPathSegments: string[];
  targetName: string;
  targetKind: EntryKind;
  targetPublicId?: string;
  status: DownloadActionStatus;
  officialFeedback?: string;
  timestamp: string;
}

export interface MessageEnvelope {
  runId: string;
  tabId: number;
  shareKey: string;
  epoch: number;
}

export interface ScanBatchMessage extends MessageEnvelope {
  type: 'SCAN_BATCH';
  batchId: string;
  dirPath: string[];
  entries: Entry[];
  chunkIndex: number;
  chunkTotal: number;
}

export interface DirFinishedMessage extends MessageEnvelope {
  type: 'DIR_FINISHED';
  evidence: DirectoryEvidence;
  remainingQueue: string[][];
}

export interface DirBlockedMessage extends MessageEnvelope {
  type: 'DIR_BLOCKED';
  evidence: DirectoryEvidence;
  remainingQueue: string[][];
}

export interface DownloadIntentMessage extends MessageEnvelope {
  type: 'DOWNLOAD_INTENT';
  intent: DownloadIntent;
}

export interface BatchDownloadIntentMessage extends MessageEnvelope {
  type: 'BATCH_DOWNLOAD_INTENT';
  dirPath: string[];
  intents: DownloadIntent[];
}

export interface ActionResultMessage extends MessageEnvelope {
  type: 'ACTION_RESULT';
  intentId: string;
  entryKey: string;
  status: DownloadActionStatus;
  officialFeedback?: string;
  timestamp: string;
}

export interface PageContextMessage {
  type: 'PAGE_CONTEXT';
  shareKey: string;
  fragmentRoute: string;
  pageState: PageAccessState;
  errorCode?: ScanErrorCode;
  errorMessage?: string;
  isScannerTab?: boolean;
}

export type PageAccessState =
  | 'READY'
  | 'LOADING'
  | 'ACCESS_REQUIRED'
  | 'SHARE_EXPIRED'
  | 'CLIENT_REQUIRED'
  | 'LAYOUT_CHANGED';

export type PanelCommand =
  | { type: 'PANEL_GET_SNAPSHOT'; tabId?: number }
  | { type: 'PANEL_PAUSE'; tabId: number }
  | { type: 'PANEL_RESUME'; tabId: number }
  | { type: 'PANEL_REFRESH'; tabId: number }
  | { type: 'PANEL_CONTINUE_REMAINING'; tabId: number }
  | { type: 'PANEL_CLEAR_INDEX'; tabId: number }
  | { type: 'PANEL_REQUEST_DOWNLOAD'; tabId: number; entryKey: string }
  | { type: 'PANEL_CANCEL_DOWNLOAD'; tabId: number; intentId: string }
  | {
      type: 'PANEL_REQUEST_BATCH_DOWNLOAD';
      tabId: number;
      dirPath: string[];
      entryKeys: string[];
      mode?: 'OFFICIAL_DOM' | 'DIRECT_API';
      passcode?: string;
    };

export type CoordinatorToContentCommand =
  | {
      type: 'CMD_START_SCAN';
      runId: string;
      shareKey: string;
      epoch: number;
      resumeQueue?: string[][];
      completedDirs?: string[];
      budget?: Partial<ScanBudget>;
    }
  | { type: 'CMD_PAUSE_SCAN'; runId: string; epoch: number }
  | { type: 'CMD_RESUME_SCAN'; runId: string; epoch: number }
  | { type: 'CMD_STOP_SCAN'; runId: string; epoch: number }
  | { type: 'CMD_EXECUTE_DOWNLOAD'; intent: DownloadIntent }
  | { type: 'CMD_CANCEL_DOWNLOAD'; intentId: string }
  | { type: 'CMD_EXECUTE_BATCH_DOWNLOAD'; dirPath: string[]; intents: DownloadIntent[] }
  | {
      type: 'CMD_RESOLVE_DIRECT_DOWNLOAD';
      shareKey: string;
      passcode?: string;
      intents: DownloadIntent[];
    };

export interface DirectDownloadResolvedItem {
  intentId: string;
  entryKey: string;
  ok: boolean;
  downloadUrl?: string;
  filename?: string;
  status: 'SUBMITTED' | 'NEEDS_USER' | 'UNAVAILABLE';
  message: string;
}

export interface DirectDownloadResolvedMessage extends MessageEnvelope {
  type: 'DIRECT_DOWNLOAD_RESOLVED';
  items: DirectDownloadResolvedItem[];
}

export interface TabSessionSnapshot {
  tabId: number;
  run: ScanRun | null;
  entries: Entry[];
  evidences: DirectoryEvidence[];
  downloadStates: Record<string, DownloadIntent>;
  fileCount: number;
  dirCount: number;
  pendingDirCount: number;
  observedAt: string;
}

export const ERROR_HINTS: Record<ScanErrorCode, string> = {
  SHARE_EXPIRED: '该夸克分享链接已失效或被取消，无法读取文件列表。',
  ACCESS_REQUIRED: '当前页面需要登录账号或输入提取码。请在官网页面完成验证后点击“刷新”。',
  LAYOUT_CHANGED: '未识别到预期的夸克分享列表结构，页面可能已改版。为防止误操作，已停止扫描与下载动作。',
  LOAD_TIMEOUT: '目录加载超时。可点击“继续”或“刷新”重试。',
  SCAN_LIMIT: '已达到单次扫描预算上限（条目数或时长），当前仅展示部分结果。可点击“继续扫描剩余”。',
  CYCLE_DETECTED: '检测到重复目录路径循环，已跳过该分支以避免死循环。',
  CLIENT_REQUIRED: '该操作需要夸克客户端继续处理，请在官网页面按提示打开客户端。',
  NAV_MISMATCH: '进入目录后面包屑路径与预期不一致，已中止该目录采集以防错位。',
};

export function serializePathKey(segments: string[]): string {
  return segments.join('\0');
}

export function formatDisplayPath(segments: string[]): string {
  return segments.join('/');
}

export function makeEntryKey(
  shareKey: string,
  pathSegments: string[],
  kind: EntryKind,
  publicId?: string,
): string {
  if (publicId && publicId.trim().length > 0) {
    return `id:${shareKey}\0${publicId.trim()}`;
  }
  return `path:${shareKey}\0${pathSegments.join('\0')}\0${kind}`;
}
