import { describe, expect, it } from '@jest/globals';
import {
  DEFAULT_LABELS,
  extrasOf,
  LIMITS,
  newAgent,
  parseAgent,
  parseArticle,
  parseTestMessages,
  SKILL_PRESETS,
} from './agent-config';

const skill = (changes: object = {}) => ({
  name: 'Return',
  when: 'The customer wants to return something',
  steps: 'Ask for the order number.',
  ...changes,
});
const fieldsOf = (fields: unknown[]) =>
  parseAgent({ actions: { save_details: { on: true, fields } } }).actions
    .save_details.fields;

describe('parseAgent', () => {
  it('fills in what is left out, as the empty form has it', () => {
    expect(parseAgent({})).toEqual(newAgent());
    expect(parseAgent(newAgent())).toEqual(newAgent());
  });

  it('keeps the id of a skill and gives a new one an id', () => {
    const [first, second] = parseAgent({
      skills: [skill({ id: 's1' }), skill({ name: 'Other', on: false })],
    }).skills;
    expect(first).toEqual({ ...skill(), id: 's1', on: true });
    expect(second).toMatchObject({ name: 'Other', on: false });
    expect(second.id).toHaveLength(36);
  });

  it('puts names and when on one line, and keeps the lines of steps', () => {
    const [saved] = parseAgent({
      skills: [skill({ name: ' A \n b ', when: 'x\n- y: z', steps: '1\n2 ' })],
    }).skills;
    expect(saved).toMatchObject({
      name: 'A b',
      when: 'x - y: z',
      steps: '1\n2',
    });
  });

  it('names the details to save, and keeps the key of a renamed one', () => {
    expect(
      fieldsOf([
        { label: 'Delivery city' },
        { label: 'Delivery-city' },
        { label: 'शहर' },
        { key: 'size', label: 'Ring size' },
        { key: '__proto__', label: '2nd number' },
      ]).map(({ key }) => key),
    ).toEqual([
      'delivery_city',
      'delivery_city_2',
      'detail',
      'size',
      'nd_number',
    ]);
  });

  it('stays quiet until resumed (0) unless hours are given, also as text', () => {
    expect(newAgent().actions.hand_over.pause_hours).toBe(0);
    const hours = (pause_hours: unknown) =>
      parseAgent({ actions: { hand_over: { pause_hours } } }).actions.hand_over
        .pause_hours;
    expect(hours(undefined)).toBe(0);
    expect(hours(0)).toBe(0);
    expect(hours('0')).toBe(0); // how older tools saved it
    expect(hours('5')).toBe(5);
    expect(hours(72)).toBe(72);
  });

  it('keeps what a skill collects, and leaves it out when there is nothing', () => {
    const [paid, plain] = parseAgent({
      skills: [
        skill({
          name: 'Paid',
          collect: ['payment_details', 'payment_screenshot', 'payment_details'],
        }),
        skill({ collect: [] }),
      ],
    }).skills;
    expect(paid.collect).toEqual(['payment_details', 'payment_screenshot']);
    expect(plain).not.toHaveProperty('collect');
  });

  it('accepts every skill it offers to start from', () => {
    expect(parseAgent({ skills: SKILL_PRESETS }).skills).toHaveLength(
      SKILL_PRESETS.length,
    );
  });

  it.each([
    [undefined, 'agent must be an object'],
    [[], 'agent must be an object'],
    [{ name: 5 }, 'The name must be text'],
    [{ instructions: 'x'.repeat(4001) }, 'at most 4000 characters'],
    [{ skills: {} }, 'skills must be a list'],
    [{ skills: ['x'] }, 'must be an object'],
    [{ skills: [skill({ when: ' ' })] }, 'When to use "Return" is missing'],
    [{ skills: [skill({ steps: '' })] }, 'The steps of "Return" is missing'],
    [{ skills: [skill(), skill({ name: 'return' })] }, 'Two skills are called'],
    [{ skills: [skill({ on: 'yes' })] }, 'must be true or false'],
    [
      { skills: Array.from({ length: 21 }, (_, n) => skill({ name: `${n}` })) },
      'at most 20 skills',
    ],
    [{ actions: { hand_over: { pause_hours: -1 } } }, '1 to 72 hours'],
    [{ actions: { hand_over: { pause_hours: 73 } } }, '1 to 72 hours'],
    [{ actions: { hand_over: { pause_hours: 1.5 } } }, '1 to 72 hours'],
    [{ actions: { hand_over: { pause_hours: 'soon' } } }, '1 to 72 hours'],
    [{ skills: [skill({ collect: 'name' })] }, 'must be a list'],
    [{ skills: [skill({ collect: ['Name!'] })] }, 'wrong name'],
    [
      {
        skills: [
          skill({ collect: Array.from({ length: 11 }, (_, n) => `k${n}`) }),
        ],
      },
      'at most 10 things',
    ],
    [{ actions: { save_details: { on: true } } }, 'at least one detail'],
    [
      {
        actions: { save_details: { fields: [{ label: 'A' }, { label: 'a' }] } },
      },
      'Two details are called',
    ],
  ])('refuses %j', (body, message) => {
    expect(() => parseAgent(body)).toThrow(message);
  });
});

