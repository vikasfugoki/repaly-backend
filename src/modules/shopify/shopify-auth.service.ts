import { Injectable, ConflictException, HttpException, HttpStatus, ConsoleLogger } from '@nestjs/common';
import { ShopifyAuthController } from './shopify-auth.controller';
import { ShopifyConnectionsRepositoryService } from '@database/dynamodb/repository-services/shopify.connection.service';
import { ShopifyAuthRequest, ShopifyCallbackDto } from '@database/dto/shopify.account.repository.dto';
import { InstagramAccountRepositoryService } from '@database/dynamodb/repository-services/instagram.account.service';

@Injectable()
export class ShopifyAuthService {

  constructor(
    private readonly shopifyConnectionsRepositoryService: ShopifyConnectionsRepositoryService,
    private readonly instagramAccountRepositoryService: InstagramAccountRepositoryService,
  ){}

    async initiateAuth(input: ShopifyAuthRequest & { userId: string }) {
  const { shop, instagramAccountId } = input;

  // state carries IG account to callback
  return { url: this.buildAuthUrl(shop, instagramAccountId) };
}

/** Shopify's approval page for our app. Shared by the Instagram and WhatsApp connects. */
buildAuthUrl(shop: string, state: string): string {
  // validate domain
  this.validateShopDomain(shop);

  return (
    `https://${shop}/admin/oauth/authorize` +
    `?client_id=${process.env.SHOPIFY_API_KEY}` +
    `&scope=read_orders,read_customers,read_products` +
    `&redirect_uri=${process.env.SHOPIFY_REDIRECT_URI}` +
    `&state=${state}`
  );
}

validateShopDomain(shop: string): void {
  const shopRegex = /^[a-zA-Z0-9][a-zA-Z0-9\-]*\.myshopify\.com$/;
  if (!shopRegex.test(shop)) {
    throw new HttpException('Invalid Shopify store domain', HttpStatus.BAD_REQUEST);
  }
}

async handleCallback(input: ShopifyCallbackDto): Promise<{ success: boolean }> {
  const { code, shop, state: instagramAccountId, hmac } = input;

  // Step 1 — verify HMAC (security)
//   this.verifyHmac({ code, shop, state: instagramAccountId }, hmac);

  // Steps 2 and 3 — token and shop details
  const connection = await this.fetchConnectionDetails(shop, code);

  // Step 4 — save to DynamoDB
  await this.shopifyConnectionsRepositoryService.add_shopify_connection({
    instagram_account_id: instagramAccountId,
    ...connection,
    token_status: 'active',
  });

  // step 5 - save to instagram account's connected platforms (TODO)
  this.instagramAccountRepositoryService.updateAccountDetails({
    id: instagramAccountId,
    is_shopify_connected: true,
  });

  return { success: true };
}

/**
 * Turns the callback's one-time `code` into an access token and reads the shop's
 * details. Shared by the Instagram and WhatsApp connects; each one saves the
 * result in its own table.
 */
async fetchConnectionDetails(shop: string, code: string) {
  // Step 2 — exchange code for access token
  const tokenResponse = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: process.env.SHOPIFY_API_KEY,
      client_secret: process.env.SHOPIFY_API_SECRET,
      code,
    }),
  });
  const { access_token } = await tokenResponse.json();
  console.log("access_token:", access_token);

  // Step 3 — fetch shop details + scopes in parallel
  const [shopResponse, scopesResponse] = await Promise.all([
    fetch(`https://${shop}/admin/api/2024-01/shop.json`, {
      headers: { 'X-Shopify-Access-Token': access_token },
    }).then((r) => r.json()),

    fetch(`https://${shop}/admin/oauth/access_scopes.json`, {
      headers: { 'X-Shopify-Access-Token': access_token },
    }).then((r) => r.json()),
  ]);

  const scopes: string = scopesResponse.access_scopes
    .map((s: { handle: string }) => s.handle)
    .join(',');

  console.log("shop_id:", String(shopResponse.shop.id));
  console.log("shop name:", shopResponse.shop.name);

  return {
    shopify_shop_id: String(shopResponse.shop.id),
    shopify_domain: shopResponse.shop.myshopify_domain as string,
    shop_name: shopResponse.shop.name as string,
    access_token: access_token as string,
    scopes,
  };
}

}