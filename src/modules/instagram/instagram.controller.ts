import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
  HttpException, HttpStatus
} from '@nestjs/common';
import { ApiTags, ApiBody, ApiParam } from '@nestjs/swagger';
import { InstagramAccountService } from './instagram.service';
import { InstagramOwnershipGuard } from '../auth/instagram-ownership.guard';
import { AuthService } from '../auth/auth.service';
import { InstagramResourceType } from '../auth/instagram-resource-type.decorator';
import { InstagramSection } from '../auth/instagram-section.decorator';
import {
  AdsPaginationQueryDto,
  PaginatedResponse,
  PaginationQueryDto,
} from '@database/dto/pagination.dto';
import { InstagramMediaPaginationService } from './instagram-media-pagination.service';
import { InstagramStoryPaginationService } from './instagram-story-pagination.service';
import { InstagramCommentAnalyticsService } from './instagram-comment-analytics.service';
import {
  CommentAnalyticsQueryDto,
  CommentsListQueryDto,
} from '@database/dto/comment-analytics.dto';
import { DmSearchQueryDto } from '@database/dto/dm-search.dto';
import {
  AssignDmConversationDto,
  DeleteDmAgentQueryDto,
  DmAgentNameDto,
  SetDmAgentPausedDto,
  SetDmAutoAssignDto,
} from '@database/dto/dm-agents.dto';
import { InstagramDmAssignmentService } from './instagram-dm-assignment.service';

@ApiTags('Instagram Account')
@Controller('instagram')
@UseGuards(InstagramOwnershipGuard)
export class InstagramAccountController {
  constructor(
    private readonly instagramAccountService: InstagramAccountService,
    private readonly instagramMediaPaginationService: InstagramMediaPaginationService,
    private readonly instagramStoryPaginationService: InstagramStoryPaginationService,
    private readonly instagramCommentAnalyticsService: InstagramCommentAnalyticsService,
    private readonly authService: AuthService,
    private readonly dmAssignmentService: InstagramDmAssignmentService,
  ) {}

  @InstagramResourceType('account')
  @InstagramSection('media')
  @Post(':accountId/media')
  async getAccountMedia(@Param('accountId') accountId: string) {
    try {
      return await this.instagramAccountService.getInstagramMedia(accountId);
    } catch (error) {
      console.log('Failed to get Media', (error as Error).message);
      throw new Error('Failed to get Media');
    }
  }

  // @Get(':mediaId/analytics')
  // async getAccountMediaAnalytics(@Param('mediaId') mediaId: string) {
  //   try {
  //     return await this.instagramAccountService.getInstagramMediaAnalytics(
  //       mediaId,
  //     );
  //   } catch (error) {
  //     console.log('Failed to get Media', (error as Error).message);
  //     throw new Error('Failed to get Media');
  //   }
  // }

  // @Put(':mediaId/tag-and-value-pair')
  // async addTagAndValuePair(
  //   @Param('mediaId') mediaId: string,
  //   @Body() input: JSON,
  // ) {
  //   try {
  //     return await this.instagramAccountService.addTagAndValue(mediaId, input);
  //   } catch (error) {
  //     console.log('Failed to get Media', (error as Error).message);
  //     throw new Error('Failed to get Media');
  //   }
  // }

  // @Get(':mediaId/tag-and-value-pair')
  // async getTagAndValuePair(@Param('mediaId') mediaId: string) {
  //   try {
  //     return await this.instagramAccountService.getInstagramMediaTagAndValuePair(
  //       mediaId,
  //     );
  //   } catch (error) {
  //     console.log('Failed to get Media', (error as Error).message);
  //     throw new Error('Failed to get Media');
  //   }
  // }

  @InstagramResourceType('account')
  @InstagramSection('media')
  @Get(':accountId/recent-media')
  async getAccountRecentMedia(@Param('accountId') accountId: string) {
    try {
      return await this.instagramAccountService.getInstagramRecentMedia(
        accountId,
      );
    } catch (error) {
      console.log('Failed to get recent media:', (error as Error).message);
      throw new Error('Failed to get recent media');
    }
  }

  @InstagramResourceType('media')
  @InstagramSection('media')
  @Put(':mediaId/apply-automation')
  async putAutomation(
    @Param('mediaId') mediaId: string,
    @Body() input: Record<string, any>,
  ) {
    try {
      // // Convert input to JSON string
      // const jsonInput = JSON.stringify(input);

      // Pass the JSON string to the service method
      return await this.instagramAccountService.addInstagramMediaAutomation(
        mediaId,
        input,
      );
    } catch (error) {
      console.log('Failed to apply automation:', (error as Error).message);
      throw new Error('Failed to apply automation');
    }
  }

  @InstagramResourceType('account')
  @Get(':accountId/get-media')
  async getAccountMediaPaginated(
    @Param('accountId') accountId: string,
    @Query() paginationDto: PaginationQueryDto,
  ): Promise<PaginatedResponse<any>> {
    return await this.instagramMediaPaginationService.getMediaWithPagination(
      accountId,
      paginationDto,
    );
  }

  @InstagramResourceType('account')
  @InstagramSection('media')
  @Put(':accountId/update-media')
  async updateAccountMedia(@Param('accountId') accountId: string) {
    try {
      return await this.instagramAccountService.updateAccountMediaOnTable(
        accountId,
      );
    } catch (error) {
      console.log(
        'Failed to update the media-table with recent media:',
        (error as Error).message,
      );
      throw new Error('Failed to update the media-table with recent media.');
    }
  }

  @InstagramResourceType('media')
  @InstagramSection('media')
  @Get(':mediaId/tag-value')
  async getTagAndValueFromTable(@Param('mediaId') mediaId: string) {
    try {
      return await this.instagramAccountService.getTagAndValuePairFromTable(
        mediaId,
      );
    } catch (error) {
      console.log(
        'Failed to get the tag_and_value for given media:',
        (error as Error).message,
      );
      throw new Error('Failed to get the tag_and_value for given media.');
    }
  }

