import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

// Jest does not know the `src/` path the real service imports its settings from.
jest.mock('../dynamodb.service', () => ({
  DynamoDBService: class DynamoDBService {},
}));

import {
  type ChatbotSheet,
  chatbotSheetOf,
} from '../../../../modules/whatsapp/sheet-workflows/chatbot-sheet';
import { WhatsappChatbotSheetRepositoryService } from './whatsapp.chatbot.sheet.service';
import { WhatsappSheetWorkflowRowRepositoryService } from './whatsapp.sheet.workflow.row.service';
import { WhatsappSheetWorkflowSendRepositoryService } from './whatsapp.sheet.workflow.send.service';
import { WhatsappSheetWorkflowRepositoryService } from './whatsapp.sheet.workflow.service';

/**
 * Runs the four repositories against a real DynamoDB, as their expressions and
 * indexes can't be checked with a fake. Skipped unless DYNAMODB_LOCAL_URL points
 * at DynamoDB Local with the tables of scripts/aws/whatsapp-sheet-workflows.sh:
 *
 *   docker run -d -p 8009:8000 amazon/dynamodb-local -jar DynamoDBLocal.jar -inMemory -sharedDb
 *   AWS_ENDPOINT_URL_DYNAMODB=http://localhost:8009 AWS_ACCESS_KEY_ID=local AWS_SECRET_ACCESS_KEY=local \
 *     ./scripts/aws/whatsapp-sheet-workflows.sh tables
 *   DYNAMODB_LOCAL_URL=http://localhost:8009 npx jest whatsapp.sheet.workflow.dynamodb
 */
const url = process.env.DYNAMODB_LOCAL_URL;
const onLocalDynamoDb = url ? describe : describe.skip;

