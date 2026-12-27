import { describe, expect, it } from 'vitest';
import { QuarkDomShareAdapter } from '../src/content/share-adapter';
import { DirectoryWalker } from '../src/scan/directory-walker';
import { OfficialActionExecutor } from '../src/download/official-action';
import { ShareIndexStore, escapeCsvCell } from '../src/store/index';
import {
  CoordinatorService,
  type CoordinatorHost,
  type SessionStorageLike,
} from '../src/background/coordinator';
import { parseQuarkShareUrl } from '../src/shared/url';
import { formatDisplayPath, type CoordinatorToContentCommand } from '../src/shared/types';
import {
  SyntheticQuarkPage,
  createOwnSampleTree,
  type MockNode,
} from './fixtures/synthetic-quark-page';

class MemorySessionStorage implements SessionStorageLike {
  public data: Record<string, unknown> = {};
  async get(keys: string | string[]): Promise<Record<string, unknown>> {
    const list = Array.isArray(keys) ? keys : [keys];
    const out: Record<string, unknown> = {};
    for (const k of list) {
      if (k in this.data) out[k] = structuredClone(this.data[k]);
    }
    return out;
  }
  async set(items: Record<string, unknown>): Promise<void> {
    for (const [k, v] of Object.entries(items)) {
      this.data[k] = structuredClone(v);
    }
  }
  async remove(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) delete this.data[k];
  }
}

