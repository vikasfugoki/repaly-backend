import { GetCommand, QueryCommand, PutCommand, BatchWriteCommand, BatchGetCommand, UpdateCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { Injectable } from '@nestjs/common';
import { DynamoDBService } from '../dynamodb.service';

@Injectable()
export class InstagramDmMessageDetailsService {

    private readonly tableName = 'instagram_messages_details';
    constructor(private readonly dynamoDbService: DynamoDBService) {}

    async deleteConversationDetails(account_id: string, pageSize: number = 25) {
        let lastEvaluatedKey: any = undefined;
        let totalDeleted = 0;

        do {
            try {
                console.log(`Querying for account_id: ${account_id}, pageSize: ${pageSize}, lastEvaluatedKey:`, lastEvaluatedKey);

                const params = new QueryCommand({
                    TableName: this.tableName,
                    IndexName: 'account_id-index',
                    KeyConditionExpression: 'account_id = :account_id',
                    ExpressionAttributeValues: { ':account_id': account_id },
                    Limit: pageSize,
                    ExclusiveStartKey: lastEvaluatedKey,
                });

                const result = await this.dynamoDbService.dynamoDBDocumentClient.send(params);
                const items = result.Items ?? [];
                console.log(`Fetched ${items.length} items.`);

                if (items.length === 0 && !lastEvaluatedKey) {
                    console.log('No conversation details found for the provided account ID.');
                    return { message: 'No conversation details found for the provided account ID.' };
                }

                const deleteRequests = items.map(item => ({
                    DeleteRequest: {
                        Key: { id: item.id },
                    },
                }));

                if (deleteRequests.length > 0) {
                    console.log(`Deleting ${deleteRequests.length} items.`);
                    const batchWriteParams = new BatchWriteCommand({
                        RequestItems: {
                            [this.tableName]: deleteRequests,
                        },
                    });
                    await this.dynamoDbService.dynamoDBDocumentClient.send(batchWriteParams);
                    totalDeleted += deleteRequests.length;
                }

                lastEvaluatedKey = result.LastEvaluatedKey;
                console.log('lastEvaluatedKey:', lastEvaluatedKey);
            } catch (error) {
                console.error('Error during deleteConversationDetails:', error);
                throw error;
            }
        } while (lastEvaluatedKey);

        console.log(`Conversation details deleted successfully. Total deleted: ${totalDeleted}`);
        return { message: `Conversation details deleted successfully. Total deleted: ${totalDeleted}` };
    }

    async getConversationDetails(account_id: string, pageSize: number = 25, lastEvaluatedKey?: any) {
        const params = new QueryCommand({
            TableName: this.tableName,
            IndexName: 'account_id-index',
            KeyConditionExpression: 'account_id = :id',
            ExpressionAttributeValues: { ':id': account_id },
            Limit: pageSize,
            ExclusiveStartKey: lastEvaluatedKey,
        });

        const result = await this.dynamoDbService.dynamoDBDocumentClient.send(params);
        return {
            items: result.Items ?? [],
            lastEvaluatedKey: result.LastEvaluatedKey ?? null,
        };
    }

    async searchByUsername(
        businessUserId: string,
        usernamePrefix: string,
        limit: number,
        exclusiveStartKey?: Record<string, any>,
    ) {
        const result = await this.dynamoDbService.dynamoDBDocumentClient.send(
            new QueryCommand({
                TableName: this.tableName,
                IndexName: 'business_user_id-follower_username',
                KeyConditionExpression: 'business_user_id = :businessUserId AND begins_with(follower_username, :prefix)',
                ExpressionAttributeValues: {
                    ':businessUserId': businessUserId,
                    ':prefix': usernamePrefix,
                },
                Limit: limit,
                ExclusiveStartKey: exclusiveStartKey,
            }),
        );

        const ids = (result.Items ?? []).map((item) => item.id as string);
        return {
            items: await this.getConversationDetailsByIds(ids),
            lastEvaluatedKey: result.LastEvaluatedKey ?? null,
        };
    }

    async getConversationDetailsByIds(ids: string[]) {
        const found = new Map<string, Record<string, any>>();
        let pending: Record<string, any>[] = ids.map((id) => ({ id }));

        for (let attempt = 0; pending.length > 0 && attempt < 5; attempt++) {
            if (attempt > 0) {
                await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
            }
            const result = await this.dynamoDbService.dynamoDBDocumentClient.send(
                new BatchGetCommand({
                    RequestItems: { [this.tableName]: { Keys: pending } },
                }),
            );
            for (const item of result.Responses?.[this.tableName] ?? []) {
                found.set(item.id, item);
            }
            pending = result.UnprocessedKeys?.[this.tableName]?.Keys ?? [];
        }

        if (pending.length > 0) {
            throw new Error(`Failed to fetch ${pending.length} conversation details after retries`);
        }

        return ids.flatMap((id) => {
            const item = found.get(id);
            return item ? [item] : [];
        });
    }

    async getConversationDetailsById(conversationId: string) {
        const params = new GetCommand({
            TableName: this.tableName,
            Key: { id: conversationId },
        });

        const result = await this.dynamoDbService.dynamoDBDocumentClient.send(params);
        return result.Item ?? null;
    }
}