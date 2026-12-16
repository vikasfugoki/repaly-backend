import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { Injectable } from '@nestjs/common';
import { DynamoDBService } from '../dynamodb.service';

export interface DmAgent {
  id: string;
  name: string;
  created_at: string;
  /** A paused agent keeps its chats but is skipped when new ones are handed out. */
  paused: boolean;
}

/**
 * One row per Instagram account: the human agents DM chats can be assigned to,
 * whether new chats are auto-assigned, and the round-robin counter the
 * handleSendMessageWebSocket Lambda advances on every auto-assignment.
 */
export interface DmAgentsConfig {
  account_id: string;
  agents: DmAgent[];
  auto_assign: boolean;
  rr_counter?: number;
  updated_at?: string;
}

@Injectable()
export class InstagramDmAgentsRepositoryService {
  private readonly tableName = 'instagram_dm_agents_repository';

  constructor(private readonly dynamoDbService: DynamoDBService) {}

  async getConfig(accountId: string): Promise<DmAgentsConfig> {
    const result = await this.dynamoDbService.dynamoDBDocumentClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { account_id: accountId },
        ConsistentRead: true,
      }),
    );
    const item = result.Item ?? {};
    return {
      account_id: accountId,
      // Agents saved before pausing existed have no `paused`.
      agents: ((item.agents as DmAgent[]) ?? []).map((agent) => ({
        ...agent,
        paused: agent.paused === true,
      })),
      auto_assign: item.auto_assign === true,
      rr_counter: item.rr_counter as number | undefined,
      updated_at: item.updated_at as string | undefined,
    };
  }

  async addAgent(accountId: string, agent: DmAgent): Promise<void> {
    await this.dynamoDbService.dynamoDBDocumentClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { account_id: accountId },
        UpdateExpression:
          'SET agents = list_append(if_not_exists(agents, :empty), :agent), updated_at = :now',
        ExpressionAttributeValues: {
          ':empty': [],
          ':agent': [agent],
          ':now': new Date().toISOString(),
        },
      }),
    );
  }

  /**
   * Renames the agent at `index`. The condition makes the write fail instead of
   * renaming someone else if the list changed since it was read.
   */
  async renameAgent(
    accountId: string,
    index: number,
    agentId: string,
    name: string,
  ): Promise<void> {
    await this.dynamoDbService.dynamoDBDocumentClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { account_id: accountId },
        UpdateExpression: `SET agents[${index}].#name = :name, updated_at = :now`,
        ConditionExpression: `agents[${index}].id = :id`,
        ExpressionAttributeNames: { '#name': 'name' },
        ExpressionAttributeValues: {
          ':name': name,
          ':id': agentId,
          ':now': new Date().toISOString(),
        },
      }),
    );
  }

  /** Pauses or resumes the agent at `index`, failing if that slot no longer holds `agentId`. */
  async setAgentPaused(
    accountId: string,
    index: number,
    agentId: string,
    paused: boolean,
  ): Promise<void> {
    await this.dynamoDbService.dynamoDBDocumentClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { account_id: accountId },
        UpdateExpression: `SET agents[${index}].paused = :paused, updated_at = :now`,
        ConditionExpression: `agents[${index}].id = :id`,
        ExpressionAttributeValues: {
          ':paused': paused,
          ':id': agentId,
          ':now': new Date().toISOString(),
        },
      }),
    );
  }

  /** Removes the agent at `index`, failing if that slot no longer holds `agentId`. */
  async removeAgent(
    accountId: string,
    index: number,
    agentId: string,
  ): Promise<void> {
    await this.dynamoDbService.dynamoDBDocumentClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { account_id: accountId },
        UpdateExpression: `REMOVE agents[${index}] SET updated_at = :now`,
        ConditionExpression: `agents[${index}].id = :id`,
        ExpressionAttributeValues: {
          ':id': agentId,
          ':now': new Date().toISOString(),
        },
      }),
    );
  }

  async setAutoAssign(accountId: string, enabled: boolean): Promise<void> {
    await this.dynamoDbService.dynamoDBDocumentClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { account_id: accountId },
        UpdateExpression:
          'SET auto_assign = :enabled, agents = if_not_exists(agents, :empty), updated_at = :now',
        ExpressionAttributeValues: {
          ':enabled': enabled,
          ':empty': [],
          ':now': new Date().toISOString(),
        },
      }),
    );
  }
}
