import { randomUUID } from 'crypto';
import { normalizePhoneNumber } from '../whatsapp-broadcast.excel';
import { isTimeOfDay } from './dates';
import {
  CONDITION_KINDS,
  NEEDS_NO_VALUE,
  NEEDS_NUMBER,
  neededColumns,
} from './rule-matching';
import {
  foldStatus,
  placeholderProblems,
  readWorkflowTemplate,
} from './workflow-rules';
import type {
  ConditionKind,
  RuleCondition,
  RuleTrigger,
  SheetChatbot,
  SheetWorkflow,
  SheetWorkflowRule,
} from './workflow.types';

const MAX_RULES = 20;
const MAX_CONDITIONS = 5;
const MAX_DELAY_MINUTES = 30 * 24 * 60;
const MAX_DAYS = 365;
const MAX_CHATBOT_COLUMNS = 25;
const MIN_CHECK_MINUTES = 5;
const MAX_CHECK_MINUTES = 24 * 60;
const DEFAULT_CHECK_MINUTES = 15;
const FILL_LENGTH = 300;

/** A rule as the frontend sends it. `status` alone is short for `when: { type: 'status', status }`. */
export interface RuleInput {
  id?: unknown;
  when?: unknown;
  status?: unknown;
  conditions?: unknown;
  delayMinutes?: unknown;
  oncePerRow?: unknown;
  sendTo?: unknown;
  templateName?: unknown;
  language?: unknown;
  variables?: unknown;
  header?: unknown;
  buttons?: unknown;
}

export interface WorkflowInput {
  name?: unknown;
  url?: unknown;
  keyColumn?: unknown;
  phoneColumn?: unknown;
  nameColumn?: unknown;
  statusColumn?: unknown;
  rules?: unknown;
  sendForNewRows?: unknown;
  sendBetween?: unknown;
  chatbot?: unknown;
  checkEveryMinutes?: unknown;
  paused?: unknown;
}

export function badRequest(message: string) {
  return Object.assign(new Error(message), { code: 'BAD_REQUEST' });
}

export function text(value: unknown, label: string, max: number): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) throw badRequest(`${label} is required.`);
  if (trimmed.length > max) {
    throw badRequest(`${label} can be at most ${max} characters.`);
  }
  return trimmed;
}

export function optionalText(
  value: unknown,
  label: string,
  max: number,
): string | null {
  return value === null || value === undefined || value === ''
    ? null
    : text(value, label, max);
}

export function flag(
  value: unknown,
  label: string,
  whenMissing?: boolean,
): boolean {
  if (value === undefined && whenMissing !== undefined) return whenMissing;
  if (typeof value !== 'boolean')
    throw badRequest(`${label} must be true or false.`);
  return value;
}

