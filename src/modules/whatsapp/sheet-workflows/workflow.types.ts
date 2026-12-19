import type { SheetSource } from './reading/sheet-link';

/** What makes a rule send its message for a row. */
export type RuleTrigger =
  /** The status column becomes this. */
  | { type: 'status'; status: string }
  /** The row was not in the sheet before. */
  | { type: 'new_row' }
  /** The column gets another value. Clearing it does not count. */
  | { type: 'column_changed'; column: string }
  /** The column was empty and gets a value, like a tracking link. */
  | { type: 'column_filled'; column: string }
  /** `days` after the date in the column (before it when negative), at that time in India. */
  | {
      type: 'date';
      column: string;
      days: number;
      at: string;
      every_year: boolean;
    };

export type ConditionKind =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'not_contains'
  | 'greater_than'
  | 'less_than'
  | 'empty'
  | 'not_empty';

export interface RuleCondition {
  column: string;
  is: ConditionKind;
  /** Null for `empty` and `not_empty`. */
  value: string | null;
}

/** What fills the variable of a button. */
export interface RuleButton {
  index: number;
  kind: 'url' | 'copy_code';
  value: string;
  /** For `url`: the link up to the variable, as the template has it. */
  base: string;
}

/** "When this happens to a row, and all of this holds, send this template." */
export interface SheetWorkflowRule {
  id: string;
  trigger: RuleTrigger;
  /** All of them must hold. */
  conditions: RuleCondition[];
  /** Wait this long, then send it if the row still fits the rule. */
  delay_minutes: number;
  /** At most one message per row from this rule, however often it happens. */
  once_per_row: boolean;
  /** A number of the seller's own team, or null for the customer in the row. */
  send_to: string | null;
  template_name: string;
  language: string;
  /** The template's body variables in the order Meta wants them, each with the text that fills it. */
  variables: { name: string; value: string }[];
  /** True for {{customer}}-style variables, which Meta needs sent by name. False for {{1}}. */
  named: boolean;
  /** For a template whose header has a variable or a photo. `value` of a photo is its link. */
  header: { type: 'text' | 'image'; name: string | null; value: string } | null;
  buttons: RuleButton[];
}

/** A rule saved before rules had triggers: it only knew a status. */
export interface StatusOnlyRule {
  status: string;
  template_name: string;
  language: string;
  variables: { name: string; value: string }[];
  named: boolean;
  header_media_id: string | null;
}

/** Who the AI chatbot may tell what a row says. */
export type ChatbotAudience =
  /** Only the customer whose phone number is in the row. */
  | 'row_customer'
  /** Anyone who writes to the number. */
  | 'everyone';

/** How the WhatsApp AI chatbot may use the sheet. */
export interface SheetChatbot {
  share_with: ChatbotAudience;
  /** The only columns the chatbot ever sees. */
  columns: string[];
  /** What the sheet is, in the seller's words: "Prices and stock of our products". */
  about: string | null;
}

/** What the chatbot has of the sheet since its last read. */
export interface ChatbotResult {
  rows: number;
  /** Rows the chatbot does not have: no usable phone number, or over the limit. */
  left_out: number;
  error: string | null;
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
 * A sheet sends messages (`rules`), is known to the AI chatbot (`chatbot`), or both.
 */
export interface SheetWorkflow {
  account_id: string;
  workflow_id: string;
  name: string;
  sheet_url: string;
  source: SheetSource;
  columns: string[];
  /** Null only without rules. */
  key_column: string | null;
  /** Null when nothing in the sheet belongs to one customer, like a product list. */
  phone_column: string | null;
  name_column: string | null;
  /** Null when no rule is about a status. */
  status_column: string | null;
  rules: SheetWorkflowRule[];
  /** A new row counts as a change too, for the rules about a status or a column. */
  send_for_new_rows: boolean;
  /** Times of day in India between which messages go out; the others wait. Null for any time. */
  send_between: { from: string; to: string } | null;
  chatbot: SheetChatbot | null;
  chatbot_result: ChatbotResult | null;
  check_every_minutes: number;
  paused: boolean;
  next_check_at: string;
  last_checked_at: string | null;
  last_result: CheckResult | null;
  last_error: string | null;
  failed_checks: number;
  /** Date rules have been looked at up to this moment. */
  dates_done_until?: string;
  /** While a check is running, so two don't read the same sheet at once. */
  lock_until?: string;
  /** Set when the seller deleted it; the scheduled job then clears its rows and sends. */
  deleted_at?: string;
  created_at: string;
  updated_at: string;
}

/** A workflow as it may be saved: those from before have none of the newer attributes. */
export type StoredSheetWorkflow = Omit<
  SheetWorkflow,
  'rules' | 'send_between' | 'chatbot' | 'chatbot_result'
> &
  Partial<
    Pick<SheetWorkflow, 'send_between' | 'chatbot' | 'chatbot_result'>
  > & { rules: (SheetWorkflowRule | StatusOnlyRule)[] };

export type SendState =
  /** Waiting for the delay of its rule. */
  | 'scheduled'
  | 'pending'
  | 'sending'
  | 'sent'
  | 'failed'
  /** Its row no longer fitted the rule when the delay was over. */
  | 'cancelled';

/**
 * What a send is shown as. `sent` means Meta took the message; `delivered`,
 * `read` and a later `failed` are what Meta reported about it afterwards.
 */
export type PublicSendState = SendState | 'delivered' | 'read';

/**
 * One message for one row, in `whatsapp_sheet_workflow_sends`:
 *   - `workflow_id` (partition key)
 *   - `send_id` (sort key) = "<row key>#<what happened>#<rule id>", so a change
 *     found twice is saved once
 */
export interface SheetWorkflowSend {
  workflow_id: string;
  send_id: string;
  account_id: string;
  rule_id?: string;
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
  /** When the delay is over, for a rule that has one. */
  send_at?: string;
  /** When it became ready to go, if that is later than `created_at`. */
  ready_at?: string;
  sent_at: string | null;
  /** Only while waiting: the key of the index that lists the waiting ones. */
  pending_workflow_id?: string;
  /** DynamoDB deletes the item after this (epoch seconds). */
  expires_at: number;
}
