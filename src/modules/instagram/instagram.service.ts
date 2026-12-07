import axios from 'axios';
import {
  S3Client,
  PutObjectCommand,
  ObjectCannedACL,
} from '@aws-sdk/client-s3';
import {
  Injectable,
  BadRequestException,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { InstagramApiService } from '../utils/instagram/api.service';
import { InstagramAccountRepositoryService } from '@database/dynamodb/repository-services/instagram.account.service';
import { DmSearchQueryDto } from '@database/dto/dm-search.dto';
import { InstagramAccountLinkingRepositoryService } from '@database/dynamodb/repository-services/instagram.account.linking.service';
import { InstagramMediaRepositoryService } from '@database/dynamodb/repository-services/instagram.media.service';
import {
  InstagramAccountResponse,
  InstagramMedia,
  InstagramMediaInsight,
} from '@lib/dto';
import { InstagramMediaAnalyticsRepositoryService } from '@database/dynamodb/repository-services/instagram.mediaAnalytics.service';
import { presentInstagramMedia } from './instagram-post.mapper';
import { InstagramStoryRepositoryService } from '@database/dynamodb/repository-services/instagram.story.service';
import { InstagramStoryAnalyticsRepositoryService } from '@database/dynamodb/repository-services/instagram.storyAnalytics.service';
import { InstagramDMService } from '@database/dynamodb/repository-services/instagram.dm.service';
import { log } from 'console';
import { FacebookApiService } from '../utils/facebook/api.service';
import { InstagramAdsService } from '@database/dynamodb/repository-services/instagram.ads.service';
import { InstagramFbAccessTokenService } from '@database/dynamodb/repository-services/instagram.fbAccessToken.service';
import { InstagramAdAnalyticsRepositoryService } from '@database/dynamodb/repository-services/instagram.adAnalytics.service';
import { InstagramAccountLevelAnalyticsRepositoryService } from '@database/dynamodb/repository-services/instagram.accountLevelAnalytics.service';
import { InstagramDmMessageDetailsService } from '@database/dynamodb/repository-services/instagram.dmMessageDetails.service';
import { InstagramDmMessagesService } from '@database/dynamodb/repository-services/instagram.dmMessages.service';
import { InstagramQuickReplyRepositoryService } from '@database/dynamodb/repository-services/instagram.qucikReply.service';
import { InstagramFlowstateRepositoryService } from '@database/dynamodb/repository-services/instagram.flowstate.service';
import { InstagramDmFlowAnalyticsService } from '@database/dynamodb/repository-services/instagram.dmFlowAnalytics.service';
import { InstagramMediaPaginationService } from './instagram-media-pagination.service'
import { InstagramNodeFlowAnalyticsService } from '@database/dynamodb/repository-services/instagram.flownodeAnalytics.service';
import { ShopifyConnectionsRepositoryService } from '@database/dynamodb/repository-services/shopify.connection.service';
import { ShopifyApiService } from '../utils/shopify/api.service';
import { InstagramTemplatesRepositoryService } from '@database/dynamodb/repository-services/instagram.templates.service';
import { WhatsappConnectionsRepositoryService } from '@database/dynamodb/repository-services/whatsapp.account.service';
import { WhatsappTemplateRepositoryService } from '@database/dynamodb/repository-services/whatsapp.template.service';
import { v4 as uuidv4 } from 'uuid';
import { TriggerTypes } from '../utils/enums';
import { mapWithConcurrency } from '../utils/concurrency';
import { AdsPaginationQueryDto } from '@database/dto/pagination.dto';
import { connected } from 'process';

const s3Client = new S3Client({ region: process.env.AWS_REGION });

@Injectable()
export class InstagramAccountService {
  constructor(
    private readonly instagramMediaAnalyticsRepositoryService: InstagramMediaAnalyticsRepositoryService,
    private readonly instagramApiService: InstagramApiService,
    private readonly instagramAccountRepositoryService: InstagramAccountRepositoryService,
    private readonly instagramAccountLinkingRepositoryService: InstagramAccountLinkingRepositoryService,
    private readonly instagramMediaRepositoryService: InstagramMediaRepositoryService,
    private readonly instagramStoryRepositoryService: InstagramStoryRepositoryService,
    private readonly instagramStoryAnalyticsRepositoryService: InstagramStoryAnalyticsRepositoryService,
    private readonly instagramDMService: InstagramDMService,
    private readonly instagramAdsService: InstagramAdsService,
    private readonly instagramFbAccessTokenService: InstagramFbAccessTokenService,
    private readonly facebookApiService: FacebookApiService,
    private readonly instagramAdAnalyticsRepositoryService: InstagramAdAnalyticsRepositoryService,
    private readonly instagramAccountLevelAnalyticsRepositoryService: InstagramAccountLevelAnalyticsRepositoryService,
    private readonly instagramDmMessageDetailsService: InstagramDmMessageDetailsService,
    private readonly instagramDmMessagesService: InstagramDmMessagesService,
    private readonly instagramQuickReplyRepositoryService: InstagramQuickReplyRepositoryService,
    private readonly instagramFlowstateRepositoryService: InstagramFlowstateRepositoryService,
    private readonly instagramDmFlowAnalyticsService: InstagramDmFlowAnalyticsService,
    private readonly instagramMediaPaginationService: InstagramMediaPaginationService,
    private readonly instagramNodeFlowAnalyticsService: InstagramNodeFlowAnalyticsService,
    private readonly shopifyConnectionsRepositoryService: ShopifyConnectionsRepositoryService,
    private readonly shopifyApiService: ShopifyApiService,
    private readonly instagramTemplatesRepositoryService: InstagramTemplatesRepositoryService,
    private readonly whatsappConnectionsRepositoryService: WhatsappConnectionsRepositoryService,
    private readonly whatsappTemplateRepositoryService: WhatsappTemplateRepositoryService,
  ) {}

  private buildInsights(
    media: InstagramMedia,
    insights: InstagramMediaInsight[],
  ) {
    insights.forEach((insight) => {
      const key = insight.name;
      media[key] = insight.values[0].value | 0;
    });
    return media;
  }

  private async getAllMedia(
    userId: string,
    access_token: string,
  ): Promise<InstagramAccountResponse[]> {
    const mediaList = await this.instagramApiService.getMedia(
      userId,
      access_token,
    );
    const mediaWithInsights = await Promise.all(
      mediaList.map(async (media) => {
        try {
          const insights = await this.instagramApiService.getMediaInsight(
            media.id,
            access_token,
            media.media_type,
          );
          return insights && insights.length > 0
            ? this.buildInsights(media, insights)
            : media;
        } catch (error) {
          console.error(
            `Failed to fetch insights for media ID ${media.id}:`,
            error,
          );
          return media;
        }
      }),
    );
    return mediaWithInsights;
  }

  async getInstagramMedia(
    accountId: string,
  ): Promise<InstagramAccountResponse[]> {
    const userId = accountId;
    const account =
      await this.instagramAccountRepositoryService.getAccount(userId);
    if (!account) throw new Error('Token not found');
    const { access_token } = account;
    return await this.getAllMedia(userId, access_token);
  }

  // async getInstagramMediaAnalytics(mediaId: string) {
  //   const response =
  //     await this.instagramMediaAnalyticsRepositoryService.getMediaAnalytics(
  //       mediaId,
  //     );
  //   return (
  //     response?.analytics ?? {
  //       negative_comments: 0,
  //       potential_buyers: 0,
  //       comments: 0,
  //       leads: 0,
  //       positive_comments: 0,
  //     }
  //   );
  // }

  async addTagAndValue(mediaId: string, input: JSON) {
    return await this.instagramMediaAnalyticsRepositoryService.createMediaAnalytics(
      mediaId,
      JSON.stringify(input),
    );
  }

  // async getInstagramMediaTagAndValuePair(mediaId: string) {
  //   const response =
  //     await this.instagramMediaAnalyticsRepositoryService.getMediaAnalytics(
  //       mediaId,
  //     );
  //   return (
  //     response?.tag_and_value_pair ?? {
  //       tagAndValuePair: [],
  //     }
  //   );
  // }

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
      return await this.instagramMediaRepositoryService.updateMediaDetails(
        response,
      );
    } catch (error) {
      console.error(`Error inserting response details for ${mediaId}:`, error);
      throw error;
    }
  }

  async getMediaResponseTypeFromTable(mediaId: string) {
    try {
      const response =
        await this.instagramMediaRepositoryService.getMedia(mediaId);
      // const tagAndValuePair = response?.Item?.tag_and_value_pair ?? {};
      // const ai_enabled = response?.Item?.ai_enabled ?? {};

      // return {
      //   tag_and_value_pair: tagAndValuePair,
      //   ai_enabled: ai_enabled
      // };
      const item = response?.Item;
      // Not ingested yet — the caller only needs to know there is no automation.
      if (!item) return { is_automated: false };
      return {
        ...presentInstagramMedia(item),
        is_automated: this.isAutomatedPost(item),
      };
    } catch (error) {
      console.error(`Error getting media details for media ${mediaId}:`, error);
      throw error;
    }
  }

  async getTagAndValuePairFromTable(mediaId: string) {
    const response =
      await this.instagramMediaRepositoryService.getMedia(mediaId);
    const tagAndValuePair = response?.Item?.tag_and_value_pair ?? {};
    return tagAndValuePair;
  }

  async getAIEnabledInfoFromTable(mediaId: string) {
    const response =
      await this.instagramMediaRepositoryService.getMedia(mediaId);
    return {
      positive_comments: response?.Item?.positive_comments ?? false,
      negative_comments: response?.Item?.negative_comments ?? false,
      inquiries: response?.Item?.inquiries ?? {},
      lead: response?.Item?.lead ?? false,
      potential_buyers: response?.Item?.potential_buyers ?? false,
    };
  }

  async getRecentMedia(accountId: string, access_token: string) {
    try {
      // Fetch the media list from Instagram API
      const mediaList = await this.instagramApiService.getMedia(
        accountId,
        access_token,
      );
      console.log(mediaList);

      // Ensure mediaList is always an array
      if (!Array.isArray(mediaList)) {
        console.warn(`Expected an array, but received:`, mediaList);
        return [];
      }

      const mediaWithInsights = await Promise.all(
        mediaList.map(async (media) => {
          try {
            const insights = await this.instagramApiService.getMediaInsight(
              media.id,
              access_token,
              media.media_type,
            );
            const mediaWithInsight =
              insights && insights.length > 0
                ? this.buildInsights(media, insights)
                : media;

            // Add accountId to each media item
            return { ...mediaWithInsight, accountId };
          } catch (error) {
            console.error(
              `Failed to fetch insights for media ID ${media.id}:`,
              error,
            );
            return { ...media, accountId };
          }
        }),
      );

      return mediaWithInsights;
    } catch (error) {
      console.error(
        `Failed to fetch recent media for accountId ${accountId}:`,
        (error as Error).message,
      );
      throw new Error('Unable to retrieve recent media');
    }
  }

  async getInstagramRecentMedia(accountId: string) {
    const account =
      await this.instagramAccountRepositoryService.getAccount(accountId);
    console.log(account);
    if (!account) throw new Error('Token not found');
    const mediaWithInsights = await this.getRecentMedia(
      accountId,
      account.access_token,
    );
    console.log(mediaWithInsights);

    try {
      await this.instagramMediaRepositoryService.insertMultipleMediaDetails(
        mediaWithInsights,
      );
    } catch (error) {
      console.error('Error inserting media details:', error);
      throw error;
    }
    return mediaWithInsights;
  }

  async addInstagramStoryAutomation(
    storyId: string,
    input: Record<string, any>,
  ) {
    try {
      console.log('tag value:', input);
      if (input === undefined || input === null) {
        throw new Error('Input is undefined or null');
      }
      input['id'] = storyId;
      return await this.instagramStoryRepositoryService.updateStoryDetails(
        input,
      );
    } catch (error) {
      console.error(
        `Error inserting automation details for ${storyId}:`,
        error,
      );
      throw error;
    }
  }

  async addInstagramMediaAutomation(
    mediaId: string,
    input: Record<string, any>,
  ) {
    try {
      console.log('received input:', input);
      if (input === undefined || input === null) {
        throw new Error('Input is undefined or null');
      }
      input['id'] = mediaId;
      return await this.instagramMediaRepositoryService.updateMediaDetails(
        input,
      );
    } catch (error) {
      console.error(
        `Error inserting automation details for ${mediaId}:`,
        error,
      );
      throw error;
    }
  }

  private isAutomatedPost(image: any): boolean {
    const ai_enabled = image?.ai_enabled;
    const tag_and_value_pair = image?.tag_and_value_pair;

    // Check ai_enabled logic
    if (ai_enabled && typeof ai_enabled === 'object') {
      for (const category of Object.values(ai_enabled)) {
        if (category && typeof category === 'object') {
          const mode = (category as any)?.mode;
          if (mode && mode !== 'leave_comment') {
            return true;
          }
        }
      }
    }

    // Check tag_and_value_pair as array
    if (Array.isArray(tag_and_value_pair) && tag_and_value_pair.length > 0) {
      return true;
    }

    return false;
  }

  /** An ad is automated by its AI settings or by keyword + DM automation. */
  private isAutomatedAd(ad: any): boolean {
    if (this.isAutomatedPost(ad)) return true;

    // Keyword + DM needs both a trigger and a DM to send
    const { tags, reply_to_all, dm_payload } = ad?.keyword_value_pair ?? {};
    const hasTrigger =
      reply_to_all === true || (Array.isArray(tags) && tags.length > 0);
    const hasDm =
      !!dm_payload &&
      typeof dm_payload === 'object' &&
      Object.keys(dm_payload).length > 0;

    return hasTrigger && hasDm;
  }

  async getInstagramMediaFromTable(accountId: string) {
    try {
      console.log(accountId);
      const response =
        await this.instagramMediaRepositoryService.getMediaByAccountId(
          accountId,
        );
      console.log(`DynamoDB Response:`, response);

      // Extract items from response if they exist
      const items = response?.Items || [];

      // Ensure response is an array and limit its length to 15
      if (Array.isArray(items)) {
        return items
          .sort(
            (a, b) =>
              new Date(b.timestamp || 0).getTime() -
              new Date(a.timestamp || 0).getTime(),
          )
          .slice(0, 15)
          .map((item) => ({
            ...presentInstagramMedia(item),
            is_automated: this.isAutomatedPost(item),
          }));
      } else {
        console.warn('Unexpected response type, expected an array:', response);
        return [];
      }
    } catch (error) {
      console.error(`Error getting media details for ${accountId}:`, error);
      throw error;
    }
  }

  async updateAccountMediaOnTable(accountId: string) {
    try {
      console.log(`Updating media for accountId: ${accountId}`);

      // Fetch account details
      const account =
        await this.instagramAccountRepositoryService.getAccount(accountId);
      if (!account) throw new Error('Account not found');

      // Get recent media with insights
      const mediaWithInsights = await this.getRecentMedia(
        accountId,
        account.access_token,
      );
      if (!mediaWithInsights || mediaWithInsights.length === 0) {
        console.warn(`No media found for accountId: ${accountId}`);
        return [];
      }

      // Insert into 'instagram_media_repository' DynamoDB table
      for (const media of mediaWithInsights) {
        await this.instagramMediaRepositoryService.updateMediaDetails(media);
      }

      // Insert into 'instagram_analytics_repository' DynamoDB table
      for (const media of mediaWithInsights) {
        await this.instagramMediaAnalyticsRepositoryService.updateAnalyticsDetails(
          media,
        );
      }

      console.log('media fetched and inserted successfully.');
      return { success: true, message: 'Media updated successfully' };
    } catch (error) {
      console.error(`Error updating media for ${accountId}:`, error);
      return { success: false, message: `Error updating media in the table` };
    }
  }

  // analytics section
  async mediaStatsFromTable(mediaId: string) {
    try {
      console.log('Fetching media stats...');

      // Fetch the full item
      const item =
        await this.instagramMediaAnalyticsRepositoryService.getMediaAnalytics(
          mediaId,
        );

      // Log the full item for debugging
      console.log('Full item:', item);

      const potential_buyers = item?.comment_counts?.potential_buyers ?? 0;
      const DMs_by_us = item?.comment_counts?.tagged_comment_dm ?? 0;
      const inquiry = item?.comment_counts?.inquiry ?? 0;
      const negative_comments = item?.comment_counts?.negative ?? 0;
      const positive_comments = item?.comment_counts?.positive ?? 0;
      const tagged_comment = item?.comment_counts?.tagged_comment ?? 0;
      const tagged_comment_dm = item?.comment_counts?.tagged_comment_dm ?? 0;

      const comment_by_us =
        potential_buyers +
        inquiry +
        negative_comments +
        positive_comments +
        tagged_comment +
        tagged_comment_dm;

      // Extract only numerical stats
      const stats = {
        comment_by_us: comment_by_us,
        potential_buyers: potential_buyers,
        DMs_by_us: DMs_by_us,
        inquiry: inquiry,
        negative_comments: negative_comments,
        positive_comments: positive_comments,
        tagged_comment: tagged_comment,
        tagged_comment_dm: tagged_comment_dm,
      };

      console.log('Extracted stats:', stats);
      return stats;
    } catch (error) {
      console.error(`Error fetching media stats for media ${mediaId}:`, error);
      return {
        success: false,
        message: `Error fetching media stats from table`,
      };
    }
  }

  async getCommentsFromAnalyticsTable(mediaId: string, type: string) {
    try {
      // Fetch the full item
      const item =
        await this.instagramMediaAnalyticsRepositoryService.getMediaAnalytics(
          mediaId,
        );

      // Dynamically get the comments based on the type
      // const comments = item?.[type] ?? [];
      const comments = item?.comments_by_type?.[type] ?? [];

      return comments;
    } catch (error) {
      console.error(`Failed to fetch ${type} comments for media ${mediaId}`);
      return {
        success: false,
        message: `Error fetching ${type} comments for media`,
      };
    }
  }

  async getCommentTimeSeriesByIntervals(mediaId: string) {
    try {
      // Fetch the full item
      const item =
        await this.instagramMediaAnalyticsRepositoryService.getMediaAnalytics(
          mediaId,
        );
      const commentTimeseries = item?.comment_timeseries;

      if (!commentTimeseries) {
        return { by_10m: [], by_1h: [] };
      }

      const intervals = {
        by_10m: 600, // 10 minutes in seconds
        by_1h: 3600, // 1 hour in seconds
      };

      const result: Record<string, any[]> = {
        by_10m: [],
        by_1h: [],
      };

      // Helper function to aggregate by interval
      const aggregateByInterval = (
        intervalKey: string,
        intervalSize: number,
      ) => {
        const bucketCounts: Record<number, Record<string, number>> = {};

        for (const type in commentTimeseries) {
          const entries = commentTimeseries[type];

          for (const entry of entries) {
            const ts = entry.ts;
            const bucketTs = ts - (ts % intervalSize);

            if (!bucketCounts[bucketTs]) {
              bucketCounts[bucketTs] = {};
            }

            bucketCounts[bucketTs][type] =
              (bucketCounts[bucketTs][type] ?? 0) + entry.count;
          }
        }

        // Sort and format
        const formatted = Object.keys(bucketCounts)
          .map((ts) => {
            const bucket: any = { ts: Number(ts) };

            for (const type in commentTimeseries) {
              bucket[type] = bucketCounts[ts][type] ?? 0;
            }

            return bucket;
          })
          .sort((a, b) => a.ts - b.ts);

        result[intervalKey] = formatted;
      };

      // Generate both 10m and 1h data
      for (const [key, size] of Object.entries(intervals)) {
        aggregateByInterval(key, size);
      }

      return result;
    } catch (error) {
      console.error(
        `Failed to fetch comment timeseries for media ${mediaId}:`,
        error,
      );
      return {
        success: false,
        message: 'Error fetching comment timeseries data',
      };
    }
  }

  // function to delete the Instagram account
  async deleteInstagramAccount(accountId: string, callerUserId?: string) {
    try {
      // The account row is shared by every linked user, so a linked (non-admin)
      // user only removes their own link instead of deleting it for everyone.
      const account = await this.instagramAccountRepositoryService.getAccount(accountId);
      if (account && account.user_id !== callerUserId) {
        if (!callerUserId) throw new Error('Unable to resolve the requesting user');
        await this.instagramAccountLinkingRepositoryService.removeLink(callerUserId, accountId);
        console.log(`unlinked user ${callerUserId} from account ${accountId}`);
        return { success: true, message: `account has been removed.` };
      }

      // delete the entries from the 'instagram_account_repository'
      await this.instagramAccountRepositoryService.deleteAccount(accountId);
      console.log(`deleted from 'instagram_account_repository'`);

      // const mediaList = await this.instagramMediaRepositoryService.getMediaIdsByAccountId(accountId);
      // console.log(`media id list: ${mediaList}`);

      // const deletePromises = mediaList.map((mediaId) =>
      //   this.instagramMediaAnalyticsRepositoryService.deleteMedia(mediaId) // Reusing existing delete function
      // );

      // await Promise.all(deletePromises);
      // await this.instagramMediaAnalyticsRepositoryService.deleteAccount(
      //   accountId,
      // );
      // console.log(`deleted from 'instagram_analytics_repository'`);

      // // delete the all media which have the given accountId from the 'instagram_media_repository'
      // await this.instagramMediaRepositoryService.deleteAccount(accountId);
      // console.log(`deleted from 'instagram_media_repository'`);

      // // delete all the story for given accountId from the "instagram_story_repository"
      // await this.instagramStoryRepositoryService.deleteAccount(accountId);
      // console.log(`deleted from 'instagram_story_repository'`);

      // // delete all the story-analytics for given accountId from the "instagram_story_analytics_repository"
      // await this.instagramStoryAnalyticsRepositoryService.deleteAccount(
      //   accountId,
      // );
      // console.log(`deleted from 'instagram_story_analytics_repository'`);

      // // delete all the conversation for given accountId from the "instagram_dm_categorization_repository"
      // await this.instagramDMService.deleteAccount(accountId);
      // console.log(`deleted from 'instagram_dm_categorization_repository'`);

      // // delete the instagram account and the attached facebook access_token from the "facebook_access_token_repository"
      // await this.instagramFbAccessTokenService.deleteAccount(accountId);
      // console.log(`delete from 'facebook_access_token_repository'`);

      // // delete all the ads related details for given accountId from "instagram_ads_repository"
      // await this.instagramAdsService.deleteAccount(accountId);
      // console.log(`deleted from 'instagram_ads_repository'`);
      // // delete all the ads analytics related details for given accountId from "instagram_ads_analytics_repository"
      // await this.instagramAdAnalyticsRepositoryService.deleteAccount(accountId);
      // console.log(`deleted from 'instagram_ads_analytics_repository'`);

      // await this.instagramDmMessageDetailsService.deleteConversationDetails(
      //   accountId,
      // );
      // console.log(`deleted from 'instagram_dm_message_details_repository'`);
      // await this.instagramDmMessagesService.deleteConversation(accountId);
      // console.log(`deleted from 'instagram_dm_messages_repository'`);

      // // await new Promise((resolve) => setTimeout(resolve, 2 * 60 * 1000));
      // await this.instagramAccountLevelAnalyticsRepositoryService.deleteAccount(
      //   accountId,
      // );
      // console.log(
      //   `deleted from 'instagram_account_level_analytics_repository'`,
      // );
      return { success: true, message: `account has been removed.` };
    } catch (error) {
      console.error(`Failed to delete the account ${accountId}`);
      return { success: false, message: `Failed to delete the account` };
    }
  }

  async getRecentStory(accountId: string, access_token: string) {
    try {
      // Fetch all the story from Instagram API
      //  console.log(accountId, access_token);
      const storyList = await this.instagramApiService.getStories(
        accountId,
        access_token,
      );
      console.log(storyList);

      // Ensure storyList is always an array
      if (!Array.isArray(storyList)) {
        console.warn(`Expected an array, but received:`, storyList);
        return [];
      }

      return storyList;
    } catch (error) {
      console.error(
        `Failed to fetch recent stroy for accountId ${accountId}:`,
        (error as Error).message,
      );
      throw new Error('Unable to retrieve recent story');
    }
  }

  async uploadToS3(imageUrl: string, key: string): Promise<string> {
    const response = await axios.get(imageUrl, { responseType: 'arraybuffer' });

    const uploadParams = {
      Bucket: 'influex-bucket',
      Key: key,
      Body: response.data,
      ContentType: 'image/jpeg',
    };

    await s3Client.send(new PutObjectCommand(uploadParams));

    return `https://influex-bucket.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;
  }

  // story function
  async updateAccountStoryOnTable(accountId: string) {
    try {
      console.log(`Updating story for accountId: ${accountId}`);

      // Fetch account details
      const account =
        await this.instagramAccountRepositoryService.getAccount(accountId);
      if (!account) throw new Error('Account not found');

      const storyDetails = await this.getRecentStory(
        accountId,
        account.access_token,
      );
      if (!storyDetails || storyDetails.length === 0) {
        console.warn(`No story found for accountId: ${accountId}`);
        return [];
      }

      const now = new Date();
      // Insert into 'instagram_media_repository' DynamoDB table
      for (const story of storyDetails) {
        const storyTimestamp = new Date(story.timestamp);
        const hoursDiff =
          (now.getTime() - storyTimestamp.getTime()) / (1000 * 60 * 60);
        const isActive = hoursDiff <= 24;

        // Pick thumbnail for VIDEO, media_url for IMAGE
        const imageUrl =
          story.media_type === 'VIDEO' && story.thumbnail_url
            ? story.thumbnail_url
            : story.media_url;

        // Upload to S3 and get new URL
        const s3Key = `instagram/stories/${accountId}/${story.id}.jpg`;
        const s3Url = await this.uploadToS3(imageUrl, s3Key);

        const response = await this.instagramStoryRepositoryService.getStory(
          story.id,
        );
        const existingStory = response?.Item || null;

        const storyWithExtras = {
          ...story,
          accountId,
          IsActive: isActive,
          media_url: s3Url, // Use S3 URL
          // image_data: imageBase64,
          tag_and_value_pair:
            existingStory && 'tag_and_value_pair' in existingStory
              ? existingStory.tag_and_value_pair
              : {},
        };
        await this.instagramStoryRepositoryService.updateStoryDetails(
          storyWithExtras,
        );
      }

      for (const story of storyDetails) {
        await this.instagramStoryAnalyticsRepositoryService.updateStoryAnalytics(
          {
            id: story?.id,
            account_id: accountId,
          },
        );

        console.log('story fetched and inserted successfully.');
      }

      return { success: true, message: 'Story updated successfully' };
    } catch (error) {
      console.error(`Error updating stroy for ${accountId}:`, error);
      return {
        success: false,
        message: `Error updating story in the table ${error}`,
      };
    }
  }

  async getInstagramStoryFromTable(accountId: string) {
    try {
      console.log('accountId:', accountId);
      const response =
        await this.instagramStoryRepositoryService.getStoryByAccountId(
          accountId,
        );

      console.log(`DynamoDB Response:`, response);

      const items = response?.Items || [];
      const now = new Date();

      if (!Array.isArray(items)) {
        console.warn('Unexpected response type, expected an array:', response);
        return [];
      }

      const updatedItems = await Promise.all(
        items
          .sort(
            (a, b) =>
              new Date(b.timestamp || 0).getTime() -
              new Date(a.timestamp || 0).getTime(),
          )
          .slice(0, 15)
          .map(async (item) => {
            const storyTimestamp = new Date(item.timestamp as string);
            const hoursDiff =
              (now.getTime() - storyTimestamp.getTime()) / (1000 * 60 * 60);
            const isActive = hoursDiff <= 24;

            if (item.IsActive !== isActive) {
              await this.instagramStoryRepositoryService.updateStoryDetails({
                ...item,
                IsActive: isActive,
              });
              console.log(
                `Updated IsActive for story ${item.id} → ${isActive}`,
              );
            }

            return {
              ...item,
              IsActive: isActive,
              is_automated: this.isAutomatedPost(item),
            };
          }),
      );

      // Return only active stories
      // return updatedItems.filter(item => item.IsActive);
      return updatedItems;
    } catch (error) {
      console.error(`Error getting media details for ${accountId}:`, error);
      throw error;
    }
  }

  async getStoryDetailsFromTable(storyId: string) {
    try {
      const response =
        await this.instagramStoryRepositoryService.getStory(storyId);
      const item = response?.Item ?? {};

      item.is_automated = this.isAutomatedPost(item);
      return item;
    } catch (error) {
      console.error(`Error getting story details for media ${storyId}:`, error);
      throw error;
    }
  }

  async getStoryStatsFromTable(storyId: string) {
    try {
      const now = new Date();
      const detailsResponse =
        await this.instagramStoryRepositoryService.getStory(storyId);
      const timestamp = detailsResponse?.Item?.timestamp;

      if (!timestamp) {
        console.warn(`No timestamp found for storyId: ${storyId}`);
        return {};
      }

      const storyTimestamp = new Date(timestamp);
      const hoursDiff =
        (now.getTime() - storyTimestamp.getTime()) / (1000 * 60 * 60);
      const isActive = hoursDiff <= 24;

      if (isActive) {
        const analyticsResponse =
          await this.instagramStoryAnalyticsRepositoryService.getStoryAnalytics(
            storyId,
          );
        return analyticsResponse?.Item ?? {};
      }

      return {};
    } catch (error) {
      console.error(`Failed to get story-analytics for ${storyId}:`, error);
      return {};
    }
  }

  async getDMCategorization(accountId: string) {
    try {
      const conversations =
        await this.instagramDMService.getConversationsByAccountId(accountId);
      const items = conversations.Items || [];

      const simplified = items.map((item) => ({
        id: item.id,
        sender_username: item.sender_username,
        recipient_username: item.recipient_username,
        sender_pic_url: item.sender_pic_url,
        recipient_pic_url: item.recipient_pic_url,
        category: item.category,
        sender_data: item.sender_data,
        sender_id: item.senderId,
        recipient_id: item.recipientId,
      }));

      return simplified;
    } catch (error) {
      console.error(`Failed to get DM categorization for ${accountId}:`, error);
      return {};
    }
  }

  async getDMConversation(conversationId: string) {
    try {
      const conversation =
        await this.instagramDMService.getConversations(conversationId);
      return conversation?.Item ?? [];
    } catch (error) {
      console.error(
        `Failed to get conversation details for ${conversationId}:`,
        error,
      );
      throw error;
    }
  }

  async updateDMCategory(
    conversationId: string,
    response: Record<string, any>,
  ) {
    try {
      console.log('received input:', response);
      if (!response) {
        throw new Error('Input is undefined or null');
      }
      response['id'] = conversationId;
      return await this.instagramDMService.updateConversationDetails(response);
    } catch (error) {
      console.error(
        `Failed to PUT conversation category for ${conversationId}:`,
        error,
      );
      throw error;
    }
  }

  async getSummaries(mediaId: string) {
    try {
      const mediaItem =
        await this.instagramMediaAnalyticsRepositoryService.getMediaAnalytics(
          mediaId,
        );

      if (!mediaItem) {
        throw new Error(`Media item not found for mediaId: ${mediaId}`);
      }

      const negativeSummary =
        mediaItem.negative_summary || 'No negative summary available.';
      const inquirySummary =
        mediaItem.inquiry_summary || 'No inquiry summary available.';

      return {
        negative_summary: negativeSummary,
        inquiry_summary: inquirySummary,
      };
    } catch (error) {
      console.error(`Failed to get summaries details for ${mediaId}:`, error);
      throw error;
    }
  }

  // story apis
  // async updateAdsOnTable(accountId: string, input: Record<string, any>) {
  //   try {
  //     const isAccountIdPresent = await this.instagramFbAccessTokenService.isIdPresent(accountId);
  //     if (isAccountIdPresent == false) {
  //         if (input?.code != null) {
  //           console.log("instagram authorization code:", input.code);
  //           const tokenResponse = await this.facebookApiService.getAccessTokenAds(input.code);
  //           console.log("access token using authorization code:", tokenResponse);
  //           // await this.instagramFbAccessTokenService.insertFacebookDetails({"id": accountId, "access_token": tokenResponse.access_token});

  //           const ads_lst = await this.facebookApiService.getAdAccounts(tokenResponse.access_token);

  //           // pro user id
  //           const account = await this.instagramAccountRepositoryService.getAccount(accountId);
  //           const pro_user_id = account?.pro_user_id;

  //           console.log("pro user id:", pro_user_id);

  //           if (!pro_user_id) {
  //             return {
  //               statusCode: 400,
  //               message: `pro_user_id is not present for the given Instagram account.`,
  //               success: false,
  //             };
  //           }

  //           // Add accountId to each ad in the list
  //           const enriched_ads_lst = ads_lst.map(ad => ({
  //             ...ad,
  //             account_id: accountId,
  //           }));

  //           console.log('Enriched ads list:', enriched_ads_lst);

  //           for (const ad of enriched_ads_lst) {
  //             console.log("this is one of the enriched ad:", ad);
  //             let ad_details = await this.facebookApiService.getAdCreatives(ad.id, tokenResponse.access_token);
  //             for (const ad_detail of ad_details) {
  //               console.log("ad details:", ad_detail);

  //               // ✅ Validation: accountId must match instagram_user_id
  //               const igUserId = ad_detail?.instagram_user_id;
  //               if (igUserId !== pro_user_id) {
  //                 throw new BadRequestException(
  //                   "Facebook account is not connected to this Instagram user. Only accounts linked to the Instagram profile are allowed."
  //                 );
  //               }

  //               const new_ad_detail = {...ad_detail, "accountId": ad.account_id, "adId": ad.id}

  //               const ad_analytics_detail =  {
  //                                             "id": new_ad_detail.id,
  //                                             "accountId": new_ad_detail.accountId,
  //                                             "effective_instagram_media_id": new_ad_detail?.effective_instagram_media_id,
  //                                             "adId": new_ad_detail.adId
  //               }

  //               if (new_ad_detail?.effective_instagram_media_id != null) {
  //                 await this.instagramAdsService.updateAdsDetails(new_ad_detail)
  //                 await this.instagramAdAnalyticsRepositoryService.updateAdAnalytics(ad_analytics_detail);
  //               }

  //             }
  //           }

  //           console.log('ads being inserted successfully!!!!')
  //           await this.instagramFbAccessTokenService.insertFacebookDetails({"id": accountId, "access_token": tokenResponse.access_token});

  //         }
  //     }
  //     else {

  //         const facebookItem = await this.instagramFbAccessTokenService.getFacebookDetails(accountId);
  //         const access_token = await facebookItem?.Item?.access_token;

  //         const ads_lst = await this.facebookApiService.getAdAccounts(access_token);

  //         // Add accountId to each ad in the list
  //         const enriched_ads_lst = ads_lst.map(ad => ({
  //           ...ad,
  //           account_id: accountId,
  //         }));

  //         console.log('Enriched ads list:', enriched_ads_lst);

  //         for (const ad of enriched_ads_lst) {
  //           console.log("this is one of the enriched ad:", ad);
  //           let ad_details = await this.facebookApiService.getAdCreatives(ad.id, access_token);
  //           for (const ad_detail of ad_details) {
  //             console.log("ad details:", ad_details);
  //             const new_ad_detail = {...ad_detail, "accountId": ad.account_id, "adId": ad.id}
  //             console.log("new ad details:", new_ad_detail);

  //             if (new_ad_detail?.effective_instagram_media_id != null) {
  //               await this.instagramAdsService.updateAdsDetails(new_ad_detail)
  //             }
  //           }
  //         }
  //         console.log('ads being inserted successfully!!!!')

  //     }

  //     return {success: true, message: `ads being inserted successfully!!!!`};

  //   } catch (error) {
  //     console.error(`Failed to update ad details ${accountId}:`, error);
  //     throw error;
  //   }
  // }

  // Refresh the stored long-lived token when it has less than this much life left.
  private readonly FB_TOKEN_REFRESH_WINDOW_SECONDS = 30 * 24 * 60 * 60;

  /**
   * Return a usable Facebook token for the account, refreshing it first when
   * it is within FB_TOKEN_REFRESH_WINDOW_SECONDS of expiry (or has no
   * expires_at, i.e. a row stored before expiry tracking existed).
   * - Meta says the token is dead (code 190): throw 401 FB_TOKEN_INVALID so the
   *   frontend can ask the user to reconnect.
   * - Any other refresh failure: log it and keep using the stored token.
   */
  async refreshFacebookToken(accountId: string) {
    const row = (
      await this.instagramFbAccessTokenService.getFacebookDetails(accountId)
    )?.Item;
    if (!row?.access_token) {
      throw new BadRequestException(
        'Facebook is not connected for this account',
      );
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const secondsLeft = row.expires_at ? row.expires_at - nowSec : 0;

    if (secondsLeft > this.FB_TOKEN_REFRESH_WINDOW_SECONDS) {
      return {
        refreshed: false,
        access_token: row.access_token,
        expires_at: row.expires_at,
      };
    }

    try {
      const fresh = await this.facebookApiService.exchangeForLongLivedToken(
        row.access_token,
      );
      await this.instagramFbAccessTokenService.insertFacebookDetails({
        id: accountId,
        access_token: fresh.access_token,
        expires_at: fresh.expires_at,
        updated_at: new Date().toISOString(),
      });
      console.log('Facebook token refreshed for account:', accountId);
      return { refreshed: true, ...fresh };
    } catch (error: any) {
      if (error?.response?.data?.error?.code === 190) {
        throw new UnauthorizedException({
          code: 'FB_TOKEN_INVALID',
          message: 'Facebook connection expired. Please reconnect Facebook.',
        });
      }
      console.error(
        'Facebook token refresh failed, using stored token:',
        error?.response?.data || error?.message,
      );
      return {
        refreshed: false,
        access_token: row.access_token,
        expires_at: row.expires_at,
      };
    }
  }

  // Ads are pulled from Meta at most this often; in between, our table is served.
  private readonly ADS_SYNC_INTERVAL_SECONDS = 15 * 60;

  /**
   * Bring the stored ads up to date with Meta. With a `code` it (re)connects
   * Facebook and always syncs; without one it returns right away if a sync ran
   * within ADS_SYNC_INTERVAL_SECONDS.
   */
  async updateAdsOnTable(accountId: string, input: Record<string, any>) {
    try {
      const isAccountIdPresent =
        await this.instagramFbAccessTokenService.isIdPresent(accountId);
      let accessToken: string;
      console.log('isAccountIdPresent:', isAccountIdPresent);

      // 1. Get access token
      // A fresh authorization code always wins: on (re)connect we exchange it for a
      // new long-lived token and overwrite whatever is stored, so an expired or
      // invalidated token never blocks a reconnect.
      if (input?.code) {
        const tokenResponse = await this.facebookApiService.getAccessTokenAds(
          input.code,
        );
        accessToken = tokenResponse.access_token;
        const tokenRecord = {
          id: accountId,
          access_token: accessToken,
          expires_at: tokenResponse.expires_at,
          updated_at: new Date().toISOString(),
        };

        await this.instagramFbAccessTokenService.insertFacebookDetails(tokenRecord);
        console.log('New long-lived Facebook token stored for account:', accountId);
      } else if (!isAccountIdPresent) {
        console.log('Account ID not present and no code given, input:', input);
        throw new BadRequestException(
          'Missing authorization code for new account',
        );
      } else {
        // Stored token: refresh it first if it is close to expiry.
        const token = await this.refreshFacebookToken(accountId);
        accessToken = token.access_token;
      }

      // 2. Get pro_user_id, used to pick this Instagram account's ads
      const account =
        await this.instagramAccountRepositoryService.getAccount(accountId);
      const proUserId = account?.pro_user_id;

      if (!proUserId) {
        return {
          statusCode: 400,
          message: `pro_user_id is not present for the given Instagram account.`,
          success: false,
        };
      }

      // 3. Skip if a sync ran recently. Connecting stores a fresh token row
      // without ads_synced_at, so a (re)connect always gets past this.
      const claimedAt = await this.instagramFbAccessTokenService.claimAdsSync(
        accountId,
        this.ADS_SYNC_INTERVAL_SECONDS,
      );
      if (!claimedAt) {
        return { success: true, message: 'Ads are already up to date' };
      }

      // 4. Sync
      try {
        const adsSaved = await this.syncAds(accountId, proUserId, accessToken);
        return {
          success: true,
          message:
            adsSaved > 0
              ? 'Ads inserted successfully!'
              : 'No instagram Ads available in this account!!!',
        };
      } catch (error) {
        await this.instagramFbAccessTokenService.releaseAdsSync(
          accountId,
          claimedAt,
        );
        throw error;
      }
    } catch (error) {
      console.error(`Failed to update ad-details for ${accountId}:`, error);
      throw error;
    }
  }

  /** Pull this Instagram account's ads from Meta into our tables. */
  private async syncAds(
    accountId: string,
    proUserId: string,
    accessToken: string,
  ): Promise<number> {
    const [adAccounts, storedAds] = await Promise.all([
      this.facebookApiService.getAdAccounts(accessToken),
      this.instagramAdsService.getAdsByAccountId(accountId),
    ]);

    // One login can see dozens of ad accounts, so read them in parallel. One
    // unreadable ad account must not block the others; a dead token must.
    let failedAccounts = 0;
    const adsPerAccount = await mapWithConcurrency(
      adAccounts,
      20,
      async (adAccount) => {
        try {
          return await this.facebookApiService.getAdsWithCreativesAndInsights(
            adAccount.id,
            accessToken,
          );
        } catch (error) {
          if (error instanceof UnauthorizedException) throw error;
          failedAccounts++;
          return [];
        }
      },
    );
    if (adAccounts.length > 0 && failedAccounts === adAccounts.length) {
      throw new InternalServerErrorException('Failed to retrieve Facebook ads');
    }

    // Keep only ads that run on this Instagram account
    const activeAds = adsPerAccount.flat().filter((ad) => {
      const igUserId = ad.object_story_spec?.instagram_user_id;
      return (
        ad.effective_instagram_media_id && (!igUserId || igUserId === proUserId)
      );
    });

    // Meta's media URLs expire. Ads that are no longer active aren't in the list
    // above, so re-read the stored ones whose URLs are missing or running out.
    const activeIds = new Set(activeAds.map((ad) => ad.ad_id));
    const staleIds = storedAds.Items
      .filter((ad) => !activeIds.has(ad.id) && this.needsAdUrlRefresh(ad))
      .map((ad) => ad.id as string)
      .slice(0, 100);
    const staleAds = await this.facebookApiService.getAdsByIds(
      staleIds,
      accessToken,
    );

    const ads = await this.facebookApiService.attachAdUrls(
      [...activeAds, ...staleAds.filter((ad) => ad.media_url)],
      accessToken,
    );

    // A value Meta didn't return this time must not wipe the stored one.
    const withoutNulls = (record: Record<string, any>) =>
      Object.fromEntries(Object.entries(record).filter(([, v]) => v !== null));

    await mapWithConcurrency(ads, 20, async (ad) => {
      if (!activeIds.has(ad.ad_id)) {
        await this.instagramAdsService.updateAdsDetails(
          withoutNulls({
            id: ad.ad_id,
            media_url: ad.media_url,
            thumbnail_url: ad.thumbnail_url,
            instagram_permalink_url: ad.instagram_permalink_url,
            permalink: ad.permalink,
          }),
        );
        return;
      }

      await Promise.all([
        this.instagramAdsService.updateAdsDetails(
          withoutNulls({ ...ad, id: ad.ad_id, adId: ad.ad_id, accountId }),
        ),
        this.instagramAdAnalyticsRepositoryService.updateAdAnalytics({
          id: ad.ad_id,
          adId: ad.ad_id,
          accountId,
          creativeId: ad.creative_id,
          effective_instagram_media_id: ad.effective_instagram_media_id,
        }),
      ]);
    });

    console.log(
      `Ads sync for ${accountId}: ${adAccounts.length} ad accounts (${failedAccounts} failed), ${activeAds.length} active ads, ${staleAds.length} refreshed`,
    );
    return activeAds.length;
  }

  /** True if a stored ad lacks a URL or its media URL expires within a day. */
  private needsAdUrlRefresh(ad: Record<string, any>): boolean {
    if (!ad.media_url || !ad.thumbnail_url || !ad.permalink) return true;
    const inOneDay = Date.now() / 1000 + 24 * 60 * 60;
    return [ad.media_url, ad.thumbnail_url].some((url) => {
      // Meta CDN URLs carry their expiry as a hex unix timestamp in `oe`.
      const expiry = /[?&]oe=([0-9a-f]+)/i.exec(url)?.[1];
      return expiry ? parseInt(expiry, 16) < inOneDay : false;
    });
  }

  /**
   * The account's ads, newest first. With a `limit` it returns one page; send
   * back `pagination.nextCursor` as `cursor` to get the next one.
   */
  async getAdsFromTable(
    accountId: string,
    { cursor, limit }: AdsPaginationQueryDto = {},
  ) {
    try {
      const isAccountPresent =
        await this.instagramFbAccessTokenService.isIdPresent(accountId);
      if (isAccountPresent == false) {
        return {
          is_facebook_added: isAccountPresent,
          ads: [],
          pagination: { hasMore: false, count: 0, limit: limit ?? 0 },
        };
      }

      // Refresh from Meta if due. If that fails, still return the stored ads and
      // tell the frontend when the user has to reconnect Facebook. Only the first
      // page does this, so "load more" stays fast.
      let fbTokenInvalid = false;
      if (!cursor) {
        try {
          await this.updateAdsOnTable(accountId, {});
        } catch (error) {
          fbTokenInvalid = error instanceof UnauthorizedException;
        }
      }

      const { Items } =
        await this.instagramAdsService.getAdsByAccountId(accountId);

      // Meta's ad ids are numeric and grow over time. Continuing after the last
      // id, not an offset, keeps pages right when a sync adds ads in between.
      const newestFirst = (a: string, b: string) =>
        b.length - a.length || (a === b ? 0 : b > a ? 1 : -1);
      const remaining = Items.filter(
        (ad) => !cursor || newestFirst(cursor, ad.id) < 0,
      ).sort((a, b) => newestFirst(a.id, b.id));
      const page = limit ? remaining.slice(0, limit) : remaining;
      const hasMore = page.length < remaining.length;

      return {
        is_facebook_added: true,
        fbTokenInvalid,
        ads: page.map((ad) => ({
          ...ad,
          is_automated: this.isAutomatedAd(ad),
        })),
        pagination: {
          nextCursor: hasMore
            ? (page[page.length - 1].id as string)
            : undefined,
          hasMore,
          count: page.length,
          limit: limit ?? page.length,
        },
      };
    } catch (error) {
      console.error(
        `Failed to get ad details for account: ${accountId}`,
        error,
      );
      throw error;
    }
  }

  async isFacebookLinked(accountId: string) {
    try {
      const isAccountPresent =
        await this.instagramFbAccessTokenService.isIdPresent(accountId);
      console.log('isFacebook linked:', isAccountPresent);
      if (isAccountPresent == true) {
        return { success: true, is_facebook_added: true };
      }
      return { success: true, is_facebook_added: false };
    } catch (error) {
      console.error(
        `Failed to facebook account linked status to instagram account: ${accountId}`,
        error,
      );
      throw error;
    }
  }

  async getAdDetails(adId: string) {
    try {
      const ad_detail = await this.instagramAdsService.getAds(adId); // <--- await here
      const is_automated = this.isAutomatedAd(ad_detail.Item);
      return {
        ...ad_detail,
        // The frontend reads the ad, including is_automated, from Item
        Item: ad_detail.Item && { ...ad_detail.Item, is_automated },
        is_automated,
      };
    } catch (error) {
      console.error(`Failed to get details for ad: ${adId}`, error);
      throw error;
    }
  }

  async addInstagramAdAutomation(adId: string, input: Record<string, any>) {
    try {
      console.log('tag value:', input);
      if (input === undefined || input === null) {
        throw new Error('Automation is undefined or null');
      }
      input['id'] = adId;
      return await this.instagramAdsService.updateAdsDetails(input);
    } catch (error) {
      console.error(`Error inserting automation details for ${adId}:`, error);
      throw error;
    }
  }

  async getAdStatsFromTable(adId: string) {
    try {
      const result =
        await this.instagramAdAnalyticsRepositoryService.getAdAnalytics(adId);
      console.log('result ad stats:', result);
      const item = result?.Item?.comment_counts;
      console.log('item ad stats:', item);

      return {
        positive_counts: item?.positive,
        negative_counts: item?.negative,
        potential_buyers_count: item?.potential_buyers,
        inquiry_count: item?.inquiry,
        others_count: item?.others,
      };
    } catch (error) {
      console.error(
        `Error getting ad analytic stats details for ${adId}:`,
        error,
      );
      throw error;
    }
  }

  async getCommentsFromAdAnalyticsTable(
    adId: string,
    type: 'positive' | 'negative' | 'potential_buyers' | 'inquiry',
  ) {
    try {
      const result =
        await this.instagramAdAnalyticsRepositoryService.getAdAnalytics(adId);
      const item = result?.Item;

      if (!item) {
        console.warn(`No analytics found for adId: ${adId}`);
        return [];
      }

      const key = `${type}_comments`; // Dynamically build the field name
      const comments = item?.[key] ?? [];

      return comments;
    } catch (error) {
      console.error(`Failed to fetch ${type} comments for media ${adId}`);
      return {
        success: false,
        message: `Error fetching ${type} comments for ad`,
      };
    }
  }

  // async dmReply(accountId: string, input: { type: string; recipientId: string; content: string }) {
  //     try {
  //       console.log("accountId:", accountId);
  //       console.log("input:", input);

  //       const account = await this.instagramAccountRepositoryService.getAccount(accountId);
  //       if (!account) throw new Error('Token not found');
  //       const { access_token } = account;

  //       console.log(`access token: ${access_token}`);

  //       // Construct the message payload
  //       const payload = {
  //         recipient: {
  //           id: input.recipientId
  //         },
  //         message: {
  //           text: input.content
  //         }
  //       };

  //       const response = await fetch(`https://graph.instagram.com/v23.0/${accountId}/messages`, {
  //         method: 'POST',
  //         headers: {
  //           'Authorization': `Bearer ${access_token}`,
  //           'Content-Type': 'application/json'
  //         },
  //         body: JSON.stringify(payload)
  //       });

  //       const result = await response.json();
  //       console.log('result:', result);

  //       if (!response.ok) {
  //        console.error(`Instagram API error:`, result);
  //        return { success: false, message: result.error?.message || 'Unknown error' };
  //      }

  //     return { success: true, message: 'Message sent successfully', data: result };

  //     } catch (error) {
  //        console.error(`Failed to send message for ${accountId}`, error);
  //       return { success: false, message: `Failed to send message for ${accountId}` };
  //     }
  //   }

  async dmReply(
    accountId: string,
    input: {
      type: 'text' | 'image' | 'video' | 'audio';
      recipientId: string;
      content: string;
    },
  ): Promise<{ success: boolean; message: string; data?: any }> {
    try {
      console.log('accountId:', accountId);
      console.log('input:', input);

      const account =
        await this.instagramAccountRepositoryService.getAccount(accountId);
      if (!account) {
        throw new Error('Access token not found for account');
      }

      const { access_token, pro_user_id: igId } = account;
      if (!igId) {
        throw new Error(
          'Instagram ID (pro_user_id) is missing for this account',
        );
      }

      // Construct the payload
      const payload =
        input.type === 'text'
          ? {
              recipient: { id: input.recipientId },
              message: { text: input.content },
            }
          : {
              recipient: { id: input.recipientId },
              message: {
                attachment: {
                  type: input.type,
                  payload: { url: input.content },
                },
              },
            };

      const response = await fetch(
        `https://graph.instagram.com/v23.0/${igId}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        },
      );

      const result = await response.json();
      console.log('Instagram API result:', result);

      if (!response.ok) {
        console.error('Instagram API error:', result);
        return {
          success: false,
          message: result.error?.message || 'Unknown error from Instagram API',
          data: result,
        };
      }

      return {
        success: true,
        message: 'Message sent successfully',
        data: result,
      };
    } catch (error: any) {
      console.error(
        `Failed to send message for account ${accountId}:`,
        error?.message || error,
      );
      return {
        success: false,
        message: `Failed to send message for account ${accountId}`,
        data: error?.response?.data || null,
      };
    }
  }

  //////////////////////////////////////////////////////////////////////////////////////////////////////////////
  /////////////////////////////////////////  ACCOUNT LEVEL ANALYTICS  //////////////////////////////////////////
  //////////////////////////////////////////////////////////////////////////////////////////////////////////////

  async getAccountLevelAnalytics(accountId: string) {
    try {
      // run all updates in parallel
      await Promise.allSettled([
        this.updateAccountMediaOnTable(accountId),
        this.updateAdsOnTable(accountId, {}),
        this.updateAccountStoryOnTable(accountId),
      ]).then((results) => {
        results.forEach((result, idx) => {
          if (result.status === 'rejected') {
            const fn = [
              'updateAccountMediaOnTable',
              'updateAdsOnTable',
              'updateAccountStoryOnTable',
            ][idx];
            console.error(`${fn} failed for ${accountId}:`, result.reason);
          }
        });
      });

      // Fetch the account details
      const stats =
        await this.instagramAccountLevelAnalyticsRepositoryService.getAccountLevelAnalyticsByAccountId(
          accountId,
        );
      const accountInfo =
        await this.instagramAccountRepositoryService.getAccount(accountId);
      if (!accountInfo?.access_token) {
        throw new Error(`Access token not found for accountId: ${accountId}`);
      }
      const { access_token, created_time } = accountInfo ?? {};
      const media_count = await this.instagramApiService.getMediaCount(
        accountId,
        access_token,
      );
      console.log('access token:', access_token);
      console.log('Account Level Analytics:', stats);

      const levels = [
        'account_media',
        'account_ads',
        'account_media_automated_posts',
        'account_ad_automated_posts',
        'account_dm_automated_posts',
      ];

      if (!stats || !stats.Items || stats.Items.length === 0) {
        throw new Error(`No analytics found for accountId: ${accountId}`);
      }

      const getByLevel = (level: string) =>
        (stats.Items || []).find((item: any) => item.level === level) || {};

      const media = getByLevel('account_media');
      const media_post = getByLevel('account_media_automated_posts');
      const ads = getByLevel('account_ads');
      const ads_post = getByLevel('account_ad_automated_posts');
      const stories = getByLevel('account_story');
      const stories_post = getByLevel('account_story_automated_posts');
      const dm = getByLevel('account_dm_automated_posts');

      console.log('Media Analytics:', media);

      const collapsed = {
        comments: (media.total_comments || 0) + (ads.total_comments || 0),
        dms: (media.total_dms || 0) + (ads.total_dms || 0),
        negative: (media.negative || 0) + (ads.negative || 0),
        unreplied: dm.total_unreplied || 0,
        total_posts:
          (media_count || media_post.total_post || 0) +
          (ads_post.total_post || 0) +
          (stories_post.total_post || 0),
        automated_posts:
          (media_post.automated_post || 0) +
          (ads_post.automated_post || 0) +
          (stories_post.automated_post || 0),
      };

      const mediaDetails = {
        total_comments: media.total_comments || 0,
        replied_comments:
          (media.inquiry || 0) +
          (media.positive || 0) +
          (media.negative || 0) +
          (media.potential_buyers || 0) +
          (media.tagged_comment || 0) +
          (media.tagged_comment_dm || 0) +
          (media.inquiry_dm || 0),
        buyers:
          (media.potential_buyers || 0) +
          (media.potential_buyers_no_automation || 0),
        inquiries:
          (media.inquiry || 0) +
          (media.inquiry_no_automation || 0) +
          (media.inquiry_dm || 0),
        negative_comments:
          (media.negative || 0) + (media.negative_no_automation || 0),
        positive_comments:
          (media.positive || 0) + (media.positive_no_automation || 0),
        others: media.other_comments || 0,
        tagged_comment:
          (media.tagged_comment || 0) + (media.tagged_comment_dm || 0),
        total_post: media_count || media_post.total_post || 0,
        automated_post: media_post.automated_post || 0,
      };

      const adsDetails = {
        total_comments: ads.total_comments || 0,
        replied_comments:
          (ads.inquiry || 0) +
          (ads.positive || 0) +
          (ads.negative || 0) +
          (ads.potential_buyers || 0) +
          (ads.tagged_comment || 0) +
          (ads.tagged_comment_dm || 0),
        buyers: ads.potential_buyers || 0,
        inquiries: ads.inquiry || 0,
        negative_comments: ads.negative || 0,
        positive_comments: ads.positive || 0,
        others:
          (ads.others || 0) +
          (ads.positive_no_automation || 0) +
          (ads.negative_no_automation || 0) +
          (ads.potential_buyers_no_automation || 0) +
          (ads.inquiry_no_automation || 0),
        tagged_comment:
          (ads.tagged_comment || 0) + (ads.tagged_comment_dm || 0),
        total_ads: ads_post.total_post || 0,
        automated_ads: ads_post.automated_post || 0,
      };

      const storyDetails = {
        tagged_comments: stories.tagged || 0,
        others: stories.others || 0,
        total_comments: stories.total_comments || 0,
        total_stories: stories_post.total_post || 0,
        automated_stories: stories_post.automated_post || 0,
      };

      const dmDetails = {
        total_unreplied: dm.total_unreplied || 0,
        total_dm: dm.total_dm || 0,
        others: dm.category_others || 0,
        lead: dm.category_lead || 0,
        inquiry: dm.category_inquiry || 0,
        collaboration: dm.category_collaboration || 0,
      };

      const expanded = {
        media: mediaDetails,
        ads: adsDetails,
        stories: storyDetails,
        dm: dmDetails,
      };

      console.log('Collapsed Analytics:', collapsed);

      // // Combine all metrics into a single response
      return {
        accountId,
        collapsed,
        expanded,
        updated_at: new Date().toISOString(),
        added_at: created_time,
      };
    } catch (error) {
      console.error(
        `Failed to fetch account analytics for ${accountId}:`,
        error,
      );
      throw new Error('Unable to retrieve account analytics');
    }
  }

  //////////////////////////////////////////////////////////////////////////////////////////////////////////////
  /////////////////////////////////////////  DM LEVEL ANALYTICS  //////////////////////////////////////////////
  //////////////////////////////////////////////////////////////////////////////////////////////////////////////
  async getDMSummaryAnalytics(accountId: string) {
    try {
      // calling update-story
      try {
        await this.updateAccountStoryOnTable(accountId);
      } catch (err) {
        console.error(
          `updateAccountStoryOnTable failed for ${accountId}:`,
          err,
        );
      }

      console.log('Fetching DM level analytics for accountId:', accountId);

      const stats =
        await this.instagramAccountLevelAnalyticsRepositoryService.getAccountLevelAnalytics(
          accountId + '_dm_automated_posts',
        );

      if (!stats || !stats.Item) {
        console.warn(`No DM analytics found for accountId: ${accountId}`);
        return {
          statusCode: 404,
          message: `No DM analytics found for accountId: ${accountId}`,
          data: null,
        };
      }

      // Calculate total_dm if not present
      if (stats.Item.total_dm === undefined || stats.Item.total_dm === null) {
        const category_inquiry = stats.Item.category_inquiry || 0;
        const category_collaboration = stats.Item.category_collaboration || 0;
        const category_others = stats.Item.category_others || 0;
        const category_lead = stats.Item.category_lead || 0;

        stats.Item.total_dm =
          category_inquiry +
          category_collaboration +
          category_others +
          category_lead;
        console.log(
          `Calculated total_dm: ${stats.Item.total_dm} from categories`,
        );
      }

      // If total_dm is 0 but total_unreplied exists, use total_unreplied as total_dm
      if (
        stats.Item.total_dm === 0 &&
        stats.Item.total_unreplied !== undefined &&
        stats.Item.total_unreplied !== null
      ) {
        stats.Item.total_dm = stats.Item.total_unreplied;
        console.log(
          `Using total_unreplied (${stats.Item.total_unreplied}) as total_dm since calculated total_dm was 0`,
        );
      }

      return {
        statusCode: 200,
        message: 'DM analytics retrieved successfully',
        data: stats.Item,
      };
    } catch (error) {
      console.error(`Failed to fetch DM analytics for ${accountId}:`, error);
      return {
        statusCode: 500,
        message: 'Unable to retrieve DM analytics',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async getDMConversations(accountId: string) {
    try {
      // calling update-story
      try {
        await this.updateAccountStoryOnTable(accountId);
      } catch (err) {
        console.error(
          `updateAccountStoryOnTable failed for ${accountId}:`,
          err,
        );
      }

      // Fetch all conversations for the account
      const { items, lastEvaluatedKey } =
        await this.instagramDmMessageDetailsService.getConversationDetails(
          accountId,
        );
      console.log('DM Conversations:', items);

      if (!items || items.length === 0) {
        return [];
      }

      // Optionally return pagination key as well if you need to load more pages
      return { items, lastEvaluatedKey };
    } catch (error) {
      console.error(`Failed to get DM conversations for ${accountId}:`, error);
      throw new Error('Unable to retrieve DM conversations');
    }
  }

  async searchDMConversations(accountId: string, query: DmSearchQueryDto) {
    const prefix = query.username.trim().replace(/^@+/, '').toLowerCase();
    if (!prefix) {
      return { items: [], nextCursor: null };
    }

    const account =
      await this.instagramAccountRepositoryService.getAccount(accountId);
    const businessUserId = account?.pro_user_id;
    if (!businessUserId) {
      throw new BadRequestException(
        `Instagram business user id not found for account ${accountId}`,
      );
    }

    const startKey = query.cursor
      ? this.decodeDmSearchCursor(query.cursor, businessUserId)
      : undefined;

    const { items, lastEvaluatedKey } =
      await this.instagramDmMessageDetailsService.searchByUsername(
        businessUserId,
        prefix,
        query.limit ?? 20,
        startKey,
      );

    return {
      items,
      nextCursor: lastEvaluatedKey
        ? Buffer.from(JSON.stringify(lastEvaluatedKey)).toString('base64url')
        : null,
    };
  }

  private decodeDmSearchCursor(cursor: string, businessUserId: string) {
    let key: unknown;
    try {
      key = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8'));
    } catch {
      throw new BadRequestException('Invalid cursor');
    }

    const isValid =
      !!key &&
      typeof key === 'object' &&
      typeof (key as Record<string, unknown>).id === 'string' &&
      typeof (key as Record<string, unknown>).follower_username === 'string' &&
      (key as Record<string, unknown>).business_user_id === businessUserId;

    if (!isValid) {
      throw new BadRequestException('Invalid cursor');
    }
    return key as Record<string, string>;
  }

  async getDMConversationDetails(account_id: string, conversationId: string) {
    try {
      // Fetch conversation details by ID
      const conversation =
        await this.instagramDmMessagesService.getConversationById(
          conversationId,
        );
      console.log('DM Conversation Details:', conversation);

      if (!conversation || Object.keys(conversation).length === 0) {
        throw new Error(`No conversation found for ID: ${conversationId}`);
      }

      return conversation;
    } catch (error) {
      console.error(
        `Failed to get DM conversation details for ${conversationId}:`,
        error,
      );
      throw new Error('Unable to retrieve DM conversation details');
    }
  }

  //////////////////////////////////////////////////////////////////////////////////////////////////////
  /////////////////////////////////// COMMENT LEVEL ANALYTICS ///////////////////////////////////////////////
  //////////////////////////////////////////////////////////////////////////////////////////////////////

  ////////////////////////////////////////// MEDIA ///////////////////////////////////////////////////////////

  async getMediaAnalytics(accountId: string) {
    try {
      // calling update-media
      try {
        await this.updateAccountMediaOnTable(accountId);
      } catch (err) {
        console.error(
          `updateAccountMediaOnTable failed for ${accountId}:`,
          err,
        );
      }

      const mediaAutomatedPostsResult =
        await this.instagramAccountLevelAnalyticsRepositoryService.getAccountLevelAnalytics(
          accountId + '_media_automated_posts',
        );
      const mediaAutomatedPosts = mediaAutomatedPostsResult?.Item || {};
      const mediaAnalyticsResult =
        await this.instagramAccountLevelAnalyticsRepositoryService.getAccountLevelAnalytics(
          accountId + '_media',
        );
      const mediaAnalytics = mediaAnalyticsResult?.Item || {};

      const { access_token } =
        (await this.instagramAccountRepositoryService.getAccount(accountId)) ??
        {};
      if (!access_token) {
        throw new Error(`Access token not found for accountId: ${accountId}`);
      }
      console.log('access token:', access_token);
      const media_count = await this.instagramApiService.getMediaCount(
        accountId,
        access_token,
      );
      console.log('media count:', media_count);
      mediaAutomatedPosts.total_post = media_count;

      // mediaAutomatedPosts = mediaAutomatedPosts?.Item || {};
      // mediaAnalytics = mediaAnalytics?.Item || {};

      const res = {
        inquiry: mediaAnalytics.inquiry ?? 0,
        inquiry_dm: mediaAnalytics.inquiry_dm ?? 0,
        inquiry_no_automation: mediaAnalytics.inquiry_no_automation ?? 0,
        level: mediaAnalytics.level ?? 'account_media',
        negative: mediaAnalytics.negative ?? 0,
        negative_no_automation: mediaAnalytics.negative_no_automation ?? 0,
        no_automation_comments: mediaAnalytics.no_automation_comments ?? 0,
        other_comments: mediaAnalytics.other_comments ?? 0,
        positive: mediaAnalytics.positive ?? 0,
        positive_no_automation: mediaAnalytics.positive_no_automation ?? 0,
        potential_buyers: mediaAnalytics.potential_buyers ?? 0,
        potential_buyers_no_automation:
          mediaAnalytics.potential_buyers_no_automation ?? 0,
        tagged: mediaAnalytics.tagged ?? 0,
        tagged_comment: mediaAnalytics.tagged_comment ?? 0,
        tagged_comment_dm: mediaAnalytics.tagged_comment_dm ?? 0,
        total_comments: mediaAnalytics.total_comments ?? 0,
        total_dms: mediaAnalytics.total_dms ?? 0,
        media_automated_posts: mediaAutomatedPosts.automated_post ?? 0,
        total_posts: mediaAutomatedPosts.total_post ?? 0,
        total_positive:
          (mediaAnalytics.positive ?? 0) +
          (mediaAnalytics.positive_no_automation ?? 0),
        total_negative:
          (mediaAnalytics.negative ?? 0) +
          (mediaAnalytics.negative_no_automation ?? 0),
        total_potential_buyers:
          (mediaAnalytics.potential_buyers ?? 0) +
          (mediaAnalytics.potential_buyers_no_automation ?? 0),
        total_inquiry:
          (mediaAnalytics.inquiry ?? 0) +
          (mediaAnalytics.inquiry_no_automation ?? 0) +
          (mediaAnalytics.inquiry_dm ?? 0),
        total_tagged:
          (mediaAnalytics.tagged_comment ?? 0) +
          (mediaAnalytics.tagged_comment_dm ?? 0),
        total_others: mediaAnalytics.other_comments ?? 0,
      };

      return res;
    } catch (error) {
      console.error(`Failed to get media analytics for ${accountId}:`, error);
      throw new Error('Unable to retrieve media analytics');
    }
  }

  async getMediaAnalyticsById(accountId: string, mediaId: string) {
    try {
      const mediaAnalytics =
        await this.instagramMediaAnalyticsRepositoryService.getMediaAnalytics(
          mediaId,
        );
      if (!mediaAnalytics || Object.keys(mediaAnalytics).length === 0) {
        throw new Error(`No analytics found for mediaId: ${mediaId}`);
      }

      const commentsByType = mediaAnalytics.comments_by_type || {};
      const allComments: Array<{
        comment_timestamp: number;
        commenter_username: string;
        comment: string;
        response_comment: string;
        response_dm: string;
        reply_timestamp: number;
        category: string;
      }> = [];

      // Define mapping from raw categories -> normalized categories
      const categoryMap: Record<string, string> = {
        positive: 'positive',
        positive_no_automation: 'positive',
        negative: 'negative',
        negative_no_automation: 'negative',
        inquiry: 'inquiry',
        inquiry_no_automation: 'inquiry',
        inquiry_dm: 'inquiry',
        potential_buyers: 'potential_buyers',
        potential_buyers_no_automation: 'potential_buyers',
        tagged_comment: 'tagged_comment',
        tagged_comment_dm: 'tagged_comment',
        others: 'others',
      };

      for (const [rawCategory, comments] of Object.entries(commentsByType)) {
        const normalizedCategory = categoryMap[rawCategory];
        if (!normalizedCategory) {
          // Skip categories we don't care about
          continue;
        }

        for (const commentArr of comments as any[]) {
          const [
            comment_timestamp,
            commenter_username,
            comment,
            response,
            reply_timestamp,
          ] = commentArr;

          allComments.push({
            comment_timestamp,
            commenter_username,
            comment,
            response_comment: rawCategory.includes('dm') ? '' : response,
            response_dm: rawCategory.includes('dm') ? response : '',
            reply_timestamp,
            category: normalizedCategory,
          });
        }
      }

      return allComments;
    } catch (error) {
      console.error(`Failed to get media analytics for ${mediaId}:`, error);
      throw new Error('Unable to retrieve media analytics');
    }
  }

  async getMediaCommentsByCategory(
    accountId: string,
    mediaId: string,
    category: string,
  ) {
    try {
      // Define valid categories
      const validCategories = [
        'positive',
        'negative',
        'potential_buyers',
        'inquiry',
        'others',
        'tagged_comment',
      ];

      if (!validCategories.includes(category)) {
        throw new Error(
          `Invalid category: ${category}. Valid categories are: ${validCategories.join(', ')}`,
        );
      }

      // Get media analytics
      const mediaAnalytics =
        await this.instagramMediaAnalyticsRepositoryService.getMediaAnalytics(
          mediaId,
        );
      if (!mediaAnalytics || Object.keys(mediaAnalytics).length === 0) {
        throw new Error(`No analytics found for mediaId: ${mediaId}`);
      }

      const commentsByType = mediaAnalytics.comments_by_type || {};
      let filteredComments: Array<{
        comment_timestamp: number;
        commenter_username: string;
        comment: string;
        response_comment: string;
        response_dm: string;
        reply_timestamp: number;
        category: string;
      }> = [];

      // Helper to process comments
      const processComments = (comments: any[], cat: string) => {
        for (const commentArr of comments) {
          const [
            comment_timestamp,
            commenter_username,
            comment,
            response,
            reply_timestamp,
          ] = commentArr;

          filteredComments.push({
            comment_timestamp,
            commenter_username,
            comment,
            response_comment: cat.includes('dm') ? '' : response,
            response_dm: cat.includes('dm') ? response : '',
            reply_timestamp,
            category: cat,
          });
        }
      };

      // Combine categories as per requirements
      if (category === 'positive') {
        processComments(commentsByType['positive'] || [], 'positive');
        processComments(
          commentsByType['positive_no_automation'] || [],
          'positive_no_automation',
        );
      } else if (category === 'negative') {
        processComments(commentsByType['negative'] || [], 'negative');
        processComments(
          commentsByType['negative_no_automation'] || [],
          'negative_no_automation',
        );
      } else if (category === 'potential_buyers') {
        processComments(
          commentsByType['potential_buyers'] || [],
          'potential_buyers',
        );
        processComments(
          commentsByType['potential_buyers_no_automation'] || [],
          'potential_buyers_no_automation',
        );
      } else if (category === 'inquiry') {
        processComments(commentsByType['inquiry'] || [], 'inquiry');
        processComments(commentsByType['inquiry_dm'] || [], 'inquiry_dm');
        processComments(
          commentsByType['inquiry_no_automation'] || [],
          'inquiry_no_automation',
        );
      } else if (category === 'tagged_comment') {
        processComments(
          commentsByType['tagged_comment'] || [],
          'tagged_comment',
        );
        processComments(
          commentsByType['tagged_comment_dm'] || [],
          'tagged_comment_dm',
        );
      } else if (category === 'others') {
        processComments(commentsByType['others'] || [], 'others');
        processComments(
          commentsByType['other_comments'] || [],
          'other_comments',
        );
      }

      return filteredComments;
    } catch (error) {
      console.error(
        `Failed to get ${category} comments for media ${mediaId}:`,
        error,
      );
      throw new Error(`Unable to retrieve ${category} comments for media`);
    }
  }

  async getMediaCommentCounts(accountId: string) {
    try {
      // calling update-media
      try {
        await this.updateAccountMediaOnTable(accountId);
      } catch (err) {
        console.error(
          `updateAccountMediaOnTable failed for ${accountId}:`,
          err,
        );
      }

      // Fetch all media for the account
      const mediaListResponse =
        await this.instagramMediaRepositoryService.getMediaByAccountId(
          accountId,
        );
      const mediaItems = mediaListResponse?.Items || [];

      if (!Array.isArray(mediaItems) || mediaItems.length === 0) {
        throw new Error(`No media found for accountId: ${accountId}`);
      }

      // For each media, fetch analytics and build stats using comment_counts and combined categories
      const result = await Promise.all(
        mediaItems.map(async (media) => {
          const mediaId = media.id;
          const media_url = media.media_url;
          const thumbnail_url = media.thumbnail_url;
          const permalink = media.permalink;
          const media_type = media.media_type;
          const timestamp = media.timestamp;

          const analytics =
            await this.instagramMediaAnalyticsRepositoryService.getMediaAnalytics(
              mediaId,
            );
          const comment_counts = (analytics?.comment_counts ?? {}) as {
            positive?: number;
            positive_no_automation?: number;
            negative?: number;
            negative_no_automation?: number;
            inquiry?: number;
            inquiry_dm?: number;
            inquiry_no_automation?: number;
            potential_buyers?: number;
            potential_buyers_no_automation?: number;
            tagged_comment?: number;
            tagged_comment_dm?: number;
            others?: number;
            other_comments?: number;
            total_comments?: number;
          };

          // Combine stats for positive, negative, inquiry, potential_buyers, etc.
          const combinedStats = {
            mediaId,
            media_url,
            media_type,
            thumbnail_url,
            permalink,
            timestamp,
            positive:
              (comment_counts.positive ?? 0) +
              (comment_counts.positive_no_automation ?? 0),
            negative:
              (comment_counts.negative ?? 0) +
              (comment_counts.negative_no_automation ?? 0),
            inquiry:
              (comment_counts.inquiry ?? 0) +
              (comment_counts.inquiry_no_automation ?? 0) +
              (comment_counts.inquiry_dm ?? 0),
            potential_buyers:
              (comment_counts.potential_buyers ?? 0) +
              (comment_counts.potential_buyers_no_automation ?? 0),
            tagged_comment:
              (comment_counts.tagged_comment ?? 0) +
              (comment_counts.tagged_comment_dm ?? 0),
            others: comment_counts.others ?? 0, //(comment_counts.others_comments ?? 0)
            replied_comment:
              (comment_counts.positive ?? 0) +
              (comment_counts.negative ?? 0) +
              (comment_counts.inquiry ?? 0) +
              (comment_counts.inquiry_dm ?? 0) +
              (comment_counts.potential_buyers ?? 0) +
              (comment_counts.tagged_comment ?? 0) +
              (comment_counts.tagged_comment_dm ?? 0),
            // no_automation_comments: (comment_counts.positive_no_automation ?? 0) + (comment_counts.negative_no_automation ?? 0) + (comment_counts.potential_buyers_no_automation ?? 0) + (comment_counts.inquiry_no_automation ?? 0),
            // total_dms: (comment_counts.inquiry_dm ?? 0) + (comment_counts.tagged_comment_dm ?? 0),
            total_comments:
              (comment_counts.positive ?? 0) +
              (comment_counts.positive_no_automation ?? 0) +
              (comment_counts.negative ?? 0) +
              (comment_counts.negative_no_automation ?? 0) +
              (comment_counts.inquiry ?? 0) +
              (comment_counts.inquiry_no_automation ?? 0) +
              (comment_counts.inquiry_dm ?? 0) +
              (comment_counts.potential_buyers ?? 0) +
              (comment_counts.potential_buyers_no_automation ?? 0) +
              (comment_counts.tagged_comment ?? 0) +
              (comment_counts.tagged_comment_dm ?? 0) +
              (comment_counts.others ?? 0),
            // (comment_counts.other_comments ?? 0),
          };

          return combinedStats;
        }),
      );

      // Sort result by timestamp descending (newest first)
      const sortedResult = result.sort(
        (a, b) =>
          new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
      );

      return sortedResult;
    } catch (error) {
      console.error(
        `Failed to get media comment counts for account ${accountId}:`,
        error,
      );
      throw error;
    }
  }

  //////////////////////////////////////////////  Ads //////////////////////////////////////////////////////////

  async getAdsAnalytics(accountId: string) {
    try {
      // calling update-ads
      try {
        await this.updateAdsOnTable(accountId, {});
      } catch (err) {
        console.error(`updateAdsOnTable failed for ${accountId}:`, err);
      }

      const adsAutomatedPostsResult =
        await this.instagramAccountLevelAnalyticsRepositoryService.getAccountLevelAnalytics(
          accountId + '_ad_automated_posts',
        );
      const adsAutomatedPosts = adsAutomatedPostsResult?.Item || {};
      const adsAnalyticsResult =
        await this.instagramAccountLevelAnalyticsRepositoryService.getAccountLevelAnalytics(
          accountId + '_ads',
        );
      const adsAnalytics = adsAnalyticsResult?.Item || {};

      // adsAutomatedPosts = adsAutomatedPosts?.Item || {};
      // adsAnalytics = adsAnalytics?.Item || {};

      const res = {
        inquiry: adsAnalytics.inquiry ?? 0,
        inquiry_dm: adsAnalytics.inquiry_dm ?? 0,
        inquiry_no_automation: adsAnalytics.inquiry_no_automation ?? 0,
        level: adsAnalytics.level ?? 'account_ads',
        negative: adsAnalytics.negative ?? 0,
        negative_no_automation: adsAnalytics.negative_no_automation ?? 0,
        no_automation_comments: adsAnalytics.no_automation_comments ?? 0,
        other_comments: adsAnalytics.other_comments ?? 0,
        positive: adsAnalytics.positive ?? 0,
        positive_no_automation: adsAnalytics.positive_no_automation ?? 0,
        potential_buyers: adsAnalytics.potential_buyers ?? 0,
        potential_buyers_no_automation:
          adsAnalytics.potential_buyers_no_automation ?? 0,
        // removing tagged as ads doesn't support tagged comments
        // tagged: adsAnalytics.tagged ?? 0,
        // tagged_comment: adsAnalytics.tagged_comment ?? 0,
        // tagged_comment_dm: adsAnalytics.tagged_comment_dm ?? 0,
        total_comments: adsAnalytics.total_comments ?? 0,
        total_dms: adsAnalytics.total_dms ?? 0,
        media_automated_posts: adsAutomatedPosts.automated_post ?? 0,
        total_ads: adsAutomatedPosts.total_post ?? 0,
        total_positive:
          (adsAnalytics.positive ?? 0) +
          (adsAnalytics.positive_no_automation ?? 0),
        total_negative:
          (adsAnalytics.negative ?? 0) +
          (adsAnalytics.negative_no_automation ?? 0),
        total_potential_buyers:
          (adsAnalytics.potential_buyers ?? 0) +
          (adsAnalytics.potential_buyers_no_automation ?? 0),
        total_inquiry:
          (adsAnalytics.inquiry ?? 0) +
          (adsAnalytics.inquiry_dm ?? 0) +
          (adsAnalytics.inquiry_no_automation ?? 0),
        total_tagged:
          (adsAnalytics.tagged_comment ?? 0) +
          (adsAnalytics.tagged_comment_dm ?? 0),
        total_others: adsAnalytics.other_comments ?? 0,
      };

      return res;
    } catch (error) {
      console.error(`Failed to get ad analytics for ${accountId}:`, error);
      throw new Error('Unable to retrieve ad analytics');
    }
  }

  async getAdAnalyticsById(accountId: string, adId: string) {
    try {
      const adAnalytics =
        await this.instagramAdAnalyticsRepositoryService.getAdAnalytics(adId);
      if (!adAnalytics || Object.keys(adAnalytics).length === 0) {
        throw new Error(`No analytics found for adId: ${adId}`);
      }

      const commentsByType = adAnalytics.Item || {};
      const allComments: Array<{
        comment_timestamp: string;
        commenter_username: string;
        comment: string;
        response_comment: string;
        response_dm: string;
        reply_timestamp: string;
        category: string;
      }> = [];

      // Define mapping from raw categories -> normalized categories
      const categoryMap: Record<string, string> = {
        positive: 'positive',
        positive_no_automation: 'positive',
        negative: 'negative',
        negative_no_automation: 'negative',
        inquiry: 'inquiry',
        inquiry_no_automation: 'inquiry',
        inquiry_dm: 'inquiry',
        potential_buyers: 'potential_buyers',
        potential_buyers_no_automation: 'potential_buyers',
        tagged_comment: 'tagged_comment',
        tagged_comment_dm: 'tagged_comment',
        others: 'others',
      };

      for (const [rawCategory, comments] of Object.entries(commentsByType)) {
        if (!rawCategory.endsWith('_comments')) continue;

        const baseCategory = rawCategory.replace('_comments', '');
        const normalizedCategory = categoryMap[baseCategory];
        if (!normalizedCategory) continue;

        for (const c of comments as any[]) {
          allComments.push({
            comment_timestamp: c.comment_timestamp,
            commenter_username: c.commenter_username,
            comment: c.comment_text,
            response_comment: rawCategory.includes('dm')
              ? ''
              : c.comment_response,
            response_dm: rawCategory.includes('dm') ? c.comment_response : '',
            reply_timestamp: c.response_timestamp,
            category: normalizedCategory,
          });
        }
      }

      return allComments;
    } catch (error) {
      console.error(`Failed to get ad analytics for ${adId}:`, error);
      throw new Error('Unable to retrieve ad analytics');
    }
  }

  async getAdCommentCounts(accountId: string) {
    try {
      // calling update-ads
      try {
        await this.updateAdsOnTable(accountId, {});
      } catch (err) {
        console.error(`updateAdsOnTable failed for ${accountId}:`, err);
      }

      // Fetch all ads for the account
      const adsListResponse =
        await this.instagramAdsService.getAdsByAccountId(accountId);
      const adsItems = adsListResponse?.Items || [];
      if (!Array.isArray(adsItems) || adsItems.length === 0) {
        // Handle empty ads list gracefully
        console.log(`No ads found for account ${accountId}`);
        return [];
      }
      // For each ad, fetch analytics and build stats using comment_counts and combined categories
      const result = await Promise.all(
        adsItems.map(async (ad) => {
          const adId = ad.id;
          const media_url = ad.media_url;
          const thumbnail_url = ad.thumbnail_url;
          const permalink = ad.permalink ?? ad.instagram_permalink_url;
          const media_type = ad.media_type;
          const analytics =
            await this.instagramAdAnalyticsRepositoryService.getAdAnalytics(
              adId,
            );
          const comment_counts = (analytics?.Item?.comment_counts ?? {}) as {
            positive?: number;
            positive_no_automation?: number;
            negative?: number;
            negative_no_automation?: number;
            inquiry?: number;
            inquiry_dm?: number;
            inquiry_no_automation?: number;
            potential_buyers?: number;
            potential_buyers_no_automation?: number;
            tagged_comment?: number;
            tagged_comment_dm?: number;
            others?: number;
            other_comments?: number;
            total_comments?: number;
          };
          // Combine stats for positive, negative, inquiry, potential_buyers, etc.
          const combinedStats = {
            adId,
            media_url,
            media_type,
            thumbnail_url,
            permalink,
            positive:
              (comment_counts.positive ?? 0) +
              (comment_counts.positive_no_automation ?? 0),
            negative:
              (comment_counts.negative ?? 0) +
              (comment_counts.negative_no_automation ?? 0),
            inquiry:
              (comment_counts.inquiry ?? 0) +
              (comment_counts.inquiry_no_automation ?? 0),
            potential_buyers:
              (comment_counts.potential_buyers ?? 0) +
              (comment_counts.potential_buyers_no_automation ?? 0),
            // ads does not support tagged comments
            // tagged_comment: (comment_counts.tagged_comment ?? 0) + (comment_counts.tagged_comment_dm ?? 0),
            others:
              (comment_counts.others ?? 0) +
              (comment_counts.other_comments ?? 0),
            no_automation_comments:
              (comment_counts.positive_no_automation ?? 0) +
              (comment_counts.negative_no_automation ?? 0) +
              (comment_counts.potential_buyers_no_automation ?? 0) +
              (comment_counts.inquiry_no_automation ?? 0),
            total_dms:
              (comment_counts.inquiry_dm ?? 0) +
              (comment_counts.tagged_comment_dm ?? 0),
            total_comments:
              (comment_counts.positive ?? 0) +
              (comment_counts.positive_no_automation ?? 0) +
              (comment_counts.negative ?? 0) +
              (comment_counts.negative_no_automation ?? 0) +
              (comment_counts.inquiry ?? 0) +
              (comment_counts.inquiry_no_automation ?? 0) +
              (comment_counts.inquiry_dm ?? 0) +
              (comment_counts.potential_buyers ?? 0) +
              (comment_counts.potential_buyers_no_automation ?? 0) +
              (comment_counts.tagged_comment ?? 0) +
              (comment_counts.tagged_comment_dm ?? 0) +
              (comment_counts.others ?? 0) +
              (comment_counts.other_comments ?? 0),
          };
          return combinedStats;
        }),
      );
      return result;
    } catch (error) {
      console.error(
        `Failed to get ad comment counts for account ${accountId}:`,
        error,
      );
      throw error;
    }
  }

  // quick replies
  async getQuickReplies(accountId: string) {
    try {
      const quickReplies =
        await this.instagramQuickReplyRepositoryService.getQuickReplyByAccountId(
          accountId,
        );
      const items = quickReplies?.Items || [];
      const grouped: Record<string, any[]> = {};

      for (const item of items) {
        const category = item.category || 'uncategorized';
        if (!grouped[category]) {
          grouped[category] = [];
        }
        grouped[category].push(item);
      }

      return grouped;
    } catch (error) {
      console.error(
        `Failed to get quick replies for account: ${accountId}`,
        error,
      );
      throw error;
    }
  }

  async createQuickReply(
    accountId: string,
    quickReplies: Array<{ category: string; title: string; content: string }>,
  ) {
    try {
      if (!Array.isArray(quickReplies) || quickReplies.length === 0) {
        throw new Error('Input must be a non-empty array of quick replies');
      }

      // Prepare each quick reply item for DynamoDB
      const items = quickReplies.map((qr) => ({
        id: uuidv4(), // use uuid for unique key
        accountId,
        category: qr.category,
        title: qr.title,
        content: qr.content,
        created_at: new Date().toISOString(),
      }));

      // Insert each item as a row in DynamoDB
      await Promise.all(
        items.map((item) =>
          this.instagramQuickReplyRepositoryService.addQuickReply(item),
        ),
      );

      return { success: true, message: 'Quick replies created successfully' };
    } catch (error) {
      console.error('Failed to create quick replies:', error);
      throw error;
    }
  }

  async updateQuickReply(
    accountId: string,
    quickReplyId: string,
    updateData: { category?: string; title?: string; content?: string },
  ) {
    try {
      if (!updateData || Object.keys(updateData).length === 0) {
        throw new Error('Update data must be a non-empty object');
      }
      const items = {
        id: quickReplyId,
        accountId,
        ...updateData,
        updated_at: new Date().toISOString(),
      };
      const updatedQuickReply =
        await this.instagramQuickReplyRepositoryService.addQuickReply(items);
      return {
        success: true,
        message: 'Quick reply updated successfully',
        updatedQuickReply,
      };
    } catch (error) {
      console.error(`Failed to update quick reply ${quickReplyId}:`, error);
      throw error;
    }
  }

  async deleteQuickReply(accountId: string, quickReplyId: string) {
    try {
      await this.instagramQuickReplyRepositoryService.deleteQuickReply(
        quickReplyId,
      );
      return { success: true, message: 'Quick reply deleted successfully' };
    } catch (error) {
      console.error(`Failed to delete quick reply ${quickReplyId}:`, error);
      throw error;
    }
  }

  /// DM automation flow section
  async addInstagramDMFlowstate(accountId: string, flowStateData: any) {
    try {
      flowStateData.accountId = accountId;
      flowStateData.id = flowStateData.flow.id;
      flowStateData.isActiveAutomation = flowStateData.flow.isActiveAutomation;
      const triggerNode = flowStateData.flow?.nodes?.find(
        (node: any) => node.type === 'triggerNode',
      );

      flowStateData[TriggerTypes.userDM] =
        !!triggerNode?.data?.[TriggerTypes.userDM];
      
      const result =
        await this.instagramFlowstateRepositoryService.insertFlowstateDetails(
          flowStateData,
        );
      if (flowStateData.flow.isActiveAutomation) {
        await this.instagramFlowstateRepositoryService.activateFlowstate(
          flowStateData.id,
          accountId,
        );
      }
      return result;
    } catch (error) {
      console.error(
        `Failed to add DM flow state for account ${accountId}:`,
        error,
      );
      throw error;
    }
  }

  async getInstagramDMFlowstates(accountId: string) {
    try {
      const flowState =
        await this.instagramFlowstateRepositoryService.getFlowstatesByAccountId(
          accountId,
        );
      console.log('DM Flow States');
      return flowState;
    } catch (error) {
      console.error(
        `Failed to get DM flow state for account ${accountId}:`,
        error,
      );
      throw error;
    }
  }

  async getInstagramDMFlowstateDetails(flowstateId: string) {
    try {
      const flowState =
        await this.instagramFlowstateRepositoryService.getFlowstate(
          flowstateId,
        );
      return flowState;
    } catch (error) {
      console.error(
        `Failed to get DM flow state for id ${flowstateId}:`,
        error,
      );
      throw error;
    }
  }

  async deleteInstagramDMFlowstate(flowstateId: string) {
    try {
      const message =
        await this.instagramFlowstateRepositoryService.deleteFlowstate(
          flowstateId,
        );
      return message;
    } catch (error) {
      console.error(
        `Failed to delete DM flow state for id ${flowstateId}:`,
        error,
      );
      throw error;
    }
  }

  async getDMAutomationStats(accountId: string, blockNodeId: string) {
    try {
      const result =
        await this.instagramDmFlowAnalyticsService.getAnalyticsByBlockId(
          blockNodeId,
        );
  
      // const items = result?.Items ?? [];

      const items = (result?.Items ?? []).sort(
        (a, b) => new Date(b.updated_timestamp).getTime() - new Date(a.updated_timestamp).getTime()
      );
  
      if (items.length === 0) return null;
  
      const first = items[0];
  
      // 🟦 If it's a text question → aggregate all answers
      if (first.block_type === 'text_question') {
        const question = first.question ?? null;


  
        // Extract answer from each item
        const answers = items
          .map(item => {
            const ans = item.answer ?? item.value ?? item.response;
            // Replace undefined/null with 'None'
            if (ans === undefined || ans === null) return 'None';
            if (Array.isArray(ans)) return ans.map(a => (a === undefined || a === null ? 'None' : a));
            return ans;
          })
          .flat()
          .map(a => a.toString().trim());
  
        // const uniqueAnswers = [...new Set(answers)];
  
        return {
          question,
          answer: answers,
        };
      }
  
      // 🟩 If it's an AI node → aggregate all field values
      if (first.block_type === 'ai_node') {
        const aggregated: Record<string, string[]> = {};
  
        items.forEach(node => {
          node.extract_fields.forEach(field => {
            if (!aggregated[field.field_name]) {
              aggregated[field.field_name] = [];
            }
  
            // Replace undefined/null with 'None'
            const value = field.value !== undefined && field.value !== null ? field.value : 'None';
            aggregated[field.field_name].push(value);
          });
        });
  
        const formatted = Object.entries(aggregated).map(([field_name, values]) => ({
          field_name,
          values: [...new Set(values.map(v => v.toString().trim()))],
        }));
  
        return formatted;
      }
  
      // 🟩 Non-text, non-AI → return items normally
      return items;
  
    } catch (error) {
      console.error(
        `Failed to get DM automation stats for account ${accountId}, blockNodeId ${blockNodeId}:`,
        error,
      );
      throw error;
    }
  }

  async getTextQuestionStats(accountId: string, blockNodeId: string) {

    try {

      const result =
        await this.instagramDmFlowAnalyticsService.getAnalyticsByBlockId(
          blockNodeId,
        );

        const items = (result?.Items ?? []).sort(
        (a, b) => new Date(b.updated_timestamp).getTime() - new Date(a.updated_timestamp).getTime()
      );
  
      if (items.length === 0) return null;
  
      const first = items[0];

      if (first.block_type === 'text_question') {
        const question = first.question ?? null;

        const answers: string[] = [];
        const updated_timestamps: (string | null)[] = [];
        const usernames: (string | null)[] = [];

        items.forEach(item => {
          const ans = item.answer ?? item.value ?? item.response;
          const resolved = (ans === undefined || ans === null) ? ['None'] : Array.isArray(ans) ? ans.map(a => (a === undefined || a === null ? 'None' : a.toString().trim())) : [ans.toString().trim()];

          resolved.forEach(() => {
            updated_timestamps.push(item.updated_timestamp ?? null);
            usernames.push(item.username ?? null);
          });

          answers.push(...resolved);
        });

        return {
          question,
          answer: answers,
          updated_timestamp: updated_timestamps,
          username: usernames,
        };
      }

    } catch (error) {
      console.error(
        `Failed to get TEXT BLOCK stats for account ${accountId}, blockNodeId ${blockNodeId}:`,
        error,
      );
      throw error;
    }

  }

  async getOrFetchMedia(permalink: string, account_id: string) {
    try{

      // const mediaDetails = await this.instagramMediaRepositoryService.getMediaByPermalink(permalink);
      
      // if (mediaDetails) {
          // return mediaDetails;
      // }
      // let's do the pagination since it is not present

      const account = await this.instagramAccountRepositoryService.getAccount(account_id);
      console.log("account:", account);
      if (!account || !account.access_token) {
        throw new Error(`Instagram account or access token not found for ${account_id}`);
      }


      const fetchedMedia =
      await this.instagramMediaPaginationService.findMediaByPermalink(
        account_id,
        account.access_token,
        permalink,
      );

      console.log("fetchMedia:", fetchedMedia);

    // 3️⃣ Check if media was found
    if (!fetchedMedia || fetchedMedia.id == null) {
      console.warn(`Media not found for permalink: ${permalink}`);
      return {  };
    }

    const insights = await this.instagramApiService.getMediaInsight(
              fetchedMedia.id,
              account.access_token,
              fetchedMedia.media_type,
            );

    const mediaWithInsight =
              insights && insights.length > 0
                ? this.buildInsights(fetchedMedia, insights)
                : fetchedMedia;

    

    const response = {...mediaWithInsight, "accountId": account_id};
    await this.instagramMediaRepositoryService.updateMediaDetails(
        response,
      );

    return (await this.instagramMediaRepositoryService.getMedia(response.id)).Item;

    } catch (error) {
      console.error(`Failed to search media_id for account ${account_id}:`, error);
    }
  }

  async getNodeFlowAnalytics(accountId: string, flowId: string) {
    try {
      const items = await this.instagramNodeFlowAnalyticsService.getAnalyticsByFlowId(flowId);

      const analyticsByNodeId = items.reduce((acc, item) => {
        const fullNodeId = item.node_id;
        const realNodeId = fullNodeId.substring(0, fullNodeId.lastIndexOf('_'));

        acc[realNodeId] = {
          ...item,
          node_id: realNodeId, // normalized
        };

        return acc;
      }, {} as Record<string, any>);

      return analyticsByNodeId;
    } catch (error) {
      console.error(
        `Failed to fetch the node analytics for flow_id ${flowId}:`,
        error
      );
      throw error;
    }
  }

  async getAccountPostAutomation(accountId: string) {
    try {
      const items = await this.instagramAccountRepositoryService.getAccount(accountId);
      console.log("account details:", items);

      if (!items) {
      throw new Error(`Account not found: ${accountId}`);
      }
      const result = {
      tag_and_value_pair: items.tag_and_value_pair,
      ai_enabled: items.ai_enabled,
    };
      return result;
    } catch (error) {
      console.log(
        `Failed to fetch the account level automation ${accountId}:`,
        error
      );
      throw error;
    }

  }

  async putAccountPostAutomation(accountId: string, input: Record<string, any>) {
      try {
        return await this.instagramAccountRepositoryService.updateAccountDetails({
            id: accountId,
            ai_enabled: input.ai_enabled,
            tag_and_value_pair: input.tag_and_value_pair,
        });
      } catch (error) {
        console.log(
          `Failed to Put the account level automation ${accountId}:`,
          error
        );
        throw error;
      }
    }

    async getShopifyConnection(accountId: string) {
      try {
        const connection = await this.shopifyConnectionsRepositoryService.getShopifyConnection(accountId);

        if (!connection?.access_token || (!connection?.shop_name && !connection?.shopify_domain)) {
          throw Object.assign(new Error(`Shopify is not connected for account ${accountId}`), {
            code: 'SHOPIFY_NOT_CONNECTED',
          });
        }

        return {
          shop_name: connection.shop_name || connection.shopify_domain,
        };
      } catch (error) {
        if (error instanceof Error && (error as any).code === 'SHOPIFY_NOT_CONNECTED') throw error;
        console.error(`Failed to fetch the shopify connection for account ${accountId}:`, error);
        throw error;
      }
    }

    async getShopifySearch(accountId: string, query: Record<string, any>) {
      try {
        const connection = await this.shopifyConnectionsRepositoryService.getShopifyConnection(accountId);

        if (!connection?.access_token || (!connection?.shop_name && !connection?.shopify_domain)) {
          throw Object.assign(new Error(`Shopify is not connected for account ${accountId}`), {
            code: 'SHOPIFY_NOT_CONNECTED',
          });
        }

        const shopName = connection.shop_name || connection.shopify_domain;
        return await this.shopifyApiService.searchProducts(shopName, connection.access_token, query);
      } catch (error) {
        if (error instanceof Error && (error as any).code === 'SHOPIFY_NOT_CONNECTED') throw error;
        console.error(`Failed to search shopify products for account ${accountId}:`, error);
        throw error;
      }
    }

    async getTemplates(accountId: string, type?: 'media' | 'story' ) {
      try {
        const templates = await this.instagramTemplatesRepositoryService.get_template(accountId, type);
        return templates;
      } catch (error) {
        console.error(`Failed to fetch templates for account ${accountId}:`, error);
        throw error;
      }
    }  

    async createTemplate(accountId: string, templateData: Record<string, any>) {
      try {
        const templateDetails = {
          id: uuidv4(),  // ← generate here, always
          accountId,
          ...templateData,
        };
        const newTemplate = await this.instagramTemplatesRepositoryService.add_template(templateDetails);
        return newTemplate;
      } catch (error) {
        console.error(`Failed to create template for account ${accountId}:`, error);
        throw error;
      }
    }

    async deleteTemplate(accountId: string, templateId: string) {
      try {
        await this.instagramTemplatesRepositoryService.delete_template(templateId);
        return { success: true, message: 'Template deleted successfully' };
      } catch (error) {
        console.error(`Failed to delete template ${templateId} for account ${accountId}:`, error);
        throw error;
      }
    }


    async getWhatsappConnection(accountId: string) {
      try {
        const connection = await this.whatsappConnectionsRepositoryService.getWhatsappConnection(accountId);

        if (!connection?.access_token) {
          return {
            connected: false
          }
        }

        return {
          phone_number: connection.display_phone_number ?? '',
          business_name: connection.business_name,
          connected_at: connection.connected_at,
          connected: true
        };
      } catch (error) {
        if (error instanceof Error && (error as any).code === 'WHATSAPP_NOT_CONNECTED') throw error;
        console.error(`Failed to fetch the whatsapp connection for account ${accountId}:`, error);
        throw error;
      }
    }

    async disconnectWhatsapp(accountId: string) {
      try {
        const connection = await this.whatsappConnectionsRepositoryService.getWhatsappConnection(accountId);

        // Idempotent: if there's nothing connected, just make sure the flag is off and succeed.
        if (!connection?.access_token) {
          await this.instagramAccountRepositoryService.updateAccountDetails({
            id: accountId,
            is_whatsapp_connected: false,
          });
          return { success: true, connected: false, message: 'WhatsApp is already disconnected' };
        }

        // Best-effort: unsubscribe our app from the WABA's webhooks. This reverses the
        // subscribed_apps subscription created in WhatsappAuthService.initiateAuth (step 5).
        // Non-fatal — a transient failure here must not block tearing down our own connection.
        if (connection.waba_id) {
          try {
            const unsubRes = await fetch(
              `https://graph.facebook.com/v23.0/${connection.waba_id}/subscribed_apps`,
              { method: 'DELETE', headers: { Authorization: `Bearer ${connection.access_token}` } },
            );
            const unsubData = await unsubRes.json();
            if (!unsubData?.success) {
              console.warn('WABA subscribed_apps DELETE did not return success:', JSON.stringify(unsubData));
            }
          } catch (e) {
            console.warn('Failed to unsubscribe app from WABA webhooks (non-fatal):', e);
          }
        }

        // Drop our stored connection, then clear the account flag so the frontend hides the
        // "WhatsApp Connected" badge and the Templates sidebar item. Saved template rows in
        // whatsapp_template_repository are left intact (reconnecting restores access to them).
        await this.whatsappConnectionsRepositoryService.deleteWhatsappConnection(accountId);
        await this.instagramAccountRepositoryService.updateAccountDetails({
          id: accountId,
          is_whatsapp_connected: false,
        });

        console.log('WhatsApp disconnected for account:', accountId);
        return { success: true, connected: false, message: 'WhatsApp disconnected successfully' };
      } catch (error) {
        console.error(`Failed to disconnect whatsapp for account ${accountId}:`, error);
        throw error;
      }
    }

    // Fields read off Meta's WhatsApp message-template node. NOTE: the rejection field is
    // `rejected_reason` (NOT `rejection_reason`), and `last_updated_time` is NOT a valid
    // field — either mistake makes Meta reject the WHOLE request with error #100.
    private readonly WHATSAPP_TEMPLATE_FIELDS =
      'id,name,language,status,category,sub_category,components,quality_score,rejected_reason';

    // Meta template object -> the UI shape the frontend consumes. `status` is lowercased
    // (Meta returns APPROVED/REJECTED/PENDING) and Meta's `rejected_reason` is surfaced as
    // `rejection_reason`.
    private mapMetaTemplateToUi(t: any) {
      return {
        id: t?.id,
        name: t?.name,
        category: t?.category,
        sub_category: t?.sub_category ?? null,
        language: t?.language,
        status: typeof t?.status === 'string' ? t.status.toLowerCase() : t?.status,
        rejection_reason: t?.rejected_reason ?? null,
        quality_score: t?.quality_score ?? null,
        components: t?.components ?? [],
        // Meta's template node has no created/updated timestamp, so these are not populated.
        created_at: null,
        updated_at: null,
      };
    }

    async getWhatsappTemplates(accountId: string) {
      try {
        const connection = await this.whatsappConnectionsRepositoryService.getWhatsappConnection(accountId);
        const accessToken = connection?.access_token;
        const wabaId = connection?.waba_id;

        if (!accessToken || !wabaId) {
          throw Object.assign(new Error(`Whatsapp is not connected for account ${accountId}`), {
            code: 'WHATSAPP_NOT_CONNECTED',
          });
        }

        // Fetch straight from Meta (source of truth) and follow the paging cursor so we
        // return EVERY template, not just the first 100. `paging.next` is a full URL with
        // the cursor baked in; we re-fetch it with the same auth header.
        const templates: any[] = [];
        let url =
          `https://graph.facebook.com/v23.0/${wabaId}/message_templates` +
          `?fields=${this.WHATSAPP_TEMPLATE_FIELDS}&limit=100`;

        let pageGuard = 0;
        while (url && pageGuard++ < 50) {
          const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
          const body = await res.json();
          if (!res.ok) {
            throw Object.assign(
              new Error(body?.error?.message || 'Failed to fetch templates from WhatsApp'),
              { code: 'META_API_ERROR', details: body?.error },
            );
          }
          for (const t of body?.data ?? []) templates.push(this.mapMetaTemplateToUi(t));
          url = body?.paging?.next ?? '';
        }

        return {
          data: templates,
          next_cursor: null,
          total: templates.length,
        };
      } catch (error) {
        const code = (error as any)?.code;
        if (code === 'WHATSAPP_NOT_CONNECTED' || code === 'META_API_ERROR') throw error;
        console.error(`Failed to fetch whatsapp templates for account ${accountId}:`, error);
        throw error;
      }
    }

    async getWhatsappSingleTemplate(accountId: string, templateId: string) {
      try {
        const connection =
          await this.whatsappConnectionsRepositoryService.getWhatsappConnection(accountId);

        const accessToken = connection?.access_token;

        if (!accessToken) {
          throw Object.assign(
            new Error(`Whatsapp is not connected for account ${accountId}`),
            { code: "WHATSAPP_NOT_CONNECTED" },
          );
        }

        // `templateId` is the Meta template id, which is also a Graph node — read it directly.
        const url = `https://graph.facebook.com/v23.0/${templateId}?fields=${this.WHATSAPP_TEMPLATE_FIELDS}`;

        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });

        const metaData = await res.json();

        if (!res.ok) {
          console.error(`Meta API error for template ${templateId}:`, metaData);
          throw new Error(metaData?.error?.message ?? "Failed to fetch template from Meta");
        }

        return this.mapMetaTemplateToUi(metaData);
      } catch (error) {
        if ((error as any).code === "WHATSAPP_NOT_CONNECTED") throw error;

        console.error(`Failed to fetch whatsapp template ${templateId} for account ${accountId}:`, error);
        throw error;
      }
    }

    async createWhatsappTemplate(accountId: string, templateData: any) {
      try {
        const connection = await this.whatsappConnectionsRepositoryService.getWhatsappConnection(accountId);

        const accessToken = connection?.access_token;
        const waba_id = connection?.waba_id;

        if (!accessToken || !waba_id) {
          throw Object.assign(new Error(`Whatsapp is not connected for account ${accountId}`), {
            code: 'WHATSAPP_NOT_CONNECTED',
          });
        }

        const url = `https://graph.facebook.com/v23.0/${waba_id}/message_templates`;
        const metaResponse = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            name: templateData.name,
            language: templateData.language,
            category: templateData.category,
            components: templateData.components,
          }),
        });

        const metaResult = await metaResponse.json();
        console.log("Meta template creation response:", metaResult);

        if (!metaResponse.ok) {
          throw Object.assign(
            new Error(metaResult?.error?.message || 'Failed to create template on WhatsApp'),
            { code: 'META_API_ERROR', details: metaResult?.error }
          );
        }

        return {
          id: metaResult.id,
          status: metaResult.status?.toLowerCase() ?? 'pending',
          category: metaResult.category ?? templateData.category,
        };
      } catch (error) {
        if (error instanceof Error && (error as any).code === 'WHATSAPP_NOT_CONNECTED') throw error;
        console.error(`Failed to create whatsapp template for account ${accountId}:`, error);
        throw error;
      }
    }

    async deleteWhatsappTemplate(accountId: string, templateId: string, templateName: string) {
      try {
        const connection = await this.whatsappConnectionsRepositoryService.getWhatsappConnection(accountId);
        const accessToken = connection?.access_token;
        const wabaId = connection?.waba_id;

        if (!accessToken || !wabaId) {
          throw Object.assign(new Error(`Whatsapp is not connected for account ${accountId}`), {
            code: 'WHATSAPP_NOT_CONNECTED',
          });
        }

        const url = `https://graph.facebook.com/v23.0/${wabaId}/message_templates?hsm_id=${templateId}&name=${templateName}`;
        const res = await fetch(url, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` },
        });

        const metaResult = await res.json();
        console.log('Meta template delete response:', metaResult);

        if (!res.ok) {
          throw Object.assign(
            new Error(metaResult?.error?.message || 'Failed to delete template from WhatsApp'),
            { code: 'META_API_ERROR', details: metaResult?.error }
          );
        }

        return { success: true, message: 'Template deleted successfully' };
      } catch (error) {
        if (error instanceof Error && (error as any).code === 'WHATSAPP_NOT_CONNECTED') throw error;
        if (error instanceof Error && (error as any).code === 'META_API_ERROR') throw error;
        console.error(`Failed to delete whatsapp template ${templateId}:`, error);
        throw error;
      }
    }

    async sendWhatsappTemplate(
      accountId: string,
      body: { to: string; templateName: string; language: string; components?: any[] },
    ) {
      try {
        const connection = await this.whatsappConnectionsRepositoryService.getWhatsappConnection(accountId);
        const accessToken = connection?.access_token;
        const phoneNumberId = connection?.phone_number_id;
        const wabaId = connection?.waba_id;

        if (!accessToken || !phoneNumberId || !wabaId) {
          throw Object.assign(new Error(`Whatsapp is not connected for account ${accountId}`), {
            code: 'WHATSAPP_NOT_CONNECTED',
          });
        }

        const to = (body?.to ?? '').toString().trim();
        if (!to) {
          throw Object.assign(new Error('Recipient "to" phone number is required.'), {
            code: 'BAD_REQUEST',
          });
        }

        if (!body.templateName || !body.language) {
          throw Object.assign(new Error('templateName and language are required.'), {
            code: 'BAD_REQUEST',
          });
        }

        // Guard: confirm with Meta that this template exists, matches the requested language,
        // and is APPROVED before sending — so the frontend can't fire an arbitrary or
        // unapproved template. (Replaces the old DB-backed name/language check now that
        // templates are sourced statelessly from Meta.)
        const verifyUrl =
          `https://graph.facebook.com/v23.0/${wabaId}/message_templates` +
          `?name=${encodeURIComponent(body.templateName)}&fields=name,language,status&limit=100`;
        const verifyRes = await fetch(verifyUrl, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const verifyBody = await verifyRes.json();
        if (!verifyRes.ok) {
          throw Object.assign(
            new Error(verifyBody?.error?.message || 'Failed to verify template on WhatsApp'),
            { code: 'META_API_ERROR', details: verifyBody?.error },
          );
        }
        // `name=` may match loosely, so confirm an exact name + language match in code.
        const match = (verifyBody?.data ?? []).find(
          (t: any) => t?.name === body.templateName && t?.language === body.language,
        );
        if (!match) {
          throw Object.assign(
            new Error(`Template "${body.templateName}" (${body.language}) was not found.`),
            { code: 'BAD_REQUEST' },
          );
        }
        if (String(match.status).toUpperCase() !== 'APPROVED') {
          throw Object.assign(
            new Error(
              `Template "${body.templateName}" (${body.language}) is not approved (status: ${String(match.status).toLowerCase()}).`,
            ),
            { code: 'BAD_REQUEST' },
          );
        }

        const templatePayload: Record<string, any> = {
          name: body.templateName,
          language: { code: body.language },
        };

        if (Array.isArray(body?.components) && body.components.length > 0) {
          templatePayload.components = body.components;
        }

        const url = `https://graph.facebook.com/v23.0/${phoneNumberId}/messages`;
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            to,
            type: 'template',
            template: templatePayload,
          }),
        });

        const result = await res.json();
        console.log('Meta template send response:', JSON.stringify(result));

        if (!res.ok) {
          throw Object.assign(
            new Error(result?.error?.message || 'Failed to send WhatsApp template'),
            { code: 'META_API_ERROR', details: result?.error }
          );
        }

        return {
          success: true,
          message_id: result?.messages?.[0]?.id ?? null,
          to: result?.contacts?.[0]?.wa_id ?? to,
        };
      } catch (error) {
        const code = (error as any)?.code;
        if (code === 'WHATSAPP_NOT_CONNECTED' || code === 'META_API_ERROR' || code === 'BAD_REQUEST') throw error;
        console.error(`Failed to send whatsapp template for account ${accountId}:`, error);
        throw error;
      }
    }

  async registerWhatsappPhoneNumber(accountId: string, pin: string) {
    try {
      const connection = await this.whatsappConnectionsRepositoryService.getWhatsappConnection(accountId);
      const accessToken = connection?.access_token;
      const phone_number_id = connection?.phone_number_id;

      if (!accessToken || !phone_number_id) {
        throw Object.assign(new Error(`Whatsapp is not connected for account ${accountId}`), {
          code: 'WHATSAPP_NOT_CONNECTED',
        });
      }

      const res = await fetch(`https://graph.facebook.com/v21.0/${phone_number_id}/register`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
      });

      const data = await res.json();
      console.log('Phone number registration response:', data);

      if (!res.ok || !data?.success) {
        throw Object.assign(
          new Error(data?.error?.message || 'Failed to register phone number'),
          { code: 'META_API_ERROR', details: data?.error }
        );
      }

      const accountDetails =
      await this.instagramAccountRepositoryService.getAccount(accountId);

      await this.instagramAccountRepositoryService.updateAccountDetails({
        id: accountId,
        is_whatsapp_registered: true,
      });
      

      return { success: true };

    } catch (error) {
      if (error instanceof Error && (error as any).code === 'WHATSAPP_NOT_CONNECTED') throw error;
      console.error(`Failed to register phone number for account ${accountId}:`, error);
      throw error;
    }
  }

}