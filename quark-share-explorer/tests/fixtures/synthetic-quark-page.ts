import type { DownloadCapability, EntryKind } from '../../src/shared/types';

export interface MockNode {
  name: string;
  kind: EntryKind;
  publicId?: string;
  sizeLabel?: string;
  modifiedLabel?: string;
  capability?: DownloadCapability;
  feedbackAttr?: string;
  children?: MockNode[];
}

export interface SyntheticPageOptions {
  tree: MockNode[];
  pageSize?: number;
  viewportSize?: number;
  exposeDirectoryTotal?: boolean;
  mode?: 'READY' | 'ACCESS_REQUIRED' | 'SHARE_EXPIRED' | 'LAYOUT_CHANGED';
  allowBatchDownload?: boolean;
}

/**
 * Renders a deterministic, desensitized Quark-like share DOM tree into document.body
 * supporting nested folders, breadcrumbs, virtual viewport slicing, and pagination.
 */
export class SyntheticQuarkPage {
  public readonly clickedDownloads: Array<{ path: string; publicId?: string }> = [];
  public readonly clickedSaves: string[] = [];
  public currentPath: string[] = [];
  public currentPage = 0;
  public currentScrollOffset = 0;

  private readonly opts: Required<SyntheticPageOptions>;
  private readonly doc: Document;

  constructor(doc: Document, opts: SyntheticPageOptions) {
    this.doc = doc;
    this.opts = {
      tree: opts.tree,
      pageSize: opts.pageSize ?? 50,
      viewportSize: opts.viewportSize ?? 50,
      exposeDirectoryTotal: opts.exposeDirectoryTotal ?? true,
      mode: opts.mode ?? 'READY',
      allowBatchDownload: opts.allowBatchDownload ?? true,
    };
    this.render();
  }

  public setMode(mode: SyntheticPageOptions['mode']): void {
    this.opts.mode = mode ?? 'READY';
    this.render();
  }

  private getCurrentChildren(): MockNode[] {
    let nodes = this.opts.tree;
    for (const seg of this.currentPath) {
      const dir = nodes.find((n) => n.kind === 'dir' && n.name === seg);
      if (!dir) return [];
      nodes = dir.children ?? [];
    }
    return nodes;
  }

