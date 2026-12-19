import { describe, expect, it } from '@jest/globals';
import type { RowChange } from './row-changes';
import {
  isTriggeredBy,
  noLongerFits,
  numberIn,
  unmetCondition,
  upgradeRule,
} from './rule-matching';
import type {
  RuleCondition,
  RuleTrigger,
  SheetWorkflowRule,
} from './workflow.types';

const rule = (
  trigger: RuleTrigger,
  changes: Partial<SheetWorkflowRule> = {},
): SheetWorkflowRule => ({
  id: 'r1',
  trigger,
  conditions: [],
  delay_minutes: 0,
  once_per_row: false,
  send_to: null,
  template_name: 't',
  language: 'en',
  variables: [],
  named: false,
  header: null,
  buttons: [],
  ...changes,
});
const row = (status: string, values: Record<string, string> = {}) => ({
  key: '#1',
  phone: '919876543210',
  name: null,
  status,
  values,
});
const change = (changes: Partial<RowChange> = {}): RowChange => ({
  row: row('Shipped'),
  version: 2,
  isNew: false,
  statusChanged: false,
  previousStatus: 'Packed',
  changed: [],
  filled: [],
  isChange: true,
  ...changes,
});

describe('isTriggeredBy', () => {
  const shipped = rule({ type: 'status', status: ' SHIPPED ' });

  it('goes by the status only when the status changed, whatever its case', () => {
    expect(isTriggeredBy(shipped, change({ statusChanged: true }), true)).toBe(
      true,
    );
    expect(isTriggeredBy(shipped, change({ changed: ['Link'] }), true)).toBe(
      false,
    );
    expect(
      isTriggeredBy(
        shipped,
        change({ statusChanged: true, row: row('Packed') }),
        true,
      ),
    ).toBe(false);
  });

  it('tells a filled column from a changed one', () => {
    const filled = rule({ type: 'column_filled', column: 'Link' });
    const changed = rule({ type: 'column_changed', column: 'Link' });
    const edit = change({ changed: ['Link'] });
    expect(isTriggeredBy(changed, edit, true)).toBe(true);
    expect(isTriggeredBy(filled, edit, true)).toBe(false);
    expect(
      isTriggeredBy(
        filled,
        change({ changed: ['Link'], filled: ['Link'] }),
        true,
      ),
    ).toBe(true);
  });

  it('counts a new row as a change only when told to, but always for a rule about new rows', () => {
    const added = change({ isNew: true, statusChanged: true });
    expect(isTriggeredBy(shipped, added, true)).toBe(true);
    expect(isTriggeredBy(shipped, added, false)).toBe(false);
    expect(isTriggeredBy(rule({ type: 'new_row' }), added, false)).toBe(true);
    expect(
      isTriggeredBy(
        rule({ type: 'new_row' }),
        change({ statusChanged: true }),
        true,
      ),
    ).toBe(false);
  });

  it('never goes by a row that was only remembered', () => {
    expect(
      isTriggeredBy(
        rule({ type: 'column_changed', column: 'Link' }),
        change({ isChange: false, changed: ['Link'] }),
        true,
      ),
    ).toBe(false);
  });
});

describe('unmetCondition', () => {
  const cells = {
    Amount: '₹1,299.00',
    Payment: 'COD',
    City: 'New Delhi',
    Code: '007',
    Note: '',
  };

  it.each<[string, RuleCondition['is'], string | null]>([
    ['Payment', 'equals', 'cod'],
    ['Payment', 'not_equals', 'Prepaid'],
    ['City', 'contains', 'delhi'],
    ['City', 'not_contains', 'Mumbai'],
    ['Amount', 'greater_than', '1000'],
    ['Amount', 'less_than', '1299.5'],
    ['Note', 'empty', null],
    ['Payment', 'not_empty', null],
  ])('%s %s %s holds', (column, is, value) => {
    expect(unmetCondition([{ column, is, value }], cells)).toBeNull();
  });

  it('wants all of them, and names the first that fails', () => {
    expect(
      unmetCondition(
        [
          { column: 'Payment', is: 'equals', value: 'COD' },
          { column: 'Amount', is: 'greater_than', value: '2000' },
          { column: 'Note', is: 'not_empty', value: null },
        ],
        cells,
      ),
    ).toBe('Amount is not more than 2000');
  });

  it('takes a cell without a number for neither more nor less', () => {
    for (const is of ['greater_than', 'less_than'] as const) {
      expect(
        unmetCondition([{ column: 'City', is, value: '1' }], cells),
      ).not.toBeNull();
    }
  });

  it('compares plain numbers as numbers, and codes as text', () => {
    expect(
      unmetCondition([{ column: 'Code', is: 'equals', value: '7' }], cells),
    ).not.toBeNull();
    expect(
      unmetCondition([{ column: 'Amount', is: 'equals', value: '1299' }], {
        Amount: '1,299.00',
      }),
    ).toBeNull();
  });
});

describe('numberIn', () => {
  it.each([
    ['1299', 1299],
    ['₹1,25,000', 125000],
    ['Rs. 499/-', 499],
    ['-5.5', -5.5],
    ['10 kg', 10],
    ['', null],
    ['10-20', null],
    ['10 Dec 2026', null],
    ['N/A', null],
  ])('reads %s as %s', (cell, expected) => {
    expect(numberIn(cell)).toBe(expected);
  });
});

describe('noLongerFits', () => {
  const paid = rule(
    { type: 'status', status: 'Confirmed' },
    { conditions: [{ column: 'Paid', is: 'equals', value: 'No' }] },
  );

  it('goes by the status and the conditions as they are now', () => {
    expect(noLongerFits(paid, row('confirmed', { Paid: 'No' }))).toBeNull();
    expect(noLongerFits(paid, row('Cancelled', { Paid: 'No' }))).toBe(
      'The status is now "Cancelled"',
    );
    expect(noLongerFits(paid, row('Confirmed', { Paid: 'Yes' }))).toBe(
      'Paid is not No',
    );
  });
});

describe('upgradeRule', () => {
  it('makes a rule with a trigger of one that only knew a status, with the same id each time', () => {
    const old = {
      status: 'Delivered',
      template_name: 'welcome_eaf41f',
      language: 'en',
      variables: [{ name: '1', value: '{{row.Customer Name}}' }],
      named: false,
      header_media_id: null,
    };
    const upgraded = upgradeRule(old);
    expect(upgraded).toMatchObject({
      trigger: { type: 'status', status: 'Delivered' },
      conditions: [],
      delay_minutes: 0,
      send_to: null,
      template_name: 'welcome_eaf41f',
      variables: old.variables,
    });
    expect(upgradeRule({ ...old, status: ' delivered' }).id).toBe(upgraded.id);
    expect(upgradeRule(upgraded)).toBe(upgraded);
  });
});
