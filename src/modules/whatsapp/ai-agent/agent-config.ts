import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'crypto';

/**
 * The AI agent of a WhatsApp number, as the dashboard sends it, as it is saved
 * and as the `whatsapp_processor` Lambda reads it (agent.py): one shape for all.
 */
export interface AgentConfig {
  /** What it calls itself. Empty: it has no name. */
  name: string;
  /** How it should talk and work. Facts go into the business details and articles. */
  instructions: string;
  skills: AgentSkill[];
  actions: {
    hand_over: { on: boolean; when: string; pause_hours: number };
    save_details: { on: boolean; when: string; fields: DetailField[] };
    products: { on: boolean; when: string };
  };
}

/** Steps for one kind of chat. The AI sees `when`, and opens `steps` only when it fits. */
export interface AgentSkill {
  id: string;
  name: string;
  when: string;
  steps: string;
  on: boolean;
  /**
   * What the agent keeps from a chat when this skill is used: `payment_details`,
   * `payment_screenshot`, a customer detail (`name`, `phone`, `email`, `address`,
   * `city`, `pincode`) or the key of a detail to save. Left out: nothing.
   */
  collect?: string[];
}

/** Something to remember about a customer. */
export interface DetailField {
  key: string;
  label: string;
  about: string;
}

/**
 * Settings of the agent that this page does not save yet. They are on the same
 * item (other tools write them) and `whatsapp_agent` reads them; GET shows them,
 * PUT leaves them as they are. The defaults are the ones whatsapp_agent uses.
 */
export interface AgentExtras {
  /** Who gets AI replies: nobody, only `allowed_numbers`, or every customer. */
  reply_mode: ReplyMode;
  /** Digits only, with the country code. */
  allowed_numbers: string[];
  /** Never get AI replies, in any mode. */
  excluded_numbers: string[];
  /** The groups of labels the AI picks one value from on every message. */
  labels: LabelGroup[];
  /** What the agent reads from photos, voice notes, files and videos. */
  media: Record<MediaKind, boolean>;
  /** What a reply must never say. Payment confirmations are always blocked. */
  guardrails: Record<Guardrail, boolean>;
  /** Where products come from and how they are shown; null: no products. */
  catalog: Record<string, unknown> | null;
}

export type ReplyMode = 'off' | 'allowed' | 'everyone';
export interface LabelGroup {
  name: string;
  about: string;
  values: string[];
}
export type MediaKind = 'photos' | 'voice' | 'documents' | 'video';
export type Guardrail =
  | 'prices_numbers'
  | 'discounts'
  | 'links'
  | 'stock'
  | 'promises'
  | 'payment_review';

const REPLY_MODES: ReplyMode[] = ['off', 'allowed', 'everyone'];

/**
 * Label groups every agent keeps: the WhatsApp inbox filters chats on them
 * (ai_topic, ai_stage, ai_mood on wa_conversations). Their labels can change;
 * they cannot be removed or renamed.
 */
export const FIXED_LABEL_GROUPS = ['Topic', 'Stage', 'Mood'];

/** Same as DEFAULT_LABELS in whatsapp_agent/pipeline/context.py. */
export const DEFAULT_LABELS: LabelGroup[] = [
  {
    name: 'Topic',
    about: 'What this message is about. One per turn.',
    values: [
      'Product',
      'Price',
      'Order status',
      'Payment',
      'Return',
      'Complaint',
      'Other',
    ],
  },
  {
    name: 'Stage',
    about: 'Where the chat is. Moves forward over days.',
    values: ['New', 'Interested', 'Payment pending', 'Ordered', 'Delivered'],
  },
  {
    name: 'Mood',
    about: 'How the customer feels right now.',
    values: ['Happy', 'Neutral', 'Upset', 'Angry'],
  },
];

/** Same as DEFAULT_MEDIA in whatsapp_agent/pipeline/context.py. */
export const DEFAULT_MEDIA: Record<MediaKind, boolean> = {
  photos: true,
  voice: true,
  documents: false,
  video: false,
};

/** Same as DEFAULT_GUARDRAILS in whatsapp_agent/pipeline/check.py: all on. */
export const DEFAULT_GUARDRAILS: Record<Guardrail, boolean> = {
  prices_numbers: true,
  discounts: true,
  links: true,
  stock: true,
  promises: true,
  payment_review: true,
};

