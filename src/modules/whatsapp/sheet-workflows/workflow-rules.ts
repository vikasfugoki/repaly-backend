import { getHeaderFormat } from '../whatsapp-template-media';
import { cellOf, type Row } from './reading/table';
import type { SheetWorkflowRule } from './workflow.types';

const TEMPLATE_VARIABLE = /\{\{\s*(\w+)\s*\}\}/g;
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const ROW = 'row.';
const CONTACT_NAME = 'contact.name';
const PARAMETER_LENGTH = 500;

function badRequest(message: string) {
  return Object.assign(new Error(message), { code: 'BAD_REQUEST' });
}

/** Case and spaces around don't matter: "shipped " in the sheet is the rule for "Shipped". */
export const foldStatus = (status: string): string =>
  status.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

/** The header or button of a template that has to be filled for each message. */
export interface WorkflowTemplate {
  bodyText: string;
  /** In the order Meta wants the values: 1, 2, 3 or as they appear for named ones. */
  variableNames: string[];
  named: boolean;
  /** Null when the header is the same in every message, or there is none. */
  header: { type: 'text' | 'image'; name: string | null } | null;
  buttons: { index: number; kind: 'url' | 'copy_code'; base: string }[];
}

const namesIn = (text: string): string[] => [
  ...new Set([...text.matchAll(TEMPLATE_VARIABLE)].map((match) => match[1])),
];

const typeOf = (component: any): string =>
  String(component?.type).toUpperCase();

/**
 * What a workflow has to fill in this template: the variables of its body, a
 * variable or a photo in its header, and the variable part of its buttons.
 * Throws for a template it cannot send.
 */
export function readWorkflowTemplate(template: any): WorkflowTemplate {
  const components: any[] = template?.components ?? [];
  const find = (type: string) => components.find((c) => typeOf(c) === type);
  const bodyText: string = find('BODY')?.text ?? '';

  const carousel = find('CAROUSEL');
  if (carousel) throw badRequest('Carousel templates are not supported.');

  const headerFormat = getHeaderFormat(template);
  if (headerFormat && headerFormat !== 'TEXT' && headerFormat !== 'IMAGE') {
    throw badRequest(
      `Templates with ${headerFormat.toLowerCase()} headers are not supported.`,
    );
  }
  const [headerName] = namesIn(find('HEADER')?.text ?? '');

  const buttons: WorkflowTemplate['buttons'] = [];
  const allButtons: any[] = find('BUTTONS')?.buttons ?? [];
  allButtons.forEach((button, index) => {
    const url = String(button?.url ?? '');
    const at = url.indexOf('{{');
    if (typeOf(button) === 'COPY_CODE') {
      buttons.push({ index, kind: 'copy_code', base: '' });
    } else if (typeOf(button) === 'URL' && at >= 0) {
      buttons.push({ index, kind: 'url', base: url.slice(0, at) });
    } else if (JSON.stringify(button).includes('{{')) {
      throw badRequest(
        `The button "${button?.text ?? index + 1}" has a variable that is not supported.`,
      );
    }
  });

  const names = namesIn(bodyText);
  const named = names.some((name) => !/^\d+$/.test(name));
  return {
    bodyText,
    variableNames: named ? names : names.sort((a, b) => Number(a) - Number(b)),
    named,
    header:
      headerFormat === 'IMAGE'
        ? { type: 'image', name: null }
        : headerName
          ? { type: 'text', name: /^\d+$/.test(headerName) ? null : headerName }
          : null,
    buttons,
  };
}

/** What is wrong with the {{...}} placeholders of a value, given the sheet's columns. Empty when nothing is. */
export function placeholderProblems(
  value: string,
  columns: string[],
): string[] {
  const problems: string[] = [];
  for (const [, inner] of value.matchAll(PLACEHOLDER)) {
    const name = inner.trim();
    if (name === CONTACT_NAME) continue;
    if (!name.startsWith(ROW)) {
      problems.push(
        `{{${name}}} is not known. Use {{row.<column>}} or {{contact.name}}`,
      );
    } else if (!columns.includes(name.slice(ROW.length))) {
      problems.push(`The sheet has no column ${name.slice(ROW.length)}`);
    }
  }
  if (/\{\{|\}\}/.test(value.replace(PLACEHOLDER, ''))) {
    problems.push('A {{ }} placeholder is not closed');
  }
  return problems;
}

