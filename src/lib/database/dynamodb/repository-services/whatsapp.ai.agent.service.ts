import { Injectable } from '@nestjs/common';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  AgentArticle,
  AgentConfig,
} from '../../../../modules/whatsapp/ai-agent/agent-config';
import { writeAll } from '../batch-write';
import { DynamoDBService } from '../dynamodb.service';

export type StoredAgent = AgentConfig & { updated_at: string };
export type StoredArticle = AgentArticle & {
  article_id: string;
  chars: number;
  updated_at: string;
};

const AGENT = 'agent';
const articleKey = (article_id: string) => `article#${article_id}`;

/**
 * The AI agent of a WhatsApp number and what it knows. This backend writes it;
 * the `whatsapp_processor` Lambda reads all of it for every customer message.
 *   - `account_id` (partition key) = phone_number_id
 *   - `item_key` (sort key) = `agent` | `article#<id>`
 */
@Injectable()
export class WhatsappAiAgentRepositoryService {
  private readonly tableName = 'whatsapp_ai_agents';
  constructor(private readonly dynamoDbService: DynamoDBService) {}

  private get client() {
    return this.dynamoDbService.dynamoDBDocumentClient;
  }

  async getAgent(account_id: string): Promise<StoredAgent | undefined> {
    return (await this.get(account_id, AGENT)) as StoredAgent | undefined;
  }

  async putAgent(account_id: string, agent: StoredAgent) {
    await this.put(account_id, AGENT, agent);
  }

  async getArticle(
    account_id: string,
    article_id: string,
  ): Promise<StoredArticle | undefined> {
    return (await this.get(account_id, articleKey(article_id))) as
      | StoredArticle
      | undefined;
  }

  async putArticle(account_id: string, article: StoredArticle) {
    await this.put(account_id, articleKey(article.article_id), article);
  }

  /** Every article, without its text. */
  async listArticles(
    account_id: string,
  ): Promise<Omit<StoredArticle, 'text'>[]> {
    const items = await this.query(
      account_id,
      'article#',
      'article_id, title, chars, updated_at',
    );
    return items as Omit<StoredArticle, 'text'>[];
  }

  /** Returns false if there was no such article. */
  async deleteArticle(
    account_id: string,
    article_id: string,
  ): Promise<boolean> {
    const response = await this.client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { account_id, item_key: articleKey(article_id) },
        ReturnValues: 'ALL_OLD',
      }),
    );
    return response.Attributes !== undefined;
  }

  /** Forgets the agent and all it knows. */
  async deleteAll(account_id: string) {
    const items = await this.query(account_id, '', 'item_key');
    await writeAll(
      this.client,
      this.tableName,
      items.map(({ item_key }) => ({
        DeleteRequest: { Key: { account_id, item_key: item_key as string } },
      })),
    );
  }

  private async get(account_id: string, item_key: string) {
    const response = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { account_id, item_key },
        ConsistentRead: true,
      }),
    );
    return response.Item;
  }

  private async put(account_id: string, item_key: string, item: object) {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { ...item, account_id, item_key },
      }),
    );
  }

  private async query(
    account_id: string,
    prefix: string,
    ProjectionExpression: string,
  ) {
    const items: Record<string, unknown>[] = [];
    let ExclusiveStartKey: Record<string, any> | undefined;
    do {
      const response = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: `account_id = :account_id${
            prefix ? ' AND begins_with(item_key, :prefix)' : ''
          }`,
          ExpressionAttributeValues: {
            ':account_id': account_id,
            ...(prefix && { ':prefix': prefix }),
          },
          ProjectionExpression,
          ConsistentRead: true,
          ExclusiveStartKey,
        }),
      );
      items.push(...(response.Items ?? []));
      ExclusiveStartKey = response.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }
}
