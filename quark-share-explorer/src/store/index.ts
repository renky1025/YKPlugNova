import {
  ADAPTER_VERSION,
  EXPORT_SCHEMA_VERSION,
  formatDisplayPath,
  makeEntryKey,
  serializePathKey,
  type ActionResultMessage,
  type DirBlockedMessage,
  type DirectoryEvidence,
  type DirFinishedMessage,
  type DownloadIntent,
  type Entry,
  type IncompleteDirRecord,
  type MessageEnvelope,
  type RunState,
  type ScanBatchMessage,
  type ScanErrorCode,
  type ScanRun,
  type TabSessionSnapshot,
} from '../shared/types';

export interface SerializedTabIndexState {
  tabId: number;
  run: ScanRun | null;
  entries: Entry[];
  evidences: DirectoryEvidence[];
  seenBatchIds: string[];
  downloadStates: Record<string, DownloadIntent>;
  observedAt: string;
}

export interface JsonExportPayload {
  schemaVersion: string;
  observedAt: string;
  shareKey: string;
  completion: RunState;
  incompleteDirs: IncompleteDirRecord[];
  entries: Array<{
    path: string;
    pathSegments: string[];
    name: string;
    kind: Entry['kind'];
    publicId: string | null;
    sizeLabel: string | null;
    sizeBytes: number | null;
    modifiedLabel: string | null;
    scanStatus: RunState;
  }>;
}

const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;

/**
 * Neutralizes spreadsheet formula injection (CSV injection) and applies RFC 4180 quoting.
 */