  public render(): void {
    this.doc.body.innerHTML = '';

    if (this.opts.mode === 'SHARE_EXPIRED') {
      const div = this.doc.createElement('div');
      div.textContent = '分享链接已失效，来晚了';
      this.doc.body.appendChild(div);
      return;
    }

    if (this.opts.mode === 'ACCESS_REQUIRED') {
      const div = this.doc.createElement('div');
      div.setAttribute('data-access-gate', 'true');
      div.innerHTML = '<p>请输入提取码</p><input placeholder="请输入提取码" />';
      this.doc.body.appendChild(div);
      return;
    }

    if (this.opts.mode === 'LAYOUT_CHANGED') {
      const div = this.doc.createElement('div');
      div.textContent = '新版未知卡片流布局（无语义表头）';
      this.doc.body.appendChild(div);
      return;
    }

    // Breadcrumbs
    const nav = this.doc.createElement('nav');
    nav.setAttribute('aria-label', '路径');
    const rootBtn = this.doc.createElement('button');
    rootBtn.setAttribute('data-breadcrumb-item', 'true');
    rootBtn.textContent = '全部文件';
    rootBtn.addEventListener('click', () => {
      this.currentPath = [];
      this.currentPage = 0;
      this.currentScrollOffset = 0;
      this.render();
    });
    nav.appendChild(rootBtn);

    this.currentPath.forEach((seg, idx) => {
      const btn = this.doc.createElement('button');
      btn.setAttribute('data-breadcrumb-item', 'true');
      btn.textContent = seg;
      btn.addEventListener('click', () => {
        this.currentPath = this.currentPath.slice(0, idx + 1);
        this.currentPage = 0;
        this.currentScrollOffset = 0;
        this.render();
      });
      nav.appendChild(btn);
    });
    this.doc.body.appendChild(nav);

    const allItems = this.getCurrentChildren();

    if (this.opts.allowBatchDownload) {
      const toolbar = this.doc.createElement('div');
      toolbar.setAttribute('role', 'toolbar');
      const batchBtn = this.doc.createElement('button');
      batchBtn.setAttribute('data-action', 'batch-download');
      batchBtn.textContent = '下载';
      batchBtn.addEventListener('click', () => {
        const checked = Array.from(
          this.doc.querySelectorAll<HTMLInputElement>('tbody input[type="checkbox"]:checked'),
        );
        for (const cb of checked) {
          const row = cb.closest('tr');
          const name = row?.getAttribute('data-name') ?? '';
          const fid = row?.getAttribute('data-fid') ?? undefined;
          this.clickedDownloads.push({
            path: [...this.currentPath, name].join('/'),
            publicId: fid,
          });
        }
      });
      toolbar.appendChild(batchBtn);
      this.doc.body.appendChild(toolbar);
    }

    if (allItems.length === 0) {
      const empty = this.doc.createElement('div');
      empty.setAttribute('data-empty-dir', 'true');
      empty.textContent = '暂无文件';
      this.doc.body.appendChild(empty);
      return;
    }

    if (this.opts.exposeDirectoryTotal) {
      const total = this.doc.createElement('div');
      total.setAttribute('data-dir-total', String(allItems.length));
      total.setAttribute('data-total-scope', 'DIRECTORY');
      total.textContent = `共 ${allItems.length} 项`;
      this.doc.body.appendChild(total);
    }

    // Slice current page
    const pageStart = this.currentPage * this.opts.pageSize;
    const pageItems = allItems.slice(pageStart, pageStart + this.opts.pageSize);

    // Virtual viewport slice within current page
    const scrollContainer = this.doc.createElement('div');
    scrollContainer.setAttribute('data-scroll-container', 'true');

    const viewportSize = this.opts.viewportSize;
    const rowHeight = 40;
    const totalHeight = pageItems.length * rowHeight;
    const clientHeight = Math.min(viewportSize, pageItems.length) * rowHeight;

    Object.defineProperty(scrollContainer, 'clientHeight', {
      configurable: true,
      get: () => clientHeight,
    });
    Object.defineProperty(scrollContainer, 'scrollHeight', {
      configurable: true,
      get: () => totalHeight,
    });

    let scrollTopVal = this.currentScrollOffset * rowHeight;
    Object.defineProperty(scrollContainer, 'scrollTop', {
      configurable: true,
      get: () => scrollTopVal,
      set: (val: number) => {
        scrollTopVal = Math.max(0, Math.min(val, Math.max(0, totalHeight - clientHeight)));
        const nextOffset = Math.floor(scrollTopVal / rowHeight);
        if (nextOffset !== this.currentScrollOffset) {
          this.currentScrollOffset = nextOffset;
          this.renderRowsInto(tbody, pageItems);
        }
      },
    });

    const table = this.doc.createElement('table');
    table.setAttribute('role', 'table');
    const thead = this.doc.createElement('thead');
    const headerRow = this.doc.createElement('tr');
    headerRow.setAttribute('data-header-row', 'true');
    for (const title of ['文件名', '大小', '修改时间', '操作']) {
      const th = this.doc.createElement('th');
      th.setAttribute('role', 'columnheader');
      th.textContent = title;
      headerRow.appendChild(th);
    }
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = this.doc.createElement('tbody');
    this.renderRowsInto(tbody, pageItems);
    table.appendChild(tbody);
    scrollContainer.appendChild(table);
    this.doc.body.appendChild(scrollContainer);

    // Pagination button if more pages exist
    const hasMorePages = pageStart + this.opts.pageSize < allItems.length;
    if (hasMorePages) {
      const nextBtn = this.doc.createElement('button');
      nextBtn.setAttribute('data-action', 'next-page');
      nextBtn.textContent = '下一页';
      nextBtn.addEventListener('click', () => {
        this.currentPage += 1;
        this.currentScrollOffset = 0;
        this.render();
      });
      this.doc.body.appendChild(nextBtn);
    }
  }

