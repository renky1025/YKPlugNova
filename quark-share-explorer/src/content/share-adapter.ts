import {
  ADAPTER_VERSION,
  makeEntryKey,
  type DownloadCapability,
  type Entry,
  type EntryKind,
  type PageAccessState,
  type ScanErrorCode,
} from '../shared/types';

export interface ColumnMap {
  nameIndex: number;
  sizeIndex: number | null;
  modifiedIndex: number | null;
}

export interface AdapterRowSnapshot {
  entry: Entry;
  rowElement: HTMLElement;
}

export interface SiteTotalInfo {
  count: number;
  scope: 'DIRECTORY' | 'SHARE_ROOT' | 'UNKNOWN';
}

export interface PageInspection {
  pageState: PageAccessState;
  errorCode?: ScanErrorCode;
  errorMessage?: string;
  breadcrumbs: string[];
  isExplicitEmpty: boolean;
  siteTotal?: SiteTotalInfo;
  hasNextPage: boolean;
  hasLoadMore: boolean;
  columns: ColumnMap | null;
}

export interface SharePageAdapter {
  readonly version: string;
  inspectPage(shareKey: string): PageInspection;
  readVisibleRows(shareKey: string, currentPath: string[]): AdapterRowSnapshot[];
  getScrollContainer(): HTMLElement | null;
  canScrollFurther(): boolean;
  scrollDownStep(): Promise<boolean>;
  clickNextPage(): Promise<boolean>;
  clickLoadMore(): Promise<boolean>;
  enterDirectory(dirName: string, publicId?: string): Promise<boolean>;
  navigateToPath(targetSegments: string[]): Promise<boolean>;
  waitForListReady(timeoutMs?: number): Promise<boolean>;
  findRowForEntry(entry: {
    shareKey: string;
    pathSegments: string[];
    name: string;
    kind: EntryKind;
    publicId?: string;
  }): { status: 'FOUND'; row: HTMLElement } | { status: 'AMBIGUOUS' } | { status: 'NOT_FOUND' };
  detectRowCapability(row: HTMLElement): {
    capability: DownloadCapability;
    downloadButton?: HTMLElement;
    saveButton?: HTMLElement;
    checkbox?: HTMLElement;
    usesGlobalDownload?: boolean;
  };
  uncheckAllRows(): void;
  findRowWithScroll(entry: {
    shareKey: string;
    pathSegments: string[];
    name: string;
    kind: EntryKind;
    publicId?: string;
  }): Promise<
    { status: 'FOUND'; row: HTMLElement } | { status: 'AMBIGUOUS' } | { status: 'NOT_FOUND' }
  >;
  highlightElement(el: HTMLElement, message?: string): void;
  getBatchDownloadButton(): HTMLElement | null;
  detectPostClickPrompt?(): 'NEEDS_CLIENT' | 'NEEDS_USER' | null;
}

const NAME_HEADER_RE = /^(文件名|名称|文件|name|file\s*name)$/i;
const SIZE_HEADER_RE = /^(大小|文件大小|size)$/i;
const TIME_HEADER_RE = /^(修改时间|修改日期|更新时间|时间|日期|modified|updated)$/i;

const EXPIRED_TEXT_RE = /(分享已失效|分享链接已失效|已取消分享|来晚了|链接不存在|分享已过期)/;
const ACCESS_TEXT_RE = /(请输入提取码|提取码|请先登录|登录后查看|验证提取码|扫码登录)/;
const CLIENT_TEXT_RE = /(请使用夸克客户端|打开夸克客户端|下载夸克网盘客户端|客户端下载)/;
const EMPTY_TEXT_RE = /(暂无文件|空文件夹|此文件夹为空|没有文件|暂无数据)/;
const TOTAL_COUNT_RE = /(?:共|总计|全部)\s*(\d+)\s*(?:个文件|项|个项目|个)/;

function isElementVisible(el: Element | null): el is HTMLElement {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
  const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
  if (style && (style.display === 'none' || style.visibility === 'hidden')) {
    return false;
  }
  return true;
}

function normalizeText(el: Element | null | undefined): string {
  if (!el) return '';
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim();
}

