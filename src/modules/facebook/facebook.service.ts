import { Injectable } from '@nestjs/common';
import { FacebookMediaRepositoryService } from '@database/dynamodb/repository-services/facebook.media.service';
import { FacebookAccountRepositoryService } from '@database/dynamodb/repository-services/facebook.account.service';
import { FacebookAccountLinkingRepositoryService } from '@database/dynamodb/repository-services/facebook.account.linking.service';
import { FacebookApiService } from '../utils/facebook/api.service';
import { GoogleUserRepositoryService } from '@database/dynamodb/repository-services/google.user.service';
import { FacebookUserRepositoryService } from '@database/dynamodb/repository-services/facebook.user.service';
import { FacebookShopifyConnectionsRepositoryService } from '@database/dynamodb/repository-services/facebook.shopify.connection.service';
import { ShopifyApiService } from '../utils/shopify/api.service';
import {
  normalizeFacebookPost,
  presentFacebookMedia,
} from './facebook-post.mapper';

/**
 * Business logic for Facebook post automation settings (get / store) plus the
 * post-list / ingestion / Page-connect flows the frontend needs.
 * Faithful mirror of the Instagram post-automation methods in
 * InstagramAccountService — same data model (`ai_enabled`, `tag_and_value_pair`)
 * with the per-post settings living on the media record and the account-level
 * defaults living on the Facebook Page (account) record.
 */
@Injectable()
export class FacebookAccountService {
  constructor(
    private readonly facebookMediaRepositoryService: FacebookMediaRepositoryService,
    private readonly facebookAccountRepositoryService: FacebookAccountRepositoryService,
    private readonly facebookAccountLinkingRepository: FacebookAccountLinkingRepositoryService,
    private readonly facebookApiService: FacebookApiService,
    private readonly googleUserRepository: GoogleUserRepositoryService,
    private readonly facebookUserRepository: FacebookUserRepositoryService,
    private readonly facebookShopifyConnectionsRepositoryService: FacebookShopifyConnectionsRepositoryService,
    private readonly shopifyApiService: ShopifyApiService,
  ) { }

  // ---------------------------------------------------------------------------
  // Per-post (media) automation
  // ---------------------------------------------------------------------------

  /**
   * Store automation settings for a single Facebook post. Only
   * `{ tag_and_value_pair, reply_to_all, hide_negative }` are persisted, with
   * `tag_and_value_pair` normalized (post-level: each pair also carries
   * `is_shopify_enabled` + `shopify_data`) and the two flags coerced to strict
   * booleans.
   */
  async addFacebookMediaAutomation(
    mediaId: string,
    input: Record<string, any>,
  ) {
    try {
      console.log('received input:', input);
      if (input === undefined || input === null) {
        throw new Error('Input is undefined or null');
      }
      return await this.facebookMediaRepositoryService.updateMediaDetails({
        id: mediaId,
        tag_and_value_pair: this.normalizeMediaTagAndValuePair(
          input.tag_and_value_pair,
        ),
        reply_to_all: input.reply_to_all === true,
        hide_negative: input.hide_negative === true,
      });
    } catch (error) {
      console.error(
        `Error inserting automation details for ${mediaId}:`,
        error,
      );
      throw error;
    }
  }

  /**
   * Turn off automation for a single Facebook post by removing
   * `tag_and_value_pair`, `reply_to_all`, `hide_negative` and `ai_enabled` from its row.
   * Throws an error with `code = 'MEDIA_NOT_FOUND'` if the row doesn't exist.
   */
  async removeFacebookMediaAutomation(mediaId: string) {
    try {
      return await this.facebookMediaRepositoryService.removeMediaAttributes(
        mediaId,
        ['tag_and_value_pair', 'reply_to_all', 'hide_negative', 'ai_enabled'],
      );
    } catch (error) {
      if ((error as any)?.name === 'ConditionalCheckFailedException') {
        const notFound = new Error(`Media ${mediaId} not found`);
        (notFound as any).code = 'MEDIA_NOT_FOUND';
        throw notFound;
      }
      console.error(`Error removing automation for ${mediaId}:`, error);
      throw error;
    }
  }

