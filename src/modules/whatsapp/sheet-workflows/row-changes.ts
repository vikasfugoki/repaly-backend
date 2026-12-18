import { normalizePhoneNumber } from '../whatsapp-broadcast.excel';
import { cellOf, type Row, type SheetTable } from './reading/table';
import { foldStatus } from './workflow-rules';

/** Which columns tell a sheet's rows apart, say who each is about, and carry the status. */
export interface RowMapping {
  key_column: string;
  phone_column: string;
  name_column: string | null;
  status_column: string;
}

export interface ScannedRow {
  key: string;
  /** Digits only, with the country code, as WhatsApp wants it. */
  phone: string;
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

/** The rows a message can go out for: each has a key no earlier row has, and a phone number. */
export function scanRows(
  table: SheetTable,
  mapping: RowMapping,
): { rows: ScannedRow[]; skipped: Skipped } {
  const rows: ScannedRow[] = [];
  const skipped: Skipped = {
    without_key: 0,
    repeated_key: 0,
    without_phone: 0,
  };
  const seen = new Set<string>();

  for (const values of table.rows) {
    const key = cellOf(values, mapping.key_column).slice(0, KEY_LENGTH);
    if (!key) {
      skipped.without_key++;
      continue;
    }
    if (seen.has(key)) {
      skipped.repeated_key++;
      continue;
    }
    seen.add(key);
    const phone = normalizePhoneNumber(cellOf(values, mapping.phone_column));
    if (!phone) {
      skipped.without_phone++;
      continue;
    }
    rows.push({
      key,
      phone,
      name:
        (mapping.name_column && cellOf(values, mapping.name_column)) || null,
      status: cellOf(values, mapping.status_column).slice(0, STATUS_LENGTH),
      values,
    });
  }
  return { rows, skipped };
}

/** A row as it was at the last read. `version` goes up by one each time its status changes. */
export interface KnownRow {
  status: string;
  version: number;
}

export interface RowChange {
  row: ScannedRow;
  /** The version the row gets once this change is remembered. */
  version: number;
  isNew: boolean;
  previousStatus: string | null;
}

/**
 * The rows that are new, or whose status is not what it was. Edits to other
 * columns are not changes: only the status decides what is sent.
 */
export function diffRows(
  rows: ScannedRow[],
  known: ReadonlyMap<string, KnownRow>,
): RowChange[] {
  const changes: RowChange[] = [];
  for (const row of rows) {
    const before = known.get(row.key);
    if (!before) {
      changes.push({ row, version: 1, isNew: true, previousStatus: null });
    } else if (foldStatus(before.status) !== foldStatus(row.status)) {
      changes.push({
        row,
        version: before.version + 1,
        isNew: false,
        previousStatus: before.status,
      });
    }
  }
  return changes;
}
