export interface ParsedQuarkShareUrl {
  isQuarkShare: boolean;
  shareKey: string | null;
  fragmentRoute: string;
  folderFid: string | null;
  canonicalShareUrl: string | null;
}

const QUARK_SHARE_HOST = 'pan.quark.cn';
const SHARE_PATH_RE = /^\/s\/([A-Za-z0-9_-]+)(?:\/.*)?$/;
const FRAGMENT_FOLDER_RE = /\/list\/share\/([^/?#]+)/;

/**
 * Extracts the current folder fid from Quark hash routes such as:
 * #/list/share/67a7804d4ba74a72a17a1b010222d412 or #/list/share/id1/id2
 */
export function extractFolderFidFromFragment(fragmentRoute: string): string | null {
  if (!fragmentRoute) return null;
  const idx = fragmentRoute.indexOf('/list/share/');
  if (idx < 0) {
    const m = FRAGMENT_FOLDER_RE.exec(fragmentRoute);
    return m ? m[1] : null;
  }
  const rest = fragmentRoute
    .slice(idx + '/list/share/'.length)
    .split(/[?#]/)[0]
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  if (rest.length === 0) return null;
  const last = rest[rest.length - 1];
  const hexMatch = /^([a-f0-9]{32})(?:-|$)/i.exec(last);
  return hexMatch ? hexMatch[1] : last;
}

/**
 * Separates the path shareKey from hash/fragment routing on https://pan.quark.cn/s/*
 */
export function parseQuarkShareUrl(rawUrl: string): ParsedQuarkShareUrl {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.hostname !== QUARK_SHARE_HOST) {
      return {
        isQuarkShare: false,
        shareKey: null,
        fragmentRoute: '',
        folderFid: null,
        canonicalShareUrl: null,
      };
    }

    const match = SHARE_PATH_RE.exec(parsed.pathname);
    if (!match) {
      return {
        isQuarkShare: false,
        shareKey: null,
        fragmentRoute: parsed.hash,
        folderFid: null,
        canonicalShareUrl: null,
      };
    }

    const shareKey = match[1];
    const fragmentRoute = parsed.hash || '';
    return {
      isQuarkShare: true,
      shareKey,
      fragmentRoute,
      folderFid: extractFolderFidFromFragment(fragmentRoute),
      canonicalShareUrl: `https://${QUARK_SHARE_HOST}/s/${shareKey}`,
    };
  } catch {
    return {
      isQuarkShare: false,
      shareKey: null,
      fragmentRoute: '',
      folderFid: null,
      canonicalShareUrl: null,
    };
  }
}

export function isSameShare(urlA: string, urlB: string): boolean {
  const a = parseQuarkShareUrl(urlA);
  const b = parseQuarkShareUrl(urlB);
  return Boolean(a.isQuarkShare && b.isQuarkShare && a.shareKey === b.shareKey);
}
