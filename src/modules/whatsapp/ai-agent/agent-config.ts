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
}

/** Something to remember about a customer. */
export interface DetailField {
  key: string;
  label: string;
  about: string;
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
  skillWhen: 300,
  skillSteps: 4000,
  actionWhen: 300,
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
};

const DEFAULT_PAUSE_HOURS = 12;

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

  const pauseHours = handOver.pause_hours ?? DEFAULT_PAUSE_HOURS;
  if (
    !Number.isInteger(pauseHours) ||
    (pauseHours as number) < 1 ||
    (pauseHours as number) > LIMITS.pauseHours
  ) {
    throw new BadRequestException(
      `The AI can stay quiet for 1 to ${LIMITS.pauseHours} hours.`,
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
    };
  });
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