describe('Quark Share Explorer Acceptance Suite (T01 - T09)', () => {
  it('URL parser separates shareKey and folderFid from hash fragment route', () => {
    const parsed = parseQuarkShareUrl(
      'https://pan.quark.cn/s/149459cce082#/list/share/67a7804d4ba74a72a17a1b010222d412',
    );
    expect(parsed.isQuarkShare).toBe(true);
    expect(parsed.shareKey).toBe('149459cce082');
    expect(parsed.fragmentRoute).toBe('#/list/share/67a7804d4ba74a72a17a1b010222d412');
    expect(parsed.folderFid).toBe('67a7804d4ba74a72a17a1b010222d412');

    const invalid = parseQuarkShareUrl('https://example.com/s/abc123');
    expect(invalid.isQuarkShare).toBe(false);
  });

  it('Quark global-checkbox layout: rows with checkbox and bottom download button are READY and isolate single-file selection', async () => {
    const page = new SyntheticQuarkPage(document, {
      tree: [
        { name: 'song1.wav', kind: 'file', publicId: 's1', capability: 'UNAVAILABLE' },
        { name: 'song2.wav', kind: 'file', publicId: 's2', capability: 'UNAVAILABLE' },
      ],
      allowBatchDownload: true,
    });

    // Pre-check both rows (just like Quark's default select-all state in the screenshot)
    document.querySelectorAll<HTMLInputElement>('tbody input[type="checkbox"]').forEach((cb) => {
      cb.checked = true;
    });

    const adapter = new QuarkDomShareAdapter(document);
    const rows = adapter.readVisibleRows('149459cce082', []);
    expect(rows[0].entry.capability).toBe('READY');
    expect(rows[1].entry.capability).toBe('READY');

    const executor = new OfficialActionExecutor(adapter, 0);
    const res = await executor.executeSingle({
      intentId: 'dl_song2',
      runId: 'r1',
      tabId: 1,
      shareKey: '149459cce082',
      epoch: 1,
      entryKey: rows[1].entry.entryKey,
      targetPathSegments: ['song2.wav'],
      targetName: 'song2.wav',
      targetKind: 'file',
      targetPublicId: 's2',
      status: 'PENDING',
      timestamp: new Date().toISOString(),
    });

    expect(res.status).toBe('SUBMITTED');
    // Only song2.wav should have been downloaded, not song1.wav
    expect(page.clickedDownloads).toEqual([{ path: 'song2.wav', publicId: 's2' }]);
  });

  it('T01 & T02: Auto read-only discovery with 0 clicks, 3-level tree, duplicate names, and empty dir', async () => {
    const page = new SyntheticQuarkPage(document, {
      tree: createOwnSampleTree(),
      exposeDirectoryTotal: true,
    });
    const adapter = new QuarkDomShareAdapter(document);
    const store = new ShareIndexStore(1);
    store.startRun({ runId: 'run1', shareKey: 'shareA', epoch: 1 });

    const walker = new DirectoryWalker({
      runId: 'run1',
      tabId: 1,
      shareKey: 'shareA',
      epoch: 1,
      adapter,
      callbacks: {
        onBatch: (m) => store.ingestBatch(m),
        onDirFinished: (m) => store.ingestDirFinished(m),
        onDirBlocked: (m) => store.ingestDirBlocked(m),
      },
    });

    await walker.run();

    // T01: zero official download/save actions triggered during scan
    expect(page.clickedDownloads).toHaveLength(0);
    expect(page.clickedSaves).toHaveLength(0);

    // T02: exact 4 file paths, dirs counted separately, duplicate readme.txt preserved
    const snap = store.getSnapshot();
    expect(snap.run?.state).toBe('COMPLETE');
    expect(snap.fileCount).toBe(4);
    expect(snap.dirCount).toBe(5); // docs, assets, empty, docs/v1, docs/v2

    const filePaths = snap.entries
      .filter((e) => e.kind === 'file')
      .map((e) => formatDisplayPath(e.pathSegments))
      .sort();

    expect(filePaths).toEqual([
      'assets/example.zip',
      'docs/v1/readme.txt',
      'docs/v2/readme.txt',
      '设计说明.pdf',
    ]);
  });

  it('T03: 100 files in 20-row virtual list with pagination yields exactly 100 files; no evidence => PARTIAL', async () => {
    const items: MockNode[] = Array.from({ length: 100 }, (_, i) => ({
      name: `file-${String(i + 1).padStart(3, '0')}.bin`,
      kind: 'file',
      publicId: `fid_${i + 1}`,
      sizeLabel: `${i + 1} KB`,
      capability: 'READY',
    }));

    // Part A: with pagination (pageSize=50, viewportSize=20) and directory total evidence
    new SyntheticQuarkPage(document, {
      tree: items,
      pageSize: 50,
      viewportSize: 20,
      exposeDirectoryTotal: true,
    });
    const adapter = new QuarkDomShareAdapter(document);
    const store = new ShareIndexStore(2);
    store.startRun({ runId: 'run100', shareKey: 'share100', epoch: 1 });

    const walker = new DirectoryWalker({
      runId: 'run100',
      tabId: 2,
      shareKey: 'share100',
      epoch: 1,
      adapter,
      callbacks: {
        onBatch: (m) => store.ingestBatch(m),
        onDirFinished: (m) => store.ingestDirFinished(m),
        onDirBlocked: (m) => store.ingestDirBlocked(m),
      },
    });
    await walker.run();

    const snap = store.getSnapshot();
    expect(snap.fileCount).toBe(100);
    expect(snap.run?.state).toBe('COMPLETE');

    // Part B: single page with NO total evidence -> must remain PARTIAL, never COMPLETE
    new SyntheticQuarkPage(document, {
      tree: items.slice(0, 15),
      pageSize: 50,
      viewportSize: 15,
      exposeDirectoryTotal: false,
    });
    const storePartial = new ShareIndexStore(3);
    storePartial.startRun({ runId: 'runNoEv', shareKey: 'shareNoEv', epoch: 1 });
    const walkerPartial = new DirectoryWalker({
      runId: 'runNoEv',
      tabId: 3,
      shareKey: 'shareNoEv',
      epoch: 1,
      adapter: new QuarkDomShareAdapter(document),
      callbacks: {
        onBatch: (m) => storePartial.ingestBatch(m),
        onDirFinished: (m) => storePartial.ingestDirFinished(m),
        onDirBlocked: (m) => storePartial.ingestDirBlocked(m),
      },
    });
    await walkerPartial.run();

    expect(storePartial.getSnapshot().fileCount).toBe(15);
    expect(storePartial.getSnapshot().run?.state).toBe('PARTIAL');
  });

  it('T04: Duplicate SCAN_BATCH is idempotent and stale epoch after refresh is rejected', () => {
    const store = new ShareIndexStore(4);
    store.startRun({ runId: 'r1', shareKey: 's1', epoch: 1 });

    const batch = {
      type: 'SCAN_BATCH' as const,
      runId: 'r1',
      tabId: 4,
      shareKey: 's1',
      epoch: 1,
      batchId: 'r1:1:1',
      dirPath: [],
      chunkIndex: 0,
      chunkTotal: 1,
      entries: [
        {
          entryKey: 'id:s1\0f1',
          shareKey: 's1',
          parentPath: [],
          pathSegments: ['a.txt'],
          name: 'a.txt',
          kind: 'file' as const,
          publicId: 'f1',
          sizeLabel: '1 KB',
          capability: 'READY' as const,
          observedAt: new Date().toISOString(),
        },
      ],
    };

    expect(store.ingestBatch(batch).accepted).toBe(true);
    expect(store.ingestBatch(batch).accepted).toBe(false); // duplicate rejected
    expect(store.getSnapshot().fileCount).toBe(1);

    // Refresh increments epoch to 2
    store.startRun({ runId: 'r2', shareKey: 's1', epoch: 2 });
    expect(store.getSnapshot().fileCount).toBe(0);

    // Late message from epoch 1 must not write into epoch 2
    expect(
      store.ingestBatch({ ...batch, batchId: 'r1:1:2' }).accepted,
    ).toBe(false);
    expect(store.getSnapshot().fileCount).toBe(0);
  });

  it('T05: Share switch, ACCESS_REQUIRED, SHARE_EXPIRED, and LAYOUT_CHANGED isolate state cleanly', async () => {
    const storage = new MemorySessionStorage();
    const sent: CoordinatorToContentCommand[] = [];
    const host: CoordinatorHost = {
      storage,
      sendToTab: async (_t, cmd) => {
        sent.push(cmd);
      },
      setBadge: async () => {},
      broadcastSnapshot: () => {},
      hasDirectDownloadPermission: async () => false,
    };
    const coord = new CoordinatorService(host);

    // Share A ready
    await coord.handlePageContext(10, {
      type: 'PAGE_CONTEXT',
      shareKey: 'shareA',
      fragmentRoute: '',
      pageState: 'READY',
    });
    expect(sent[0]?.type).toBe('CMD_START_SCAN');

    // Switch to Share B with ACCESS_REQUIRED
    const snapB = await coord.handlePageContext(10, {
      type: 'PAGE_CONTEXT',
      shareKey: 'shareB',
      fragmentRoute: '',
      pageState: 'ACCESS_REQUIRED',
    });
    expect(snapB.run?.shareKey).toBe('shareB');
    expect(snapB.run?.state).toBe('BLOCKED');
    expect(snapB.run?.errorCode).toBe('ACCESS_REQUIRED');
    expect(snapB.entries).toHaveLength(0);

    // DOM adapter detects SHARE_EXPIRED and LAYOUT_CHANGED without crashing
    const page = new SyntheticQuarkPage(document, { tree: [], mode: 'SHARE_EXPIRED' });
    const adapter = new QuarkDomShareAdapter(document);
    expect(adapter.inspectPage('shareC').pageState).toBe('SHARE_EXPIRED');

    page.setMode('LAYOUT_CHANGED');
    expect(adapter.inspectPage('shareC').pageState).toBe('LAYOUT_CHANGED');
  });

  it('T06: Clicking second readme.txt navigates accurately and rapid double-click triggers only 1 action', async () => {
    const page = new SyntheticQuarkPage(document, {
      tree: createOwnSampleTree(),
    });
    const adapter = new QuarkDomShareAdapter(document);
    const executor = new OfficialActionExecutor(adapter, 2000);

    const intent = {
      intentId: 'dl_1',
      runId: 'r1',
      tabId: 1,
      shareKey: 'shareA',
      epoch: 1,
      entryKey: 'id:shareA\0fid_readme_v2',
      targetPathSegments: ['docs', 'v2', 'readme.txt'],
      targetName: 'readme.txt',
      targetKind: 'file' as const,
      targetPublicId: 'fid_readme_v2',
      status: 'PENDING' as const,
      timestamp: new Date().toISOString(),
    };

    const [res1, res2] = await Promise.all([
      executor.executeSingle(intent),
      executor.executeSingle({ ...intent, intentId: 'dl_2' }),
    ]);

    expect(res1.status).toBe('SUBMITTED');
    expect(res2.status).toBe('PENDING'); // debounced / locked
    expect(page.clickedDownloads).toEqual([
      { path: 'docs/v2/readme.txt', publicId: 'fid_readme_v2' },
    ]);
  });

  it('T07: NEEDS_USER, NEEDS_CLIENT, SAVE_ONLY, and UNKNOWN return honest statuses', async () => {
    const page = new SyntheticQuarkPage(document, {
      tree: [
        { name: 'user.pdf', kind: 'file', publicId: 'u1', capability: 'NEEDS_USER' },
        { name: 'client.mkv', kind: 'file', publicId: 'c1', capability: 'NEEDS_CLIENT' },
        { name: 'save.txt', kind: 'file', publicId: 's1', capability: 'SAVE_ONLY' },
        { name: 'unk.zip', kind: 'file', publicId: 'k1', capability: 'READY', feedbackAttr: 'unknown' },
      ],
    });
    const adapter = new QuarkDomShareAdapter(document);
    const executor = new OfficialActionExecutor(adapter, 0);

    const base = {
      runId: 'r1',
      tabId: 1,
      shareKey: 'shareX',
      epoch: 1,
      targetKind: 'file' as const,
      status: 'PENDING' as const,
      timestamp: new Date().toISOString(),
    };

    const rUser = await executor.executeSingle({
      ...base,
      intentId: 'i1',
      entryKey: 'id:shareX\0u1',
      targetPathSegments: ['user.pdf'],
      targetName: 'user.pdf',
      targetPublicId: 'u1',
    });
    expect(rUser.status).toBe('NEEDS_USER');

    const rClient = await executor.executeSingle({
      ...base,
      intentId: 'i2',
      entryKey: 'id:shareX\0c1',
      targetPathSegments: ['client.mkv'],
      targetName: 'client.mkv',
      targetPublicId: 'c1',
    });
    expect(rClient.status).toBe('NEEDS_CLIENT');

    const rSave = await executor.executeSingle({
      ...base,
      intentId: 'i3',
      entryKey: 'id:shareX\0s1',
      targetPathSegments: ['save.txt'],
      targetName: 'save.txt',
      targetPublicId: 's1',
    });
    expect(rSave.status).toBe('UNAVAILABLE');
    expect(page.clickedSaves).toHaveLength(0); // never auto-saves!

    const rUnk = await executor.executeSingle({
      ...base,
      intentId: 'i4',
      entryKey: 'id:shareX\0k1',
      targetPathSegments: ['unk.zip'],
      targetName: 'unk.zip',
      targetPublicId: 'k1',
    });
    expect(rUnk.status).toBe('UNKNOWN');
  });

  it('T08: Budget limit stops as PARTIAL and survives service worker restart via session storage', async () => {
    const tree: MockNode[] = Array.from({ length: 10 }, (_, i) => ({
      name: `item-${i}.txt`,
      kind: 'file',
      publicId: `f_${i}`,
      capability: 'READY',
    }));
    new SyntheticQuarkPage(document, { tree, viewportSize: 3, pageSize: 10 });

    const storage = new MemorySessionStorage();
    const host: CoordinatorHost = {
      storage,
      sendToTab: async () => {},
      setBadge: async () => {},
      broadcastSnapshot: () => {},
      hasDirectDownloadPermission: async () => false,
    };

    const coord1 = new CoordinatorService(host);
    await coord1.handlePageContext(7, {
      type: 'PAGE_CONTEXT',
      shareKey: 'shareBudget',
      fragmentRoute: '',
      pageState: 'READY',
    });

    const snap1 = await coord1.handlePanelCommand({ type: 'PANEL_GET_SNAPSHOT', tabId: 7 });
    const run1 = snap1!.run!;

    const walker = new DirectoryWalker({
      runId: run1.runId,
      tabId: 7,
      shareKey: 'shareBudget',
      epoch: run1.epoch,
      adapter: new QuarkDomShareAdapter(document),
      budget: { maxEntries: 5 },
      callbacks: {
        onBatch: (m) => void coord1.handleContentMessage(7, m),
        onDirFinished: (m) => void coord1.handleContentMessage(7, m),
        onDirBlocked: (m) => void coord1.handleContentMessage(7, m),
      },
    });
    await walker.run();
    await new Promise((r) => setTimeout(r, 30));

    // Simulate MV3 Service Worker sleep -> brand new CoordinatorService reading same session storage
    const coord2 = new CoordinatorService(host);
    const restored = await coord2.handlePanelCommand({ type: 'PANEL_GET_SNAPSHOT', tabId: 7 });
    expect(restored?.run?.state).toBe('PARTIAL');
    expect(restored?.run?.errorCode).toBe('SCAN_LIMIT');
    expect(restored?.fileCount).toBeGreaterThanOrEqual(5);
  });

  it('T09: CSV neutralizes formula injection & quotes commas/quotes/newlines; clear removes all residual state', async () => {
    expect(escapeCsvCell('=HYPERLINK("http://evil")')).toBe('"\'=HYPERLINK(""http://evil"")"');
    expect(escapeCsvCell('+1+1')).toBe("'+1+1");
    expect(escapeCsvCell('-cmd')).toBe("'-cmd");
    expect(escapeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(escapeCsvCell('a,b\n"c"')).toBe('"a,b\n""c"""');

    const storage = new MemorySessionStorage();
    const host: CoordinatorHost = {
      storage,
      sendToTab: async () => {},
      setBadge: async () => {},
      broadcastSnapshot: () => {},
      hasDirectDownloadPermission: async () => false,
    };
    const coord = new CoordinatorService(host);
    await coord.handlePageContext(9, {
      type: 'PAGE_CONTEXT',
      shareKey: 'shareCsv',
      fragmentRoute: '',
      pageState: 'READY',
    });

    const store = await coord.getStore(9);
    const run = store.getRun()!;
    store.ingestBatch({
      type: 'SCAN_BATCH',
      runId: run.runId,
      tabId: 9,
      shareKey: 'shareCsv',
      epoch: run.epoch,
      batchId: 'b1',
      dirPath: [],
      chunkIndex: 0,
      chunkTotal: 1,
      entries: [
        {
          entryKey: 'id:shareCsv\0x1',
          shareKey: 'shareCsv',
          parentPath: [],
          pathSegments: ['=1+1, "quote"\nline.txt'],
          name: '=1+1, "quote"\nline.txt',
          kind: 'file',
          publicId: 'x1',
          sizeLabel: '1 KB',
          capability: 'READY',
          observedAt: new Date().toISOString(),
        },
      ],
    });

    const csv = store.exportCsv();
    expect(csv).toContain('"\'=1+1, ""quote""\nline.txt"');

    const json = store.exportJson();
    expect(json.schemaVersion).toBe('1.0');
    expect(json.entries[0].name).toBe('=1+1, "quote"\nline.txt');

    // Clear index leaves zero residual data in store & session storage
    const cleared = await coord.handlePanelCommand({ type: 'PANEL_CLEAR_INDEX', tabId: 9 });
    expect(cleared?.entries).toHaveLength(0);
    expect(cleared?.run).toBeNull();
    expect(storage.data['qse_tab_9']).toBeUndefined();
  });
});
