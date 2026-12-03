import { GetCommand, QueryCommand, PutCommand, BatchWriteCommand, UpdateCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { Injectable } from '@nestjs/common';
import { DynamoDBService } from '../dynamodb.service';


@Injectable()
export class InstagramFbAccessTokenService {

    private readonly tableName = 'facebook_access_token_repository';
    constructor(private readonly dynamoDbService: DynamoDBService) {}

    // get the details using the id(primary-key ::  instagram account-id)
    async getFacebookDetails(id: string) {
        const params = new GetCommand({
          TableName: this.tableName,
          Key: { id: id },
        });
        return this.dynamoDbService.dynamoDBDocumentClient.send(params);
      }

    async insertFacebookDetails(facebookDetails: Record<string, any>) {
    try {
        const params = new PutCommand({
        TableName: this.tableName,
        Item: facebookDetails,
        });

        await this.dynamoDbService.dynamoDBDocumentClient.send(params);
        console.log(`Facebook details inserted:`, facebookDetails);
        return { success: true, message: 'Facebook details stored successfully' };
    } catch (error) {
        console.error(`Error inserting facebook details:`, error);
        throw new Error('Failed to insert facebook details');
        }
    }

    // Check whether an ID exists in the table
    async isIdPresent(id: string): Promise<boolean> {
        try {
        const result = await this.getFacebookDetails(id);
        console.log(`Checking ID presence for: ${id}`, result);
        return !!result?.Item; // true if Item exists, false otherwise
        } catch (error) {
        console.error(`Error checking ID presence for: ${id}`, error);
        return false;
        }
    }

    /**
     * Claim the next ads sync for this account. Returns the claim time, or null
     * when a sync was already claimed within `minIntervalSeconds`. The conditional
     * write means parallel requests can't all start the same sync.
     */
    async claimAdsSync(id: string, minIntervalSeconds: number): Promise<number | null> {
        const now = Math.floor(Date.now() / 1000);
        try {
          await this.dynamoDbService.dynamoDBDocumentClient.send(
            new UpdateCommand({
              TableName: this.tableName,
              Key: { id },
              UpdateExpression: 'SET ads_synced_at = :now',
              ConditionExpression:
                'attribute_exists(id) AND (attribute_not_exists(ads_synced_at) OR ads_synced_at <= :cutoff)',
              ExpressionAttributeValues: { ':now': now, ':cutoff': now - minIntervalSeconds },
            }),
          );
          return now;
        } catch (error) {
          if (error?.name === 'ConditionalCheckFailedException') return null;
          throw error;
        }
    }

    /** Give up a claim after a failed sync so the next request can retry. */
    async releaseAdsSync(id: string, claimedAt: number): Promise<void> {
        try {
          await this.dynamoDbService.dynamoDBDocumentClient.send(
            new UpdateCommand({
              TableName: this.tableName,
              Key: { id },
              UpdateExpression: 'REMOVE ads_synced_at',
              ConditionExpression: 'ads_synced_at = :claimedAt',
              ExpressionAttributeValues: { ':claimedAt': claimedAt },
            }),
          );
        } catch (error) {
          if (error?.name !== 'ConditionalCheckFailedException') {
            console.error(`Failed to release ads sync claim for ${id}:`, error);
          }
        }
    }

    async deleteAccount(id: string) {
        const params = new DeleteCommand({
          TableName: this.tableName,
          Key: { id },
        });
      
        return this.dynamoDbService.dynamoDBDocumentClient.send(params);
      }
}