  @InstagramResourceType('media')
  @InstagramSection('media')
  @Put(':mediaId/response-type')
  async updateMediaResponseType(
    @Param('mediaId') mediaId: string,
    @Body() input: Record<string, any>,
  ) {
    try {
      return await this.instagramAccountService.updateMediaResponseTypeOnTable(
        mediaId,
        input,
      );
    } catch (error) {
      console.log(
        'Failed to update the table with media response type:',
        (error as Error).message,
      );
      throw new Error('Failed to update the table with media response type.');
    }
  }

  @InstagramResourceType('media')
  @InstagramSection('media')
  @Get(':mediaId/media-details')
  async getMediaResponseType(@Param('mediaId') mediaId: string) {
    try {
      return await this.instagramAccountService.getMediaResponseTypeFromTable(
        mediaId,
      );
    } catch (error) {
      console.log('Failed to get the media details:', (error as Error).message);
      throw new Error('Failed to get ther media details.');
    }
  }

  @InstagramResourceType("account")
  @InstagramSection('media')
  @Post(':accountId/media/search')
  async searchMedia(@Param('accountId') accountId: string, @Body() input: { permalink: string}) {
    console.log("searching media!!!!!")
    return this.instagramAccountService.getOrFetchMedia(input['permalink'], accountId);
  }

  @InstagramResourceType('media')
  @InstagramSection('media')
  @Get(':mediaId/ai-enabled')
  async getAIEnabledFromTable(@Param('mediaId') mediaId: string) {
    try {
      return await this.instagramAccountService.getAIEnabledInfoFromTable(
        mediaId,
      );
    } catch (error) {
      console.log(
        'Failed to get the ai_enabled information for given media:',
        (error as Error).message,
      );
      throw new Error(
        'Failed to get the ai_enabled information for given media.',
      );
    }
  }

  // get the overall stats related to media
  @InstagramResourceType('media')
  @Get(':mediaId/analytics-stats')
  async getMediaStats(@Param('mediaId') mediaId: string) {
    try {
      return await this.instagramAccountService.mediaStatsFromTable(mediaId);
    } catch (error) {
      console.log(
        `Failed to get the numerical stats (positive comments, leads, etc.) for ${mediaId}:`,
        (error as Error).message,
      );
      throw new Error(
        `Failed to get the numerical stats (positive comments, leads, etc.) for ${mediaId}`,
      );
    }
  }

  @InstagramResourceType('media')
  @Get(':mediaId/comments/:type')
  async getMediaComments(
    @Param('mediaId') mediaId: string,
    @Param('type') type: string,
  ) {
    try {
      // Call the new generic service method
      // type : {inquiry, positive, negative, potential_buyers, tagged_comment, tagged_comment_dm}
      const comments =
        await this.instagramAccountService.getCommentsFromAnalyticsTable(
          mediaId,
          `${type}`,
        );
      return comments;
    } catch (error) {
      console.log(
        `Failed to fetch ${type} comments for ${mediaId}:`,
        (error as Error).message,
      );
      throw new Error(`Failed to fetch ${type} comments for ${mediaId}`);
    }
  }

  @InstagramResourceType('media')
  @Get(':mediaId/comment-timeseries')
  async getCommentTimeSeries(@Param('mediaId') mediaId: string) {
    try {
      const result =
        await this.instagramAccountService.getCommentTimeSeriesByIntervals(
          mediaId,
        );
      return result;
    } catch (error) {
      console.error(
        `Error fetching time series for  comments on media ${mediaId}:`,
        error,
      );
      throw new Error(`Error fetching time series for  comments on media`);
    }
  }


  

