import { SheetReadError } from './sheet-read.error';
import { httpsUrlOf } from './url-guard';

export const SHEET_SOURCES = ['google_sheets', 'file'] as const;
export type SheetSource = (typeof SHEET_SOURCES)[number];

export interface SheetLink {
  source: SheetSource;
  /** The address that answers with the sheet's file, not the page a browser shows. */
  downloadUrl: string;
}

const GOOGLE_SHEET = /^\/spreadsheets\/d\/([\w-]{20,})(?:\/|$)/;
const GOOGLE_PUBLISHED = /^\/spreadsheets\/d\/e\/([\w-]{20,})(?:\/|$)/;

/** The tab a Google link points at: `gid` is in the address or after its #. */
const tabOf = (url: URL): string | null => {
  const gid =
    url.searchParams.get('gid') ?? /(?:^#|[#&])gid=(\d+)/.exec(url.hash)?.[1];
  return gid && /^\d+$/.test(gid) ? gid : null;
};

/**
 * Turns a link as copied from the browser into the one that downloads the sheet. A Google
 * Sheets link becomes the CSV of its tab, so the values come as the sheet shows them.
 * Any other link is taken to be the file itself (.xlsx or .csv).
 */
export function sheetLinkOf(raw: string): SheetLink {
  const url = httpsUrlOf(raw);
  if (url.hostname !== 'docs.google.com') {
    url.hash = '';
    return { source: 'file', downloadUrl: url.toString() };
  }

  const gid = tabOf(url);
  const published = GOOGLE_PUBLISHED.exec(url.pathname);
  if (published) {
    const tab = gid ? `&gid=${gid}&single=true` : '';
    return {
      source: 'google_sheets',
      downloadUrl: `https://docs.google.com/spreadsheets/d/e/${published[1]}/pub?output=csv${tab}`,
    };
  }
  const sheet = GOOGLE_SHEET.exec(url.pathname);
  if (!sheet) {
    throw new SheetReadError(
      'This Google link is not a sheet. Open the sheet and copy the link from the address bar',
    );
  }
  return {
    source: 'google_sheets',
    downloadUrl: `https://docs.google.com/spreadsheets/d/${sheet[1]}/export?format=csv${gid ? `&gid=${gid}` : ''}`,
  };
}
