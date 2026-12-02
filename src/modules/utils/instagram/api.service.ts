import { Injectable, UnauthorizedException } from '@nestjs/common';
import { InstagramUrlService } from './url.service';
import axios from 'axios';
import {
  InstagramAccessTokenResponse,
  InstagramMediaResponse,
  InstagramOauthResponse,
  InstagramUserInfoResponse,
  InstagramStoriesResponse,
  InstagramMediaInsight,
} from '@lib/dto';
import { EnvironmentService } from '../environment/environment.service';

@Injectable()
export class InstagramApiService {
  constructor(
    private readonly urlService: InstagramUrlService,
    private readonly environmentService: EnvironmentService,
  ) {}

  /**
   * Meta error code 190 means the access token is dead (expired, password
   * changed, app removed) and only a reconnect fixes it. Throw a 401 with a
   * stable code so the frontend can ask for that. Any other error is left to
   * the caller.
   */
  private throwIfTokenInvalid(error: any): void {
    if (error?.response?.data?.error?.code === 190) {
      throw new UnauthorizedException({
        code: 'IG_TOKEN_INVALID',
        message: 'Instagram connection expired. Please reconnect Instagram.',
      });
    }
  }

  async getShortLivedAccessToken(
    code: string,
  ): Promise<InstagramOauthResponse> {
    const client_id = this.environmentService.getEnvVariable(
      'INSTAGRAM_CLIENT_ID',
    );
    const client_secret = this.environmentService.getEnvVariable(
      'INSTAGRAM_CLIENT_SECRET',
    );
    const grant_type = 'authorization_code';
    const redirect_uri = this.urlService.getInstagramRedirectURL();
    const url = this.urlService.getInstagramOauthURL();
    const data = new URLSearchParams({
      client_id: client_id,
      client_secret: client_secret,
      grant_type: grant_type,
      redirect_uri: redirect_uri,
      code: code,
    });
    try {
      const response = await axios.post<InstagramOauthResponse>(url, data, {
        transformResponse: (res) =>
          JSON.parse(res.replace(/"user_id":\s*(\d+)/, '"user_id":"$1"')),
      });

      return response.data;
    } catch (error) {
      console.log(
        'Failed to exchange Instagram code',
        (error as Error).message,
      );
      throw new Error('Failed to exchange Instagram code');
    }
  }

  async getLongLivedAccessToken(
    access_token: string,
  ): Promise<InstagramAccessTokenResponse> {
    const client_secret = this.environmentService.getEnvVariable(
      'INSTAGRAM_CLIENT_SECRET',
    );
    const grant_type = 'ig_exchange_token';
    const params = {
      client_secret,
      grant_type,
      access_token,
    };
    const url = this.urlService.getExchangeTokenUrl();
    try {
      const response = await axios.get<InstagramAccessTokenResponse>(url, {
        params,
      });
      return response.data;
    } catch (error) {
      console.log(
        'Failed to get Instagram access token',
        (error as Error).message,
      );
      throw new Error('Failed to get Instagram access token');
    }
  }

  async getMediaPaginated(
    userId: string,
    access_token: string,
    limit: number = 15,
    after?: string, // Instagram cursor
  ) {
    const url = this.urlService.getMediaUrl(userId);
    const params: any = {
      fields:
        'id,caption,media_type,media_url,timestamp,like_count,thumbnail_url,comments_count,permalink',
      access_token,
      limit,
    };

    // Add cursor if provided for subsequent pages
    if (after) {
      params.after = after;
    }

    try {
      const response = await axios.get(url, { params });
      return response.data; // Returns { data: [...], paging: { next, previous } }
    } catch (error) {

      if (axios.isAxiosError(error)) {
        console.error('Instagram API error:', {
          status: error.response?.status,
          data: error.response?.data, // ← this has the real Instagram error
          url,
          userId,
        });
      }

      this.throwIfTokenInvalid(error);
      console.log('Failed to fetch media', (error as Error).message);
      throw new Error('Failed to fetch media');
    }
  }

  async getStoriesPaginated(
  userId: string,
  access_token: string,
  limit: number = 15,
  after?: string,
) {
  const url = this.urlService.getStoryUrl(userId);
  const params: any = {
    fields: 'id,media_type,media_url,thumbnail_url,timestamp',
    access_token,
    limit,
  };

  if (after) {
    params.after = after;
  }

  try {
    const response = await axios.get(url, { params });
    return response.data; // Returns { data: [...], paging: { next, previous } }
  } catch (error) {
    this.throwIfTokenInvalid(error);
    console.log('Failed to fetch stories', (error as Error).message);
    throw new Error('Failed to fetch stories');
  }
}

  async getStories(userId: string, access_token: string) {
    const url = this.urlService.getStoryUrl(userId);
    console.log('url:', url);
    const params = {
      fields: 'id,media_type,media_url,thumbnail_url,timestamp',
      access_token,
      limit: 50,
    };

    try {
      const response = await axios.get<InstagramStoriesResponse>(url, {
        params,
      });
      console.log(response);
      return response.data.data;
    } catch (error) {
      console.log('Failed to fetch stories', (error as Error).message);
      throw new Error('Failed to fetch stories');
    }
  }