  private renderRowsInto(tbody: HTMLElement, pageItems: MockNode[]): void {
    tbody.innerHTML = '';
    const slice = pageItems.slice(
      this.currentScrollOffset,
      this.currentScrollOffset + this.opts.viewportSize,
    );

    for (const node of slice) {
      const tr = this.doc.createElement('tr');
      tr.setAttribute('role', 'row');
      tr.setAttribute('data-kind', node.kind);
      tr.setAttribute('data-name', node.name);
      if (node.publicId) {
        tr.setAttribute('data-fid', node.publicId);
      }

      const nameTd = this.doc.createElement('td');
      nameTd.setAttribute('role', 'cell');
      const cb = this.doc.createElement('input');
      cb.type = 'checkbox';
      nameTd.appendChild(cb);

      const nameSpan = this.doc.createElement('span');
      nameSpan.className = 'file-name';
      nameSpan.setAttribute('data-file-name', node.name);
      nameSpan.textContent = node.name;
      if (node.kind === 'dir') {
        nameSpan.addEventListener('click', () => {
          this.currentPath = [...this.currentPath, node.name];
          this.currentPage = 0;
          this.currentScrollOffset = 0;
          this.render();
        });
      }
      nameTd.appendChild(nameSpan);
      tr.appendChild(nameTd);

      const sizeTd = this.doc.createElement('td');
      sizeTd.setAttribute('role', 'cell');
      sizeTd.textContent = node.kind === 'dir' ? '-' : (node.sizeLabel ?? '');
      tr.appendChild(sizeTd);

      const modTd = this.doc.createElement('td');
      modTd.setAttribute('role', 'cell');
      modTd.textContent = node.modifiedLabel ?? '2026-12-25 10:00';
      tr.appendChild(modTd);

      const actTd = this.doc.createElement('td');
      actTd.setAttribute('role', 'cell');
      if (node.kind === 'file') {
        const cap = node.capability ?? 'READY';
        if (cap === 'SAVE_ONLY') {
          const saveBtn = this.doc.createElement('button');
          saveBtn.textContent = '保存到网盘';
          saveBtn.addEventListener('click', () => {
            this.clickedSaves.push([...this.currentPath, node.name].join('/'));
          });
          actTd.appendChild(saveBtn);
        } else if (cap !== 'UNAVAILABLE') {
          const dlBtn = this.doc.createElement('button');
          dlBtn.textContent = '下载';
          if (cap === 'NEEDS_USER') {
            dlBtn.setAttribute('data-requires-user-gesture', 'true');
          } else if (cap === 'NEEDS_CLIENT') {
            dlBtn.setAttribute('data-requires-client', 'true');
          }
          if (node.feedbackAttr) {
            dlBtn.setAttribute('data-action-feedback', node.feedbackAttr);
          }
          dlBtn.addEventListener('click', () => {
            this.clickedDownloads.push({
              path: [...this.currentPath, node.name].join('/'),
              publicId: node.publicId,
            });
          });
          actTd.appendChild(dlBtn);
        }
      }
      tr.appendChild(actTd);
      tbody.appendChild(tr);
    }
  }
}

export function createOwnSampleTree(): MockNode[] {
  return [
    {
      name: 'docs',
      kind: 'dir',
      publicId: 'dir_docs',
      children: [
        {
          name: 'v1',
          kind: 'dir',
          publicId: 'dir_v1',
          children: [
            {
              name: 'readme.txt',
              kind: 'file',
              publicId: 'fid_readme_v1',
              sizeLabel: '2 KB',
              capability: 'READY',
            },
          ],
        },
        {
          name: 'v2',
          kind: 'dir',
          publicId: 'dir_v2',
          children: [
            {
              name: 'readme.txt',
              kind: 'file',
              publicId: 'fid_readme_v2',
              sizeLabel: '3 KB',
              capability: 'READY',
            },
          ],
        },
      ],
    },
    {
      name: 'assets',
      kind: 'dir',
      publicId: 'dir_assets',
      children: [
        {
          name: 'example.zip',
          kind: 'file',
          publicId: 'fid_zip',
          sizeLabel: '1.5 MB',
          capability: 'READY',
        },
      ],
    },
    {
      name: 'empty',
      kind: 'dir',
      publicId: 'dir_empty',
      children: [],
    },
    {
      name: '设计说明.pdf',
      kind: 'file',
      publicId: 'fid_pdf',
      sizeLabel: '240 KB',
      capability: 'NEEDS_USER',
    },
  ];
}
