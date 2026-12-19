import { createHash } from 'crypto';
import { normalizePhoneNumber } from '../whatsapp-broadcast.excel';
import { cellOf, type Row, type SheetTable } from './reading/table';
import type { SheetChatbot } from './workflow.types';

/**
 * A sheet as the AI chatbot has it, in `whatsapp_chatbot_sheets`:
 *   - `account_id` (partition key) = phone_number_id
 *   - `item_key` (sort key), one of
 *       sheet#<workflow_id>                    what the sheet is (`ChatbotSheetHeader`)
 *       row#<workflow_id>#<phone>              the rows of one customer
 *       part#<workflow_id>#<version>#<number>  a part of the rows anyone may see
 * The `whatsapp_processor` Lambda reads it for each customer message. It never
 * sees a row or a column that is not in here, and asks for `row#...` only with
 * the number the customer writes from.
 */
export interface ChatbotItem {
  item_key: string;
  /** JSON: the rows, each a list of values in the order of the header's columns. */
  data: string;
  /** Of `data`, to write only what changed. */
  hash: string;
}

export interface ChatbotSheetHeader {
  name: string;
  about: string | null;
  share_with: SheetChatbot['share_with'];
  columns: string[];
  /** Of the `part#` items. Null when the rows belong to customers. */
  version: string | null;
  parts: number;
  rows: number;
  /** When the sheet was last read. */
  checked_at: string;
}

export interface ChatbotSheet {
  header: Omit<ChatbotSheetHeader, 'checked_at'>;
  items: ChatbotItem[];
  leftOut: number;
}

/** The Lambda holds the rows anyone may see in memory, so they have a limit. */
export const CHATBOT_LIMITS = {
  everyoneRows: 5_000,
  everyoneBytes: 1_000_000,
  partBytes: 250_000,
  /** Of one customer: the last ones in the sheet. */
  customerRows: 20,
  customerBytes: 60_000,
} as const;

export const sheetKey = (workflowId: string) => `sheet#${workflowId}`;
export const rowPrefix = (workflowId: string) => `row#${workflowId}#`;
export const partPrefix = (workflowId: string) => `part#${workflowId}#`;

const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');

const hashOf = (text: string): string =>
  createHash('sha1').update(text).digest('hex');

const itemOf = (item_key: string, rows: string[]): ChatbotItem => {
  const data = `[${rows.join(',')}]`;
  return { item_key, data, hash: hashOf(data) };
};

/** What the chatbot gets of a sheet. `columns` may be fewer than chosen, when some are gone from the sheet. */
export function chatbotSheetOf(
  workflowId: string,
  name: string,
  table: SheetTable,
  chatbot: SheetChatbot,
  phoneColumn: string | null,
): ChatbotSheet {
  const columns = chatbot.columns.filter((c) => table.columns.includes(c));
  const header = {
    name,
    about: chatbot.about,
    share_with: chatbot.share_with,
    columns,
    version: null,
    parts: 0,
  };
  // A row with nothing in the chosen columns tells the chatbot nothing.
  const rows = table.rows.flatMap((row) => {
    const values = columns.map((column) => cellOf(row, column));
    return values.some(Boolean) ? [{ row, json: JSON.stringify(values) }] : [];
  });

  return chatbot.share_with === 'everyone'
    ? forEveryone(workflowId, header, rows)
    : forCustomers(workflowId, header, rows, phoneColumn);
}

type ReadyRow = { row: Row; json: string };
type HeaderStart = Omit<ChatbotSheetHeader, 'checked_at' | 'rows'>;

function forEveryone(
  workflowId: string,
  header: HeaderStart,
  rows: ReadyRow[],
): ChatbotSheet {
  const parts: string[][] = [[]];
  let partBytes = 0;
  let total = 0;
  let taken = 0;
  for (const { json } of rows) {
    const bytes = bytesOf(json) + 1;
    if (
      taken >= CHATBOT_LIMITS.everyoneRows ||
      total + bytes > CHATBOT_LIMITS.everyoneBytes
    ) {
      break;
    }
    if (partBytes + bytes > CHATBOT_LIMITS.partBytes) {
      parts.push([]);
      partBytes = 0;
    }
    parts[parts.length - 1].push(json);
    partBytes += bytes;
    total += bytes;
    taken++;
  }

  // Under a new version the parts are new items, so a reader never gets half of each.
  const version = hashOf(
    JSON.stringify([header.columns, parts.map((part) => part.join())]),
  ).slice(0, 12);
  return {
    header: { ...header, version, parts: parts.length, rows: taken },
    items: parts.map((part, index) =>
      itemOf(
        `${partPrefix(workflowId)}${version}#${String(index + 1).padStart(4, '0')}`,
        part,
      ),
    ),
    leftOut: rows.length - taken,
  };
}

function forCustomers(
  workflowId: string,
  header: HeaderStart,
  rows: ReadyRow[],
  phoneColumn: string | null,
): ChatbotSheet {
  const byPhone = new Map<string, string[]>();
  let leftOut = 0;
  for (const { row, json } of rows) {
    const phone = phoneColumn && normalizePhoneNumber(cellOf(row, phoneColumn));
    if (!phone) leftOut++;
    else if (byPhone.has(phone)) byPhone.get(phone)!.push(json);
    else byPhone.set(phone, [json]);
  }

  let kept = 0;
  const items = [...byPhone].map(([phone, all]) => {
    const mine = all.slice(-CHATBOT_LIMITS.customerRows);
    let bytes = mine.reduce((sum, json) => sum + bytesOf(json) + 1, 0);
    while (bytes > CHATBOT_LIMITS.customerBytes && mine.length > 1) {
      bytes -= bytesOf(mine.shift()!) + 1;
    }
    kept += mine.length;
    leftOut += all.length - mine.length;
    return itemOf(`${rowPrefix(workflowId)}${phone}`, mine);
  });
  return { header: { ...header, rows: kept }, items, leftOut };
}

const EMAIL = /^\S+@\S+\.\S+$/;

/**
 * What the seller should look at before everyone can ask about these columns:
 * those that hold phone numbers or email addresses. Shops do share their own,
 * so this only warns.
 */
export function personalDataWarnings(
  table: SheetTable,
  chatbot: SheetChatbot | null,
): string[] {
  if (chatbot?.share_with !== 'everyone') return [];
  return chatbot.columns.flatMap((column) => {
    const values = table.rows.map((row) => cellOf(row, column)).filter(Boolean);
    const isMostly = (test: (value: string) => boolean) =>
      values.length > 0 && values.filter(test).length > values.length / 2;
    const what = isMostly((value) => EMAIL.test(value))
      ? 'email addresses'
      : isMostly(
            (v) =>
              v.replace(/\D/g, '').length >= 10 && !!normalizePhoneNumber(v),
          )
        ? 'phone numbers'
        : null;
    return what
      ? [
          `The column ${column} has ${what}. The chatbot can tell them to anyone who asks.`,
        ]
      : [];
  });
}
