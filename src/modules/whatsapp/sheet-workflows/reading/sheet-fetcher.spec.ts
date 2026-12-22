import { beforeEach, describe, expect, it } from '@jest/globals';
import { SHEET_LIMITS } from './limits';
import { SheetFetcher, type TransportResponse } from './sheet-fetcher';
import { SheetReadError } from './sheet-read.error';

const PUBLIC = [{ address: '142.250.72.14', family: 4 as const }];

describe('SheetFetcher', () => {
  const answers = new Map<string, Partial<TransportResponse> | Error>();
  const asked: string[] = [];
  let fetcher: SheetFetcher;

  const answer = (url: string, response: Partial<TransportResponse> | Error) =>
    answers.set(url, response);
  const redirect = (to: string, status = 302) => ({
    status,
    headers: { location: to },
  });

  beforeEach(() => {
    answers.clear();
    asked.length = 0;
    fetcher = new SheetFetcher();
    fetcher.resolve = (host) =>
      Promise.resolve(
        host === 'internal.example'
          ? [{ address: '10.0.0.5', family: 4 as const }]
          : PUBLIC,
      );
    fetcher.transport = (url, addresses) => {
      asked.push(url.toString());
      expect(addresses).toEqual(PUBLIC);
      const found = answers.get(url.toString());
      if (found instanceof Error) return Promise.reject(found);
      return Promise.resolve({
        status: 200,
        headers: {},
        body: Buffer.alloc(0),
        ...found,
      });
    };
  });

  it('follows redirects to the file, and says which host answered', async () => {
    answer(
      'https://docs.google.com/export',
      redirect('https://cdn.example/a', 307),
    );
    answer('https://cdn.example/a', redirect('/b'));
    answer('https://cdn.example/b', {
      headers: { 'content-type': 'text/csv; charset=utf-8' },
      body: Buffer.from('a,b\n'),
    });

    await expect(
      fetcher.download('https://docs.google.com/export'),
    ).resolves.toEqual({
      status: 200,
      host: 'cdn.example',
      contentType: 'text/csv; charset=utf-8',
      bytes: Buffer.from('a,b\n'),
    });
    expect(asked).toEqual([
      'https://docs.google.com/export',
      'https://cdn.example/a',
      'https://cdn.example/b',
    ]);
  });

  it('hands back an error answer for the reader to explain', async () => {
    answer('https://files.acme.com/gone.csv', { status: 404 });

    await expect(
      fetcher.download('https://files.acme.com/gone.csv'),
    ).resolves.toMatchObject({ status: 404, host: 'files.acme.com' });
  });

  it('refuses a redirect into our own network, or off https, before connecting', async () => {
    answer(
      'https://files.acme.com/a',
      redirect('https://internal.example/admin'),
    );
    answer('https://files.acme.com/b', redirect('http://files.acme.com/b'));
    answer(
      'https://files.acme.com/c',
      redirect('https://169.254.169.254/latest'),
    );

    await expect(fetcher.download('https://files.acme.com/a')).rejects.toThrow(
      'internal.example is a private address, which cannot be read',
    );
    await expect(fetcher.download('https://files.acme.com/b')).rejects.toThrow(
      'The link must start with https://',
    );
    await expect(fetcher.download('https://files.acme.com/c')).rejects.toThrow(
      'private address',
    );
    expect(asked).toEqual([
      'https://files.acme.com/a',
      'https://files.acme.com/b',
      'https://files.acme.com/c',
    ]);
  });

  it('gives up on a link that keeps redirecting, or redirects to nowhere', async () => {
    answer('https://loop.example/', redirect('https://loop.example/'));
    answer('https://files.acme.com/nowhere', { status: 302, headers: {} });

    await expect(fetcher.download('https://loop.example/')).rejects.toThrow(
      new SheetReadError('The link redirects too many times'),
    );
    expect(asked).toHaveLength(SHEET_LIMITS.redirects + 1);
    await expect(
      fetcher.download('https://files.acme.com/nowhere'),
    ).rejects.toThrow('The link redirects without saying where to');
  });

  it('puts a failed connection in words, without the details', async () => {
    answer(
      'https://down.example/',
      Object.assign(new Error('connect ECONNREFUSED 142.250.72.14:443'), {
        code: 'ECONNREFUSED',
      }),
    );
    answer(
      'https://slow.example/',
      Object.assign(new Error('The operation was aborted'), {
        name: 'AbortError',
      }),
    );

    await expect(fetcher.download('https://down.example/')).rejects.toThrow(
      new SheetReadError('The link could not be reached'),
    );
    await expect(fetcher.download('https://slow.example/')).rejects.toThrow(
      new SheetReadError('The link did not answer within 15 seconds'),
    );
  });
});
