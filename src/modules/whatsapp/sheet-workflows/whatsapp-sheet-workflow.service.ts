import { randomUUID } from 'crypto';
import { Injectable, NotFoundException } from '@nestjs/common';
import { WhatsappBusinessAccountRepositoryService } from '@database/dynamodb/repository-services/whatsapp.business.account.service';
import {
  type MessageStatus,
  type MetaStatusError,
  WhatsappMessageStatusRepositoryService,
} from '@database/dynamodb/repository-services/whatsapp.message.status.service';
import { WhatsappSheetWorkflowRowRepositoryService } from '@database/dynamodb/repository-services/whatsapp.sheet.workflow.row.service';
import { WhatsappSheetWorkflowSendRepositoryService } from '@database/dynamodb/repository-services/whatsapp.sheet.workflow.send.service';
import { WhatsappSheetWorkflowRepositoryService } from '@database/dynamodb/repository-services/whatsapp.sheet.workflow.service';
import { WhatsappAccountService } from '../whatsapp.service';
import { SheetReadError } from './reading/sheet-read.error';
import { ReadSheet, SheetReader } from './reading/sheet-reader.service';
import { cellOf, type Row } from './reading/table';
import {
  diffRows,
  type RowMapping,
  scanRows,
  type Skipped,
} from './row-changes';
import {
  buildMessage,
  findRule,
  foldStatus,
  placeholderProblems,
  previewBody,
  readWorkflowTemplate,
} from './workflow-rules';
import type {
  CheckResult,
  PublicSendState,
  SheetWorkflow,
  SheetWorkflowRule,
  SheetWorkflowSend,
} from './workflow.types';

const MAX_WORKFLOWS = 10;
const MAX_RULES = 20;
const MIN_CHECK_MINUTES = 5;
const MAX_CHECK_MINUTES = 24 * 60;
const DEFAULT_CHECK_MINUTES = 15;
const MAX_FAILED_CHECKS = 20;
const PREVIEW_ROWS = 5;

/** How long one check may hold a workflow. The backend Lambda itself stops after 15 minutes. */
const LOCK_MS = 15 * 60_000;
/** A request through API Gateway is cut off after 29 seconds, so "check now" sends only this long. */
const REQUEST_BUDGET_MS = 15_000;
/** A message that waited this long is about an old status, so it is dropped instead of sent late. */
const STALE_PENDING_MS = 24 * 60 * 60_000;
const SEND_KEPT_DAYS = 90;
const MAX_SEND_ATTEMPTS = 3;
const SENDS_AT_ONCE = 5;
const WRITES_AT_ONCE = 10;
const PENDING_PAGE = 100;
const CLEANUP_PAGE = 500;

/** Meta's codes for "too many messages right now". Such a send waits for the next run. */
const RATE_LIMIT_CODES = new Set([4, 80007, 130429, 131048, 131056]);

export interface RuleInput {
  status?: unknown;
  templateName?: unknown;
  language?: unknown;
  variables?: unknown;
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
  checkEveryMinutes?: unknown;
  paused?: unknown;
}

export interface SendSummary {
  sent: number;
  failed: number;
  /** Still waiting when the time ran out. Counted up to 100. */
  waiting: number;
}

