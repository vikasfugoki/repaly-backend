import { describe, expect, it, jest } from '@jest/globals';
import * as ExcelJS from 'exceljs';
import type { Downloaded, SheetFetcher } from './sheet-fetcher';
import { SheetReader } from './sheet-reader.service';

const GOOGLE =
  'https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit?gid=3';
const FILE = 'https://files.acme.com/orders.xlsx';

describe('SheetReader', () => {
  const fetcher = { download: jest.fn<SheetFetcher['download']>() };
  const reader = new SheetReader(fetcher as unknown as SheetFetcher);

  const answers = (file: Partial<Downloaded>) =>
    fetcher.download.mockResolvedValue({
      status: 200,
      host: 'files.acme.com',
      contentType: '',
      bytes: Buffer.alloc(0),
      ...file,
    });

  it('reads a Google Sheet as the CSV of the tab in the link', async () => {
    answers({
      contentType: 'text/csv; charset=utf-8',
      bytes: Buffer.from('Order ID,Phone\r\n#1001,9876543210\r\n'),
    });

    await expect(reader.read(GOOGLE)).resolves.toEqual({
      source: 'google_sheets',
      columns: ['Order ID', 'Phone'],
      rows: [{ 'Order ID': '#1001', Phone: '9876543210' }],
    });
    expect(fetcher.download).toHaveBeenCalledWith(
      'https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/export?format=csv&gid=3',
    );
  });

  it('reads an Excel file by what it is, whatever the link calls it', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Orders').addRows([['Order ID'], ['#1001']]);
    answers({
      contentType: 'application/octet-stream',
      bytes: Buffer.from((await workbook.xlsx.writeBuffer()) as ArrayBuffer),
    });

    await expect(
      reader.read('https://files.acme.com/download?id=7'),
    ).resolves.toEqual({
      source: 'file',
      columns: ['Order ID'],
      rows: [{ 'Order ID': '#1001' }],
    });
  });

  it.each([
    [
      'a Google Sheet that is not shared, which answers with the login page',
      GOOGLE,
      { contentType: 'text/html; charset=utf-8', bytes: Buffer.from('<html>') },
      'This sheet is not open to everyone. In Google Sheets choose Share, then "Anyone with the link"',
    ],
    [
      'a Google Sheet or tab that is gone',
      GOOGLE,
      { status: 400, contentType: 'text/html', bytes: Buffer.from('<html>') },
      'Google could not find this sheet or tab. Open the tab you want and copy its link again',
    ],
    [
      'a file behind a login',
      FILE,
      { status: 403 },
      'This link needs a login. Use a link that anyone can open',
    ],
    [
      'a file that is gone',
      FILE,
      { status: 404 },
      'Nothing was found at this link',
    ],
    [
      'a link to the page around the file',
      FILE,
      { bytes: Buffer.from('  <!DOCTYPE html><html><body>Sign in') },
      'This link opens a web page, not the sheet itself. Use a Google Sheets link, or a link that downloads the .xlsx or .csv file',
    ],
    [
      'a host that is busy',
      FILE,
      { status: 429 },
      'The site that holds the sheet is not answering right now',
    ],
    [
      'any other error',
      FILE,
      { status: 418 },
      'The link answered with an error (418)',
    ],
    ['an empty file', FILE, {}, 'The sheet is empty'],
  ])('explains %s', async (_, url, file, message) => {
    answers(file);

    await expect(reader.read(url)).rejects.toThrow(message);
  });
});