/** Fills {{row.<column>}} and {{contact.name}}. Anything else becomes empty. */
export function fillPlaceholders(
  value: string,
  row: Row,
  contactName: string | null,
): string {
  return value.replace(PLACEHOLDER, (_, inner: string) => {
    const name = inner.trim();
    if (name === CONTACT_NAME) return contactName ?? '';
    return name.startsWith(ROW) ? cellOf(row, name.slice(ROW.length)) : '';
  });
}

/** Meta refuses a variable with a line break, a tab, or more than four spaces in a row. */
const cleanParameter = (text: string): string =>
  text.replace(/\s+/g, ' ').trim().slice(0, PARAMETER_LENGTH);

export interface BuiltMessage {
  components: any[];
  /** Of the body, by variable name, as sent. */
  values: Record<string, string>;
  /** Variables of the body that came out empty for this row. */
  empty: string[];
  /** Why Meta would refuse the message for this row; null when nothing is wrong. */
  problem: string | null;
}

/** The `components` of the template message for one row. */
export function buildMessage(
  rule: Pick<SheetWorkflowRule, 'variables' | 'named' | 'header' | 'buttons'>,
  row: Row,
  contactName: string | null,
): BuiltMessage {
  const fill = (value: string) =>
    cleanParameter(fillPlaceholders(value, row, contactName));
  const missing: string[] = [];
  const components: any[] = [];
  let problem: string | null = null;

  if (rule.header) {
    const { type, name, value } = rule.header;
    const text = fill(value);
    if (!text) missing.push('the header');
    else if (type === 'image' && !isHttpsLink(text)) {
      problem = `The photo in the header needs an https link, not "${text.slice(0, 100)}"`;
    }
    components.push({
      type: 'header',
      parameters: [
        type === 'image'
          ? { type: 'image', image: { link: text } }
          : { type: 'text', ...(name ? { parameter_name: name } : {}), text },
      ],
    });
  }

  const values: Record<string, string> = {};
  for (const { name, value } of rule.variables) values[name] = fill(value);
  const empty = rule.variables
    .map(({ name }) => name)
    .filter((name) => values[name] === '');
  missing.push(...empty.map((name) => `{{${name}}}`));
  if (rule.variables.length > 0) {
    components.push({
      type: 'body',
      parameters: rule.variables.map(({ name }) => ({
        type: 'text',
        ...(rule.named ? { parameter_name: name } : {}),
        text: values[name],
      })),
    });
  }

  for (const { index, kind, value, base } of rule.buttons) {
    let text = fill(value);
    // The sheet often has the whole link, while the template already has its first part.
    if (kind === 'url' && base && text.startsWith(base)) {
      text = text.slice(base.length);
    }
    if (!text) missing.push(`button ${index + 1}`);
    components.push({
      type: 'button',
      sub_type: kind,
      index: String(index),
      parameters: [
        kind === 'url'
          ? { type: 'text', text }
          : { type: 'coupon_code', coupon_code: text },
      ],
    });
  }

  if (missing.length > 0) {
    problem = `The row has nothing to fill ${missing.join(', ')} with`;
  }
  return { components, values, empty, problem };
}

function isHttpsLink(text: string): boolean {
  try {
    return new URL(text).protocol === 'https:';
  } catch {
    return false;
  }
}

/** The template's body with the variables filled in, to show before anything is sent. */
export const previewBody = (
  bodyText: string,
  values: Record<string, string>,
): string =>
  bodyText.replace(TEMPLATE_VARIABLE, (_, name: string) => values[name] ?? '');
