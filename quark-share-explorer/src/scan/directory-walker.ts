import {
  DEFAULT_SCAN_BUDGET,
  ERROR_HINTS,
  serializePathKey,
  type CompletionBasis,
  type DirBlockedMessage,
  type DirectoryEvidence,
  type DirFinishedMessage,
  type Entry,
  type ScanBatchMessage,
  type ScanBudget,
  type ScanErrorCode,
} from '../shared/types';
import type { SharePageAdapter } from '../content/share-adapter';

export interface WalkerEmitCallbacks {
  onBatch: (msg: ScanBatchMessage) => void;
  onDirFinished: (msg: DirFinishedMessage) => void;
  onDirBlocked: (msg: DirBlockedMessage) => void;
}

export interface WalkerOptions {
  runId: string;
  tabId: number;
  shareKey: string;
  epoch: number;
  adapter: SharePageAdapter;
  callbacks: WalkerEmitCallbacks;
  budget?: Partial<ScanBudget>;
  initialQueue?: string[][];
  completedDirs?: string[];
  now?: () => number;
}

export class DirectoryWalker {
  private readonly runId: string;
  private readonly tabId: number;
  private readonly shareKey: string;
  private readonly epoch: number;
  private readonly adapter: SharePageAdapter;
  private readonly callbacks: WalkerEmitCallbacks;
  private readonly budget: ScanBudget;
  private readonly now: () => number;

  private queue: string[][] = [];
  private visitedPaths = new Set<string>();
  private enqueuedPaths = new Set<string>();
  private totalDiscoveredEntries = 0;
  private batchSeq = 0;
  private paused = false;
  private stopped = false;
  private startedAtMs = 0;
  private pauseWaiters: Array<() => void> = [];

  constructor(options: WalkerOptions) {
    this.runId = options.runId;
    this.tabId = options.tabId;
    this.shareKey = options.shareKey;
    this.epoch = options.epoch;
    this.adapter = options.adapter;
    this.callbacks = options.callbacks;
    this.budget = { ...DEFAULT_SCAN_BUDGET, ...options.budget };
    this.now = options.now ?? (() => Date.now());

    if (options.completedDirs) {
      for (const p of options.completedDirs) {
        this.visitedPaths.add(p);
      }
    }

    const seed = options.initialQueue && options.initialQueue.length > 0 ? options.initialQueue : [[]];
    for (const dir of seed) {
      const key = serializePathKey(dir);
      if (!this.visitedPaths.has(key) && !this.enqueuedPaths.has(key)) {
        this.queue.push([...dir]);
        this.enqueuedPaths.add(key);
      }
    }
  }

  public pause(): void {
    this.paused = true;
  }

  public resume(): void {
    this.paused = false;
    const waiters = this.pauseWaiters.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
  }

  public stop(): void {
    this.stopped = true;
    this.resume();
  }

  public getQueueSnapshot(): string[][] {
    return this.queue.map((p) => [...p]);
  }

  public async run(): Promise<void> {
    this.startedAtMs = this.now();

    while (this.queue.length > 0) {
      if (this.stopped) return;
      await this.waitIfPaused();
      if (this.stopped) return;

      if (this.isBudgetExceeded()) {
        const currentDir = this.queue[0];
        this.emitBlocked(currentDir, 'SCAN_LIMIT', ERROR_HINTS.SCAN_LIMIT, 'PARTIAL');
        return;
      }

      const dirPath = this.queue.shift()!;
      const dirKey = serializePathKey(dirPath);

      if (this.visitedPaths.has(dirKey)) {
        continue;
      }

      const ok = await this.processDirectoryWithRetry(dirPath);
      if (!ok) {
        // Fatal share-level block stops the walker immediately
        return;
      }
    }
  }

  private async processDirectoryWithRetry(dirPath: string[]): Promise<boolean> {
    let attempts = 0;
    const maxAttempts = 1 + this.budget.maxDirRetries;

    while (attempts < maxAttempts) {
      attempts += 1;
      const result = await this.processDirectoryOnce(dirPath);
      if (result === 'DONE') {
        return true;
      }
      if (result === 'FATAL_STOP') {
        return false;
      }
      if (result === 'RETRYABLE_FAIL' && attempts < maxAttempts) {
        continue;
      }
      // Retries exhausted -> record blocked/partial and move on
      this.emitBlocked(dirPath, 'LOAD_TIMEOUT', ERROR_HINTS.LOAD_TIMEOUT, 'PARTIAL');
      return true;
    }
    return true;
  }