/**
 * The extra settings of a saved agent item, read the way whatsapp_agent reads
 * them (agent.py / load.py), and which of them are the defaults.
 */
export function extrasOf(item: Record<string, unknown> | undefined): {
  extras: AgentExtras;
  defaults: (keyof AgentExtras)[];
} {
  const row = item ?? {};
  const defaults: (keyof AgentExtras)[] = [];
  const own = (key: keyof AgentExtras) => {
    const has = row[key] !== undefined && row[key] !== null;
    if (!has) defaults.push(key);
    return has;
  };
  const hasRules = ['reply_mode', 'allowed_numbers', 'excluded_numbers'].some(
    (key) => row[key] !== undefined,
  );
  if (!hasRules)
    defaults.push('reply_mode', 'allowed_numbers', 'excluded_numbers');
  const mode = plain(row.reply_mode).trim().toLowerCase() as ReplyMode;

  const labels = own('labels') ? labelsOf(row.labels) : null;
  if (own('labels') && labels === null) defaults.push('labels');
  const catalog = own('catalog') ? catalogOf(row.catalog) : null;

  return {
    extras: {
      reply_mode: REPLY_MODES.includes(mode) ? mode : 'off',
      allowed_numbers: numbersOf(row.allowed_numbers),
      excluded_numbers: numbersOf(row.excluded_numbers),
      labels:
        labels ?? DEFAULT_LABELS.map((g) => ({ ...g, values: [...g.values] })),
      media: switchesOf(own('media') ? row.media : undefined, DEFAULT_MEDIA),
      guardrails: switchesOf(
        own('guardrails') ? row.guardrails : undefined,
        DEFAULT_GUARDRAILS,
      ),
      catalog,
    },
    defaults: [...new Set(defaults)],
  };
}

/** The settings of AgentExtras the page can save (the product source has its own API). */
export type SavedExtras = Partial<Omit<AgentExtras, 'catalog'>>;

/**
 * Checks the extra settings the form sent, each only when it was sent (a missing one
 * stays as saved). Throws a message for the user.
 */
export function parseExtras(body: unknown): SavedExtras {
  const given = (body ?? {}) as Record<string, unknown>;
  const out: SavedExtras = {};
  if (given.reply_mode !== undefined) {
    if (!REPLY_MODES.includes(given.reply_mode as ReplyMode)) {
      throw new BadRequestException(
        'reply_mode must be off, allowed or everyone.',
      );
    }
    out.reply_mode = given.reply_mode as ReplyMode;
  }
  for (const key of ['allowed_numbers', 'excluded_numbers'] as const) {
    if (given[key] !== undefined) out[key] = phoneList(given[key], key);
  }
  if (given.labels !== undefined) out.labels = labelGroups(given.labels);
  if (given.guardrails !== undefined) {
    out.guardrails = switches(
      given.guardrails,
      DEFAULT_GUARDRAILS,
      'guardrails',
    );
  }
  if (given.media !== undefined) {
    out.media = switches(given.media, DEFAULT_MEDIA, 'media');
  }
  return out;
}

function phoneList(value: unknown, label: string): string[] {
  if (!Array.isArray(value))
    throw new BadRequestException(`${label} must be a list.`);
  if (value.length > LIMITS.numbers) {
    throw new BadRequestException(
      `${label} can have at most ${LIMITS.numbers} numbers.`,
    );
  }
  const numbers = value.map((v) => {
    const digits = plain(v).replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) {
      throw new BadRequestException(
        `${JSON.stringify(v)} in ${label} is not a phone number with its country code, like 919876543210.`,
      );
    }
    return digits;
  });
  return [...new Set(numbers)];
}