onLocalDynamoDb('sheet workflow repositories, on DynamoDB', () => {
  let workflows: WhatsappSheetWorkflowRepositoryService;
  let rows: WhatsappSheetWorkflowRowRepositoryService;
  let sends: WhatsappSheetWorkflowSendRepositoryService;
  let chatbots: WhatsappChatbotSheetRepositoryService;

  beforeAll(() => {
    const client = DynamoDBDocumentClient.from(
      new DynamoDBClient({
        region: 'us-west-1',
        endpoint: url,
        credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
      }),
    );
    const dynamoDbService = { dynamoDBDocumentClient: client } as any;
    workflows = new WhatsappSheetWorkflowRepositoryService(dynamoDbService);
    rows = new WhatsappSheetWorkflowRowRepositoryService(dynamoDbService);
    sends = new WhatsappSheetWorkflowSendRepositoryService(dynamoDbService);
    chatbots = new WhatsappChatbotSheetRepositoryService(dynamoDbService);
  });

  const at = (minutes: number) =>
    new Date(Date.now() + minutes * 60_000).toISOString();
  const workflow = (changes: object = {}) =>
    ({
      account_id: `account-${randomUUID()}`,
      workflow_id: randomUUID(),
      name: 'Orders',
      sheet_url: 'https://docs.google.com/spreadsheets/d/x/edit',
      source: 'google_sheets',
      columns: ['Order ID', 'Phone', 'Status'],
      key_column: 'Order ID',
      phone_column: 'Phone',
      name_column: null,
      status_column: 'Status',
      rules: [],
      send_for_new_rows: true,
      send_between: null,
      chatbot: null,
      chatbot_result: null,
      check_every_minutes: 15,
      paused: false,
      next_check_at: at(15),
      last_checked_at: null,
      last_result: null,
      last_error: null,
      failed_checks: 0,
      created_at: at(0),
      updated_at: at(0),
      ...changes,
    }) as any;
  const send = (workflow_id: string, row_key: string, changes: object = {}) =>
    ({
      workflow_id,
      send_id: `${row_key}#1`,
      account_id: 'account',
      row_key,
      to: '919876543210',
      contact_name: null,
      status_value: 'Shipped',
      template_name: 'order_shipped',
      language: 'en',
      components: [
        { type: 'body', parameters: [{ type: 'text', text: 'Ravi' }] },
      ],
      state: 'pending',
      error: null,
      message_id: null,
      attempts: 0,
      created_at: at(0),
      sent_at: null,
      pending_workflow_id: workflow_id,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      ...changes,
    }) as any;

  describe('workflows', () => {
    it('saves, reads and lists the workflows of a number', async () => {
      const mine = workflow();
      const second = workflow({ account_id: mine.account_id, name: 'Returns' });
      await workflows.put(mine);
      await workflows.put(second);
      await workflows.put(workflow());

      await expect(
        workflows.get(mine.account_id, mine.workflow_id),
      ).resolves.toEqual(mine);
      await expect(
        workflows.get('someone-else', mine.workflow_id),
      ).resolves.toBeUndefined();
      expect(
        (await workflows.listByAccount(mine.account_id))
          .map((w) => w.name)
          .sort(),
      ).toEqual(['Orders', 'Returns']);
    });

    it('sets and removes attributes, whatever they are called, and refuses a workflow that is gone', async () => {
      const mine = workflow({ lock_until: at(5) });
      await workflows.put(mine);

      const updated = await workflows.update(
        mine.account_id,
        mine.workflow_id,
        {
          name: 'Shop orders',
          paused: true,
          last_error: 'Nothing was found at this link',
          last_result: {
            rows: 3,
            added: 1,
            changed: 0,
            queued: 1,
            without_key: 0,
            repeated_key: 0,
            without_phone: 0,
          },
          lock_until: undefined,
        },
      );

      expect(updated).toMatchObject({
        name: 'Shop orders',
        paused: true,
        last_result: { rows: 3 },
      });
      expect(updated.lock_until).toBeUndefined();
      await expect(
        workflows.update(mine.account_id, mine.workflow_id, {
          lock_until: undefined,
        }),
      ).resolves.toMatchObject({ name: 'Shop orders' });
      await expect(
        workflows.update(mine.account_id, randomUUID(), { name: 'Ghost' }),
      ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    });

    it('finds the workflows whose turn has come, and the deleted ones, but not the paused or the later', async () => {
      const due = workflow({ next_check_at: at(-1) });
      const later = workflow({ next_check_at: at(10) });
      const paused = workflow({ next_check_at: at(-1), paused: true });
      const deleted = workflow({
        next_check_at: at(10),
        paused: true,
        deleted_at: at(0),
      });
      for (const each of [due, later, paused, deleted])
        await workflows.put(each);

      const found = (await workflows.scanDue(at(0))).map((w) => w.workflow_id);

      expect(found).toEqual(
        expect.arrayContaining([due.workflow_id, deleted.workflow_id]),
      );
      expect(found).not.toContain(later.workflow_id);
      expect(found).not.toContain(paused.workflow_id);
    });

    it('lets one check hold a workflow at a time, until it lets go or its time is up', async () => {
      const mine = workflow();
      await workflows.put(mine);
      const lock = (now: string, until: string) =>
        workflows.lock(mine.account_id, mine.workflow_id, now, until);

      await expect(lock(at(0), at(15))).resolves.toBe(true);
      await expect(lock(at(1), at(16))).resolves.toBe(false);
      await expect(lock(at(16), at(31))).resolves.toBe(true);

      await workflows.unlock(mine.account_id, mine.workflow_id);
      await expect(lock(at(17), at(32))).resolves.toBe(true);
      await expect(
        workflows.lock(mine.account_id, randomUUID(), at(0), at(15)),
      ).resolves.toBe(false);
      await expect(
        workflows.unlock(mine.account_id, randomUUID()),
      ).resolves.toBeUndefined();

      await workflows.delete(mine.account_id, mine.workflow_id);
      await expect(
        workflows.get(mine.account_id, mine.workflow_id),
      ).resolves.toBeUndefined();
    });
  });

  it('reads a workflow saved before rules had triggers as one that has them', async () => {
    const { send_between, chatbot, chatbot_result, ...before } = workflow();
    const old = {
      ...before,
      rules: [
        {
          status: 'Delivered',
          template_name: 'welcome',
          language: 'en',
          variables: [],
          named: false,
          header_media_id: null,
        },
      ],
    };
    await workflows.put(old);
    const expected = {
      chatbot: null,
      chatbot_result: null,
      send_between: null,
      rules: [{ trigger: { type: 'status', status: 'Delivered' } }],
    };
    const { account_id, workflow_id } = old;
    expect(await workflows.get(account_id, workflow_id)).toMatchObject(
      expected,
    );
    expect(await workflows.listByAccount(account_id)).toMatchObject([expected]);
    expect(
      await workflows.update(account_id, workflow_id, { name: 'New' }),
    ).toMatchObject({ ...expected, name: 'New' });
  });

  describe('rows', () => {
    it('keeps the marks of watched columns', async () => {
      const id = randomUUID();
      await rows.putMany(
        id,
        [
          { row_key: '#1', status: 'Packed', version: 1, marks: { Link: '' } },
          { row_key: '#2', status: 'Packed', version: 1, marks: {} },
        ],
        at(0),
      );
      expect(Object.fromEntries(await rows.getAll(id))).toEqual({
        '#1': { status: 'Packed', version: 1, marks: { Link: '' } },
        '#2': { status: 'Packed', version: 1 },
      });
    });

    it('remembers many rows, changes some, and deletes them a page at a time', async () => {
      const id = randomUUID();
      const many = Array.from({ length: 230 }, (_, n) => ({
        row_key: `#${1000 + n}`,
        status: 'Confirmed',
        version: 1,
      }));
      await rows.putMany(id, many, at(0));
      await rows.putMany(
        id,
        [{ row_key: '#1007', status: 'Shipped', version: 2 }],
        at(1),
      );
      await rows.putMany(
        randomUUID(),
        [{ row_key: '#1007', status: 'Other', version: 9 }],
        at(0),
      );

      const known = await rows.getAll(id);
      expect(known.size).toBe(230);
      expect(known.get('#1007')).toEqual({ status: 'Shipped', version: 2 });
      expect(known.get('#1008')).toEqual({ status: 'Confirmed', version: 1 });

      expect(await rows.deleteSome(id, 100)).toBe(100);
      expect(await rows.deleteSome(id, 100)).toBe(100);
      expect(await rows.deleteSome(id, 100)).toBe(30);
      expect(await rows.deleteSome(id, 100)).toBe(0);
      expect((await rows.getAll(id)).size).toBe(0);
    });

    it('keeps a row whose status is empty', async () => {
      const id = randomUUID();
      await rows.putMany(
        id,
        [{ row_key: 'A 1', status: '', version: 1 }],
        at(0),
      );

      expect((await rows.getAll(id)).get('A 1')).toEqual({
        status: '',
        version: 1,
      });
    });
  });

  describe('sends', () => {
    it('saves a send once for a row and version', async () => {
      const id = randomUUID();

      await expect(sends.create(send(id, '#1001'))).resolves.toBe(true);
      await expect(
        sends.create(send(id, '#1001', { to: 'other' })),
      ).resolves.toBe(false);
      expect((await sends.listPending(id, 10)).map((s) => s.to)).toEqual([
        '919876543210',
      ]);
    });

    it('hands a waiting send to one taker only, and counts the try', async () => {
      const id = randomUUID();
      await sends.create(send(id, '#1001'));

      const takers = await Promise.all([
        sends.claim(id, '#1001#1'),
        sends.claim(id, '#1001#1'),
        sends.claim(id, '#1001#1'),
      ]);

      expect(takers.filter(Boolean)).toHaveLength(1);
      expect(await sends.listPending(id, 10)).toEqual([]);
      expect((await sends.listRecent(id, 10)).sends).toMatchObject([
        { send_id: '#1001#1', state: 'sending', attempts: 1 },
      ]);
    });

    it('lists only the waiting ones, oldest first, and takes them off the list once sent or failed', async () => {
      const id = randomUUID();
      await sends.create(send(id, '#1', { created_at: at(-3) }));
      await sends.create(send(id, '#2', { created_at: at(-2) }));
      await sends.create(send(id, '#3', { created_at: at(-1) }));
      await sends.create(
        send(id, '#4', {
          state: 'failed',
          error: 'Nothing to fill {{1}} with',
          pending_workflow_id: undefined,
        }),
      );
      await sends.create(send(randomUUID(), '#1'));

      expect((await sends.listPending(id, 2)).map((s) => s.row_key)).toEqual([
        '#1',
        '#2',
      ]);

      await sends.claim(id, '#1#1');
      await sends.markSent(id, '#1#1', 'wamid.1', at(0));
      await sends.claim(id, '#2#1');
      await sends.markFailed(id, '#2#1', '(#131026) Message undeliverable');

      expect((await sends.listPending(id, 10)).map((s) => s.row_key)).toEqual([
        '#3',
      ]);
      const all = Object.fromEntries(
        (await sends.listRecent(id, 10)).sends.map((s) => [s.row_key, s]),
      );
      expect(all['#1']).toMatchObject({
        state: 'sent',
        message_id: 'wamid.1',
        error: null,
      });
      expect(all['#1'].sent_at).toEqual(expect.any(String));
      expect(all['#2']).toMatchObject({
        state: 'failed',
        message_id: null,
        error: '(#131026) Message undeliverable',
      });
      expect(all['#4']).toMatchObject({ state: 'failed' });
    });

    it('puts a send Meta had no room for back in the line, to be taken again', async () => {
      const id = randomUUID();
      await sends.create(send(id, '#1'));
      await sends.claim(id, '#1#1');

      await sends.backToPending(id, '#1#1', 'Rate limit hit');

      expect(await sends.listPending(id, 10)).toMatchObject([
        { state: 'pending', attempts: 1, error: 'Rate limit hit' },
      ]);
      await expect(sends.claim(id, '#1#1')).resolves.toBe(true);
      await expect(
        sends.backToPending(id, '#1#1', 'again'),
      ).resolves.toBeUndefined();
      await sends.markSent(id, '#1#1', 'wamid.2', at(0));
      await expect(
        sends.backToPending(id, '#1#1', 'too late'),
      ).rejects.toMatchObject({
        name: 'ConditionalCheckFailedException',
      });
    });

    it('lists the sends of a workflow newest first, a page at a time, and deletes them', async () => {
      const id = randomUUID();
      for (let n = 1; n <= 5; n++) {
        await sends.create(send(id, `#${n}`, { created_at: at(n) }));
      }

      const first = await sends.listRecent(id, 2);
      const second = await sends.listRecent(id, 2, first.nextCursor!);
      const third = await sends.listRecent(id, 2, second.nextCursor!);

      expect(first.sends.map((s) => s.row_key)).toEqual(['#5', '#4']);
      expect(second.sends.map((s) => s.row_key)).toEqual(['#3', '#2']);
      expect(third.sends.map((s) => s.row_key)).toEqual(['#1']);
      expect(third.nextCursor).toBeNull();

      expect(await sends.deleteSome(id, 3)).toBe(3);
      expect(await sends.deleteSome(id, 3)).toBe(2);
      expect(await sends.deleteSome(id, 3)).toBe(0);
    });
  });

  describe('sends that wait for a delay', () => {
    it('keeps them apart from those ready to go, until their wait ends', async () => {
      const id = randomUUID();
      const waiting = (key: string) =>
        send(id, key, {
          state: 'scheduled',
          rule_id: 'r1',
          send_at: at(60),
          pending_workflow_id: `${id}#scheduled`,
        });
      for (const key of ['#1', '#2']) await sends.create(waiting(key));
      await sends.create(send(id, '#3'));

      const scheduled = await sends.listScheduled(id);
      expect(scheduled.map((s) => s.row_key).sort()).toEqual(['#1', '#2']);
      expect(scheduled[0]).not.toHaveProperty('components');
      expect((await sends.listPending(id, 10)).map((s) => s.row_key)).toEqual([
        '#3',
      ]);

      const ready = { state: 'pending' as const, error: null, to: '911' };
      expect(await sends.endWait(id, '#1#1', ready)).toBe(true);
      expect(await sends.endWait(id, '#1#1', ready)).toBe(false);
      expect(
        await sends.endWait(id, '#2#1', { state: 'cancelled', error: 'Gone' }),
      ).toBe(true);

      expect(await sends.listScheduled(id)).toEqual([]);
      expect(await sends.listPending(id, 10)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            row_key: '#1',
            to: '911',
            state: 'pending',
          }),
        ]),
      );
      const all = (await sends.listRecent(id, 10)).sends;
      expect(all.find((s) => s.row_key === '#2')).toMatchObject({
        state: 'cancelled',
        error: 'Gone',
      });
    });
  });

  describe('sheets shared with the chatbot', () => {
    const sheetOf = (
      id: string,
      cells: string[][],
      share_with: 'row_customer' | 'everyone' = 'row_customer',
    ): ChatbotSheet =>
      chatbotSheetOf(
        id,
        'Orders',
        {
          columns: ['ID', 'Phone', 'Status'],
          rows: cells.map(([ID, Phone, Status]) => ({ ID, Phone, Status })),
        },
        { share_with, columns: ['ID', 'Status'], about: null },
        'Phone',
      );
    const MANY = Array.from({ length: 130 }, (_, n) => [
      `#${n}`,
      String(9_000_000_000 + n),
      'Packed',
    ]);

    it('holds the rows of each customer, and lets go of those that left', async () => {
      const [account, id] = [randomUUID(), randomUUID()];
      await chatbots.save(account, id, sheetOf(id, MANY), at(0));
      expect(await chatbots.getHeader(account, id)).toMatchObject({
        rows: 130,
        columns: ['ID', 'Status'],
      });
      const rowsOf = (phone: string) =>
        chatbots.getRows(account, `row#${id}#${phone}`);
      expect(await rowsOf('919000000129')).toEqual([['#129', 'Packed']]);

      const left = [['#0', '9000000000', 'Shipped']];
      await chatbots.save(account, id, sheetOf(id, left), at(1));
      expect(await rowsOf('919000000000')).toEqual([['#0', 'Shipped']]);
      expect(await rowsOf('919000000129')).toEqual([]);
    });

    it('changes from one customer at a time to everyone, and is gone when cleared', async () => {
      const [account, id, other] = [randomUUID(), randomUUID(), randomUUID()];
      await chatbots.save(
        account,
        other,
        sheetOf(other, MANY.slice(0, 1)),
        at(0),
      );
      await chatbots.save(account, id, sheetOf(id, MANY), at(0));
      await chatbots.save(account, id, sheetOf(id, MANY, 'everyone'), at(1));
      const header = (await chatbots.getHeader(account, id))!;
      const part = `part#${id}#${header.version}#0001`;
      expect(await chatbots.getRows(account, part)).toHaveLength(130);
      expect(await chatbots.getRows(account, `row#${id}#919000000001`)).toEqual(
        [],
      );

      await chatbots.hide(account, id);
      expect(await chatbots.getHeader(account, id)).toBeUndefined();
      await chatbots.clear(account, id);
      expect(await chatbots.getRows(account, part)).toEqual([]);
      expect(await chatbots.getHeader(account, other)).toBeDefined();
    });
  });
});
