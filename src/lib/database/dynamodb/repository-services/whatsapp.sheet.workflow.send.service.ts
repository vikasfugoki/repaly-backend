import { Injectable } from '@nestjs/common';
import {
  BatchWriteCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { scheduledKey } from '../../../../modules/whatsapp/sheet-workflows/workflow-sends';
import type { SheetWorkflowSend } from 'src/modules/whatsapp/sheet-workflows/workflow.types';
import { DynamoDBService } from '../dynamodb.service';

const BATCH = 25;

const isConditionFailure = (error: unknown): boolean =>
  (error as Error)?.name === 'ConditionalCheckFailedException';

/** Enough of a scheduled send to decide about it. */
export type ScheduledSend = Pick<
  SheetWorkflowSend,
  'send_id' | 'row_key' | 'rule_id' | 'send_at' | 'created_at'
>;

/**
 * The messages a sheet workflow made, one per row and what happened to it (`SheetWorkflowSend`).
 *   - `workflow_id` (partition key), `send_id` (sort key)
 *   - `created_at_index` (local): a workflow's sends by time, for the log
 *   - `pending_index` (global, on `pending_workflow_id` + `created_at`): only the
 *     sends still waiting, as the attribute is removed once one is taken. Those
 *     that wait for a delay are in it under their own key (`scheduledKey`)
 */
@Injectable()
export class WhatsappSheetWorkflowSendRepositoryService {
  private readonly tableName = 'whatsapp_sheet_workflow_sends';
  constructor(private readonly dynamoDbService: DynamoDBService) {}

  private get client() {
    return this.dynamoDbService.dynamoDBDocumentClient;
  }

  /** False when this row and version already has its message: the change was found twice. */
  async create(send: SheetWorkflowSend): Promise<boolean> {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: send,
          ConditionExpression: 'attribute_not_exists(send_id)',
        }),
      );
      return true;
    } catch (error) {
      if (isConditionFailure(error)) return false;
      throw error;
    }
  }

  /** The newest first. `cursor` is what the page before returned. */
  async listRecent(workflow_id: string, limit: number, cursor?: string) {
    const response = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: 'created_at_index',
        KeyConditionExpression: 'workflow_id = :workflow_id',
        ExpressionAttributeValues: { ':workflow_id': workflow_id },
        ScanIndexForward: false,
        Limit: limit,
        ExclusiveStartKey: cursor
          ? JSON.parse(Buffer.from(cursor, 'base64url').toString())
          : undefined,
      }),
    );
    return {
      sends: (response.Items ?? []) as SheetWorkflowSend[],
      nextCursor: response.LastEvaluatedKey
        ? Buffer.from(JSON.stringify(response.LastEvaluatedKey)).toString(
            'base64url',
          )
        : null,
    };
  }

  /** The oldest waiting first. */
  async listPending(
    workflow_id: string,
    limit: number,
  ): Promise<SheetWorkflowSend[]> {
    const response = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: 'pending_index',
        KeyConditionExpression: 'pending_workflow_id = :workflow_id',
        ExpressionAttributeValues: { ':workflow_id': workflow_id },
        Limit: limit,
      }),
    );
    return (response.Items ?? []) as SheetWorkflowSend[];
  }

  /**
   * Takes a waiting send, so that only one run sends it. From here on it is
   * never sent again by itself: a message that may have gone out is not repeated.
   */
  async claim(workflow_id: string, send_id: string): Promise<boolean> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { workflow_id, send_id },
          UpdateExpression:
            'SET #state = :sending, attempts = attempts + :one REMOVE pending_workflow_id',
          ConditionExpression: '#state = :pending',
          ExpressionAttributeNames: { '#state': 'state' },
          ExpressionAttributeValues: {
            ':sending': 'sending',
            ':pending': 'pending',
            ':one': 1,
          },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionFailure(error)) return false;
      throw error;
    }
  }

  async markSent(
    workflow_id: string,
    send_id: string,
    message_id: string | null,
    sent_at: string,
  ) {
    await this.finish(workflow_id, send_id, {
      ':state': 'sent',
      ':message_id': message_id,
      ':sent_at': sent_at,
      ':error': null,
    });
  }

  async markFailed(workflow_id: string, send_id: string, error: string) {
    await this.finish(workflow_id, send_id, {
      ':state': 'failed',
      ':message_id': null,
      ':sent_at': null,
      ':error': error.slice(0, 500),
    });
  }

  /** For a send Meta refused only because too many went out at once: it waits for the next run. */
  async backToPending(workflow_id: string, send_id: string, error: string) {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { workflow_id, send_id },
        UpdateExpression:
          'SET #state = :pending, pending_workflow_id = :workflow_id, #error = :error',
        ConditionExpression: '#state = :sending',
        ExpressionAttributeNames: { '#state': 'state', '#error': 'error' },
        ExpressionAttributeValues: {
          ':pending': 'pending',
          ':sending': 'sending',
          ':workflow_id': workflow_id,
          ':error': error.slice(0, 500),
        },
      }),
    );
  }

  /** All that wait for a delay, the oldest first. */
  async listScheduled(workflow_id: string): Promise<ScheduledSend[]> {
    const scheduled: ScheduledSend[] = [];
    let ExclusiveStartKey: Record<string, any> | undefined;
    do {
      const response = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: 'pending_index',
          KeyConditionExpression: 'pending_workflow_id = :scheduled',
          ExpressionAttributeValues: {
            ':scheduled': scheduledKey(workflow_id),
          },
          ProjectionExpression:
            'send_id, row_key, rule_id, send_at, created_at',
          ExclusiveStartKey,
        }),
      );
      scheduled.push(...((response.Items ?? []) as ScheduledSend[]));
      ExclusiveStartKey = response.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return scheduled;
  }

  /**
   * Ends the wait of a scheduled send: it goes out (`pending`) with what the
   * row says now, or it does not (`failed`, `cancelled`). False when it no
   * longer waited.
   */
  async endWait(
    workflow_id: string,
    send_id: string,
    values: Partial<SheetWorkflowSend> & {
      state: 'pending' | 'failed' | 'cancelled';
    },
  ): Promise<boolean> {
    const entries = Object.entries(values);
    const waits = values.state === 'pending';
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { workflow_id, send_id },
          UpdateExpression:
            `SET ${entries.map((_, index) => `#n${index} = :v${index}`).join(', ')}` +
            (waits
              ? ', pending_workflow_id = :workflow_id'
              : ' REMOVE pending_workflow_id'),
          ConditionExpression: '#state = :scheduled',
          ExpressionAttributeNames: {
            '#state': 'state',
            ...Object.fromEntries(
              entries.map(([name], index) => [`#n${index}`, name]),
            ),
          },
          ExpressionAttributeValues: {
            ':scheduled': 'scheduled',
            ...(waits ? { ':workflow_id': workflow_id } : {}),
            ...Object.fromEntries(
              entries.map(([, value], index) => [`:v${index}`, value]),
            ),
          },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionFailure(error)) return false;
      throw error;
    }
  }

  /** Deletes up to `limit` sends of a workflow. Returns how many it found. */
  async deleteSome(workflow_id: string, limit: number): Promise<number> {
    const response = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'workflow_id = :workflow_id',
        ExpressionAttributeValues: { ':workflow_id': workflow_id },
        ProjectionExpression: 'send_id',
        Limit: limit,
      }),
    );
    const ids = (response.Items ?? []).map((item) => item.send_id as string);
    for (let from = 0; from < ids.length; from += BATCH) {
      let left: Record<string, any>[] = ids
        .slice(from, from + BATCH)
        .map((send_id) => ({
          DeleteRequest: { Key: { workflow_id, send_id } },
        }));
      for (let attempt = 0; left.length > 0 && attempt < 5; attempt++) {
        const written = await this.client.send(
          new BatchWriteCommand({ RequestItems: { [this.tableName]: left } }),
        );
        left = written.UnprocessedItems?.[this.tableName] ?? [];
      }
    }
    return ids.length;
  }

  private async finish(
    workflow_id: string,
    send_id: string,
    values: Record<string, any>,
  ) {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { workflow_id, send_id },
        UpdateExpression:
          'SET #state = :state, message_id = :message_id, sent_at = :sent_at, #error = :error REMOVE pending_workflow_id',
        ExpressionAttributeNames: { '#state': 'state', '#error': 'error' },
        ExpressionAttributeValues: values,
      }),
    );
  }
}
