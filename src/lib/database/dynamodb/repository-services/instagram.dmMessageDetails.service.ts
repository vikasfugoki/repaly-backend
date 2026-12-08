import { GetCommand, QueryCommand, PutCommand, BatchWriteCommand, BatchGetCommand, UpdateCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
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

    /**
     * Assigns the conversation to `agent`, or unassigns it when `agent` is null.
     * With `onlyIfAssignedTo`, the write happens only while the conversation is
     * still assigned to that agent (used when moving an agent's chats), and
     * returns false instead of throwing when it no longer is.
     */
    async setAssignee(
        conversationId: string,
        agent: { id: string; name: string } | null,
        onlyIfAssignedTo?: string,
    ): Promise<boolean> {
        const now = new Date().toISOString();
        const values: Record<string, any> = {};
        let condition = 'attribute_exists(id)';
        if (onlyIfAssignedTo) {
            condition += ' AND assigned_to = :expected';
            values[':expected'] = onlyIfAssignedTo;
        }

        const update = agent
            ? 'SET assigned_to = :agentId, assigned_to_name = :agentName, assigned_at = :now, assignment_source = :source'
            : 'REMOVE assigned_to, assigned_to_name, assigned_at, assignment_source';
        if (agent) {
            Object.assign(values, {
                ':agentId': agent.id,
                ':agentName': agent.name,
                ':now': now,
                ':source': 'manual',
            });
        }

        try {
            await this.dynamoDbService.dynamoDBDocumentClient.send(
                new UpdateCommand({
                    TableName: this.tableName,
                    Key: { id: conversationId },
                    UpdateExpression: update,
                    ConditionExpression: condition,
                    ExpressionAttributeValues: Object.keys(values).length ? values : undefined,
                }),
            );
            return true;
        } catch (error) {
            if (error instanceof ConditionalCheckFailedException) {
                return false;
            }
            throw error;
        }
    }

    /** Keeps the denormalised name in step after an agent is renamed. */
    async renameAssignee(conversationId: string, agentId: string, name: string): Promise<void> {
        try {
            await this.dynamoDbService.dynamoDBDocumentClient.send(
                new UpdateCommand({
                    TableName: this.tableName,
                    Key: { id: conversationId },
                    UpdateExpression: 'SET assigned_to_name = :name',
                    ConditionExpression: 'assigned_to = :agentId',
                    ExpressionAttributeValues: { ':name': name, ':agentId': agentId },
                }),
            );
        } catch (error) {
            if (!(error instanceof ConditionalCheckFailedException)) {
                throw error;
            }
        }
    }

    /** Ids of every conversation assigned to the agent (sparse `assigned_to-index`). */
    async getConversationIdsAssignedTo(agentId: string): Promise<string[]> {
        const ids: string[] = [];
        let lastEvaluatedKey: Record<string, any> | undefined;
        do {
            const result = await this.dynamoDbService.dynamoDBDocumentClient.send(
                new QueryCommand({
                    TableName: this.tableName,
                    IndexName: 'assigned_to-index',
                    KeyConditionExpression: 'assigned_to = :agentId',
                    ExpressionAttributeValues: { ':agentId': agentId },
                    ExclusiveStartKey: lastEvaluatedKey,
                }),
            );
            for (const item of result.Items ?? []) {
                ids.push(item.id as string);
            }
            lastEvaluatedKey = result.LastEvaluatedKey;
        } while (lastEvaluatedKey);
        return ids;
    }

    async countConversationsAssignedTo(agentId: string): Promise<number> {
        let count = 0;
        let lastEvaluatedKey: Record<string, any> | undefined;
        do {
            const result = await this.dynamoDbService.dynamoDBDocumentClient.send(
                new QueryCommand({
                    TableName: this.tableName,
                    IndexName: 'assigned_to-index',
                    KeyConditionExpression: 'assigned_to = :agentId',
                    ExpressionAttributeValues: { ':agentId': agentId },
                    Select: 'COUNT',
                    ExclusiveStartKey: lastEvaluatedKey,
                }),
            );
            count += result.Count ?? 0;
            lastEvaluatedKey = result.LastEvaluatedKey;
        } while (lastEvaluatedKey);
        return count;
    }
}
