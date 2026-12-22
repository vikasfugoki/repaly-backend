import { randomUUID } from 'crypto';
import { Injectable, NotFoundException } from '@nestjs/common';
import { WhatsappBusinessAccountRepositoryService } from '@database/dynamodb/repository-services/whatsapp.business.account.service';
import { WhatsappChatbotSheetRepositoryService } from '@database/dynamodb/repository-services/whatsapp.chatbot.sheet.service';
import {
  type MessageStatus,
  WhatsappMessageStatusRepositoryService,
} from '@database/dynamodb/repository-services/whatsapp.message.status.service';
import { WhatsappSheetWorkflowRowRepositoryService } from '@database/dynamodb/repository-services/whatsapp.sheet.workflow.row.service';
import { WhatsappSheetWorkflowSendRepositoryService } from '@database/dynamodb/repository-services/whatsapp.sheet.workflow.send.service';
import { WhatsappSheetWorkflowRepositoryService } from '@database/dynamodb/repository-services/whatsapp.sheet.workflow.service';
import { normalizePhoneNumber } from '../whatsapp-broadcast.excel';
import { WhatsappAccountService } from '../whatsapp.service';
import {
  chatbotSheetOf,
  partPrefix,
  personalDataWarnings,
  rowPrefix,
} from './chatbot-sheet';
import {
  dayOrderOf,
  dueMoment,
  isBetween,
  nextTimeOfDay,
  parseDate,
} from './dates';
import { SheetReadError } from './reading/sheet-read.error';
import { ReadSheet, SheetReader } from './reading/sheet-reader.service';
import { cellOf, type Row } from './reading/table';
import {
  diffRows,
  markOf,
  marksOf,
  type RowMapping,
  type ScannedRow,
  scanRows,
  type Skipped,
} from './row-changes';
import {
  hasStatus,
  isTriggeredBy,
  noLongerFits,
  unmetCondition,
  watchedColumns,
} from './rule-matching';
import {
  badRequest,
  checkMinutes,
  checkSetup,
  completeRule,
  flag,
  missingColumn,
  optionalText,
  readChatbot,
  readRuleDrafts,
  readSendBetween,
  type RuleDraft,
  text,
  type WorkflowInput,
} from './workflow-input';
import {
  buildMessage,
  previewBody,
  readWorkflowTemplate,
} from './workflow-rules';
import {
  contentFor,
  sendFor,
  toPublicSend,
  toPublicTrigger,
} from './workflow-sends';
import type {
  ChatbotResult,
  CheckResult,
  SheetWorkflow,
  SheetWorkflowRule,
  SheetWorkflowSend,
} from './workflow.types';

export type { WorkflowInput } from './workflow-input';

const MAX_WORKFLOWS = 10;
const MAX_FAILED_CHECKS = 20;
const PREVIEW_ROWS = 5;

/** How long one check may hold a workflow. The backend Lambda itself stops after 15 minutes. */
const LOCK_MS = 15 * 60_000;
/** A request through API Gateway is cut off after 29 seconds, so "check now" sends only this long. */
const REQUEST_BUDGET_MS = 15_000;
/** A message that waited this long is about an old status, so it is dropped instead of sent late. */
const STALE_PENDING_MS = 24 * 60 * 60_000;
/** A date rule that could not be looked at in time is still sent this much later, and no more. */
const LATE_DATE_MS = 24 * 60 * 60_000;
const MAX_SEND_ATTEMPTS = 3;
const SENDS_AT_ONCE = 5;
const WRITES_AT_ONCE = 10;
const PENDING_PAGE = 100;
const CLEANUP_PAGE = 500;

/** Meta's codes for "too many messages right now". Such a send waits for the next run. */
const RATE_LIMIT_CODES = new Set([4, 80007, 130429, 131048, 131056]);

export interface SendSummary {
  sent: number;
  failed: number;
  /** Still waiting when the time ran out. Counted up to 100. */
  waiting: number;
}

/** Another check holds the workflow. The scheduled job just leaves it for its next run. */
class WorkflowBusyError extends Error {
  readonly code = 'BAD_REQUEST';
  constructor() {
    super('This sheet is being read right now. Try again in a minute.');
  }
}

const later = (from: Date, minutes: number): string =>
  new Date(from.getTime() + minutes * 60_000).toISOString();

/**
 * A WhatsApp number follows a sheet by its public link (Google Sheets, .xlsx or
 * .csv). Its rules say which template goes out when something happens to a row:
 * a new status, a new row, a column that is filled, a date that comes near. It
 * can also be shared with the number's AI chatbot, which then answers from it.
 * A schedule on AWS calls `runDue` every few minutes, and each due sheet is
 * read again.
 */
@Injectable()
export class WhatsappSheetWorkflowService {
  constructor(
    private readonly sheetReader: SheetReader,
    private readonly workflowRepository: WhatsappSheetWorkflowRepositoryService,
    private readonly rowRepository: WhatsappSheetWorkflowRowRepositoryService,
    private readonly sendRepository: WhatsappSheetWorkflowSendRepositoryService,
    private readonly accountRepository: WhatsappBusinessAccountRepositoryService,
    private readonly whatsappAccountService: WhatsappAccountService,
    private readonly messageStatusRepository: WhatsappMessageStatusRepositoryService,
    private readonly chatbotRepository: WhatsappChatbotSheetRepositoryService,
  ) {}

