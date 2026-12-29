import { Module } from '@nestjs/common';
import { ShipprimeWebhookController } from './modules/shipprime/shipprime-webhook.controller';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ExchangePlatformCodeService } from './modules/exchangePlatformCode/exchangePlatformCode.service';
import { ExchangePlatformCodeController } from './modules/exchangePlatformCode/exchangePlatformCode.controller';
import { InstagramAccountRepositoryService } from './lib/database/dynamodb/repository-services/instagram.account.service';
import { AuthController } from './modules/auth/auth.controller';
import { AuthService } from './modules/auth/auth.service';
import { GoogleApiService } from './modules/utils/google/api.service';
import { FacebookApiService } from './modules/utils/facebook/api.service';
import { FacebookUrlService } from './modules/utils/facebook/url.service';
import { GoogleUrlService } from './modules/utils/google/url.service';
import { UserRepositoryService } from './lib/database/dynamodb/repository-services/user.service';
import { GoogleUserRepositoryService } from './lib/database/dynamodb/repository-services/google.user.service';
import { BusinessDetailsRepositoryService } from './lib/database/dynamodb/repository-services/businessDetails.service';
import { UserController } from './modules/user/user.controller';
import { UserService } from './modules/user/user.service';
import { InstagramMediaRepositoryService } from '@database/dynamodb/repository-services/instagram.media.service';
import { InstagramStoryRepositoryService } from '@database/dynamodb/repository-services/instagram.story.service';
import { InstagramAccountService } from './modules/instagram/instagram.service';
import { InstagramAccountController } from './modules/instagram/instagram.controller';
import { AccountController } from './modules/account/account.controller';
import { AccountService } from './modules/account/account.service';
import { InstagramMediaAnalyticsRepositoryService } from '@database/dynamodb/repository-services/instagram.mediaAnalytics.service';
import { envValidationSchema } from './modules/utils/validation/env.validation';
import { InstagramApiService } from './modules/utils/instagram/api.service';
import { InstagramUrlService } from './modules/utils/instagram/url.service';
import { EnvironmentService } from './modules/utils/environment/environment.service';
import { DynamoDBService } from '@database/dynamodb/dynamodb.service';
import { AIController } from './modules/aiModel/aiModel.contorller';
import { AIServices } from './modules/aiModel/aiModel.service';
import { InstagramStoryAnalyticsRepositoryService } from '@database/dynamodb/repository-services/instagram.storyAnalytics.service';
import { InstagramDMService } from '@database/dynamodb/repository-services/instagram.dm.service';
import { InstagramAdsService } from '@database/dynamodb/repository-services/instagram.ads.service';
import { InstagramFbAccessTokenService } from '@database/dynamodb/repository-services/instagram.fbAccessToken.service';
import { InstagramAdAnalyticsRepositoryService } from '@database/dynamodb/repository-services/instagram.adAnalytics.service';
import { InstagramAccountLevelAnalyticsRepositoryService } from '@database/dynamodb/repository-services/instagram.accountLevelAnalytics.service';
import { InstagramNodeFlowAnalyticsService } from '@database/dynamodb/repository-services/instagram.flownodeAnalytics.service';

