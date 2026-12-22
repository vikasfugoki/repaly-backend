import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';

// Jest does not know the `@database` path alias, and no test here should reach DynamoDB or Meta.
jest.mock(
  '@database/dynamodb/repository-services/whatsapp.business.account.service',
  () => ({ WhatsappBusinessAccountRepositoryService: class {} }),
  { virtual: true },
);
jest.mock(
  '@database/dynamodb/repository-services/whatsapp.sheet.workflow.service',
  () => ({ WhatsappSheetWorkflowRepositoryService: class {} }),
  { virtual: true },
);
jest.mock(
  '@database/dynamodb/repository-services/whatsapp.sheet.workflow.row.service',
  () => ({ WhatsappSheetWorkflowRowRepositoryService: class {} }),
  { virtual: true },
);
jest.mock(
  '@database/dynamodb/repository-services/whatsapp.sheet.workflow.send.service',
  () => ({ WhatsappSheetWorkflowSendRepositoryService: class {} }),
  { virtual: true },
);
jest.mock(
  '@database/dynamodb/repository-services/whatsapp.message.status.service',
  () => ({ WhatsappMessageStatusRepositoryService: class {} }),
  { virtual: true },
);
jest.mock(
  '@database/dynamodb/repository-services/whatsapp.chatbot.sheet.service',
  () => ({ WhatsappChatbotSheetRepositoryService: class {} }),
  { virtual: true },
);
jest.mock('../whatsapp.service', () => ({ WhatsappAccountService: class {} }));

import type { ChatbotSheet, ChatbotSheetHeader } from './chatbot-sheet';
import { SheetReadError } from './reading/sheet-read.error';
import { tableOf } from './reading/table';
import type { KnownRow } from './row-changes';
import { WhatsappSheetWorkflowService } from './whatsapp-sheet-workflow.service';
import type { SheetWorkflow, SheetWorkflowSend } from './workflow.types';

const ACCOUNT = '1234567890';
const LINK =
  'https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit';
const HEADER = ['Order ID', 'Customer', 'Phone', 'Status'];
const ORDERS = [
  HEADER,
  ['#1001', 'Ravi Kumar', '98765 43210', 'Confirmed'],
  ['#1002', 'Asha Verma', '+91 91234 56780', 'Shipped'],
];
const FAR_AHEAD = Date.now() + 10 * 60_000;

const conditionFailed = () =>
  Object.assign(new Error('The conditional request failed'), {
    name: 'ConditionalCheckFailedException',
  });

/** The three tables, in memory, answering as the real repositories do. */
class FakeWorkflows {
  items = new Map<string, SheetWorkflow>();
  async put(workflow: SheetWorkflow) {
    this.items.set(workflow.workflow_id, { ...workflow });
  }
  async get(account_id: string, workflow_id: string) {
    const found = this.items.get(workflow_id);
    return found?.account_id === account_id ? { ...found } : undefined;
  }
  async listByAccount(account_id: string) {
    return [...this.items.values()].filter((w) => w.account_id === account_id);
  }
  async update(
    _account: string,
    workflow_id: string,
    values: Partial<SheetWorkflow>,
  ) {
    const found = this.items.get(workflow_id);
    if (!found) throw conditionFailed();
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete (found as any)[key];
      else (found as any)[key] = value;
    }
    return { ...found };
  }
  async scanDue(now: string) {
    return [...this.items.values()]
      .filter((w) => w.deleted_at || (!w.paused && w.next_check_at <= now))
      .map((w) => ({ ...w }));
  }
  async lock(
    _account: string,
    workflow_id: string,
    now: string,
    until: string,
  ) {
    const found = this.items.get(workflow_id);
    if (!found || (found.lock_until && found.lock_until >= now)) return false;
    found.lock_until = until;
    return true;
  }
  async unlock(_account: string, workflow_id: string) {
    delete this.items.get(workflow_id)?.lock_until;
  }
  async delete(_account: string, workflow_id: string) {
    this.items.delete(workflow_id);
  }
}

class FakeRows {
  rows = new Map<string, Map<string, KnownRow>>();
  failNextPut = false;
  async getAll(workflow_id: string) {
    return new Map(this.rows.get(workflow_id) ?? []);
  }
  async putMany(workflow_id: string, rows: ({ row_key: string } & KnownRow)[]) {
    if (this.failNextPut) {
      this.failNextPut = false;
      throw new Error('DynamoDB is down');
    }
    const known = this.rows.get(workflow_id) ?? new Map<string, KnownRow>();
    for (const { row_key, status, version, marks = {} } of rows)
      known.set(row_key, {
        status,
        version,
        ...(Object.keys(marks).length > 0 ? { marks } : {}),
      });
    this.rows.set(workflow_id, known);
  }
  async deleteSome(workflow_id: string, limit: number) {
    const known = this.rows.get(workflow_id) ?? new Map<string, KnownRow>();
    const keys = [...known.keys()].slice(0, limit);
    keys.forEach((key) => known.delete(key));
    return keys.length;
  }
}

class FakeSends {
  items: SheetWorkflowSend[] = [];
  private find(workflow_id: string, send_id: string) {
    return this.items.find(
      (s) => s.workflow_id === workflow_id && s.send_id === send_id,
    )!;
  }
  async create(send: SheetWorkflowSend) {
    if (this.find(send.workflow_id, send.send_id)) return false;
    this.items.push({ ...send });
    return true;
  }
  async listRecent(workflow_id: string, limit: number, cursor?: string) {
    const all = this.items
      .filter((s) => s.workflow_id === workflow_id)
      .sort(
        (a, b) =>
          b.created_at.localeCompare(a.created_at) ||
          b.send_id.localeCompare(a.send_id),
      );
    const from = cursor
      ? JSON.parse(Buffer.from(cursor, 'base64url').toString()).from
      : 0;
    const next = from + limit < all.length ? { from: from + limit } : null;
    return {
      sends: all.slice(from, from + limit),
      nextCursor:
        next && Buffer.from(JSON.stringify(next)).toString('base64url'),
    };
  }
  async listPending(workflow_id: string, limit: number) {
    return this.items
      .filter((s) => s.pending_workflow_id === workflow_id)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .slice(0, limit)
      .map((s) => ({ ...s }));
  }
  async claim(workflow_id: string, send_id: string) {
    const send = this.find(workflow_id, send_id);
    if (send.state !== 'pending') return false;
    send.state = 'sending';
    send.attempts++;
    delete send.pending_workflow_id;
    return true;
  }
  async markSent(
    workflow_id: string,
    send_id: string,
    message_id: string | null,
    sent_at: string,
  ) {
    Object.assign(this.find(workflow_id, send_id), {
      state: 'sent',
      message_id,
      sent_at,
      error: null,
    });
  }
  async markFailed(workflow_id: string, send_id: string, error: string) {
    const send = this.find(workflow_id, send_id);
    Object.assign(send, { state: 'failed', error });
    delete send.pending_workflow_id;
  }
  async backToPending(workflow_id: string, send_id: string, error: string) {
    Object.assign(this.find(workflow_id, send_id), {
      state: 'pending',
      pending_workflow_id: workflow_id,
      error,
    });
  }
  async listScheduled(workflow_id: string) {
    return this.items
      .filter((s) => s.pending_workflow_id === `${workflow_id}#scheduled`)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map((s) => ({ ...s }));
  }
  async endWait(
    workflow_id: string,
    send_id: string,
    values: Partial<SheetWorkflowSend>,
  ) {
    const send = this.find(workflow_id, send_id);
    if (send.state !== 'scheduled') return false;
    Object.assign(send, values);
    if (values.state === 'pending') send.pending_workflow_id = workflow_id;
    else delete send.pending_workflow_id;
    return true;
  }
  async deleteSome(workflow_id: string, limit: number) {
    const mine = this.items
      .filter((s) => s.workflow_id === workflow_id)
      .slice(0, limit);
    this.items = this.items.filter((s) => !mine.includes(s));
    return mine.length;
  }
}

