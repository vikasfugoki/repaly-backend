import { Injectable } from '@nestjs/common';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { KnownRow } from 'src/modules/whatsapp/sheet-workflows/row-changes';
import { writeAll } from '../batch-write';
import { DynamoDBService } from '../dynamodb.service';

export interface RowState extends KnownRow {
  row_key: string;
}

/**
 * Each row of a followed sheet as it was at the last read, to tell at the next
 * one whether it is new or what a rule looks at changed. Only the status is
 * kept, and a mark of the value of each column a rule watches.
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
          ...(item.marks ? { marks: item.marks } : {}),
        });
      }
      ExclusiveStartKey = response.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return rows;
  }

  async putMany(workflow_id: string, rows: RowState[], changed_at: string) {
    await writeAll(
      this.client,
      this.tableName,
      rows.map(({ row_key, status, version, marks }) => ({
        PutRequest: {
          Item: {
            workflow_id,
            row_key,
            status_value: status,
            version,
            changed_at,
            ...(marks && Object.keys(marks).length > 0 ? { marks } : {}),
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
    await writeAll(
      this.client,
      this.tableName,
      keys.map((row_key) => ({
        DeleteRequest: { Key: { workflow_id, row_key } },
      })),
    );
    return keys.length;
  }
}