function wholeNumber(
  value: unknown,
  label: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw badRequest(`${label} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

export const checkMinutes = (value: unknown): number =>
  value === undefined || value === null
    ? DEFAULT_CHECK_MINUTES
    : wholeNumber(
        value,
        'checkEveryMinutes',
        MIN_CHECK_MINUTES,
        MAX_CHECK_MINUTES,
      );

export function readSendBetween(value: unknown): SheetWorkflow['send_between'] {
  if (value === undefined || value === null) return null;
  const { from, to } = value as { from?: unknown; to?: unknown };
  if (!isTimeOfDay(from) || !isTimeOfDay(to)) {
    throw badRequest(
      'sendBetween needs `from` and `to` as times like "09:00".',
    );
  }
  if (from >= to) {
    throw badRequest('sendBetween.from must be earlier than sendBetween.to.');
  }
  return { from, to };
}

export function readChatbot(value: unknown): SheetChatbot | null {
  if (value === undefined || value === null) return null;
  const input = value as {
    shareWith?: unknown;
    columns?: unknown;
    about?: unknown;
  };
  const { shareWith, columns } = input;
  if (shareWith !== 'row_customer' && shareWith !== 'everyone') {
    throw badRequest('chatbot.shareWith must be "row_customer" or "everyone".');
  }
  if (!Array.isArray(columns) || columns.length === 0) {
    throw badRequest('Choose at least one column the chatbot may tell.');
  }
  if (columns.length > MAX_CHATBOT_COLUMNS) {
    throw badRequest(
      `The chatbot can have at most ${MAX_CHATBOT_COLUMNS} columns.`,
    );
  }
  return {
    share_with: shareWith,
    columns: [
      ...new Set(columns.map((c, i) => text(c, `chatbot.columns[${i}]`, 60))),
    ],
    about: optionalText(input.about, 'chatbot.about', 200),
  };
}

/** A rule whose template is not looked at yet. */
export interface RuleDraft
  extends Omit<
    SheetWorkflowRule,
    'variables' | 'named' | 'header' | 'buttons'
  > {
  /** To name the rule in an error. */
  label: string;
  variables: Record<string, unknown>;
  header: unknown;
  buttons: Record<string, unknown>;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

function readTrigger(rule: RuleInput, label: string): RuleTrigger {
  const when = record(rule?.when);
  const type = rule?.when === undefined ? 'status' : when.type;
  switch (type) {
    case 'status':
      return {
        type,
        status: text(when.status ?? rule?.status, `${label}.status`, 100),
      };
    case 'new_row':
      return { type };
    case 'column_changed':
    case 'column_filled':
      return { type, column: text(when.column, `${label}.when.column`, 60) };
    case 'date': {
      const { at = '10:00' } = when;
      if (!isTimeOfDay(at)) {
        throw badRequest(`${label}.when.at must be a time like "10:00".`);
      }
      return {
        type,
        column: text(when.column, `${label}.when.column`, 60),
        days: wholeNumber(
          when.days ?? 0,
          `${label}.when.days`,
          -MAX_DAYS,
          MAX_DAYS,
        ),
        at,
        every_year: flag(when.everyYear, `${label}.when.everyYear`, false),
      };
    }
    default:
      throw badRequest(
        `${label}.when.type must be status, new_row, column_changed, column_filled or date.`,
      );
  }
}

function readConditions(value: unknown, label: string): RuleCondition[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_CONDITIONS) {
    throw badRequest(
      `${label}.conditions must be a list of at most ${MAX_CONDITIONS}.`,
    );
  }
  return value.map((item, index) => {
    const at = `${label}.conditions[${index}]`;
    const input = record(item);
    const is = input.is as ConditionKind;
    if (!CONDITION_KINDS.includes(is)) {
      throw badRequest(
        `${at}.is must be one of ${CONDITION_KINDS.join(', ')}.`,
      );
    }
    const column = text(input.column, `${at}.column`, 60);
    if (NEEDS_NO_VALUE.includes(is)) return { column, is, value: null };
    const wanted = text(
      typeof input.value === 'number' ? String(input.value) : input.value,
      `${at}.value`,
      200,
    );
    if (!NEEDS_NUMBER.includes(is)) return { column, is, value: wanted };
    const number = wanted.replace(/,/g, '');
    if (!/^-?\d+(\.\d+)?$/.test(number)) {
      throw badRequest(`${at}.value must be a number.`);
    }
    return { column, is, value: number };
  });
}

/** What makes two rules the same one. */
const identity = (rule: Pick<SheetWorkflowRule, 'trigger' | 'conditions'>) =>
  JSON.stringify([
    rule.trigger.type === 'status'
      ? { type: 'status', status: foldStatus(rule.trigger.status) }
      : rule.trigger,
    rule.conditions,
  ]);

/**
 * Checks everything about the rules that their templates have no say in.
 * `existing` are the rules so far: one that stays keeps its id, also when the
 * frontend does not send it, as messages that wait for a delay go by it.
 */
export function readRuleDrafts(
  input: unknown,
  existing: SheetWorkflowRule[],
): RuleDraft[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw badRequest('rules must be a list.');
  if (input.length > MAX_RULES) {
    throw badRequest(`A sheet can have at most ${MAX_RULES} rules.`);
  }

  const drafts = (input as RuleInput[]).map((rule, index): RuleDraft => {
    const at = `rules[${index}]`;
    const trigger = readTrigger(rule, at);
    const delay = wholeNumber(
      rule?.delayMinutes ?? 0,
      `${at}.delayMinutes`,
      0,
      MAX_DELAY_MINUTES,
    );
    if (delay > 0 && trigger.type === 'date') {
      throw badRequest(
        `${at}: a date rule has its own time, so it cannot have a delay.`,
      );
    }
    const { sendTo = 'customer' } = rule;
    const teamNumber =
      sendTo === 'customer' || sendTo === null
        ? null
        : normalizePhoneNumber(typeof sendTo === 'string' ? sendTo : '');
    if (sendTo !== 'customer' && sendTo !== null && !teamNumber) {
      throw badRequest(`${at}.sendTo must be "customer" or a phone number.`);
    }
    return {
      id: typeof rule?.id === 'string' ? rule.id : '',
      label:
        trigger.type === 'status'
          ? `Rule "${trigger.status}"`
          : `Rule ${index + 1}`,
      trigger,
      conditions: readConditions(rule?.conditions, at),
      delay_minutes: delay,
      once_per_row: flag(rule?.oncePerRow, `${at}.oncePerRow`, false),
      send_to: teamNumber,
      template_name: text(rule?.templateName, `${at}.templateName`, 512),
      language: text(rule?.language, `${at}.language`, 20),
      variables: record(rule?.variables),
      header: rule?.header,
      buttons: record(rule?.buttons),
    };
  });

  const seen = new Set<string>();
  for (const draft of drafts) {
    const same = JSON.stringify([
      identity(draft),
      draft.delay_minutes,
      draft.send_to,
    ]);
    if (seen.has(same)) {
      throw badRequest(
        draft.trigger.type === 'status'
          ? `Two rules are for the status "${draft.trigger.status}". Give them different conditions, delays or recipients.`
          : `${draft.label} does the same as one before it.`,
      );
    }
    seen.add(same);
  }

  const taken = new Set<string>();
  const free = (id: string) =>
    !taken.has(id) && existing.some((rule) => rule.id === id);
  for (const draft of drafts) {
    if (!free(draft.id)) {
      draft.id =
        existing.find(
          (rule) =>
            identity(rule) === identity(draft) &&
            free(rule.id) &&
            !drafts.some((other) => other.id === rule.id),
        )?.id ?? randomUUID().slice(0, 8);
    }
    taken.add(draft.id);
  }
  return drafts;
}

/** Checks that everything the template leaves open is filled, from columns the sheet has. */
export function completeRule(
  draft: RuleDraft,
  template: any,
  columns: string[],
): SheetWorkflowRule {
  const { label, variables, header, buttons, ...rule } = draft;
  const read = readWorkflowTemplate(template);
  const fill = (value: unknown, what: string): string => {
    if (typeof value !== 'string' || !value.trim()) {
      throw badRequest(
        `${label}: say what fills ${what} of the template "${rule.template_name}".`,
      );
    }
    const [problem] = placeholderProblems(value, columns);
    if (problem) throw badRequest(`${label}: ${problem}.`);
    return value.trim().slice(0, FILL_LENGTH);
  };
  return {
    ...rule,
    variables: read.variableNames.map((name) => ({
      name,
      value: fill(variables[name], `{{${name}}}`),
    })),
    named: read.named,
    header: read.header && {
      ...read.header,
      value: fill(
        header,
        read.header.type === 'image'
          ? 'the photo (a link) in the header'
          : 'the header',
      ),
    },
    buttons: read.buttons.map((button) => ({
      ...button,
      value: fill(buttons[button.index], `button ${button.index + 1}`),
    })),
  };
}

type Setup = Pick<
  SheetWorkflow,
  'key_column' | 'phone_column' | 'name_column' | 'status_column' | 'chatbot'
> & {
  rules: Pick<SheetWorkflowRule, 'trigger' | 'conditions' | 'send_to'>[];
};

/** The first column the workflow cannot do without that the sheet does not have. */
export function missingColumn(columns: string[], setup: Setup): string | null {
  return (
    [
      setup.key_column,
      setup.phone_column,
      setup.status_column,
      setup.name_column,
      ...neededColumns(setup.rules as SheetWorkflowRule[]),
    ].find((column) => column !== null && !columns.includes(column)) ?? null
  );
}

/** Checks that the parts of a workflow fit together, and that the sheet has its columns. */
export function checkSetup(setup: Setup, columns: string[]) {
  const { rules, chatbot } = setup;
  if (rules.length === 0 && !chatbot) {
    throw badRequest(
      'Add at least one rule, or share the sheet with the chatbot.',
    );
  }
  if (rules.length > 0 && !setup.key_column) {
    throw badRequest('keyColumn is required to send messages.');
  }
  const forCustomers = rules.some((rule) => rule.send_to === null);
  if (!setup.phone_column && forCustomers) {
    throw badRequest('phoneColumn is required to message customers.');
  }
  if (!setup.phone_column && chatbot?.share_with === 'row_customer') {
    throw badRequest(
      'phoneColumn is required: the chatbot tells a row only to the customer whose number is in it.',
    );
  }
  if (
    !setup.status_column &&
    rules.some(({ trigger }) => trigger.type === 'status')
  ) {
    throw badRequest('statusColumn is required for a rule about a status.');
  }
  if (
    chatbot?.share_with === 'everyone' &&
    setup.phone_column &&
    chatbot.columns.includes(setup.phone_column)
  ) {
    throw badRequest(
      `The column ${setup.phone_column} has the customers' phone numbers, so it cannot be shared with everyone.`,
    );
  }
  const missing =
    missingColumn(columns, setup) ??
    chatbot?.columns.find((column) => !columns.includes(column));
  if (missing) throw badRequest(`The sheet has no column ${missing}.`);
}
