import type { IncomingHttpHeaders } from 'node:http';
import { request } from 'node:https';
import { Injectable } from '@nestjs/common';
import { SHEET_LIMITS } from './limits';
import { SheetReadError } from './sheet-read.error';
import {
  checkUrl,
  type ResolvedAddress,
  type ResolveHost,
  resolveHost,
} from './url-guard';

export interface TransportResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export type Transport = (
  url: URL,
  addresses: ResolvedAddress[],
) => Promise<TransportResponse>;

export interface Downloaded {
  status: number;
  /** The host that answered in the end, after redirects. */
  host: string;
  contentType: string;
  bytes: Buffer;
}

class TooLarge extends Error {}

const isRedirect = (status: number): boolean => status >= 300 && status < 400;

/** One GET that connects only to the addresses already checked, and gives up past the size or time limit. */
export const httpsGet: Transport = (url, addresses) =>
  new Promise((resolve, reject) => {
    const call = request(
      url,
      {
        method: 'GET',
        headers: {
          Accept: 'text/csv,application/vnd.ms-excel,*/*;q=0.5',
          'Accept-Encoding': 'identity',
          'User-Agent': 'Mozilla/5.0 (compatible; SheetReader/1.0)',
        },
        signal: AbortSignal.timeout(SHEET_LIMITS.timeoutMs),
        lookup: (_hostname, options, done) =>
          options.all
            ? done(null, addresses)
            : done(null, addresses[0].address, addresses[0].family),
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > SHEET_LIMITS.fileBytes) call.destroy(new TooLarge());
          else if (!isRedirect(status)) chunks.push(chunk);
        });
        response.on('end', () =>
          resolve({
            status,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
        response.on('error', reject);
      },
    );
    call.on('error', reject);
    call.end();
  });

const megabytes = (bytes: number): number => bytes / 1024 / 1024;

const reasonOf = (error: unknown): string => {
  if (error instanceof TooLarge) {
    return `The file is larger than ${megabytes(SHEET_LIMITS.fileBytes)} MB`;
  }
  const { name, code } = error as { name?: string; code?: string };
  if (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    code === 'ABORT_ERR'
  ) {
    return `The link did not answer within ${SHEET_LIMITS.timeoutMs / 1000} seconds`;
  }
  return 'The link could not be reached';
};

/** Downloads what a public link answers with. Every hop's host is checked before connecting to it. */
@Injectable()
export class SheetFetcher {
  resolve: ResolveHost = resolveHost;
  transport: Transport = httpsGet;

  async download(start: string): Promise<Downloaded> {
    let current = start;
    for (let hop = 0; hop <= SHEET_LIMITS.redirects; hop++) {
      const { url, addresses } = await checkUrl(current, this.resolve);
      const response = await this.transport(url, addresses).catch(
        (error: unknown) => {
          throw new SheetReadError(reasonOf(error));
        },
      );
      if (!isRedirect(response.status)) {
        return {
          status: response.status,
          host: url.hostname,
          contentType: String(response.headers['content-type'] ?? ''),
          bytes: response.body,
        };
      }
      const { location } = response.headers;
      if (!location) {
        throw new SheetReadError('The link redirects without saying where to');
      }
      current = new URL(location, url).toString();
    }
    throw new SheetReadError('The link redirects too many times');
  }
}
