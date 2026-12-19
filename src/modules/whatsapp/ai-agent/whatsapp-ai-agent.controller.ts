import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { WhatsappOwnershipGuard } from '../../auth/whatsapp-ownership.guard';
import { WhatsappResourceType } from '../../auth/whatsapp-resource-type.decorator';
import { toWhatsappHttpException } from '../whatsapp-http-error';
import { WhatsappAiAgentService } from './whatsapp-ai-agent.service';

/** The AI agent of a WhatsApp number. `:accountId` is its phone_number_id. */
@ApiTags('WhatsApp AI agent')
@Controller('whatsapp/:accountId/ai-agent')
@UseGuards(WhatsappOwnershipGuard)
export class WhatsappAiAgentController {
  constructor(private readonly agentService: WhatsappAiAgentService) {}

  @WhatsappResourceType('account')
  @Get()
  get(@Param('accountId') accountId: string) {
    return this.answer(
      this.agentService.get(accountId),
      'Failed to get the AI agent',
    );
  }

  @WhatsappResourceType('account')
  @Put()
  save(
    @Param('accountId') accountId: string,
    @Body() body: { agent?: unknown; enabled?: unknown },
  ) {
    return this.answer(
      this.agentService.save(accountId, body),
      'Failed to save the AI agent',
    );
  }

  @WhatsappResourceType('account')
  @Post('articles')
  addArticle(@Param('accountId') accountId: string, @Body() body: unknown) {
    return this.answer(
      this.agentService.saveArticle(accountId, body),
      'Failed to save the article',
    );
  }

  @WhatsappResourceType('account')
  @Get('articles/:articleId')
  getArticle(
    @Param('accountId') accountId: string,
    @Param('articleId') articleId: string,
  ) {
    return this.answer(
      this.agentService.getArticle(accountId, articleId),
      'Failed to get the article',
    );
  }

  @WhatsappResourceType('account')
  @Put('articles/:articleId')
  saveArticle(
    @Param('accountId') accountId: string,
    @Param('articleId') articleId: string,
    @Body() body: unknown,
  ) {
    return this.answer(
      this.agentService.saveArticle(accountId, body, articleId),
      'Failed to save the article',
    );
  }

  @WhatsappResourceType('account')
  @Delete('articles/:articleId')
  deleteArticle(
    @Param('accountId') accountId: string,
    @Param('articleId') articleId: string,
  ) {
    return this.answer(
      this.agentService.deleteArticle(accountId, articleId),
      'Failed to delete the article',
    );
  }

  @WhatsappResourceType('account')
  @Post('test')
  @HttpCode(200)
  test(
    @Param('accountId') accountId: string,
    @Body() body: { messages?: unknown; agent?: unknown },
  ) {
    return this.answer(
      this.agentService.test(accountId, body),
      'Failed to test the AI agent',
    );
  }

  @WhatsappResourceType('account')
  @Get('chats')
  listChats(@Param('accountId') accountId: string) {
    return this.answer(
      this.agentService.listChats(accountId),
      'Failed to get the chats',
    );
  }

  @WhatsappResourceType('account')
  @Post('chats/:customerPhone/resume')
  @HttpCode(200)
  resume(
    @Param('accountId') accountId: string,
    @Param('customerPhone') customerPhone: string,
  ) {
    return this.answer(
      this.agentService.resume(accountId, customerPhone),
      'Failed to give the chat back to the AI',
    );
  }

  private async answer<T>(result: Promise<T>, fallback: string): Promise<T> {
    try {
      return await result;
    } catch (error) {
      throw toWhatsappHttpException(error, fallback);
    }
  }
}
