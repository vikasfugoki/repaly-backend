import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';

const BATCH = 25;
const BATCHES_AT_ONCE = 8;
const RETRIES = 5;

/** Puts and deletes in batches of 25, a few at once. What DynamoDB hands back unprocessed is sent again. */
export async function writeAll(
  client: DynamoDBDocumentClient,
  tableName: string,
  requests: Record<string, any>[],
) {
  const batches: Record<string, any>[][] = [];
  for (let from = 0; from < requests.length; from += BATCH) {
    batches.push(requests.slice(from, from + BATCH));
  }
  for (let from = 0; from < batches.length; from += BATCHES_AT_ONCE) {
    await Promise.all(
      batches
        .slice(from, from + BATCHES_AT_ONCE)
        .map((batch) => writeBatch(client, tableName, batch)),
    );
  }
}

async function writeBatch(
  client: DynamoDBDocumentClient,
  tableName: string,
  batch: Record<string, any>[],
) {
  let left = batch;
  for (let attempt = 0; left.length > 0; attempt++) {
    if (attempt > RETRIES) {
      throw new Error(
        `DynamoDB did not take ${left.length} items of ${tableName}`,
      );
    }
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
    }
    const response = await client.send(
      new BatchWriteCommand({ RequestItems: { [tableName]: left } }),
    );
    left = response.UnprocessedItems?.[tableName] ?? [];
  }
}