  /** Store the response-type / config for a single Facebook post. */
  async updateMediaResponseTypeOnTable(
    mediaId: string,
    response: Record<string, any>,
  ) {
    try {
      console.log('received input:', response);
      if (!response) {
        throw new Error('Input is undefined or null');
      }
      response['id'] = mediaId;
      return await this.facebookMediaRepositoryService.updateMediaDetails(
        response,
      );
    } catch (error) {
      console.error(`Error inserting response details for ${mediaId}:`, error);
      throw error;
    }
  }

  /**
   * Fetch the post-level automation settings for a single Facebook post.
   * Scoped to the media record, plus a derived `is_automated` flag:
   * `{ tag_and_value_pair, reply_to_all, hide_negative, is_automated }`.
   * Each `tag_and_value_pair` entry carries the post-level Shopify selection
   * (`is_shopify_enabled` + `shopify_data`).
   */
  async getMediaResponseTypeFromTable(mediaId: string) {
    try {
      const response =
        await this.facebookMediaRepositoryService.getMedia(mediaId);
      const item = response?.Item;
      const settings = {
        tag_and_value_pair: this.normalizeMediaTagAndValuePair(
          item?.tag_and_value_pair,
        ),
        reply_to_all: item?.reply_to_all === true,
        hide_negative: item?.hide_negative === true,
      };
      return { ...settings, is_automated: this.isAutomatedPost(settings) };
    } catch (error) {
      console.error(`Error getting media details for media ${mediaId}:`, error);
      throw error;
    }
  }

  /** Fetch only the keyword tag/value trigger pairs for a post. */
  async getTagAndValuePairFromTable(mediaId: string) {
    const response =
      await this.facebookMediaRepositoryService.getMedia(mediaId);
    const tagAndValuePair = response?.Item?.tag_and_value_pair ?? {};
    return tagAndValuePair;
  }

  /** Fetch the AI-enabled flags for a post. */
  async getAIEnabledInfoFromTable(mediaId: string) {
    const response =
      await this.facebookMediaRepositoryService.getMedia(mediaId);
    return {
      positive_comments: response?.Item?.positive_comments ?? false,
      negative_comments: response?.Item?.negative_comments ?? false,
      inquiries: response?.Item?.inquiries ?? {},
      lead: response?.Item?.lead ?? false,
      potential_buyers: response?.Item?.potential_buyers ?? false,
    };
  }

  // ---------------------------------------------------------------------------
  // Post list + ingestion
  // ---------------------------------------------------------------------------

  /**
   * Return all stored posts for a Page (sorted newest-first) with a derived
   * `is_automated` flag. Reads from `facebook_media_repository` only — does not
   * hit the Graph API. Mirrors getInstagramMediaFromTable.
   */
  async getFacebookMediaFromTable(accountId: string) {
    try {
      const response =
        await this.facebookMediaRepositoryService.getMediaByAccountId(accountId);
      const items = response?.Items || [];

      if (Array.isArray(items)) {
        return items
          .sort(
            (a, b) =>
              new Date(b.timestamp || 0).getTime() -
              new Date(a.timestamp || 0).getTime(),
          )
          .map((item) => ({
            ...presentFacebookMedia(item),
            is_automated: this.isAutomatedPost(item),
          }));
      }

      console.warn('Unexpected response type, expected an array:', response);
      return [];
    } catch (error) {
      console.error(`Error getting media details for ${accountId}:`, error);
      throw error;
    }
  }

  /**
   * Fetch the Page's recent posts from the Graph API and upsert them into
   * `facebook_media_repository`. Partial update keeps automation settings
   * intact. Mirrors updateAccountMediaOnTable.
   */
  async updateAccountMediaOnTable(accountId: string) {
    try {
      console.log(`Updating media for accountId: ${accountId}`);

      const account =
        await this.facebookAccountRepositoryService.getAccount(accountId);
      if (!account) throw new Error('Account not found');
      if (!account.access_token) throw new Error('Page access token not found');

      const posts = await this.facebookApiService.getAllPagePosts(
        accountId,
        account.access_token,
      );

      if (!posts || posts.length === 0) {
        console.warn(`No posts found for accountId: ${accountId}`);
        return [];
      }

      for (const post of posts) {
        const media = normalizeFacebookPost(post, accountId);
        await this.facebookMediaRepositoryService.updateMediaDetails(media);
      }

      console.log('media fetched and inserted successfully.');
      return { success: true, message: 'Media updated successfully' };
    } catch (error) {
      console.error(`Error updating media for ${accountId}:`, error);
      return { success: false, message: 'Error updating media in the table' };
    }
  }

