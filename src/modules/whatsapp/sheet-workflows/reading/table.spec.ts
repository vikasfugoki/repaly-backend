import { describe, expect, it } from '@jest/globals';
import { SHEET_LIMITS } from './limits';
import { SheetReadError } from './sheet-read.error';
import { cellOf, tableOf } from './table';

describe('tableOf', () => {
  it('names the columns from the first row and makes each later row a record', () => {
    expect(
      tableOf([
        ['Order ID', ' Phone ', 'Status'],
        ['#1001', ' 98765 43210 ', 'Shipped'],
        ['#1002', '9123456780'],
      ]),
    ).toEqual({
      columns: ['Order ID', 'Phone', 'Status'],
      rows: [
        { 'Order ID': '#1001', Phone: '98765 43210', Status: 'Shipped' },
        { 'Order ID': '#1002', Phone: '9123456780', Status: '' },
      ],
    });
  });

  it('gives a column without a name its letter, and a repeated name a number', () => {
    const { columns, rows } = tableOf([
      ['Status', '', 'status', 'Status'],
      ['a', 'b', 'c', 'd'],
    ]);

    expect(columns).toEqual(['Status', 'Column B', 'status (2)', 'Status (3)']);
    expect(rows[0]['Column B']).toBe('b');
  });

  it('leaves out a column with no name and no values, wherever it is', () => {
    const cells = [
      ['', 'Order ID', '', 'Phone', ''],
      ['', '#1', '', '98765', ''],
    ];
    cells[1][40] = ' ';

    expect(tableOf(cells).columns).toEqual(['Order ID', 'Phone']);
  });

  it('takes braces out of a name, as it is used inside {{row.<name>}}', () => {
    expect(tableOf([['{Order}} ID', 'Multi\n  line']]).columns).toEqual([
      'Order ID',
      'Multi line',
    ]);
  });

  it('cuts a very long value, and refuses too many columns or no rows at all', () => {
    const long = 'x'.repeat(SHEET_LIMITS.cellLength + 50);

    expect(tableOf([['Note'], [long]]).rows[0].Note).toHaveLength(
      SHEET_LIMITS.cellLength,
    );
    expect(() =>
      tableOf([
        Array.from({ length: SHEET_LIMITS.columns + 1 }, (_, i) => `c${i}`),
      ]),
    ).toThrow(
      new SheetReadError(
        `The sheet has more than ${SHEET_LIMITS.columns} columns`,
      ),
    );
    expect(() => tableOf([])).toThrow('The sheet is empty');
  });

  it('keeps a column called like something every object has', () => {
    const { rows } = tableOf([
      ['__proto__', 'constructor'],
      ['a', 'b'],
    ]);

    expect(cellOf(rows[0], '__proto__')).toBe('a');
    expect(cellOf(rows[0], 'constructor')).toBe('b');
    expect(cellOf(rows[0], 'toString')).toBe('');
    expect(JSON.parse(JSON.stringify(rows[0]))).toEqual(rows[0]);
  });
});