  async getMedia(userId: string, access_token: string) {
    const url = this.urlService.getMediaUrl(userId);
    const params = {
      fields:
        'id,caption,media_type,media_url,timestamp,like_count,thumbnail_url,comments_count,permalink',
      access_token,
      limit: 15, // limit the response to a maximum of 15 media items
    };
    try {
      const response = await axios.get<InstagramMediaResponse>(url, {
        params,
      });
      return response.data.data;
    } catch (error) {
      console.log('Failed to fetch media', (error as Error).message);
      throw new Error('Failed to fetch media');
    }
  }

  /**
   * Resolves a single media's permanent instagram.com URL. Used to link a
   * comment back to its post when the media isn't in our own media repository
   * (only automation media is stored there). Returns `null` when the media no
   * longer exists / has no permalink, so callers can cache the negative result.
   */
  async getMediaPermalink(
    mediaId: string,
    access_token: string,
  ): Promise<string | null> {
    const url = this.urlService.getMediaFieldsUrl(mediaId);
    try {
      const response = await axios.get<{ permalink?: string }>(url, {
        params: { fields: 'permalink', access_token },
      });
      return response.data.permalink ?? null;
    } catch (error) {
      console.log(
        `Failed to fetch permalink for media ${mediaId}:`,
        (error as Error).message,
      );
      return null;
    }
  }

  async getMediaCount(accountId: string, accessToken: string): Promise<number> {
    if (!accountId || !accessToken) {
      throw new Error('Account ID and access token are required');
    }

    const url = `https://graph.instagram.com/${accountId}?fields=id,username,media_count&access_token=${accessToken}`;

    try {
      const response = await fetch(url);
      if (!response.ok) {
        const errorBody = await response.text();
        throw new Error(
          `Failed to fetch media_count: ${response.status} - ${errorBody}`,
        );
      }

      const data = await response.json();
      return data.media_count ?? 0;
    } catch (error) {
      console.error('Error fetching media_count:', error);
      return 0; // fallback if API fails
    }
  }

  // async getMediaInsight(
  //   mediaId: string,
  //   access_token: string,
  //   media_type?: string,
  // ) {
  //   const url = this.urlService.getMediaInsightUrl(mediaId);
  //   const metric =
  //     'reach,shares,comments,likes,saved' +
  //     (media_type === 'VIDEO'
  //       ? ',ig_reels_avg_watch_time,ig_reels_video_view_total_time'
  //       : '');
  //   const params = {
  //     metric,
  //     access_token,
  //   };
  //   try {
  //     const response = await axios.get<InstagramMediaInsightResponse>(url, {
  //       params,
  //     });
  //     return response.data.data;
  //   } catch (error) {
  //     console.log('Failed to get media insights', (error as Error).message);
  //   }
  // }

  async getMediaInsight(
    mediaId: string,
    access_token: string,
    media_type?: string,
  ): Promise<InstagramMediaInsight[]> {
    const defaultMetrics = [
      'reach',
      'shares',
      'comments',
      'likes',
      'saved',
      ...(media_type === 'VIDEO'
        ? ['ig_reels_avg_watch_time', 'ig_reels_video_view_total_time']
        : []),
    ];

    const mockInsights: InstagramMediaInsight[] = defaultMetrics.map(
      (metric) => ({
        name: metric,
        period: 'lifetime',
        values: [{ value: 0 }],
        title: metric.replace(/_/g, ' ').toUpperCase(),
        description: `Mocked value for ${metric}`,
        id: mediaId, // Assign mediaId here
      }),
    );

    return mockInsights;
  }

  async getUserDetails(
    access_token: string,
  ): Promise<InstagramUserInfoResponse> {
    const url = this.urlService.getMe();
    const params = {
      fields: 'user_id,username,name,biography,profile_picture_url,media_count',
      access_token,
    };
    try {
      const response = await axios.get<InstagramUserInfoResponse>(url, {
        params,
      });
      console.log('details from the longlive token: ', response.data);

      return response.data;
    } catch (error) {
      console.log('Failed to get user details.', (error as Error).message);
      throw new Error('Failed to get user details.');
    }
  }

  async subscribeWebhookOfInstagram(
    userInstaId: string,
    accessToken: string,
  ): Promise<any> {
    const url = this.urlService.getInstagramWebhookSubscribeURL(userInstaId);
    console.log('url', url);
    const params = {
      subscribed_fields:
        'messages,messaging_postbacks,messaging_seen,messaging_handover,messaging_referral,messaging_optins,message_reactions,standby,comments,live_comments,mentions,story_insights,creator_marketplace_projects,creator_marketplace_invited_creator_onboarding,delta,story_reactions',
      access_token: accessToken,
    };

    try {
      const response = await axios.post(url, null, { params });
      return response.data;
    } catch (error) {
      console.log('Failed to subscribe webhook.', (error as Error).message);
      throw new Error('Failed to subscribe webhook.');
    }
  }
}