/** What the chatbot has, by the keys the Lambda asks for. */
class FakeChatbotSheets {
  headers = new Map<string, ChatbotSheetHeader>();
  items = new Map<string, string>();
  down = false;
  async save(
    _account: string,
    workflow_id: string,
    sheet: ChatbotSheet,
    checked_at: string,
  ) {
    if (this.down) throw new Error('DynamoDB is down');
    this.drop(workflow_id);
    for (const { item_key, data } of sheet.items)
      this.items.set(item_key, data);
    this.headers.set(workflow_id, { ...sheet.header, checked_at });
  }
  async hide(_account: string, workflow_id: string) {
    this.headers.delete(workflow_id);
  }
  async clear(_account: string, workflow_id: string) {
    this.headers.delete(workflow_id);
    this.drop(workflow_id);
  }
  async getHeader(_account: string, workflow_id: string) {
    return this.headers.get(workflow_id);
  }
  async getRows(_account: string, item_key: string) {
    return JSON.parse(this.items.get(item_key) ?? '[]') as string[][];
  }
  private drop(workflow_id: string) {
    for (const key of [...this.items.keys()]) {
      if (key.includes(`#${workflow_id}#`)) this.items.delete(key);
    }
  }
}

const approved = (name: string, body: string, others: any[] = []) => ({
  name,
  language: 'en',
  status: 'APPROVED',
  components: [{ type: 'BODY', text: body }, ...others],
});

