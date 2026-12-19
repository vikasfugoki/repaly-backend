import { createHash } from 'crypto';
import { cellOf, type Row } from './reading/table';
import type { RowChange, ScannedRow } from './row-changes';
import { foldStatus } from './workflow-rules';
import type {
  ConditionKind,
  RuleCondition,
  SheetWorkflowRule,
  StatusOnlyRule,
} from './workflow.types';

/** "₹1,299.00" -> 1299. Null when the cell holds no single number. */
export function numberIn(value: string): number | null {
  const match = /^[^\d-]*(-?\d[\d,]*(?:\.\d+)?|-?\.\d+)[^\d]*$/.exec(
    value.trim(),
  );
  return match ? Number(match[1].replace(/,/g, '')) : null;
}

const same = (a: string, b: string): boolean => {
  if (foldStatus(a) === foldStatus(b)) return true;
  // "1,299" is 1299, but "007" is not 7: only plain numbers are compared as such.
  const [x, y] = [a, b].map((text) => text.trim().replace(/,/g, ''));
  const plain = /^-?(0|[1-9]\d*)(\.\d+)?$/;
  return plain.test(x) && plain.test(y) && Number(x) === Number(y);
};

const CHECKS: Record<ConditionKind, (cell: string, value: string) => boolean> =
  {
    equals: same,
    not_equals: (cell, value) => !same(cell, value),
    contains: (cell, value) => foldStatus(cell).includes(foldStatus(value)),
    not_contains: (cell, value) =>
      !foldStatus(cell).includes(foldStatus(value)),
    // A cell without a number is neither more nor less.
    greater_than: (cell, value) => {
      const number = numberIn(cell);
      return number !== null && number > Number(value);
    },
    less_than: (cell, value) => {
      const number = numberIn(cell);
      return number !== null && number < Number(value);
    },
    empty: (cell) => cell.trim() === '',
    not_empty: (cell) => cell.trim() !== '',
  };

export const CONDITION_KINDS = Object.keys(CHECKS) as ConditionKind[];
export const NEEDS_NUMBER: ConditionKind[] = ['greater_than', 'less_than'];
export const NEEDS_NO_VALUE: ConditionKind[] = ['empty', 'not_empty'];

const WORDS: Record<ConditionKind, string> = {
  equals: 'is not',
  not_equals: 'is',
  contains: 'does not contain',
  not_contains: 'contains',
  greater_than: 'is not more than',
  less_than: 'is not less than',
  empty: 'is not empty',
  not_empty: 'is empty',
};

/** The first condition the row does not meet, in words; null when it meets them all. */
export function unmetCondition(
  conditions: RuleCondition[],
  row: Row,
): string | null {
  const unmet = conditions.find(
    ({ column, is, value }) => !CHECKS[is](cellOf(row, column), value ?? ''),
  );
  return unmet
    ? [unmet.column, WORDS[unmet.is], unmet.value].filter(Boolean).join(' ')
    : null;
}

/** Whether what happened to the row is what the rule waits for. Date rules don't go by changes. */
export function isTriggeredBy(
  rule: SheetWorkflowRule,
  change: RowChange,
  newRowsCount: boolean,
): boolean {
  const { trigger } = rule;
  if (!change.isChange || trigger.type === 'date') return false;
  if (trigger.type === 'new_row') return change.isNew;
  if (change.isNew && !newRowsCount) return false;
  switch (trigger.type) {
    case 'status':
      return change.statusChanged && hasStatus(trigger.status, change.row);
    case 'column_changed':
      return change.changed.includes(trigger.column);
    case 'column_filled':
      return change.filled.includes(trigger.column);
  }
}

export const hasStatus = (status: string, row: ScannedRow): boolean =>
  foldStatus(status) === foldStatus(row.status);

/** Why a message that waited should not go out after all; null when the row still fits its rule. */
export function noLongerFits(
  rule: SheetWorkflowRule,
  row: ScannedRow,
): string | null {
  if (rule.trigger.type === 'status' && !hasStatus(rule.trigger.status, row)) {
    return row.status
      ? `The status is now "${row.status}"`
      : 'The row has no status any more';
  }
  return unmetCondition(rule.conditions, row.values);
}

/** The columns whose values must be remembered from one read to the next. */
export const watchedColumns = (rules: SheetWorkflowRule[]): string[] => [
  ...new Set(
    rules.flatMap(({ trigger }) =>
      trigger.type === 'column_changed' || trigger.type === 'column_filled'
        ? [trigger.column]
        : [],
    ),
  ),
];

/** The columns a rule cannot do without. Those that only fill a text may go missing: the text is then empty. */
export const neededColumns = (rules: SheetWorkflowRule[]): string[] => [
  ...new Set(
    rules.flatMap(({ trigger, conditions }) => [
      ...('column' in trigger ? [trigger.column] : []),
      ...conditions.map(({ column }) => column),
    ]),
  ),
];

/** A rule as it is worked with, whenever it was saved. */
export function upgradeRule(
  rule: SheetWorkflowRule | StatusOnlyRule,
): SheetWorkflowRule {
  if ('trigger' in rule) return rule;
  return {
    id: `s${createHash('sha1').update(foldStatus(rule.status)).digest('hex').slice(0, 10)}`,
    trigger: { type: 'status', status: rule.status },
    conditions: [],
    delay_minutes: 0,
    once_per_row: false,
    send_to: null,
    template_name: rule.template_name,
    language: rule.language,
    variables: rule.variables,
    named: rule.named,
    header: null,
    buttons: [],
  };
}