export function parseSizeToBytes(label: string): number | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(B|KB|K|MB|M|GB|G|TB|T)\s*$/i.exec(label);
  if (!m) return undefined;
  const num = Number.parseFloat(m[1]);
  if (!Number.isFinite(num)) return undefined;
  const unit = m[2].toUpperCase();
  const mult: Record<string, number> = {
    B: 1,
    K: 1024,
    KB: 1024,
    M: 1024 ** 2,
    MB: 1024 ** 2,
    G: 1024 ** 3,
    GB: 1024 ** 3,
    T: 1024 ** 4,
    TB: 1024 ** 4,
  };
  return Math.round(num * (mult[unit] ?? 1));
}

export class QuarkDomShareAdapter implements SharePageAdapter {
  public readonly version = ADAPTER_VERSION;
  private readonly doc: Document;

  constructor(doc: Document = document) {
    this.doc = doc;
  }

  public inspectPage(_shareKey: string): PageInspection {
    const bodyText = normalizeText(this.doc.body);

    if (EXPIRED_TEXT_RE.test(bodyText) && !this.findTableContainer()) {
      return {
        pageState: 'SHARE_EXPIRED',
        errorCode: 'SHARE_EXPIRED',
        errorMessage: '分享链接已失效或已取消。',
        breadcrumbs: [],
        isExplicitEmpty: false,
        hasNextPage: false,
        hasLoadMore: false,
        columns: null,
      };
    }

    if (this.hasAccessGate(bodyText)) {
      return {
        pageState: 'ACCESS_REQUIRED',
        errorCode: 'ACCESS_REQUIRED',
        errorMessage: '需要登录或输入提取码。',
        breadcrumbs: [],
        isExplicitEmpty: false,
        hasNextPage: false,
        hasLoadMore: false,
        columns: null,
      };
    }

    if (this.isLoadingIndicatorVisible()) {
      return {
        pageState: 'LOADING',
        breadcrumbs: this.readBreadcrumbs(),
        isExplicitEmpty: false,
        hasNextPage: false,
        hasLoadMore: false,
        columns: this.resolveColumns(),
      };
    }

    const columns = this.resolveColumns();
    const isExplicitEmpty = this.detectExplicitEmpty();

    if (!columns && !isExplicitEmpty) {
      return {
        pageState: 'LAYOUT_CHANGED',
        errorCode: 'LAYOUT_CHANGED',
        errorMessage: '未识别到语义表头与文件列表结构。',
        breadcrumbs: this.readBreadcrumbs(),
        isExplicitEmpty: false,
        hasNextPage: false,
        hasLoadMore: false,
        columns: null,
      };
    }

    return {
      pageState: 'READY',
      breadcrumbs: this.readBreadcrumbs(),
      isExplicitEmpty,
      siteTotal: this.readSiteTotal(),
      hasNextPage: Boolean(this.findNextPageButton()),
      hasLoadMore: Boolean(this.findLoadMoreButton()),
      columns,
    };
  }

  public readVisibleRows(shareKey: string, currentPath: string[]): AdapterRowSnapshot[] {
    const columns = this.resolveColumns();
    if (!columns) return [];

    const rowEls = this.findDataRows();
    const now = new Date().toISOString();
    const result: AdapterRowSnapshot[] = [];

    for (const row of rowEls) {
      const cells = this.getRowCells(row);
      const nameCell =
        cells[columns.nameIndex] ??
        row.querySelector('[data-col="name"], [data-field="name"]');
      if (!nameCell) continue;

      const nameEl =
        nameCell.querySelector('[data-file-name], .file-name, .filename-text, a, span') ??
        nameCell;
      const rawName = (nameEl.getAttribute('data-file-name') ?? nameEl.textContent ?? '').trim();
      if (!rawName) continue;

      const kind = this.detectRowKind(row, nameCell);
      const publicId =
        row.getAttribute('data-fid') ??
        row.getAttribute('data-file-id') ??
        row.getAttribute('data-row-key') ??
        undefined;

      const sizeCell =
        columns.sizeIndex !== null
          ? cells[columns.sizeIndex]
          : row.querySelector('[data-col="size"]');
      const sizeLabel = kind === 'dir' ? '' : normalizeText(sizeCell);
      const sizeBytes = sizeLabel ? parseSizeToBytes(sizeLabel) : undefined;

      const modCell =
        columns.modifiedIndex !== null
          ? cells[columns.modifiedIndex]
          : row.querySelector('[data-col="modified"]');
      const modifiedLabel = normalizeText(modCell) || undefined;

      const pathSegments = [...currentPath, rawName];
      const entryKey = makeEntryKey(shareKey, pathSegments, kind, publicId);
      const { capability } = this.detectRowCapability(row);

      result.push({
        rowElement: row,
        entry: {
          entryKey,
          shareKey,
          parentPath: [...currentPath],
          pathSegments,
          name: rawName,
          kind,
          publicId: publicId || undefined,
          sizeLabel,
          sizeBytes,
          modifiedLabel,
          capability,
          observedAt: now,
        },
      });
    }

    return result;
  }

