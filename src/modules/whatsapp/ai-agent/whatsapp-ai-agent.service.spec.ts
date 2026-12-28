import { beforeEach, describe, expect, it, jest } from '@jest/globals';

// Jest does not know the `@database` path alias, and no test here should reach AWS.
jest.mock(
  '@database/dynamodb/repository-services/whatsapp.ai.agent.service',
  () => ({ WhatsappAiAgentRepositoryService: class {} }),
  { virtual: true },
);
jest.mock(
  '@database/dynamodb/repository-services/whatsapp.business.account.service',
  () => ({ WhatsappBusinessAccountRepositoryService: class {} }),
  { virtual: true },
);
jest.mock(
  '@database/dynamodb/repository-services/whatsapp.conversation.service',
  () => ({ WhatsappConversationRepositoryService: class {} }),
  { virtual: true },
);
jest.mock(
  '@database/dynamodb/repository-services/whatsapp.shopify.connection.service',
  () => ({ WhatsappShopifyConnectionRepositoryService: class {} }),
  { virtual: true },
);
const invoke = jest.fn<(command: any) => Promise<any>>();
jest.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class {
    send = (command: any) => invoke(command);
  },
  InvokeCommand: class {
    constructor(readonly input: any) {}
  },
}));

import { newAgent } from './agent-config';
import { WhatsappAiAgentService } from './whatsapp-ai-agent.service';

const ACCOUNT = '1366';
const now = () => Math.floor(Date.now() / 1000);

