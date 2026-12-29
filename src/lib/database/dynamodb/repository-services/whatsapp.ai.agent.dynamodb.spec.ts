import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from '@aws-sdk/lib-dynamodb';

// Jest does not know the `src/` path the real service imports its settings from.
jest.mock('../dynamodb.service', () => ({
  DynamoDBService: class DynamoDBService {},
}));

import { newAgent } from '../../../../modules/whatsapp/ai-agent/agent-config';
import { WhatsappAiAgentRepositoryService } from './whatsapp.ai.agent.service';
import {
  PAUSED_FOREVER,
  WhatsappConversationRepositoryService,
} from './whatsapp.conversation.service';

/**
 * Against a real DynamoDB. Skipped unless DYNAMODB_LOCAL_URL points at DynamoDB
 * Local with the table of `scripts/aws/whatsapp-ai-agent.sh table` (set up the
 * same way as in whatsapp.sheet.workflow.dynamodb.spec.ts).
 */
const url = process.env.DYNAMODB_LOCAL_URL;

(url ? describe : describe.skip)('AI agent repositories, on DynamoDB', () => {
  let client: DynamoDBDocumentClient;
  let agents: WhatsappAiAgentRepositoryService;
  let conversations: WhatsappConversationRepositoryService;
  const account = () => `account-${randomUUID()}`;

  beforeAll(async () => {
    const raw = new DynamoDBClient({
      region: 'us-west-1',
      endpoint: url,
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    });
    client = DynamoDBDocumentClient.from(raw);
    agents = new WhatsappAiAgentRepositoryService({
      dynamoDBDocumentClient: client,
    } as any);
    conversations = new WhatsappConversationRepositoryService({
      dynamoDBDocumentClient: client,
    } as any);
    await raw
      .send(
        new CreateTableCommand({
          TableName: 'wa_conversations',
          BillingMode: 'PAY_PER_REQUEST',
          AttributeDefinitions: [
            { AttributeName: 'phone_number_id', AttributeType: 'S' },
            { AttributeName: 'customer_phone', AttributeType: 'S' },
          ],
          KeySchema: [
            { AttributeName: 'phone_number_id', KeyType: 'HASH' },
            { AttributeName: 'customer_phone', KeyType: 'RANGE' },
          ],
        }),
      )
      .catch((error: Error) => {
        if (error.name !== 'ResourceInUseException') throw error;
      });
  });

  it('keeps an agent and its articles, and forgets all of it', async () => {
    const [mine, other] = [account(), account()];
    const agent = { ...newAgent(), updated_at: 'now' };
    const article = (article_id: string, text: string) => ({
      article_id,
      title: article_id,
      text,
      chars: text.length,
      updated_at: 'now',
    });
    await expect(agents.getAgent(mine)).resolves.toBeUndefined();
    await agents.updateAgent(mine, agent);
    await agents.updateAgent(other, agent);
    const long = 'नीति '.repeat(4000);
    for (let n = 0; n < 30; n++)
      await agents.putArticle(mine, article(`a${n}`, long));

    await expect(agents.getAgent(mine)).resolves.toMatchObject(agent);
    const listed = await agents.listArticles(mine); // more than one page of 1 MB
    expect(listed).toHaveLength(30);
    expect(listed[0]).not.toHaveProperty('text');
    expect((await agents.getArticle(mine, 'a7'))?.text).toBe(long);

    await expect(agents.deleteArticle(mine, 'a7')).resolves.toBe(true);
    await expect(agents.deleteArticle(mine, 'a7')).resolves.toBe(false);
    await agents.deleteAll(mine);
    await expect(agents.listArticles(mine)).resolves.toEqual([]);
    await expect(agents.getAgent(mine)).resolves.toBeUndefined();
    await expect(agents.getAgent(other)).resolves.toBeDefined();
  });

  it('saving the agent keeps the fields this page does not save', async () => {
    const mine = account();
    await client.send(
      new PutCommand({
        TableName: 'whatsapp_ai_agents',
        Item: {
          account_id: mine,
          item_key: 'agent',
          ...newAgent(),
          labels: [{ name: 'Mood', values: ['Happy'] }],
          catalog: { list: { type: 'url', url: 'https://x/p.csv' } },
          reply_mode: 'allowed',
        },
      }),
    );
    await agents.updateAgent(mine, {
      ...newAgent(),
      name: 'Riya',
      updated_at: 'now',
    });
    await expect(agents.getAgent(mine)).resolves.toMatchObject({
      name: 'Riya',
      labels: [{ name: 'Mood', values: ['Happy'] }],
      catalog: { list: { type: 'url', url: 'https://x/p.csv' } },
      reply_mode: 'allowed',
    });
  });

  it('finds the chats the agent left something in, and resumes one', async () => {
    const phone_number_id = account();
    const row = (customer_phone: string, more: object = {}) =>
      client.send(
        new PutCommand({
          TableName: 'wa_conversations',
          Item: { phone_number_id, customer_phone, ...more },
        }),
      );
    await row('1');
    await row('2', { ai_details: { city: 'Jaipur' } });
    await row('3', {
      ai_handover: { reason: 'r', summary: 's', at: 1 },
      ai_paused_until: 99,
    });
    const phones = async () =>
      (await conversations.listAgentChats(phone_number_id)).map(
        (chat) => chat.customer_phone,
      );
    await expect(phones()).resolves.toEqual(['2', '3']);
    await expect(conversations.resumeAgent(phone_number_id, '3')).resolves.toBe(
      true,
    );
    await expect(phones()).resolves.toEqual(['2']);
    await expect(
      conversations.resumeAgent(phone_number_id, 'nobody'),
    ).resolves.toBe(false);
  });

  it('takes a chat for the team and gives it back', async () => {
    const phone_number_id = account();
    await client.send(
      new PutCommand({
        TableName: 'wa_conversations',
        Item: { phone_number_id, customer_phone: '1' },
      }),
    );
    await expect(
      conversations.takeOverChat(phone_number_id, '1', 'user-7', 100),
    ).resolves.toBe(true);
    const row = async () =>
      (
        await client.send(
          new GetCommand({
            TableName: 'wa_conversations',
            Key: { phone_number_id, customer_phone: '1' },
          }),
        )
      ).Item ?? {};
    expect(await row()).toMatchObject({
      ai_needs_team_at: 100,
      ai_paused_until: PAUSED_FOREVER,
      ai_handover: { taken_by: 'user-7', at: 100 },
    });
    await expect(conversations.resumeAgent(phone_number_id, '1')).resolves.toBe(
      true,
    );
    const after = await row();
    expect(after).not.toHaveProperty('ai_needs_team_at');
    expect(after).not.toHaveProperty('ai_handover');
    await expect(
      conversations.takeOverChat(phone_number_id, 'nobody', 'user-7'),
    ).resolves.toBe(false); // never creates a chat
  });
});
