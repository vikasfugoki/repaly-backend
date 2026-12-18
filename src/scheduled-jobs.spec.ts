import { describe, expect, it, jest } from '@jest/globals';

// Jest does not know the `@database` path alias, and nothing here should reach DynamoDB.
jest.mock(
  './modules/whatsapp/sheet-workflows/whatsapp-sheet-workflow.service',
  () => ({
    WhatsappSheetWorkflowService: class WhatsappSheetWorkflowService {},
  }),
);

import { WhatsappSheetWorkflowService } from './modules/whatsapp/sheet-workflows/whatsapp-sheet-workflow.service';
import { runScheduledJob, scheduledJobOf } from './scheduled-jobs';

describe('scheduledJobOf', () => {
  it('knows the event the schedule sends', () => {
    expect(
      scheduledJobOf({
        source: 'repaly.schedule',
        job: 'whatsapp-sheet-workflows',
      }),
    ).toBe('whatsapp-sheet-workflows');
  });

  it.each([
    [{ httpMethod: 'GET', path: '/account', headers: {} }],
    [{ source: 'aws.events', 'detail-type': 'Scheduled Event' }],
    [{ source: 'repaly.schedule' }],
    [{ source: 'repaly.schedule', job: 7 }],
    [null],
    [undefined],
  ])('takes %j for an ordinary request', (event) => {
    expect(scheduledJobOf(event)).toBeNull();
  });
});

describe('runScheduledJob', () => {
  const summary = { due: 2, checked: 2, sent: 3 };
  const runDue = jest.fn(async (_deadline: number) => summary);
  const get = jest.fn((_service: unknown) => ({ runDue }));
  const app = { get } as any;
  const context = { getRemainingTimeInMillis: () => 900_000 };

  it('runs the sheet workflows until shortly before the Lambda is cut off', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const before = Date.now();

    await expect(
      runScheduledJob(app, 'whatsapp-sheet-workflows', context),
    ).resolves.toBe(summary);

    expect(get).toHaveBeenCalledWith(WhatsappSheetWorkflowService);
    const deadline = runDue.mock.calls[0][0];
    expect(deadline).toBeGreaterThanOrEqual(before + 880_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 880_000);
  });

  it('refuses a job it does not know', async () => {
    await expect(
      runScheduledJob(app, 'something-else', context),
    ).rejects.toThrow('Unknown scheduled job: something-else');
  });
});
