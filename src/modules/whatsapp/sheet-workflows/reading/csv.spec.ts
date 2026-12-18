import { describe, expect, it } from '@jest/globals';
import { parseCsv, textOf } from './csv';
import { SheetReadError } from './sheet-read.error';

describe('parseCsv', () => {
  it('reads quoted values that hold commas, quotes and line breaks', () => {
    expect(
      parseCsv(
        'Order ID,Address,Note\r\n#1,"12, MG Road\nPune","She said ""ok"""\r\n#2,,\r\n',
        10,
      ),
    ).toEqual([
      ['Order ID', 'Address', 'Note'],
      ['#1', '12, MG Road\nPune', 'She said "ok"'],
      ['#2', '', ''],
    ]);
  });

  it('skips blank lines, and takes a last line without a line break', () => {
    expect(parseCsv('\uFEFFa,b\n\n,\n  \nc,d', 10)).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('tells semicolons and tabs from commas by the first line', () => {
    expect(parseCsv('Name;Amount\nAsha;1,5\n', 10)).toEqual([
      ['Name', 'Amount'],
      ['Asha', '1,5'],
    ]);
    expect(parseCsv('Name\tCity\nAsha\tPune, MH\n', 10)).toEqual([
      ['Name', 'City'],
      ['Asha', 'Pune, MH'],
    ]);
  });

  it('keeps a quote in the middle of a value as it is', () => {
    expect(parseCsv('Size\n5" wide\n', 10)).toEqual([['Size'], ['5" wide']]);
  });

  it('stops at the row limit instead of holding a huge file', () => {
    expect(() => parseCsv('a\n1\n2\n3\n', 3)).toThrow(
      new SheetReadError('The sheet has more than 2 rows'),
    );
    expect(parseCsv('a\n1\n2\n', 3)).toHaveLength(3);
  });

  it('refuses a quote that never closes', () => {
    expect(() => parseCsv('a,b\n"open,1\n', 10)).toThrow(
      'The file has a quote that never closes',
    );
  });
});

describe('textOf', () => {
  it('reads UTF-8, UTF-16 with its mark, and the Windows encoding Excel saves in', () => {
    expect(textOf(Buffer.from('नाम,₹\n'))).toBe('नाम,₹\n');
    expect(
      textOf(
        Buffer.concat([
          Buffer.from([0xff, 0xfe]),
          Buffer.from('a,é', 'utf16le'),
        ]),
      ),
    ).toBe('a,é');
    expect(textOf(Buffer.from([0x43, 0x61, 0x66, 0xe9]))).toBe('Café');
  });
});
