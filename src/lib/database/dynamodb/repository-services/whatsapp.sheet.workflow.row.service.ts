import { Injectable } from '@nestjs/common';
import { BatchWriteCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { KnownRow } from 'src/modules/whatsapp/sheet-workflows/row-changes';
import { DynamoDBService } from '../dynamodb.service';

const BATCH = 25;
const BATCHES_AT_ONCE = 8;
const RETRIES = 5;

export interface RowState extends KnownRow {
  row_key: string;
}

/**
 * Each row of a followed sheet as it was at the last read, to tell at the next
 * one whether it is new or its status changed. Only the status is kept.
 *   - `workflow_id` (partition key)
 *   - `row_key` (sort key) = the row's value in the key column
 */
@Injectable()
export class WhatsappSheetWorkflowRowRepositoryService {
  private readonly tableName = 'whatsapp_sheet_workflow_rows';
  constructor(private readonly dynamoDbService: DynamoDBService) {}

  private get client() {
    return this.dynamoDbService.dynamoDBDocumentClient;
  }

  async getAll(workflow_id: string): Promise<Map<string, KnownRow>> {
    const rows = new Map<string, KnownRow>();
    let ExclusiveStartKey: Record<string, any> | undefined;
    do {
      const response = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'workflow_id = :workflow_id',
          ExpressionAttributeValues: { ':workflow_id': workflow_id },
          ExclusiveStartKey,
        }),
      );
      for (const item of response.Items ?? []) {
        rows.set(item.row_key, {
          status: item.status_value ?? '',
          version: item.version ?? 1,
        });
      }
      ExclusiveStartKey = response.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return rows;
  }

  async putMany(workflow_id: string, rows: RowState[], changed_at: string) {
    await this.writeAll(
      rows.map(({ row_key, status, version }) => ({
        PutRequest: {
          Item: {
            workflow_id,
            row_key,
            status_value: status,
            version,
            changed_at,
          },
        },
      })),
    );
  }

  /** Deletes up to `limit` rows of a workflow. Returns how many it found, so the caller knows when none are left. */
  async deleteSome(workflow_id: string, limit: number): Promise<number> {
    const response = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'workflow_id = :workflow_id',
        ExpressionAttributeValues: { ':workflow_id': workflow_id },
        ProjectionExpression: 'row_key',
        Limit: limit,
      }),
    );
    const keys = (response.Items ?? []).map((item) => item.row_key as string);
    await this.writeAll(
      keys.map((row_key) => ({
        DeleteRequest: { Key: { workflow_id, row_key } },
      })),
    );
    return keys.length;
  }

  /** Batches of 25, a few at once. What DynamoDB hands back unprocessed is sent again. */
  private async writeAll(requests: Record<string, any>[]) {
    const batches: Record<string, any>[][] = [];
    for (let from = 0; from < requests.length; from += BATCH) {
      batches.push(requests.slice(from, from + BATCH));
    }
    for (let from = 0; from < batches.length; from += BATCHES_AT_ONCE) {
      await Promise.all(
        batches
          .slice(from, from + BATCHES_AT_ONCE)
          .map((batch) => this.writeBatch(batch)),
      );
    }
  }

  private async writeBatch(batch: Record<string, any>[]) {
    let left = batch;
    for (let attempt = 0; left.length > 0; attempt++) {
      if (attempt > RETRIES) {
        throw new Error(
          `DynamoDB did not take ${left.length} rows of ${this.tableName}`,
        );
      }
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
      }
      const response = await this.client.send(
        new BatchWriteCommand({ RequestItems: { [this.tableName]: left } }),
      );
      left = response.UnprocessedItems?.[this.tableName] ?? [];
    }
  }
}
