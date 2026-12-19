import { Injectable } from '@nestjs/common';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  type ChatbotItem,
  type ChatbotSheet,
  type ChatbotSheetHeader,
  partPrefix,
  rowPrefix,
  sheetKey,
} from '../../../../modules/whatsapp/sheet-workflows/chatbot-sheet';
import { writeAll } from '../batch-write';
import { DynamoDBService } from '../dynamodb.service';

/**
 * The sheets the WhatsApp AI chatbot of a number knows (see `ChatbotItem` for
 * the keys). This backend writes them; the `whatsapp_processor` Lambda reads them.
 */
@Injectable()
export class WhatsappChatbotSheetRepositoryService {
  private readonly tableName = 'whatsapp_chatbot_sheets';
  constructor(private readonly dynamoDbService: DynamoDBService) {}

  private get client() {
    return this.dynamoDbService.dynamoDBDocumentClient;
  }

  /**
   * Makes the chatbot's copy of a sheet what `sheet` says. The rows go in
   * first, then the header that points to them, and only then do the old rows
   * go, so the chatbot can read at any moment.
   */
  async save(
    account_id: string,
    workflow_id: string,
    sheet: ChatbotSheet,
    checked_at: string,
  ) {
    const saved = await this.hashes(account_id, workflow_id);
    const changed = sheet.items.filter(
      (item) => saved.get(item.item_key) !== item.hash,
    );
    await writeAll(
      this.client,
      this.tableName,
      changed.map((item) => ({
        PutRequest: { Item: { account_id, ...item } },
      })),
    );

    const header: ChatbotSheetHeader = { ...sheet.header, checked_at };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          account_id,
          item_key: sheetKey(workflow_id),
          workflow_id,
          ...header,
        },
      }),
    );

    const wanted = new Set(sheet.items.map((item) => item.item_key));
    await this.deleteKeys(
      account_id,
      [...saved.keys()].filter((key) => !wanted.has(key)),
    );
  }

  /** From now on the chatbot does not know the sheet. Its rows can be cleared later. */
  async hide(account_id: string, workflow_id: string) {
    await this.client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { account_id, item_key: sheetKey(workflow_id) },
      }),
    );
  }

  /** Deletes all it has of a sheet. */
  async clear(account_id: string, workflow_id: string) {
    await this.hide(account_id, workflow_id);
    const saved = await this.hashes(account_id, workflow_id);
    await this.deleteKeys(account_id, [...saved.keys()]);
  }

  async getHeader(
    account_id: string,
    workflow_id: string,
  ): Promise<ChatbotSheetHeader | undefined> {
    return (await this.get(account_id, sheetKey(workflow_id))) as
      | ChatbotSheetHeader
      | undefined;
  }

  /** One customer's rows, or the first part of those anyone may see. */
  async getRows(account_id: string, item_key: string): Promise<string[][]> {
    const item = (await this.get(account_id, item_key)) as
      | ChatbotItem
      | undefined;
    return item ? (JSON.parse(item.data) as string[][]) : [];
  }

  private async get(account_id: string, item_key: string) {
    const response = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { account_id, item_key },
      }),
    );
    return response.Item;
  }

  /** By key, what is saved of a sheet's rows, without the rows themselves. */
  private async hashes(
    account_id: string,
    workflow_id: string,
  ): Promise<Map<string, string>> {
    const hashes = new Map<string, string>();
    for (const prefix of [rowPrefix(workflow_id), partPrefix(workflow_id)]) {
      let ExclusiveStartKey: Record<string, any> | undefined;
      do {
        const response = await this.client.send(
          new QueryCommand({
            TableName: this.tableName,
            KeyConditionExpression:
              'account_id = :account_id AND begins_with(item_key, :prefix)',
            ExpressionAttributeValues: {
              ':account_id': account_id,
              ':prefix': prefix,
            },
            ProjectionExpression: 'item_key, #hash',
            ExpressionAttributeNames: { '#hash': 'hash' },
            ExclusiveStartKey,
          }),
        );
        for (const item of response.Items ?? []) {
          hashes.set(item.item_key as string, item.hash as string);
        }
        ExclusiveStartKey = response.LastEvaluatedKey;
      } while (ExclusiveStartKey);
    }
    return hashes;
  }

  private async deleteKeys(account_id: string, keys: string[]) {
    await writeAll(
      this.client,
      this.tableName,
      keys.map((item_key) => ({
        DeleteRequest: { Key: { account_id, item_key } },
      })),
    );
  }
}
