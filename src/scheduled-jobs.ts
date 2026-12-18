import type { INestApplicationContext } from '@nestjs/common';
import { WhatsappSheetWorkflowService } from './modules/whatsapp/sheet-workflows/whatsapp-sheet-workflow.service';

/**
 * Work the backend Lambda does on a schedule instead of for a request. An
 * EventBridge rule invokes the same Lambda with `{ "source": SCHEDULE_SOURCE,
 * "job": "<name>" }` (see scripts/aws/whatsapp-sheet-workflows.sh).
 */
export const SCHEDULE_SOURCE = 'repaly.schedule';
export const SHEET_WORKFLOWS_JOB = 'whatsapp-sheet-workflows';

/** Stop this long before the Lambda is cut off, to finish what is in hand. */
const SAFETY_MS = 20_000;

/** The job an event asks for, or null when it is an ordinary HTTP request. */
export function scheduledJobOf(event: unknown): string | null {
  const { source, job } = (event ?? {}) as { source?: unknown; job?: unknown };
  return source === SCHEDULE_SOURCE && typeof job === 'string' ? job : null;
}

export async function runScheduledJob(
  app: INestApplicationContext,
  job: string,
  context: { getRemainingTimeInMillis(): number },
) {
  if (job !== SHEET_WORKFLOWS_JOB) {
    throw new Error(`Unknown scheduled job: ${job}`);
  }
  const deadline = Date.now() + context.getRemainingTimeInMillis() - SAFETY_MS;
  const summary = await app.get(WhatsappSheetWorkflowService).runDue(deadline);
  console.log(`Scheduled job ${job}:`, JSON.stringify(summary));
  return summary;
}
