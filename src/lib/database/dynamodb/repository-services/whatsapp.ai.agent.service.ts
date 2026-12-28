import { Injectable } from '@nestjs/common';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  AgentArticle,
  AgentConfig,
  AgentExtras,
} from '../../../../modules/whatsapp/ai-agent/agent-config';
import { writeAll } from '../batch-write';
import { DynamoDBService } from '../dynamodb.service';
import type { OrdersSetting } from '../../../../modules/whatsapp/ai-agent/agent-orders';

/** What this page saves on the agent item; other tools may have saved more (see updateAgent). */
export type StoredAgent = AgentConfig &
  Partial<AgentExtras> & {
    updated_at: string;
    /** Where order status is looked up (the Orders tab). */
    orders?: OrdersSetting;
  };
export type StoredArticle = AgentArticle & {
  article_id: string;
  chars: number;
  updated_at: string;
};

const AGENT = 'agent';
/** Written by whatsapp_agent (core/turns.py), read here. */
const TURNS_TABLE = 'wa_agent_turns';
const articleKey = (article_id: string) => `article#${article_id}`;

/**
 * The AI agent of a WhatsApp number and what it knows. This backend writes it;
 * the `whatsapp_processor` and `whatsapp_agent` Lambdas read all of it for every
 * customer message. The agent item may hold more than this page saves (labels,
 * catalog, guardrails, media, reply rules), so saving it never replaces the item.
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

  /**
   * Saves these fields of the agent and keeps every other field of the item as
   * it is. Creates the item when there is none yet.
   */
  async updateAgent(
    account_id: string,
    agent: Partial<StoredAgent> & { updated_at: string },
  ) {
    const fields = Object.entries(agent).filter(([, v]) => v !== undefined);
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { account_id, item_key: AGENT },
        UpdateExpression: `SET ${fields.map((_, n) => `#f${n} = :v${n}`).join(', ')}`,
        ExpressionAttributeNames: Object.fromEntries(
          fields.map(([key], n) => [`#f${n}`, key]),
        ),
        ExpressionAttributeValues: Object.fromEntries(
          fields.map(([, value], n) => [`:v${n}`, value]),
        ),
      }),
    );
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

  /**
   * The turns whatsapp_agent saved for one chat (table wa_agent_turns, key
   * conversation_id = "<phone_number_id>#<customer>", turn_at = epoch ms), newest
   * first; `before` = turn_at of the last one shown, for the next page.
   */
  async listTurns(
    phone_number_id: string,
    customer_phone: string,
    limit: number,
    before?: number,
  ): Promise<Record<string, unknown>[]> {
    const response = await this.client.send(
      new QueryCommand({
        TableName: TURNS_TABLE,
        KeyConditionExpression:
          before === undefined
            ? 'conversation_id = :c'
            : 'conversation_id = :c AND turn_at < :b',
        ExpressionAttributeValues: {
          ':c': `${phone_number_id}#${customer_phone}`,
          ...(before === undefined ? {} : { ':b': before }),
        },
        ScanIndexForward: false,
        Limit: limit,
      }),
    );
    return (response.Items ?? []) as Record<string, unknown>[];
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