function labelGroups(value: unknown): LabelGroup[] {
  if (!Array.isArray(value))
    throw new BadRequestException('labels must be a list.');
  if (value.length > LIMITS.labelGroups) {
    throw new BadRequestException(
      `You can have at most ${LIMITS.labelGroups} label groups.`,
    );
  }
  const names = new Set<string>();
  const groups = value.map((group) => {
    const g = (group && typeof group === 'object' ? group : {}) as Record<
      string,
      unknown
    >;
    const name = plain(g.name).trim();
    if (!name || name.length > LIMITS.labelName) {
      throw new BadRequestException(
        `Each label group needs a name of at most ${LIMITS.labelName} characters.`,
      );
    }
    if (names.has(name.toLowerCase())) {
      throw new BadRequestException(
        `There are two label groups called "${name}".`,
      );
    }
    names.add(name.toLowerCase());
    const about = plain(g.about).trim();
    if (about.length > LIMITS.labelAbout) {
      throw new BadRequestException(
        `What "${name}" is about can be at most ${LIMITS.labelAbout} characters.`,
      );
    }
    const values = Array.isArray(g.values)
      ? g.values.map((v) => plain(v).trim())
      : [];
    if (!values.length || values.length > LIMITS.labelValues) {
      throw new BadRequestException(
        `"${name}" needs 1 to ${LIMITS.labelValues} labels.`,
      );
    }
    const seen = new Set<string>();
    for (const v of values) {
      if (!v || v.length > LIMITS.labelValue) {
        throw new BadRequestException(
          `Each label of "${name}" needs 1 to ${LIMITS.labelValue} characters.`,
        );
      }
      if (seen.has(v.toLowerCase())) {
        throw new BadRequestException(`"${name}" has the label "${v}" twice.`);
      }
      seen.add(v.toLowerCase());
    }
    return { name, about, values };
  });
  const missing = FIXED_LABEL_GROUPS.filter(
    (fixed) =>
      !groups.some((g) => g.name.toLowerCase() === fixed.toLowerCase()),
  );
  if (missing.length) {
    throw new BadRequestException(
      `${FIXED_LABEL_GROUPS.join(', ')} are fixed label groups: they cannot be removed or renamed (their labels can be changed). Missing: ${missing.join(', ')}.`,
    );
  }
  return groups;
}

/** All the switches: the defaults with what was sent on top. Unknown names are refused. */
function switches<K extends string>(
  value: unknown,
  standard: Record<K, boolean>,
  label: string,
): Record<K, boolean> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException(`${label} must be a set of on/off switches.`);
  }
  const out = { ...standard };
  for (const [key, on] of Object.entries(value)) {
    if (!(key in standard)) {
      throw new BadRequestException(`${label} has no switch called "${key}".`);
    }
    if (typeof on !== 'boolean') {
      throw new BadRequestException(`${label}.${key} must be true or false.`);
    }
    out[key as K] = on;
  }
  return out;
}

/** The product fields a file's columns can be matched to (products/lists.py). */
export const PRODUCT_FIELDS = [
  'code',
  'name',
  'price',
  'mrp',
  'url',
  'image',
  'pre_order',
] as const;
const LIST_TYPES = ['none', 'url', 'upload'];
/** Live checks whatsapp_agent knows (products/__init__.py). */
const LIVE_TYPES = ['none', 'byrappa_api'];

/**
 * Checks a product source setting (see products/__init__.py in whatsapp_agent):
 * list (url | upload | none), live (byrappa_api | none), show, spellings,
 * price_age_days. Returns what to save. Throws a message for the user.
 */
