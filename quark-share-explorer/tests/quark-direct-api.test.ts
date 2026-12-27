import { describe, expect, it } from 'vitest';
import {
  executeDirectBatchDownloads,
  sanitizeDownloadFilename,
} from '../src/download/quark-direct-api';

describe('Optional GeZi-style Quark Direct Batch Download', () => {
  it('sanitizes nested paths cleanly under QuarkShare/<shareKey>/', () => {
    expect(
      sanitizeDownloadFilename(['docs', 'v2', 'bad:name*?.txt'], 'abc123'),
    ).toBe('QuarkShare/abc123/docs/v2/bad_name__.txt');
  });

  it('resolves stoken -> detail -> file/download and hands off to chrome.downloads', async () => {
    const downloadCalls: Array<{ url: string; filename: string }> = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/share/sharepage/token')) {
        return new Response(
          JSON.stringify({ status: 200, code: 0, data: { stoken: 'stk_test' } }),
          { status: 200 },
        );
      }
      if (url.includes('/share/sharepage/detail') && url.includes('pdir_fid=0')) {
        return new Response(
          JSON.stringify({
            status: 200,
            code: 0,
            data: {
              list: [
                { fid: 'dir_docs', file_name: 'docs', size: 0, dir: true, share_fid_token: 't_dir' },
              ],
            },
            metadata: { _total: 1 },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/share/sharepage/detail') && url.includes('pdir_fid=dir_docs')) {
        return new Response(
          JSON.stringify({
            status: 200,
            code: 0,
            data: {
              list: [
                {
                  fid: 'fid_readme',
                  file_name: 'readme.txt',
                  size: 2048,
                  dir: false,
                  share_fid_token: 'tok_readme',
                },
              ],
            },
            metadata: { _total: 1 },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/file/download')) {
        return new Response(
          JSON.stringify({
            status: 200,
            code: 0,
            data: [
              {
                fid: 'fid_readme',
                file_name: 'readme.txt',
                download_url: 'https://dl-pc.drive.quark.cn/temp/readme.txt?auth_key=demo',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const results = await executeDirectBatchDownloads({
      shareKey: 'shareDemo',
      targets: [
        {
          entryKey: 'id:shareDemo\0fid_readme',
          pathSegments: ['docs', 'readme.txt'],
          publicId: 'fid_readme',
        },
      ],
      fetchImpl: mockFetch,
      downloadImpl: async (opts) => {
        downloadCalls.push(opts);
        return 42;
      },
    });

    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(true);
    expect(results[0].status).toBe('SUBMITTED');
    expect(results[0].downloadId).toBe(42);
    expect(downloadCalls).toEqual([
      {
        url: 'https://dl-pc.drive.quark.cn/temp/readme.txt?auth_key=demo',
        filename: 'QuarkShare/shareDemo/docs/readme.txt',
      },
    ]);
  });

  it('caches directory listing once and streams /file/download in chunks of 10', async () => {
    let detailCalls = 0;
    let downloadApiCalls = 0;
    const chunkSizes: number[] = [];

    const items = Array.from({ length: 15 }, (_, i) => ({
      fid: `f_${i + 1}`,
      file_name: `song-${i + 1}.wav`,
      size: 1024,
      dir: false,
      share_fid_token: `tok_${i + 1}`,
    }));

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/share/sharepage/token')) {
        return new Response(
          JSON.stringify({ status: 200, code: 0, data: { stoken: 'stk_batch' } }),
          { status: 200 },
        );
      }
      if (url.includes('/share/sharepage/detail')) {
        detailCalls += 1;
        return new Response(
          JSON.stringify({
            status: 200,
            code: 0,
            data: { list: items },
            metadata: { _total: 15 },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/file/download')) {
        downloadApiCalls += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { fids: string[] };
        return new Response(
          JSON.stringify({
            status: 200,
            code: 0,
            data: body.fids.map((fid) => ({
              fid,
              file_name: `${fid}.wav`,
              download_url: `https://dl-pc.drive.quark.cn/${fid}.wav`,
            })),
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const { resolveDirectDownloadLinks } = await import('../src/download/quark-direct-api');
    const results = await resolveDirectDownloadLinks({
      shareKey: 'share15',
      startFid: 'folder1',
      targets: items.map((it) => ({
        entryKey: `id:share15\0${it.fid}`,
        pathSegments: [it.file_name],
        publicId: it.fid,
      })),
      fetchImpl: mockFetch,
      onChunkResolved: (chunk) => chunkSizes.push(chunk.length),
    });

    expect(results).toHaveLength(15);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(detailCalls).toBe(1); // directory listed only ONCE for all 15 files!
    expect(downloadApiCalls).toBe(2); // 10 + 5 batched requests
    expect(chunkSizes).toEqual([10, 5]);
  });

  it('returns NEEDS_USER cleanly when Quark API responds 401', async () => {
    const mockFetch: typeof fetch = async () => new Response('Unauthorized', { status: 401 });
    const results = await executeDirectBatchDownloads({
      shareKey: 'shareLocked',
      targets: [
        {
          entryKey: 'id:shareLocked\0f1',
          pathSegments: ['secret.pdf'],
          publicId: 'f1',
        },
      ],
      fetchImpl: mockFetch,
    });

    expect(results[0].ok).toBe(false);
    expect(results[0].status).toBe('NEEDS_USER');
  });
});
