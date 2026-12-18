import { Injectable } from '@nestjs/common';
import { parseCsv, textOf } from './csv';
import { SHEET_LIMITS } from './limits';
import { type Downloaded, SheetFetcher } from './sheet-fetcher';
import { type SheetLink, sheetLinkOf, type SheetSource } from './sheet-link';
import { SheetReadError } from './sheet-read.error';
import { type SheetTable, tableOf } from './table';
import { isWorkbook, workbookRows } from './workbook';

export interface ReadSheet extends SheetTable {
  source: SheetSource;
}

const NOT_SHARED: Record<SheetSource, string> = {
  google_sheets:
    'This sheet is not open to everyone. In Google Sheets choose Share, then "Anyone with the link"',
  file: 'This link needs a login. Use a link that anyone can open',
};
const NOT_FOUND: Record<SheetSource, string> = {
  google_sheets:
    'Google could not find this sheet or tab. Open the tab you want and copy its link again',
  file: 'Nothing was found at this link',
};
const A_WEB_PAGE =
  'This link opens a web page, not the sheet itself. Use a Google Sheets link, or a link that downloads the .xlsx or .csv file';

const looksLikeHtml = ({ contentType, bytes }: Downloaded): boolean =>
  /^text\/html\b/i.test(contentType) ||
  /^\s*<(!doctype|html)\b/i.test(bytes.subarray(0, 200).toString('latin1'));

/** Why the answer is not a sheet, in words the brand can act on. Null when it is one. */
function problemOf({ source }: SheetLink, file: Downloaded): string | null {
  const { status } = file;
  if (status === 401 || status === 403) return NOT_SHARED[source];
  if (status === 400 || status === 404 || status === 410) {
    return NOT_FOUND[source];
  }
  if (status === 429 || status >= 500) {
    return 'The site that holds the sheet is not answering right now';
  }
  if (status >= 400) return `The link answered with an error (${status})`;
  if (looksLikeHtml(file)) {
    return source === 'google_sheets' ? NOT_SHARED[source] : A_WEB_PAGE;
  }
  if (file.bytes.length === 0) return 'The sheet is empty';
  return null;
}

/** Reads the sheet behind a public link: a Google Sheet, or an .xlsx or .csv file. */
@Injectable()
export class SheetReader {
  constructor(private readonly fetcher: SheetFetcher) {}

  /** Throws SheetReadError, with a message fit to show. */
  async read(url: string): Promise<ReadSheet> {
    const link = sheetLinkOf(url);
    const file = await this.fetcher.download(link.downloadUrl);
    const problem = problemOf(link, file);
    if (problem) throw new SheetReadError(problem);

    const maxRows = SHEET_LIMITS.rows + 1;
    const cells = isWorkbook(file.bytes)
      ? await workbookRows(file.bytes, maxRows)
      : parseCsv(textOf(file.bytes), maxRows);
    return { source: link.source, ...tableOf(cells) };
  }
}
