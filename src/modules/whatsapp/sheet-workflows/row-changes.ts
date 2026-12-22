import { createHash } from 'crypto';
import { normalizePhoneNumber } from '../whatsapp-broadcast.excel';
import { cellOf, type Row, type SheetTable } from './reading/table';
import { foldStatus } from './workflow-rules';

/** Which columns tell a sheet's rows apart, say who each is about, and carry the status. */
export interface RowMapping {
  key_column: string;
  phone_column: string | null;
  name_column: string | null;
  status_column: string | null;
}

export interface ScannedRow {
  key: string;
  /** Digits only, with the country code, as WhatsApp wants it. Null when the sheet has no phone column. */
  phone: string | null;
  name: string | null;
  status: string;
  values: Row;
}

export interface Skipped {
  /** Rows with nothing in the key column. */
  without_key: number;
  /** Rows whose key an earlier row already has. The first one counts. */
  repeated_key: number;
  /** Rows whose phone number is missing or can't be a number. */
  without_phone: number;
}

const KEY_LENGTH = 200;
const STATUS_LENGTH = 100;

/** The rows a message can go out for: each has a key no earlier row has, and a phone number when the sheet has those. */
export function scanRows(
  table: SheetTable,
  mapping: RowMapping,
): { rows: ScannedRow[]; skipped: Skipped } {
  const { key_column, phone_column, name_column, status_column } = mapping;
  const rows: ScannedRow[] = [];
  const skipped: Skipped = {
    without_key: 0,
    repeated_key: 0,
    without_phone: 0,
  };
  const seen = new Set<string>();

  for (const values of table.rows) {
    const key = cellOf(values, key_column).slice(0, KEY_LENGTH);
    if (!key) {
      skipped.without_key++;
      continue;
    }
    if (seen.has(key)) {
      skipped.repeated_key++;
      continue;
    }
    seen.add(key);
    const phone = phone_column
      ? normalizePhoneNumber(cellOf(values, phone_column))
      : null;
    if (phone_column && !phone) {
      skipped.without_phone++;
      continue;
    }
    rows.push({
      key,
      phone,
      name: (name_column && cellOf(values, name_column)) || null,
      status: status_column
        ? cellOf(values, status_column).slice(0, STATUS_LENGTH)
        : '',
      values,
    });
  }
  return { rows, skipped };
}

/** A row as it was at the last read. `version` goes up by one each time something a rule looks at changes. */
export interface KnownRow {
  status: string;
  version: number;
  /** A mark of the value of each column a rule watches, '' for an empty one. */
  marks?: Record<string, string>;
}

/** Enough to tell a value from another, without keeping the value itself. */
export function markOf(value: string): string {
  const folded = value.replace(/\s+/g, ' ').trim();
  return folded
    ? createHash('sha1').update(folded).digest('base64url').slice(0, 12)
    : '';
}

export const marksOf = (
  row: ScannedRow,
  watched: string[],
): Record<string, string> =>
  Object.fromEntries(
    watched.map((column) => [column, markOf(cellOf(row.values, column))]),
  );

export interface RowChange {
  row: ScannedRow;
  /** The version the row gets once this change is remembered. */
  version: number;
  isNew: boolean;
  statusChanged: boolean;
  previousStatus: string | null;
  /** Watched columns that have another value now, and not an empty one. */
  changed: string[];
  /** Those of them that were empty before. */
  filled: string[];
  /** False when only a column watched from now on is remembered, and nothing really changed. */
  isChange: boolean;
}

/**
 * The rows that are new, or whose status or a watched column is not what it
 * was. Edits to other columns are not changes: no rule looks at them.
 */
export function diffRows(
  rows: ScannedRow[],
  known: ReadonlyMap<string, KnownRow>,
  watched: string[] = [],
): RowChange[] {
  const changes: RowChange[] = [];
  for (const row of rows) {
    const before = known.get(row.key);
    if (!before) {
      const filled = watched.filter((column) => cellOf(row.values, column));
      changes.push({
        row,
        version: 1,
        isNew: true,
        statusChanged: true,
        previousStatus: null,
        changed: filled,
        filled,
        isChange: true,
      });
      continue;
    }

    const statusChanged = foldStatus(before.status) !== foldStatus(row.status);
    const marks = marksOf(row, watched);
    const different = watched.filter(
      (column) =>
        before.marks?.[column] !== undefined &&
        before.marks[column] !== marks[column],
    );
    const unknown = watched.some(
      (column) => before.marks?.[column] === undefined,
    );
    const isChange = statusChanged || different.length > 0;
    if (!isChange && !unknown) continue;

    const changed = different.filter((column) => marks[column] !== '');
    changes.push({
      row,
      version: before.version + (isChange ? 1 : 0),
      isNew: false,
      statusChanged,
      previousStatus: before.status,
      changed,
      filled: changed.filter((column) => before.marks?.[column] === ''),
      isChange,
    });
  }
  return changes;
}
