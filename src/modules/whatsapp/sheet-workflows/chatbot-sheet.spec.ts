import { describe, expect, it } from '@jest/globals';
import {
  CHATBOT_LIMITS,
  chatbotSheetOf,
  personalDataWarnings,
} from './chatbot-sheet';
import { tableOf } from './reading/table';
import type { SheetChatbot } from './workflow.types';

const ORDERS = tableOf([
  ['Order ID', 'Customer', 'Phone', 'Status', 'Cost'],
  ['#1', 'Ravi', '98765 43210', 'Shipped', '400'],
  ['#2', 'Asha', '+91 91234 56780', 'Packed', '500'],
  ['#3', 'Ravi', '+919876543210', 'Delivered', '600'],
  ['#4', 'Nobody', 'ask', 'Packed', '700'],
]);
const customers: SheetChatbot = {
  share_with: 'row_customer',
  columns: ['Order ID', 'Status'],
  about: 'Orders',
};
const everyone: SheetChatbot = { ...customers, share_with: 'everyone' };
const build = (chatbot: SheetChatbot, table = ORDERS) =>
  chatbotSheetOf('w1', 'Orders', table, chatbot, 'Phone');
const rowsOf = (data: string) => JSON.parse(data) as string[][];

describe('a sheet whose rows belong to customers', () => {
  it('keeps the rows of each customer apart, under the number WhatsApp knows them by', () => {
    const { header, items, leftOut } = build(customers);
    expect(
      Object.fromEntries(
        items.map((item) => [item.item_key, rowsOf(item.data)]),
      ),
    ).toEqual({
      'row#w1#919876543210': [
        ['#1', 'Shipped'],
        ['#3', 'Delivered'],
      ],
      'row#w1#919123456780': [['#2', 'Packed']],
    });
    expect(header).toMatchObject({
      share_with: 'row_customer',
      version: null,
      parts: 0,
      rows: 3,
    });
    expect(leftOut).toBe(1);
  });

  it('never lets a column out that was not chosen', () => {
    const all = JSON.stringify(build(customers));
    for (const secret of ['Cost', '400', 'Ravi', 'Asha', 'Nobody']) {
      expect(all).not.toContain(secret);
    }
  });

  it('keeps the last rows of a customer who has very many', () => {
    const many = tableOf([
      ['Order ID', 'Phone', 'Status'],
      ...Array.from({ length: 50 }, (_, n) => [
        `#${n + 1}`,
        '9876543210',
        'Packed',
      ]),
    ]);
    const { items, leftOut } = build(customers, many);
    const rows = rowsOf(items[0].data);
    expect(rows).toHaveLength(CHATBOT_LIMITS.customerRows);
    expect(rows.at(-1)).toEqual(['#50', 'Packed']);
    expect(leftOut).toBe(30);
  });
});

describe('a sheet for everyone', () => {
  const products = (count: number, size = 10) =>
    tableOf([
      ['Order ID', 'Status'],
      ...Array.from({ length: count }, (_, n) => [
        `P${n + 1}`,
        'x'.repeat(size),
      ]),
    ]);

  it('keeps all rows with the chosen columns, under a version of what they say', () => {
    const first = build(everyone, products(3));
    expect(first.items).toHaveLength(1);
    expect(first.items[0].item_key).toBe(
      `part#w1#${first.header.version}#0001`,
    );
    expect(first.header).toMatchObject({
      rows: 3,
      parts: 1,
      columns: ['Order ID', 'Status'],
    });

    expect(build(everyone, products(3)).header.version).toBe(
      first.header.version,
    );
    expect(build(everyone, products(4)).header.version).not.toBe(
      first.header.version,
    );
  });

  it('splits a long sheet, in order, into parts DynamoDB takes', () => {
    const { items, header } = build(everyone, products(1500, 400));
    expect(items.length).toBeGreaterThan(1);
    expect(header.parts).toBe(items.length);
    for (const { data } of items)
      expect(Buffer.byteLength(data)).toBeLessThan(390_000);
    expect(items.flatMap(({ data }) => rowsOf(data)).map(([id]) => id)).toEqual(
      Array.from({ length: 1500 }, (_, n) => `P${n + 1}`),
    );
  });

  it('leaves out what is over the limit, and says how much', () => {
    expect(build(everyone, products(5_200))).toMatchObject({
      header: { rows: 5_000 },
      leftOut: 200,
    });
    const big = build(everyone, products(4_000, 490));
    expect(big.header.rows).toBeLessThan(4_000);
    expect(big.header.rows + big.leftOut).toBe(4_000);
  });

  it('does without a column that is gone from the sheet', () => {
    const { header } = build({ ...everyone, columns: ['Price', 'Status'] });
    expect(header.columns).toEqual(['Status']);
  });
});

describe('personalDataWarnings', () => {
  it('warns about numbers and addresses anyone could ask for, and about nothing else', () => {
    const table = tableOf([
      ['Shop', 'Call', 'Mail', 'Price'],
      ['Delhi', '98765 43210', 'a@acme.com', '1299'],
      ['Pune', '91234 56780', 'b@acme.com', '899'],
    ]);
    const shared = { ...everyone, columns: ['Shop', 'Call', 'Mail', 'Price'] };
    expect(personalDataWarnings(table, shared)).toEqual([
      'The column Call has phone numbers. The chatbot can tell them to anyone who asks.',
      'The column Mail has email addresses. The chatbot can tell them to anyone who asks.',
    ]);
    expect(
      personalDataWarnings(table, { ...shared, share_with: 'row_customer' }),
    ).toEqual([]);
    expect(personalDataWarnings(table, null)).toEqual([]);
  });
});
