import { Injectable } from '@nestjs/common';
import { BatchGetCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBService } from '../dynamodb.service';

const BATCH = 100;
const RETRIES = 3;

/** One of Meta's errors on a failed message, as it arrives on the status webhook. */
export interface MetaStatusError {
  code?: number;
  title?: string;
  message?: string;
  error_data?: { details?: string };
}

export interface MessageStatus {
  /** SENT, DELIVERED, READ or FAILED. */
  status: string;
  errors: MetaStatusError[];
}

/**
 * What Meta last reported about a message a number sent. The `whatsapp_processor`
 * Lambda writes it into `wa_messages` from the status webhooks; this backend
 * only reads it.
 *   - `wamid` (partition key) = Meta's id of the message
 */
@Injectable()
export class WhatsappMessageStatusRepositoryService {
  private readonly tableName = 'wa_messages';
  constructor(private readonly dynamoDbService: DynamoDBService) {}

  /** By wamid. A message Meta has not reported on yet is left out. */
  async getMany(wamids: string[]): Promise<Map<string, MessageStatus>> {
    const found = new Map<string, MessageStatus>();
    const ids = [...new Set(wamids)];

    for (let from = 0; from < ids.length; from += BATCH) {
      let keys: Record<string, any>[] = ids
        .slice(from, from + BATCH)
        .map((wamid) => ({ wamid }));
      for (let attempt = 0; keys.length > 0 && attempt < RETRIES; attempt++) {
        const response = await this.dynamoDbService.dynamoDBDocumentClient.send(
          new BatchGetCommand({
            RequestItems: {
              [this.tableName]: {
                Keys: keys,
                ProjectionExpression: 'wamid, #status, status_errors',
                ExpressionAttributeNames: { '#status': 'status' },
              },
            },
          }),
        );
        for (const item of response.Responses?.[this.tableName] ?? []) {
          if (typeof item.status !== 'string') continue;
          found.set(item.wamid as string, {
            status: item.status,
            errors: Array.isArray(item.status_errors)
              ? (item.status_errors as MetaStatusError[])
              : [],
          });
        }
        keys = response.UnprocessedKeys?.[this.tableName]?.Keys ?? [];
      }
    }
    return found;
  }
}
