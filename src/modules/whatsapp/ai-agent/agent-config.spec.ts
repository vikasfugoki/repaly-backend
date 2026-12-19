import { describe, expect, it } from '@jest/globals';
import {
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
    [{ actions: { hand_over: { pause_hours: 0 } } }, '1 to 72 hours'],
    [{ actions: { hand_over: { pause_hours: '5' } } }, '1 to 72 hours'],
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
