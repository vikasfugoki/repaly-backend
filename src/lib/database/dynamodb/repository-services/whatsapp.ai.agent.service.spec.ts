import { describe, expect, it, jest } from '@jest/globals';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBService } from '../dynamodb.service';

// Jest does not know the `src/` path the real service imports its settings from.
jest.mock('../dynamodb.service', () => ({
  DynamoDBService: class DynamoDBService {},
}));

import { newAgent } from '../../../../modules/whatsapp/ai-agent/agent-config';
import { WhatsappAiAgentRepositoryService } from './whatsapp.ai.agent.service';

describe('WhatsappAiAgentRepositoryService.updateAgent', () => {
  it('sets only the fields it is given, so the rest of the agent item stays', async () => {
    const sent: unknown[] = [];
    const db = {
      dynamoDBDocumentClient: {
        send: (command: unknown) => Promise.resolve(sent.push(command)),
      },
    } as unknown as DynamoDBService;
    const agents = new WhatsappAiAgentRepositoryService(db);

    await agents.updateAgent('PN', {
      ...newAgent(),
      name: 'Riya',
      updated_at: 'now',
    });

    expect(sent).toHaveLength(1);
    const command = sent[0];
    expect(command).toBeInstanceOf(UpdateCommand); // never a Put, which replaces the item
    const input = (command as UpdateCommand).input;
    expect(input.Key).toEqual({ account_id: 'PN', item_key: 'agent' });
    expect(input.UpdateExpression).toBe(
      'SET #f0 = :v0, #f1 = :v1, #f2 = :v2, #f3 = :v3, #f4 = :v4',
    );
    expect(Object.values(input.ExpressionAttributeNames ?? {})).toEqual([
      'name',
      'instructions',
      'skills',
      'actions',
      'updated_at',
    ]);
    expect(input.ExpressionAttributeValues?.[':v0']).toBe('Riya');
  });
});
