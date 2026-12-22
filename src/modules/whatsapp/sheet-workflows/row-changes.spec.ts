import { describe, expect, it } from '@jest/globals';
import { diffRows, marksOf, scanRows } from './row-changes';

const mapping = {
  key_column: 'Order ID',
  phone_column: 'Phone',
  name_column: 'Customer',
  status_column: 'Status',
};
const columns = ['Order ID', 'Customer', 'Phone', 'Status'];
const row = (
  id: string,
  phone: string,
  status = 'Confirmed',
  customer = 'Ravi',
) => ({
  'Order ID': id,
  Customer: customer,
  Phone: phone,
  Status: status,
});

describe('scanRows', () => {
  it('keeps each row with a key and a phone number, with the number as WhatsApp wants it', () => {
    const { rows, skipped } = scanRows(
      {
        columns,
        rows: [
          row('#1', '98765 43210'),
          row('#2', '+1 415 555 2671', 'Shipped', ''),
        ],
      },
      mapping,
    );

    expect(rows).toEqual([
      {
        key: '#1',
        phone: '919876543210',
        name: 'Ravi',
        status: 'Confirmed',
        values: row('#1', '98765 43210'),
      },
      {
        key: '#2',
        phone: '14155552671',
        name: null,
        status: 'Shipped',
        values: row('#2', '+1 415 555 2671', 'Shipped', ''),
      },
    ]);
    expect(skipped).toEqual({
      without_key: 0,
      repeated_key: 0,
      without_phone: 0,
    });
  });

  it('leaves out and counts rows without a key, with a repeated key, or without a usable phone', () => {
    const { rows, skipped } = scanRows(
      {
        columns,
        rows: [
          row('', '9876543210'),
          row('#1', '9876543210'),
          row('#1', '9123456780', 'Shipped'),
          row('#2', 'N/A'),
          row('#3', ''),
        ],
      },
      mapping,
    );

    expect(rows.map(({ key, status }) => `${key} ${status}`)).toEqual([
      '#1 Confirmed',
    ]);
    expect(skipped).toEqual({
      without_key: 1,
      repeated_key: 1,
      without_phone: 2,
    });
  });

  it('works without a name column', () => {
    const { rows } = scanRows(
      { columns, rows: [row('#1', '9876543210')] },
      { ...mapping, name_column: null },
    );

    expect(rows[0].name).toBeNull();
  });
});

describe('diffRows', () => {
  const scanned = (id: string, status: string) =>
    scanRows({ columns, rows: [row(id, '9876543210', status)] }, mapping)
      .rows[0];

  it('finds a row that was not there before', () => {
    expect(diffRows([scanned('#1', 'Confirmed')], new Map())).toEqual([
      {
        row: scanned('#1', 'Confirmed'),
        version: 1,
        isNew: true,
        previousStatus: null,
        statusChanged: true,
        changed: [],
        filled: [],
        isChange: true,
      },
    ]);
  });

  it('finds a row whose status changed, and gives it its next version', () => {
    const known = new Map([['#1', { status: 'Confirmed', version: 3 }]]);

    expect(diffRows([scanned('#1', 'Shipped')], known)).toEqual([
      {
        row: scanned('#1', 'Shipped'),
        version: 4,
        isNew: false,
        previousStatus: 'Confirmed',
        statusChanged: true,
        changed: [],
        filled: [],
        isChange: true,
      },
    ]);
  });

  it('finds nothing when the status is the same, also when only its case or spacing differs', () => {
    const known = new Map([['#1', { status: 'Out for delivery', version: 1 }]]);

    expect(diffRows([scanned('#1', 'Out for delivery')], known)).toEqual([]);
    expect(diffRows([scanned('#1', ' OUT FOR  DELIVERY ')], known)).toEqual([]);
  });

  it('counts a status that was cleared as a change', () => {
    const known = new Map([['#1', { status: 'Shipped', version: 1 }]]);

    expect(diffRows([scanned('#1', '')], known)).toMatchObject([
      { version: 2, isNew: false, previousStatus: 'Shipped' },
    ]);
  });

  describe('with columns a rule watches', () => {
    const LINK = ['Link'];
    const withLink = (Link: string) => {
      const row = scanned('#1', 'Shipped');
      return { ...row, values: { ...row.values, Link } };
    };
    const knownWith = (Link: string) =>
      new Map([
        [
          '#1',
          {
            status: 'Shipped',
            version: 2,
            marks: marksOf(withLink(Link), LINK),
          },
        ],
      ]);

    it('tells a column that was filled from one that only changed', () => {
      expect(diffRows([withLink('a')], knownWith(''), LINK)).toMatchObject([
        { version: 3, statusChanged: false, changed: LINK, filled: LINK },
      ]);
      expect(diffRows([withLink('b')], knownWith('a'), LINK)).toMatchObject([
        { version: 3, changed: LINK, filled: [] },
      ]);
    });

    it('remembers a cleared column, so that filling it again counts', () => {
      expect(diffRows([withLink('')], knownWith('a'), LINK)).toMatchObject([
        { version: 3, isChange: true, changed: [], filled: [] },
      ]);
    });

    it('finds nothing when only the spacing differs', () => {
      expect(diffRows([withLink('a  b ')], knownWith('a b'), LINK)).toEqual([]);
    });

    it('only remembers a column it knows nothing of yet', () => {
      const known = new Map([['#1', { status: 'Shipped', version: 2 }]]);
      expect(diffRows([withLink('a')], known, LINK)).toMatchObject([
        { version: 2, isChange: false, changed: [], filled: [] },
      ]);
    });

    it('never keeps the value itself', () => {
      expect(JSON.stringify(marksOf(withLink('secret'), LINK))).not.toContain(
        'secret',
      );
    });
  });
});
