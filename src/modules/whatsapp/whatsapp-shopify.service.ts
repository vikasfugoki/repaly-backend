import { Injectable } from '@nestjs/common';
import { WhatsappBusinessAccountRepositoryService } from '@database/dynamodb/repository-services/whatsapp.business.account.service';
import { WhatsappShopifyConnectionRepositoryService } from '@database/dynamodb/repository-services/whatsapp.shopify.connection.service';
import { ShopifyAuthService } from '../shopify/shopify-auth.service';
import { EnvironmentService } from '../utils/environment/environment.service';
import { createWhatsappState, isSignedByShopify, readWhatsappState } from './whatsapp-shopify';

/**
 * Connects a Shopify store to a WhatsApp number. The Shopify app, the callback
 * URL and the Shopify calls are the Instagram ones (`ShopifyAuthService`); only
 * the `state`, the checks on the callback and the table are its own.
 */
@Injectable()
export class WhatsappShopifyService {
  constructor(
    private readonly shopifyAuthService: ShopifyAuthService,
    private readonly shopifyConnectionRepositoryService: WhatsappShopifyConnectionRepositoryService,
    private readonly whatsappBusinessAccountRepositoryService: WhatsappBusinessAccountRepositoryService,
    private readonly environmentService: EnvironmentService,
  ) {}

  /** The Shopify page where the seller approves the app. */
  getConnectUrl(accountId: string, shop: string) {
    const state = createWhatsappState(accountId, this.shopifySecret());
    return { url: this.shopifyAuthService.buildAuthUrl(shop, state) };
  }

  /**
   * Second half of the connect, with the query Shopify sent to
   * `/shopify/callback`. Throws if anything is wrong, and saves nothing then.
   */
  async completeConnection(query: Record<string, unknown>) {
    const secret = this.shopifySecret();

    const accountId = readWhatsappState(query.state, secret);
    if (!accountId) throw new Error('state is invalid or expired');
    if (!isSignedByShopify(query, secret)) throw new Error('hmac does not match');

    const { shop, code } = query;
    if (typeof shop !== 'string' || typeof code !== 'string') {
      throw new Error('shop or code is missing');
    }
    this.shopifyAuthService.validateShopDomain(shop);

    // The number can be disconnected while the seller is on Shopify's page.
    const account = await this.whatsappBusinessAccountRepositoryService.getAccount(accountId);
    if (!account) throw new Error(`WhatsApp number ${accountId} is not connected`);

    const connection = await this.shopifyAuthService.fetchConnectionDetails(shop, code);
    await this.shopifyConnectionRepositoryService.saveConnection({
      phone_number_id: accountId,
      ...connection,
      token_status: 'active',
    });
  }

  /** Never returns the access token. */
  async getConnection(accountId: string) {
    const connection = await this.shopifyConnectionRepositoryService.getConnection(accountId);
    if (!connection) return { connected: false };
    return {
      connected: true,
      shop_name: connection.shop_name,
      shopify_domain: connection.shopify_domain,
      token_status: connection.token_status,
    };
  }

  /**
   * Removes only our saved connection. The app stays installed in the store,
   * because Instagram may be using the same store.
   */
  async disconnect(accountId: string) {
    await this.shopifyConnectionRepositoryService.deleteConnection(accountId);
    return { success: true, connected: false };
  }

  private shopifySecret() {
    return this.environmentService.getEnvVariable('SHOPIFY_API_SECRET');
  }
}