describe('WhatsappAiAgentService', () => {
  let account: any;
  let agent: any;
  let articles: Map<string, any>;
  let chats: any[];
  let store: any;
  let service: WhatsappAiAgentService;

  beforeEach(() => {
    account = { id: ACCOUNT, access_token: 'secret', ai_reply: undefined };
    agent = undefined;
    articles = new Map();
    chats = [];
    store = undefined;
    invoke.mockReset();
    service = new WhatsappAiAgentService(
      {
        getAgent: async () => agent,
        updateAgent: async (_: string, saved: any) =>
          (agent = { ...agent, ...saved }),
        listArticles: async () =>
          [...articles.values()].map((article) => ({
            ...article,
            text: undefined,
          })),
        getArticle: async (_: string, id: string) => articles.get(id),
        putArticle: async (_: string, article: any) =>
          articles.set(article.article_id, article),
        deleteArticle: async (_: string, id: string) => articles.delete(id),
      } as any,
      {
        listAgentChats: async () => chats,
        resumeAgent: async (_: string, phone: string) => phone === '91',
      } as any,
      {
        getAccount: async () => account,
        setAiReply: async (_: string, saved: any) => {
          account.ai_reply = saved;
          return true;
        },
      } as any,
      { getConnection: async () => store } as any,
      { getEnvVariable: () => 'x' } as any,
    );
  });

  const answer = (payload: object, more: object = {}) =>
    invoke.mockResolvedValue({
      Payload: { transformToString: () => JSON.stringify(payload) },
      ...more,
    });

  it('shows the defaults until something is saved', async () => {
    const shown = await service.get(ACCOUNT);
    expect(shown).toMatchObject({
      enabled: false,
      saved: false,
      agent: newAgent(),
      articles: [],
      has_business_details: false,
      has_store: false,
    });
    expect(JSON.stringify(shown)).not.toContain('secret');
  });

  it('saves the agent without touching whether the AI is on', async () => {
    account.ai_reply = { enabled: true, about: 'Shop', updated_time: 'old' };
    const shown = await service.save(ACCOUNT, {
      agent: { ...newAgent(), name: 'Riya' },
    });
    expect(shown).toMatchObject({ enabled: true, saved: true });
    expect(shown.agent).toMatchObject({ ...newAgent(), name: 'Riya' });
    expect(account.ai_reply.updated_time).toBe('old');
  });

  it('shows the settings the page does not save yet, with the defaults', async () => {
    let shown = await service.get(ACCOUNT);
    expect(shown.agent).toMatchObject({
      reply_mode: 'off',
      allowed_numbers: [],
      media: { photos: true, voice: true, documents: false, video: false },
      guardrails: { stock: true, payment_review: true },
      catalog: null,
    });
    expect(shown.agent.labels.map((g) => g.name)).toEqual([
      'Topic',
      'Stage',
      'Mood',
    ]);
    expect(shown.defaults).toEqual(
      expect.arrayContaining([
        'reply_mode',
        'labels',
        'media',
        'guardrails',
        'catalog',
      ]),
    );

    agent = {
      ...newAgent(),
      updated_at: 'now',
      reply_mode: 'allowed',
      allowed_numbers: ['+91 63887 69332'],
      labels: [{ name: 'Mood', values: ['Happy'] }],
      media: { voice: false },
      catalog: { list: { type: 'url', url: 'https://x/p.csv' } },
    };
    shown = await service.get(ACCOUNT);
    expect(shown.agent).toMatchObject({
      reply_mode: 'allowed',
      allowed_numbers: ['916388769332'],
      labels: [{ name: 'Mood', about: '', values: ['Happy'] }],
      media: { photos: true, voice: false },
      catalog: { list: { type: 'url', url: 'https://x/p.csv' } },
    });
    expect(shown.defaults).toEqual(['guardrails']);
  });

  it('keeps what the page does not save, such as labels and the catalog', async () => {
    agent = {
      ...newAgent(),
      labels: [{ name: 'Mood', values: ['Happy'] }],
      catalog: { list: { type: 'url' } },
      guardrails: { stock: false },
      reply_mode: 'allowed',
    };
    await service.save(ACCOUNT, { agent: { ...newAgent(), name: 'Riya' } });
    expect(agent).toMatchObject({
      name: 'Riya',
      labels: [{ name: 'Mood', values: ['Happy'] }],
      catalog: { list: { type: 'url' } },
      guardrails: { stock: false },
      reply_mode: 'allowed',
    });
  });

  it('turns the AI on and off and keeps the business details', async () => {
    account.ai_reply = { enabled: false, about: 'Shop', updated_time: 'old' };
    await service.save(ACCOUNT, { enabled: true });
    expect(account.ai_reply).toMatchObject({ enabled: true, about: 'Shop' });
    await service.save(ACCOUNT, { enabled: false });
    expect(account.ai_reply).toMatchObject({ enabled: false, about: 'Shop' });
    expect(agent).toBeUndefined();
  });

  it('does not turn on an AI that knows nothing', async () => {
    await expect(service.save(ACCOUNT, { enabled: true })).rejects.toThrow(
      'before turning on',
    );
    await expect(
      service.save(ACCOUNT, { enabled: true, agent: newAgent() }),
    ).rejects.toThrow('before turning on');
    expect(agent).toBeUndefined();

    await service.saveArticle(ACCOUNT, { title: 'Returns', text: '7 days' });
    await service.save(ACCOUNT, { enabled: true });
    expect(account.ai_reply.enabled).toBe(true);
  });

  it('refuses an empty body and a number that is not connected', async () => {
    await expect(service.save(ACCOUNT, {})).rejects.toThrow('Send agent');
    await expect(service.save(ACCOUNT, { enabled: 'yes' })).rejects.toThrow(
      'true or false',
    );
    account = undefined;
    await expect(service.get(ACCOUNT)).rejects.toThrow('not connected');
    await expect(
      service.saveArticle(ACCOUNT, { title: 'x', text: 'y' }),
    ).rejects.toThrow('not connected');
  });

  it('adds, changes and deletes articles', async () => {
    const { article } = await service.saveArticle(ACCOUNT, {
      title: 'Returns',
      text: '7 days',
    });
    expect((await service.get(ACCOUNT)).articles).toEqual([
      {
        id: article.id,
        title: 'Returns',
        chars: 6,
        updated_at: article.updated_at,
      },
    ]);
    // The same title again is fine only for the article itself.
    const again = { title: 'returns', text: '10 days' };
    await expect(service.saveArticle(ACCOUNT, again)).rejects.toThrow(
      'already an article',
    );
    await service.saveArticle(ACCOUNT, again, article.id);
    expect(
      (await service.getArticle(ACCOUNT, article.id)).article,
    ).toMatchObject({ title: 'returns', text: '10 days', chars: 7 });
    await service.deleteArticle(ACCOUNT, article.id);
    for (const gone of [
      service.getArticle(ACCOUNT, article.id),
      service.deleteArticle(ACCOUNT, article.id),
      service.saveArticle(ACCOUNT, again, article.id),
    ]) {
      await expect(gone).rejects.toThrow('No such article');
    }
  });

  it('limits how many articles there are and how long they are together', async () => {
    for (let n = 0; n < 15; n++) {
      articles.set(`${n}`, {
        article_id: `${n}`,
        title: `${n}`,
        chars: 20_000,
      });
    }
    const one = { title: 'More', text: 'x' };
    await expect(service.saveArticle(ACCOUNT, one)).rejects.toThrow('3,00,000');
    await service.saveArticle(ACCOUNT, one, '3'); // replaces a long one
    for (let n = 15; n < 50; n++) {
      articles.set(`${n}`, { article_id: `${n}`, title: `${n}`, chars: 1 });
    }
    await expect(
      service.saveArticle(ACCOUNT, { title: 'New', text: 'x' }),
    ).rejects.toThrow('at most 50');
  });

  it('tries out what is on the screen with the real chatbot', async () => {
    answer({ reply: 'Haan ji', products: [], did: [{ action: 'open_skill' }] });
    const messages = [{ from: 'customer', text: 'Hi' }];
    await expect(
      service.test(ACCOUNT, { messages, agent: { name: 'Riya' } }),
    ).resolves.toEqual({
      success: true,
      reply: 'Haan ji',
      products: [],
      did: [{ action: 'open_skill' }],
    });
    const { FunctionName, Payload } = invoke.mock.calls[0][0].input;
    expect(FunctionName).toBe('whatsapp_processor');
    expect(JSON.parse(Payload)).toEqual({
      source: 'repaly.ai_agent_test',
      account_id: ACCOUNT,
      messages,
      agent: { ...newAgent(), name: 'Riya' },
    });
    expect(agent).toBeUndefined();
  });

  it('says why a test did not work', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const test = () =>
      service.test(ACCOUNT, { messages: [{ from: 'customer', text: 'Hi' }] });
    answer({ error: 'The agent knows nothing' });
    await expect(test()).rejects.toThrow('The agent knows nothing');
    answer({ errorMessage: 'boom' }, { FunctionError: 'Unhandled' });
    await expect(test()).rejects.toThrow('could not answer just now');
    answer({ batchItemFailures: [] });
    await expect(test()).rejects.toThrow('not available yet');
  });

  it('lists the chats waiting for a person first', async () => {
    agent = newAgent();
    agent.actions.save_details.fields = [{ key: 'city', label: 'City' }];
    const hand_over = (at: number) => ({ reason: 'Return', summary: 's', at });
    chats = [
      { customer_phone: '1', ai_details: { city: 'Jaipur', old: 'x' } },
      { customer_phone: '2', ai_handover: hand_over(5), ai_paused_until: 10 },
      {
        customer_phone: '3',
        profile_name: 'Ravi',
        ai_handover: hand_over(now()),
        ai_paused_until: now() + 60,
      },
    ];
    const shown = (await service.listChats(ACCOUNT)).chats;
    expect(shown.map((c) => [c.customer_phone, c.waiting])).toEqual([
      ['3', true],
      ['2', false],
      ['1', false],
    ]);
    expect(shown[0].name).toBe('Ravi');
    expect(shown[2].details).toEqual([
      { key: 'city', label: 'City', value: 'Jaipur' },
      { key: 'old', label: 'old', value: 'x' },
    ]);
  });

  it('gives a chat back to the AI', async () => {
    await expect(service.resume(ACCOUNT, '91')).resolves.toEqual({
      success: true,
    });
    await expect(service.resume(ACCOUNT, '92')).rejects.toThrow('No such chat');
  });
});
