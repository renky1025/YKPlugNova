/**
 * Optional Direct Batch Download client referencing GeZi-downloader's Quark share protocol.
 *
 * Security & privacy invariants:
 * - Only invoked after the user explicitly grants optional_permissions ("downloads")
 *   and optional_host_permissions ("https://drive-pc.quark.cn/*").
 * - Uses browser's own authenticated session via credentials: 'include' (never reads or stores cookies).
 * - Never persists download URLs, stoken, or share_fid_token to chrome.storage or exports.
 * - Never bypasses login or passcode gates; returns ACCESS_REQUIRED on 401/412/passcode errors.
 */

const QUARK_API_BASE = 'https://drive-pc.quark.cn';
const DIR_PAGE_SIZE = 50;

export interface QuarkApiFileEntry {
  fid: string;
  fileName: string;
  size: number;
  isDir: boolean;
  shareFidToken: string;
}

export interface QuarkDirectDownloadResult {
  entryKey: string;
  ok: boolean;
  downloadId?: number;
  status: 'SUBMITTED' | 'NEEDS_USER' | 'UNAVAILABLE';
  message: string;
}

interface QuarkJsonResponse {
  status?: number;
  code?: number;
  message?: string;
  data?: unknown;
  metadata?: { _total?: number };
}

export function sanitizeDownloadFilename(segments: string[], shareKey: string): string {
  const safeSegments = segments.map((seg) =>
    seg
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/^\.+$/, '_')
      .trim() || 'unnamed',
  );
  return ['QuarkShare', shareKey, ...safeSegments].join('/');
}