describe('extrasOf', () => {
  it('reads saved settings the way whatsapp_agent does', () => {
    const { extras, defaults } = extrasOf({
      reply_mode: ' EVERYONE ',
      excluded_numbers: ['91-98765 43210', 'staff', 9198765, '91-98765 43210'],
      labels: [
        { name: ' ', values: ['x'] },
        { name: 'Topic', values: [' ', 'Price'] },
      ],
      guardrails: { stock: false, discounts: 'no', unknown: false },
      catalog: { show: { cards: true } },
    });
    expect(extras.reply_mode).toBe('everyone');
    expect(extras.excluded_numbers).toEqual(['919876543210', '9198765']);
    expect(extras.labels).toEqual([
      { name: 'Topic', about: '', values: ['Price'] },
    ]);
    expect(extras.guardrails).toMatchObject({ stock: false, discounts: true });
    expect(extras.guardrails).not.toHaveProperty('unknown');
    expect(extras.catalog).toBeNull(); // no list and no live check: no products
    expect(defaults).toEqual(['media']);
  });

  it('uses the defaults for an unknown mode, no labels and nothing saved', () => {
    expect(extrasOf({ reply_mode: 'sometimes' }).extras.reply_mode).toBe('off');
    expect(extrasOf({ labels: [] }).extras.labels).toEqual([]); // removed them all
    const none = extrasOf(undefined);
    expect(none.extras.labels).toEqual(DEFAULT_LABELS);
    expect(none.extras.labels).not.toBe(DEFAULT_LABELS);
    expect(none.defaults).toHaveLength(7);
  });
});

describe('parseArticle', () => {
  it('needs a title and a text', () => {
    expect(parseArticle({ title: ' Returns ', text: ' 7 days ' })).toEqual({
      title: 'Returns',
      text: '7 days',
    });
    expect(() => parseArticle({ title: 'Returns' })).toThrow('text is missing');
    expect(() =>
      parseArticle({ title: 'x', text: 'x'.repeat(LIMITS.articleText + 1) }),
    ).toThrow('at most 20000');
  });
});

describe('parseTestMessages', () => {
  it('ends with the customer', () => {
    const messages = [
      { from: 'agent', text: 'Hi' },
      { from: 'customer', text: 'Price?' },
    ];
    expect(parseTestMessages(messages)).toEqual(messages);
    for (const wrong of [
      undefined,
      [],
      messages.slice(0, 1),
      [{ from: 'customer', text: ' ' }],
      [{ from: 'system', text: 'x' }],
    ]) {
      expect(() => parseTestMessages(wrong)).toThrow();
    }
  });
});