  // ---------------------------------------------------------------------------
  // Page connection (onboarding)
  // ---------------------------------------------------------------------------

  /**
   * Pull the Pages the user manages from the Graph API (using a USER access
   * token the frontend obtained via Facebook Login) and upsert them into
   * `facebook_account_repository` against the authenticated influex user.
   * Uses a partial update so re-connecting never wipes a Page's automation
   * defaults. Page access tokens are stored but never returned to the client.
   */
  async connectPages(
    providerUserId: string,
    loginSource: 'google' | 'facebook',
    userAccessToken: string,
  ) {
    if (!userAccessToken) {
      throw new Error('access_token is required to connect Facebook pages');
    }

    const influexUserId = await this.resolveInfluexUserId(
      providerUserId,
      loginSource,
    );
    if (!influexUserId) {
      throw new Error('User not found');
    }

    // CRITICAL: exchange the short-lived user token for a long-lived one FIRST.
    // Page tokens derived from a long-lived user token never expire; deriving
    // them from a short-lived token is what caused the "session expired"
    // (OAuthException 190) failures. Fall back to the raw token only if the
    // exchange itself fails, so a transient error still connects (degraded).
    let longLivedUserToken = userAccessToken;
    let userTokenExpiresAt: string | null = null;
    try {
      const exchanged =
        await this.facebookApiService.exchangeForLongLivedUserToken(
          userAccessToken,
        );
      longLivedUserToken = exchanged.access_token;
      userTokenExpiresAt = new Date(
        Date.now() + exchanged.expires_in * 1000,
      ).toISOString();
    } catch (err) {
      console.warn(
        'Long-lived token exchange failed; using short-lived token (page tokens may expire):',
        (err as Error).message,
      );
    }

    const pages =
      await this.facebookApiService.getUserPages(longLivedUserToken);

    const connected: Array<Record<string, any>> = [];
    for (const page of pages) {
      // Check whether this Page is already connected under a different influex
      // user (e.g. a different gmail login). If so, don't steal ownership by
      // overwriting `user_id` — just link this user as a secondary user,
      // mirroring how Instagram accounts are shared across multiple users.
      const existingAccount =
        await this.facebookAccountRepositoryService.getAccount(page.id);

      if (existingAccount?.user_id && existingAccount.user_id !== influexUserId) {
        await this.facebookAccountLinkingRepository.addLink(
          influexUserId,
          page.id,
        );
        // Still refresh the page token / user token bookkeeping so the page
        // stays healthy, but leave the original owner's `user_id` intact.
        await this.facebookAccountRepositoryService.updateAccountDetails({
          id: page.id,
          access_token: page.access_token,
          user_access_token: longLivedUserToken,
          user_token_expires_at: userTokenExpiresAt,
          token_status: 'active',
        });
      } else {
        await this.facebookAccountRepositoryService.updateAccountDetails({
          id: page.id,
          user_id: influexUserId,
          access_token: page.access_token,
          // Kept for re-deriving page tokens later (refresh endpoint) and for
          // surfacing token health to the frontend.
          user_access_token: longLivedUserToken,
          user_token_expires_at: userTokenExpiresAt,
          token_status: 'active',
          name: page.name,
          category: page.category ?? null,
          picture: page?.picture?.data?.url ?? null,
        });
      }

      // Subscribe the Page to our app's webhooks so Meta delivers its comment
      // and Messenger (live inbox) events to the ingress Lambda. Non-fatal: a transient failure
      // here must not break an otherwise-good connection or skip later pages.
      try {
        const subscribed = await this.facebookApiService.subscribePageToApp(
          page.id,
          page.access_token,
        );
        if (!subscribed) {
          console.warn(
            `Page ${page.id} subscribed_apps did not return success`,
          );
        }
      } catch (err) {
        console.warn(
          `Failed to subscribe page ${page.id} to webhooks (non-fatal):`,
          (err as Error).message,
        );
      }

      connected.push({
        id: page.id,
        name: page.name,
        category: page.category ?? null,
        picture: page?.picture?.data?.url ?? null,
      });
    }

    return { success: true, count: connected.length, pages: connected };
  }

