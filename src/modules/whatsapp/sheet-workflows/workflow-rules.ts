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

export const findRule = (
  rules: SheetWorkflowRule[],
  status: string,
): SheetWorkflowRule | undefined => {
  const wanted = foldStatus(status);
  return wanted
    ? rules.find((rule) => foldStatus(rule.status) === wanted)
    : undefined;
};

export interface WorkflowTemplate {
  bodyText: string;
  hasPhotoHeader: boolean;
  /** In the order Meta wants the values: 1, 2, 3 or as they appear for named ones. */
  variableNames: string[];
  named: boolean;
}

/**
 * Checks that a workflow can send this template. Any number of variables in the
 * body is fine; a text or photo header too. Variables in the header or the
 * buttons, and video or document headers, are not supported.
 */
export function readWorkflowTemplate(template: any): WorkflowTemplate {
  const components: any[] = template?.components ?? [];
  const isBody = (c: any) => String(c?.type).toUpperCase() === 'BODY';
  const bodyText: string = components.find(isBody)?.text ?? '';

  const headerFormat = getHeaderFormat(template);
  if (headerFormat && headerFormat !== 'TEXT' && headerFormat !== 'IMAGE') {
    throw badRequest(
      `Templates with ${headerFormat.toLowerCase()} headers are not supported.`,
    );
  }
  if (JSON.stringify(components.filter((c) => !isBody(c))).includes('{{')) {
    throw badRequest(
      'Variables are only supported in the template body, not in the header or buttons.',
    );
  }

  const names = [
    ...new Set(
      [...bodyText.matchAll(TEMPLATE_VARIABLE)].map((match) => match[1]),
    ),
  ];
  const named = names.some((name) => !/^\d+$/.test(name));
  return {
    bodyText,
    hasPhotoHeader: headerFormat === 'IMAGE',
    variableNames: named ? names : names.sort((a, b) => Number(a) - Number(b)),
    named,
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
  /** By variable name, as sent. */
  values: Record<string, string>;
  /** Variables that came out empty for this row. Meta refuses the message then. */
  empty: string[];
}

/** The `components` of the template message for one row. */
export function buildMessage(
  rule: SheetWorkflowRule,
  row: Row,
  contactName: string | null,
): BuiltMessage {
  const values: Record<string, string> = {};
  for (const { name, value } of rule.variables) {
    values[name] = cleanParameter(fillPlaceholders(value, row, contactName));
  }
  const components: any[] = [];
  if (rule.header_media_id) {
    components.push({
      type: 'header',
      parameters: [{ type: 'image', image: { id: rule.header_media_id } }],
    });
  }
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
  return {
    components,
    values,
    empty: rule.variables
      .map(({ name }) => name)
      .filter((name) => values[name] === ''),
  };
}

/** The template's body with the variables filled in, to show before anything is sent. */
export const previewBody = (
  bodyText: string,
  values: Record<string, string>,
): string =>
  bodyText.replace(TEMPLATE_VARIABLE, (_, name: string) => values[name] ?? '');