// Import the JwtModule
import { JwtModule } from '@nestjs/jwt';
import { FacebookUserRepositoryService } from '@database/dynamodb/repository-services/facebook.user.service';
import { InstagramDmMessageDetailsService } from '@database/dynamodb/repository-services/instagram.dmMessageDetails.service';
import { InstagramDmAgentsRepositoryService } from '@database/dynamodb/repository-services/instagram.dmAgents.service';
import { InstagramDmAssignmentService } from './modules/instagram/instagram-dm-assignment.service';
import { InstagramDmMessagesService } from '@database/dynamodb/repository-services/instagram.dmMessages.service';
import { InstagramQuickReplyRepositoryService } from '@database/dynamodb/repository-services/instagram.qucikReply.service';
import { InstagramFlowstateRepositoryService } from '@database/dynamodb/repository-services/instagram.flowstate.service';
import { InstagramDmFlowAnalyticsService } from '@database/dynamodb/repository-services/instagram.dmFlowAnalytics.service';
import { InstagramMediaPaginationService } from './modules/instagram/instagram-media-pagination.service';
import { InstagramStoryPaginationService } from './modules/instagram/instagram-story-pagination.service';
import { ShopifyAuthController } from './modules/shopify/shopify-auth.controller';
import { ShopifyAuthService } from './modules/shopify/shopify-auth.service';
import { ShopifyConnectionsRepositoryService } from '@database/dynamodb/repository-services/shopify.connection.service';
import { FacebookShopifyConnectionsRepositoryService } from '@database/dynamodb/repository-services/facebook.shopify.connection.service';
import { ShopifyApiService } from './modules/utils/shopify/api.service';
import { InstagramTemplatesRepositoryService } from '@database/dynamodb/repository-services/instagram.templates.service';
import { WhatsappConnectionsRepositoryService } from '@database/dynamodb/repository-services/whatsapp.account.service';
import { WhatsappAuthService } from './modules/whatsapp/whatsapp-auth.service';
import { WhatsappTemplateRepositoryService } from '@database/dynamodb/repository-services/whatsapp.template.service';
import { WhatsappBusinessAccountRepositoryService } from '@database/dynamodb/repository-services/whatsapp.business.account.service';
import { WhatsappContactRepositoryService } from '@database/dynamodb/repository-services/whatsapp.contact.service';
import { WhatsappShopifyConnectionRepositoryService } from '@database/dynamodb/repository-services/whatsapp.shopify.connection.service';
import { WhatsappShopifyService } from './modules/whatsapp/whatsapp-shopify.service';
import { WhatsappController } from './modules/whatsapp/whatsapp.controller';
import { WhatsappAccountService } from './modules/whatsapp/whatsapp.service';
import { WhatsappBroadcastBatchRepositoryService } from '@database/dynamodb/repository-services/whatsapp.broadcast.batch.service';
import { WhatsappBroadcastRecipientRepositoryService } from '@database/dynamodb/repository-services/whatsapp.broadcast.recipient.service';
import { WhatsappBroadcastService } from './modules/whatsapp/whatsapp-broadcast.service';
import { WhatsappSheetWorkflowRepositoryService } from '@database/dynamodb/repository-services/whatsapp.sheet.workflow.service';
import { WhatsappSheetWorkflowRowRepositoryService } from '@database/dynamodb/repository-services/whatsapp.sheet.workflow.row.service';
import { WhatsappChatbotSheetRepositoryService } from '@database/dynamodb/repository-services/whatsapp.chatbot.sheet.service';
import { WhatsappMessageStatusRepositoryService } from '@database/dynamodb/repository-services/whatsapp.message.status.service';
import { WhatsappSheetWorkflowSendRepositoryService } from '@database/dynamodb/repository-services/whatsapp.sheet.workflow.send.service';
import { SheetFetcher } from './modules/whatsapp/sheet-workflows/reading/sheet-fetcher';
import { SheetReader } from './modules/whatsapp/sheet-workflows/reading/sheet-reader.service';
import { WhatsappSheetWorkflowController } from './modules/whatsapp/sheet-workflows/whatsapp-sheet-workflow.controller';
import { WhatsappSheetWorkflowService } from './modules/whatsapp/sheet-workflows/whatsapp-sheet-workflow.service';
import { WhatsappAiAgentRepositoryService } from '@database/dynamodb/repository-services/whatsapp.ai.agent.service';
import { WhatsappConversationRepositoryService } from '@database/dynamodb/repository-services/whatsapp.conversation.service';
import { WhatsappAiAgentController } from './modules/whatsapp/ai-agent/whatsapp-ai-agent.controller';
import { WhatsappAiAgentService } from './modules/whatsapp/ai-agent/whatsapp-ai-agent.service';
import { FacebookController } from './modules/facebook/facebook.controller';
import { FacebookAccountService } from './modules/facebook/facebook.service';
import { FacebookMediaPaginationService } from './modules/facebook/facebook-media-pagination.service';
import { FacebookMediaRepositoryService } from '@database/dynamodb/repository-services/facebook.media.service';
import { FacebookAccountRepositoryService } from '@database/dynamodb/repository-services/facebook.account.service';
import { InstagramAccountLinkingRepositoryService } from '@database/dynamodb/repository-services/instagram.account.linking.service';
import { FacebookAccountLinkingRepositoryService } from '@database/dynamodb/repository-services/facebook.account.linking.service';
import { InstagramCommentAnalyticsRepositoryService } from '@database/dynamodb/repository-services/instagram.commentAnalytics.service';
import { InstagramCommentAnalyticsService } from './modules/instagram/instagram-comment-analytics.service';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: envValidationSchema,
    }),
    // Add JwtModule here
    JwtModule.register({
      secret: process.env.JWT_SECRET || 'defaultSecret', // or any secret you use
      signOptions: { expiresIn: '1h' },  // JWT expiration time
    }),
  ],
  controllers: [
    AppController,
    AuthController,
    UserController,
    AccountController,
    ExchangePlatformCodeController,
    InstagramAccountController,
    FacebookController,
    WhatsappController,
    WhatsappSheetWorkflowController,
    WhatsappAiAgentController,
    AIController,
    ShopifyAuthController,
    ShipprimeWebhookController
  ],
  providers: [
    AppService,
    AuthService,
    AccountService,
    BusinessDetailsRepositoryService,
    DynamoDBService,
    EnvironmentService,
    UserService,
    ExchangePlatformCodeService,
    InstagramAccountService,
    InstagramApiService,
    InstagramUrlService,
    InstagramAccountRepositoryService,
    InstagramMediaAnalyticsRepositoryService,
    GoogleUserRepositoryService,
    GoogleApiService,
    GoogleUrlService,
    FacebookApiService,
    FacebookUrlService,
    FacebookUserRepositoryService,
    FacebookAccountService,
    FacebookMediaPaginationService,
    FacebookMediaRepositoryService,
    FacebookAccountRepositoryService,
    UserRepositoryService,
    InstagramMediaRepositoryService,
    InstagramStoryRepositoryService,
    InstagramStoryAnalyticsRepositoryService,
    AIServices,
    InstagramDMService,
    InstagramAdsService,
    InstagramFbAccessTokenService,
    InstagramAdAnalyticsRepositoryService,
    InstagramAccountLevelAnalyticsRepositoryService,
    InstagramDmMessageDetailsService,
    InstagramDmMessagesService,
    InstagramQuickReplyRepositoryService,
    InstagramFlowstateRepositoryService,
    InstagramDmFlowAnalyticsService,
    InstagramMediaPaginationService,
    InstagramNodeFlowAnalyticsService,
    InstagramStoryPaginationService,
    ShopifyAuthService,
    ShopifyConnectionsRepositoryService,
    FacebookShopifyConnectionsRepositoryService,
    ShopifyApiService,
    InstagramTemplatesRepositoryService,
    WhatsappConnectionsRepositoryService,
    WhatsappAuthService,
    WhatsappTemplateRepositoryService,
    WhatsappBusinessAccountRepositoryService,
    WhatsappContactRepositoryService,
    WhatsappShopifyConnectionRepositoryService,
    WhatsappShopifyService,
    WhatsappAccountService,
    WhatsappBroadcastBatchRepositoryService,
    WhatsappBroadcastRecipientRepositoryService,
    WhatsappBroadcastService,
    WhatsappSheetWorkflowRepositoryService,
    WhatsappSheetWorkflowRowRepositoryService,
    WhatsappSheetWorkflowSendRepositoryService,
    WhatsappMessageStatusRepositoryService,
    WhatsappChatbotSheetRepositoryService,
    SheetFetcher,
    SheetReader,
    WhatsappSheetWorkflowService,
    WhatsappAiAgentRepositoryService,
    WhatsappConversationRepositoryService,
    WhatsappAiAgentService,
    InstagramAccountLinkingRepositoryService,
    FacebookAccountLinkingRepositoryService,
    InstagramCommentAnalyticsRepositoryService,
    InstagramCommentAnalyticsService,
    InstagramDmAgentsRepositoryService,
    InstagramDmAssignmentService,
  ],
  exports: [DynamoDBService],
})
export class AppModule {}
