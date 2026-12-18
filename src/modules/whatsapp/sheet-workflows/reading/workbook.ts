import * as ExcelJS from 'exceljs';
import { SHEET_LIMITS } from './limits';
import { SheetReadError } from './sheet-read.error';
import { isZip, zipUnpackedSize } from './zip-size';

const ZIP = [0x50, 0x4b, 0x03, 0x04];
const OLE = [0xd0, 0xcf, 0x11, 0xe0];
const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

const startsWith = (bytes: Buffer, magic: number[]): boolean =>
  magic.every((byte, index) => bytes[index] === byte);

/** An Excel file by its first bytes: .xlsx is a zip, the old .xls an OLE file. */
export const isWorkbook = (bytes: Buffer): boolean =>
  startsWith(bytes, ZIP) || startsWith(bytes, OLE);

const two = (value: number): string => String(value).padStart(2, '0');

/** "18 Dec 2026", with the time when it has one. Excel dates carry no time zone, so they are read as written. */
const dateText = (date: Date): string => {
  if (Number.isNaN(date.getTime())) return '';
  const day = `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  return hours || minutes ? `${day} ${two(hours)}:${two(minutes)}` : day;
};

/** A cell as text. A formula gives its result, a date is written out, an error is nothing. */
const cellText = (cell: ExcelJS.Cell): string => {
  try {
    if (cell.type === ExcelJS.ValueType.Error) return '';
    const value =
      cell.type === ExcelJS.ValueType.Formula ? cell.result : cell.value;
    if (value instanceof Date) return dateText(value);
    if (value && typeof value === 'object' && 'error' in value) return '';
    return cell.text ?? '';
  } catch {
    return '';
  }
};

const UNREADABLE = 'The Excel file could not be read';

/** The rows of the first sheet of an .xlsx file, as text. Rows blank all the way across are left out. */
export async function workbookRows(
  bytes: Buffer,
  maxRows: number,
): Promise<string[][]> {
  if (startsWith(bytes, OLE)) {
    throw new SheetReadError(
      'Old .xls files cannot be read. Save the file as .xlsx or .csv',
    );
  }
  if (isZip(bytes)) {
    const unpacked = zipUnpackedSize(bytes, SHEET_LIMITS.unpackedBytes);
    if (unpacked === null) throw new SheetReadError(UNREADABLE);
    if (unpacked > SHEET_LIMITS.unpackedBytes) {
      throw new SheetReadError('The Excel file is too large');
    }
  }

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(bytes as any);
  } catch {
    throw new SheetReadError(UNREADABLE);
  }
  const sheet = workbook.worksheets[0];
  if (!sheet) throw new SheetReadError(UNREADABLE);

  const rows: string[][] = [];
  sheet.eachRow({ includeEmpty: false }, (row) => {
    const texts: string[] = [];
    row.eachCell({ includeEmpty: false }, (cell, column) => {
      texts[column - 1] = cellText(cell);
    });
    const filled = Array.from(texts, (text) => text ?? '');
    if (filled.every((text) => text.trim() === '')) return;
    if (rows.length === maxRows) {
      throw new SheetReadError(`The sheet has more than ${maxRows - 1} rows`);
    }
    rows.push(filled);
  });
  return rows;
}
