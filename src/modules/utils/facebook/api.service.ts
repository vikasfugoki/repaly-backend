import {
  Injectable,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import axios from 'axios';
import { isIP } from 'net';
import { FacebookAccessTokenResponse, FacebookUserInfoResponse } from '@lib/dto'; // You'll need to define these DTOs.
import { FacebookUrlService } from './url.service'; // A service to manage Facebook URL related methods
import { EnvironmentService } from '../environment/environment.service';
import { FacebookAdAccountResponse, FacebookAdAccount } from '@lib/dto/facebook.dto'
import { mapWithConcurrency } from '../concurrency';

@Injectable()
export class FacebookApiService {

    constructor (
        private readonly urlService: FacebookUrlService,
        private readonly environmentService: EnvironmentService,
    ) {}  // need to remove the console

    /**
     * Map a Graph API failure to the right HTTP error. Meta error code 190
     * means the access token is dead (expired, password changed, app removed,
     * session reset); the user must reconnect Facebook, so the frontend gets a
     * 401 with a stable code instead of a generic 500.
     */
    private handleGraphError(error: any, fallbackMessage: string): never {
      const fbError = error?.response?.data?.error;
      if (fbError?.code === 190) {
        throw new UnauthorizedException({
          code: 'FB_TOKEN_INVALID',
          message: 'Facebook connection expired. Please reconnect Facebook.',
        });
      }
      throw new InternalServerErrorException(fallbackMessage);
    }

    async getUserDetails(access_token: string): Promise<FacebookUserInfoResponse> {
         
        try {
          const response = await axios.get<any>(this.environmentService.getEnvVariable('FACEBOOK_API_URL'), {
            params: {
              access_token,
              fields: 'id,name,email,picture', // Fields to fetch
            },
          });
    
          console.log('Facebook user details:', response.data);
          return response.data; // Returns the user details
        } catch (error) {
          console.error('Error getting Facebook user details:', error?.response?.data || error.message);
          throw new InternalServerErrorException('Failed to retrieve Facebook user details');
        }
      }

      async getAdAccounts(access_token: string): Promise<FacebookAdAccount[]> {
        const allAccounts: FacebookAdAccount[] = [];
        let nextUrl: string | null = `https://graph.facebook.com/v19.0/me/adaccounts?fields=id,name,account_status&limit=200&access_token=${access_token}`;
      
        try {
          while (nextUrl) {
            const response = await axios.get<FacebookAdAccountResponse>(nextUrl);
            const { data, paging } = response.data;
      
            allAccounts.push(...data);
            nextUrl = paging?.next || null;
          }
      
          console.log('All Facebook ad accounts:', allAccounts);
          return allAccounts;
        } catch (error) {
          console.error('Error fetching ad accounts:', error?.response?.data || error.message);
          this.handleGraphError(error, 'Failed to retrieve Facebook ad accounts');
        }
      }

      async getAdCreatives(adAccountId: string, accessToken: string): Promise<any> {
        const allCreatives: any[] = [];
        let nextUrl: string | null = `https://graph.facebook.com/v23.0/${adAccountId}/adcreatives?fields=id,name,object_story_id,object_story_spec,image_url,instagram_user_id,effective_instagram_media_id,source_instagram_media_id,instagram_destination_id&access_token=${accessToken}`;
      
        try {
          while (nextUrl) {
            const response = await axios.get<any>(nextUrl);
            const { data, paging } = response.data;
      
            allCreatives.push(...data);
            nextUrl = paging?.next || null;
          }
      
          return allCreatives;
        } catch (error) {
          console.error('Error fetching ad creatives:', error?.response?.data || error.message);
          this.handleGraphError(error, 'Failed to retrieve ad creatives');
        }
      }

      async getAdsWithCreatives(adAccountId: string, accessToken: string): Promise<any[]> {
        const allAds: any[] = [];
        let nextUrl: string | null = `https://graph.facebook.com/v23.0/${adAccountId}/ads?fields=id,name,creative{id,name,object_story_spec,image_url,thumbnail_url,effective_instagram_media_id}&access_token=${accessToken}`;
      
        try {
          while (nextUrl) {
            const response = await axios.get<any>(nextUrl);
            const { data, paging } = response.data;
      
            allAds.push(...data);
            nextUrl = paging?.next || null;
          }
      
          return allAds;
        } catch (error) {
          console.error('Error fetching ads with creatives:', error?.response?.data || error.message);
          this.handleGraphError(error, 'Failed to retrieve ads with creatives');
        }
      }



      async getAdCreativesViaAdsAPI(adAccountId: string, accessToken: string): Promise<any[]> {
        const allAds: any[] = [];
        let nextUrl: string | null = `https://graph.facebook.com/v21.0/${adAccountId}/ads?fields=id,name,creative{id},effective_status&effective_status=["ACTIVE"]&access_token=${accessToken}`;
      
        try {
          // Step 1: Fetch all ACTIVE ads with creative IDs using pagination
          while (nextUrl) {
            const response = await axios.get<any>(nextUrl);
            const { data, paging } = response.data;
            allAds.push(...data);
            nextUrl = paging?.next || null;
          }
      
          // Step 2: Collect all creative IDs
          const creativeIds = allAds
            .map(ad => ad?.creative?.id)
            .filter((id): id is string => !!id);
      
          if (creativeIds.length === 0) return [];
      
          // Step 3: Fetch all creatives in batches of 50 (Graph API limit for `ids`)
          const batchSize = 50;
          const allCreatives: any[] = [];
          for (let i = 0; i < creativeIds.length; i += batchSize) {
            const batchIds = creativeIds.slice(i, i + batchSize).join(',');
            const creativesResponse = await axios.get('https://graph.facebook.com/v21.0', {
              params: {
                ids: batchIds,
                fields: 'id,name,image_url,instagram_user_id,effective_instagram_media_id,object_story_spec',
                access_token: accessToken,
              },
            });
      
            const creativesMap = creativesResponse.data;
            allCreatives.push(...Object.values(creativesMap));
          }
      
          return allCreatives;
        } catch (error: any) {
          console.error('Error fetching creatives from /ads:', error?.response?.data || error.message);
          this.handleGraphError(error, 'Failed to retrieve creatives via ads API');
        }
      }

      // async getAdsWithCreativesAndInsights(adAccountId: string, accessToken: string): Promise<any[]> {
      //   const allAds: any[] = [];
      //   let nextUrl: string | null = `https://graph.facebook.com/v23.0/${adAccountId}/ads?fields=id,name,status,creative{id,name,object_story_spec,image_url,thumbnail_url,effective_instagram_media_id}&effective_status=['ACTIVE']&access_token=${accessToken}`;
      
      //   try {
      //     while (nextUrl && allAds.length < 5) {
      //   const response = await axios.get<any>(nextUrl);
      //   const { data, paging } = response.data;
      
      //   for (const ad of data) {
      //     if (allAds.length >= 5) break;
      //     const insights = await this.getAdInsights(ad.id, accessToken);
      
      //     allAds.push({
      //       ad_id: ad.id,
      //       ad_name: ad.name,
      //       status: ad.status,
      //       creative_id: ad.creative?.id || null,
      //       creative_name: ad.creative?.name || null,
      //       image_url: ad.creative?.image_url || ad.creative?.thumbnail_url || null,
      //       object_story_spec: ad.creative?.object_story_spec || null,
      //       effective_instagram_media_id: ad.creative?.effective_instagram_media_id || null,
      //       insights: insights,
      //     });
      //   }
      
      //   nextUrl = paging?.next || null;
      //     }
      
      //     return allAds;
      //   } catch (error) {
      //     console.error('Error fetching ads or creatives:', error?.response?.data || error.message);
      //     throw new InternalServerErrorException('Failed to retrieve ads with creatives and insights');
      //   }
      // }

      // thumbnail_url defaults to 64x64; ask for a size that is usable in the UI.
      private readonly AD_CREATIVE_FIELDS =
        'creative.thumbnail_width(600).thumbnail_height(600){id,name,instagram_permalink_url,object_story_spec{video_data,link_data,photo_data,template_data,instagram_user_id},image_url,thumbnail_url,effective_instagram_media_id,effective_object_story_id}';

      // API Gateway gives up at 29s, so no single Meta call may hang the request.
      private readonly ADS_PAGE_TIMEOUT_MS = 9000;
      private readonly ADS_NODE_TIMEOUT_MS = 5000;
      private readonly ADS_MAX_PAGES = 4;

      /**
       * ACTIVE ads of one ad account. Creative and insights come back in the same
       * request, so this costs one call per 50 ads. Pass the ads you keep to
       * `attachAdUrls` to fill in the video source and the ad link.
       */
      async getAdsWithCreativesAndInsights(adAccountId: string, accessToken: string): Promise<any[]> {
        const allAds: any[] = [];
        const params = new URLSearchParams({
          fields: `id,name,status,adset{id,name},insights.date_preset(maximum){impressions,clicks,spend,cpm,ctr,reach},${this.AD_CREATIVE_FIELDS}`,
          effective_status: '["ACTIVE"]',
          limit: '50',
          access_token: accessToken,
        });
        let nextUrl: string | null = `https://graph.facebook.com/v23.0/${adAccountId}/ads?${params}`;

        try {
          for (let page = 0; nextUrl && page < this.ADS_MAX_PAGES; page++) {
            const response = await this.getAdsPage(nextUrl);
            const { data, paging } = response.data;
            allAds.push(...data.map((ad: any) => this.mapAd(ad)));
            nextUrl = paging?.next || null;
          }
          if (nextUrl) {
            console.warn(`Ad account ${adAccountId} has more than ${allAds.length} active ads, rest skipped`);
          }
          return allAds;
        } catch (error) {
          console.error(`Error fetching ads for ${adAccountId}:`, error?.response?.data || error.message);
          this.handleGraphError(error, 'Failed to retrieve ads with creatives and insights');
        }
      }

      /** Retry once when Meta did not answer at all; real API errors are final. */
      private async getAdsPage(url: string) {
        const options = { timeout: this.ADS_PAGE_TIMEOUT_MS };
        try {
          return await axios.get<any>(url, options);
        } catch (error) {
          if (error?.response) throw error;
          return await axios.get<any>(url, options);
        }
      }

      /** Read fields of a single Graph object; null if it can't be read. */
      private async getAdNode(id: string, fields: string, accessToken: string, params = {}): Promise<any> {
        try {
          const response = await axios.get<any>(`https://graph.facebook.com/v23.0/${id}`, {
            params: { ...params, fields, access_token: accessToken },
            timeout: this.ADS_NODE_TIMEOUT_MS,
          });
          return response.data;
        } catch (error) {
          console.warn(`Failed to fetch ${id}:`, error?.response?.data?.error?.message || error.message);
          return null;
        }
      }

      /** Re-read ads by id, whatever their status. Ads that can't be read are left out. */
      async getAdsByIds(adIds: string[], accessToken: string): Promise<any[]> {
        const ads = await mapWithConcurrency(adIds, 20, (id) =>
          this.getAdNode(id, `id,name,status,${this.AD_CREATIVE_FIELDS}`, accessToken),
        );
        return ads.filter(Boolean).map((ad) => this.mapAd(ad));
      }

      private mapAd(ad: any) {
        const creative = ad.creative;
        return {
          ad_id: ad.id,
          ad_name: ad.name || null,
          status: ad.status,
          adset_id: ad.adset?.id || null,
          adset_name: ad.adset?.name || null,
          creative_id: creative?.id || null,
          creative_name: creative?.name || null,
          media_type: creative?.object_story_spec?.video_data ? 'video' : 'image',
          media_url: creative?.image_url || creative?.thumbnail_url || null,
          thumbnail_url: creative?.thumbnail_url || creative?.image_url || null,
          object_story_spec: creative?.object_story_spec || null,
          effective_instagram_media_id: creative?.effective_instagram_media_id || null,
          effective_object_story_id: creative?.effective_object_story_id || null,
          insights: ad.insights?.data?.[0] || {},
          instagram_permalink_url: creative?.instagram_permalink_url || null,
        };
      }

      /**
       * Fill in what the ads call itself doesn't return:
       * - media_url of a video ad: the playable video file
       * - media_url and thumbnail_url of a catalog ad: a product it showed
       * - permalink: the Instagram post, or the Facebook post when Meta exposes
       *   no Instagram link for the ad
       */
      async attachAdUrls(ads: any[], accessToken: string): Promise<any[]> {
        // Several ads often share one video or post; look each up only once.
        const lookups = new Map<string, Promise<any>>();
        const lookup = (id: string, fields: string) => {
          if (!lookups.has(id)) lookups.set(id, this.getAdNode(id, fields, accessToken));
          return lookups.get(id);
        };

        return mapWithConcurrency(ads, 20, async (ad) => {
          const videoId = ad.object_story_spec?.video_data?.video_id;
          const [video, post, productImage] = await Promise.all([
            videoId ? lookup(videoId, 'source,picture') : null,
            !ad.instagram_permalink_url && ad.effective_instagram_media_id
              ? lookup(ad.effective_instagram_media_id, 'permalink')
              : null,
            ad.object_story_spec?.template_data
              ? this.getCatalogAdImage(ad, accessToken)
              : null,
          ]);
          const instagramUrl = ad.instagram_permalink_url || post?.permalink || null;

          return {
            ...ad,
            media_url: video?.source || video?.picture || productImage || ad.media_url,
            thumbnail_url: productImage || ad.thumbnail_url,
            instagram_permalink_url: instagramUrl,
            permalink:
              instagramUrl ||
              (ad.effective_object_story_id
                ? `https://www.facebook.com/${ad.effective_object_story_id}`
                : null),
          };
        });
      }

      /**
       * A catalog ad has no picture of its own: Meta shows each viewer products
       * from the catalog and returns a generic placeholder as the thumbnail. Use
       * the picture of the product the ad showed most. Reading the catalog needs
       * the catalog_management permission, so the picture comes from the Shopify
       * store the ad links to. Null if the store isn't Shopify or has no match.
       */
      private async getCatalogAdImage(ad: any, accessToken: string): Promise<string | null> {
        try {
          // The link is whatever the advertiser typed, so only ever call a public
          // host name, and always over https (ads often link to http://).
          const { hostname } = new URL(ad.object_story_spec.template_data.link);
          if (!hostname.includes('.') || isIP(hostname)) return null;

          const insights = await this.getAdNode(`${ad.ad_id}/insights`, 'impressions', accessToken, {
            breakdowns: 'product_id',
            date_preset: 'maximum',
            sort: 'impressions_descending',
            limit: 3,
          });

          for (const row of insights?.data ?? []) {
            // product_id looks like "63384296423505, Air Purifier for Split AC"
            const name = row.product_id.slice(row.product_id.indexOf(',') + 1).trim().toLowerCase();
            const response = await axios.get<any>(`https://${hostname}/search/suggest.json`, {
              params: { q: name, 'resources[type]': 'product', 'resources[limit]': 10 },
              timeout: 3000,
              maxContentLength: 1024 * 1024,
              maxRedirects: 2,
              beforeRedirect: (options) => {
                if (options.protocol !== 'https:') throw new Error('Store redirected to a non-https url');
              },
            });
            const products: any[] = response.data?.resources?.results?.products ?? [];
            // The catalog may add the variant to the name: "Title - Large"
            const product =
              products.find((p) => p.title.trim().toLowerCase() === name) ??
              products.find((p) => name.startsWith(`${p.title.trim().toLowerCase()} - `));
            if (product?.image) {
              const image = new URL(product.image);
              image.searchParams.set('width', '600');
              return image.toString();
            }
          }
          return null;
        } catch (error) {
          console.warn(`No product image for catalog ad ${ad.ad_id}:`, error.message);
          return null;
        }
      }

    async getAccessToken(code: string): Promise<{ access_token: string }> {
        try {
          
            const tokenResponse = await axios.get<FacebookAccessTokenResponse>(this.environmentService.getEnvVariable('FACEBOOK_OAUTH_URL'), {
                params: {
                  client_id: this.environmentService.getEnvVariable('FACEBOOK_CLIENT_ID'),
                  client_secret: this.environmentService.getEnvVariable('FACEBOOK_CLIENT_SECRET'),
                  redirect_uri: this.environmentService.getEnvVariable('FACEBOOK_REDIRECT_URL'),
                  code: code,  // Authorization code received from the user
                },
              });

              console.log('facebook token response:', tokenResponse.data);
              return {"access_token": tokenResponse.data.access_token};
          
        } catch (error) {
          console.error('Error getting Facebook access token:', error?.response?.data || error.message);
          throw new InternalServerErrorException('Failed to retrieve Facebook access token');
        }
      }

      /**
       * Exchange a short-lived USER token (the one the frontend gets from FB
       * Login) for a long-lived one (~60 days). This is the critical step: Page
       * access tokens derived FROM a long-lived user token never expire, whereas
       * Page tokens derived from a short-lived user token die with the session
       * (OAuthException code 190 / subcode 463). Always run this before
       * `getUserPages` at connect time.
       */
      async exchangeForLongLivedUserToken(
        shortLivedToken: string,
      ): Promise<{ access_token: string; expires_in: number }> {
        try {
          const response = await axios.get<FacebookAccessTokenResponse>(
            this.environmentService.getEnvVariable('FACEBOOK_OAUTH_URL'),
            {
              params: {
                grant_type: 'fb_exchange_token',
                client_id:
                  this.environmentService.getEnvVariable('FACEBOOK_CLIENT_ID'),
                client_secret: this.environmentService.getEnvVariable(
                  'FACEBOOK_CLIENT_SECRET',
                ),
                fb_exchange_token: shortLivedToken,
              },
            },
          );
          return {
            access_token: response.data.access_token,
            // Long-lived user tokens last ~60 days; default if Graph omits it.
            expires_in: response.data.expires_in ?? 60 * 24 * 3600,
          };
        } catch (error) {
          console.error(
            'Error exchanging for long-lived Facebook token:',
            error?.response?.data || error.message,
          );
          throw new InternalServerErrorException(
            'Failed to exchange Facebook token',
          );
        }
      }

      /**
       * Exchange a short-lived user token for a long-lived one (~60 days).
       * Returns the token and its expiry as a unix timestamp in seconds.
       */
      async exchangeForLongLivedToken(token: string): Promise<{ access_token: string; expires_at: number }> {
        const response = await axios.get<FacebookAccessTokenResponse>(this.environmentService.getEnvVariable('FACEBOOK_OAUTH_URL'), {
          params: {
            grant_type: 'fb_exchange_token',
            client_id: this.environmentService.getEnvVariable('FACEBOOK_CLIENT_ID'),
            client_secret: this.environmentService.getEnvVariable('FACEBOOK_CLIENT_SECRET'),
            fb_exchange_token: token,
          },
        });

        // Meta may omit expires_in for an already long-lived token; default to 60 days.
        const expiresIn = response.data.expires_in || 60 * 24 * 60 * 60;
        const expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
        console.log('facebook long-lived token expires_in:', expiresIn);

        return { access_token: response.data.access_token, expires_at: expiresAt };
      }

      async getAccessTokenAds(code: string): Promise<{ access_token: string; expires_at: number }> {
        try {

            const tokenResponse = await axios.get<FacebookAccessTokenResponse>(this.environmentService.getEnvVariable('FACEBOOK_OAUTH_URL'), {
                params: {
                  client_id: this.environmentService.getEnvVariable('FACEBOOK_CLIENT_ID'),
                  client_secret: this.environmentService.getEnvVariable('FACEBOOK_CLIENT_SECRET'),
                  redirect_uri: this.environmentService.getEnvVariable('FACEBOOK_ADS_REDIRECT_URL'),
                  code: code,  // Authorization code received from the user
                },
              });

              console.log('facebook short-lived token received, exchanging for long-lived token');
              // The code exchange gives a short-lived token (1-2 hours); convert it to a 60-day one.
              return await this.exchangeForLongLivedToken(tokenResponse.data.access_token);

        } catch (error) {
          console.error('Error getting Facebook access token:', error?.response?.data || error.message);
          throw new InternalServerErrorException('Failed to retrieve Facebook access token');
        }
      }

      /**
       * List the Facebook Pages the user manages, along with each Page's
       * (long-lived) Page access token. Requires a USER access token with
       * `pages_show_list` (+ `pages_manage_engagement`/`pages_messaging` for
       * automation). Paginates through all results.
       */
      async getUserPages(userAccessToken: string): Promise<any[]> {
        const allPages: any[] = [];
        let nextUrl: string | null = `https://graph.facebook.com/v23.0/me/accounts?fields=id,name,access_token,category,picture{url}&access_token=${userAccessToken}`;

        try {
          while (nextUrl) {
            const response = await axios.get<any>(nextUrl);
            const { data, paging } = response.data;
            allPages.push(...(data || []));
            nextUrl = paging?.next || null;
          }
          return allPages;
        } catch (error) {
          console.error('Error fetching Facebook pages:', error?.response?.data || error.message);
          throw new InternalServerErrorException('Failed to retrieve Facebook pages');
        }
      }

      /**
       * Webhook fields every connected Page is subscribed to: `feed` for comments,
       * the rest for the live Messenger inbox (DMs, echoes of the Page's own
       * replies, button clicks, delivered/seen ticks, reactions, edits, ad/m.me
       * referrals). Each must also be subscribed on the app's Page object in the
       * Meta dashboard, or Meta never sends it.
       */
      static readonly PAGE_WEBHOOK_FIELDS = [
        'feed',
        'messages',
        'messaging_postbacks',
        'message_echoes',
        'message_deliveries',
        'message_reads',
        'message_reactions',
        'message_edits',
        'messaging_referrals',
      ].join(',');

      /**
       * Subscribe a Page to THIS app's webhooks for PAGE_WEBHOOK_FIELDS, using the
       * Page access token. App-level field subscription (set in the Meta dashboard)
       * only declares interest; this per-Page call is what actually makes Meta
       * deliver the Page's comment and Messenger events to our ingress. Returns
       * Graph's success flag; throws on a hard error so the caller can decide (we
       * treat it as non-fatal at the connect site).
       */
      async subscribePageToApp(
        pageId: string,
        pageAccessToken: string,
      ): Promise<boolean> {
        const url = `https://graph.facebook.com/v23.0/${pageId}/subscribed_apps`;
        try {
          const response = await axios.post<any>(url, null, {
            params: {
              subscribed_fields: FacebookApiService.PAGE_WEBHOOK_FIELDS,
              access_token: pageAccessToken,
            },
          });
          return response.data?.success === true;
        } catch (error) {
          console.error(
            `Error subscribing page ${pageId} to app webhooks:`,
            error?.response?.data || error.message,
          );
          throw new InternalServerErrorException(
            'Failed to subscribe Facebook page to webhooks',
          );
        }
      }

      /** Reverse of subscribePageToApp — stop webhook delivery for a Page. */
      async unsubscribePageFromApp(
        pageId: string,
        pageAccessToken: string,
      ): Promise<boolean> {
        const url = `https://graph.facebook.com/v23.0/${pageId}/subscribed_apps`;
        try {
          const response = await axios.delete<any>(url, {
            params: { access_token: pageAccessToken },
          });
          return response.data?.success === true;
        } catch (error) {
          console.error(
            `Error unsubscribing page ${pageId} from app webhooks:`,
            error?.response?.data || error.message,
          );
          throw new InternalServerErrorException(
            'Failed to unsubscribe Facebook page from webhooks',
          );
        }
      }

      private readonly POST_FIELDS =
        'id,message,story,created_time,permalink_url,full_picture,attachments{media_type,media,subattachments},shares,comments.summary(true),likes.summary(true)';

      /**
       * Fetch one page of a Facebook Page's published posts (cursor based).
       * Requires a Page access token.
       */
      async getPagePostsPaginated(
        pageId: string,
        pageAccessToken: string,
        limit = 15,
        after?: string,
      ): Promise<{ data: any[]; paging?: any }> {
        let url = `https://graph.facebook.com/v23.0/${pageId}/posts?fields=${this.POST_FIELDS}&limit=${limit}&access_token=${pageAccessToken}`;
        if (after) url += `&after=${after}`;

        try {
          const response = await axios.get<any>(url);
          return {
            data: response.data?.data || [],
            paging: response.data?.paging,
          };
        } catch (error) {
          console.error('Error fetching Facebook page posts:', error?.response?.data || error.message);
          // An expired/invalid Page token (OAuthException code 190) is not a
          // server fault — surface it as a 401 with a stable code so the frontend
          // can prompt the user to reconnect instead of showing a generic error.
          if (FacebookApiService.isTokenExpiredError(error)) {
            throw new UnauthorizedException({
              code: 'FB_TOKEN_EXPIRED',
              message:
                'Facebook page token expired. Please reconnect the page.',
            });
          }
          throw new InternalServerErrorException('Failed to retrieve Facebook page posts');
        }
      }

      /** True when a Graph error is an expired/invalid access token (code 190). */
      static isTokenExpiredError(error: any): boolean {
        return error?.response?.data?.error?.code === 190;
      }

      /**
       * Fetch all of a Page's posts (capped to `maxPages` pages of 25) for a
       * bulk ingestion / refresh.
       */
      async getAllPagePosts(
        pageId: string,
        pageAccessToken: string,
        maxPages = 5,
      ): Promise<any[]> {
        const allPosts: any[] = [];
        let nextUrl: string | null = `https://graph.facebook.com/v23.0/${pageId}/posts?fields=${this.POST_FIELDS}&limit=25&access_token=${pageAccessToken}`;
        let pagesFetched = 0;

        try {
          while (nextUrl && pagesFetched < maxPages) {
            const response = await axios.get<any>(nextUrl);
            const { data, paging } = response.data;
            allPosts.push(...(data || []));
            nextUrl = paging?.next || null;
            pagesFetched++;
          }
          return allPosts;
        } catch (error) {
          console.error('Error fetching all Facebook page posts:', error?.response?.data || error.message);
          throw new InternalServerErrorException('Failed to retrieve Facebook page posts');
        }
      }

}