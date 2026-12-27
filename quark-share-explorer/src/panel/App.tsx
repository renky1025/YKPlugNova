import React, { useEffect, useMemo, useState } from 'react';
import {
  ERROR_HINTS,
  formatDisplayPath,
  type DownloadIntent,
  type Entry,
  type PanelCommand,
  type RunState,
  type TabSessionSnapshot,
} from '../shared/types';
import { ShareIndexStore } from '../store/index';
import {
  hasOptionalDirectDownloadPermission,
  requestOptionalDirectDownloadPermission,
} from '../download/quark-direct-api';

type ViewMode = 'flat' | 'tree';
type TypeFilter = 'all' | 'file' | 'dir' | 'doc' | 'image' | 'video' | 'archive' | 'other';

const DOC_EXT = /\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|json)$/i;
const IMG_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|heic)$/i;
const VID_EXT = /\.(mp4|mkv|mov|avi|webm|flv|ts)$/i;
const ARC_EXT = /\.(zip|rar|7z|tar|gz|bz2|xz)$/i;

function classifyFileType(name: string): Exclude<TypeFilter, 'all' | 'file' | 'dir'> {
  if (DOC_EXT.test(name)) return 'doc';
  if (IMG_EXT.test(name)) return 'image';
  if (VID_EXT.test(name)) return 'video';
  if (ARC_EXT.test(name)) return 'archive';
  return 'other';
}

function stateLabel(state: RunState): string {
  switch (state) {
    case 'SCANNING':
      return '扫描中';
    case 'PAUSED':
      return '已暂停';
    case 'COMPLETE':
      return '已完成';
    case 'PARTIAL':
      return '部分结果';
    case 'BLOCKED':
      return '受阻';
    default:
      return '就绪';
  }
}

function actionButtonLabel(entry: Entry, intent?: DownloadIntent): string {
  if (intent) {
    switch (intent.status) {
      case 'PENDING':
        return '处理中...';
      case 'SUBMITTED':
        return '已提交';
      case 'NEEDS_USER':
        return '去页面确认';
      case 'NEEDS_CLIENT':
        return '在客户端继续';
      case 'UNKNOWN':
        return '状态不明';
      case 'UNAVAILABLE':
        return '不可用';
      default:
        break;
    }
  }
  switch (entry.capability) {
    case 'READY':
      return '下载';
    case 'NEEDS_USER':
      return '去页面确认';
    case 'NEEDS_CLIENT':
      return '在客户端继续';
    case 'SAVE_ONLY':
      return '官网提供转存';
    default:
      return '不可用';
  }
}

async function sendPanelCommand(cmd: PanelCommand): Promise<TabSessionSnapshot | null> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    return null;
  }
  const resp = (await chrome.runtime.sendMessage(cmd)) as
    | { ok: boolean; snapshot?: TabSessionSnapshot | null }
    | undefined;
  return resp?.snapshot ?? null;
}

function triggerLocalBlobDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

interface TreeNode {
  name: string;
  fullPath: string;
  entry?: Entry;
  children: Map<string, TreeNode>;
}

function buildTree(entries: Entry[]): TreeNode {
  const root: TreeNode = { name: '', fullPath: '', children: new Map() };
  for (const entry of entries) {
    let curr = root;
    for (let i = 0; i < entry.pathSegments.length; i++) {
      const seg = entry.pathSegments[i];
      const fullPath = entry.pathSegments.slice(0, i + 1).join('/');
      let next = curr.children.get(seg);
      if (!next) {
        next = { name: seg, fullPath, children: new Map() };
        curr.children.set(seg, next);
      }
      if (i === entry.pathSegments.length - 1) {
        next.entry = entry;
      }
      curr = next;
    }
  }
  return root;
}