async function fetchQuarkJson(
  path: string,
  options: {
    method: 'GET' | 'POST';
    query?: Record<string, string>;
    body?: unknown;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<QuarkJsonResponse> {
  const url = new URL(path, QUARK_API_BASE);
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      url.searchParams.set(k, v);
    }
  }

  const fn = options.fetchImpl ?? fetch;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), options.timeoutMs ?? 15000)
    : null;

  let resp: Response;
  try {
    resp = await fn(url.toString(), {
      method: options.method,
      credentials: 'include',
      signal: controller?.signal,
      headers: options.body
        ? { 'Content-Type': 'application/json;charset=UTF-8' }
        : undefined,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('REQUEST_TIMEOUT');
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (resp.status === 401 || resp.status === 412) {
    throw new Error('AUTH_REQUIRED');
  }
  if (!resp.ok) {
    throw new Error(`HTTP_${resp.status}`);
  }
  const json = (await resp.json()) as QuarkJsonResponse;
  if (json.code && json.code !== 0 && json.status && json.status !== 200) {
    throw new Error(json.message || `QUARK_ERR_${json.code}`);
  }
  return json;
}

export async function getShareStoken(
  pwdId: string,
  passcode = '',
  fetchImpl?: typeof fetch,
): Promise<string> {
  const res = await fetchQuarkJson('/1/clouddrive/share/sharepage/token', {
    method: 'POST',
    query: { pr: 'ucpro', fr: 'pc' },
    body: { pwd_id: pwdId, passcode },
    fetchImpl,
  });
  const data = res.data as { stoken?: string } | undefined;
  if (!data?.stoken) {
    throw new Error('STOKEN_MISSING');
  }
  return data.stoken;
}

export async function listShareDirectoryPage(
  pwdId: string,
  stoken: string,
  pdirFid: string,
  page: number,
  fetchImpl?: typeof fetch,
): Promise<{ items: QuarkApiFileEntry[]; hasMore: boolean }> {
  const res = await fetchQuarkJson('/1/clouddrive/share/sharepage/detail', {
    method: 'GET',
    query: {
      pr: 'ucpro',
      fr: 'pc',
      pwd_id: pwdId,
      stoken,
      pdir_fid: pdirFid,
      force: '0',
      _page: String(page),
      _size: String(DIR_PAGE_SIZE),
      _fetch_banner: '0',
      _fetch_share: '0',
      _fetch_total: '1',
      _sort: 'file_type:asc,updated_at:desc',
      ver: '2',
      fetch_share_full_path: '0',
    },
    fetchImpl,
  });

  const data = res.data as { list?: Array<Record<string, unknown>> } | undefined;
  const rawList = Array.isArray(data?.list) ? data.list : [];
  const items: QuarkApiFileEntry[] = rawList.map((it) => ({
    fid: String(it.fid ?? ''),
    fileName: String(it.file_name ?? ''),
    size: Number(it.size ?? 0),
    isDir: Boolean(it.dir),
    shareFidToken: String(it.share_fid_token ?? ''),
  }));

  const total = Number(res.metadata?._total ?? 0);
  const hasMore =
    total > 0 ? page * DIR_PAGE_SIZE < total : items.length >= DIR_PAGE_SIZE;

  return { items, hasMore };
}

async function listAllDirectoryEntriesCached(
  pwdId: string,
  stoken: string,
  pdirFid: string,
  cache: Map<string, QuarkApiFileEntry[]>,
  fetchImpl?: typeof fetch,
): Promise<QuarkApiFileEntry[]> {
  const cached = cache.get(pdirFid);
  if (cached) return cached;

  const all: QuarkApiFileEntry[] = [];
  for (let page = 1; page <= 200; page++) {
    const res = await listShareDirectoryPage(pwdId, stoken, pdirFid, page, fetchImpl);
    all.push(...res.items);
    if (!res.hasMore || res.items.length === 0) break;
  }
  cache.set(pdirFid, all);
  return all;
}

export async function resolveShareFileToken(
  pwdId: string,
  stoken: string,
  pathSegments: string[],
  publicId?: string,
  fetchImpl?: typeof fetch,
  startFid = '0',
  dirCache: Map<string, QuarkApiFileEntry[]> = new Map(),
): Promise<QuarkApiFileEntry | null> {
  if (pathSegments.length === 0) return null;

  const tryFromRoot = async (rootFid: string, dirs: string[], targetName: string) => {
    let pdirFid = rootFid;
    for (const seg of dirs) {
      const items = await listAllDirectoryEntriesCached(
        pwdId,
        stoken,
        pdirFid,
        dirCache,
        fetchImpl,
      );
      const foundDir = items.find((it) => it.isDir && it.fileName === seg) ?? null;
      if (!foundDir) return null;
      pdirFid = foundDir.fid;
    }

    const items = await listAllDirectoryEntriesCached(
      pwdId,
      stoken,
      pdirFid,
      dirCache,
      fetchImpl,
    );
    return (
      items.find(
        (it) =>
          !it.isDir &&
          (publicId ? it.fid === publicId : it.fileName === targetName),
      ) ?? null
    );
  };

  const dirSegments = pathSegments.slice(0, -1);
  const targetName = pathSegments[pathSegments.length - 1];

  // If the page is already opened inside a subfolder (#/list/share/<startFid>), search there first
  if (startFid && startFid !== '0') {
    const direct = await tryFromRoot(startFid, [], targetName);
    if (direct) return direct;
  }

  return tryFromRoot('0', dirSegments, targetName);
}

export async function fetchShareDownloadUrl(
  fids: string[],
  fidsToken: string[],
  pwdId: string,
  stoken: string,
  fetchImpl?: typeof fetch,
): Promise<Array<{ fid: string; downloadUrl: string; fileName: string }>> {
  // Mirrors GeZi-downloader's fallback query sequence for /1/clouddrive/file/download
  const attempts: Array<Record<string, string>> = [
    { pr: 'ucpro', fr: 'pc', entry: 'ft' },
    { pr: 'ucpro', fr: 'pc', uc_param_str: '' },
    { pr: 'ucpro', fr: 'android', uc_param_str: '' },
  ];

  let lastError: unknown;
  for (const query of attempts) {
    try {
      const res = await fetchQuarkJson('/1/clouddrive/file/download', {
        method: 'POST',
        query,
        body: { fids, fids_token: fidsToken, pwd_id: pwdId, stoken },
        fetchImpl,
      });

      const raw = res.data;
      const list: Array<Record<string, unknown>> = Array.isArray(raw)
        ? raw
        : Array.isArray((raw as { list?: unknown })?.list)
          ? ((raw as { list: Array<Record<string, unknown>> }).list)
          : raw && typeof raw === 'object'
            ? [raw as Record<string, unknown>]
            : [];

      const parsed = list
        .map((it) => ({
          fid: String(it.fid ?? ''),
          downloadUrl: String(it.download_url ?? ''),
          fileName: String(it.file_name ?? ''),
        }))
        .filter((it) => it.downloadUrl.startsWith('http'));

      if (parsed.length > 0) {
        return parsed;
      }
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error('DOWNLOAD_URL_UNAVAILABLE');
}

export async function hasOptionalDirectDownloadPermission(): Promise<boolean> {
  if (typeof chrome === 'undefined' || !chrome.permissions) return false;
  return chrome.permissions.contains({
    permissions: ['downloads'],
    origins: ['https://drive-pc.quark.cn/*'],
  });
}

export async function requestOptionalDirectDownloadPermission(): Promise<boolean> {
  if (typeof chrome === 'undefined' || !chrome.permissions) return false;
  return chrome.permissions.request({
    permissions: ['downloads'],
    origins: ['https://drive-pc.quark.cn/*'],
  });
}

export interface ResolvedDirectLink {
  entryKey: string;
  ok: boolean;
  downloadUrl?: string;
  filename?: string;
  status: 'SUBMITTED' | 'NEEDS_USER' | 'UNAVAILABLE';
  message: string;
}

/**
 * Resolves direct download URLs in the pan.quark.cn page context so Origin, Referer,
 * Sec-Fetch-Site, and session cookies match Quark's requirements.
 *
 * Uses per-directory caching (lists each folder only once) and batches /file/download
 * requests in chunks of 10 with streaming callbacks so large selections update live.
 */
export async function resolveDirectDownloadLinks(params: {
  shareKey: string;
  passcode?: string;
  startFid?: string;
  targets: Array<{
    entryKey: string;
    pathSegments: string[];
    publicId?: string;
  }>;
  fetchImpl?: typeof fetch;
  onChunkResolved?: (items: ResolvedDirectLink[]) => void;
}): Promise<ResolvedDirectLink[]> {
  const allResults: ResolvedDirectLink[] = [];
  if (params.targets.length === 0) return allResults;

  const emitChunk = (chunk: ResolvedDirectLink[]) => {
    if (chunk.length === 0) return;
    allResults.push(...chunk);
    params.onChunkResolved?.(chunk);
  };

  let stoken: string;
  try {
    stoken = await getShareStoken(params.shareKey, params.passcode ?? '', params.fetchImpl);
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'UNKNOWN';
    const msg =
      detail === 'AUTH_REQUIRED'
        ? '夸克接口需要登录状态或提取码，请先在夸克页面登录账号或输入提取码。'
        : `无法获取分享访问令牌（${detail}），请先在页面确认登录或提取码。`;
    const failed = params.targets.map<ResolvedDirectLink>((t) => ({
      entryKey: t.entryKey,
      ok: false,
      status: 'NEEDS_USER',
      message: msg,
    }));
    emitChunk(failed);
    return allResults;
  }

  const dirCache = new Map<string, QuarkApiFileEntry[]>();
  const matched: Array<{
    target: (typeof params.targets)[number];
    entry: QuarkApiFileEntry;
  }> = [];
  const unmatched: ResolvedDirectLink[] = [];

  for (const target of params.targets) {
    try {
      const resolved = await resolveShareFileToken(
        params.shareKey,
        stoken,
        target.pathSegments,
        target.publicId,
        params.fetchImpl,
        params.startFid ?? '0',
        dirCache,
      );
      if (!resolved || !resolved.fid || !resolved.shareFidToken) {
        unmatched.push({
          entryKey: target.entryKey,
          ok: false,
          status: 'UNAVAILABLE',
          message: '未能按路径匹配到文件标识（fid/token），未发起下载。',
        });
      } else {
        matched.push({ target, entry: resolved });
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : '未知错误';
      unmatched.push({
        entryKey: target.entryKey,
        ok: false,
        status: detail === 'AUTH_REQUIRED' ? 'NEEDS_USER' : 'UNAVAILABLE',
        message:
          detail === 'AUTH_REQUIRED'
            ? '读取目录需要登录状态，请刷新页面重新登录。'
            : `读取目录失败（${detail}）`,
      });
    }
  }

  if (unmatched.length > 0) {
    emitChunk(unmatched);
  }

  const BATCH_SIZE = 10;
  for (let i = 0; i < matched.length; i += BATCH_SIZE) {
    const slice = matched.slice(i, i + BATCH_SIZE);
    const fids = slice.map((s) => s.entry.fid);
    const tokens = slice.map((s) => s.entry.shareFidToken);
    const chunkOut: ResolvedDirectLink[] = [];

    try {
      const links = await fetchShareDownloadUrl(
        fids,
        tokens,
        params.shareKey,
        stoken,
        params.fetchImpl,
      );
      const linkByFid = new Map(links.map((l) => [l.fid, l]));

      for (const item of slice) {
        const link = linkByFid.get(item.entry.fid);
        if (!link?.downloadUrl) {
          chunkOut.push({
            entryKey: item.target.entryKey,
            ok: false,
            status: 'NEEDS_USER',
            message: '接口未返回可用直链（可能需要会员或客户端），请在页面确认。',
          });
          continue;
        }
        chunkOut.push({
          entryKey: item.target.entryKey,
          ok: true,
          downloadUrl: link.downloadUrl,
          filename: sanitizeDownloadFilename(item.target.pathSegments, params.shareKey),
          status: 'SUBMITTED',
          message: '已获取直链，正在提交至浏览器下载队列...',
        });
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : '未知错误';
      const isAuth = detail === 'AUTH_REQUIRED' || /login|登录|401|412/i.test(detail);
      for (const item of slice) {
        chunkOut.push({
          entryKey: item.target.entryKey,
          ok: false,
          status: isAuth ? 'NEEDS_USER' : 'UNAVAILABLE',
          message: isAuth
            ? '夸克接口要求先登录账号或触发验证，请在页面确认后重试。'
            : `直链获取失败（${detail}）`,
        });
      }
    }

    emitChunk(chunkOut);
  }

  return allResults;
}

export async function executeDirectBatchDownloads(params: {
  shareKey: string;
  passcode?: string;
  startFid?: string;
  targets: Array<{
    entryKey: string;
    pathSegments: string[];
    publicId?: string;
  }>;
  fetchImpl?: typeof fetch;
  downloadImpl?: (opts: { url: string; filename: string }) => Promise<number>;
}): Promise<QuarkDirectDownloadResult[]> {
  const resolved = await resolveDirectDownloadLinks(params);
  const downloadFn =
    params.downloadImpl ??
    (async (opts: { url: string; filename: string }) => {
      return chrome.downloads.download({
        url: opts.url,
        filename: opts.filename,
        conflictAction: 'uniquify',
        saveAs: false,
      });
    });

  const results: QuarkDirectDownloadResult[] = [];
  for (const item of resolved) {
    if (!item.ok || !item.downloadUrl || !item.filename) {
      results.push({
        entryKey: item.entryKey,
        ok: false,
        status: item.status,
        message: item.message,
      });
      continue;
    }

    try {
      const downloadId = await downloadFn({
        url: item.downloadUrl,
        filename: item.filename,
      });
      results.push({
        entryKey: item.entryKey,
        ok: true,
        downloadId,
        status: 'SUBMITTED',
        message: '已提交至浏览器下载队列（未保存直链）。',
      });
    } catch (err) {
      results.push({
        entryKey: item.entryKey,
        ok: false,
        status: 'UNAVAILABLE',
        message: `浏览器下载启动失败：${err instanceof Error ? err.message : '未知错误'}`,
      });
    }
  }

  return results;
}
