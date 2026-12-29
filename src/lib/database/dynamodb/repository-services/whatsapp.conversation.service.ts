import { Injectable } from '@nestjs/common';
import { QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBService } from '../dynamodb.service';

/** What the AI agent left on a chat. Times are unix seconds. */
export interface AgentChat {
  customer_phone: string;
  contact_name?: string;
  profile_name?: string;
  last_message_at?: number;
  ai_details?: Record<string, string>;
  ai_handover?: { reason: string; summary: string; at: number };
  ai_paused_until?: number;
  /** Set while the chat waits for the team (index by_needs_team); removed on resume. */
  ai_needs_team_at?: number;
}

/** ai_paused_until for "until someone resumes it" (2100-01-01), as in whatsapp_agent's settings.py. */
export const PAUSED_FOREVER = 4102444800;

/**
 * The inbox rows of a WhatsApp number (`wa_conversations`), written by the
 * `whatsapp_processor` Lambda. Only what its AI agent noted is used here.
 *   - `phone_number_id` (partition key)
 *   - `customer_phone` (sort key)
 */
@Injectable()
export class WhatsappConversationRepositoryService {
  private readonly tableName = 'wa_conversations';
  constructor(private readonly dynamoDbService: DynamoDBService) {}

  private get client() {
    return this.dynamoDbService.dynamoDBDocumentClient;
  }

  /** The chats the agent gave to a person or saved details in. */
  async listAgentChats(phone_number_id: string): Promise<AgentChat[]> {
    const chats: AgentChat[] = [];
    let ExclusiveStartKey: Record<string, any> | undefined;
    do {
      const response = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'phone_number_id = :id',
          FilterExpression:
            'attribute_exists(ai_handover) OR attribute_exists(ai_details)',
          ProjectionExpression:
            'customer_phone, contact_name, profile_name, last_message_at, ai_details, ai_handover, ai_paused_until',
          ExpressionAttributeValues: { ':id': phone_number_id },
          ExclusiveStartKey,
        }),
      );
      chats.push(...((response.Items ?? []) as AgentChat[]));
      ExclusiveStartKey = response.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return chats;
  }

  /** The AI answers in this chat again. Returns false if there is no such chat. */
  async resumeAgent(
    phone_number_id: string,
    customer_phone: string,
  ): Promise<boolean> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { phone_number_id, customer_phone },
          UpdateExpression:
            'REMOVE ai_handover, ai_paused_until, ai_needs_team_at',
          ConditionExpression: 'attribute_exists(customer_phone)',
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

  /**
   * A person takes the chat from the AI: the AI stays quiet in it until someone
   * resumes it, and the chat shows under "Needs team". Returns false if there is
   * no such chat.
   */
  async takeOverChat(
    phone_number_id: string,
    customer_phone: string,
    taken_by: string,
    now = Math.floor(Date.now() / 1000),
  ): Promise<boolean> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { phone_number_id, customer_phone },
          UpdateExpression:
            'SET ai_handover = :h, ai_paused_until = :u, ai_needs_team_at = :now, updated_at = :now',
          ConditionExpression: 'attribute_exists(customer_phone)',
          ExpressionAttributeValues: {
            ':h': {
              reason: 'Taken over by a team member',
              summary: '',
              at: now,
              taken_by,
            },
            ':u': PAUSED_FOREVER,
            ':now': now,
          },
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
}