export function escapeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }
  let text = String(value);
  if (FORMULA_TRIGGER_RE.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export class ShareIndexStore {
  private readonly tabId: number;
  private run: ScanRun | null = null;
  private entries = new Map<string, Entry>();
  private fallbackPathSignatures = new Map<string, string>();
  private evidences = new Map<string, DirectoryEvidence>();
  private seenBatchIds = new Set<string>();
  private downloadStates = new Map<string, DownloadIntent>();
  private observedAt = new Date().toISOString();

  constructor(tabId: number, initial?: SerializedTabIndexState) {
    this.tabId = tabId;
    if (initial) {
      this.restore(initial);
    }
  }

  public startRun(params: {
    runId: string;
    shareKey: string;
    epoch: number;
    scanMode?: 'FOREGROUND' | 'ISOLATED_TAB';
    scannerTabId?: number;
    preserveEntries?: boolean;
    resumeQueue?: string[][];
    completedDirs?: string[];
  }): ScanRun {
    const now = new Date().toISOString();
    const isSameSharePreserve =
      params.preserveEntries && this.run && this.run.shareKey === params.shareKey;

    if (!isSameSharePreserve) {
      this.entries.clear();
      this.fallbackPathSignatures.clear();
      this.evidences.clear();
      this.seenBatchIds.clear();
      this.downloadStates.clear();
    } else {
      // Clear stale in-flight download intents across epoch change
      this.downloadStates.clear();
    }

    this.run = {
      runId: params.runId,
      tabId: this.tabId,
      shareKey: params.shareKey,
      epoch: params.epoch,
      adapterVersion: ADAPTER_VERSION,
      state: 'SCANNING',
      queue: params.resumeQueue ? params.resumeQueue.map((p) => [...p]) : [[]],
      completedDirs: params.completedDirs ? [...params.completedDirs] : [],
      incompleteDirs: isSameSharePreserve && this.run ? [...this.run.incompleteDirs] : [],
      startedAt: now,
      updatedAt: now,
      scanMode: params.scanMode ?? 'FOREGROUND',
      scannerTabId: params.scannerTabId,
    };
    this.observedAt = now;
    return this.run;
  }

  public clear(): void {
    this.run = null;
    this.entries.clear();
    this.fallbackPathSignatures.clear();
    this.evidences.clear();
    this.seenBatchIds.clear();
    this.downloadStates.clear();
    this.observedAt = new Date().toISOString();
  }

  public getRun(): ScanRun | null {
    return this.run;
  }

  public isEnvelopeValid(env: MessageEnvelope): boolean {
    if (!this.run) return false;
    return (
      env.tabId === this.tabId &&
      env.shareKey === this.run.shareKey &&
      env.runId === this.run.runId &&
      env.epoch === this.run.epoch
    );
  }

  public ingestBatch(msg: ScanBatchMessage): { accepted: boolean; added: number } {
    if (!this.isEnvelopeValid(msg)) {
      return { accepted: false, added: 0 };
    }
    if (this.seenBatchIds.has(msg.batchId)) {
      return { accepted: false, added: 0 };
    }
    this.seenBatchIds.add(msg.batchId);

    let added = 0;
    const now = new Date().toISOString();

    for (const raw of msg.entries) {
      const entryKey =
        raw.entryKey ||
        makeEntryKey(raw.shareKey, raw.pathSegments, raw.kind, raw.publicId);

      const fallbackSig = `${raw.shareKey}\0${raw.pathSegments.join('\0')}\0${raw.kind}`;
      const existingKeyForPath = this.fallbackPathSignatures.get(fallbackSig);

      const normalized: Entry = {
        ...raw,
        entryKey,
        parentPath: [...raw.parentPath],
        pathSegments: [...raw.pathSegments],
        observedAt: raw.observedAt || now,
      };

      if (existingKeyForPath && existingKeyForPath !== entryKey) {
        // Two distinct identities at the exact same path & kind -> mark both ambiguous if lacking publicId
        const existingEntry = this.entries.get(existingKeyForPath);
        if (existingEntry && (!existingEntry.publicId || !normalized.publicId)) {
          existingEntry.ambiguous = true;
          normalized.ambiguous = true;
        }
      } else {
        this.fallbackPathSignatures.set(fallbackSig, entryKey);
      }

      const prev = this.entries.get(entryKey);
      if (!prev) {
        added += 1;
      }
      this.entries.set(entryKey, normalized);
    }

    if (this.run) {
      this.run.updatedAt = now;
    }
    this.observedAt = now;
    return { accepted: true, added };
  }

  public ingestDirFinished(msg: DirFinishedMessage): boolean {
    if (!this.isEnvelopeValid(msg) || !this.run) {
      return false;
    }
    const now = new Date().toISOString();
    const ev: DirectoryEvidence = {
      ...msg.evidence,
      pathSegments: [...msg.evidence.pathSegments],
      pathKey: msg.evidence.pathKey || serializePathKey(msg.evidence.pathSegments),
      observedAt: msg.evidence.observedAt || now,
    };

    // Invariant: cannot be COMPLETE without valid completion basis
    if (ev.status === 'COMPLETE' && ev.completionBasis === 'NO_EVIDENCE') {
      ev.status = 'PARTIAL';
    }

    this.evidences.set(ev.pathKey, ev);
    this.run.queue = msg.remainingQueue.map((p) => [...p]);

    if (ev.status === 'COMPLETE') {
      if (!this.run.completedDirs.includes(ev.pathKey)) {
        this.run.completedDirs.push(ev.pathKey);
      }
      this.run.incompleteDirs = this.run.incompleteDirs.filter(
        (d) => serializePathKey(d.pathSegments) !== ev.pathKey,
      );
    } else {
      this.upsertIncompleteDir({
        pathSegments: ev.pathSegments,
        reasonCode: ev.reasonCode ?? 'LOAD_TIMEOUT',
        reasonMessage: ev.reasonMessage ?? '缺少目录扫描完成证据，结果可能不完整。',
      });
    }

    this.recomputeRunState();
    this.run.updatedAt = now;
    this.observedAt = now;
    return true;
  }

  public ingestDirBlocked(msg: DirBlockedMessage): boolean {
    if (!this.isEnvelopeValid(msg) || !this.run) {
      return false;
    }
    const now = new Date().toISOString();
    const ev: DirectoryEvidence = {
      ...msg.evidence,
      pathSegments: [...msg.evidence.pathSegments],
      pathKey: msg.evidence.pathKey || serializePathKey(msg.evidence.pathSegments),
      status: msg.evidence.status === 'COMPLETE' ? 'PARTIAL' : msg.evidence.status,
      observedAt: msg.evidence.observedAt || now,
    };

    this.evidences.set(ev.pathKey, ev);
    this.run.queue = msg.remainingQueue.map((p) => [...p]);
    this.upsertIncompleteDir({
      pathSegments: ev.pathSegments,
      reasonCode: ev.reasonCode ?? 'ACCESS_REQUIRED',
      reasonMessage: ev.reasonMessage ?? '该目录受阻，未能完成采集。',
    });

    if (ev.reasonCode) {
      this.run.errorCode = ev.reasonCode;
      this.run.errorMessage = ev.reasonMessage;
    }

    // Fatal share-level blocks transition immediately
    if (
      ev.reasonCode === 'SHARE_EXPIRED' ||
      ev.reasonCode === 'ACCESS_REQUIRED' ||
      ev.reasonCode === 'LAYOUT_CHANGED'
    ) {
      this.run.state = 'BLOCKED';
    } else if (ev.reasonCode === 'SCAN_LIMIT') {
      this.run.state = 'PARTIAL';
    } else {
      this.recomputeRunState();
    }

    this.run.updatedAt = now;
    this.observedAt = now;
    return true;
  }

  public setRunError(code: ScanErrorCode, message: string, state: RunState = 'BLOCKED'): void {
    if (!this.run) return;
    this.run.errorCode = code;
    this.run.errorMessage = message;
    this.run.state = state;
    this.run.updatedAt = new Date().toISOString();
    this.observedAt = this.run.updatedAt;
  }

  public setPaused(paused: boolean): void {
    if (!this.run) return;
    if (paused && this.run.state === 'SCANNING') {
      this.run.state = 'PAUSED';
    } else if (!paused && this.run.state === 'PAUSED') {
      this.run.state = 'SCANNING';
    }
    this.run.updatedAt = new Date().toISOString();
  }

  public recordDownloadIntent(intent: DownloadIntent): boolean {
    if (!this.run) return false;
    if (
      intent.tabId !== this.tabId ||
      intent.shareKey !== this.run.shareKey ||
      intent.epoch !== this.run.epoch
    ) {
      return false;
    }
    this.downloadStates.set(intent.entryKey, { ...intent });
    return true;
  }

  public applyActionResult(msg: ActionResultMessage): boolean {
    if (!this.isEnvelopeValid(msg)) {
      return false;
    }
    const existing = this.downloadStates.get(msg.entryKey);
    if (existing && existing.intentId === msg.intentId) {
      existing.status = msg.status;
      existing.officialFeedback = msg.officialFeedback;
      existing.timestamp = msg.timestamp;
      this.downloadStates.set(msg.entryKey, existing);
      return true;
    }
    return false;
  }

  public getEntry(entryKey: string): Entry | undefined {
    return this.entries.get(entryKey);
  }

  public getSnapshot(): TabSessionSnapshot {
    const entries = Array.from(this.entries.values());
    let fileCount = 0;
    let dirCount = 0;
    for (const e of entries) {
      if (e.kind === 'file') fileCount += 1;
      else dirCount += 1;
    }

    const downloadObj: Record<string, DownloadIntent> = {};
    for (const [k, v] of this.downloadStates.entries()) {
      downloadObj[k] = { ...v };
    }

    return {
      tabId: this.tabId,
      run: this.run
        ? {
            ...this.run,
            queue: this.run.queue.map((q) => [...q]),
            completedDirs: [...this.run.completedDirs],
            incompleteDirs: this.run.incompleteDirs.map((d) => ({
              ...d,
              pathSegments: [...d.pathSegments],
            })),
          }
        : null,
      entries,
      evidences: Array.from(this.evidences.values()),
      downloadStates: downloadObj,
      fileCount,
      dirCount,
      pendingDirCount: this.run ? this.run.queue.length : 0,
      observedAt: this.observedAt,
    };
  }

  public exportJson(): JsonExportPayload {
    const completion: RunState = this.run ? this.run.state : 'IDLE';
    const shareKey = this.run ? this.run.shareKey : '';
    const incompleteDirs = this.run
      ? this.run.incompleteDirs.map((d) => ({
          pathSegments: [...d.pathSegments],
          reasonCode: d.reasonCode,
          reasonMessage: d.reasonMessage,
        }))
      : [];

    const entries = Array.from(this.entries.values()).map((e) => ({
      path: formatDisplayPath(e.pathSegments),
      pathSegments: [...e.pathSegments],
      name: e.name,
      kind: e.kind,
      publicId: e.publicId ?? null,
      sizeLabel: e.sizeLabel || null,
      sizeBytes: typeof e.sizeBytes === 'number' ? e.sizeBytes : null,
      modifiedLabel: e.modifiedLabel ?? null,
      scanStatus: completion,
    }));

    return {
      schemaVersion: EXPORT_SCHEMA_VERSION,
      observedAt: this.observedAt,
      shareKey,
      completion,
      incompleteDirs,
      entries,
    };
  }

  public exportCsv(): string {
    const completion: RunState = this.run ? this.run.state : 'IDLE';
    const header = [
      'path',
      'name',
      'kind',
      'sizeLabel',
      'sizeBytes',
      'modifiedLabel',
      'scanStatus',
      'incompleteNote',
    ].join(',');

    const incompleteSummary =
      this.run && this.run.incompleteDirs.length > 0
        ? this.run.incompleteDirs
            .map((d) => `${formatDisplayPath(d.pathSegments) || '/'}:${d.reasonCode}`)
            .join('; ')
        : '';

    const rows = Array.from(this.entries.values()).map((e) =>
      [
        escapeCsvCell(formatDisplayPath(e.pathSegments)),
        escapeCsvCell(e.name),
        escapeCsvCell(e.kind),
        escapeCsvCell(e.sizeLabel || ''),
        escapeCsvCell(typeof e.sizeBytes === 'number' ? e.sizeBytes : ''),
        escapeCsvCell(e.modifiedLabel ?? ''),
        escapeCsvCell(completion),
        escapeCsvCell(completion === 'COMPLETE' ? '' : incompleteSummary),
      ].join(','),
    );

    return [header, ...rows].join('\r\n');
  }

  public serialize(): SerializedTabIndexState {
    const downloadObj: Record<string, DownloadIntent> = {};
    for (const [k, v] of this.downloadStates.entries()) {
      downloadObj[k] = { ...v };
    }
    return {
      tabId: this.tabId,
      run: this.run,
      entries: Array.from(this.entries.values()),
      evidences: Array.from(this.evidences.values()),
      seenBatchIds: Array.from(this.seenBatchIds),
      downloadStates: downloadObj,
      observedAt: this.observedAt,
    };
  }

  public restore(data: SerializedTabIndexState): void {
    this.run = data.run;
    this.entries.clear();
    this.fallbackPathSignatures.clear();
    for (const e of data.entries) {
      this.entries.set(e.entryKey, e);
      const fallbackSig = `${e.shareKey}\0${e.pathSegments.join('\0')}\0${e.kind}`;
      this.fallbackPathSignatures.set(fallbackSig, e.entryKey);
    }
    this.evidences.clear();
    for (const ev of data.evidences) {
      this.evidences.set(ev.pathKey, ev);
    }
    this.seenBatchIds = new Set(data.seenBatchIds);
    this.downloadStates.clear();
    for (const [k, v] of Object.entries(data.downloadStates)) {
      this.downloadStates.set(k, v);
    }
    this.observedAt = data.observedAt;
  }

  private upsertIncompleteDir(record: IncompleteDirRecord): void {
    if (!this.run) return;
    const key = serializePathKey(record.pathSegments);
    const idx = this.run.incompleteDirs.findIndex(
      (d) => serializePathKey(d.pathSegments) === key,
    );
    if (idx >= 0) {
      this.run.incompleteDirs[idx] = record;
    } else {
      this.run.incompleteDirs.push(record);
    }
  }

  private recomputeRunState(): void {
    if (!this.run) return;
    if (this.run.state === 'PAUSED') return;

    if (this.run.queue.length > 0) {
      this.run.state = 'SCANNING';
      return;
    }

    // Queue is empty: COMPLETE ONLY if every visited directory has COMPLETE evidence
    // and there are zero unresolved incompleteDirs.
    const allEvidences = Array.from(this.evidences.values());
    const hasAtLeastRootEvidence = allEvidences.length > 0;
    const allComplete =
      hasAtLeastRootEvidence &&
      allEvidences.every(
        (ev) => ev.status === 'COMPLETE' && ev.completionBasis !== 'NO_EVIDENCE',
      ) &&
      this.run.incompleteDirs.length === 0;

    this.run.state = allComplete ? 'COMPLETE' : 'PARTIAL';
  }
}