function badRequest(message: string) {
  return Object.assign(new Error(message), { code: 'BAD_REQUEST' });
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
 * Order updates from a sheet. A seller gives the public link of a spreadsheet
 * (Google Sheets, .xlsx or .csv) and says which template goes out for which
 * value of its status column. A schedule on AWS calls `runDue` every few
 * minutes: each due sheet is read again, and a row that is new, or whose status
 * changed, gets the template of its status.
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
    const mapping: RowMapping = {
      key_column: text(body?.keyColumn, 'keyColumn', 60),
      phone_column: text(body?.phoneColumn, 'phoneColumn', 60),
      name_column: optionalText(body?.nameColumn, 'nameColumn', 60),
      status_column: text(body?.statusColumn, 'statusColumn', 60),
    };
    const checkEveryMinutes = minutes(body?.checkEveryMinutes);
    const sendForNewRows = flag(body?.sendForNewRows, 'sendForNewRows', true);

    const existing = await this.listLive(accountId);
    if (existing.length >= MAX_WORKFLOWS) {
      throw badRequest(`A number can follow at most ${MAX_WORKFLOWS} sheets.`);
    }
    if (existing.some((workflow) => workflow.name === name)) {
      throw badRequest('This number already follows a sheet with that name.');
    }

    const table = await this.read(url);
    requireColumns(table.columns, mapping);
    const rules = await this.readRules(accountId, body?.rules, table.columns);

    const now = new Date();
    const workflow: SheetWorkflow = {
      account_id: accountId,
      workflow_id: randomUUID(),
      name,
      sheet_url: url,
      source: table.source,
      columns: table.columns,
      ...mapping,
      rules,
      send_for_new_rows: sendForNewRows,
      check_every_minutes: checkEveryMinutes,
      paused: false,
      next_check_at: later(now, checkEveryMinutes),
      last_checked_at: now.toISOString(),
      last_result: null,
      last_error: null,
      failed_checks: 0,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };

    // Rows first: if this fails midway, no workflow exists that would take them all for new.
    const { rows, skipped } = scanRows(table, mapping);
    await this.rowRepository.putMany(
      workflow.workflow_id,
      rows.map((row) => ({ row_key: row.key, status: row.status, version: 1 })),
      workflow.created_at,
    );
    workflow.last_result = resultOf(table, skipped, 0, 0, 0);
    await this.workflowRepository.put(workflow);

    return { success: true, workflow: toPublic(workflow) };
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
    if (body?.phoneColumn !== undefined) {
      values.phone_column = text(body.phoneColumn, 'phoneColumn', 60);
    }
    if (body?.nameColumn !== undefined) {
      values.name_column = optionalText(body.nameColumn, 'nameColumn', 60);
    }
    if (body?.statusColumn !== undefined) {
      values.status_column = text(body.statusColumn, 'statusColumn', 60);
    }
    if (body?.sendForNewRows !== undefined) {
      values.send_for_new_rows = flag(body.sendForNewRows, 'sendForNewRows');
    }
    if (body?.checkEveryMinutes !== undefined) {
      values.check_every_minutes = minutes(body.checkEveryMinutes);
    }
    if (body?.paused !== undefined) values.paused = flag(body.paused, 'paused');

    requireColumns(workflow.columns, { ...mappingOf(workflow), ...values });
    if (body?.rules !== undefined) {
      values.rules = await this.readRules(
        accountId,
        body.rules,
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
    if (values.paused === false && workflow.paused) {
      Object.assign(values, {
        next_check_at: now.toISOString(),
        last_error: null,
        failed_checks: 0,
      });
    } else if (values.check_every_minutes) {
      values.next_check_at = later(
        new Date(workflow.last_checked_at ?? now),
        values.check_every_minutes,
      );
    }
    values.updated_at = now.toISOString();

    if (
      !values.status_column ||
      values.status_column === workflow.status_column
    ) {
      const updated = await this.workflowRepository.update(
        accountId,
        workflowId,
        values,
      );
      return { success: true, workflow: toPublic(updated) };
    }

    // The remembered statuses are those of the old column, so with the new one every
    // row would look changed. They are read again first, and nothing is sent for them.
    await this.locked(accountId, workflowId, async (fresh) => {
      const error = await this.check({ ...fresh, ...values }, false);
      if (error) throw badRequest(error);
      await this.workflowRepository.update(accountId, workflowId, values);
    });
    return this.get(accountId, workflowId);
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
   * (`row`), or one of the sheet's own picked by its key (`rowKey`).
   */
  async test(
    accountId: string,
    workflowId: string,
    body: { row?: unknown; rowKey?: unknown },
  ) {
    const workflow = await this.find(accountId, workflowId);
    const { values, name, phone } = await this.sampleRow(workflow, body);

    const status = cellOf(values, workflow.status_column);
    const rule = findRule(workflow.rules, status);
    if (!rule) {
      return {
        success: true,
        matched: false,
        reason: status
          ? `No rule is set for the status "${status}".`
          : `The row has nothing in the column ${workflow.status_column}.`,
      };
    }
    const template = await this.whatsappAccountService.getApprovedTemplate(
      accountId,
      rule.template_name,
      rule.language,
    );
    const message = buildMessage(rule, values, name);
    return {
      success: true,
      matched: true,
      status: rule.status,
      to: phone,
      templateName: rule.template_name,
      language: rule.language,
      variables: message.values,
      emptyVariables: message.empty,
      preview: previewBody(
        readWorkflowTemplate(template).bodyText,
        message.values,
      ),
    };
  }

  /** Its rows and sends are cleared by the scheduled job, as there can be thousands. */
  async remove(accountId: string, workflowId: string) {
    await this.find(accountId, workflowId);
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
   * Reads the sheet and remembers what changed. With `start`, each row that is
   * new or has a new status gets the message of its status, saved as pending.
   * Returns why the sheet could not be read, having noted it on the workflow.
   */
  private async check(
    workflow: SheetWorkflow,
    start: boolean,
  ): Promise<string | null> {
    let table: ReadSheet;
    try {
      table = await this.sheetReader.read(workflow.sheet_url);
      const missing = missingColumn(table.columns, mappingOf(workflow));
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
    const { rows, skipped } = scanRows(table, mappingOf(workflow));
    const known = await this.rowRepository.getAll(workflow.workflow_id);
    const changes = diffRows(rows, known);

    const sends: SheetWorkflowSend[] = [];
    for (const change of start ? changes : []) {
      if (change.isNew && !workflow.send_for_new_rows) continue;
      const rule = findRule(workflow.rules, change.row.status);
      if (rule) sends.push(sendFor(workflow, rule, change, now));
    }

    // Sends before rows: a run that dies in between finds the same changes again,
    // and a send that already exists under its row and version is not made twice.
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
      })),
      now.toISOString(),
    );

    const added = changes.filter((change) => change.isNew).length;
    await this.workflowRepository.update(
      workflow.account_id,
      workflow.workflow_id,
      {
        columns: table.columns,
        last_checked_at: now.toISOString(),
        next_check_at: later(now, workflow.check_every_minutes),
        last_result: start
          ? resultOf(table, skipped, added, changes.length - added, queued)
          : resultOf(table, skipped, 0, 0, 0),
        last_error: null,
        failed_checks: 0,
      },
    );
    return null;
  }

  private async sendPending(
    workflow: SheetWorkflow,
    deadline: number,
  ): Promise<SendSummary> {
    const summary: SendSummary = { sent: 0, failed: 0, waiting: 0 };
    let stop = false;
    while (!stop && Date.now() < deadline) {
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
        if (Date.now() >= deadline) break;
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

    if (Date.now() - Date.parse(send.created_at) > STALE_PENDING_MS) {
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
        next_check_at: later(now, workflow.check_every_minutes),
        last_error: giveUp
          ? `${reason}. Paused after ${MAX_FAILED_CHECKS} failed checks`
          : reason,
        failed_checks: failedChecks,
        ...(giveUp ? { paused: true } : {}),
      },
    );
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

  /** Checks each rule's template with Meta, and that every variable of it is filled from a column the sheet has. */
  private async readRules(
    accountId: string,
    input: unknown,
    columns: string[],
  ): Promise<SheetWorkflowRule[]> {
    if (!Array.isArray(input) || input.length === 0) {
      throw badRequest(
        'Add at least one rule: a status and the template to send for it.',
      );
    }
    if (input.length > MAX_RULES) {
      throw badRequest(`A sheet can have at most ${MAX_RULES} rules.`);
    }
    const statuses = new Set<string>();
    const rules = (input as RuleInput[]).map((rule, index) => {
      const label = `rules[${index}]`;
      const status = text(rule?.status, `${label}.status`, 100);
      if (statuses.has(foldStatus(status))) {
        throw badRequest(`Two rules are for the status "${status}".`);
      }
      statuses.add(foldStatus(status));
      return {
        status,
        templateName: text(rule?.templateName, `${label}.templateName`, 512),
        language: text(rule?.language, `${label}.language`, 20),
        variables:
          rule?.variables && typeof rule.variables === 'object'
            ? (rule.variables as Record<string, unknown>)
            : {},
      };
    });

    return Promise.all(
      rules.map(async (rule): Promise<SheetWorkflowRule> => {
        const template = await this.whatsappAccountService.getApprovedTemplate(
          accountId,
          rule.templateName,
          rule.language,
        );
        const read = readWorkflowTemplate(template);
        if (read.hasPhotoHeader) {
          throw badRequest(
            `The template "${rule.templateName}" has a photo header, which a sheet workflow cannot send yet.`,
          );
        }
        const variables = read.variableNames.map((name) => {
          const value = rule.variables[name];
          if (typeof value !== 'string' || !value.trim()) {
            throw badRequest(
              `Rule "${rule.status}": say what fills {{${name}}} of the template "${rule.templateName}".`,
            );
          }
          const [problem] = placeholderProblems(value, columns);
          if (problem) throw badRequest(`Rule "${rule.status}": ${problem}.`);
          return { name, value: value.trim().slice(0, 300) };
        });
        return {
          status: rule.status,
          template_name: rule.templateName,
          language: rule.language,
          variables,
          named: read.named,
          header_media_id: null,
        };
      }),
    );
  }

  private async sampleRow(
    workflow: SheetWorkflow,
    body: { row?: unknown; rowKey?: unknown },
  ): Promise<{ values: Row; name: string | null; phone: string | null }> {
    if (body?.row && typeof body.row === 'object') {
      const values: Row = Object.fromEntries(
        Object.entries(body.row as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      );
      return { values, name: nameIn(workflow, values), phone: null };
    }
    if (typeof body?.rowKey !== 'string' || !body.rowKey) {
      throw badRequest(
        'Give a row to try: `row`, or `rowKey` for one of the rows of the sheet.',
      );
    }
    const table = await this.read(workflow.sheet_url);
    const { rows } = scanRows(table, mappingOf(workflow));
    const found = rows.find((row) => row.key === body.rowKey);
    if (!found) throw badRequest(`The sheet has no usable row ${body.rowKey}.`);
    return { values: found.values, name: found.name, phone: found.phone };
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

function text(value: unknown, label: string, max: number): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) throw badRequest(`${label} is required.`);
  if (trimmed.length > max) {
    throw badRequest(`${label} can be at most ${max} characters.`);
  }
  return trimmed;
}

function optionalText(
  value: unknown,
  label: string,
  max: number,
): string | null {
  return value === null || value === undefined || value === ''
    ? null
    : text(value, label, max);
}

function flag(value: unknown, label: string, whenMissing?: boolean): boolean {
  if (value === undefined && whenMissing !== undefined) return whenMissing;
  if (typeof value !== 'boolean')
    throw badRequest(`${label} must be true or false.`);
  return value;
}

function minutes(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_CHECK_MINUTES;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_CHECK_MINUTES ||
    value > MAX_CHECK_MINUTES
  ) {
    throw badRequest(
      `checkEveryMinutes must be a whole number from ${MIN_CHECK_MINUTES} to ${MAX_CHECK_MINUTES}.`,
    );
  }
  return value;
}

const mappingOf = (workflow: SheetWorkflow): RowMapping => ({
  key_column: workflow.key_column,
  phone_column: workflow.phone_column,
  name_column: workflow.name_column,
  status_column: workflow.status_column,
});

/** The first of the chosen columns the sheet does not have. */
const missingColumn = (columns: string[], mapping: RowMapping): string | null =>
  [
    mapping.key_column,
    mapping.phone_column,
    mapping.status_column,
    mapping.name_column,
  ].find((column) => column !== null && !columns.includes(column)) ?? null;

function requireColumns(columns: string[], mapping: RowMapping) {
  const missing = missingColumn(columns, mapping);
  if (missing) throw badRequest(`The sheet has no column ${missing}.`);
}

const nameIn = (workflow: SheetWorkflow, values: Row): string | null =>
  (workflow.name_column && cellOf(values, workflow.name_column)) || null;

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

/**
 * The message for one changed row. A variable that comes out empty would be
 * refused by Meta, so such a send is saved as failed, with the reason, and
 * never tried.
 */
function sendFor(
  workflow: SheetWorkflow,
  rule: SheetWorkflowRule,
  change: ReturnType<typeof diffRows>[number],
  now: Date,
): SheetWorkflowSend {
  const { row, version } = change;
  const message = buildMessage(rule, row.values, row.name);
  const ready = message.empty.length === 0;
  return {
    workflow_id: workflow.workflow_id,
    send_id: `${row.key}#${version}`,
    account_id: workflow.account_id,
    row_key: row.key,
    to: row.phone,
    contact_name: row.name,
    status_value: row.status,
    template_name: rule.template_name,
    language: rule.language,
    components: message.components,
    state: ready ? 'pending' : 'failed',
    error: ready
      ? null
      : `The row has nothing to fill ${message.empty.map((name) => `{{${name}}}`).join(', ')} with`,
    message_id: null,
    attempts: 0,
    created_at: now.toISOString(),
    sent_at: null,
    ...(ready ? { pending_workflow_id: workflow.workflow_id } : {}),
    expires_at:
      Math.floor(now.getTime() / 1000) + SEND_KEPT_DAYS * 24 * 60 * 60,
  };
}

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
    status: rule.status,
    templateName: rule.template_name,
    language: rule.language,
    variables: Object.fromEntries(
      rule.variables.map(({ name, value }) => [name, value]),
    ),
  })),
  sendForNewRows: workflow.send_for_new_rows,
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

const toPublicSend = (send: SheetWorkflowSend, reported?: MessageStatus) => {
  const state: PublicSendState =
    (reported && REPORTED_STATES[reported.status.toUpperCase()]) ?? send.state;
  return {
    id: send.send_id,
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
    sentAt: send.sent_at,
  };
};