  private async processDirectoryOnce(
    dirPath: string[],
  ): Promise<'DONE' | 'RETRYABLE_FAIL' | 'FATAL_STOP'> {
    if (this.stopped) return 'FATAL_STOP';

    const navigated = await this.adapter.navigateToPath(dirPath);
    if (!navigated) {
      return 'RETRYABLE_FAIL';
    }

    const ready = await this.adapter.waitForListReady(5000);
    const inspection = this.adapter.inspectPage(this.shareKey);

    if (
      inspection.pageState === 'SHARE_EXPIRED' ||
      inspection.pageState === 'ACCESS_REQUIRED' ||
      inspection.pageState === 'LAYOUT_CHANGED'
    ) {
      const code: ScanErrorCode = inspection.errorCode ?? inspection.pageState;
      this.emitBlocked(dirPath, code, inspection.errorMessage ?? ERROR_HINTS[code], 'BLOCKED');
      return 'FATAL_STOP';
    }

    if (!ready || inspection.pageState === 'LOADING') {
      return 'RETRYABLE_FAIL';
    }

    if (!this.pathsEqual(inspection.breadcrumbs, dirPath)) {
      this.emitBlocked(dirPath, 'NAV_MISMATCH', ERROR_HINTS.NAV_MISMATCH, 'PARTIAL');
      return 'DONE';
    }

    const dirKey = serializePathKey(dirPath);
    this.visitedPaths.add(dirKey);

    if (inspection.isExplicitEmpty) {
      const evidence: DirectoryEvidence = {
        pathSegments: [...dirPath],
        pathKey: dirKey,
        discoveredCount: 0,
        siteTotalCount: 0,
        siteTotalScope: 'DIRECTORY',
        completionBasis: 'EXPLICIT_EMPTY',
        status: 'COMPLETE',
        observedAt: new Date().toISOString(),
      };
      this.callbacks.onDirFinished({
        type: 'DIR_FINISHED',
        runId: this.runId,
        tabId: this.tabId,
        shareKey: this.shareKey,
        epoch: this.epoch,
        evidence,
        remainingQueue: this.getQueueSnapshot(),
      });
      return 'DONE';
    }

    const dirEntries = new Map<string, Entry>();
    let consumedLastPage = false;
    let budgetHit = false;

    // Loop over pages (or single page if no pagination)
    for (let pageGuard = 0; pageGuard < 200; pageGuard++) {
      if (this.stopped) return 'FATAL_STOP';
      await this.waitIfPaused();
      if (this.stopped) return 'FATAL_STOP';

      // Collect EVERY virtual scroll viewport BEFORE scrolling down
      let stableScrollSteps = 0;
      for (let scrollGuard = 0; scrollGuard < 500; scrollGuard++) {
        const visible = this.adapter.readVisibleRows(this.shareKey, dirPath);
        const newEntries: Entry[] = [];

        for (const snap of visible) {
          if (!dirEntries.has(snap.entry.entryKey)) {
            dirEntries.set(snap.entry.entryKey, snap.entry);
            newEntries.push(snap.entry);
            this.totalDiscoveredEntries += 1;

            if (snap.entry.kind === 'dir') {
              const subPath = [...snap.entry.pathSegments];
              const subKey = serializePathKey(subPath);
              if (this.visitedPaths.has(subKey)) {
                // Cycle protection
                continue;
              }
              if (!this.enqueuedPaths.has(subKey)) {
                this.queue.push(subPath);
                this.enqueuedPaths.add(subKey);
              }
            }
          }
        }

        if (newEntries.length > 0) {
          this.emitChunkedBatches(dirPath, newEntries);
          stableScrollSteps = 0;
        } else {
          stableScrollSteps += 1;
        }

        if (this.isBudgetExceeded()) {
          budgetHit = true;
          break;
        }

        if (this.adapter.canScrollFurther()) {
          const moved = await this.adapter.scrollDownStep();
          if (!moved && stableScrollSteps >= 2) {
            break;
          }
        } else {
          break;
        }
      }

      if (budgetHit) break;

      const pageCheck = this.adapter.inspectPage(this.shareKey);
      if (pageCheck.hasLoadMore) {
        const prevCount = dirEntries.size;
        const clicked = await this.adapter.clickLoadMore();
        if (!clicked) break;
        await this.adapter.waitForListReady(4000);
        const afterRows = this.adapter.readVisibleRows(this.shareKey, dirPath);
        const hasAnyNew = afterRows.some((r) => !dirEntries.has(r.entry.entryKey));
        if (!hasAnyNew && dirEntries.size === prevCount) {
          break;
        }
        continue;
      }

      if (pageCheck.hasNextPage) {
        const clicked = await this.adapter.clickNextPage();
        if (!clicked) break;
        await this.adapter.waitForListReady(4000);
        continue;
      }

      // No next page and no load-more remaining after consuming current page
      if (pageGuard > 0) {
        consumedLastPage = true;
      }
      break;
    }

    if (budgetHit) {
      this.emitBlocked(dirPath, 'SCAN_LIMIT', ERROR_HINTS.SCAN_LIMIT, 'PARTIAL');
      return 'FATAL_STOP';
    }

    // Determine completion evidence strictly
    const finalInspection = this.adapter.inspectPage(this.shareKey);
    const siteTotal = finalInspection.siteTotal;
    let completionBasis: CompletionBasis = 'NO_EVIDENCE';

    if (
      siteTotal &&
      siteTotal.scope === 'DIRECTORY' &&
      siteTotal.count === dirEntries.size
    ) {
      completionBasis = 'SITE_TOTAL_MATCH';
    } else if (consumedLastPage && (!siteTotal || siteTotal.scope !== 'DIRECTORY')) {
      completionBasis = 'LAST_PAGE_CONSUMED';
    }

    const status = completionBasis === 'NO_EVIDENCE' ? 'PARTIAL' : 'COMPLETE';

    const evidence: DirectoryEvidence = {
      pathSegments: [...dirPath],
      pathKey: dirKey,
      discoveredCount: dirEntries.size,
      siteTotalCount: siteTotal?.count,
      siteTotalScope: siteTotal?.scope,
      completionBasis,
      status,
      reasonCode: status === 'PARTIAL' ? 'LOAD_TIMEOUT' : undefined,
      reasonMessage:
        status === 'PARTIAL'
          ? '站点未提供可验证的逐目录总数或末页依据，结果标记为部分完成。'
          : undefined,
      observedAt: new Date().toISOString(),
    };

    this.callbacks.onDirFinished({
      type: 'DIR_FINISHED',
      runId: this.runId,
      tabId: this.tabId,
      shareKey: this.shareKey,
      epoch: this.epoch,
      evidence,
      remainingQueue: this.getQueueSnapshot(),
    });

    return 'DONE';
  }