describe('WhatsappSheetWorkflowService', () => {
  let workflows: FakeWorkflows;
  let rows: FakeRows;
  let sends: FakeSends;
  let chatbots: FakeChatbotSheets;
  let sheet: string[][] | Error;
  let accountExists: boolean;
  let templates: Record<string, any>;
  let delivered: { to: string; templateName: string; components: any[] }[];
  let metaError: (to: string) => Error | null;
  /** What Meta reported about a message after taking it, by its id. */
  let reported: Map<string, { status: string; errors: object[] }>;
  let statusesDown: boolean;
  let service: WhatsappSheetWorkflowService;

  const shipped = {
    status: 'Shipped',
    templateName: 'order_shipped',
    language: 'en',
    variables: { '1': '{{contact.name}}', '2': '{{row.Order ID}}' },
  };
  const delivered_ = {
    status: 'Delivered',
    templateName: 'order_delivered',
    language: 'en',
    variables: {},
  };
  const input = (changes: object = {}) => ({
    name: 'Orders',
    url: LINK,
    keyColumn: 'Order ID',
    phoneColumn: 'Phone',
    nameColumn: 'Customer',
    statusColumn: 'Status',
    rules: [shipped, delivered_],
    ...changes,
  });
  const created = async (changes: object = {}): Promise<string> =>
    (await service.create(ACCOUNT, input(changes))).workflow.id;
  const makeDue = (id: string) => {
    workflows.items.get(id)!.next_check_at = new Date(
      Date.now() - 1000,
    ).toISOString();
  };
  /** Changes the sheet, then lets the schedule run as if the workflow's turn had come. */
  const runWith = async (id: string, orders: string[][] | Error) => {
    sheet = orders;
    makeDue(id);
    return service.runDue(FAR_AHEAD);
  };
  const withStatus = (status: string, extra: string[][] = []) => [
    HEADER,
    ['#1001', 'Ravi Kumar', '98765 43210', status],
    ['#1002', 'Asha Verma', '+91 91234 56780', 'Shipped'],
    ...extra,
  ];

  beforeEach(() => {
    jest.restoreAllMocks();
    workflows = new FakeWorkflows();
    rows = new FakeRows();
    sends = new FakeSends();
    chatbots = new FakeChatbotSheets();
    sheet = ORDERS;
    accountExists = true;
    delivered = [];
    metaError = () => null;
    reported = new Map();
    statusesDown = false;
    templates = {
      order_shipped: approved(
        'order_shipped',
        'Hi {{1}}, order {{2}} is on its way.',
      ),
      order_delivered: approved('order_delivered', 'Your order was delivered.'),
    };

    const reader = {
      read: async () => {
        if (sheet instanceof Error) throw sheet;
        return { source: 'google_sheets' as const, ...tableOf(sheet) };
      },
    };
    const accounts = {
      getAccount: async () => (accountExists ? { id: ACCOUNT } : undefined),
    };
    const whatsapp = {
      getApprovedTemplate: async (
        _account: string,
        name: string,
        language: string,
      ) => {
        const found = templates[name];
        if (!found || found.language !== language) {
          throw Object.assign(
            new Error(`Template "${name}" (${language}) was not found.`),
            {
              code: 'BAD_REQUEST',
            },
          );
        }
        return found;
      },
      sendCheckedTemplate: async (_account: string, body: any) => {
        const error = metaError(body.to);
        if (error) throw error;
        delivered.push({
          to: body.to,
          templateName: body.templateName,
          components: body.components,
        });
        return {
          success: true,
          message_id: `wamid.${delivered.length}`,
          to: body.to,
        };
      },
    };
    const statuses = {
      getMany: async (wamids: string[]) => {
        if (statusesDown) throw new Error('DynamoDB is down');
        return new Map(
          wamids.flatMap((wamid) =>
            reported.has(wamid) ? [[wamid, reported.get(wamid)!] as const] : [],
          ),
        );
      },
    };
    service = new WhatsappSheetWorkflowService(
      reader as any,
      workflows as any,
      rows as any,
      sends as any,
      accounts as any,
      whatsapp as any,
      statuses as any,
      chatbots as any,
    );
  });

  describe('reading a link', () => {
    it('answers its columns and first rows, saving nothing', async () => {
      await expect(service.preview({ url: LINK })).resolves.toEqual({
        success: true,
        source: 'google_sheets',
        columns: HEADER,
        rowCount: 2,
        rows: [
          {
            'Order ID': '#1001',
            Customer: 'Ravi Kumar',
            Phone: '98765 43210',
            Status: 'Confirmed',
          },
          {
            'Order ID': '#1002',
            Customer: 'Asha Verma',
            Phone: '+91 91234 56780',
            Status: 'Shipped',
          },
        ],
      });
      expect(workflows.items.size).toBe(0);
    });

    it('says why a link cannot be read, as a bad request', async () => {
      sheet = new SheetReadError('This sheet is not open to everyone.');

      await expect(service.preview({ url: LINK })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'This sheet is not open to everyone.',
      });
      await expect(service.preview({ url: '' })).rejects.toThrow(
        'url is required.',
      );
    });
  });

  describe('creating', () => {
    it('remembers the rows already in the sheet, and sends nothing for them', async () => {
      const { workflow } = await service.create(ACCOUNT, input());

      expect(workflow).toMatchObject({
        name: 'Orders',
        url: LINK,
        source: 'google_sheets',
        columns: HEADER,
        keyColumn: 'Order ID',
        phoneColumn: 'Phone',
        nameColumn: 'Customer',
        statusColumn: 'Status',
        rules: [
          { ...shipped, when: { type: 'status', status: 'Shipped' } },
          { ...delivered_, when: { type: 'status', status: 'Delivered' } },
        ],
        sendForNewRows: true,
        sendBetween: null,
        chatbot: null,
        checkEveryMinutes: 15,
        paused: false,
        lastResult: {
          rows: 2,
          added: 0,
          changed: 0,
          queued: 0,
          withoutKey: 0,
          repeatedKey: 0,
          withoutPhone: 0,
        },
        lastError: null,
      });
      expect(
        Date.parse(workflow.nextCheckAt) - Date.parse(workflow.lastCheckedAt!),
      ).toBe(15 * 60_000);
      expect([...rows.rows.get(workflow.id)!]).toEqual([
        ['#1001', { status: 'Confirmed', version: 1 }],
        ['#1002', { status: 'Shipped', version: 1 }],
      ]);
      expect(sends.items).toEqual([]);
      expect(delivered).toEqual([]);

      await service.runDue(FAR_AHEAD);
      expect(delivered).toEqual([]);
    });

    it.each([
      [{ keyColumn: 'Order No' }, 'The sheet has no column Order No.'],
      [{ statusColumn: 'State' }, 'The sheet has no column State.'],
      [{ nameColumn: 'Buyer' }, 'The sheet has no column Buyer.'],
      [{ name: ' ' }, 'name is required.'],
      [
        { checkEveryMinutes: 2 },
        'checkEveryMinutes must be a whole number from 5 to 1440.',
      ],
      [
        { rules: [] },
        'Add at least one rule, or share the sheet with the chatbot.',
      ],
      [
        { rules: [shipped, { ...shipped, status: ' shipped' }] },
        'Two rules are for the status "shipped". Give them different conditions, delays or recipients.',
      ],
      [
        { rules: [{ ...shipped, templateName: 'not_there' }] },
        'Template "not_there" (en) was not found.',
      ],
      [
        { rules: [{ ...shipped, variables: { '1': '{{contact.name}}' } }] },
        'Rule "Shipped": say what fills {{2}} of the template "order_shipped".',
      ],
      [
        {
          rules: [
            { ...shipped, variables: { '1': 'x', '2': '{{row.Courier}}' } },
          ],
        },
        'Rule "Shipped": The sheet has no column Courier.',
      ],
    ])('refuses %j', async (changes, message) => {
      await expect(
        service.create(ACCOUNT, input(changes)),
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message,
      });
      expect(workflows.items.size).toBe(0);
    });

    it('wants to know what fills the photo and the button of a template', async () => {
      templates.order_shipped = approved('order_shipped', 'Shipped', [
        { type: 'HEADER', format: 'IMAGE' },
        {
          type: 'BUTTONS',
          buttons: [{ type: 'URL', url: 'https://acme.com/{{1}}' }],
        },
      ]);
      const withRule = (changes: object) =>
        service.create(ACCOUNT, input({ rules: [{ ...shipped, ...changes }] }));

      await expect(withRule({})).rejects.toThrow(
        'Rule "Shipped": say what fills the photo (a link) in the header of the template "order_shipped".',
      );
      await expect(
        withRule({ header: 'https://acme.com/a.jpg' }),
      ).rejects.toThrow('Rule "Shipped": say what fills button 1');
      const { workflow } = await withRule({
        header: 'https://acme.com/a.jpg',
        buttons: { 0: '{{row.Order ID}}' },
      });
      expect(workflow.rules[0]).toMatchObject({
        header: 'https://acme.com/a.jpg',
        buttons: { 0: '{{row.Order ID}}' },
      });
    });

    it('lets a number follow ten sheets, each under its own name', async () => {
      await created();
      await expect(service.create(ACCOUNT, input())).rejects.toThrow(
        'This number already follows a sheet with that name.',
      );
      for (let n = 2; n <= 10; n++) await created({ name: `Orders ${n}` });

      await expect(
        service.create(ACCOUNT, input({ name: 'One more' })),
      ).rejects.toThrow('A number can follow at most 10 sheets.');
      expect((await service.list(ACCOUNT)).workflows).toHaveLength(10);
      expect((await service.list('another-number')).workflows).toEqual([]);
    });
  });

  describe('the scheduled run', () => {
    it('sends the template of its status to a row that is new or changed, and to no other', async () => {
      const id = await created();

      const summary = await runWith(
        id,
        withStatus('Shipped', [
          ['#1003', 'Meera Nair', '9000000003', 'Delivered'],
          ['#1004', 'Kabir', '9000000004', 'Packed'],
        ]),
      );

      expect(summary).toMatchObject({
        due: 1,
        checked: 1,
        sent: 2,
        sendFailed: 0,
        errors: 0,
      });
      expect(delivered).toEqual([
        {
          to: '919876543210',
          templateName: 'order_shipped',
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: 'Ravi Kumar' },
                { type: 'text', text: '#1001' },
              ],
            },
          ],
        },
        { to: '919000000003', templateName: 'order_delivered', components: [] },
      ]);
      const { workflow } = await service.get(ACCOUNT, id);
      expect(workflow.lastResult).toEqual({
        rows: 4,
        added: 2,
        changed: 1,
        queued: 2,
        withoutKey: 0,
        repeatedKey: 0,
        withoutPhone: 0,
      });
      expect(Date.parse(workflow.nextCheckAt)).toBeGreaterThan(Date.now());

      const log = await service.sends(ACCOUNT, id, {});
      expect(log.sends).toHaveLength(2);
      expect(log.sends).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: expect.stringMatching(/^#1001#2#/),
            rowKey: '#1001',
            to: '919876543210',
            contactName: 'Ravi Kumar',
            status: 'Shipped',
            templateName: 'order_shipped',
            state: 'sent',
            messageId: 'wamid.1',
            error: null,
          }),
          expect.objectContaining({
            id: expect.stringMatching(/^#1003#1#/),
            state: 'sent',
          }),
        ]),
      );
    });

    it('does nothing until the turn of a sheet has come, and nothing twice', async () => {
      const id = await created();
      sheet = withStatus('Shipped');

      expect(await service.runDue(FAR_AHEAD)).toMatchObject({
        due: 0,
        sent: 0,
      });

      await runWith(id, withStatus('Shipped'));
      await runWith(id, withStatus('Shipped'));
      expect(delivered).toHaveLength(1);
    });

    it('sends again each time the status changes, also back to an earlier one', async () => {
      const id = await created();

      for (const status of ['Shipped', 'Delivered', 'Shipped']) {
        await runWith(id, withStatus(status));
      }

      expect(delivered.map((message) => message.templateName)).toEqual([
        'order_shipped',
        'order_delivered',
        'order_shipped',
      ]);
      expect(sends.items.map((send) => send.send_id)).toEqual([
        expect.stringMatching(/^#1001#2#/),
        expect.stringMatching(/^#1001#3#/),
        expect.stringMatching(/^#1001#4#/),
      ]);
    });

    it('does not take another case or spacing of the same status for a change', async () => {
      const id = await created();

      await runWith(id, [
        HEADER,
        ORDERS[1],
        ['#1002', 'Asha Verma', '+91 91234 56780', ' SHIPPED '],
      ]);

      expect(delivered).toEqual([]);
    });

    it('only remembers new rows when told not to message them, and messages them once their status changes', async () => {
      const id = await created({ sendForNewRows: false });
      const meera = (status: string) => [
        ...ORDERS,
        ['#1003', 'Meera Nair', '9000000003', status],
      ];

      await runWith(id, meera('Shipped'));
      expect(delivered).toEqual([]);
      expect(
        (await service.get(ACCOUNT, id)).workflow.lastResult,
      ).toMatchObject({ added: 1, queued: 0 });

      await runWith(id, meera('Delivered'));
      expect(delivered).toMatchObject([
        { to: '919000000003', templateName: 'order_delivered' },
      ]);
    });

    it('leaves out rows it cannot use, counts them, and messages one once it is fixed', async () => {
      const id = await created();
      const withPhone = (phone: string) => [
        ...ORDERS,
        ['', 'No Key', '9000000001', 'Shipped'],
        ['#1002', 'Asha Again', '9000000002', 'Delivered'],
        ['#1004', 'Kabir', phone, 'Shipped'],
      ];

      await runWith(id, withPhone('N/A'));
      expect(delivered).toEqual([]);
      expect((await service.get(ACCOUNT, id)).workflow.lastResult).toEqual({
        rows: 5,
        added: 0,
        changed: 0,
        queued: 0,
        withoutKey: 1,
        repeatedKey: 1,
        withoutPhone: 1,
      });

      await runWith(id, withPhone('9000000004'));
      expect(delivered).toMatchObject([
        { to: '919000000004', templateName: 'order_shipped' },
      ]);
    });

    it('saves a message as failed, and never sends it, when the row leaves a variable empty', async () => {
      const id = await created();

      await runWith(id, [
        HEADER,
        ['#1001', '', '98765 43210', 'Shipped'],
        ORDERS[2],
      ]);

      expect(delivered).toEqual([]);
      expect((await service.sends(ACCOUNT, id, {})).sends).toMatchObject([
        {
          id: expect.stringMatching(/^#1001#2#/),
          state: 'failed',
          error: 'The row has nothing to fill {{1}} with',
        },
      ]);
    });

    it('sends a message once even when the run dies after saving it and finds the change again', async () => {
      const logged = jest
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
      const id = await created();
      rows.failNextPut = true;

      expect(await runWith(id, withStatus('Shipped'))).toMatchObject({
        errors: 1,
        sent: 0,
      });
      expect(logged).toHaveBeenCalledTimes(1);
      expect(sends.items).toMatchObject([
        { send_id: expect.stringMatching(/^#1001#2#/), state: 'pending' },
      ]);

      expect(await runWith(id, withStatus('Shipped'))).toMatchObject({
        errors: 0,
        sent: 1,
      });
      expect(delivered).toHaveLength(1);
      expect(sends.items).toHaveLength(1);
    });

    it('keeps the reason when Meta refuses a message, and goes on with the others', async () => {
      const id = await created();
      metaError = (to) =>
        to === '919876543210'
          ? Object.assign(new Error('(#131026) Message undeliverable'), {
              code: 'META_API_ERROR',
              details: { code: 131026 },
            })
          : null;

      const summary = await runWith(
        id,
        withStatus('Shipped', [
          ['#1003', 'Meera Nair', '9000000003', 'Delivered'],
        ]),
      );

      expect(summary).toMatchObject({ sent: 1, sendFailed: 1 });
      expect(
        sends.items.find((send) => send.row_key === '#1001'),
      ).toMatchObject({
        state: 'failed',
        error: '(#131026) Message undeliverable',
        attempts: 1,
      });
    });

    it('stops and waits for the next run when Meta says too many messages are going out', async () => {
      const id = await created();
      const tooMany = Object.assign(new Error('Rate limit hit'), {
        code: 'META_API_ERROR',
        details: { code: 130429 },
      });
      metaError = () => tooMany;
      const many = Array.from({ length: 12 }, (_, n) => [
        `#20${n}`,
        'Meera',
        `90000001${10 + n}`,
        'Shipped',
      ]);

      const first = await runWith(id, [...ORDERS, ...many]);

      expect(first).toMatchObject({ sent: 0, sendFailed: 0 });
      expect(
        sends.items.filter((send) => send.state === 'pending'),
      ).toHaveLength(12);
      expect(
        sends.items.filter((send) => send.attempts > 0).length,
      ).toBeLessThanOrEqual(5);

      metaError = () => null;
      expect(await runWith(id, [...ORDERS, ...many])).toMatchObject({
        sent: 12,
      });
      expect(delivered).toHaveLength(12);
    });

    it('gives a message up after Meta refused it three times for too many', async () => {
      const id = await created();
      metaError = () =>
        Object.assign(new Error('Rate limit hit'), {
          code: 'META_API_ERROR',
          details: { code: 130429 },
        });

      for (let run = 0; run < 3; run++)
        await runWith(id, withStatus('Shipped'));

      expect(sends.items).toMatchObject([
        { state: 'failed', attempts: 3, error: 'Rate limit hit' },
      ]);
    });

    it('drops a message that waited a day instead of sending it late', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const id = await created();
      rows.failNextPut = true;
      await runWith(id, withStatus('Shipped'));
      sends.items[0].created_at = new Date(
        Date.now() - 25 * 60 * 60_000,
      ).toISOString();

      expect(await runWith(id, withStatus('Shipped'))).toMatchObject({
        sent: 0,
        sendFailed: 1,
      });
      expect(delivered).toEqual([]);
      expect(sends.items[0]).toMatchObject({
        state: 'failed',
        error: 'Not sent within 24 hours, so it was dropped',
      });
    });

    it('leaves what does not fit in its time for the next run', async () => {
      const id = await created();
      sheet = withStatus('Shipped');
      makeDue(id);

      expect(await service.runDue(Date.now() - 1)).toMatchObject({
        due: 1,
        leftForNextRun: 1,
        checked: 0,
      });
      expect(delivered).toEqual([]);
    });

    it('leaves a sheet alone while another check holds it', async () => {
      const id = await created();
      workflows.items.get(id)!.lock_until = new Date(
        Date.now() + 60_000,
      ).toISOString();

      expect(await runWith(id, withStatus('Shipped'))).toMatchObject({
        leftForNextRun: 1,
        checked: 0,
      });
      await expect(service.checkNow(ACCOUNT, id)).rejects.toThrow(
        'This sheet is being read right now. Try again in a minute.',
      );

      workflows.items.get(id)!.lock_until = new Date(
        Date.now() - 1000,
      ).toISOString();
      expect(await runWith(id, withStatus('Shipped'))).toMatchObject({
        checked: 1,
        sent: 1,
      });
      expect(workflows.items.get(id)!.lock_until).toBeUndefined();
    });

    it('removes the workflows of a number that is no longer connected', async () => {
      const id = await created();
      accountExists = false;

      await runWith(id, withStatus('Shipped'));
      expect(delivered).toEqual([]);
      await expect(service.get(ACCOUNT, id)).rejects.toThrow(
        'Sheet workflow not found',
      );

      expect(await service.runDue(FAR_AHEAD)).toMatchObject({ cleared: 1 });
      expect(workflows.items.size).toBe(0);
    });
  });

  describe('when the sheet cannot be read', () => {
    it('keeps the reason on the workflow, and clears it once the sheet is back', async () => {
      const id = await created();

      const summary = await runWith(
        id,
        new SheetReadError('This sheet is not open to everyone.'),
      );

      expect(summary).toMatchObject({ unreadable: 1, checked: 0 });
      expect((await service.get(ACCOUNT, id)).workflow).toMatchObject({
        paused: false,
        lastError: 'This sheet is not open to everyone.',
      });

      await runWith(id, [['Order No', 'Customer', 'Phone', 'Status']]);
      expect((await service.get(ACCOUNT, id)).workflow.lastError).toBe(
        'The column Order ID is no longer in the sheet',
      );

      await runWith(id, ORDERS);
      expect((await service.get(ACCOUNT, id)).workflow.lastError).toBeNull();
      expect(delivered).toEqual([]);
    });

    it('pauses after twenty failures in a row, and starts over when resumed', async () => {
      const id = await created();
      workflows.items.get(id)!.failed_checks = 19;

      await runWith(id, new SheetReadError('Nothing was found at this link'));

      expect((await service.get(ACCOUNT, id)).workflow).toMatchObject({
        paused: true,
        lastError:
          'Nothing was found at this link. Paused after 20 failed checks',
      });
      expect(await runWith(id, withStatus('Shipped'))).toMatchObject({
        due: 0,
      });
      await expect(service.checkNow(ACCOUNT, id)).rejects.toThrow(
        'Resume the sheet before checking it.',
      );

      const { workflow } = await service.update(ACCOUNT, id, { paused: false });
      expect(workflow).toMatchObject({ paused: false, lastError: null });
      expect(workflows.items.get(id)!.failed_checks).toBe(0);
      expect(await service.runDue(FAR_AHEAD)).toMatchObject({
        due: 1,
        sent: 1,
      });
    });
  });

  describe('by hand', () => {
    it('checks a sheet now and says what was sent', async () => {
      const id = await created();
      sheet = withStatus('Shipped');

      const checked = await service.checkNow(ACCOUNT, id);

      expect(checked.sends).toEqual({ sent: 1, failed: 0, waiting: 0 });
      expect(checked.workflow.lastResult).toMatchObject({
        changed: 1,
        queued: 1,
      });

      sheet = new SheetReadError('This sheet is not open to everyone.');
      await expect(service.checkNow(ACCOUNT, id)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'This sheet is not open to everyone.',
      });
    });

    it('skips what changed during a bulk edit when asked to, and only then', async () => {
      const id = await created();
      sheet = withStatus('Delivered', [
        ['#1003', 'Meera Nair', '9000000003', 'Shipped'],
      ]);

      const skipped = await service.skipChanges(ACCOUNT, id);
      expect(skipped.workflow.lastResult).toMatchObject({
        rows: 3,
        added: 0,
        changed: 0,
        queued: 0,
      });
      await runWith(id, sheet as string[][]);
      expect(delivered).toEqual([]);

      await runWith(
        id,
        withStatus('Shipped', [
          ['#1003', 'Meera Nair', '9000000003', 'Shipped'],
        ]),
      );
      expect(delivered).toMatchObject([
        { to: '919876543210', templateName: 'order_shipped' },
      ]);
    });

    it('shows what a row would be sent, without sending it', async () => {
      const id = await created();

      await expect(
        service.test(ACCOUNT, id, { rowKey: '#1002' }),
      ).resolves.toMatchObject({
        success: true,
        matched: true,
        status: 'Shipped',
        to: '919123456780',
        templateName: 'order_shipped',
        language: 'en',
        variables: { '1': 'Asha Verma', '2': '#1002' },
        emptyVariables: [],
        preview: 'Hi Asha Verma, order #1002 is on its way.',
      });
      await expect(
        service.test(ACCOUNT, id, {
          row: { 'Order ID': '#9', Status: 'shipped' },
        }),
      ).resolves.toMatchObject({
        matched: true,
        to: null,
        emptyVariables: ['1'],
        preview: 'Hi , order #9 is on its way.',
      });
      await expect(
        service.test(ACCOUNT, id, { rowKey: '#1001' }),
      ).resolves.toMatchObject({
        success: true,
        matched: false,
        reason: 'No rule is set for the status "Confirmed".',
      });
      await expect(
        service.test(ACCOUNT, id, { rowKey: '#9999' }),
      ).rejects.toThrow('The sheet has no usable row #9999.');
      await expect(service.test(ACCOUNT, id, {})).rejects.toThrow(
        'Give a row to try',
      );
      expect(delivered).toEqual([]);
    });

    it('lists the messages newest first, a page at a time', async () => {
      const id = await created();
      const many = Array.from({ length: 5 }, (_, n) => [
        `#30${n}`,
        'Meera',
        `900000020${n}`,
        'Shipped',
      ]);
      await runWith(id, [...ORDERS, ...many]);

      const first = await service.sends(ACCOUNT, id, { limit: '2' });
      const second = await service.sends(ACCOUNT, id, {
        limit: '2',
        cursor: first.nextCursor!,
      });

      expect(first.sends).toHaveLength(2);
      expect(second.sends).toHaveLength(2);
      expect(second.sends.map((send) => send.id)).not.toEqual(
        first.sends.map((send) => send.id),
      );
      await expect(
        service.sends(ACCOUNT, id, { cursor: 'not-a-cursor' }),
      ).rejects.toThrow('cursor is invalid.');
      await expect(service.sends('another-number', id, {})).rejects.toThrow(
        'Sheet workflow not found',
      );
    });

    it('shows what Meta did with a message after taking it', async () => {
      const id = await created();
      await runWith(id, withStatus('Shipped'));
      const state = async () => {
        const [send] = (await service.sends(ACCOUNT, id, {})).sends;
        return { state: send.state, error: send.error };
      };

      expect(await state()).toEqual({ state: 'sent', error: null });

      reported.set('wamid.1', { status: 'DELIVERED', errors: [] });
      expect(await state()).toEqual({ state: 'delivered', error: null });

      reported.set('wamid.1', { status: 'READ', errors: [] });
      expect(await state()).toEqual({ state: 'read', error: null });

      reported.set('wamid.1', {
        status: 'FAILED',
        errors: [
          {
            code: 131042,
            title: 'Business eligibility payment issue',
            message: 'Business eligibility payment issue',
            error_data: {
              details: 'Your WhatsApp Business account currency is not set.',
            },
          },
        ],
      });
      expect(await state()).toEqual({
        state: 'failed',
        error:
          'Business eligibility payment issue (131042). Your WhatsApp Business account currency is not set.',
      });

      reported.set('wamid.1', { status: 'FAILED', errors: [] });
      expect(await state()).toEqual({
        state: 'failed',
        error: 'WhatsApp could not deliver it',
      });

      statusesDown = true;
      jest.spyOn(console, 'error').mockImplementation(() => {});
      expect(await state()).toEqual({ state: 'sent', error: null });
    });
  });

  describe('changing a workflow', () => {
    it('changes its name, pace and rules, checking the rules again', async () => {
      const id = await created();
      await created({ name: 'Returns' });

      const { workflow } = await service.update(ACCOUNT, id, {
        name: 'Shop orders',
        checkEveryMinutes: 60,
        nameColumn: null,
        sendForNewRows: false,
        rules: [delivered_],
      });

      expect(workflow).toMatchObject({
        name: 'Shop orders',
        checkEveryMinutes: 60,
        nameColumn: null,
        sendForNewRows: false,
        rules: [delivered_],
      });
      expect(
        Date.parse(workflow.nextCheckAt) - Date.parse(workflow.lastCheckedAt!),
      ).toBe(60 * 60_000);

      await expect(
        service.update(ACCOUNT, id, { name: 'Returns' }),
      ).rejects.toThrow('This number already follows a sheet with that name.');
      await expect(
        service.update(ACCOUNT, id, { phoneColumn: 'Mobile' }),
      ).rejects.toThrow('The sheet has no column Mobile.');
      await expect(
        service.update(ACCOUNT, id, {
          rules: [{ ...shipped, templateName: 'gone' }],
        }),
      ).rejects.toThrow('Template "gone" (en) was not found.');
      await expect(
        service.update(ACCOUNT, id, { paused: 'yes' }),
      ).rejects.toThrow('paused must be true or false.');
    });

    it('reads the statuses again when another column becomes the status, sending nothing for it', async () => {
      sheet = [
        [...HEADER, 'Payment'],
        ['#1001', 'Ravi Kumar', '98765 43210', 'Confirmed', 'Shipped'],
        ['#1002', 'Asha Verma', '+91 91234 56780', 'Shipped', 'Delivered'],
      ];
      const id = await created();

      const { workflow } = await service.update(ACCOUNT, id, {
        statusColumn: 'Payment',
      });

      expect(workflow.statusColumn).toBe('Payment');
      expect(rows.rows.get(id)!.get('#1001')).toEqual({
        status: 'Shipped',
        version: 2,
      });
      await runWith(id, sheet as string[][]);
      expect(delivered).toEqual([]);
    });

    it('keeps the old status column when the sheet cannot be read to switch over', async () => {
      const id = await created();
      sheet = new SheetReadError('Nothing was found at this link');

      await expect(
        service.update(ACCOUNT, id, { statusColumn: 'Customer' }),
      ).rejects.toThrow('Nothing was found at this link');
      expect(workflows.items.get(id)!.status_column).toBe('Status');
      expect(workflows.items.get(id)!.lock_until).toBeUndefined();
    });

    it('hides a deleted workflow at once, and clears its rows and messages at the next run', async () => {
      const id = await created();
      await runWith(id, withStatus('Shipped'));

      await expect(service.remove(ACCOUNT, id)).resolves.toEqual({
        success: true,
      });

      await expect(service.get(ACCOUNT, id)).rejects.toThrow(
        'Sheet workflow not found',
      );
      expect((await service.list(ACCOUNT)).workflows).toEqual([]);
      await created();

      sheet = withStatus('Delivered');
      expect(await service.runDue(FAR_AHEAD)).toMatchObject({
        cleared: 1,
        sent: 0,
      });
      expect(workflows.items.has(id)).toBe(false);
      expect(rows.rows.get(id)!.size).toBe(0);
      expect(sends.items.filter((send) => send.workflow_id === id)).toEqual([]);
    });
  });

  describe('rules about more than a status', () => {
    const COLUMNS = [
      'Order ID',
      'Customer',
      'Phone',
      'Status',
      'Link',
      'Amount',
      'Due',
    ];
    type Cells = Partial<
      Record<'status' | 'link' | 'amount' | 'due' | 'phone', string>
    >;
    const order = (id: string, cells: Cells = {}) => [
      id,
      'Ravi Kumar',
      cells.phone ?? '98765 43210',
      cells.status ?? 'Packed',
      cells.link ?? '',
      cells.amount ?? '500',
      cells.due ?? '',
    ];
    const orders = (...rowsOf: string[][]) => [COLUMNS, ...rowsOf];
    const plain = (changes: object) => ({
      templateName: 'order_delivered',
      language: 'en',
      ...changes,
    });
    const follow = (rules: object[], changes: object = {}) => {
      sheet = orders(order('#1'));
      return created({ rules, ...changes });
    };
    /** Only the clock stands still; timers go on. */
    const at = (iso: string) => {
      jest.useFakeTimers({
        now: Date.parse(iso),
        doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'],
      });
    };
    const run = async (id: string, table: string[][]) => {
      sheet = table;
      makeDue(id);
      return service.runDue(Date.now() + 10 * 60_000);
    };
    afterEach(() => {
      jest.useRealTimers();
    });

    it('messages when a column is filled, once, and only when it was empty', async () => {
      const id = await follow([
        plain({ when: { type: 'column_filled', column: 'Link' } }),
      ]);
      await run(id, orders(order('#1', { status: 'Shipped' })));
      expect(delivered).toHaveLength(0);
      await run(id, orders(order('#1', { status: 'Shipped', link: 'a' })));
      expect(delivered).toHaveLength(1);
      await run(id, orders(order('#1', { status: 'Shipped', link: 'b' })));
      expect(delivered).toHaveLength(1);
    });

    it('sends every rule that fits a change, each once', async () => {
      const id = await follow([
        plain({ when: { type: 'column_changed', column: 'Link' } }),
        plain({ when: { type: 'status', status: 'Shipped' } }),
        plain({ when: { type: 'new_row' } }),
      ]);
      await run(
        id,
        orders(order('#1', { status: 'Shipped', link: 'a' }), order('#2')),
      );
      expect(delivered).toHaveLength(3);
      await run(
        id,
        orders(order('#1', { status: 'Shipped', link: 'a' }), order('#2')),
      );
      expect(delivered).toHaveLength(3);
    });

    it('holds a message back when a condition is not met', async () => {
      const id = await follow([
        plain({
          status: 'Shipped',
          conditions: [{ column: 'Amount', is: 'greater_than', value: 1000 }],
        }),
      ]);
      await run(
        id,
        orders(
          order('#1', { status: 'Shipped', amount: '₹999' }),
          order('#2', { status: 'Shipped', amount: '₹1,299' }),
        ),
      );
      expect(sends.items.map((send) => send.row_key)).toEqual(['#2']);
    });

    it('alerts a number of the team instead of the customer', async () => {
      const id = await follow([
        plain({ status: 'Cancelled', sendTo: '+91 90000 00001' }),
      ]);
      await run(id, orders(order('#1', { status: 'Cancelled' })));
      expect(delivered).toEqual([
        expect.objectContaining({ to: '919000000001' }),
      ]);
    });

    it('sends at most once for a row when asked to', async () => {
      const id = await follow([plain({ status: 'Shipped', oncePerRow: true })]);
      for (const status of ['Shipped', 'Packed', 'Shipped']) {
        await run(id, orders(order('#1', { status })));
      }
      expect(delivered).toHaveLength(1);
    });

    describe('with a delay', () => {
      const review = plain({ status: 'Delivered', delayMinutes: 120 });

      it('waits, then sends what the row says by then', async () => {
        templates.order_delivered = approved('order_delivered', 'Track {{1}}');
        at('2026-12-19T06:00:00Z');
        const id = await follow([
          { ...review, variables: { '1': '{{row.Link}}' } },
        ]);
        await run(id, orders(order('#1', { status: 'Delivered' })));
        expect(delivered).toHaveLength(0);
        expect((await service.sends(ACCOUNT, id, {})).sends).toEqual([
          expect.objectContaining({
            state: 'scheduled',
            error: null,
            sendAt: '2026-12-19T08:00:00.000Z',
          }),
        ]);

        at('2026-12-19T07:59:00Z');
        await run(id, orders(order('#1', { status: 'Delivered', link: 'x' })));
        expect(delivered).toHaveLength(0);
        // Its turn comes when the delay is over, not a whole interval later.
        expect(workflows.items.get(id)!.next_check_at).toBe(
          '2026-12-19T08:00:00.000Z',
        );

        at('2026-12-19T08:00:00Z');
        await run(id, orders(order('#1', { status: 'Delivered', link: 'x' })));
        expect(delivered).toHaveLength(1);
        expect(delivered[0].components[0].parameters[0].text).toBe('x');
      });

      it('drops the message when the row moved on, or is gone', async () => {
        at('2026-12-19T06:00:00Z');
        const id = await follow([review]);
        const done = { status: 'Delivered' };
        await run(id, orders(order('#1', done), order('#2', done)));
        at('2026-12-19T09:00:00Z');
        await run(id, orders(order('#1', { status: 'Returned' })));
        expect(delivered).toHaveLength(0);
        expect(
          Object.fromEntries(
            sends.items.map((send) => [send.row_key, [send.state, send.error]]),
          ),
        ).toEqual({
          '#1': ['cancelled', 'The status is now "Returned"'],
          '#2': ['cancelled', 'The row is no longer in the sheet'],
        });
      });

      it('sends one message when the same thing happened twice while it waited', async () => {
        at('2026-12-19T06:00:00Z');
        const id = await follow([review]);
        await run(id, orders(order('#1', { status: 'Delivered' })));
        at('2026-12-19T06:20:00Z');
        await run(id, orders(order('#1', { status: 'Returned' })));
        at('2026-12-19T06:40:00Z');
        await run(id, orders(order('#1', { status: 'Delivered' })));
        at('2026-12-19T08:10:00Z');
        await run(id, orders(order('#1', { status: 'Delivered' })));
        expect(delivered).toHaveLength(0);
        at('2026-12-19T08:50:00Z');
        await run(id, orders(order('#1', { status: 'Delivered' })));
        expect(delivered).toHaveLength(1);
      });

      it('still goes out when it waited longer than a day', async () => {
        at('2026-12-19T06:00:00Z');
        const id = await follow([{ ...review, delayMinutes: 3 * 24 * 60 }]);
        await run(id, orders(order('#1', { status: 'Delivered' })));
        at('2026-12-22T06:05:00Z');
        await run(id, orders(order('#1', { status: 'Delivered' })));
        expect(delivered).toHaveLength(1);
      });

      it('cancels what waits for a rule that was removed, and keeps it for one that was only edited', async () => {
        at('2026-12-19T06:00:00Z');
        const id = await follow([review, plain({ status: 'Packed' })]);
        await run(id, orders(order('#1', { status: 'Delivered' })));
        // As an older frontend sends it: without its id.
        await service.update(ACCOUNT, id, {
          rules: [{ ...review, variables: {} }, plain({ status: 'Shipped' })],
        });
        at('2026-12-19T06:30:00Z');
        await run(
          id,
          orders(
            order('#1', { status: 'Delivered' }),
            order('#2', { status: 'Delivered' }),
          ),
        );
        at('2026-12-19T08:10:00Z');
        await run(
          id,
          orders(
            order('#1', { status: 'Delivered' }),
            order('#2', { status: 'Delivered' }),
          ),
        );
        expect(delivered).toHaveLength(1);

        await service.update(ACCOUNT, id, {
          rules: [plain({ status: 'Shipped' })],
        });
        at('2026-12-19T09:00:00Z');
        await run(
          id,
          orders(
            order('#1', { status: 'Delivered' }),
            order('#2', { status: 'Delivered' }),
          ),
        );
        expect(delivered).toHaveLength(1);
        expect(sends.items.at(-1)).toMatchObject({
          row_key: '#2',
          state: 'cancelled',
          error: 'The rule was removed',
        });
      });
    });

    describe('about a date', () => {
      const reminder = plain({
        when: { type: 'date', column: 'Due', days: -1, at: '10:00' },
      });
      const due = orders(
        order('#1', { due: '21/12/2026' }),
        order('#2', { due: '22 Dec 2026' }),
        order('#3', { due: 'soon' }),
      );

      it('messages once when the moment comes, at the time asked for', async () => {
        at('2026-12-20T04:00:00Z');
        sheet = due;
        const id = await created({ rules: [reminder] });
        // 10:00 in India is 04:30 UTC, sooner than the usual 15 minutes... after this one.
        await run(id, due);
        expect(delivered).toHaveLength(0);
        at('2026-12-20T04:20:00Z');
        await run(id, due);
        expect(workflows.items.get(id)!.next_check_at).toBe(
          '2026-12-20T04:30:00.000Z',
        );
        at('2026-12-20T04:31:00Z');
        await run(id, due);
        expect(sends.items.map((send) => send.row_key)).toEqual(['#1']);
        at('2026-12-20T04:46:00Z');
        await run(id, due);
        expect(delivered).toHaveLength(1);
      });

      it('sends nothing for moments from before the sheet was connected', async () => {
        at('2026-12-20T05:00:00Z');
        sheet = due;
        const id = await created({ rules: [reminder] });
        at('2026-12-20T05:15:00Z');
        await run(id, due);
        expect(delivered).toHaveLength(0);
      });
    });

    it('waits for the hours messages may go out in', async () => {
      at('2026-12-19T16:00:00Z'); // 21:30 in India
      const id = await follow([plain({ status: 'Shipped' })], {
        sendBetween: { from: '09:00', to: '21:00' },
      });
      await run(id, orders(order('#1', { status: 'Shipped' })));
      expect(delivered).toHaveLength(0);
      expect(sends.items[0].state).toBe('pending');

      at('2026-12-20T03:20:00Z'); // 08:50
      await run(id, orders(order('#1', { status: 'Shipped' })));
      expect(delivered).toHaveLength(0);
      expect(workflows.items.get(id)!.next_check_at).toBe(
        '2026-12-20T03:30:00.000Z',
      );
      at('2026-12-20T03:31:00Z');
      await run(id, orders(order('#1', { status: 'Shipped' })));
      expect(delivered).toHaveLength(1);
    });

    it('remembers a column when a rule starts to watch it, and loses no change that waits to be noticed', async () => {
      const id = await follow([plain({ status: 'Shipped' })]);
      sheet = orders(order('#1', { status: 'Shipped', link: 'a' }));
      await service.update(ACCOUNT, id, {
        rules: [
          plain({ status: 'Shipped' }),
          plain({ when: { type: 'column_changed', column: 'Link' } }),
        ],
      });
      expect(delivered).toHaveLength(0);

      await run(id, orders(order('#1', { status: 'Shipped', link: 'a' })));
      expect(delivered).toHaveLength(1);
      await run(id, orders(order('#1', { status: 'Shipped', link: 'b' })));
      expect(delivered).toHaveLength(2);
    });

    it('stops with a reason when a column a rule needs is gone', async () => {
      const id = await follow([
        plain({
          status: 'Shipped',
          conditions: [{ column: 'Amount', is: 'empty' }],
        }),
      ]);
      await run(
        id,
        ORDERS.map((r) => [...r]),
      );
      expect(workflows.items.get(id)!.last_error).toBe(
        'The column Amount is no longer in the sheet',
      );
      expect(delivered).toHaveLength(0);
    });

    it.each([
      [
        { when: { type: 'sometimes' } },
        'rules[0].when.type must be status, new_row, column_changed, column_filled or date.',
      ],
      [
        { when: { type: 'column_filled', column: 'Track' } },
        'The sheet has no column Track.',
      ],
      [
        {
          status: 'x',
          conditions: [{ column: 'Amount', is: 'greater_than', value: 'lots' }],
        },
        'rules[0].conditions[0].value must be a number.',
      ],
      [
        { status: 'x', conditions: [{ column: 'Total', is: 'empty' }] },
        'The sheet has no column Total.',
      ],
      [
        { status: 'x', delayMinutes: 50_000 },
        'rules[0].delayMinutes must be a whole number from 0 to 43200.',
      ],
      [
        { status: 'x', sendTo: 'me' },
        'rules[0].sendTo must be "customer" or a phone number.',
      ],
      [
        { when: { type: 'date', column: 'Due', at: '25:00' } },
        'rules[0].when.at must be a time like "10:00".',
      ],
      [
        { when: { type: 'date', column: 'Due' }, delayMinutes: 5 },
        'rules[0]: a date rule has its own time, so it cannot have a delay.',
      ],
    ])('refuses the rule %j', async (bad, message) => {
      await expect(follow([plain(bad)])).rejects.toThrow(message);
    });

    it('tries each rule on a row, as if what it waits for just happened', async () => {
      const id = await follow([
        plain({
          status: 'Packed',
          conditions: [{ column: 'Amount', is: 'less_than', value: '100' }],
        }),
        plain({ when: { type: 'new_row' } }),
        plain({ when: { type: 'date', column: 'Due' } }),
      ]);
      const answer = await service.test(ACCOUNT, id, { rowKey: '#1' });
      expect(
        answer.results.map(({ matches, reason }) => [matches, reason]),
      ).toEqual([
        [false, 'Amount is not less than 100'],
        [true, null],
        [false, 'Due is empty'],
      ]);
      expect(answer).toMatchObject({
        matched: true,
        to: '919876543210',
        preview: 'Your order was delivered.',
      });
    });
  });

  describe('sharing with the AI chatbot', () => {
    const forCustomers = {
      shareWith: 'row_customer',
      columns: ['Order ID', 'Status'],
    };
    const PRODUCTS = [
      ['Product', 'Price', 'Cost'],
      ['Earbuds', '1799', '900'],
      ['Yoga Mat', '899', '300'],
    ];
    const productList = {
      name: 'Products',
      url: LINK,
      chatbot: {
        shareWith: 'everyone',
        columns: ['Product', 'Price'],
        about: 'Our prices',
      },
    };

    it('gives a customer their own rows and nothing of anyone else', async () => {
      const id = await created({ chatbot: forCustomers });
      const seenBy = async (phone?: string) =>
        (await service.chatbotView(ACCOUNT, id, { phone })).rows;
      await expect(seenBy('98765 43210')).resolves.toEqual([
        { 'Order ID': '#1001', Status: 'Confirmed' },
      ]);
      await expect(seenBy('90000 00009')).resolves.toEqual([]);
      await expect(seenBy()).resolves.toEqual([]);
    });

    it('keeps up with the sheet, next to the messages', async () => {
      const id = await created({ chatbot: forCustomers });
      await runWith(id, withStatus('Shipped'));
      expect(delivered).toHaveLength(1);
      expect(
        (await service.chatbotView(ACCOUNT, id, { phone: '9876543210' })).rows,
      ).toEqual([{ 'Order ID': '#1001', Status: 'Shipped' }]);
    });

    it('takes a sheet that only the chatbot uses, without key, phone or rules', async () => {
      sheet = PRODUCTS;
      const { workflow, warnings } = await service.create(ACCOUNT, productList);
      expect(warnings).toEqual([]);
      expect(workflow).toMatchObject({
        keyColumn: null,
        rules: [],
        chatbot: { shareWith: 'everyone', rows: 2, leftOut: 0, error: null },
      });
      await runWith(workflow.id, [...PRODUCTS, ['Mug', '299', '90']]);
      const view = await service.chatbotView(ACCOUNT, workflow.id, {});
      expect(view).toMatchObject({ shared: true, rowCount: 3 });
      expect(view.rows).toContainEqual({ Product: 'Mug', Price: '299' });
      expect(JSON.stringify([...chatbots.items])).not.toContain('900');
    });

    it('can start sending messages from a sheet it only shared, without messaging the rows already there', async () => {
      const id = await created({
        rules: undefined,
        keyColumn: undefined,
        statusColumn: undefined,
        chatbot: forCustomers,
      });
      await service.update(ACCOUNT, id, {
        keyColumn: 'Order ID',
        statusColumn: 'Status',
        rules: [shipped],
      });
      await runWith(id, ORDERS);
      expect(delivered).toHaveLength(0);
      await runWith(id, withStatus('Shipped'));
      expect(delivered).toHaveLength(1);
    });

    it.each([
      ['paused', { paused: true }],
      ['no longer shared', { chatbot: null }],
    ])('is hidden from the chatbot at once when %s', async (_, body) => {
      const id = await created({ chatbot: forCustomers });
      await service.update(ACCOUNT, id, body);
      expect(chatbots.headers.size).toBe(0);
      await expect(service.chatbotView(ACCOUNT, id, {})).resolves.toEqual({
        success: true,
        shared: false,
      });
    });

    it('stays hidden when changes are skipped during a pause, and comes back on resume', async () => {
      const id = await created({ chatbot: forCustomers });
      await service.update(ACCOUNT, id, { paused: true });
      await service.skipChanges(ACCOUNT, id);
      expect(chatbots.headers.size).toBe(0);
      await service.update(ACCOUNT, id, { paused: false });
      await runWith(id, ORDERS);
      expect(chatbots.headers.size).toBe(1);
    });

    it('clears all the chatbot had once it is unshared or deleted', async () => {
      const id = await created({ chatbot: forCustomers });
      await service.update(ACCOUNT, id, { chatbot: null });
      await runWith(id, ORDERS);
      expect(chatbots.items.size).toBe(0);
      expect(workflows.items.get(id)!.chatbot_result).toBeNull();

      const other = await created({ name: 'Other', chatbot: forCustomers });
      await service.remove(ACCOUNT, other);
      expect(chatbots.headers.size).toBe(0);
      await service.runDue(FAR_AHEAD);
      expect(chatbots.items.size).toBe(0);
    });

    it('changes what the chatbot may tell at once', async () => {
      const id = await created({ chatbot: forCustomers });
      await service.update(ACCOUNT, id, {
        chatbot: { ...forCustomers, columns: ['Status'] },
      });
      expect(
        (await service.chatbotView(ACCOUNT, id, { phone: '9876543210' })).rows,
      ).toEqual([{ Status: 'Confirmed' }]);
    });

    it('still sends messages when the chatbot cannot be given the sheet, and says so', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const id = await created({ chatbot: forCustomers });
      chatbots.down = true;
      await runWith(id, withStatus('Shipped'));
      expect(delivered).toHaveLength(1);
      expect((await service.get(ACCOUNT, id)).workflow.chatbot!.error).toMatch(
        /could not be given the sheet/,
      );
    });

    it('never touches the chatbot for a sheet that is not shared', async () => {
      const calls = ['save', 'hide', 'clear'].map((name) =>
        jest.spyOn(chatbots, name as 'save'),
      );
      const id = await created();
      await runWith(id, withStatus('Shipped'));
      await service.update(ACCOUNT, id, { paused: true });
      await service.remove(ACCOUNT, id);
      await service.runDue(FAR_AHEAD);
      for (const call of calls) expect(call).not.toHaveBeenCalled();
    });

    it.each([
      [
        { chatbot: { shareWith: 'everyone', columns: ['Status', 'Phone'] } },
        "The column Phone has the customers' phone numbers, so it cannot be shared with everyone.",
      ],
      [
        { chatbot: { shareWith: 'row_customer', columns: [] } },
        'Choose at least one column the chatbot may tell.',
      ],
      [
        { chatbot: { shareWith: 'friends', columns: ['Status'] } },
        'chatbot.shareWith must be "row_customer" or "everyone".',
      ],
      [
        { chatbot: { shareWith: 'everyone', columns: ['Price'] } },
        'The sheet has no column Price.',
      ],
      [
        { chatbot: forCustomers, rules: [], phoneColumn: null },
        'phoneColumn is required: the chatbot tells a row only to the customer whose number is in it.',
      ],
    ])('refuses %j', async (changes, message) => {
      await expect(created(changes)).rejects.toThrow(message);
    });
  });
});
