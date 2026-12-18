import { SHEET_LIMITS } from './limits';
import { SheetReadError } from './sheet-read.error';

export type Row = Record<string, string>;

/** A sheet as we work with it: its first row names the columns, each later row is one record. */
export interface SheetTable {
  columns: string[];
  rows: Row[];
}

/** A row's value in a column, and nothing for a column it doesn't have, whatever that column is called. */
export const cellOf = (row: Row, column: string): string =>
  Object.prototype.hasOwnProperty.call(row, column) ? row[column] : '';

/** A, B, ..., Z, AA: the column as the sheet letters it. */
const letterOf = (index: number): string => {
  let letters = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  }
  return letters;
};

/** Names from the header row. Braces go, as a name is used inside {{row.<name>}}; an empty one gets its letter, a repeated one a number. */
function columnsOf(header: string[], positions: number[]): string[] {
  const taken = new Set<string>();
  return positions.map((position) => {
    const base =
      (header[position] ?? '')
        .replace(/[{}]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, SHEET_LIMITS.columnNameLength) ||
      `Column ${letterOf(position)}`;
    let name = base;
    for (let copy = 2; taken.has(name.toLowerCase()); copy++) {
      name = `${base} (${copy})`;
    }
    taken.add(name.toLowerCase());
    return name;
  });
}

/** Turns the cells of a file into a table. `cells` has no blank rows. A column with nothing in it, name or values, is left out. */
export function tableOf(cells: string[][]): SheetTable {
  const [header, ...body] = cells;
  if (!header) throw new SheetReadError('The sheet is empty');

  const used: boolean[] = [];
  for (const row of cells) {
    row.forEach((value, position) => {
      if (value?.trim()) used[position] = true;
    });
  }
  const positions = [...used.keys()].filter((position) => used[position]);
  if (positions.length > SHEET_LIMITS.columns) {
    throw new SheetReadError(
      `The sheet has more than ${SHEET_LIMITS.columns} columns`,
    );
  }
  const columns = columnsOf(header, positions);
  const rows = body.map(
    (row): Row =>
      Object.fromEntries(
        positions.map((position, index) => [
          columns[index],
          (row[position] ?? '').trim().slice(0, SHEET_LIMITS.cellLength),
        ]),
      ),
  );
  return { columns, rows };
}