export function parseCatalog(value: unknown): Record<string, unknown> {
  const c = objectOf(value, 'catalog');
  allowOnly(
    c,
    ['list', 'live', 'show', 'spellings', 'price_age_days'],
    'catalog',
  );
  const out: Record<string, unknown> = {};

  const list = objectOf(c.list ?? { type: 'none' }, 'catalog.list');
  allowOnly(
    list,
    ['type', 'url', 'refresh_minutes', 'columns', 'currency'],
    'catalog.list',
  );
  if (!LIST_TYPES.includes(plain(list.type))) {
    throw new BadRequestException(
      'catalog.list.type must be url, upload or none.',
    );
  }
  out.list = { type: plain(list.type) };
  if (list.type === 'url') {
    const url = plain(list.url).trim();
    if (!/^https:\/\/[^\s]{4,500}$/.test(url)) {
      throw new BadRequestException(
        'The product list link must start with https://.',
      );
    }
    Object.assign(out.list as object, {
      url,
      refresh_minutes: wholeNumber(
        list.refresh_minutes ?? 30,
        5,
        1440,
        'How often the list is read (minutes)',
      ),
    });
  }
  if (list.type !== 'none') {
    if (list.columns !== undefined) {
      const columns = objectOf(list.columns, 'catalog.list.columns');
      allowOnly(columns, [...PRODUCT_FIELDS], 'catalog.list.columns');
      for (const [field, column] of Object.entries(columns)) {
        if (!plain(column).trim() || plain(column).length > 100) {
          throw new BadRequestException(
            `The column for ${field} needs a name.`,
          );
        }
      }
      (out.list as Record<string, unknown>).columns = columns;
    }
    if (list.currency !== undefined) {
      if (!/^[A-Z]{3}$/.test(plain(list.currency))) {
        throw new BadRequestException('The currency must be a code like INR.');
      }
      (out.list as Record<string, unknown>).currency = list.currency;
    }
  }

  const live = objectOf(c.live ?? { type: 'none' }, 'catalog.live');
  allowOnly(live, ['type', 'base_url', 'store_url'], 'catalog.live');
  if (!LIVE_TYPES.includes(plain(live.type))) {
    throw new BadRequestException(
      'catalog.live.type must be byrappa_api or none.',
    );
  }
  out.live = { type: plain(live.type) };
  if (live.type === 'byrappa_api') {
    for (const key of ['base_url', 'store_url'] as const) {
      const url = plain(live[key]).trim();
      if (!/^https:\/\/[^\s]{4,300}$/.test(url)) {
        throw new BadRequestException(
          `catalog.live.${key} must start with https://.`,
        );
      }
      (out.live as Record<string, unknown>)[key] = url;
    }
  }

  if (c.show !== undefined) {
    const show = objectOf(c.show, 'catalog.show');
    allowOnly(
      show,
      ['cards', 'max_cards', 'card_button', 'mrp', 'link', 'max_products'],
      'catalog.show',
    );
    const shown: Record<string, unknown> = {};
    for (const key of ['cards', 'mrp', 'link'] as const) {
      if (show[key] !== undefined)
        shown[key] = switchOf(show[key], `catalog.show.${key}`, true);
    }
    if (show.max_cards !== undefined)
      shown.max_cards = wholeNumber(
        show.max_cards,
        1,
        10,
        'Cards in one reply',
      );
    if (show.max_products !== undefined) {
      shown.max_products = wholeNumber(
        show.max_products,
        1,
        10,
        'Products in one reply',
      );
    }
    if (show.card_button !== undefined) {
      const button = plain(show.card_button).trim();
      if (!button || button.length > 20) {
        throw new BadRequestException(
          'The card button needs 1 to 20 characters.',
        );
      }
      shown.card_button = button;
    }
    out.show = shown;
  }

  if (c.spellings !== undefined) {
    const spellings = objectOf(c.spellings, 'catalog.spellings');
    const entries = Object.entries(spellings);
    if (entries.length > 100) {
      throw new BadRequestException('You can have at most 100 spellings.');
    }
    out.spellings = Object.fromEntries(
      entries.map(([word, means]) => {
        const to = plain(means).trim().toLowerCase();
        if (!word.trim() || word.length > 40 || !to || to.length > 40) {
          throw new BadRequestException(
            'Each spelling needs a word and what it means (at most 40 characters).',
          );
        }
        return [word.trim().toLowerCase(), to];
      }),
    );
  }
  if (c.price_age_days !== undefined) {
    const days = Number(plain(c.price_age_days));
    if (!Number.isFinite(days) || days < 0.5 || days > 90) {
      throw new BadRequestException(
        'Prices can be quoted from a list 0.5 to 90 days old.',
      );
    }
    out.price_age_days = days;
  }
  return out;
}

function allowOnly(
  value: Record<string, unknown>,
  keys: string[],
  label: string,
) {
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown) {
    throw new BadRequestException(
      `${label} has no setting called "${unknown}".`,
    );
  }
}

/** A whole number, also as text ("30"), from min to max. */
function wholeNumber(
  value: unknown,
  min: number,
  max: number,
  label: string,
): number {
  const n = Number(plain(value));
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new BadRequestException(`${label} must be ${min} to ${max}.`);
  }
  return n;
}

/** Text or a number as text; anything else is no text. */
const plain = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : '';

/** Digits only, no duplicates; anything else is left out (as the agent does). */
function numbersOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const numbers = value
    .map((v) => plain(v).replace(/\D/g, ''))
    .filter((v) => v.length > 0);
  return [...new Set(numbers)];
}

