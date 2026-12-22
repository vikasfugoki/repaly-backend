import { SheetReadError } from './sheet-read.error';

type Delimiter = ',' | ';' | '\t';

const BOM = '\uFEFF';

/** Bytes to text: UTF-16 when the file says so, UTF-8 when it is valid, else the Windows encoding Excel saves in. */
export function textOf(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** Whichever of comma, semicolon and tab the first line has most of, outside quotes. Comma on a tie. */
const delimiterOf = (text: string): Delimiter => {
  const counts: Record<Delimiter, number> = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && (char === '\n' || char === '\r')) break;
    else if (!quoted && char in counts) counts[char as Delimiter]++;
  }
  return (['\t', ';'] as const).reduce<Delimiter>(
    (best, each) => (counts[each] > counts[best] ? each : best),
    ',',
  );
};

/**
 * The rows of a CSV file. A quoted value may hold the delimiter, line breaks and doubled
 * quotes; CRLF, LF and CR all end a row; blank lines are skipped. Stops with an error
 * past `maxRows`, so a huge file is never held whole.
 */
export function parseCsv(input: string, maxRows: number): string[][] {
  const text = input.startsWith(BOM) ? input.slice(1) : input;
  const delimiter = delimiterOf(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let fieldStarted = false;

  const endField = () => {
    row.push(field);
    field = '';
    fieldStarted = false;
  };
  const endRow = () => {
    endField();
    if (row.some((value) => value.trim() !== '')) {
      if (rows.length === maxRows) {
        throw new SheetReadError(`The sheet has more than ${maxRows - 1} rows`);
      }
      rows.push(row);
    }
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char !== '"') field += char;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (char === '"' && !fieldStarted) {
      quoted = true;
      fieldStarted = true;
    } else if (char === delimiter) {
      endField();
    } else if (char === '\r' || char === '\n') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else {
      field += char;
      fieldStarted = true;
    }
  }
  if (quoted)
    throw new SheetReadError('The file has a quote that never closes');
  if (field !== '' || fieldStarted || row.length > 0) endRow();
  return rows;
}
