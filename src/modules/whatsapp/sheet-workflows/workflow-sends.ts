import type {
  MessageStatus,
  MetaStatusError,
} from '@database/dynamodb/repository-services/whatsapp.message.status.service';
import type { ScannedRow } from './row-changes';
import { buildMessage } from './workflow-rules';
import type {
  PublicSendState,
  RuleTrigger,
  SheetWorkflow,
  SheetWorkflowRule,
  SheetWorkflowSend,
} from './workflow.types';

const SEND_KEPT_DAYS = 90;

/** The key under which the index of waiting sends has those that wait for a delay. */
export const scheduledKey = (workflowId: string) => `${workflowId}#scheduled`;

/** What the message for a row says, as the row is now. Meta would refuse one with a problem, so it is not tried. */
export function contentFor(rule: SheetWorkflowRule, row: ScannedRow) {
  const message = buildMessage(rule, row.values, row.name);
  const to = rule.send_to ?? row.phone;
  const problem =
    message.problem ?? (to ? null : 'The row has no phone number');
  return {
    to: to ?? '',
    contact_name: row.name,
    status_value: row.status,
    template_name: rule.template_name,
    language: rule.language,
    components: message.components,
    state: problem ? ('failed' as const) : ('pending' as const),
    error: problem,
  };
}

/**
 * The message for one row. `happened` tells this time from others, like the
 * version of the row: it goes into the id, so the same one is never made twice.
 */
export function sendFor(
  workflow: SheetWorkflow,
  rule: SheetWorkflowRule,
  row: ScannedRow,
  happened: string,
  now: Date,
): SheetWorkflowSend {
  const content = contentFor(rule, row);
  const waits = rule.delay_minutes > 0;
  return {
    workflow_id: workflow.workflow_id,
    send_id: `${row.key}#${rule.once_per_row ? 'once' : happened}#${rule.id}`,
    account_id: workflow.account_id,
    rule_id: rule.id,
    row_key: row.key,
    ...content,
    ...(waits
      ? {
          state: 'scheduled' as const,
          error: null,
          send_at: new Date(
            now.getTime() + rule.delay_minutes * 60_000,
          ).toISOString(),
          pending_workflow_id: scheduledKey(workflow.workflow_id),
        }
      : content.state === 'pending'
        ? { pending_workflow_id: workflow.workflow_id }
        : {}),
    message_id: null,
    attempts: 0,
    created_at: now.toISOString(),
    sent_at: null,
    expires_at:
      Math.floor(now.getTime() / 1000) +
      rule.delay_minutes * 60 +
      SEND_KEPT_DAYS * 24 * 60 * 60,
  };
}

/** A trigger as the frontend has it. */
export const toPublicTrigger = (trigger: RuleTrigger) => {
  if (trigger.type !== 'date') return trigger;
  const { type, column, days, at, every_year } = trigger;
  return { type, column, days, at, everyYear: every_year };
};

const REPORTED_STATES: Record<string, PublicSendState> = {
  SENT: 'sent',
  DELIVERED: 'delivered',
  READ: 'read',
  FAILED: 'failed',
};

/** Why Meta did not deliver a message it had taken, in words to show. */
function undeliveredReason(errors: MetaStatusError[]): string {
  const [error] = errors;
  const title =
    error?.title || error?.message || 'WhatsApp could not deliver it';
  const details = error?.error_data?.details;
  return [
    error?.code ? `${title} (${error.code})` : title,
    details && details !== title ? details : null,
  ]
    .filter(Boolean)
    .join('. ');
}

export const toPublicSend = (
  send: SheetWorkflowSend,
  reported?: MessageStatus,
) => {
  const state: PublicSendState =
    (reported && REPORTED_STATES[reported.status.toUpperCase()]) ?? send.state;
  return {
    id: send.send_id,
    ruleId: send.rule_id ?? null,
    rowKey: send.row_key,
    to: send.to,
    contactName: send.contact_name,
    status: send.status_value,
    templateName: send.template_name,
    language: send.language,
    state,
    error:
      reported && state === 'failed'
        ? undeliveredReason(reported.errors)
        : send.error,
    messageId: send.message_id,
    createdAt: send.created_at,
    sendAt: send.send_at ?? null,
    sentAt: send.sent_at,
  };
};