/** Saved groups, cleaned; null when not a list (the defaults are used). [] is kept. */
function labelsOf(value: unknown): LabelGroup[] | null {
  if (!Array.isArray(value)) return null;
  return value.flatMap((group) => {
    if (!group || typeof group !== 'object') return [];
    const g = group as Record<string, unknown>;
    const name = plain(g.name).trim();
    const values = Array.isArray(g.values)
      ? g.values.map((v) => plain(v).trim()).filter(Boolean)
      : [];
    if (!name || !values.length) return [];
    return [{ name, about: plain(g.about).trim(), values }];
  });
}

/** The defaults, with each saved true/false on top of them. */
function switchesOf<K extends string>(
  value: unknown,
  standard: Record<K, boolean>,
): Record<K, boolean> {
  const out = { ...standard };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, on] of Object.entries(value)) {
      if (key in standard && typeof on === 'boolean') out[key as K] = on;
    }
  }
  return out;
}

/** A product source the agent can use (it needs a list, a live check or both). */
function catalogOf(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const c = value as Record<string, unknown>;
  return c.list || c.live || c.source ? c : null;
}

export interface AgentArticle {
  title: string;
  text: string;
}

export const LIMITS = {
  name: 60,
  instructions: 4000,
  skills: 20,
  skillName: 60,
  skillWhen: 500,
  skillSteps: 4000,
  collect: 10,
  actionWhen: 500,
  fields: 10,
  fieldLabel: 40,
  fieldAbout: 150,
  pauseHours: 72,
  articles: 50,
  articleTitle: 100,
  articleText: 20_000,
  allArticles: 300_000,
  testMessages: 30,
  testMessage: 2000,
  numbers: 200,
  labelGroups: 5,
  labelName: 40,
  labelAbout: 200,
  labelValues: 20,
  labelValue: 40,
};

/** 0: the AI stays quiet until someone gives the chat back to it. */
const DEFAULT_PAUSE_HOURS = 0;

/** What the form starts with when nothing was saved yet. */
export const newAgent = (): AgentConfig => ({
  name: '',
  instructions: '',
  skills: [],
  actions: {
    hand_over: { on: true, when: '', pause_hours: DEFAULT_PAUSE_HOURS },
    save_details: { on: false, when: '', fields: [] },
    products: { on: true, when: '' },
  },
});

/** Skills to start from. They are only offered: the seller adds and changes them. */
export const SKILL_PRESETS: Pick<AgentSkill, 'name' | 'when' | 'steps'>[] = [
  {
    name: 'Return or exchange',
    when: 'The customer wants to return, exchange or get a refund',
    steps:
      '1. Ask for the order number and the reason.\n2. If something is damaged or wrong, ask for a photo.\n3. Tell them the return policy that fits.\n4. Hand the chat over to the team with the order number and the reason.',
  },
  {
    name: 'Order status',
    when: 'The customer asks where their order is or when it arrives',
    steps:
      '1. Look at what you have about this customer’s orders.\n2. If it is there, tell them the status and the tracking link.\n3. If it is not there, ask for the order number and hand the chat over to the team.',
  },
  {
    name: 'Help choosing',
    when: 'The customer does not know what to buy or asks for suggestions',
    steps:
      '1. Ask who it is for and their budget, not more.\n2. Suggest at most 3 options that fit, with the price.\n3. Ask which one they like and tell them how to order.',
  },
  {
    name: 'Bulk order',
    when: 'The customer wants to buy in bulk, wholesale or for resale',
    steps:
      '1. Ask what they need, how many, the city and by when.\n2. Don’t promise a discount or a price for bulk.\n3. Hand the chat over to the team with these details.',
  },
  {
    name: 'Appointment',
    when: 'The customer wants to book, visit or get a call',
    steps:
      '1. Tell them the opening hours.\n2. Ask for their name and the day and time that suit them.\n3. Say the team will confirm the time, and hand the chat over. Never confirm it yourself.',
  },
  {
    name: 'Complaint',
    when: 'The customer is unhappy or had a bad experience',
    steps:
      '1. Say sorry once, without excuses.\n2. Ask what happened and for the order number.\n3. Don’t promise a refund or compensation.\n4. Hand the chat over to the team.',
  },
];

type Input = Record<string, unknown>;

function objectOf(value: unknown, label: string): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException(`${label} must be an object.`);
  }
  return value as Input;
}

