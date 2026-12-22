import { describe, expect, it } from '@jest/globals';
import {
  buildMessage,
  fillPlaceholders,
  placeholderProblems,
  previewBody,
  readWorkflowTemplate,
} from './workflow-rules';
import type { SheetWorkflowRule } from './workflow.types';

type Filled = Pick<
  SheetWorkflowRule,
  'variables' | 'named' | 'header' | 'buttons'
>;

const template = (body: string, others: any[] = []) => ({
  name: 'order_update',
  language: 'en',
  components: [{ type: 'BODY', text: body }, ...others],
});

const rule = (changes: Partial<Filled> = {}): Filled => ({
  variables: [
    { name: '1', value: '{{contact.name}}' },
    { name: '2', value: '{{row.Order ID}}' },
  ],
  named: false,
  header: null,
  buttons: [],
  ...changes,
});

const row = {
  'Order ID': '#1001',
  Customer: 'Ravi Kumar',
  Status: 'Shipped',
  Courier: '',
};

describe('readWorkflowTemplate', () => {
  it('lists the body variables in the order Meta wants them', () => {
    expect(
      readWorkflowTemplate(
        template('Order {{2}} for {{1}} is out. Thanks {{ 1 }}! Track: {{10}}'),
      ),
    ).toEqual({
      bodyText: 'Order {{2}} for {{1}} is out. Thanks {{ 1 }}! Track: {{10}}',
      variableNames: ['1', '2', '10'],
      named: false,
      header: null,
      buttons: [],
    });
  });

  it('keeps named variables as they appear, and says they are named', () => {
    expect(
      readWorkflowTemplate(
        template('Hi {{customer}}, order {{order_id}} shipped'),
      ),
    ).toMatchObject({ variableNames: ['customer', 'order_id'], named: true });
  });

  it('leaves a header and buttons alone that are the same in every message', () => {
    expect(
      readWorkflowTemplate(
        template('Shipped', [
          { type: 'HEADER', format: 'TEXT', text: 'Order update' },
          {
            type: 'BUTTONS',
            buttons: [
              { type: 'QUICK_REPLY', text: 'Thanks' },
              { type: 'URL', url: 'https://acme.com/track' },
            ],
          },
        ]),
      ),
    ).toMatchObject({ header: null, buttons: [], variableNames: [] });
  });

  it('asks for a photo, a header variable, and what a button leaves open', () => {
    expect(
      readWorkflowTemplate(
        template('Shipped', [{ type: 'HEADER', format: 'IMAGE' }]),
      ).header,
    ).toEqual({ type: 'image', name: null });
    expect(
      readWorkflowTemplate(
        template('Shipped', [
          { type: 'HEADER', format: 'TEXT', text: 'Order {{1}}' },
        ]),
      ).header,
    ).toEqual({ type: 'text', name: null });
    expect(
      readWorkflowTemplate(
        template('Shipped', [
          { type: 'HEADER', format: 'TEXT', text: 'Order {{order_id}}' },
        ]),
      ).header,
    ).toEqual({ type: 'text', name: 'order_id' });
    expect(
      readWorkflowTemplate(
        template('Shipped', [
          {
            type: 'BUTTONS',
            buttons: [
              { type: 'QUICK_REPLY', text: 'Thanks' },
              { type: 'URL', url: 'https://acme.com/track/{{1}}' },
              { type: 'COPY_CODE', example: 'SAVE10' },
            ],
          },
        ]),
      ).buttons,
    ).toEqual([
      { index: 1, kind: 'url', base: 'https://acme.com/track/' },
      { index: 2, kind: 'copy_code', base: '' },
    ]);
  });

  it('refuses video and document headers, and carousels', () => {
    expect(() =>
      readWorkflowTemplate(
        template('Shipped', [{ type: 'HEADER', format: 'VIDEO' }]),
      ),
    ).toThrow('Templates with video headers are not supported.');
    expect(() =>
      readWorkflowTemplate(
        template('Shipped', [{ type: 'CAROUSEL', cards: [] }]),
      ),
    ).toThrow('Carousel templates are not supported.');
  });
});

describe('placeholderProblems', () => {
  const columns = ['Order ID', 'Customer'];

  it('accepts columns of the sheet, the contact name, and plain text', () => {
    expect(
      placeholderProblems(
        'Order {{row.Order ID}} for {{ contact.name }}',
        columns,
      ),
    ).toEqual([]);
    expect(placeholderProblems('Acme Store', columns)).toEqual([]);
  });

  it('names a column the sheet does not have, an unknown placeholder, and one left open', () => {
    expect(placeholderProblems('{{row.Courier}}', columns)).toEqual([
      'The sheet has no column Courier',
    ]);
    expect(placeholderProblems('{{order}}', columns)).toEqual([
      '{{order}} is not known. Use {{row.<column>}} or {{contact.name}}',
    ]);
    expect(placeholderProblems('{{row.Customer', columns)).toEqual([
      'A {{ }} placeholder is not closed',
    ]);
  });
});

