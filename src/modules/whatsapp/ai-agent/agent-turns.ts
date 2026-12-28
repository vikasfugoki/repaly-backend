/**
 * "Why it answered this way" for a real chat: the turns whatsapp_agent saved in
 * wa_agent_turns (core/turns.py there), shown for the page. One turn = the
 * customer's messages it answered together, what it understood, what it found,
 * what it wrote, what the guardrails did and what was sent. Kept 30 days; only
 * turns where the agent decided to reply are saved.
 */

type Row = Record<string, unknown>;

const obj = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Row)
    : {};
const list = (value: unknown): unknown[] =>
  Array.isArray(value) ? (value as unknown[]) : [];
const text = (value: unknown): string =>
  typeof value === 'string' ? value : '';
const num = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;
const texts = (value: unknown): string[] =>
  list(value).filter((v): v is string => typeof v === 'string');

/** What a turn's last step means, for people. */
const OUTCOMES: Record<string, string> = {
  sent: 'Replied',
  would_send: 'Would have replied (sending was off)',
  skipped: 'Did not send',
  failed: 'Sending failed',
  no_reply: 'Chose not to reply',
  nothing: 'Nothing to send',
  understand_failed: 'Could not understand (AI error)',
  answer_failed: 'Could not write a reply (AI error)',
};

export interface ShownTurn {
  at: number;
  outcome: string;
  messages: { kind: string; text: string }[];
  media: { kind: string; text: string }[];
  understood: {
    want: string;
    skill: string;
    labels: Record<string, string>;
    language: string;
    needs_person: boolean;
    reason: string;
  } | null;
  products: {
    searched: string[];
    codes: string[];
    found: number;
    not_found: string[];
  } | null;
  facts: string[];
  reply: { first: string; rewrite: string; sent: string };
  guardrails: { status: string; problems: string[]; problems_after: string[] };
  sent: {
    status: string;
    kind: string;
    cards: number;
    reason: string;
    handed_over: boolean;
    paused_until: number;
  };
  ai_tokens: number;
}

export function shownTurn(row: Row): ShownTurn {
  const u = obj(row.understanding);
  const p = obj(row.products);
  const f = obj(row.facts);
  const a = obj(row.answer);
  const c = obj(row.check);
  const act = obj(row.act);
  const step = text(row.step);
  const problemTypes = (value: unknown) =>
    list(value)
      .map((x) => text(obj(x).type) || text(x))
      .filter(Boolean);
  const tokens = [u.usage, a.usage, c.usage].reduce<number>((sum, usage) => {
    const used = obj(usage);
    return sum + num(used.prompt) + num(used.completion);
  }, 0);

  return {
    at: num(row.turn_at),
    outcome: OUTCOMES[step] ?? step,
    messages: list(row.messages).map((m) => ({
      kind: text(obj(m).kind),
      text: text(obj(m).text),
    })),
    media: list(row.media).map((m) => ({
      kind: text(obj(m).kind),
      text: text(obj(m).text),
    })),
    understood:
      u.ok === false
        ? null
        : {
            want: text(u.want),
            skill: text(u.skill_name),
            labels: Object.fromEntries(
              Object.entries(obj(u.labels)).map(([k, v]) => [k, text(v)]),
            ),
            language: text(u.language),
            needs_person: u.needs_person === true,
            reason: text(u.needs_person_reason),
          },
    products:
      p.on === true
        ? {
            searched: texts(p.searched),
            codes: texts(p.codes),
            found:
              list(p.results).length +
              Object.values(obj(p.found)).reduce<number>(
                (sum, v) => sum + list(v).length,
                0,
              ),
            not_found: texts(p.not_found),
          }
        : null,
    facts: list(f.items)
      .map((i) => text(obj(i).title) || text(obj(i).source))
      .filter(Boolean),
    reply: {
      first: text(c.first_reply) || text(a.reply),
      rewrite: text(c.rewrite),
      sent: text(c.reply),
    },
    guardrails: {
      status: text(c.status),
      problems: problemTypes(c.problems),
      problems_after: problemTypes(c.problems_after),
    },
    sent: {
      status: text(act.status),
      kind: text(act.kind),
      cards: num(act.cards),
      reason: text(act.reason),
      handed_over: act.handed_over === true,
      paused_until: num(act.paused_until),
    },
    ai_tokens: tokens,
  };
}
