import type { SheetSource } from './reading/sheet-link';

/** "When the status column says this, send this template." */
export interface SheetWorkflowRule {
  status: string;
  template_name: string;
  language: string;
  /** The template's body variables in the order Meta wants them, each with the text that fills it. */
  variables: { name: string; value: string }[];
  /** True for {{customer}}-style variables, which Meta needs sent by name. False for {{1}}. */
  named: boolean;
  /** Meta id of the photo, for a template with a photo header. */
  header_media_id: string | null;
}

/** What the last read of the sheet found. */
export interface CheckResult {
  rows: number;
  added: number;
  changed: number;
  /** Messages it made ready to send. */
  queued: number;
  without_key: number;
  repeated_key: number;
  without_phone: number;
}

/**
 * One row per sheet a WhatsApp number follows, in `whatsapp_sheet_workflows`:
 *   - `account_id` (partition key) = phone_number_id
 *   - `workflow_id` (sort key)
 */
export interface SheetWorkflow {
  account_id: string;
  workflow_id: string;
  name: string;
  sheet_url: string;
  source: SheetSource;
  columns: string[];
  key_column: string;
  phone_column: string;
  name_column: string | null;
  status_column: string;
  rules: SheetWorkflowRule[];
  /** Also message a row that is new, when its status has a rule. */
  send_for_new_rows: boolean;
  check_every_minutes: number;
  paused: boolean;
  next_check_at: string;
  last_checked_at: string | null;
  last_result: CheckResult | null;
  last_error: string | null;
  failed_checks: number;
  /** While a check is running, so two don't read the same sheet at once. */
  lock_until?: string;
  /** Set when the seller deleted it; the scheduled job then clears its rows and sends. */
  deleted_at?: string;
  created_at: string;
  updated_at: string;
}

export type SendState = 'pending' | 'sending' | 'sent' | 'failed';

/**
 * What a send is shown as. `sent` means Meta took the message; `delivered`,
 * `read` and a later `failed` are what Meta reported about it afterwards.
 */
export type PublicSendState = SendState | 'delivered' | 'read';

/**
 * One message for one row, in `whatsapp_sheet_workflow_sends`:
 *   - `workflow_id` (partition key)
 *   - `send_id` (sort key) = "<row key>#<row version>", so a change found twice is saved once
 */
export interface SheetWorkflowSend {
  workflow_id: string;
  send_id: string;
  account_id: string;
  row_key: string;
  to: string;
  contact_name: string | null;
  status_value: string;
  template_name: string;
  language: string;
  components: any[];
  state: SendState;
  error: string | null;
  message_id: string | null;
  attempts: number;
  created_at: string;
  sent_at: string | null;
  /** Only while pending: the key of the index the sender reads. */
  pending_workflow_id?: string;
  /** DynamoDB deletes the item after this (epoch seconds). */
  expires_at: number;
}
