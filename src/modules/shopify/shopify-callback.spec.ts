import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHmac } from 'crypto';
import * as request from 'supertest';

// Jest does not know the `@database` path alias, and no test here should reach DynamoDB.
jest.mock('@database/dynamodb/repository-services/user.service', () => ({ UserRepositoryService: class UserRepositoryService {} }), { virtual: true });
jest.mock('@database/dynamodb/repository-services/shopify.connection.service', () => ({ ShopifyConnectionsRepositoryService: class ShopifyConnectionsRepositoryService {} }), { virtual: true });
jest.mock('@database/dynamodb/repository-services/instagram.account.service', () => ({ InstagramAccountRepositoryService: class InstagramAccountRepositoryService {} }), { virtual: true });
jest.mock('@database/dynamodb/repository-services/whatsapp.shopify.connection.service', () => ({ WhatsappShopifyConnectionRepositoryService: class WhatsappShopifyConnectionRepositoryService {} }), { virtual: true });
jest.mock('@database/dynamodb/repository-services/whatsapp.business.account.service', () => ({ WhatsappBusinessAccountRepositoryService: class WhatsappBusinessAccountRepositoryService {} }), { virtual: true });
jest.mock('@database/dto/shopify.account.repository.dto', () => ({ ShopifyAuthRequest: class ShopifyAuthRequest {}, ShopifyCallbackDto: class ShopifyCallbackDto {} }), { virtual: true });
jest.mock('../auth/instagram-ownership.guard', () => ({ InstagramOwnershipGuard: class InstagramOwnershipGuard {} }));

import { UserRepositoryService } from '@database/dynamodb/repository-services/user.service';
import { ShopifyConnectionsRepositoryService } from '@database/dynamodb/repository-services/shopify.connection.service';
import { InstagramAccountRepositoryService } from '@database/dynamodb/repository-services/instagram.account.service';
import { WhatsappShopifyConnectionRepositoryService } from '@database/dynamodb/repository-services/whatsapp.shopify.connection.service';
import { WhatsappBusinessAccountRepositoryService } from '@database/dynamodb/repository-services/whatsapp.business.account.service';
import { EnvironmentService } from '../utils/environment/environment.service';
import { createWhatsappState } from '../whatsapp/whatsapp-shopify';
import { WhatsappShopifyService } from '../whatsapp/whatsapp-shopify.service';
import { ShopifyAuthController } from './shopify-auth.controller';
import { ShopifyAuthService } from './shopify-auth.service';

const SECRET = 'test-secret';
const SHOP = 'mystore.myshopify.com';
const INSTAGRAM_ID = '17840000000000001';
const WHATSAPP_ID = '100000000000001';
const SHOP_DETAILS = {
  shopify_shop_id: '55',
  shopify_domain: SHOP,
  shop_name: 'My Store',
  access_token: 'shop-token',
  scopes: 'read_orders,read_customers,read_products',
  token_status: 'active',
};

/** The query Shopify would send, signed the way Shopify signs it. */
function signed(query: Record<string, string>) {
  const message = Object.keys(query)
    .sort()
    .map((key) => `${key}=${query[key]}`)
    .join('&');
  return { ...query, hmac: createHmac('sha256', SECRET).update(message).digest('hex') };
}