/** A part that may be left out. */
const partOf = (value: unknown, label: string): Input =>
  value === undefined || value === null ? {} : objectOf(value, label);

function textOf(
  value: unknown,
  label: string,
  max: number,
  required = false,
): string {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new BadRequestException(`${label} must be text.`);
  }
  const text = (value ?? '').trim();
  if (required && !text) throw new BadRequestException(`${label} is missing.`);
  if (text.length > max) {
    throw new BadRequestException(
      `${label} must be at most ${max} characters.`,
    );
  }
  return text;
}

function switchOf(value: unknown, label: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw new BadRequestException(`${label} must be true or false.`);
  }
  return value;
}

function listOf(value: unknown, label: string, max: number): Input[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new BadRequestException(`${label} must be a list.`);
  }
  if (value.length > max) {
    throw new BadRequestException(`You can have at most ${max} ${label}.`);
  }
  return value.map((item) => objectOf(item, `Each of the ${label}`));
}

/** Checks what the form sent and returns what to save. Throws a message for the user. */
export function parseAgent(body: unknown): AgentConfig {
  const input = objectOf(body, 'agent');
  const actions = partOf(input.actions, 'actions');
  const handOver = partOf(actions.hand_over, 'actions.hand_over');
  const save = partOf(actions.save_details, 'actions.save_details');
  const products = partOf(actions.products, 'actions.products');
  const standard = newAgent().actions;

  // Saved before as text ("0") by older tools: a whole number in text is fine.
  const given = handOver.pause_hours ?? DEFAULT_PAUSE_HOURS;
  const pauseHours =
    typeof given === 'string' && /^\s*\d+\s*$/.test(given)
      ? Number(given)
      : given;
  if (
    !Number.isInteger(pauseHours) ||
    (pauseHours as number) < 0 ||
    (pauseHours as number) > LIMITS.pauseHours
  ) {
    throw new BadRequestException(
      `The AI can stay quiet until someone resumes the chat (0) or for 1 to ${LIMITS.pauseHours} hours.`,
    );
  }

  const saveOn = switchOf(save.on, 'save_details.on', standard.save_details.on);
  const fields = parseFields(save.fields);
  if (saveOn && fields.length === 0) {
    throw new BadRequestException('Add at least one detail to save.');
  }

  return {
    name: textOf(input.name, 'The name', LIMITS.name),
    instructions: textOf(
      input.instructions,
      'The instructions',
      LIMITS.instructions,
    ),
    skills: parseSkills(input.skills),
    actions: {
      hand_over: {
        on: switchOf(handOver.on, 'hand_over.on', standard.hand_over.on),
        when: textOf(handOver.when, 'When to hand over', LIMITS.actionWhen),
        pause_hours: pauseHours as number,
      },
      save_details: {
        on: saveOn,
        when: textOf(save.when, 'When to save details', LIMITS.actionWhen),
        fields,
      },
      products: {
        on: switchOf(products.on, 'products.on', standard.products.on),
        when: textOf(products.when, 'When to show products', LIMITS.actionWhen),
      },
    },
  };
}

function parseSkills(value: unknown): AgentSkill[] {
  const names = new Set<string>();
  return listOf(value, 'skills', LIMITS.skills).map((skill) => {
    const name = textOf(
      skill.name,
      'The name of a skill',
      LIMITS.skillName,
      true,
    ).replace(/\s+/g, ' ');
    // The AI picks a skill by its name.
    if (names.has(name.toLowerCase())) {
      throw new BadRequestException(`Two skills are called "${name}".`);
    }
    names.add(name.toLowerCase());
    return {
      id: typeof skill.id === 'string' && skill.id ? skill.id : randomUUID(),
      name,
      when: textOf(
        skill.when,
        `When to use "${name}"`,
        LIMITS.skillWhen,
        true,
      ).replace(/\s+/g, ' '),
      steps: textOf(
        skill.steps,
        `The steps of "${name}"`,
        LIMITS.skillSteps,
        true,
      ),
      on: switchOf(skill.on, `"${name}" on`, true),
      ...collectOf(skill.collect, name),
    };
  });
}