  private emitChunkedBatches(dirPath: string[], entries: Entry[]): void {
    const chunkSize = Math.max(1, this.budget.batchChunkSize);
    const chunkTotal = Math.ceil(entries.length / chunkSize);

    for (let i = 0; i < chunkTotal; i++) {
      this.batchSeq += 1;
      const slice = entries.slice(i * chunkSize, (i + 1) * chunkSize);
      this.callbacks.onBatch({
        type: 'SCAN_BATCH',
        runId: this.runId,
        tabId: this.tabId,
        shareKey: this.shareKey,
        epoch: this.epoch,
        batchId: `${this.runId}:${this.epoch}:${this.batchSeq}`,
        dirPath: [...dirPath],
        entries: slice,
        chunkIndex: i,
        chunkTotal,
      });
    }
  }

  private emitBlocked(
    dirPath: string[],
    reasonCode: ScanErrorCode,
    reasonMessage: string,
    status: 'PARTIAL' | 'BLOCKED',
  ): void {
    const evidence: DirectoryEvidence = {
      pathSegments: [...dirPath],
      pathKey: serializePathKey(dirPath),
      discoveredCount: 0,
      completionBasis: 'NO_EVIDENCE',
      status,
      reasonCode,
      reasonMessage,
      observedAt: new Date().toISOString(),
    };
    this.callbacks.onDirBlocked({
      type: 'DIR_BLOCKED',
      runId: this.runId,
      tabId: this.tabId,
      shareKey: this.shareKey,
      epoch: this.epoch,
      evidence,
      remainingQueue: this.getQueueSnapshot(),
    });
  }

  private isBudgetExceeded(): boolean {
    if (this.totalDiscoveredEntries >= this.budget.maxEntries) {
      return true;
    }
    if (this.now() - this.startedAtMs >= this.budget.maxDurationMs) {
      return true;
    }
    return false;
  }

  private async waitIfPaused(): Promise<void> {
    if (!this.paused) return;
    await new Promise<void>((resolve) => {
      this.pauseWaiters.push(resolve);
    });
  }

  private pathsEqual(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
}