describe('fillPlaceholders', () => {
  it('fills columns and the contact name, and leaves a missing one empty', () => {
    expect(
      fillPlaceholders(
        '{{contact.name}}: {{row.Order ID}} {{row.Missing}}{{row.toString}}',
        row,
        'Ravi',
      ),
    ).toBe('Ravi: #1001 ');
    expect(fillPlaceholders('{{contact.name}}!', row, null)).toBe('!');
  });
});

describe('buildMessage', () => {
  it('fills the body variables in order, by position', () => {
    expect(buildMessage(rule(), row, 'Ravi Kumar')).toEqual({
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: 'Ravi Kumar' },
            { type: 'text', text: '#1001' },
          ],
        },
      ],
      values: { '1': 'Ravi Kumar', '2': '#1001' },
      empty: [],
      problem: null,
    });
  });

  it('sends named variables with their names', () => {
    const named = rule({
      named: true,
      variables: [{ name: 'order_id', value: 'No. {{row.Order ID}}' }],
    });

    expect(buildMessage(named, row, null).components).toEqual([
      {
        type: 'body',
        parameters: [
          { type: 'text', parameter_name: 'order_id', text: 'No. #1001' },
        ],
      },
    ]);
  });

  it('sends no components for a template without variables', () => {
    expect(buildMessage(rule({ variables: [] }), row, null)).toEqual({
      components: [],
      values: {},
      empty: [],
      problem: null,
    });
  });

  it('says which variables came out empty, as Meta would refuse the message', () => {
    const tracking = rule({
      variables: [
        { name: '1', value: '{{contact.name}}' },
        { name: '2', value: '{{row.Courier}}' },
      ],
    });

    expect(buildMessage(tracking, row, null).empty).toEqual(['1', '2']);
  });

  it('takes line breaks and runs of spaces out of a value, which Meta refuses', () => {
    const address = rule({
      variables: [{ name: '1', value: '{{row.Address}}' }],
    });

    expect(
      buildMessage(
        address,
        { Address: ' 12, MG Road\n\tPune      411001 ' },
        null,
      ).values,
    ).toEqual({ '1': '12, MG Road Pune 411001' });
  });
});

describe('buildMessage, outside the body', () => {
  const link = (changes: object = {}) => ({
    index: 0,
    kind: 'url' as const,
    base: 'https://track.acme.com/',
    value: '{{row.Link}}',
    ...changes,
  });
  const only = (changes: Partial<Filled>) =>
    rule({ variables: [], ...changes });

  it('fills a photo header from a link in the row', () => {
    const photo = only({
      header: { type: 'image', name: null, value: '{{row.Photo}}' },
    });
    const built = buildMessage(
      photo,
      { Photo: 'https://cdn.acme.com/a.jpg' },
      null,
    );
    expect(built.problem).toBeNull();
    expect(built.components).toEqual([
      {
        type: 'header',
        parameters: [
          { type: 'image', image: { link: 'https://cdn.acme.com/a.jpg' } },
        ],
      },
    ]);
    expect(buildMessage(photo, { Photo: 'a.jpg' }, null).problem).toBe(
      'The photo in the header needs an https link, not "a.jpg"',
    );
    expect(buildMessage(photo, { Photo: '' }, null).problem).toBe(
      'The row has nothing to fill the header with',
    );
  });

  it('fills a header variable, by name when it has one', () => {
    expect(
      buildMessage(
        only({
          header: { type: 'text', name: 'order_id', value: '{{row.Order ID}}' },
        }),
        row,
        null,
      ).components,
    ).toEqual([
      {
        type: 'header',
        parameters: [
          { type: 'text', parameter_name: 'order_id', text: '#1001' },
        ],
      },
    ]);
  });

  it('fills the end of a button link, also when the row has the whole link', () => {
    const sentWith = (Link: string) =>
      buildMessage(only({ buttons: [link()] }), { Link }, null).components;
    const expected = [
      {
        type: 'button',
        sub_type: 'url',
        index: '0',
        parameters: [{ type: 'text', text: 'AB12' }],
      },
    ];
    expect(sentWith('AB12')).toEqual(expected);
    expect(sentWith('https://track.acme.com/AB12')).toEqual(expected);
  });

  it('fills a coupon button, and says which button came out empty', () => {
    const coupon = only({
      buttons: [link({ index: 1, kind: 'copy_code', value: '{{row.Code}}' })],
    });
    expect(buildMessage(coupon, { Code: 'SAVE10' }, null).components).toEqual([
      {
        type: 'button',
        sub_type: 'copy_code',
        index: '1',
        parameters: [{ type: 'coupon_code', coupon_code: 'SAVE10' }],
      },
    ]);
    expect(buildMessage(coupon, {}, null).problem).toBe(
      'The row has nothing to fill button 2 with',
    );
  });
});

describe('previewBody', () => {
  it('shows the template with its variables filled in', () => {
    expect(
      previewBody('Hi {{1}}, order {{ 2 }} is on its way. {{3}}', {
        '1': 'Ravi',
        '2': '#1001',
      }),
    ).toBe('Hi Ravi, order #1001 is on its way. ');
  });
});
