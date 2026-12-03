import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { Injectable } from '@nestjs/common';
import { DynamoDBService } from '../dynamodb.service';

export interface WhatsappShopifyConnection {
  phone_number_id: string;
  shopify_shop_id: string;
  /** Always `*.myshopify.com`. Build API URLs from this, never from `shop_name`. */
  shopify_domain: string;
  /** Display name only. */
  shop_name: string;
  access_token: string;
  scopes: string;
  token_status: 'active' | 'expired';
  created_time: string;
  updated_time: string;
}

/**
 * Shopify stores connected to WhatsApp numbers: one row per number, keyed by
 * `phone_number_id`. Instagram and Facebook connections have their own tables.
 */
@Injectable()
export class WhatsappShopifyConnectionRepositoryService {
  private readonly tableName = 'whatsapp_shopify_connection_repository';
  constructor(private readonly dynamoDbService: DynamoDBService) {}

  /** Replaces the number's existing connection, if it has one. */
  async saveConnection(
    connection: Omit<WhatsappShopifyConnection, 'created_time' | 'updated_time'>,
  ) {
    const timestamp = new Date().toISOString();
    await this.dynamoDbService.dynamoDBDocumentClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { ...connection, created_time: timestamp, updated_time: timestamp },
      }),
    );
  }

  async getConnection(
    phone_number_id: string,
  ): Promise<WhatsappShopifyConnection | undefined> {
    const result = await this.dynamoDbService.dynamoDBDocumentClient.send(
      new GetCommand({ TableName: this.tableName, Key: { phone_number_id } }),
    );
    return result.Item as WhatsappShopifyConnection | undefined;
  }

  async deleteConnection(phone_number_id: string) {
    await this.dynamoDbService.dynamoDBDocumentClient.send(
      new DeleteCommand({ TableName: this.tableName, Key: { phone_number_id } }),
    );
  }
}