  /** Reads a link without saving anything, to choose its columns from. */
  async preview(body: { url?: unknown }) {
    const { source, columns, rows } = await this.read(
      text(body?.url, 'url', 2000),
    );
    return {
      success: true,
      source,
      columns,
      rowCount: rows.length,
      rows: rows.slice(0, PREVIEW_ROWS),
    };
  }

  /**
   * The rows already in the sheet are only remembered: nothing is sent for
   * them. Messages go out for what is added or changed from here on.
   */
  async create(accountId: string, body: WorkflowInput) {
    const name = text(body?.name, 'name', 80);
    const url = text(body?.url, 'url', 2000);
    const setup = {
      key_column: optionalText(body?.keyColumn, 'keyColumn', 60),
      phone_column: optionalText(body?.phoneColumn, 'phoneColumn', 60),
      name_column: optionalText(body?.nameColumn, 'nameColumn', 60),
      status_column: optionalText(body?.statusColumn, 'statusColumn', 60),
      chatbot: readChatbot(body?.chatbot),
    };
    const drafts = readRuleDrafts(body?.rules, []);
    const checkEveryMinutes = checkMinutes(body?.checkEveryMinutes);
    const sendForNewRows = flag(body?.sendForNewRows, 'sendForNewRows', true);
    const sendBetween = readSendBetween(body?.sendBetween);

    const existing = await this.listLive(accountId);
    if (existing.length >= MAX_WORKFLOWS) {
      throw badRequest(`A number can follow at most ${MAX_WORKFLOWS} sheets.`);
    }
    if (existing.some((workflow) => workflow.name === name)) {
      throw badRequest('This number already follows a sheet with that name.');
    }

    const table = await this.read(url);
    checkSetup({ ...setup, rules: drafts }, table.columns);
    const rules = await this.completeRules(accountId, drafts, table.columns);

    const now = new Date();
    const workflow: SheetWorkflow = {
      account_id: accountId,
      workflow_id: randomUUID(),
      name,
      sheet_url: url,
      source: table.source,
      columns: table.columns,
      ...setup,
      chatbot_result: null,
      rules,
      send_for_new_rows: sendForNewRows,
      send_between: sendBetween,
      check_every_minutes: checkEveryMinutes,
      paused: false,
      next_check_at: '',
      last_checked_at: now.toISOString(),
      last_result: null,
      last_error: null,
      failed_checks: 0,
      dates_done_until: now.toISOString(),
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    workflow.next_check_at = nextCheckAt(workflow, now);

    // Rows first: if this fails midway, no workflow exists that would take them all for new.
    const mapping = mappingOf(workflow);
    const { rows, skipped } = mapping ? scanRows(table, mapping) : NO_ROWS;
    const watched = watchedColumns(rules);
    await this.rowRepository.putMany(
      workflow.workflow_id,
      rows.map((row) => ({
        row_key: row.key,
        status: row.status,
        version: 1,
        marks: marksOf(row, watched),
      })),
      workflow.created_at,
    );
    workflow.last_result = resultOf(table, skipped, 0, 0, 0);
    workflow.chatbot_result = await this.shareWithChatbot(workflow, table, now);
    await this.workflowRepository.put(workflow);

    return {
      success: true,
      workflow: toPublic(workflow),
      warnings: personalDataWarnings(table, workflow.chatbot),
    };
  }

  async list(accountId: string) {
    const workflows = await this.listLive(accountId);
    return { success: true, workflows: workflows.map(toPublic) };
  }

  async get(accountId: string, workflowId: string) {
    return {
      success: true,
      workflow: toPublic(await this.find(accountId, workflowId)),
    };
  }

  async update(accountId: string, workflowId: string, body: WorkflowInput) {
    const workflow = await this.find(accountId, workflowId);
    const values: Partial<SheetWorkflow> = {};

    if (body?.name !== undefined) values.name = text(body.name, 'name', 80);
    if (body?.keyColumn !== undefined) {
      values.key_column = optionalText(body.keyColumn, 'keyColumn', 60);
      if (workflow.key_column && values.key_column !== workflow.key_column) {
        throw badRequest(
          'The key column cannot change. Connect the sheet again to use another one.',
        );
      }
    }
    if (body?.phoneColumn !== undefined) {
      values.phone_column = optionalText(body.phoneColumn, 'phoneColumn', 60);
    }
    if (body?.nameColumn !== undefined) {
      values.name_column = optionalText(body.nameColumn, 'nameColumn', 60);
    }
    if (body?.statusColumn !== undefined) {
      values.status_column = optionalText(
        body.statusColumn,
        'statusColumn',
        60,
      );
    }
    if (body?.sendForNewRows !== undefined) {
      values.send_for_new_rows = flag(body.sendForNewRows, 'sendForNewRows');
    }
    if (body?.sendBetween !== undefined) {
      values.send_between = readSendBetween(body.sendBetween);
    }
    if (body?.chatbot !== undefined) values.chatbot = readChatbot(body.chatbot);
    if (body?.checkEveryMinutes !== undefined) {
      values.check_every_minutes = checkMinutes(body.checkEveryMinutes);
    }
    if (body?.paused !== undefined) values.paused = flag(body.paused, 'paused');

    const drafts =
      body?.rules === undefined
        ? null
        : readRuleDrafts(body.rules, workflow.rules);
    checkSetup(
      { ...workflow, ...values, rules: drafts ?? workflow.rules },
      workflow.columns,
    );
    if (drafts) {
      values.rules = await this.completeRules(
        accountId,
        drafts,
        workflow.columns,
      );
    }
    if (values.name && values.name !== workflow.name) {
      const others = await this.listLive(accountId);
      if (others.some((other) => other.name === values.name)) {
        throw badRequest('This number already follows a sheet with that name.');
      }
    }

    const now = new Date();
    const next: SheetWorkflow = { ...workflow, ...values };
    if (values.paused === false && workflow.paused) {
      Object.assign(values, {
        next_check_at: now.toISOString(),
        last_error: null,
        failed_checks: 0,
      });
    } else if (values.check_every_minutes || values.rules) {
      values.next_check_at = nextCheckAt(
        next,
        new Date(workflow.last_checked_at ?? now),
      );
    }
    values.updated_at = now.toISOString();

    // What is remembered of the rows does not fit these, so the sheet is read before they count.
    const startsOver =
      next.key_column !== null &&
      (next.key_column !== workflow.key_column ||
        next.status_column !== workflow.status_column);
    const before = watchedColumns(workflow.rules);
    const toLearn = watchedColumns(next.rules).filter(
      (column) => !before.includes(column),
    );
    const shareAgain =
      next.chatbot !== null &&
      !next.paused &&
      (values.chatbot !== undefined ||
        next.phone_column !== workflow.phone_column);

    // The chatbot stops using it at once. What it had is cleared by the scheduled job.
    const unshared =
      workflow.chatbot !== null && (next.chatbot === null || next.paused);

    let warnings: string[] = [];
    if (!startsOver && toLearn.length === 0 && !shareAgain) {
      await this.workflowRepository.update(accountId, workflowId, values);
    } else {
      await this.locked(accountId, workflowId, async (fresh) => {
        const merged: SheetWorkflow = { ...fresh, ...values };
        const table = await this.read(workflow.sheet_url);
        checkSetup(merged, table.columns);
        if (startsOver) {
          // With another status column every row would look changed, so nothing is sent for them.
          const error = await this.check(merged, false, table);
          if (error) throw badRequest(error);
        } else {
          await this.learn(merged, table, toLearn, now);
          if (shareAgain) {
            values.chatbot_result = await this.shareWithChatbot(
              merged,
              table,
              now,
            );
          }
        }
        warnings = personalDataWarnings(table, merged.chatbot);
        await this.workflowRepository.update(accountId, workflowId, values);
      });
    }
    if (unshared) await this.chatbotRepository.hide(accountId, workflowId);
    return { ...(await this.get(accountId, workflowId)), warnings };
  }

  /** Reads the sheet now instead of at its next turn, and sends what it finds for as long as the request may take. */
  async checkNow(accountId: string, workflowId: string) {
    if ((await this.find(accountId, workflowId)).paused) {
      throw badRequest('Resume the sheet before checking it.');
    }
    const deadline = Date.now() + REQUEST_BUDGET_MS;
    const sends = await this.locked(accountId, workflowId, async (workflow) => {
      const error = await this.check(workflow, true);
      if (error) throw badRequest(error);
      return this.sendPending(workflow, deadline);
    });
    return { ...(await this.get(accountId, workflowId)), sends };
  }

  /**
   * Remembers the sheet as it is now and sends nothing, for after a bulk edit
   * that customers should not be messaged about.
   */
  async skipChanges(accountId: string, workflowId: string) {
    await this.find(accountId, workflowId);
    await this.locked(accountId, workflowId, async (workflow) => {
      const error = await this.check(workflow, false);
      if (error) throw badRequest(error);
    });
    return this.get(accountId, workflowId);
  }

  /**
   * The messages it made, the newest first. One that Meta took shows what Meta
   * reported about it since: delivered, read, or failed with Meta's reason.
   */
  async sends(
    accountId: string,
    workflowId: string,
    query: { limit?: unknown; cursor?: unknown },
  ) {
    await this.find(accountId, workflowId);
    const limit = Math.min(Math.max(Number(query?.limit) || 50, 1), 100);
    const cursor = typeof query?.cursor === 'string' ? query.cursor : undefined;
    const page = await this.sendRepository
      .listRecent(workflowId, limit, cursor)
      .catch((error) => {
        if (error instanceof SyntaxError)
          throw badRequest('cursor is invalid.');
        throw error;
      });
    const reported = await this.reportedBy(page.sends);
    return {
      success: true,
      sends: page.sends.map((send) =>
        toPublicSend(send, reported.get(send.message_id ?? '')),
      ),
      nextCursor: page.nextCursor,
    };
  }

  /** Meta's word on the messages it took. The list is still shown when this cannot be read. */
  private async reportedBy(
    sends: SheetWorkflowSend[],
  ): Promise<Map<string, MessageStatus>> {
    const taken = sends.flatMap((send) =>
      send.state === 'sent' && send.message_id ? [send.message_id] : [],
    );
    if (taken.length === 0) return new Map();
    try {
      return await this.messageStatusRepository.getMany(taken);
    } catch (error) {
      console.error('Sheet workflow sends: no delivery status:', error);
      return new Map();
    }
  }

  /**
   * What one row would be sent, without sending it. The row is typed in
   * (`row`), or one of the sheet's own picked by its key (`rowKey`). Every rule
   * is tried as if what it waits for just happened, or only the one given.
   */
  async test(
    accountId: string,
    workflowId: string,
    body: { row?: unknown; rowKey?: unknown; ruleId?: unknown },
  ) {
    const workflow = await this.find(accountId, workflowId);
    const rules = workflow.rules.filter(
      (rule) => body?.ruleId === undefined || rule.id === body.ruleId,
    );
    if (rules.length === 0) {
      throw badRequest(
        workflow.rules.length === 0
          ? 'This sheet has no rules to try.'
          : 'The sheet has no such rule.',
      );
    }
    const row = await this.sampleRow(workflow, body);
    const results = await Promise.all(
      rules.map((rule) => this.tryRule(accountId, rule, row)),
    );

    const match = results.find((result) => result.matches);
    if (match) {
      return { success: true, matched: true, ...match, results };
    }
    const onlyStatus = rules.every(({ trigger }) => trigger.type === 'status');
    const hasRule = rules.some(
      ({ trigger }) =>
        trigger.type === 'status' && hasStatus(trigger.status, row),
    );
    return {
      success: true,
      matched: false,
      reason:
        onlyStatus && !row.status
          ? `The row has nothing in the column ${workflow.status_column}.`
          : onlyStatus && !hasRule
            ? `No rule is set for the status "${row.status}".`
            : (results.find((result) => result.reason)?.reason ??
              'No rule fits this row.'),
      results,
    };
  }

  private async tryRule(
    accountId: string,
    rule: SheetWorkflowRule,
    row: ScannedRow,
  ) {
    const reason = whyNotSent(rule, row);
    const template = await this.whatsappAccountService.getApprovedTemplate(
      accountId,
      rule.template_name,
      rule.language,
    );
    const message = buildMessage(rule, row.values, row.name);
    return {
      ruleId: rule.id,
      matches: reason === null,
      reason,
      status: rule.trigger.type === 'status' ? rule.trigger.status : null,
      to: rule.send_to ?? row.phone,
      templateName: rule.template_name,
      language: rule.language,
      variables: message.values,
      emptyVariables: message.empty,
      problem: message.problem,
      preview: previewBody(
        readWorkflowTemplate(template).bodyText,
        message.values,
      ),
    };
  }

  /**
   * What the AI chatbot has of the sheet: with `phone`, the rows it may tell
   * that customer; without it, the first rows it may tell anyone.
   */
  async chatbotView(
    accountId: string,
    workflowId: string,
    query: { phone?: unknown },
  ) {
    const { chatbot } = await this.find(accountId, workflowId);
    const header = chatbot
      ? await this.chatbotRepository.getHeader(accountId, workflowId)
      : undefined;
    if (!header) return { success: true, shared: false };

    let key: string | null = `${partPrefix(workflowId)}${header.version}#0001`;
    if (header.share_with === 'row_customer') {
      const given = typeof query?.phone === 'string' ? query.phone.trim() : '';
      const phone = given ? normalizePhoneNumber(given) : null;
      if (given && !phone) throw badRequest('phone is not a phone number.');
      key = phone && `${rowPrefix(workflowId)}${phone}`;
    }
    const rows = key
      ? await this.chatbotRepository.getRows(accountId, key)
      : [];
    const limit = header.share_with === 'everyone' ? PREVIEW_ROWS : undefined;
    return {
      success: true,
      shared: true,
      shareWith: header.share_with,
      columns: header.columns,
      rowCount: header.rows,
      checkedAt: header.checked_at,
      rows: rows
        .slice(0, limit)
        .map((values) =>
          Object.fromEntries(
            header.columns.map((column, index) => [
              column,
              values[index] ?? '',
            ]),
          ),
        ),
    };
  }

  /** Its rows and sends are cleared by the scheduled job, as there can be thousands. */
  async remove(accountId: string, workflowId: string) {
    const { chatbot } = await this.find(accountId, workflowId);
    if (chatbot) await this.chatbotRepository.hide(accountId, workflowId);
    await this.workflowRepository.update(accountId, workflowId, {
      deleted_at: new Date().toISOString(),
      paused: true,
    });
    return { success: true };
  }

  /**
   * The scheduled job: reads every sheet whose turn has come and sends what is
   * waiting, until `deadline` (epoch ms). What does not fit waits for the next run.
   */
  async runDue(deadline: number) {
    const summary = {
      due: 0,
      checked: 0,
      unreadable: 0,
      sent: 0,
      sendFailed: 0,
      cleared: 0,
      leftForNextRun: 0,
      errors: 0,
    };
    const due = await this.workflowRepository.scanDue(new Date().toISOString());
    summary.due = due.length;

    for (const workflow of due) {
      if (Date.now() >= deadline) {
        summary.leftForNextRun++;
        continue;
      }
      try {
        if (workflow.deleted_at) {
          if (await this.clear(workflow, deadline)) summary.cleared++;
          continue;
        }
        if (!(await this.accountRepository.getAccount(workflow.account_id))) {
          await this.remove(workflow.account_id, workflow.workflow_id);
          continue;
        }
        const sends = await this.locked(
          workflow.account_id,
          workflow.workflow_id,
          async (fresh) => {
            if (fresh.paused) return null;
            const error = await this.check(fresh, true);
            if (error) summary.unreadable++;
            else summary.checked++;
            return this.sendPending(fresh, deadline);
          },
        ).catch((error) => {
          if (error instanceof WorkflowBusyError) return null;
          throw error;
        });
        if (!sends) {
          summary.leftForNextRun++;
          continue;
        }
        summary.sent += sends.sent;
        summary.sendFailed += sends.failed;
      } catch (error) {
        summary.errors++;
        console.error(
          `Sheet workflow ${workflow.workflow_id} could not be run:`,
          error,
        );
      }
    }
    return summary;
  }

  /**
   * Reads the sheet and remembers what changed. With `start`, each rule that
   * waits for such a change, or for a date that has come, gets its message,
   * saved as pending. Returns why the sheet could not be read, having noted it
   * on the workflow.
   */
  private async check(
    workflow: SheetWorkflow,
    start: boolean,
    alreadyRead?: ReadSheet,
  ): Promise<string | null> {
    let table: ReadSheet;
    try {
      table = alreadyRead ?? (await this.sheetReader.read(workflow.sheet_url));
      const missing = missingColumn(table.columns, workflow);
      if (missing) {
        throw new SheetReadError(
          `The column ${missing} is no longer in the sheet`,
        );
      }
    } catch (error) {
      if (!(error instanceof SheetReadError)) throw error;
      await this.noteFailure(workflow, error.message);
      return error.message;
    }

    const now = new Date();
    const found = await this.checkRows(workflow, table, start, now);
    const chatbot_result = await this.shareWithChatbot(workflow, table, now);
    await this.workflowRepository.update(
      workflow.account_id,
      workflow.workflow_id,
      {
        columns: table.columns,
        last_checked_at: now.toISOString(),
        next_check_at: nextCheckAt(workflow, now, found.nextSendAt),
        dates_done_until: now.toISOString(),
        last_result: found.result,
        last_error: null,
        failed_checks: 0,
        chatbot_result,
      },
    );
    return null;
  }

  private async checkRows(
    workflow: SheetWorkflow,
    table: ReadSheet,
    start: boolean,
    now: Date,
  ): Promise<{ result: CheckResult; nextSendAt: string | null }> {
    const mapping = mappingOf(workflow);
    if (!mapping) {
      return {
        result: resultOf(table, NO_ROWS.skipped, 0, 0, 0),
        nextSendAt: null,
      };
    }
    const watched = watchedColumns(workflow.rules);
    const { rows, skipped } = scanRows(table, mapping);
    const known = await this.rowRepository.getAll(workflow.workflow_id);
    const changes = diffRows(rows, known, watched);

    const sends: SheetWorkflowSend[] = [];
    for (const change of start ? changes : []) {
      for (const rule of workflow.rules) {
        if (
          isTriggeredBy(rule, change, workflow.send_for_new_rows) &&
          !unmetCondition(rule.conditions, change.row.values)
        ) {
          sends.push(
            sendFor(workflow, rule, change.row, String(change.version), now),
          );
        }
      }
    }
    if (start) sends.push(...dateSends(workflow, rows, now));

    // Sends before rows: a run that dies in between finds the same changes again,
    // and a send that already exists under its id is not made twice.
    let queued = 0;
    for (let from = 0; from < sends.length; from += WRITES_AT_ONCE) {
      const created = await Promise.all(
        sends
          .slice(from, from + WRITES_AT_ONCE)
          .map(
            async (send) =>
              (await this.sendRepository.create(send)) &&
              send.state === 'pending',
          ),
      );
      queued += created.filter(Boolean).length;
    }
    await this.rowRepository.putMany(
      workflow.workflow_id,
      changes.map(({ row, version }) => ({
        row_key: row.key,
        status: row.status,
        version,
        marks: marksOf(row, watched),
      })),
      now.toISOString(),
    );

    if (!start) {
      return { result: resultOf(table, skipped, 0, 0, 0), nextSendAt: null };
    }
    const waits = await this.endWaits(workflow, rows, now);
    const added = changes.filter((change) => change.isNew).length;
    const changed = changes.filter((c) => c.isChange && !c.isNew).length;
    return {
      result: resultOf(table, skipped, added, changed, queued + waits.queued),
      nextSendAt: earliest([
        waits.nextSendAt,
        ...sends.map((send) => send.send_at),
      ]),
    };
  }

  /**
   * Messages whose delay is over go out as the row is now, or not at all when
   * the row no longer fits the rule: no "how was it?" for an order that came back.
   */
  private async endWaits(
    workflow: SheetWorkflow,
    rows: ScannedRow[],
    now: Date,
  ): Promise<{ queued: number; nextSendAt: string | null }> {
    const { workflow_id, rules } = workflow;
    const scheduled = await this.sendRepository.listScheduled(workflow_id);
    if (scheduled.length === 0) return { queued: 0, nextSendAt: null };

    const byKey = new Map(rows.map((row) => [row.key, row]));
    // When the same thing happened to a row twice, only the last message still counts.
    const last = new Map(
      scheduled.map((send) => [
        `${send.rule_id}#${send.row_key}`,
        send.send_id,
      ]),
    );
    const due = scheduled.filter(
      (send) => (send.send_at ?? '') <= now.toISOString(),
    );
    let queued = 0;
    for (let from = 0; from < due.length; from += WRITES_AT_ONCE) {
      const ended = await Promise.all(
        due.slice(from, from + WRITES_AT_ONCE).map(async (send) => {
          const rule = rules.find(({ id }) => id === send.rule_id);
          const row = byKey.get(send.row_key);
          const why = !rule
            ? 'The rule was removed'
            : !row
              ? 'The row is no longer in the sheet'
              : last.get(`${send.rule_id}#${send.row_key}`) !== send.send_id
                ? 'A later message took its place'
                : noLongerFits(rule, row);
          const values =
            why || !rule || !row
              ? { state: 'cancelled' as const, error: why }
              : { ...contentFor(rule, row), ready_at: now.toISOString() };
          return (
            (await this.sendRepository.endWait(
              workflow_id,
              send.send_id,
              values,
            )) && values.state === 'pending'
          );
        }),
      );
      queued += ended.filter(Boolean).length;
    }
    return {
      queued,
      nextSendAt: earliest(
        scheduled
          .filter((send) => !due.includes(send))
          .map((send) => send.send_at),
      ),
    };
  }

  /**
   * Remembers what is now in columns no rule watched before, so that only what
   * changes from here on counts. Nothing else is touched: a change that was not
   * noticed yet still is at the next check.
   */
  private async learn(
    workflow: SheetWorkflow,
    table: ReadSheet,
    columns: string[],
    now: Date,
  ) {
    const mapping = mappingOf(workflow);
    if (!mapping || columns.length === 0) return;
    const watched = watchedColumns(workflow.rules);
    const known = await this.rowRepository.getAll(workflow.workflow_id);
    await this.rowRepository.putMany(
      workflow.workflow_id,
      scanRows(table, mapping).rows.flatMap((row) => {
        const before = known.get(row.key);
        if (!before) return [];
        const kept = Object.entries(before.marks ?? {}).filter(([column]) =>
          watched.includes(column),
        );
        return [
          {
            row_key: row.key,
            status: before.status,
            version: before.version,
            marks: {
              ...Object.fromEntries(kept),
              ...Object.fromEntries(
                columns.map((column) => [
                  column,
                  markOf(cellOf(row.values, column)),
                ]),
              ),
            },
          },
        ];
      }),
      now.toISOString(),
    );
  }

  /**
   * Gives the AI chatbot the sheet as it is now, or takes back what it had.
   * When that fails the messages still go out, and the next check tries again.
   */
  private async shareWithChatbot(
    workflow: SheetWorkflow,
    table: ReadSheet,
    now: Date,
  ): Promise<ChatbotResult | null> {
    const { account_id, workflow_id, chatbot, phone_column } = workflow;
    if (!chatbot && !workflow.chatbot_result) return null;
    try {
      if (!chatbot) {
        await this.chatbotRepository.clear(account_id, workflow_id);
        return null;
      }
      // A paused sheet is not kept up to date, so the chatbot must not answer from it.
      if (workflow.paused) return workflow.chatbot_result;
      const sheet = chatbotSheetOf(
        workflow_id,
        workflow.name,
        table,
        chatbot,
        phone_column,
      );
      const gone = chatbot.columns.filter((c) => !table.columns.includes(c));
      if (sheet.header.columns.length === 0) {
        await this.chatbotRepository.hide(account_id, workflow_id);
        return {
          rows: 0,
          left_out: table.rows.length,
          error: 'None of the columns shared with the chatbot is in the sheet',
        };
      }
      await this.chatbotRepository.save(
        account_id,
        workflow_id,
        sheet,
        now.toISOString(),
      );
      return {
        rows: sheet.header.rows,
        left_out: sheet.leftOut,
        error: gone.length
          ? `No longer in the sheet, so the chatbot does not have it: ${gone.join(', ')}`
          : null,
      };
    } catch (error) {
      console.error(
        `Sheet workflow ${workflow_id} could not be shared with the chatbot:`,
        error,
      );
      return {
        rows: workflow.chatbot_result?.rows ?? 0,
        left_out: workflow.chatbot_result?.left_out ?? 0,
        error:
          'The chatbot could not be given the sheet. It is tried again at the next read',
      };
    }
  }

  private async sendPending(
    workflow: SheetWorkflow,
    deadline: number,
  ): Promise<SendSummary> {
    const summary: SendSummary = { sent: 0, failed: 0, waiting: 0 };
    const mayGo = () => Date.now() < deadline && isOpen(workflow, Date.now());
    let stop = false;
    while (!stop && mayGo()) {
      const pending = await this.sendRepository.listPending(
        workflow.workflow_id,
        PENDING_PAGE,
      );
      let handled = 0;
      for (
        let from = 0;
        from < pending.length && !stop;
        from += SENDS_AT_ONCE
      ) {
        if (!mayGo()) break;
        const outcomes = await Promise.all(
          pending
            .slice(from, from + SENDS_AT_ONCE)
            .map((send) => this.sendOne(send)),
        );
        for (const outcome of outcomes) {
          if (outcome === 'sent') summary.sent++;
          if (outcome === 'failed') summary.failed++;
          if (outcome === 'throttled') stop = true;
          if (outcome !== 'taken') handled++;
        }
      }
      // A page that brought nothing new means the index has not caught up yet, or all are taken.
      if (pending.length < PENDING_PAGE || handled === 0) break;
    }
    summary.waiting = (
      await this.sendRepository.listPending(workflow.workflow_id, PENDING_PAGE)
    ).length;
    return summary;
  }

  private async sendOne(
    send: SheetWorkflowSend,
  ): Promise<'sent' | 'failed' | 'throttled' | 'taken'> {
    const { workflow_id, send_id } = send;
    if (!(await this.sendRepository.claim(workflow_id, send_id)))
      return 'taken';

    if (
      Date.now() - Date.parse(send.ready_at ?? send.created_at) >
      STALE_PENDING_MS
    ) {
      await this.sendRepository.markFailed(
        workflow_id,
        send_id,
        'Not sent within 24 hours, so it was dropped',
      );
      return 'failed';
    }
    try {
      const result = await this.whatsappAccountService.sendCheckedTemplate(
        send.account_id,
        {
          to: send.to,
          templateName: send.template_name,
          language: send.language,
          components: send.components,
        },
      );
      await this.sendRepository.markSent(
        workflow_id,
        send_id,
        result.message_id,
        new Date().toISOString(),
      );
      return 'sent';
    } catch (error) {
      const message = (error as Error)?.message || 'Could not be sent';
      const throttled = RATE_LIMIT_CODES.has((error as any)?.details?.code);
      if (throttled && send.attempts + 1 < MAX_SEND_ATTEMPTS) {
        await this.sendRepository.backToPending(workflow_id, send_id, message);
        return 'throttled';
      }
      await this.sendRepository.markFailed(workflow_id, send_id, message);
      return 'failed';
    }
  }

  /** Deletes a removed workflow's rows and sends, then the workflow. False when the time ran out first. */
  private async clear(
    workflow: SheetWorkflow,
    deadline: number,
  ): Promise<boolean> {
    const { account_id, workflow_id } = workflow;
    for (const repository of [this.rowRepository, this.sendRepository]) {
      for (;;) {
        if (Date.now() >= deadline) return false;
        if ((await repository.deleteSome(workflow_id, CLEANUP_PAGE)) === 0)
          break;
      }
    }
    if (workflow.chatbot || workflow.chatbot_result) {
      await this.chatbotRepository.clear(account_id, workflow_id);
    }
    await this.workflowRepository.delete(account_id, workflow_id);
    return true;
  }

  /** Too many failures in a row pause the workflow, so a dead link is not tried forever. */
  private async noteFailure(workflow: SheetWorkflow, reason: string) {
    const now = new Date();
    const failedChecks = (workflow.failed_checks ?? 0) + 1;
    const giveUp = failedChecks >= MAX_FAILED_CHECKS;
    await this.workflowRepository.update(
      workflow.account_id,
      workflow.workflow_id,
      {
        last_checked_at: now.toISOString(),
        next_check_at: nextCheckAt(workflow, now),
        last_error: giveUp
          ? `${reason}. Paused after ${MAX_FAILED_CHECKS} failed checks`
          : reason,
        failed_checks: failedChecks,
        ...(giveUp ? { paused: true } : {}),
      },
    );
    if (giveUp && workflow.chatbot) {
      await this.chatbotRepository.hide(
        workflow.account_id,
        workflow.workflow_id,
      );
    }
  }

  /**
   * Runs `work` while holding the workflow, so the schedule and a "check now"
   * can't read it at once. `work` gets the workflow as it is once held, not as
   * the caller last saw it.
   */
  private async locked<T>(
    accountId: string,
    workflowId: string,
    work: (workflow: SheetWorkflow) => Promise<T>,
  ): Promise<T> {
    const now = new Date();
    const held = await this.workflowRepository.lock(
      accountId,
      workflowId,
      now.toISOString(),
      new Date(now.getTime() + LOCK_MS).toISOString(),
    );
    if (!held) throw new WorkflowBusyError();
    try {
      return await work(await this.find(accountId, workflowId));
    } finally {
      await this.workflowRepository.unlock(accountId, workflowId);
    }
  }

  /** Checks each rule's template with Meta, and that all it leaves open is filled. */
  private completeRules(
    accountId: string,
    drafts: RuleDraft[],
    columns: string[],
  ): Promise<SheetWorkflowRule[]> {
    return Promise.all(
      drafts.map(async (draft) =>
        completeRule(
          draft,
          await this.whatsappAccountService.getApprovedTemplate(
            accountId,
            draft.template_name,
            draft.language,
          ),
          columns,
        ),
      ),
    );
  }

  private async sampleRow(
    workflow: SheetWorkflow,
    body: { row?: unknown; rowKey?: unknown },
  ): Promise<ScannedRow> {
    if (body?.row && typeof body.row === 'object') {
      const values: Row = Object.fromEntries(
        Object.entries(body.row as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      );
      const { name_column, status_column } = workflow;
      return {
        key: '',
        phone: null,
        name: (name_column && cellOf(values, name_column)) || null,
        status: status_column ? cellOf(values, status_column) : '',
        values,
      };
    }
    if (typeof body?.rowKey !== 'string' || !body.rowKey) {
      throw badRequest(
        'Give a row to try: `row`, or `rowKey` for one of the rows of the sheet.',
      );
    }
    const table = await this.read(workflow.sheet_url);
    const mapping = mappingOf(workflow);
    const { rows } = mapping ? scanRows(table, mapping) : NO_ROWS;
    const found = rows.find((row) => row.key === body.rowKey);
    if (!found) throw badRequest(`The sheet has no usable row ${body.rowKey}.`);
    return found;
  }

  private async read(url: string): Promise<ReadSheet> {
    try {
      return await this.sheetReader.read(url);
    } catch (error) {
      if (error instanceof SheetReadError) throw badRequest(error.message);
      throw error;
    }
  }

  private async listLive(accountId: string): Promise<SheetWorkflow[]> {
    return (await this.workflowRepository.listByAccount(accountId))
      .filter((workflow) => !workflow.deleted_at)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  private async find(
    accountId: string,
    workflowId: string,
  ): Promise<SheetWorkflow> {
    const workflow = await this.workflowRepository.get(accountId, workflowId);
    if (!workflow || workflow.deleted_at) {
      throw new NotFoundException('Sheet workflow not found');
    }
    return workflow;
  }
}

const NO_ROWS: { rows: ScannedRow[]; skipped: Skipped } = {
  rows: [],
  skipped: { without_key: 0, repeated_key: 0, without_phone: 0 },
};

/** Null for a sheet without rules: nothing has to tell its rows apart. */
const mappingOf = (workflow: SheetWorkflow): RowMapping | null =>
  workflow.key_column === null
    ? null
    : {
        key_column: workflow.key_column,
        phone_column: workflow.phone_column,
        name_column: workflow.name_column,
        status_column: workflow.status_column,
      };

const isOpen = ({ send_between }: SheetWorkflow, now: number): boolean =>
  !send_between || isBetween(send_between.from, send_between.to, now);

const earliest = (times: (string | null | undefined)[]): string | null =>
  times.filter((time) => !!time).sort()[0] ?? null;

/**
 * When the sheet's next turn is: after its usual time, or sooner when something
 * is due before that, like a date rule, a delay, or the hour messages may go out.
 */
function nextCheckAt(
  workflow: SheetWorkflow,
  from: Date,
  nextSendAt: string | null = null,
): string {
  const now = from.getTime();
  const atTime = (time: string) =>
    new Date(nextTimeOfDay(time, now)).toISOString();
  const { send_between, rules } = workflow;
  return earliest([
    later(from, workflow.check_every_minutes),
    nextSendAt,
    ...rules.map(({ trigger }) =>
      trigger.type === 'date' ? atTime(trigger.at) : null,
    ),
    send_between && !isOpen(workflow, now) ? atTime(send_between.from) : null,
  ])!;
}

/** Why a rule would send nothing for this row even when what it waits for happens; null when it would. */
function whyNotSent(
  { trigger, conditions }: SheetWorkflowRule,
  row: ScannedRow,
): string | null {
  if (trigger.type === 'status' && !hasStatus(trigger.status, row)) {
    return `The status is "${row.status}", not "${trigger.status}"`;
  }
  if ('column' in trigger) {
    const cell = cellOf(row.values, trigger.column);
    if (!cell) return `${trigger.column} is empty`;
    if (trigger.type === 'date' && !parseDate(cell, 'day_first')) {
      return `${trigger.column} has no date that can be read`;
    }
  }
  return unmetCondition(conditions, row.values);
}

/** The messages of the date rules whose moment came since the last check. */
function dateSends(
  workflow: SheetWorkflow,
  rows: ScannedRow[],
  now: Date,
): SheetWorkflowSend[] {
  const until = now.getTime();
  const after = Math.max(
    Date.parse(workflow.dates_done_until ?? now.toISOString()),
    until - LATE_DATE_MS,
  );
  return workflow.rules.flatMap((rule) => {
    const { trigger } = rule;
    if (trigger.type !== 'date') return [];
    const order = dayOrderOf(
      rows.map((row) => cellOf(row.values, trigger.column)),
    );
    return rows.flatMap((row) => {
      const date = parseDate(cellOf(row.values, trigger.column), order);
      const due = date && dueMoment(date, trigger, after, until);
      return due && !unmetCondition(rule.conditions, row.values)
        ? [sendFor(workflow, rule, row, due.day, now)]
        : [];
    });
  });
}

const resultOf = (
  table: ReadSheet,
  skipped: Skipped,
  added: number,
  changed: number,
  queued: number,
): CheckResult => ({
  rows: table.rows.length,
  added,
  changed,
  queued,
  ...skipped,
});

const toPublic = (workflow: SheetWorkflow) => ({
  id: workflow.workflow_id,
  name: workflow.name,
  url: workflow.sheet_url,
  source: workflow.source,
  columns: workflow.columns,
  keyColumn: workflow.key_column,
  phoneColumn: workflow.phone_column,
  nameColumn: workflow.name_column,
  statusColumn: workflow.status_column,
  rules: workflow.rules.map((rule) => ({
    id: rule.id,
    when: toPublicTrigger(rule.trigger),
    status: rule.trigger.type === 'status' ? rule.trigger.status : null,
    conditions: rule.conditions,
    delayMinutes: rule.delay_minutes,
    oncePerRow: rule.once_per_row,
    sendTo: rule.send_to ?? 'customer',
    templateName: rule.template_name,
    language: rule.language,
    variables: Object.fromEntries(
      rule.variables.map(({ name, value }) => [name, value]),
    ),
    header: rule.header?.value ?? null,
    buttons: Object.fromEntries(
      rule.buttons.map(({ index, value }) => [index, value]),
    ),
  })),
  sendForNewRows: workflow.send_for_new_rows,
  sendBetween: workflow.send_between,
  chatbot: workflow.chatbot && {
    shareWith: workflow.chatbot.share_with,
    columns: workflow.chatbot.columns,
    about: workflow.chatbot.about,
    rows: workflow.chatbot_result?.rows ?? 0,
    leftOut: workflow.chatbot_result?.left_out ?? 0,
    error: workflow.chatbot_result?.error ?? null,
  },
  checkEveryMinutes: workflow.check_every_minutes,
  paused: workflow.paused,
  lastCheckedAt: workflow.last_checked_at,
  nextCheckAt: workflow.next_check_at,
  lastResult: workflow.last_result && {
    rows: workflow.last_result.rows,
    added: workflow.last_result.added,
    changed: workflow.last_result.changed,
    queued: workflow.last_result.queued,
    withoutKey: workflow.last_result.without_key,
    repeatedKey: workflow.last_result.repeated_key,
    withoutPhone: workflow.last_result.without_phone,
  },
  lastError: workflow.last_error,
  createdAt: workflow.created_at,
});
