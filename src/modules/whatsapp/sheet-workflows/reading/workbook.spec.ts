import { describe, expect, it } from '@jest/globals';
import * as ExcelJS from 'exceljs';
import { SheetReadError } from './sheet-read.error';
import { isWorkbook, workbookRows } from './workbook';

async function fileOf(
  rows: unknown[][],
  change: (sheet: ExcelJS.Worksheet) => void = () => undefined,
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Orders');
  sheet.addRows(rows);
  change(sheet);
  workbook.addWorksheet('Other').addRows([['Second sheet']]);
  return Buffer.from((await workbook.xlsx.writeBuffer()) as ArrayBuffer);
}

describe('workbookRows', () => {
  it('reads the first sheet as text, a long number in full', async () => {
    const file = await fileOf([
      ['Order ID', 'Phone', 'Amount', 'Paid'],
      ['#1001', 919876543210, 1499.5, true],
      [],
      ['#1002', '09123456780', 20, false],
    ]);

    expect(isWorkbook(file)).toBe(true);
    expect(await workbookRows(file, 10)).toEqual([
      ['Order ID', 'Phone', 'Amount', 'Paid'],
      ['#1001', '919876543210', '1499.5', 'true'],
      ['#1002', '09123456780', '20', 'false'],
    ]);
  });

  it('writes a date out in words, takes the result of a formula, and nothing for an error', async () => {
    const file = await fileOf([
      ['Ordered', 'Delivered', 'Total', 'Broken'],
      [
        new Date(Date.UTC(2026, 11, 18)),
        new Date(Date.UTC(2026, 11, 20, 14, 30)),
        { formula: 'A1&"x"', result: 'Shipped' },
        { error: '#N/A' },
      ],
    ]);

    expect((await workbookRows(file, 10))[1]).toEqual([
      '18 Dec 2026',
      '20 Dec 2026 14:30',
      'Shipped',
      '',
    ]);
  });

  it('stops at the row limit', async () => {
    const file = await fileOf([['a'], [1], [2], [3]]);

    await expect(workbookRows(file, 3)).rejects.toThrow(
      new SheetReadError('The sheet has more than 2 rows'),
    );
  });

  it('refuses a zip that is no Excel file, and the old .xls format', async () => {
    const notExcel = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.alloc(40, 7),
    ]);
    const oldExcel = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0]),
      Buffer.alloc(40),
    ]);

    await expect(workbookRows(notExcel, 10)).rejects.toThrow(
      'The Excel file could not be read',
    );
    await expect(workbookRows(oldExcel, 10)).rejects.toThrow(
      'Old .xls files cannot be read. Save the file as .xlsx or .csv',
    );
  });

  it('does not take a CSV for an Excel file', () => {
    expect(isWorkbook(Buffer.from('Name,Phone\n'))).toBe(false);
  });
});