export const App: React.FC = () => {
  const [snapshot, setSnapshot] = useState<TabSessionSnapshot | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('flat');
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [showBatchConfirm, setShowBatchConfirm] = useState(false);
  const [directPermGranted, setDirectPermGranted] = useState(false);
  const [passcode, setPasscode] = useState('');

  useEffect(() => {
    void sendPanelCommand({ type: 'PANEL_GET_SNAPSHOT' }).then((snap) => {
      if (snap) setSnapshot(snap);
    });
    void hasOptionalDirectDownloadPermission().then(setDirectPermGranted);

    if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
      const listener = (message: { type?: string; snapshot?: TabSessionSnapshot }) => {
        if (message?.type === 'SNAPSHOT_UPDATED' && message.snapshot) {
          setSnapshot((prev) => {
            if (!prev || prev.tabId === message.snapshot!.tabId) {
              return message.snapshot!;
            }
            return prev;
          });
        }
      };
      chrome.runtime.onMessage.addListener(listener);
      return () => chrome.runtime.onMessage.removeListener(listener);
    }
    return undefined;
  }, []);

  const filteredEntries = useMemo(() => {
    if (!snapshot) return [];
    const q = query.trim().toLowerCase();
    return snapshot.entries.filter((e) => {
      if (typeFilter === 'file' && e.kind !== 'file') return false;
      if (typeFilter === 'dir' && e.kind !== 'dir') return false;
      if (
        typeFilter !== 'all' &&
        typeFilter !== 'file' &&
        typeFilter !== 'dir'
      ) {
        if (e.kind !== 'file') return false;
        if (classifyFileType(e.name) !== typeFilter) return false;
      }
      if (!q) return true;
      const displayPath = formatDisplayPath(e.pathSegments).toLowerCase();
      return e.name.toLowerCase().includes(q) || displayPath.includes(q);
    });
  }, [snapshot, query, typeFilter]);

  const filteredFiles = useMemo(
    () => filteredEntries.filter((e) => e.kind === 'file'),
    [filteredEntries],
  );

  const allFilteredSelected =
    filteredFiles.length > 0 &&
    filteredFiles.every((e) => selectedKeys.has(e.entryKey));

  const toggleSelectAllFiltered = () => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        for (const f of filteredFiles) next.delete(f.entryKey);
      } else {
        for (const f of filteredFiles) next.add(f.entryKey);
      }
      return next;
    });
  };

  const invertSelectFiltered = () => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      for (const f of filteredFiles) {
        if (next.has(f.entryKey)) next.delete(f.entryKey);
        else next.add(f.entryKey);
      }
      return next;
    });
  };

  const selectedEntries = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.entries.filter(
      (e) => e.kind === 'file' && selectedKeys.has(e.entryKey),
    );
  }, [snapshot, selectedKeys]);

  const sameDirPath = useMemo(() => {
    if (selectedEntries.length === 0) return null;
    const first = selectedEntries[0].parentPath.join('\0');
    const allSame = selectedEntries.every((e) => e.parentPath.join('\0') === first);
    return allSame ? selectedEntries[0].parentPath : null;
  }, [selectedEntries]);

  const treeRoot = useMemo(() => buildTree(filteredEntries), [filteredEntries]);

  const tabId = snapshot?.tabId;
  const run = snapshot?.run ?? null;

  const toggleSelect = (entryKey: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(entryKey)) next.delete(entryKey);
      else next.add(entryKey);
      return next;
    });
  };

  const handleExport = (format: 'json' | 'csv') => {
    if (!snapshot || !run) return;
    const tempStore = new ShareIndexStore(snapshot.tabId, {
      tabId: snapshot.tabId,
      run: snapshot.run,
      entries: snapshot.entries,
      evidences: snapshot.evidences,
      seenBatchIds: [],
      downloadStates: snapshot.downloadStates,
      observedAt: snapshot.observedAt,
    });
    const ts = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    if (format === 'json') {
      const payload = JSON.stringify(tempStore.exportJson(), null, 2);
      triggerLocalBlobDownload(
        `quark-share-${run.shareKey}-${ts}.json`,
        payload,
        'application/json;charset=utf-8',
      );
    } else {
      const csv = tempStore.exportCsv();
      triggerLocalBlobDownload(
        `quark-share-${run.shareKey}-${ts}.csv`,
        `\uFEFF${csv}`,
        'text/csv;charset=utf-8',
      );
    }
  };

  const handleGrantDirectPermission = async () => {
    const granted = await requestOptionalDirectDownloadPermission();
    setDirectPermGranted(granted);
  };

  const handleBatchSubmit = async (mode: 'OFFICIAL_DOM' | 'DIRECT_API') => {
    if (typeof tabId !== 'number' || selectedEntries.length === 0) return;
    setShowBatchConfirm(false);
    const updated = await sendPanelCommand({
      type: 'PANEL_REQUEST_BATCH_DOWNLOAD',
      tabId,
      dirPath: sameDirPath ?? [],
      entryKeys: selectedEntries.map((e) => e.entryKey),
      mode,
      passcode: passcode.trim() || undefined,
    });
    if (updated) setSnapshot(updated);
  };

  const renderEntryRow = (entry: Entry, indentLevel = 0) => {
    const intent = snapshot?.downloadStates[entry.entryKey];
    const displayPath =
      viewMode === 'flat' ? formatDisplayPath(entry.pathSegments) : entry.name;
    const isSaveOnly = entry.capability === 'SAVE_ONLY' && !intent;
    const isDisabled =
      entry.kind === 'dir' ||
      isSaveOnly ||
      entry.ambiguous ||
      intent?.status === 'PENDING';

    return (
      <div
        key={entry.entryKey}
        className="qse-row"
        style={{ paddingLeft: `${8 + indentLevel * 14}px` }}
      >
        <div className="qse-row-main">
          {entry.kind === 'file' ? (
            <input
              type="checkbox"
              checked={selectedKeys.has(entry.entryKey)}
              onChange={() => toggleSelect(entry.entryKey)}
              aria-label={`选择 ${entry.name}`}
            />
          ) : (
            <span className="qse-kind-badge">目录</span>
          )}
          <div className="qse-name-wrap">
            <div className="qse-name" title={formatDisplayPath(entry.pathSegments)}>
              {displayPath}
            </div>
            <div className="qse-meta">
              {entry.sizeLabel ? <span>{entry.sizeLabel}</span> : null}
              {entry.modifiedLabel ? <span>{entry.modifiedLabel}</span> : null}
              {entry.ambiguous ? <span className="qse-warn-text">身份待确认</span> : null}
              {intent?.officialFeedback ? (
                <span className="qse-feedback">{intent.officialFeedback}</span>
              ) : null}
            </div>
          </div>
        </div>
        {entry.kind === 'file' ? (
          isSaveOnly ? (
            <span className="qse-pill-muted">官网提供转存</span>
          ) : (
            <div className="qse-actions">
              <button
                type="button"
                className="qse-btn qse-btn-sm"
                disabled={isDisabled}
                onClick={async () => {
                  if (typeof tabId !== 'number') return;
                  const updated = await sendPanelCommand({
                    type: 'PANEL_REQUEST_DOWNLOAD',
                    tabId,
                    entryKey: entry.entryKey,
                  });
                  if (updated) setSnapshot(updated);
                }}
              >
                {actionButtonLabel(entry, intent)}
              </button>
              {directPermGranted ? (
                <button
                  type="button"
                  className="qse-btn qse-btn-sm qse-btn-primary"
                  disabled={intent?.status === 'PENDING'}
                  onClick={async () => {
                    if (typeof tabId !== 'number') return;
                    const updated = await sendPanelCommand({
                      type: 'PANEL_REQUEST_BATCH_DOWNLOAD',
                      tabId,
                      dirPath: entry.parentPath,
                      entryKeys: [entry.entryKey],
                      mode: 'DIRECT_API',
                      passcode: passcode.trim() || undefined,
                    });
                    if (updated) setSnapshot(updated);
                  }}
                >
                  直下
                </button>
              ) : null}
            </div>
          )
        ) : null}
      </div>
    );
  };

  const renderTree = (node: TreeNode, depth = 0): React.ReactNode => {
    const children = Array.from(node.children.values()).sort((a, b) => {
      const aDir = a.entry?.kind === 'dir' || a.children.size > 0;
      const bDir = b.entry?.kind === 'dir' || b.children.size > 0;
      if (aDir !== bDir) return aDir ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });

    return children.map((child) => (
      <React.Fragment key={child.fullPath}>
        {child.entry ? (
          renderEntryRow(child.entry, depth)
        ) : (
          <div className="qse-tree-folder" style={{ paddingLeft: `${8 + depth * 14}px` }}>
            {child.name}/
          </div>
        )}
        {child.children.size > 0 ? renderTree(child, depth + 1) : null}
      </React.Fragment>
    ));
  };

  return (
    <div className="qse-root">
      <header className="qse-header">
        <div className="qse-title-row">
          <h1 className="qse-title">Quark Share Explorer</h1>
          {run ? (
            <span className={`qse-status qse-status-${run.state.toLowerCase()}`}>
              {stateLabel(run.state)}
            </span>
          ) : null}
        </div>
        {run ? (
          <div className="qse-sub">
            <span>分享 {run.shareKey}</span>
            <span>更新 {new Date(snapshot!.observedAt).toLocaleTimeString()}</span>
          </div>
        ) : (
          <div className="qse-sub">请打开一个夸克网盘分享页面（https://pan.quark.cn/s/*）</div>
        )}
      </header>

      {snapshot && run ? (
        <>
          <section className="qse-summary">
            <div>
              已发现 {snapshot.fileCount} 个文件 · {snapshot.dirCount} 个目录
              {snapshot.pendingDirCount > 0
                ? ` · 待扫 ${snapshot.pendingDirCount} 个目录`
                : ''}
            </div>
            <div className="qse-actions">
              {run.state === 'SCANNING' ? (
                <button
                  type="button"
                  className="qse-btn"
                  onClick={async () => {
                    if (typeof tabId !== 'number') return;
                    const updated = await sendPanelCommand({ type: 'PANEL_PAUSE', tabId });
                    if (updated) setSnapshot(updated);
                  }}
                >
                  暂停
                </button>
              ) : null}
              {run.state === 'PAUSED' ? (
                <button
                  type="button"
                  className="qse-btn"
                  onClick={async () => {
                    if (typeof tabId !== 'number') return;
                    const updated = await sendPanelCommand({ type: 'PANEL_RESUME', tabId });
                    if (updated) setSnapshot(updated);
                  }}
                >
                  继续
                </button>
              ) : null}
              {run.state === 'PARTIAL' && snapshot.pendingDirCount > 0 ? (
                <button
                  type="button"
                  className="qse-btn qse-btn-primary"
                  onClick={async () => {
                    if (typeof tabId !== 'number') return;
                    const updated = await sendPanelCommand({
                      type: 'PANEL_CONTINUE_REMAINING',
                      tabId,
                    });
                    if (updated) setSnapshot(updated);
                  }}
                >
                  继续扫描剩余
                </button>
              ) : null}
              <button
                type="button"
                className="qse-btn"
                onClick={async () => {
                  if (typeof tabId !== 'number') return;
                  const updated = await sendPanelCommand({ type: 'PANEL_REFRESH', tabId });
                  if (updated) setSnapshot(updated);
                }}
              >
                刷新
              </button>
              <button
                type="button"
                className="qse-btn"
                onClick={async () => {
                  if (typeof tabId !== 'number') return;
                  setSelectedKeys(new Set());
                  const updated = await sendPanelCommand({ type: 'PANEL_CLEAR_INDEX', tabId });
                  if (updated) setSnapshot(updated);
                }}
              >
                清除索引
              </button>
            </div>
          </section>

          {run.errorCode ? (
            <div className="qse-banner qse-banner-warn">
              <div>{run.errorMessage || ERROR_HINTS[run.errorCode]}</div>
            </div>
          ) : null}

          {run.incompleteDirs.length > 0 ? (
            <div className="qse-banner qse-banner-info">
              <div>未完成目录（{run.incompleteDirs.length}）：</div>
              <ul>
                {run.incompleteDirs.map((d, idx) => (
                  <li key={`${d.pathSegments.join('/')}-${idx}`}>
                    {formatDisplayPath(d.pathSegments) || '/'} — {d.reasonMessage}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <section className="qse-toolbar">
            <input
              type="search"
              className="qse-search"
              placeholder="搜索文件名或完整路径"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <select
              className="qse-select"
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value as TypeFilter)}
            >
              <option value="all">全部类型</option>
              <option value="file">仅文件</option>
              <option value="dir">仅目录</option>
              <option value="doc">文档</option>
              <option value="image">图片</option>
              <option value="video">视频</option>
              <option value="archive">压缩包</option>
              <option value="other">其他</option>
            </select>
            <div className="qse-view-toggle">
              <button
                type="button"
                className={`qse-btn ${viewMode === 'flat' ? 'qse-btn-active' : ''}`}
                onClick={() => setViewMode('flat')}
              >
                平铺
              </button>
              <button
                type="button"
                className={`qse-btn ${viewMode === 'tree' ? 'qse-btn-active' : ''}`}
                onClick={() => setViewMode('tree')}
              >
                树形
              </button>
            </div>
            <div className="qse-export-group">
              <button
                type="button"
                className="qse-btn"
                onClick={() => handleExport('json')}
              >
                导出 JSON
              </button>
              <button
                type="button"
                className="qse-btn"
                onClick={() => handleExport('csv')}
              >
                导出 CSV
              </button>
            </div>
          </section>

          {filteredFiles.length > 0 ? (
            <section className="qse-batch-bar">
              <label className="qse-select-all">
                <input
                  type="checkbox"
                  checked={allFilteredSelected}
                  onChange={toggleSelectAllFiltered}
                />
                <span>
                  全选当前 ({filteredFiles.length})
                  {selectedEntries.length > 0 ? ` · 已选 ${selectedEntries.length}` : ''}
                </span>
              </label>
              <div className="qse-actions">
                <button
                  type="button"
                  className="qse-btn"
                  onClick={invertSelectFiltered}
                >
                  反选
                </button>
                {selectedEntries.length > 0 ? (
                  <>
                    <button
                      type="button"
                      className="qse-btn qse-btn-primary"
                      onClick={() => setShowBatchConfirm(true)}
                    >
                      批量下载 ({selectedEntries.length})
                    </button>
                    <button
                      type="button"
                      className="qse-btn"
                      onClick={() => setSelectedKeys(new Set())}
                    >
                      清空选择
                    </button>
                  </>
                ) : null}
              </div>
            </section>
          ) : null}

          {showBatchConfirm ? (
            <section className="qse-confirm-box">
              <div className="qse-confirm-title">
                确认批量下载（共 {selectedEntries.length} 个文件）
              </div>
              <ul className="qse-confirm-list">
                {selectedEntries.slice(0, 10).map((e) => (
                  <li key={e.entryKey}>{formatDisplayPath(e.pathSegments)}</li>
                ))}
                {selectedEntries.length > 10 ? (
                  <li>其余 {selectedEntries.length - 10} 个文件已省略显示</li>
                ) : null}
              </ul>
              <div className="qse-confirm-controls">
                <button
                  type="button"
                  className="qse-btn"
                  disabled={!sameDirPath}
                  title={
                    sameDirPath
                      ? '在官网页面勾选并点击多选下载按钮'
                      : '官网多选仅支持同一目录下的文件'
                  }
                  onClick={() => handleBatchSubmit('OFFICIAL_DOM')}
                >
                  官网同目录多选下载
                </button>

                {directPermGranted ? (
                  <div className="qse-direct-group">
                    <input
                      type="text"
                      className="qse-passcode"
                      placeholder="提取码（无则留空）"
                      value={passcode}
                      onChange={(e) => setPasscode(e.target.value)}
                    />
                    <button
                      type="button"
                      className="qse-btn qse-btn-primary"
                      onClick={() => handleBatchSubmit('DIRECT_API')}
                    >
                      批量直下到本地
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="qse-btn qse-btn-primary"
                    onClick={handleGrantDirectPermission}
                  >
                    启用批量直下权限
                  </button>
                )}

                <button
                  type="button"
                  className="qse-btn"
                  onClick={() => setShowBatchConfirm(false)}
                >
                  关闭
                </button>
              </div>
            </section>
          ) : null}

          <main className="qse-list">
            {filteredEntries.length === 0 ? (
              <div className="qse-empty">当前筛选条件下暂无条目</div>
            ) : viewMode === 'flat' ? (
              filteredEntries.map((entry) => renderEntryRow(entry))
            ) : (
              renderTree(treeRoot)
            )}
          </main>
        </>
      ) : null}
    </div>
  );
};
