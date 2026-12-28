import { describe, expect, it } from '@jest/globals';
import { shownTurn } from './agent-turns';

describe('shownTurn', () => {
  it('shows a saved turn the way people read it', () => {
    const turn = shownTurn({
      turn_at: 1_800_000_000_000,
      step: 'sent',
      messages: [{ wamid: 'w1', kind: 'image', text: '' }],
      media: [{ kind: 'photo', text: '[photo: payment screenshot]' }],
      understanding: {
        ok: true,
        want: 'paid',
        skill_name: 'Payment received',
        labels: { Topic: 'Payment', Mood: 3 },
        language: 'English',
        needs_person: true,
        needs_person_reason: 'payment screenshot',
        usage: { prompt: 100, completion: 20 },
      },
      products: {
        on: true,
        searched: ['red silk'],
        codes: ['S1'],
        results: [{}],
        found: { S1: [{}, {}] },
        not_found: [],
      },
      facts: { items: [{ title: 'Payment' }, { source: 'field' }, {}] },
      answer: { reply: 'Thanks!', usage: { prompt: 50, completion: 10 } },
      check: {
        status: 'fixed',
        first_reply: 'Paid, thanks!',
        rewrite: 'Thanks!',
        reply: 'Thanks!',
        problems: [{ type: 'payment', text: 'x' }],
      },
      act: {
        status: 'sent',
        kind: 'text',
        cards: 0,
        handed_over: true,
        paused_until: 4102444800,
      },
    });
    expect(turn).toEqual({
      at: 1_800_000_000_000,
      outcome: 'Replied',
      messages: [{ kind: 'image', text: '' }],
      media: [{ kind: 'photo', text: '[photo: payment screenshot]' }],
      understood: {
        want: 'paid',
        skill: 'Payment received',
        labels: { Topic: 'Payment', Mood: '' },
        language: 'English',
        needs_person: true,
        reason: 'payment screenshot',
      },
      products: {
        searched: ['red silk'],
        codes: ['S1'],
        found: 3,
        not_found: [],
      },
      facts: ['Payment', 'field'],
      reply: { first: 'Paid, thanks!', rewrite: 'Thanks!', sent: 'Thanks!' },
      guardrails: {
        status: 'fixed',
        problems: ['payment'],
        problems_after: [],
      },
      sent: {
        status: 'sent',
        kind: 'text',
        cards: 0,
        reason: '',
        handed_over: true,
        paused_until: 4102444800,
      },
      ai_tokens: 180,
    });
  });

  it('copes with a turn that stopped early or is missing parts', () => {
    const turn = shownTurn({
      turn_at: 5,
      step: 'understand_failed',
      understanding: { ok: false },
    });
    expect(turn).toMatchObject({
      outcome: 'Could not understand (AI error)',
      understood: null,
      products: null,
      facts: [],
      reply: { first: '', rewrite: '', sent: '' },
      ai_tokens: 0,
    });
    expect(shownTurn({ step: 'later_step' }).outcome).toBe('later_step');
  });
});