describe('Shopify connect', () => {
  let app: INestApplication;
  let fetchMock: jest.SpiedFunction<typeof fetch>;
  const envBefore = { ...process.env };
  const instagramConnections = { add_shopify_connection: jest.fn(async () => ({})) };
  const instagramAccounts = { updateAccountDetails: jest.fn(async () => ({})) };
  const whatsappConnections = { saveConnection: jest.fn(async () => undefined) };
  const whatsappAccounts = {
    getAccount: jest.fn(async (): Promise<object | undefined> => ({ id: WHATSAPP_ID })),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    Object.assign(process.env, {
      SHOPIFY_API_KEY: 'test-key',
      SHOPIFY_API_SECRET: SECRET,
      SHOPIFY_REDIRECT_URI: 'https://api.example.com/shopify/callback',
      FRONTEND_URL: 'https://app.example.com',
    });

    const replies: Record<string, object> = {
      [`https://${SHOP}/admin/oauth/access_token`]: { access_token: 'shop-token' },
      [`https://${SHOP}/admin/api/2024-01/shop.json`]: {
        shop: { id: 55, name: 'My Store', myshopify_domain: SHOP },
      },
      [`https://${SHOP}/admin/oauth/access_scopes.json`]: {
        access_scopes: [
          { handle: 'read_orders' },
          { handle: 'read_customers' },
          { handle: 'read_products' },
        ],
      },
    };
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (url) => new Response(JSON.stringify(replies[String(url)])));
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const module = await Test.createTestingModule({
      controllers: [ShopifyAuthController],
      providers: [
        ShopifyAuthService,
        WhatsappShopifyService,
        { provide: UserRepositoryService, useValue: {} },
        { provide: ShopifyConnectionsRepositoryService, useValue: instagramConnections },
        { provide: InstagramAccountRepositoryService, useValue: instagramAccounts },
        { provide: WhatsappShopifyConnectionRepositoryService, useValue: whatsappConnections },
        { provide: WhatsappBusinessAccountRepositoryService, useValue: whatsappAccounts },
        {
          provide: EnvironmentService,
          useValue: { getEnvVariable: (name: string) => process.env[name] },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
    process.env = { ...envBefore };
  });

  const callback = (query: Record<string, string>) =>
    request(app.getHttpServer()).get('/shopify/callback').query(query);

  describe('Instagram', () => {
    it('builds the same Shopify URL as before', async () => {
      const result = await app.get(ShopifyAuthService).initiateAuth({
        shop: SHOP,
        instagramAccountId: INSTAGRAM_ID,
        userId: 'user-1',
      });
      expect(result).toEqual({
        url:
          `https://${SHOP}/admin/oauth/authorize?client_id=test-key` +
          '&scope=read_orders,read_customers,read_products' +
          '&redirect_uri=https://api.example.com/shopify/callback' +
          `&state=${INSTAGRAM_ID}`,
      });
    });

    it('saves the store in the Instagram table only', async () => {
      const response = await callback({
        code: 'one-time',
        shop: SHOP,
        state: INSTAGRAM_ID,
        hmac: 'not-checked',
      });

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(
        'https://app.example.com/dashboard?shopify=connected',
      );
      expect(instagramConnections.add_shopify_connection).toHaveBeenCalledWith({
        instagram_account_id: INSTAGRAM_ID,
        ...SHOP_DETAILS,
      });
      expect(instagramAccounts.updateAccountDetails).toHaveBeenCalledWith({
        id: INSTAGRAM_ID,
        is_shopify_connected: true,
      });
      expect(whatsappConnections.saveConnection).not.toHaveBeenCalled();
    });

    it('exchanges the code with the app credentials', async () => {
      await callback({ code: 'one-time', shop: SHOP, state: INSTAGRAM_ID, hmac: 'x' });

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(`https://${SHOP}/admin/oauth/access_token`);
      expect(JSON.parse(String(init?.body))).toEqual({
        client_id: 'test-key',
        client_secret: SECRET,
        code: 'one-time',
      });
    });
  });

  describe('WhatsApp', () => {
    const failedPage = 'https://app.example.com/dashboard?shopify=failed&platform=whatsapp';
    const goodQuery = () => ({
      code: 'one-time',
      host: 'YWRtaW4uc2hvcGlmeS5jb20',
      shop: SHOP,
      state: createWhatsappState(WHATSAPP_ID, SECRET),
      timestamp: '1764750000',
    });

    it('puts a signed state in the Shopify URL', () => {
      const { url } = app.get(WhatsappShopifyService).getConnectUrl(WHATSAPP_ID, SHOP);
      expect(url).toContain(`https://${SHOP}/admin/oauth/authorize?client_id=test-key`);
      expect(new URL(url).searchParams.get('state')).toMatch(/^wa\./);
    });

    it('rejects a domain that is not a Shopify store', () => {
      const service = app.get(WhatsappShopifyService);
      for (const shop of ['mystore.com', 'evil.com/x.myshopify.com', '', undefined]) {
        expect(() => service.getConnectUrl(WHATSAPP_ID, shop as string)).toThrow(
          'Invalid Shopify store domain',
        );
      }
    });

    it('saves the store in the WhatsApp table only', async () => {
      const response = await callback(signed(goodQuery()));

      expect(response.headers.location).toBe(
        'https://app.example.com/dashboard?shopify=connected&platform=whatsapp',
      );
      expect(whatsappConnections.saveConnection).toHaveBeenCalledWith({
        phone_number_id: WHATSAPP_ID,
        ...SHOP_DETAILS,
      });
      expect(instagramConnections.add_shopify_connection).not.toHaveBeenCalled();
      expect(instagramAccounts.updateAccountDetails).not.toHaveBeenCalled();
    });

    it.each([
      ['hmac is wrong', () => ({ ...signed(goodQuery()), hmac: 'a'.repeat(64) })],
      ['hmac is missing', () => goodQuery()],
      ['a value was changed after signing', () => ({ ...signed(goodQuery()), code: 'other' })],
      [
        'state was signed with another secret',
        () => signed({ ...goodQuery(), state: createWhatsappState(WHATSAPP_ID, 'other') }),
      ],
      ['state is only the prefix', () => signed({ ...goodQuery(), state: 'wa.' })],
      ['shop is not a Shopify domain', () => signed({ ...goodQuery(), shop: 'evil.com' })],
    ])('saves nothing when %s', async (_name, query) => {
      const response = await callback(query());

      expect(response.headers.location).toBe(failedPage);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(whatsappConnections.saveConnection).not.toHaveBeenCalled();
      expect(instagramConnections.add_shopify_connection).not.toHaveBeenCalled();
    });

    it('saves nothing when state is older than 10 minutes', async () => {
      const query = signed(goodQuery());
      const now = Date.now();
      jest.spyOn(Date, 'now').mockReturnValue(now + 11 * 60 * 1000);

      const response = await callback(query);

      expect(response.headers.location).toBe(failedPage);
      expect(whatsappConnections.saveConnection).not.toHaveBeenCalled();
    });

    it('saves nothing when the number was disconnected meanwhile', async () => {
      whatsappAccounts.getAccount.mockResolvedValueOnce(undefined);

      const response = await callback(signed(goodQuery()));

      expect(response.headers.location).toBe(failedPage);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
