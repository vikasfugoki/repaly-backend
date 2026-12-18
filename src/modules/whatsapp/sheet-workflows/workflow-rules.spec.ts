import { describe, expect, it } from '@jest/globals';
import {
  buildMessage,
  fillPlaceholders,
  findRule,
  placeholderProblems,
  previewBody,
  readWorkflowTemplate,
} from './workflow-rules';
import type { SheetWorkflowRule } from './workflow.types';

const template = (body: string, others: any[] = []) => ({
  name: 'order_update',
  language: 'en',
  components: [{ type: 'BODY', text: body }, ...others],
});

const rule = (changes: Partial<SheetWorkflowRule> = {}): SheetWorkflowRule => ({
  status: 'Shipped',
  template_name: 'order_shipped',
  language: 'en',
  variables: [
    { name: '1', value: '{{contact.name}}' },
    { name: '2', value: '{{row.Order ID}}' },
  ],
  named: false,
  header_media_id: null,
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
      hasPhotoHeader: false,
      variableNames: ['1', '2', '10'],
      named: false,
    });
  });

  it('keeps named variables as they appear, and says they are named', () => {
    expect(
      readWorkflowTemplate(
        template('Hi {{customer}}, order {{order_id}} shipped'),
      ),
    ).toMatchObject({ variableNames: ['customer', 'order_id'], named: true });
  });

  it('takes a text header and plain buttons, and notes a photo header', () => {
    const buttons = {
      type: 'BUTTONS',
      buttons: [{ type: 'URL', url: 'https://acme.com/track' }],
    };

    expect(
      readWorkflowTemplate(
        template('Shipped', [
          { type: 'HEADER', format: 'TEXT', text: 'Order update' },
          buttons,
        ]),
      ),
    ).toMatchObject({ hasPhotoHeader: false, variableNames: [] });
    expect(
      readWorkflowTemplate(
        template('Shipped', [{ type: 'HEADER', format: 'IMAGE' }]),
      ).hasPhotoHeader,
    ).toBe(true);
  });

  it('refuses variables outside the body, and video or document headers', () => {
    expect(() =>
      readWorkflowTemplate(
        template('Shipped', [
          { type: 'HEADER', format: 'TEXT', text: 'Order {{1}}' },
        ]),
      ),
    ).toThrow(
      'Variables are only supported in the template body, not in the header or buttons.',
    );
    expect(() =>
      readWorkflowTemplate(
        template('Shipped', [
          {
            type: 'BUTTONS',
            buttons: [{ type: 'URL', url: 'https://acme.com/{{1}}' }],
          },
        ]),
      ),
    ).toThrow('Variables are only supported in the template body');
    expect(() =>
      readWorkflowTemplate(
        template('Shipped', [{ type: 'HEADER', format: 'VIDEO' }]),
      ),
    ).toThrow('Templates with video headers are not supported.');
  });
});

describe('findRule', () => {
  const rules = [rule(), rule({ status: 'Out for delivery' })];

  it('finds the rule of a status whatever its case and spacing', () => {
    expect(findRule(rules, ' shipped ')).toBe(rules[0]);
    expect(findRule(rules, 'OUT  FOR   DELIVERY')).toBe(rules[1]);
  });

  it('finds nothing for a status without a rule, or an empty one', () => {
    expect(findRule(rules, 'Delivered')).toBeUndefined();
    expect(findRule([rule({ status: '' })], '')).toBeUndefined();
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
