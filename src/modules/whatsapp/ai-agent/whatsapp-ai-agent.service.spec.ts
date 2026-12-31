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

const s3Put = jest.fn<(command: any) => Promise<any>>();
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send = (command: any) => s3Put(command);
  },
  PutObjectCommand: class {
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
  let turns: any[];
  let turnQueries: any[];
  let takenBy: string[];
  let service: WhatsappAiAgentService;

  beforeEach(() => {
    account = { id: ACCOUNT, access_token: 'secret', ai_reply: undefined };
    agent = undefined;
    articles = new Map();
    chats = [];
    store = undefined;
    turns = [];
    turnQueries = [];
    takenBy = [];
    invoke.mockReset();
    s3Put.mockReset();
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
        listTurns: async (...args: any[]) => {
          turnQueries.push(args);
          const [, , limit, before] = args;
          return turns
            .filter((t) => before === undefined || t.turn_at < before)
            .slice(0, limit);
        },
      } as any,
      {
        listAgentChats: async () => chats,
        resumeAgent: async (_: string, phone: string) => phone === '91',
        takeOverChat: async (_: string, phone: string, by: string) => {
          takenBy.push(by);
          return phone === '91';
        },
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

  it('saves who gets replies, labels, guardrails and media when they are sent', async () => {
    agent = { ...newAgent(), catalog: { list: { type: 'url' } } };
    await service.save(ACCOUNT, {
      agent: {
        ...newAgent(),
        reply_mode: 'allowed',
        allowed_numbers: ['+91 63887 69332'],
        guardrails: { stock: false },
        catalog: { list: { type: 'upload' } },
      },
    });
    expect(agent).toMatchObject({
      reply_mode: 'allowed',
      allowed_numbers: ['916388769332'],
      guardrails: { stock: false, discounts: true },
      catalog: { list: { type: 'url' } }, // not from this API
    });
    expect(agent).not.toHaveProperty('labels');
  });

  it('turns replies on for every customer only when asked twice', async () => {
    agent = { ...newAgent(), reply_mode: 'allowed' };
    const everyone = { agent: { ...newAgent(), reply_mode: 'everyone' } };
    await expect(service.save(ACCOUNT, everyone)).rejects.toThrow(
      'confirm_everyone',
    );
    expect(agent.reply_mode).toBe('allowed');
    await service.save(ACCOUNT, { ...everyone, confirm_everyone: true });
    expect(agent.reply_mode).toBe('everyone');
    await service.save(ACCOUNT, everyone); // already everyone: saving again is fine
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

  it('tries out what is on the screen with the real agent', async () => {
    const steps = [{ step: 'Understood', text: 'price' }];
    const cards = [{ code: 'S1', name: 'Red silk' }];
    answer({
      reply: 'Haan ji',
      kind: 'carousel',
      cards,
      products: ['Red silk, code S1'],
      did: [{ action: 'open_skill' }],
      steps,
      hand_over: { needed: false, reason: '' },
      would_reply: { ok: true, reason: '', checks: [] },
      labels: { Topic: 'Price' },
      guardrails: { status: 'pass', problems: [] },
      mode: 'blank',
    });
    const messages = [{ from: 'customer', text: 'Hi' }];
    await expect(
      service.test(ACCOUNT, { messages, agent: { name: 'Riya' } }),
    ).resolves.toEqual({
      success: true,
      reply: 'Haan ji',
      kind: 'carousel',
      cards,
      products: ['Red silk, code S1'],
      orders: [],
      did: [{ action: 'open_skill' }],
      steps,
      hand_over: { needed: false, reason: '' },
      would_reply: { ok: true, reason: '', checks: [] },
      labels: { Topic: 'Price' },
      guardrails: { status: 'pass', problems: [] },
      mode: 'blank',
    });
    const { FunctionName, Payload } = invoke.mock.calls[0][0].input;
    expect(FunctionName).toBe('whatsapp_agent');
    expect(JSON.parse(Payload)).toEqual({
      source: 'agent_test',
      account_id: ACCOUNT,
      messages,
      agent: { ...newAgent(), name: 'Riya' },
    });
    expect(agent).toBeUndefined();
  });

  it('tests in a customer’s real chat: the next message, or the last one again', async () => {
    answer({ reply: 'Ok' });
    await expect(
      service.test(ACCOUNT, {
        customer_phone: '+91 63887 69332',
        mode: 'replay',
      }),
    ).resolves.toMatchObject({
      reply: 'Ok',
      kind: 'text',
      cards: [],
      steps: [],
      hand_over: { needed: false },
      would_reply: { ok: true },
      mode: 'replay',
    });
    expect(JSON.parse(invoke.mock.calls[0][0].input.Payload)).toEqual({
      source: 'agent_test',
      account_id: ACCOUNT,
      customer_phone: '916388769332',
      mode: 'replay',
      messages: [],
    });
    const messages = [{ from: 'customer', text: 'COD?' }];
    await service.test(ACCOUNT, { customer_phone: '916388769332', messages });
    expect(JSON.parse(invoke.mock.calls[1][0].input.Payload)).toMatchObject({
      customer_phone: '916388769332',
      mode: 'next',
      messages,
    });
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

  const payloads = () =>
    invoke.mock.calls.map(([command]) => JSON.parse(command.input.Payload));

  it('saves the product source and shows whether it works', async () => {
    agent = { ...newAgent(), labels: [] };
    answer({ setup: { list: 'url' }, list: { ok: true, products: 737 } });
    const shown = await service.saveCatalog(ACCOUNT, {
      catalog: { list: { type: 'url', url: 'https://x/p.csv' } },
    });
    expect(shown).toMatchObject({ success: true, list: { products: 737 } });
    expect(agent.catalog).toEqual({
      list: { type: 'url', url: 'https://x/p.csv', refresh_minutes: 30 },
      live: { type: 'none' },
    });
    expect(agent.labels).toEqual([]); // the rest stays
    expect(payloads()[0]).toEqual({
      source: 'catalog',
      action: 'status',
      account_id: ACCOUNT,
    });
    await expect(
      service.saveCatalog(ACCOUNT, { catalog: { list: { type: 'ftp' } } }),
    ).rejects.toThrow('url, upload or none');
  });

  it('checks a product source on the screen and tries codes and words', async () => {
    answer({ list: [{ code: 'AA1' }], live: [], errors: [] });
    await service.catalogStatus(ACCOUNT, {
      catalog: { list: { type: 'upload' } },
    });
    await expect(
      service.tryCatalog(ACCOUNT, { words: ' red silk ', price_max: '3000' }),
    ).resolves.toMatchObject({ success: true, list: [{ code: 'AA1' }] });
    expect(payloads()).toEqual([
      {
        source: 'catalog',
        action: 'status',
        account_id: ACCOUNT,
        catalog: { list: { type: 'upload' }, live: { type: 'none' } },
      },
      {
        source: 'catalog',
        action: 'try',
        account_id: ACCOUNT,
        code: '',
        words: 'red silk',
        price_min: 0,
        price_max: 3000,
      },
    ]);
    await expect(service.tryCatalog(ACCOUNT, {})).rejects.toThrow(
      'code or some words',
    );
    await expect(
      service.tryCatalog(ACCOUNT, { code: 'AA1', price_min: -5 }),
    ).rejects.toThrow('must be a price');
    answer({ error: 'No product source is set up.' });
    await expect(service.tryCatalog(ACCOUNT, { code: 'AA1' })).rejects.toThrow(
      'No product source',
    );
  });

  it('keeps an uploaded product file, shows it, then imports it', async () => {
    answer({ ok: true, products: 2, saved: false, columns: { code: 'SKU' } });
    const file = {
      originalname: 'Sarees.CSV',
      size: 20,
      buffer: Buffer.from('SKU,Name\nAA1,Red'),
    };
    const preview = await service.uploadProducts(ACCOUNT, file, {
      columns: '{"name": "Name"}',
    });
    expect(preview).toMatchObject({ success: true, products: 2, saved: false });
    const uploadId = preview.upload_id;
    expect(uploadId).toMatch(/^[0-9a-f-]{36}\.csv$/);
    expect(s3Put.mock.calls[0][0].input).toMatchObject({
      Bucket: 'wa-agent-media-225989378089',
      Key: `catalog/${ACCOUNT}/uploads/${uploadId}`,
      ServerSideEncryption: 'AES256',
    });
    expect(payloads()[0]).toEqual({
      source: 'catalog',
      action: 'import',
      account_id: ACCOUNT,
      key: `catalog/${ACCOUNT}/uploads/${uploadId}`,
      file_name: 'Sarees.CSV',
      columns: { name: 'Name' },
      save: false,
    });

    agent = {
      ...newAgent(),
      catalog: {
        list: { type: 'url', url: 'https://x/p.csv' },
        live: {
          type: 'byrappa_api',
          base_url: 'https://shop.in/api',
          store_url: 'https://shop.in/',
        },
      },
    };
    answer({ ok: true, products: 2, saved: true });
    await service.importProducts(ACCOUNT, { upload_id: uploadId });
    expect(payloads()[1]).toMatchObject({ save: true });
    expect(agent.catalog.list.type).toBe('url'); // not switched unless asked
    await service.importProducts(ACCOUNT, {
      upload_id: uploadId,
      use_it: true,
    });
    expect(agent.catalog).toEqual({
      list: { type: 'upload' },
      live: {
        type: 'byrappa_api',
        base_url: 'https://shop.in/api',
        store_url: 'https://shop.in/',
      },
    });
  });

  it('saves the order source, hides its key and tests with it', async () => {
    const api = {
      source: {
        type: 'api',
        url: 'https://shop.in/api/orders',
        params: [
          { name: 'id', value: '{order}', in: 'query' },
          { name: 'x-api-key', value: 'KEY-1', in: 'header', secret: true },
        ],
      },
    };
    answer({ type: 'api', ok: true });
    const saved = await service.saveOrders(ACCOUNT, { orders: api });
    expect(agent.orders.source.params[1].value).toBe('KEY-1');
    expect(JSON.stringify(saved)).not.toContain('KEY-1');
    expect(JSON.stringify(await service.get(ACCOUNT))).not.toContain('KEY-1');
    const shown = (await service.get(ACCOUNT)).orders;

    // The page sends back what it was shown: the agent still gets the key.
    answer({ reply: 'Shipped.', steps: [], orders: ['Order 1 …'] });
    const tested = await service.test(ACCOUNT, {
      messages: [{ from: 'customer', text: 'where is order 1?' }],
      orders: shown,
    });
    expect(tested.orders).toEqual(['Order 1 …']);
    expect(payloads().at(-1).orders.source.params[1].value).toBe('KEY-1');

    answer({ found: [], not_found: true });
    await service.tryOrders(ACCOUNT, { number: '#1', orders: shown });
    expect(payloads().at(-1)).toMatchObject({
      source: 'orders',
      action: 'try',
      number: '#1',
    });
    expect(payloads().at(-1).orders.source.params[1].value).toBe('KEY-1');
    await expect(service.tryOrders(ACCOUNT, {})).rejects.toThrow(
      'order number',
    );
    await expect(service.tryOrders(ACCOUNT, { phone: '12' })).rejects.toThrow(
      'country code',
    );
  });

  it('looks up a ShipPrime order by AWB, and only with ShipPrime', async () => {
    answer({ type: 'shipprime', ok: true, orders: 48 });
    await service.saveOrders(ACCOUNT, {
      orders: { source: { type: 'shipprime' } },
    });
    expect((agent as { orders?: unknown }).orders).toEqual({
      source: { type: 'shipprime' },
    });

    answer({ found: [], not_found: true });
    await service.tryOrders(ACCOUNT, { awb: ' 7741-2093 651 ' });
    expect(payloads().at(-1)).toMatchObject({
      source: 'orders',
      action: 'try',
      awb: '77412093651',
      number: '',
      phone: '',
    });
    await expect(
      service.tryOrders(ACCOUNT, { awb: 'A'.repeat(31) }),
    ).rejects.toThrow('at most 30');
    await expect(
      service.tryOrders(ACCOUNT, {
        awb: '77412093651',
        orders: { source: { type: 'upload' } },
      }),
    ).rejects.toThrow('only with ShipPrime');
    await expect(service.tryOrders(ACCOUNT, {})).rejects.toThrow('an AWB');
  });

  it('keeps an uploaded order file, shows it, then uses it', async () => {
    answer({ ok: true, orders: 2, saved: false });
    const file = {
      originalname: 'orders.xlsx',
      size: 20,
      buffer: Buffer.from('x'),
    };
    const preview = await service.uploadOrders(ACCOUNT, file, {
      columns: '{"number": "Order ID"}',
    });
    const uploadId = preview.upload_id;
    expect(s3Put.mock.calls[0][0].input).toMatchObject({
      Key: `catalog/${ACCOUNT}/orders/uploads/${uploadId}`,
      ServerSideEncryption: 'AES256',
    });
    expect(payloads()[0]).toEqual({
      source: 'orders',
      action: 'import',
      account_id: ACCOUNT,
      key: `catalog/${ACCOUNT}/orders/uploads/${uploadId}`,
      file_name: 'orders.xlsx',
      columns: { number: 'Order ID' },
      save: false,
    });
    await expect(
      service.uploadOrders(ACCOUNT, file, { columns: '{"amount": "Total"}' }),
    ).rejects.toThrow('not an order field');
    expect(s3Put).toHaveBeenCalledTimes(1); // a wrong column keeps nothing

    answer({ ok: true, orders: 2, saved: true });
    await service.importOrders(ACCOUNT, { upload_id: uploadId });
    expect(agent?.orders).toBeUndefined(); // not switched unless asked
    await service.importOrders(ACCOUNT, { upload_id: uploadId, use_it: true });
    expect(agent.orders).toEqual({ source: { type: 'upload' } });
    await expect(
      service.importOrders(ACCOUNT, { upload_id: '../x.csv' }),
    ).rejects.toThrow('upload_id');
  });

  it('refuses product files it cannot take', async () => {
    const file = (originalname: string, size = 5) => ({
      originalname,
      size,
      buffer: Buffer.from('x'),
    });
    await expect(
      service.uploadProducts(ACCOUNT, undefined, {}),
    ).rejects.toThrow('Choose a .csv or .xlsx');
    await expect(
      service.uploadProducts(ACCOUNT, file('list.pdf'), {}),
    ).rejects.toThrow('must be .csv or .xlsx');
    await expect(
      service.uploadProducts(ACCOUNT, file('list.csv', 11 * 1024 * 1024), {}),
    ).rejects.toThrow('larger than 10 MB');
    await expect(
      service.uploadProducts(ACCOUNT, file('list.csv'), { columns: '{bad' }),
    ).rejects.toThrow('columns must be');
    await expect(
      service.importProducts(ACCOUNT, { upload_id: '../../999/products.json' }),
    ).rejects.toThrow('must come from the upload');
    expect(s3Put).not.toHaveBeenCalled();
  });

  it('shows why it answered in a chat, a page at a time', async () => {
    turns = [3000, 2000, 1000].map((turn_at) => ({ turn_at, step: 'sent' }));
    const first = await service.listTurns(ACCOUNT, '+91 63887 69332', {
      limit: '2',
    });
    expect(first.turns.map((t) => [t.at, t.outcome])).toEqual([
      [3000, 'Replied'],
      [2000, 'Replied'],
    ]);
    expect(first.next_before).toBe(2000);
    expect(turnQueries[0]).toEqual([ACCOUNT, '916388769332', 2, undefined]);
    const next = await service.listTurns(ACCOUNT, '916388769332', {
      limit: '2',
      before: '2000',
    });
    expect(next.turns.map((t) => t.at)).toEqual([1000]);
    expect(next.next_before).toBeNull();
    await expect(service.listTurns(ACCOUNT, '123')).rejects.toThrow(
      'country code',
    );
    await expect(
      service.listTurns(ACCOUNT, '916388769332', { limit: '500' }),
    ).rejects.toThrow('1 to 50');
    await expect(
      service.listTurns(ACCOUNT, '916388769332', { before: 'x' }),
    ).rejects.toThrow('turn time');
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

  it('lets a person take a chat from the AI', async () => {
    await expect(service.takeOver(ACCOUNT, '91', 'user-7')).resolves.toEqual({
      success: true,
    });
    expect(takenBy).toEqual(['user-7']);
    await expect(service.takeOver(ACCOUNT, '92', 'user-7')).rejects.toThrow(
      'No such chat',
    );
  });
});
