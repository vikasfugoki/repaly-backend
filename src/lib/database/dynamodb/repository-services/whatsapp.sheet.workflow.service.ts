import { Injectable } from '@nestjs/common';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { upgradeRule } from '../../../../modules/whatsapp/sheet-workflows/rule-matching';
import type {
  SheetWorkflow,
  StoredSheetWorkflow,
} from 'src/modules/whatsapp/sheet-workflows/workflow.types';
import { DynamoDBService } from '../dynamodb.service';

/** A workflow as it is worked with, whenever it was saved. */
const upgraded = (item: StoredSheetWorkflow): SheetWorkflow => ({
  ...item,
  rules: item.rules.map(upgradeRule),
  send_between: item.send_between ?? null,
  chatbot: item.chatbot ?? null,
  chatbot_result: item.chatbot_result ?? null,
});

/**
 * The sheets WhatsApp numbers follow, one row each (`SheetWorkflow`).
 *   - `account_id` (partition key) = phone_number_id
 *   - `workflow_id` (sort key)
 */
@Injectable()
export class WhatsappSheetWorkflowRepositoryService {
  private readonly tableName = 'whatsapp_sheet_workflows';
  constructor(private readonly dynamoDbService: DynamoDBService) {}

  private get client() {
    return this.dynamoDbService.dynamoDBDocumentClient;
  }

  async put(workflow: SheetWorkflow) {
    await this.client.send(
      new PutCommand({ TableName: this.tableName, Item: workflow }),
    );
  }

  async get(
    account_id: string,
    workflow_id: string,
  ): Promise<SheetWorkflow | undefined> {
    const response = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { account_id, workflow_id },
      }),
    );
    return response.Item && upgraded(response.Item as StoredSheetWorkflow);
  }

  async listByAccount(account_id: string): Promise<SheetWorkflow[]> {
    const workflows: SheetWorkflow[] = [];
    let ExclusiveStartKey: Record<string, any> | undefined;
    do {
      const response = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'account_id = :account_id',
          ExpressionAttributeValues: { ':account_id': account_id },
          ExclusiveStartKey,
        }),
      );
      workflows.push(
        ...((response.Items ?? []) as StoredSheetWorkflow[]).map(upgraded),
      );
      ExclusiveStartKey = response.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return workflows;
  }

  /** Sets the given attributes and removes those given as undefined. Returns the row as it is afterwards. */
  async update(
    account_id: string,
    workflow_id: string,
    values: Partial<SheetWorkflow>,
  ): Promise<SheetWorkflow> {
    const names: Record<string, string> = {};
    const set: string[] = [];
    const remove: string[] = [];
    const expressionValues: Record<string, any> = {};
    Object.entries(values).forEach(([key, value], index) => {
      names[`#n${index}`] = key;
      if (value === undefined) {
        remove.push(`#n${index}`);
      } else {
        set.push(`#n${index} = :v${index}`);
        expressionValues[`:v${index}`] = value;
      }
    });

    const response = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { account_id, workflow_id },
        UpdateExpression: [
          set.length ? `SET ${set.join(', ')}` : '',
          remove.length ? `REMOVE ${remove.join(', ')}` : '',
        ]
          .join(' ')
          .trim(),
        ConditionExpression: 'attribute_exists(workflow_id)',
        ExpressionAttributeNames: names,
        ...(set.length ? { ExpressionAttributeValues: expressionValues } : {}),
        ReturnValues: 'ALL_NEW',
      }),
    );
    return upgraded(response.Attributes as StoredSheetWorkflow);
  }

  /**
   * The workflows the scheduled job has work for: those whose turn to be read
   * has come, and those deleted and waiting to be cleared. The table is small
   * (a few per WhatsApp number), so a scan is fine.
   */
  async scanDue(now: string): Promise<SheetWorkflow[]> {
    const workflows: SheetWorkflow[] = [];
    let ExclusiveStartKey: Record<string, any> | undefined;
    do {
      const response = await this.client.send(
        new ScanCommand({
          TableName: this.tableName,
          FilterExpression:
            'attribute_exists(deleted_at) OR (paused = :no AND next_check_at <= :now)',
          ExpressionAttributeValues: { ':no': false, ':now': now },
          ExclusiveStartKey,
        }),
      );
      workflows.push(
        ...((response.Items ?? []) as StoredSheetWorkflow[]).map(upgraded),
      );
      ExclusiveStartKey = response.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return workflows;
  }

  /** Takes the workflow for one check. False when another check holds it. */
  async lock(
    account_id: string,
    workflow_id: string,
    now: string,
    until: string,
  ): Promise<boolean> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { account_id, workflow_id },
          UpdateExpression: 'SET lock_until = :until',
          ConditionExpression:
            'attribute_exists(workflow_id) AND (attribute_not_exists(lock_until) OR lock_until < :now)',
          ExpressionAttributeValues: { ':until': until, ':now': now },
        }),
      );
      return true;
    } catch (error) {
      if ((error as Error)?.name === 'ConditionalCheckFailedException') {
        return false;
      }
      throw error;
    }
  }

  async unlock(account_id: string, workflow_id: string) {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { account_id, workflow_id },
          UpdateExpression: 'REMOVE lock_until',
          ConditionExpression: 'attribute_exists(workflow_id)',
        }),
      );
    } catch (error) {
      if ((error as Error)?.name !== 'ConditionalCheckFailedException') {
        throw error;
      }
    }
  }

  async delete(account_id: string, workflow_id: string) {
    await this.client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { account_id, workflow_id },
      }),
    );
  }
}