  @InstagramResourceType('account')
  @Delete(':accountId/delete-account')
  async deleteAccount(@Param('accountId') accountId: string, @Req() req) {
    try {
      // admin: deletes the account; linked user: only removes their own link
      const callerUserId = await this.authService.getInfluexUserId(req.user.id, req.user.loginSource);
      return await this.instagramAccountService.deleteInstagramAccount(
        accountId,
        callerUserId,
      );
    } catch (error) {
      console.log(
        `Failed to delete the account ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(`Failed to delete the account ${accountId}`);
    }
  }

  //  STORY Api
  @InstagramResourceType('account')
  @InstagramSection('stories')
  @Put(':accountId/update-story')
  async updateAccountStory(@Param('accountId') accountId: string) {
    try {
      return await this.instagramAccountService.updateAccountStoryOnTable(
        accountId,
      );
    } catch (error) {
      console.log(
        'Failed to update the story-table with recent media:',
        (error as Error).message,
      );
      throw new Error('Failed to update the story-table with recent media.');
    }
  }

  // get all the story given the accountId
  // @InstagramResourceType('account')
  // @Get(':accountId/get-story')
  // async getAccountStory(@Param('accountId') accountId: string) {
  //   try {
  //     return await this.instagramAccountService.getInstagramStoryFromTable(
  //       accountId,
  //     );
  //   } catch (error) {
  //     console.log(
  //       'Failed to get STORY from dynamodb table:',
  //       (error as Error).message,
  //     );
  //     throw new Error('Failed to get STORY from dynamodb table');
  //   }
  // }

  @InstagramResourceType('account')
  @InstagramSection('stories')
  @Get(':accountId/get-story')
  async getAccountStoryPaginated(
    @Param('accountId') accountId: string,
    @Query() paginationDto: PaginationQueryDto,
  ): Promise<PaginatedResponse<any>> {
    return await this.instagramStoryPaginationService.getStoryWithPagination(
      accountId,
      paginationDto,
    );
  }

  @InstagramResourceType('story')
  @InstagramSection('stories')
  @Get(':storyId/story-details')
  async getStoryDetails(@Param('storyId') mediaId: string) {
    try {
      return await this.instagramAccountService.getStoryDetailsFromTable(
        mediaId,
      );
    } catch (error) {
      console.log('Failed to get the STORY details:', (error as Error).message);
      throw new Error('Failed to get ther STORY details.');
    }
  }

  @InstagramResourceType('story')
  @InstagramSection('stories')
  @Put(':storyId/apply-automation-story')
  async putStoryAutomation(
    @Param('storyId') storyId: string,
    @Body() input: Record<string, any>,
  ) {
    try {
      // // Convert input to JSON string
      // const jsonInput = JSON.stringify(input);

      // Pass the JSON string to the service method
      return await this.instagramAccountService.addInstagramStoryAutomation(
        storyId,
        input,
      );
    } catch (error) {
      console.log('Failed to apply automation:', (error as Error).message);
      throw new Error('Failed to apply automation');
    }
  }

  @InstagramResourceType('story')
  @Get(':storyId/story-analytics')
  async getStoryAnalytics(@Param('storyId') storyId: string) {
    try {
      return await this.instagramAccountService.getStoryStatsFromTable(storyId);
    } catch (error) {
      console.log('Failed to get story analytics :', (error as Error).message);
      throw new Error('Failed to get story analytics');
    }
  }

  // dm categarization
  @InstagramResourceType('account')
  @Get(':accountId/dm-categorization')
  async getDMCategorization(@Param('accountId') accountId: string) {
    try {
      return await this.instagramAccountService.getDMCategorization(accountId);
    } catch (error) {
      console.log(
        'Failed to get DM categorization :',
        (error as Error).message,
      );
      throw new Error('Failed to get DM categorization');
    }
  }

  // conversation
  @InstagramResourceType('conversation')
  @Get(':conversationId/get-conversation')
  async getDMConversation(@Param('conversationId') conversationId: string) {
    try {
      return await this.instagramAccountService.getDMConversation(
        conversationId,
      );
    } catch (error) {
      console.log('Failed to get DM conversation :', (error as Error).message);
      throw new Error('Failed to get DM conversation');
    }
  }

  // update conversation category
  @InstagramResourceType('conversation')
  @Put(':conversationId/dm-category')
  async updateDMCategory(
    @Param('conversationId') conversationId: string,
    @Body() input: Record<string, any>,
  ) {
    try {
      return await this.instagramAccountService.updateDMCategory(
        conversationId,
        input,
      );
    } catch (error) {
      console.log('Failed to PUT DM category :', (error as Error).message);
      throw new Error('Failed to PUT DM category');
    }
  }

  // summary
  @InstagramResourceType('media')
  @Get(':mediaId/summaries')
  async getSummaries(@Param('mediaId') mediaId: string) {
    try {
      return await this.instagramAccountService.getSummaries(mediaId);
    } catch (error) {
      console.log('Failed to fetch summaries :', (error as Error).message);
      throw new Error('Failed to fetch summaries');
    }
  }

  // Ads api
  @InstagramResourceType('account')
  @InstagramSection('ads')
  @Get(':accountId/get-ads')
  async getAds(
    @Param('accountId') accountId: string,
    @Query() paginationDto: AdsPaginationQueryDto,
  ) {
    try {
      return await this.instagramAccountService.getAdsFromTable(
        accountId,
        paginationDto,
      );
    } catch (error) {
      console.log('Failed to get the ads from the account: ', accountId);
      throw new Error(
        'Failed to get the ads for the account from the instagram_ads_repository table',
      );
    }
  }

  // Ads api
  @InstagramResourceType('account')
  @InstagramSection('ads')
  @Post(':accountId/update-ads')
  async updateAdsStory(
    @Param('accountId') accountId: string,
    @Body() input: Record<string, any>,
  ) {
    return this.instagramAccountService.updateAdsOnTable(accountId, input);
    // try{
    //     return await this.instagramAccountService.updateAdsOnTable(accountId, input);
    //     } catch (error) {
    //         console.log("Failed to update the ads-table with recent media:", (error as Error).message);
    //         throw new Error('Failed to update the ads-table with recent media.')
    //     }
  }

  @InstagramResourceType('account')
  @Get(':accountId/is_facebook_linked')
  async isFacebookLinked(@Param('accountId') accountId: string) {
    try {
      return await this.instagramAccountService.isFacebookLinked(accountId);
    } catch (error) {
      console.log(
        'Failed to fetch the wether the Facebook account being added or not!',
      );
      throw new Error(
        'Failed to fetch the wether the Facebook account being added or not!',
      );
    }
  }

  @InstagramResourceType('ad')
  @InstagramSection('ads')
  @Get(':adId/get-ad')
  async getAdDetails(@Param('adId') adId: string) {
    try {
      return await this.instagramAccountService.getAdDetails(adId);
    } catch (error) {
      console.log(`Failed to fetch the ad details given adID: ${adId}`);
      throw new Error('Failed to fetch the ad details given adID');
    }
  }

  @InstagramResourceType('ad')
  @InstagramSection('ads')
  @Put(':adId/apply-automation-ad')
  async putAutomationAd(
    @Param('adId') mediaId: string,
    @Body() input: Record<string, any>,
  ) {
    try {
      // Pass the JSON string to the service method
      return await this.instagramAccountService.addInstagramAdAutomation(
        mediaId,
        input,
      );
    } catch (error) {
      console.log('Failed to apply automation:', (error as Error).message);
      throw new Error('Failed to apply automation');
    }
  }

  @InstagramResourceType('ad')
  @Get(':adId/ad-analytics')
  async getAdStats(@Param('adId') adId: string) {
    try {
      return await this.instagramAccountService.getAdStatsFromTable(adId);
    } catch (error) {
      console.log(
        `Failed to get the analytics stats for ${adId}:`,
        (error as Error).message,
      );
      throw new Error(`Failed to get the analttics stats for ${adId}`);
    }
  }

  @InstagramResourceType('ad')
  @Get(':adId/ad-comments/:type')
  async getAdComments(
    @Param('adId') adId: string,
    @Param('type')
    type: 'positive' | 'negative' | 'potential_buyers' | 'inquiry',
  ) {
    try {
      const comments =
        await this.instagramAccountService.getCommentsFromAdAnalyticsTable(
          adId,
          `${type}`,
        );
      return comments;
    } catch (error) {
      console.log(
        `Failed to fetch ${type} comments for ad ${adId}:`,
        (error as Error).message,
      );
      throw new Error(`Failed to fetch ${type} comments for ${adId}`);
    }
  }

  // @InstagramResourceType('ad')
  // @Post(':accountId/insights')
  // async getAdsInsights(@Param)

  @InstagramResourceType('account')
  @Post(':accountId/dm-reply')
  async getDmComment(
    @Param('accountId') accountId: string,
    @Body()
    input: {
      type: 'text' | 'image' | 'video' | 'audio';
      recipientId: string;
      content: string;
    },
  ) {
    try {
      return await this.instagramAccountService.dmReply(accountId, input);
    } catch (error) {
      console.log(
        `Failed to reply for ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(`Failed to reply for  ${accountId}`);
    }
  }

  //////////////////////////////////////////////////////////////////////////////////////////////////////
  /////////////////////////////////// ACCOUNT LEVEL ANALYTICS //////////////////////////////////////////
  //////////////////////////////////////////////////////////////////////////////////////////////////////

  @InstagramResourceType('account')
  @Get(':accountId/account-level-analytics')
  async getAccountLevelAnalytics(@Param('accountId') accountId: string) {
    try {
      return await this.instagramAccountService.getAccountLevelAnalytics(
        accountId,
      );
    } catch (error) {
      console.log(
        `Failed to get account level analytics for ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(`Failed to get account level analytics for ${accountId}`);
    }
  }

  //////////////////////////////////////////////////////////////////////////////////////////////////////
  /////////////////////////////////// DM LEVEL ANALYTICS ///////////////////////////////////////////////
  //////////////////////////////////////////////////////////////////////////////////////////////////////

  @InstagramResourceType('account')
  @Get(':accountId/dm/analytics-summary')
  async getDMSummaryAnalytics(@Param('accountId') accountId: string) {
    try {
      return await this.instagramAccountService.getDMSummaryAnalytics(
        accountId,
      );
    } catch (error) {
      console.log(
        `Failed to get DM summary analytics for ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(`Failed to get DM summary analytics for ${accountId}`);
    }
  }

  @InstagramResourceType('account')
  @Get(':accountId/dm/conversations')
  async getDMConversations(@Param('accountId') accountId: string) {
    try {
      return await this.instagramAccountService.getDMConversations(accountId);
    } catch (error) {
      console.log(
        `Failed to get DM conversations for ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(`Failed to get DM conversations for ${accountId}`);
    }
  }

  @InstagramResourceType('account')
  @Get(':accountId/dm/search')
  searchDMConversations(
    @Param('accountId') accountId: string,
    @Query() query: DmSearchQueryDto,
  ) {
    return this.instagramAccountService.searchDMConversations(accountId, query);
  }

  @InstagramResourceType('account')
  @Get(':accountId/dm/conversations/:conversationId')
  async getDMConversationDetails(
    @Param('accountId') accountId: string,
    @Param('conversationId') conversationId: string,
  ) {
    try {
      return await this.instagramAccountService.getDMConversationDetails(
        accountId,
        conversationId,
      );
    } catch (error) {
      console.log(
        `Failed to get DM conversation details for ${conversationId} in account ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(
        `Failed to get DM conversation details for ${conversationId} in account ${accountId}`,
      );
    }
  }

  //////////////////////////////////////////////////////////////////////////////////////////////////////
  /////////////////////////////////// DM AGENT ASSIGNMENT ///////////////////////////////////////////////
  //////////////////////////////////////////////////////////////////////////////////////////////////////

  // Human agents of the account, with how many chats each holds, and the auto-assign switch.
  @InstagramResourceType('account')
  @Get(':accountId/dm/agents')
  getDmAgents(@Param('accountId') accountId: string) {
    return this.dmAssignmentService.getAgents(accountId);
  }

  @InstagramResourceType('account')
  @Post(':accountId/dm/agents')
  addDmAgent(@Param('accountId') accountId: string, @Body() body: DmAgentNameDto) {
    return this.dmAssignmentService.addAgent(accountId, body.name);
  }

  @InstagramResourceType('account')
  @Patch(':accountId/dm/agents/:agentId')
  renameDmAgent(
    @Param('accountId') accountId: string,
    @Param('agentId') agentId: string,
    @Body() body: DmAgentNameDto,
  ) {
    return this.dmAssignmentService.renameAgent(accountId, agentId, body.name);
  }

  // A paused agent keeps its chats but gets no new ones until resumed.
  @InstagramResourceType('account')
  @Put(':accountId/dm/agents/:agentId/pause')
  setDmAgentPaused(
    @Param('accountId') accountId: string,
    @Param('agentId') agentId: string,
    @Body() body: SetDmAgentPausedDto,
  ) {
    return this.dmAssignmentService.setAgentPaused(accountId, agentId, body.paused);
  }

  // transfer_to: another agent's id, or "unassigned".
  @InstagramResourceType('account')
  @Delete(':accountId/dm/agents/:agentId')
  deleteDmAgent(
    @Param('accountId') accountId: string,
    @Param('agentId') agentId: string,
    @Query() query: DeleteDmAgentQueryDto,
  ) {
    return this.dmAssignmentService.deleteAgent(accountId, agentId, query.transfer_to);
  }

  // Round-robin assignment of new chats on/off.
  @InstagramResourceType('account')
  @Put(':accountId/dm/auto-assign')
  setDmAutoAssign(@Param('accountId') accountId: string, @Body() body: SetDmAutoAssignDto) {
    return this.dmAssignmentService.setAutoAssign(accountId, body.enabled);
  }

  // agent_id: null leaves the chat unassigned.
  @InstagramResourceType('account')
  @Put(':accountId/dm/conversations/:conversationId/assign')
  assignDmConversation(
    @Param('accountId') accountId: string,
    @Param('conversationId') conversationId: string,
    @Body() body: AssignDmConversationDto,
  ) {
    return this.dmAssignmentService.assignConversation(accountId, conversationId, body.agent_id);
  }

  //////////////////////////////////////////////////////////////////////////////////////////////////////
  /////////////////////////////////// COMMENT LEVEL ANALYTICS ///////////////////////////////////////////////
  //////////////////////////////////////////////////////////////////////////////////////////////////////

  // Account-level comment analytics: bucketed counts (total + per category) between start & end
  @InstagramResourceType('account')
  @Get(':accountId/comment-analytics')
  async getAccountCommentAnalytics(
    @Param('accountId') accountId: string,
    @Query() query: CommentAnalyticsQueryDto,
  ) {
    try {
      return await this.instagramCommentAnalyticsService.getAccountAnalytics(
        accountId,
        query,
      );
    } catch (error) {
      console.log(
        `Failed to get comment analytics for account ${accountId}:`,
        (error as Error).message,
      );
      throw error;
    }
  }

  // Media-level comment analytics: bucketed counts (total + per category) between start & end
  @InstagramResourceType('account')
  @Get(':accountId/media/:mediaId/comment-analytics')
  async getMediaCommentAnalytics(
    @Param('accountId') accountId: string,
    @Param('mediaId') mediaId: string,
    @Query() query: CommentAnalyticsQueryDto,
  ) {
    try {
      return await this.instagramCommentAnalyticsService.getMediaAnalytics(
        accountId,
        mediaId,
        query,
      );
    } catch (error) {
      console.log(
        `Failed to get comment analytics for media ${mediaId} in account ${accountId}:`,
        (error as Error).message,
      );
      throw error;
    }
  }

  // Paginated comments for a media, optionally filtered by category
  @InstagramResourceType('account')
  @Get(':accountId/media/:mediaId/comments-list')
  async getMediaCommentsList(
    @Param('accountId') accountId: string,
    @Param('mediaId') mediaId: string,
    @Query() query: CommentsListQueryDto,
  ) {
    try {
      return await this.instagramCommentAnalyticsService.getComments(
        accountId,
        mediaId,
        query,
      );
    } catch (error) {
      console.log(
        `Failed to get comments list for media ${mediaId} in account ${accountId}:`,
        (error as Error).message,
      );
      throw error;
    }
  }

  // Resolves a single post's permanent instagram.com URL on demand (backs the
  // "open post" icon next to each comment in the account-wide comments list).
  // Cached per media, so a given post costs at most one Graph API call ever.
  @InstagramResourceType('account')
  @Get(':accountId/media/:mediaId/permalink')
  async getMediaPermalink(
    @Param('accountId') accountId: string,
    @Param('mediaId') mediaId: string,
  ) {
    try {
      return await this.instagramCommentAnalyticsService.getMediaPermalink(
        accountId,
        mediaId,
      );
    } catch (error) {
      console.log(
        `Failed to resolve permalink for media ${mediaId} in account ${accountId}:`,
        (error as Error).message,
      );
      throw error;
    }
  }

  // Paginated comments across the whole account, optionally filtered by category
  @InstagramResourceType('account')
  @Get(':accountId/comments-list')
  async getAccountCommentsList(
    @Param('accountId') accountId: string,
    @Query() query: CommentsListQueryDto,
  ) {
    try {
      return await this.instagramCommentAnalyticsService.getAccountComments(
        accountId,
        query,
      );
    } catch (error) {
      console.log(
        `Failed to get comments list for account ${accountId}:`,
        (error as Error).message,
      );
      throw error;
    }
  }

  ///////////////////////////////////// MEDIA ///////////////////////////////////////////////////////////

  @InstagramResourceType('account')
  @Get(':accountId/media/analytics-summary')
  async getMediaAnalytics(@Param('accountId') accountId: string) {
    try {
      return await this.instagramAccountService.getMediaAnalytics(accountId);
    } catch (error) {
      console.log(
        `Failed to get media analytics for ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(`Failed to get media analytics for ${accountId}`);
    }
  }

  @InstagramResourceType('account')
  @Get(':accountId/media/:mediaId/all-comments')
  async getMediaAnalyticsById(
    @Param('accountId') accountId: string,
    @Param('mediaId') mediaId: string,
  ) {
    try {
      return await this.instagramAccountService.getMediaAnalyticsById(
        accountId,
        mediaId,
      );
    } catch (error) {
      console.log(
        `Failed to get media analytics for ${mediaId} in account ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(
        `Failed to get media analytics for ${mediaId} in account ${accountId}`,
      );
    }
  }

  @InstagramResourceType('account')
  @Get(':accountId/media/:mediaId/category/:category')
  async getMediaCommentsByCategory(
    @Param('accountId') accountId: string,
    @Param('mediaId') mediaId: string,
    @Param('category') category: string,
  ) {
    try {
      // Valid categories: positive, negative, potential_buyers, inquiry, others
      return await this.instagramAccountService.getMediaCommentsByCategory(
        accountId,
        mediaId,
        category,
      );
    } catch (error) {
      console.log(
        `Failed to get """${category}""" comments for media ${mediaId} in account ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(
        `Failed to get ${category} comments for media ${mediaId} in account ${accountId}`,
      );
    }
  }

  @InstagramResourceType('account')
  @Get(':accountId/media/comment-stats')
  async getMediaCommentCounts(@Param('accountId') accountId: string) {
    try {
      // This should call a service method that fetches all media for the account
      // and returns an array of objects with mediaId and comment_counts
      return await this.instagramAccountService.getMediaCommentCounts(
        accountId,
      );
    } catch (error) {
      console.log(
        `Failed to get comment counts for media in account ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(
        `Failed to get comment counts for media in account ${accountId}`,
      );
    }
  }

  ///////////////////////////////////// Ads ////////////////////////////////////////////////////////////

  @InstagramResourceType('account')
  @Get(':accountId/ads/analytics-summary')
  async getAdsAnalytics(@Param('accountId') accountId: string) {
    try {
      return await this.instagramAccountService.getAdsAnalytics(accountId);
    } catch (error) {
      console.log(
        `Failed to get ads analytics for ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(`Failed to get ads analytics for ${accountId}`);
    }
  }

  @InstagramResourceType('account')
  @Get(':accountId/ads/:adId/all-comments')
  async getAdsAnalyticsById(
    @Param('accountId') accountId: string,
    @Param('adId') adId: string,
  ) {
    try {
      return await this.instagramAccountService.getAdAnalyticsById(
        accountId,
        adId,
      );
    } catch (error) {
      console.log(
        `Failed to get media analytics for ${adId} in account ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(
        `Failed to get media analytics for ${adId} in account ${accountId}`,
      );
    }
  }

  @InstagramResourceType('account')
  @Get(':accountId/ads/comment-stats')
  async getAdCommentCounts(@Param('accountId') accountId: string) {
    try {
      // This should call a service method that fetches all ads for the account
      // and returns an array of objects with adId and comment_counts
      return await this.instagramAccountService.getAdCommentCounts(accountId);
    } catch (error) {
      console.log(
        `Failed to get comment counts for ads in account ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(
        `Failed to get comment counts for ads in account ${accountId}`,
      );
    }
  }

  // quick replies
  @InstagramResourceType('account')
  @Get(':accountId/quick-replies')
  async getQuickReplies(@Param('accountId') accountId: string) {
    try {
      return await this.instagramAccountService.getQuickReplies(accountId);
    } catch (error) {
      console.log(
        `Failed to get quick replies for ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(`Failed to get quick replies for ${accountId}`);
    }
  }

  @InstagramResourceType('account')
  @Post(':accountId/update-quick-replies')
  async createQuickReply(
    @Param('accountId') accountId: string,
    @Body() input: Array<{ category: string; title: string; content: string }>,
  ) {
    try {
      return await this.instagramAccountService.createQuickReply(
        accountId,
        input,
      );
    } catch (error) {
      console.log(
        `Failed to create quick reply for ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(`Failed to create quick reply for ${accountId}`);
    }
  }

  @InstagramResourceType('account')
  @Patch(':accountId/update-quick-reply/:quickReplyId')
  async updateQuickReply(
    @Param('accountId') accountId: string,
    @Param('quickReplyId') quickReplyId: string,
    @Body() input: Record<string, any>,
  ) {
    try {
      return await this.instagramAccountService.updateQuickReply(
        accountId,
        quickReplyId,
        input,
      );
    } catch (error) {
      console.log(
        `Failed to update quick reply ${quickReplyId} for ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(
        `Failed to update quick reply ${quickReplyId} for ${accountId}`,
      );
    }
  }

  @InstagramResourceType('account')
  @Delete(':accountId/delete-quick-reply/:quickReplyId')
  async deleteQuickReply(
    @Param('accountId') accountId: string,
    @Param('quickReplyId') quickReplyId: string,
  ) {
    try {
      return await this.instagramAccountService.deleteQuickReply(
        accountId,
        quickReplyId,
      );
    } catch (error) {
      console.log(
        `Failed to delete quick reply ${quickReplyId} for ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(
        `Failed to delete quick reply ${quickReplyId} for ${accountId}`,
      );
    }
  }

  /// DM Automation
  @InstagramResourceType('account')
  @InstagramSection('dm_automation')
  @Put(':accountId/flowstate')
  async putFlowstate(
    @Param('accountId') accountId: string,
    @Body() input: Record<string, any>,
  ) {
    try {
      return await this.instagramAccountService.addInstagramDMFlowstate(
        accountId,
        input,
      );
    } catch (error) {
      console.log(
        'Failed to update the table with DM flowstate:',
        (error as Error).message,
      );
      throw new Error('Failed to update the table with DM flowstate.');
    }
  }

  @InstagramResourceType('account')
  @InstagramSection('dm_automation')
  @Get(':accountId/flowstates')
  async getFlowStates(@Param('accountId') accountId: string) {
    try {
      return await this.instagramAccountService.getInstagramDMFlowstates(
        accountId,
      );
    } catch (error) {
      console.log('Failed to get the DM flowstates:', (error as Error).message);
      throw new Error('Failed to get the DM flowstates.');
    }
  }

  @InstagramResourceType('account')
  @InstagramSection('dm_automation')
  @Delete(':accountId/flowstate/:flowstateId')
  async deleteFlowstate(
    @Param('accountId') accountId: string,
    @Param('flowstateId') flowstateId: string,
  ) {
    try {
      return await this.instagramAccountService.deleteInstagramDMFlowstate(
        flowstateId,
      );
    } catch (error) {
      console.log(
        'Failed to delete the DM flowstate:',
        (error as Error).message,
      );
      throw new Error('Failed to delete the DM flowstate.');
    }
  }

  @InstagramResourceType('account')
  @InstagramSection('dm_automation')
  @Get(':accountId/flowstate/:flowstateId')
  async getFlowState(
    @Param('accountId') accountId: string,
    @Param('flowstateId') flowstateId: string,
  ) {
    try {
      return await this.instagramAccountService.getInstagramDMFlowstateDetails(
        flowstateId,
      );
    } catch (error) {
      console.log('Failed to get the DM flowstate:', (error as Error).message);
      throw new Error('Failed to get the DM flowstate.');
    }
  }

  @InstagramResourceType('account')
  @InstagramSection('dm_automation')
  @Get(':accountId/dm-automation-stats/:block_node_id')
  async getDMAutomationStats(
    @Param('accountId') accountId: string,
    @Param('block_node_id') block_node_id: string,
  ) {
    try {
      return await this.instagramAccountService.getDMAutomationStats(
        accountId,
        block_node_id,
      );
    } catch (error) {
      console.log(
        `Failed to get DM automation stats for block_node_id ${block_node_id} in account ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(
        `Failed to get DM automation stats for block_node_id ${block_node_id} in account ${accountId}`,
      );
    }
  }

  @InstagramResourceType('account')
  @InstagramSection('dm_automation')
  @Get(':accountId/text-block-stats/:block_node_id')
  async getTextQuestionStats(
    @Param('accountId') accountId: string,
    @Param('block_node_id') block_node_id: string,
  ) {
    try {
      return await this.instagramAccountService.getTextQuestionStats(
        accountId,
        block_node_id,
      );
    } catch (error) {
      console.log(
        `Failed to get DM automation stats for block_node_id ${block_node_id} in account ${accountId}:`,
        (error as Error).message,
      );
      throw new Error(
        `Failed to get DM automation stats for block_node_id ${block_node_id} in account ${accountId}`,
      );
    }
  }

  @InstagramResourceType('account')
  @InstagramSection('dm_automation')
  @Get(':accountId/flow_node_analytics/:flow_id')
  async getFlowNodeAnalytics(
    @Param('accountId') accountId: string,
    @Param('flow_id') flow_id: string
  ) {
      try {
        return await this.instagramAccountService.getNodeFlowAnalytics(
          accountId,
          flow_id
        );
      } catch (error) {
        console.log(
          `Failed to get the node analytics of flow: ${flow_id} in account ${accountId}:`,
          (error as Error).message,
        );
        throw new Error(
          `Failed to get the node analytics of flow: ${flow_id} in account ${accountId}:`,
        )
      }
  }

  @InstagramResourceType('account')
  @InstagramSection('media')
  @Put(':accountId/post-account-automation')
  async putPostAccountAutomation(@Param('accountId') accountId: string,
    @Body() input: Record<string, any>) {
    try {
      return await this.instagramAccountService.putAccountPostAutomation(accountId, input);
    } catch (error) {
      console.log(
        `Failed PUT the instagram level post analytics: ${accountId}:`,
          (error as Error).message,
      );

      throw new Error(
        `Failed PUT the instagram level post analytics: ${accountId}`,
      )
    }
  }

  @InstagramResourceType('account')
  @InstagramSection('media')
  @Get(':accountId/post-account-automation')
  async getPostAccountAutomation(@Param('accountId') accountId: string) {
    try {
      return await this.instagramAccountService.getAccountPostAutomation(accountId);
    } catch (error) {
      console.log(
        `Failed GET the instagram level post analytics: ${accountId}:`,
          (error as Error).message,
      );
      throw new Error(
        `Failed GET the instagram level post analytics: ${accountId}`,
      )
    }
  }

  @InstagramResourceType('account')
  @Get(":accountId/shopify/connection")
      async getShopifyConnection(@Param('accountId') accountId: string) {
      try {
        return await this.instagramAccountService.getShopifyConnection(accountId);
      } catch (error) {
        if (error instanceof Error && (error as any).code === 'SHOPIFY_NOT_CONNECTED') {
          throw new HttpException(error.message, HttpStatus.NOT_FOUND);
        }
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.log(`Failed to get shopify connection status for account ${accountId}:`, message);
        throw new HttpException('Failed to get shopify connection status', HttpStatus.INTERNAL_SERVER_ERROR);
      }
    }

    @InstagramResourceType('account')
    @Post(":accountId/shopify_search")
    async getShopifySearch(@Param('accountId') accountId: string, @Body() query: Record<string, any>) {
      try {
        return await this.instagramAccountService.getShopifySearch(accountId, query);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.log(`Failed to search shopify products for account ${accountId}:`, message);
        throw new HttpException('Failed to search shopify products', HttpStatus.INTERNAL_SERVER_ERROR);
      }
    }

    @InstagramResourceType('account')
    @Get(':accountId/templates')
    async getTemplates(
      @Param('accountId') accountId: string,
      @Query('type') type?: 'media' | 'story',
    ) {
      try {
        return await this.instagramAccountService.getTemplates(accountId, type);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.log(`Failed to get templates for account ${accountId}:`, message);
        throw new HttpException('Failed to get templates', HttpStatus.INTERNAL_SERVER_ERROR);
      }
    }
    

    @InstagramResourceType('account')
    @Delete(':accountId/template/:templateId')
    async deleteTemplate(
      @Param('accountId') accountId: string,
      @Param('templateId') templateId: string,
    ) {
      try {
        return await this.instagramAccountService.deleteTemplate(accountId, templateId);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.log(`Failed to delete template ${templateId} for account ${accountId}:`, message);
        throw new HttpException('Failed to delete template', HttpStatus.INTERNAL_SERVER_ERROR);
      }
    }

    @InstagramResourceType('account')
    @Post(':accountId/template')
    async createTemplate(
      @Param('accountId') accountId: string,
      @Body() input: Record<string, any>,
    ) {
      try {
        return await this.instagramAccountService.createTemplate(accountId, input);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.log(`Failed to create template for account ${accountId}:`, message);
        throw new HttpException('Failed to create template', HttpStatus.INTERNAL_SERVER_ERROR);
      }
    }

    @InstagramResourceType('account')
    @Get(':accountId/whatsapp/connection')
    async getWhatsappConnection(@Param('accountId') accountId: string) {
      try {
        return await this.instagramAccountService.getWhatsappConnection(accountId);
      } catch (error) {
        if (error instanceof Error && (error as any).code === 'WHATSAPP_NOT_CONNECTED') {
          throw new HttpException(error.message, HttpStatus.NOT_FOUND);
        }
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.log(`Failed to get whatsapp connection status for account ${accountId}:`, message);
        throw new HttpException('Failed to get whatsapp connection status', HttpStatus.INTERNAL_SERVER_ERROR);
      }
    }

    @InstagramResourceType('account')
    @Delete(':accountId/whatsapp/connection')
    async disconnectWhatsapp(@Param('accountId') accountId: string) {
      try {
        return await this.instagramAccountService.disconnectWhatsapp(accountId);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.log(`Failed to disconnect whatsapp for account ${accountId}:`, message);
        throw new HttpException('Failed to disconnect whatsapp', HttpStatus.INTERNAL_SERVER_ERROR);
      }
    }

    // whatsapp template related api
    @InstagramResourceType('account')
    @Get('whatsapp/:accountId/templates')
    async getWhatsappTemplates(@Param('accountId') accountId: string, @Query('limit') limit?: number) {
      try {
        return await this.instagramAccountService.getWhatsappTemplates(accountId);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.log(`Failed to get whatsapp templates for account ${accountId}:`, message);
        throw new HttpException('Failed to get whatsapp templates', HttpStatus.INTERNAL_SERVER_ERROR);
      }
    }

    @InstagramResourceType('account')
    @Get('whatsapp/:accountId/templates/:templateId')
    async getWhatsappSingleTemplate(
      @Param('accountId') accountId: string,
      @Param('templateId') templateId: string
    ) {
      try {
        return await this.instagramAccountService.getWhatsappSingleTemplate(accountId, templateId);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.log(`Failed to get whatsapp template ${templateId} for account ${accountId}:`, message);
        throw new HttpException('Failed to get whatsapp template', HttpStatus.INTERNAL_SERVER_ERROR);
      }
    }

    @InstagramResourceType('account')
    @Post('/whatsapp/:accountId/templates')
    async createWhatsappTemplate(
      @Param('accountId') accountId: string,
      @Body() template: Record<string, any>,
    ) {
      try {
        return await this.instagramAccountService.createWhatsappTemplate(accountId, template);
      } catch (error) {
        if ((error as any).code === 'WHATSAPP_NOT_CONNECTED') {
          throw new HttpException('WhatsApp is not connected', HttpStatus.BAD_REQUEST);
        }
        if ((error as any).code === 'META_API_ERROR') {
          throw new HttpException(
            {
              message: (error as any).details?.error_user_msg || (error as any).details?.message || 'Meta API error',
              code: 'META_API_ERROR',
              details: (error as any).details,
            },
            HttpStatus.UNPROCESSABLE_ENTITY, // 422 — client sent valid JSON but Meta rejected it
          );
        }
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.log(`Failed to create whatsapp template for account ${accountId}:`, message);
        throw new HttpException('Failed to create whatsapp template', HttpStatus.INTERNAL_SERVER_ERROR);
      }
    }

    @InstagramResourceType('account')
    @Delete('/whatsapp/:accountId/templates/:templateId')
    async deleteWhatsappTemplate(
      @Param('accountId') accountId: string,
      @Param('templateId') templateId: string,
      @Query('templateName') templateName: string,
    ) {
      try {
        return await this.instagramAccountService.deleteWhatsappTemplate(accountId, templateId, templateName);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.log(`Failed to delete whatsapp template ${templateId} for account ${accountId}:`, message);
        throw new HttpException('Failed to delete whatsapp template', HttpStatus.INTERNAL_SERVER_ERROR);
      }
    }

    @InstagramResourceType('account')
    @Post('/whatsapp/:accountId/templates/:templateId/send')
    async sendWhatsappTemplate(
      @Param('accountId') accountId: string,
      @Param('templateId') templateId: string,
      @Body() body: { to: string; templateName: string; language: string; components?: any[] },
    ) {
      try {
        return await this.instagramAccountService.sendWhatsappTemplate(accountId, body);
      } catch (error) {
        if ((error as any).code === 'WHATSAPP_NOT_CONNECTED') {
          throw new HttpException('WhatsApp is not connected', HttpStatus.BAD_REQUEST);
        }
        if ((error as any).code === 'BAD_REQUEST') {
          throw new HttpException((error as Error).message, HttpStatus.BAD_REQUEST);
        }
        if ((error as any).code === 'META_API_ERROR') {
          throw new HttpException(
            {
              message: (error as any).details?.error_user_msg || (error as any).details?.message || 'Meta API error',
              code: 'META_API_ERROR',
              details: (error as any).details,
            },
            HttpStatus.UNPROCESSABLE_ENTITY,
          );
        }
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.log(`Failed to send whatsapp template ${templateId} for account ${accountId}:`, message);
        throw new HttpException('Failed to send whatsapp template', HttpStatus.INTERNAL_SERVER_ERROR);
      }
    }

    @InstagramResourceType('account')
    @Post('/whatsapp/:accountId/register')
    async registerWhatsappPhoneNumber(
      @Param('accountId') accountId: string,
      @Body() body: { pin: string },
    ) {
      try {
        return await this.instagramAccountService.registerWhatsappPhoneNumber(accountId, body.pin);
      } catch (error) {
        if ((error as any).code === 'WHATSAPP_NOT_CONNECTED') {
          throw new HttpException('WhatsApp is not connected', HttpStatus.BAD_REQUEST);
        }
        if ((error as any).code === 'META_API_ERROR') {
          throw new HttpException(
            {
              message: (error as any).details?.message || 'Meta API error',
              code: 'META_API_ERROR',
              details: (error as any).details,
            },
            HttpStatus.UNPROCESSABLE_ENTITY,
          );
        }
        throw new HttpException('Failed to register phone number', HttpStatus.INTERNAL_SERVER_ERROR);
      }
    }

}