  public getScrollContainer(): HTMLElement | null {
    const explicit = this.doc.querySelector<HTMLElement>(
      '[data-scroll-container], .ant-table-body, .virtual-list-container',
    );
    if (explicit) return explicit;

    // Walk up from the table/tbody to find the real scrollable container on Quark
    const anchor = this.doc.querySelector<HTMLElement>('tbody') ?? this.findTableContainer();
    let curr: HTMLElement | null = anchor;
    while (curr && curr !== this.doc.body) {
      const style = window.getComputedStyle ? window.getComputedStyle(curr) : null;
      const overflowY = style?.overflowY ?? '';
      const scrollableStyle = overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
      if (curr.scrollHeight > curr.clientHeight + 4 && (scrollableStyle || curr.clientHeight > 0)) {
        return curr;
      }
      curr = curr.parentElement;
    }

    const docEl = this.doc.scrollingElement as HTMLElement | null;
    if (docEl && docEl.scrollHeight > docEl.clientHeight + 4) {
      return docEl;
    }
    return anchor;
  }

  public canScrollFurther(): boolean {
    const el = this.getScrollContainer();
    if (!el) return false;
    return el.scrollTop + el.clientHeight < el.scrollHeight - 2;
  }

  public async scrollDownStep(): Promise<boolean> {
    const el = this.getScrollContainer();
    if (!el) return false;
    const beforeTop = el.scrollTop;
    const beforeHeight = el.scrollHeight;
    const step = Math.max(el.clientHeight * 0.85, 240);
    el.scrollTop = Math.min(el.scrollTop + step, el.scrollHeight);
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
    if (el === this.doc.scrollingElement) {
      window.dispatchEvent(new Event('scroll'));
    }

    // Wait briefly for virtual list or infinite scroll to render new rows
    await new Promise((r) => setTimeout(r, 120));
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 8) {
      // Near bottom: give Quark infinite-scroll API a short window to append more items
      for (let i = 0; i < 4; i++) {
        if (el.scrollHeight > beforeHeight) break;
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    return el.scrollTop > beforeTop || el.scrollHeight > beforeHeight;
  }

  public async clickNextPage(): Promise<boolean> {
    const btn = this.findNextPageButton();
    if (!btn) return false;
    btn.click();
    await new Promise((r) => setTimeout(r, 80));
    return true;
  }

  public async clickLoadMore(): Promise<boolean> {
    const btn = this.findLoadMoreButton();
    if (!btn) return false;
    btn.click();
    await new Promise((r) => setTimeout(r, 80));
    return true;
  }

  public async enterDirectory(dirName: string, publicId?: string): Promise<boolean> {
    const rows = this.findDataRows();
    const columns = this.resolveColumns();
    if (!columns) return false;

    for (const row of rows) {
      const fid =
        row.getAttribute('data-fid') ??
        row.getAttribute('data-file-id') ??
        row.getAttribute('data-row-key');
      const cells = this.getRowCells(row);
      const nameCell = cells[columns.nameIndex];
      if (!nameCell) continue;
      const nameEl =
        nameCell.querySelector('[data-file-name], .file-name, .filename-text, a, span') ??
        nameCell;
      const rowName = (nameEl.getAttribute('data-file-name') ?? nameEl.textContent ?? '').trim();

      const matched =
        (publicId && fid === publicId) ||
        (!publicId && rowName === dirName && this.detectRowKind(row, nameCell) === 'dir');
      if (matched) {
        const trigger =
          nameCell.querySelector<HTMLElement>('a, button, [role="button"], .file-name') ??
          (nameEl as HTMLElement);
        trigger.click();
        await new Promise((r) => setTimeout(r, 80));
        return true;
      }
    }
    return false;
  }

  public async navigateToPath(targetSegments: string[]): Promise<boolean> {
    const current = this.readBreadcrumbs();
    if (this.pathsEqual(current, targetSegments)) {
      return true;
    }

    // Find deepest common prefix in breadcrumbs and click it
    let commonLen = 0;
    while (
      commonLen < current.length &&
      commonLen < targetSegments.length &&
      current[commonLen] === targetSegments[commonLen]
    ) {
      commonLen += 1;
    }

    const crumbEls = this.findBreadcrumbElements();
    if (crumbEls.length === 0) {
      return targetSegments.length === 0;
    }

    // Crumb 0 is root ("全部文件"), crumb i corresponds to segment i - 1
    const targetCrumbIndex = Math.min(commonLen, crumbEls.length - 1);
    const crumbToClick = crumbEls[targetCrumbIndex];
    if (crumbToClick && current.length > commonLen) {
      crumbToClick.click();
      await this.waitForListReady(4000);
    }

    // Walk forward segment by segment
    for (let i = commonLen; i < targetSegments.length; i++) {
      const seg = targetSegments[i];
      const entered = await this.enterDirectory(seg);
      if (!entered) return false;
      const ready = await this.waitForListReady(4000);
      if (!ready) return false;
    }

    return this.pathsEqual(this.readBreadcrumbs(), targetSegments);
  }

  public async waitForListReady(timeoutMs = 5000): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (!this.isLoadingIndicatorVisible()) {
        if (this.resolveColumns() || this.detectExplicitEmpty()) {
          return true;
        }
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    return !this.isLoadingIndicatorVisible() && Boolean(this.resolveColumns() || this.detectExplicitEmpty());
  }

  public findRowForEntry(entry: {
    shareKey: string;
    pathSegments: string[];
    name: string;
    kind: EntryKind;
    publicId?: string;
  }): { status: 'FOUND'; row: HTMLElement } | { status: 'AMBIGUOUS' } | { status: 'NOT_FOUND' } {
    const currentPath = this.readBreadcrumbs();
    const expectedParent = entry.pathSegments.slice(0, -1);
    if (!this.pathsEqual(currentPath, expectedParent)) {
      return { status: 'NOT_FOUND' };
    }

    const visible = this.readVisibleRows(entry.shareKey, currentPath);
    const matches = visible.filter((r) => {
      if (entry.publicId && r.entry.publicId) {
        return r.entry.publicId === entry.publicId && r.entry.kind === entry.kind;
      }
      return r.entry.name === entry.name && r.entry.kind === entry.kind;
    });

    if (matches.length === 1) {
      return { status: 'FOUND', row: matches[0].rowElement };
    }
    if (matches.length > 1) {
      return { status: 'AMBIGUOUS' };
    }
    return { status: 'NOT_FOUND' };
  }

  public async findRowWithScroll(entry: {
    shareKey: string;
    pathSegments: string[];
    name: string;
    kind: EntryKind;
    publicId?: string;
  }): Promise<
    { status: 'FOUND'; row: HTMLElement } | { status: 'AMBIGUOUS' } | { status: 'NOT_FOUND' }
  > {
    const immediate = this.findRowForEntry(entry);
    if (immediate.status !== 'NOT_FOUND') {
      return immediate;
    }

    const container = this.getScrollContainer();
    if (!container) return { status: 'NOT_FOUND' };

    container.scrollTop = 0;
    container.dispatchEvent(new Event('scroll', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 80));

    for (let guard = 0; guard < 120; guard++) {
      const check = this.findRowForEntry(entry);
      if (check.status !== 'NOT_FOUND') {
        return check;
      }
      if (!this.canScrollFurther()) break;
      const moved = await this.scrollDownStep();
      if (!moved) break;
    }

    return this.findRowForEntry(entry);
  }

  public uncheckAllRows(): void {
    const checkedInputs = Array.from(
      this.doc.querySelectorAll<HTMLInputElement>(
        'tbody input[type="checkbox"]:checked, [role="row"] input[type="checkbox"]:checked, .ant-table-row input[type="checkbox"]:checked',
      ),
    );
    for (const cb of checkedInputs) {
      cb.click();
    }
    const ariaChecked = Array.from(
      this.doc.querySelectorAll<HTMLElement>(
        'tbody [role="checkbox"][aria-checked="true"], [role="row"] [role="checkbox"][aria-checked="true"]',
      ),
    );
    for (const el of ariaChecked) {
      el.click();
    }
  }

  public detectRowCapability(row: HTMLElement): {
    capability: DownloadCapability;
    downloadButton?: HTMLElement;
    saveButton?: HTMLElement;
    checkbox?: HTMLElement;
    usesGlobalDownload?: boolean;
  } {
    const checkbox =
      row.querySelector<HTMLElement>(
        'input[type="checkbox"], .ant-checkbox-input, [role="checkbox"], .ant-checkbox',
      ) ?? undefined;
    const buttons = Array.from(row.querySelectorAll<HTMLElement>('button, a, [role="button"]'));

    let downloadButton: HTMLElement | undefined;
    let saveButton: HTMLElement | undefined;

    for (const btn of buttons) {
      const label = `${normalizeText(btn)} ${btn.getAttribute('aria-label') ?? ''} ${btn.getAttribute('title') ?? ''}`;
      if (/下载/.test(label) && !/客户端/.test(label)) {
        downloadButton = btn;
      } else if (/(保存到网盘|转存|保存)/.test(label)) {
        saveButton = btn;
      }
    }

    const rowActionAttr = row.getAttribute('data-download-mode');
    if (rowActionAttr === 'needs_user') {
      return { capability: 'NEEDS_USER', downloadButton, saveButton, checkbox };
    }
    if (rowActionAttr === 'needs_client') {
      return { capability: 'NEEDS_CLIENT', downloadButton, saveButton, checkbox };
    }

    if (downloadButton) {
      const text = normalizeText(downloadButton);
      if (CLIENT_TEXT_RE.test(text) || downloadButton.getAttribute('data-requires-client') === 'true') {
        return { capability: 'NEEDS_CLIENT', downloadButton, saveButton, checkbox };
      }
      if (downloadButton.getAttribute('data-requires-user-gesture') === 'true') {
        return { capability: 'NEEDS_USER', downloadButton, saveButton, checkbox };
      }
      if (downloadButton.hasAttribute('disabled') || downloadButton.getAttribute('aria-disabled') === 'true') {
        return { capability: 'UNAVAILABLE', downloadButton, saveButton, checkbox };
      }
      return { capability: 'READY', downloadButton, saveButton, checkbox };
    }

    if (saveButton) {
      return { capability: 'SAVE_ONLY', saveButton, checkbox };
    }

    // Quark share pages expose a global bottom/toolbar "下载" button paired with row checkboxes
    if (checkbox) {
      const globalBtn = this.getBatchDownloadButton();
      if (globalBtn) {
        return {
          capability: 'READY',
          downloadButton: globalBtn,
          checkbox,
          usesGlobalDownload: true,
        };
      }
    }

    return { capability: 'UNAVAILABLE', checkbox };
  }

  public highlightElement(el: HTMLElement, message?: string): void {
    el.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    el.style.outline = '2px solid #2563eb';
    el.style.outlineOffset = '2px';
    if (message) {
      el.setAttribute('data-qse-hint', message);
    }
  }

  public getBatchDownloadButton(): HTMLElement | null {
    const explicit = this.doc.querySelector<HTMLElement>('[data-action="batch-download"]');
    if (
      explicit &&
      isElementVisible(explicit) &&
      !explicit.hasAttribute('disabled') &&
      explicit.getAttribute('aria-disabled') !== 'true'
    ) {
      return explicit;
    }

    const candidates = Array.from(
      this.doc.querySelectorAll<HTMLElement>(
        'button, a, [role="button"], .ant-btn, [class*="btn"], [class*="download" i]',
      ),
    );
    for (const btn of candidates) {
      if (!isElementVisible(btn)) continue;
      if (btn.closest('tbody, [role="row"]')) continue;
      if (btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true') continue;
      const text = normalizeText(btn);
      if (/^下载$/.test(text) || (text.length <= 10 && /下载/.test(text) && !/客户端|打开|APP/i.test(text))) {
        return btn;
      }
    }

    // Fallback: Quark sometimes renders the bottom "下载" control as a plain <div>/<span>
    const allEls = Array.from(this.doc.querySelectorAll<HTMLElement>('div, span'));
    for (const el of allEls) {
      if (!isElementVisible(el)) continue;
      if (el.closest('tbody, [role="row"]')) continue;
      if (el.children.length > 2) continue;
      if (normalizeText(el) === '下载') {
        const clickable =
          el.closest<HTMLElement>('button, a, [role="button"], .ant-btn, [class*="btn"]') ?? el;
        return clickable;
      }
    }
    return null;
  }

  public detectPostClickPrompt(): 'NEEDS_CLIENT' | 'NEEDS_USER' | null {
    const dialogs = Array.from(
      this.doc.querySelectorAll<HTMLElement>(
        '[role="dialog"], .ant-modal, .ant-modal-content, [class*="modal" i], [class*="dialog" i]',
      ),
    );
    for (const dlg of dialogs) {
      if (!isElementVisible(dlg)) continue;
      const text = normalizeText(dlg);
      if (/(请使用夸克客户端|打开夸克客户端|下载夸克网盘客户端|下载内容超限|使用客户端下载)/.test(text)) {
        return 'NEEDS_CLIENT';
      }
      if (/(请先登录|扫码登录|安全验证|滑块验证)/.test(text)) {
        return 'NEEDS_USER';
      }
    }
    return null;
  }

  private findTableContainer(): HTMLElement | null {
    return this.doc.querySelector<HTMLElement>(
      '[role="table"], [role="grid"], table, [data-file-list]',
    );
  }

  private hasAccessGate(bodyText: string): boolean {
    const passcodeInput = this.doc.querySelector(
      'input[placeholder*="提取码"], input[name*="passcode"], [data-access-gate="true"]',
    );
    if (passcodeInput && isElementVisible(passcodeInput)) {
      return true;
    }
    return ACCESS_TEXT_RE.test(bodyText) && !this.findTableContainer();
  }

  private isLoadingIndicatorVisible(): boolean {
    const loadingEl = this.doc.querySelector(
      '[aria-busy="true"], [data-loading="true"], .ant-spin-spinning',
    );
    return Boolean(loadingEl && isElementVisible(loadingEl));
  }

  private detectExplicitEmpty(): boolean {
    const explicit = this.doc.querySelector('[data-empty-dir="true"], .empty-folder, .ant-empty');
    if (explicit && isElementVisible(explicit)) {
      return true;
    }
    const container = this.findTableContainer();
    if (container && EMPTY_TEXT_RE.test(normalizeText(container))) {
      return this.findDataRows().length === 0;
    }
    return false;
  }

  private resolveColumns(): ColumnMap | null {
    const headers = Array.from(
      this.doc.querySelectorAll<HTMLElement>(
        '[role="columnheader"], thead th, [data-header-cell]',
      ),
    );
    if (headers.length === 0) return null;

    let nameIndex = -1;
    let sizeIndex: number | null = null;
    let modifiedIndex: number | null = null;

    headers.forEach((h, idx) => {
      const label = normalizeText(h) || (h.getAttribute('aria-label') ?? '').trim();
      if (NAME_HEADER_RE.test(label) || h.getAttribute('data-col') === 'name') {
        nameIndex = idx;
      } else if (SIZE_HEADER_RE.test(label) || h.getAttribute('data-col') === 'size') {
        sizeIndex = idx;
      } else if (TIME_HEADER_RE.test(label) || h.getAttribute('data-col') === 'modified') {
        modifiedIndex = idx;
      }
    });

    if (nameIndex < 0) return null;
    return { nameIndex, sizeIndex, modifiedIndex };
  }

  private findDataRows(): HTMLElement[] {
    const rows = Array.from(
      this.doc.querySelectorAll<HTMLElement>(
        'tbody tr, [role="row"][data-row-type="entry"], [role="rowgroup"]:not([data-header]) [role="row"]',
      ),
    );
    return rows.filter((r) => {
      if (r.querySelector('[role="columnheader"], th')) return false;
      if (r.getAttribute('data-header-row') === 'true') return false;
      return true;
    });
  }

  private getRowCells(row: HTMLElement): HTMLElement[] {
    return Array.from(row.children).filter((child): child is HTMLElement => {
      if (!(child instanceof HTMLElement)) return false;
      const tag = child.tagName.toLowerCase();
      const role = child.getAttribute('role');
      return tag === 'td' || role === 'cell' || role === 'gridcell';
    });
  }

  private detectRowKind(row: HTMLElement, nameCell: HTMLElement): EntryKind {
    const attr = (row.getAttribute('data-kind') ?? row.getAttribute('data-type') ?? '').toLowerCase();
    if (attr === 'dir' || attr === 'folder' || attr === 'directory') return 'dir';
    if (attr === 'file') return 'file';
    if (row.getAttribute('data-is-dir') === 'true') return 'dir';
    if (nameCell.querySelector('[data-icon="folder"], .icon-folder')) return 'dir';
    return 'file';
  }

  private findBreadcrumbElements(): HTMLElement[] {
    const nav = this.doc.querySelector(
      'nav[aria-label*="路径"], nav[aria-label*="breadcrumb" i], [data-breadcrumbs], .breadcrumb',
    );
    if (!nav) return [];
    return Array.from(
      nav.querySelectorAll<HTMLElement>('[data-breadcrumb-item], a, button, li'),
    ).filter((el) => normalizeText(el).length > 0);
  }

  private readBreadcrumbs(): string[] {
    const els = this.findBreadcrumbElements();
    if (els.length <= 1) return [];
    // First item is root ("全部文件" / share root); remaining items are nested folder segments
    return els.slice(1).map((el) => normalizeText(el));
  }

  private readSiteTotal(): SiteTotalInfo | undefined {
    const totalEl = this.doc.querySelector<HTMLElement>('[data-dir-total], [data-total-count]');
    if (totalEl) {
      const raw = totalEl.getAttribute('data-dir-total') ?? totalEl.getAttribute('data-total-count');
      const scopeAttr = (totalEl.getAttribute('data-total-scope') ?? 'DIRECTORY').toUpperCase();
      const count = raw ? Number.parseInt(raw, 10) : NaN;
      if (Number.isFinite(count) && count >= 0) {
        const scope =
          scopeAttr === 'DIRECTORY' || scopeAttr === 'SHARE_ROOT' ? scopeAttr : 'UNKNOWN';
        return { count, scope };
      }
    }

    const summaryEl = this.doc.querySelector<HTMLElement>('.list-summary, [data-list-summary]');
    if (summaryEl) {
      const m = TOTAL_COUNT_RE.exec(normalizeText(summaryEl));
      if (m) {
        return {
          count: Number.parseInt(m[1], 10),
          scope: 'UNKNOWN',
        };
      }
    }
    return undefined;
  }

  private findNextPageButton(): HTMLElement | null {
    const btn = this.doc.querySelector<HTMLElement>(
      '[data-action="next-page"], button[aria-label="下一页"], .ant-pagination-next button',
    );
    if (!btn || !isElementVisible(btn)) return null;
    if (btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true') {
      return null;
    }
    return btn;
  }

  private findLoadMoreButton(): HTMLElement | null {
    const btn = this.doc.querySelector<HTMLElement>('[data-action="load-more"]');
    if (btn && isElementVisible(btn) && !btn.hasAttribute('disabled')) {
      return btn;
    }
    const buttons = Array.from(this.doc.querySelectorAll<HTMLElement>('button'));
    for (const b of buttons) {
      if (!isElementVisible(b) || b.hasAttribute('disabled')) continue;
      if (/加载更多/.test(normalizeText(b))) return b;
    }
    return null;
  }

  private pathsEqual(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
}