  /**
   * List the Facebook Pages connected to the authenticated user. Page access
   * tokens are stripped from the response.
   */
  async getConnectedPages(
    providerUserId: string,
    loginSource: 'google' | 'facebook',
  ) {
    const influexUserId = await this.resolveInfluexUserId(
      providerUserId,
      loginSource,
    );
    if (!influexUserId) return [];

    // Pages this user owns directly (they ran the original connect flow).
    const directPages =
      await this.facebookAccountRepositoryService.getAccountDetailsByUserId(
        influexUserId,
      );

    // Pages this user was linked to as a secondary user (the Page was already
    // owned by a different influex user when they connected).
    const linkedIds =
      await this.facebookAccountLinkingRepository.getLinkedAccountIds(
        influexUserId,
      );
    const linkedPages = await Promise.all(
      linkedIds.map((id) => this.facebookAccountRepositoryService.getAccount(id)),
    );

    const seen = new Set<string>();
    const pages = [...directPages, ...linkedPages].filter(
      (p): p is Record<string, any> => {
        if (!p) return false;
        if (seen.has(p.id)) return false;
        seen.add(p.id);
        return true;
      },
    );

    return pages.map((p) => ({
      id: p.id,
      name: p.name,
      category: p.category ?? null,
      picture: p.picture ?? null,
      // `expired` => the page token is dead; the frontend should prompt the
      // user to reconnect (re-run pages/connect with a fresh login token).
      token_status: p.token_status ?? 'active',
      needs_reconnect: (p.token_status ?? 'active') === 'expired',
      // Shopify integration is not yet supported for Facebook Pages.
      // The field is included so the frontend can read it consistently;
      // it will be false until the feature is built.
      is_shopify_connected: p.is_shopify_connected ?? false,
    }));
  }

  /**
   * Flag a Page as having a dead token so the frontend can prompt a reconnect.
   * Called when a Graph call returns OAuthException 190. Best-effort.
   */
  async markPageTokenExpired(accountId: string) {
    try {
      await this.facebookAccountRepositoryService.updateAccountDetails({
        id: accountId,
        token_status: 'expired',
      });
    } catch (err) {
      console.warn(
        `Failed to mark page ${accountId} token expired:`,
        (err as Error).message,
      );
    }
  }

  /**
   * Disconnect a Facebook Page: removes all of its stored posts from
   * `facebook_media_repository` and deletes the Page record (and its stored
   * Page access token + automation defaults) from `facebook_account_repository`.
   */
  async disconnectPage(accountId: string) {
    try {
      // Read the Page token BEFORE deleting the record so we can tell Meta to
      // stop sending this Page's webhooks. Non-fatal: a failed unsubscribe must
      // not block the disconnect (the record is going away regardless).
      const account =
        await this.facebookAccountRepositoryService.getAccount(accountId);
      const pageToken = account?.access_token;
      if (pageToken) {
        try {
          await this.facebookApiService.unsubscribePageFromApp(
            accountId,
            pageToken,
          );
        } catch (err) {
          console.warn(
            `Failed to unsubscribe page ${accountId} from webhooks (non-fatal):`,
            (err as Error).message,
          );
        }
      }

      await this.facebookMediaRepositoryService.deleteAccount(accountId);
      await this.facebookAccountRepositoryService.deleteAccount(accountId);
      return {
        success: true,
        message: `Disconnected facebook page ${accountId}`,
      };
    } catch (error) {
      console.error(`Error disconnecting page ${accountId}:`, error);
      throw error;
    }
  }