/** A skill's `collect` list, kept as it was saved (see AgentSkill). */
function collectOf(value: unknown, name: string): { collect?: string[] } {
  if (value === undefined || value === null) return {};
  if (!Array.isArray(value)) {
    throw new BadRequestException(`What "${name}" collects must be a list.`);
  }
  if (value.length > LIMITS.collect) {
    throw new BadRequestException(
      `"${name}" can collect at most ${LIMITS.collect} things.`,
    );
  }
  const keys = value.map((key) => {
    if (typeof key !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(key)) {
      throw new BadRequestException(
        `"${name}" collects something with a wrong name: ${JSON.stringify(key)}.`,
      );
    }
    return key;
  });
  const collect = [...new Set(keys)];
  return collect.length ? { collect } : {};
}

function parseFields(value: unknown): DetailField[] {
  const keys = new Set<string>();
  const labels = new Set<string>();
  return listOf(value, 'details', LIMITS.fields).map((field) => {
    const label = textOf(
      field.label,
      'The name of a detail',
      LIMITS.fieldLabel,
      true,
    ).replace(/\s+/g, ' ');
    if (labels.has(label.toLowerCase())) {
      throw new BadRequestException(`Two details are called "${label}".`);
    }
    labels.add(label.toLowerCase());

    // Saved answers are stored under the key, so a renamed detail keeps the one it has.
    const given = typeof field.key === 'string' ? field.key : '';
    const key = /^[a-z][a-z0-9_]{0,39}$/.test(given) ? given : keyFor(label);
    let unique = key;
    for (let n = 2; keys.has(unique); n++) unique = `${key}_${n}`;
    keys.add(unique);
    return {
      key: unique,
      label,
      about: textOf(
        field.about,
        `The explanation of "${label}"`,
        LIMITS.fieldAbout,
      ).replace(/\s+/g, ' '),
    };
  });
}

/** "Delivery city" -> "delivery_city". A label without Latin letters gets "detail". */
function keyFor(label: string): string {
  const key = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^[^a-z]+|_+$/g, '');
  return key || 'detail';
}

export function parseArticle(body: unknown): AgentArticle {
  const input = objectOf(body, 'The article');
  return {
    title: textOf(input.title, 'The title', LIMITS.articleTitle, true).replace(
      /\s+/g,
      ' ',
    ),
    text: textOf(input.text, 'The text', LIMITS.articleText, true),
  };
}

export interface TestMessage {
  from: 'customer' | 'agent';
  text: string;
}

/** The test chat so far. It ends with what the customer wrote. */
/**
 * A test chat: blank (only the typed messages), or in a customer's real chat on this
 * number: `next` = the typed message comes after that chat, `replay` = the customer's
 * last messages there are answered again (nothing is typed).
 */
export interface TestChat {
  messages: TestMessage[];
  customer_phone?: string;
  mode?: 'next' | 'replay';
}

export function parseTestChat(body: unknown): TestChat {
  const { messages, customer_phone, mode } = (body ?? {}) as Input;
  if (
    customer_phone === undefined ||
    customer_phone === null ||
    customer_phone === ''
  ) {
    if (mode !== undefined && mode !== null) {
      throw new BadRequestException('Pick a customer’s chat to replay it.');
    }
    return { messages: parseTestMessages(messages) };
  }
  const phone =
    typeof customer_phone === 'string' || typeof customer_phone === 'number'
      ? String(customer_phone).replace(/\D/g, '')
      : '';
  if (phone.length < 8 || phone.length > 15) {
    throw new BadRequestException(
      'The customer’s number must have its country code, like 919876543210.',
    );
  }
  const chosen = mode ?? 'next';
  if (chosen !== 'next' && chosen !== 'replay') {
    throw new BadRequestException('mode must be next or replay.');
  }
  return {
    customer_phone: phone,
    mode: chosen,
    messages: chosen === 'replay' ? [] : parseTestMessages(messages),
  };
}

export function parseTestMessages(value: unknown): TestMessage[] {
  const messages = listOf(value, 'messages', LIMITS.testMessages).map(
    ({ from, text }): TestMessage => {
      if (from !== 'customer' && from !== 'agent') {
        throw new BadRequestException('from must be customer or agent.');
      }
      return {
        from,
        text: textOf(text, 'The message', LIMITS.testMessage, true),
      };
    },
  );
  if (messages.at(-1)?.from !== 'customer') {
    throw new BadRequestException('The last message must be the customer’s.');
  }
  return messages;
}