  /** Resolve the influex user id behind a provider (google/facebook) login. */
  private async resolveInfluexUserId(
    providerUserId: string,
    loginSource: 'google' | 'facebook',
  ): Promise<string | undefined> {
    if (loginSource === 'google') {
      return (await this.googleUserRepository.getGoogleUser(providerUserId)).Item
        ?.user_id;
    }
    if (loginSource === 'facebook') {
      return (await this.facebookUserRepository.getFacebookUser(providerUserId))
        .Item?.user_id;
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Account-level (Facebook Page) automation defaults
  // ---------------------------------------------------------------------------

  /** Fetch the account-level automation defaults for a Facebook Page. */
  async getAccountPostAutomation(accountId: string) {
    try {
      const items =
        await this.facebookAccountRepositoryService.getAccount(accountId);
      console.log('account details:', items);

      if (!items) {
        throw new Error(`Account not found: ${accountId}`);
      }
      const result = {
        tag_and_value_pair: this.normalizeTagAndValuePair(
          items.tag_and_value_pair,
        ),
        ai_enabled: items.ai_enabled,
        reply_to_all: items.reply_to_all === true,
        hide_negative: items.hide_negative === true,
      };
      return result;
    } catch (error) {
      console.log(
        `Failed to fetch the account level automation ${accountId}:`,
        error,
      );
      throw error;
    }
  }

  /**
   * Core trigger-pair shape shared by both automation levels. The payload is an
   * array of trigger pairs; each pair's `tag` defaults to `[]`, `value`/`dm`
   * default to `''` whenever missing or the wrong type.
   */
  private normalizeBaseTagAndValuePair(input: any) {
    const pairs = Array.isArray(input) ? input : [];
    return pairs.map((pair) => ({
      tag: Array.isArray(pair?.tag) ? pair.tag : [],
      value: typeof pair?.value === 'string' ? pair.value : '',
      dm: typeof pair?.dm === 'string' ? pair.dm : '',
    }));
  }

  /**
   * Account-level (Page) variant of the trigger-pair payload. Core shape plus
   * the per-pair `product_from_caption` flag (coerced to a strict boolean) that
   * only exists on the Page-level automation defaults — not on individual posts.
   * When no product is captured from the caption, the pair's own `dm` is used.
   */
  private normalizeTagAndValuePair(input: any) {
    const pairs = Array.isArray(input) ? input : [];
    return this.normalizeBaseTagAndValuePair(input).map((pair, index) => ({
      ...pair,
      product_from_caption: pairs[index]?.product_from_caption === true,
    }));
  }

  /**
   * Post-level (media) variant of the trigger-pair payload. Core shape plus the
   * per-pair Shopify product selection that only exists on individual posts
   * (not on the Page-level automation defaults):
   *   - `is_shopify_enabled` is coerced to a strict boolean.
   *   - `shopify_data` is normalized to `{ products: [{ id, title, image }] }`
   *     (see `normalizeShopifyData`).
   */
  private normalizeMediaTagAndValuePair(input: any) {
    const pairs = Array.isArray(input) ? input : [];
    return this.normalizeBaseTagAndValuePair(input).map((pair, index) => ({
      ...pair,
      is_shopify_enabled: pairs[index]?.is_shopify_enabled === true,
      shopify_data: this.normalizeShopifyData(pairs[index]?.shopify_data),
    }));
  }

  /**
   * Normalize a per-pair `shopify_data` payload to `{ products: [...] }`, where
   * each product keeps only `{ id, title, image }`. `id` is coerced to a string
   * (Shopify sends both bare numeric ids and `gid://shopify/Product/...` gids);
   * products without an id are dropped.
   */
  private normalizeShopifyData(input: any) {
    const products = Array.isArray(input?.products) ? input.products : [];
    return {
      products: products
        .map((product: any) => ({
          id:
            typeof product?.id === 'string'
              ? product.id
              : product?.id != null
                ? String(product.id)
                : '',
          title: typeof product?.title === 'string' ? product.title : '',
          image: typeof product?.image === 'string' ? product.image : '',
        }))
        .filter((product: { id: string }) => product.id !== ''),
    };
  }

  /** Store the account-level automation defaults for a Facebook Page. */
  async putAccountPostAutomation(
    accountId: string,
    input: Record<string, any>,
  ) {
    try {
      return await this.facebookAccountRepositoryService.updateAccountDetails({
        id: accountId,
        ai_enabled: input.ai_enabled,
        tag_and_value_pair: this.normalizeTagAndValuePair(
          input.tag_and_value_pair,
        ),
        reply_to_all: input.reply_to_all === true,
        hide_negative: input.hide_negative === true,
      });
    } catch (error) {
      console.log(
        `Failed to Put the account level automation ${accountId}:`,
        error,
      );
      throw error;
    }
  }

  /**
   * Turn off account-level automation for a Facebook Page by removing
   * `tag_and_value_pair`, `reply_to_all`, `hide_negative` and `ai_enabled` from its row.
   * Throws an error with `code = 'ACCOUNT_NOT_FOUND'` if the row doesn't exist.
   */
  async removeAccountPostAutomation(accountId: string) {
    try {
      return await this.facebookAccountRepositoryService.removeAccountAttributes(
        accountId,
        ['tag_and_value_pair', 'reply_to_all', 'hide_negative', 'ai_enabled'],
      );
    } catch (error) {
      if ((error as any)?.name === 'ConditionalCheckFailedException') {
        const notFound = new Error(`Account ${accountId} not found`);
        (notFound as any).code = 'ACCOUNT_NOT_FOUND';
        throw notFound;
      }
      console.log(
        `Failed to remove the account level automation ${accountId}:`,
        error,
      );
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Shopify (product search) — mirror of InstagramAccountService
  // ---------------------------------------------------------------------------

  /**
   * Shopify connection status for a Facebook Page.
   * Mirrors `InstagramAccountService.getShopifyConnection`, reading the
   * `facebook_shopify_connection_repository` table (PK `facebook_account_id`).
   */
  async getShopifyConnection(accountId: string) {
    try {
      const connection =
        await this.facebookShopifyConnectionsRepositoryService.getShopifyConnection(
          accountId,
        );

      if (
        !connection?.access_token ||
        (!connection?.shop_name && !connection?.shopify_domain)
      ) {
        throw Object.assign(
          new Error(`Shopify is not connected for account ${accountId}`),
          { code: 'SHOPIFY_NOT_CONNECTED' },
        );
      }

      return {
        shop_name: connection.shop_name || connection.shopify_domain,
      };
    } catch (error) {
      if (error instanceof Error && (error as any).code === 'SHOPIFY_NOT_CONNECTED')
        throw error;
      console.error(
        `Failed to fetch the shopify connection for account ${accountId}:`,
        error,
      );
      throw error;
    }
  }

  /**
   * Live product search against the Page's connected Shopify store.
   * Read-only proxy — nothing is persisted. Accepts either `sku` or
   * `title` / `product_name` in the request body (see `ShopifyApiService`).
   * Mirrors `InstagramAccountService.getShopifySearch`.
   */
  async getShopifySearch(accountId: string, query: Record<string, any>) {
    try {
      const connection =
        await this.facebookShopifyConnectionsRepositoryService.getShopifyConnection(
          accountId,
        );

      if (
        !connection?.access_token ||
        (!connection?.shop_name && !connection?.shopify_domain)
      ) {
        throw Object.assign(
          new Error(`Shopify is not connected for account ${accountId}`),
          { code: 'SHOPIFY_NOT_CONNECTED' },
        );
      }

      const shopName = connection.shop_name || connection.shopify_domain;
      return await this.shopifyApiService.searchProducts(
        shopName,
        connection.access_token,
        query,
      );
    } catch (error) {
      if (error instanceof Error && (error as any).code === 'SHOPIFY_NOT_CONNECTED')
        throw error;
      console.error(
        `Failed to search shopify products for account ${accountId}:`,
        error,
      );
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /**
   * A post/Page counts as "automated" when any automation lever is engaged:
   * `hide_negative` is on, `reply_to_all` is on, or there is at least one
   * keyword trigger pair with a non-empty `tag` list.
   */
  private isAutomatedPost(image: any): boolean {
    if (image?.hide_negative === true) return true;
    if (image?.reply_to_all === true) return true;

    const tag_and_value_pair = image?.tag_and_value_pair;
    if (Array.isArray(tag_and_value_pair)) {
      return tag_and_value_pair.some(
        (pair) => Array.isArray(pair?.tag) && pair.tag.length > 0,
      );
    }

    return false;
  }
}
