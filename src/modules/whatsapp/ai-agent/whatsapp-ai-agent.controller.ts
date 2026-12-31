import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags } from '@nestjs/swagger';
import { WhatsappOwnershipGuard } from '../../auth/whatsapp-ownership.guard';
import { WhatsappResourceType } from '../../auth/whatsapp-resource-type.decorator';
import { toWhatsappHttpException } from '../whatsapp-http-error';
import {
  type UploadedProductFile,
  WhatsappAiAgentService,
} from './whatsapp-ai-agent.service';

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
    @Body()
    body: { agent?: unknown; enabled?: unknown; confirm_everyone?: unknown },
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
    @Body()
    body: {
      messages?: unknown;
      agent?: unknown;
      customer_phone?: unknown;
      mode?: unknown;
      orders?: unknown;
    },
  ) {
    return this.answer(
      this.agentService.test(accountId, body),
      'Failed to test the AI agent',
    );
  }

  @WhatsappResourceType('account')
  @Put('catalog')
  saveCatalog(
    @Param('accountId') accountId: string,
    @Body() body: { catalog?: unknown },
  ) {
    return this.answer(
      this.agentService.saveCatalog(accountId, body),
      'Failed to save the product source',
    );
  }

  @WhatsappResourceType('account')
  @Post('catalog/status')
  @HttpCode(200)
  catalogStatus(
    @Param('accountId') accountId: string,
    @Body() body: { catalog?: unknown },
  ) {
    return this.answer(
      this.agentService.catalogStatus(accountId, body ?? {}),
      'Failed to check the product source',
    );
  }

  @WhatsappResourceType('account')
  @Post('catalog/try')
  @HttpCode(200)
  tryCatalog(
    @Param('accountId') accountId: string,
    @Body()
    body: {
      code?: unknown;
      words?: unknown;
      price_min?: unknown;
      price_max?: unknown;
      catalog?: unknown;
    },
  ) {
    return this.answer(
      this.agentService.tryCatalog(accountId, body),
      'Failed to look up products',
    );
  }

  @WhatsappResourceType('account')
  @Post('catalog/upload')
  @HttpCode(200)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 10 * 1024 * 1024, files: 1 },
    }),
  )
  uploadProducts(
    @Param('accountId') accountId: string,
    @UploadedFile() file: UploadedProductFile | undefined,
    @Body() body: { columns?: unknown; currency?: unknown },
  ) {
    return this.answer(
      this.agentService.uploadProducts(accountId, file, body ?? {}),
      'Failed to read the product file',
    );
  }

  @WhatsappResourceType('account')
  @Post('catalog/import')
  @HttpCode(200)
  importProducts(
    @Param('accountId') accountId: string,
    @Body()
    body: {
      upload_id?: unknown;
      columns?: unknown;
      currency?: unknown;
      file_name?: unknown;
      use_it?: unknown;
    },
  ) {
    return this.answer(
      this.agentService.importProducts(accountId, body),
      'Failed to import the product file',
    );
  }

  @WhatsappResourceType('account')
  @Put('orders')
  saveOrders(
    @Param('accountId') accountId: string,
    @Body() body: { orders?: unknown },
  ) {
    return this.answer(
      this.agentService.saveOrders(accountId, body ?? {}),
      'Failed to save the order source',
    );
  }

  @WhatsappResourceType('account')
  @Post('orders/status')
  @HttpCode(200)
  ordersStatus(
    @Param('accountId') accountId: string,
    @Body() body: { orders?: unknown },
  ) {
    return this.answer(
      this.agentService.ordersStatus(accountId, body ?? {}),
      'Failed to check the order source',
    );
  }

  @WhatsappResourceType('account')
  @Post('orders/try')
  @HttpCode(200)
  tryOrders(
    @Param('accountId') accountId: string,
    @Body()
    body: {
      number?: unknown;
      phone?: unknown;
      awb?: unknown;
      orders?: unknown;
    },
  ) {
    return this.answer(
      this.agentService.tryOrders(accountId, body ?? {}),
      'Failed to look up the order',
    );
  }

  @WhatsappResourceType('account')
  @Post('orders/upload')
  @HttpCode(200)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 10 * 1024 * 1024, files: 1 },
    }),
  )
  uploadOrders(
    @Param('accountId') accountId: string,
    @UploadedFile() file: UploadedProductFile | undefined,
    @Body() body: { columns?: unknown },
  ) {
    return this.answer(
      this.agentService.uploadOrders(accountId, file, body ?? {}),
      'Failed to read the order file',
    );
  }

  @WhatsappResourceType('account')
  @Post('orders/import')
  @HttpCode(200)
  importOrders(
    @Param('accountId') accountId: string,
    @Body()
    body: {
      upload_id?: unknown;
      columns?: unknown;
      file_name?: unknown;
      use_it?: unknown;
    },
  ) {
    return this.answer(
      this.agentService.importOrders(accountId, body),
      'Failed to import the order file',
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
  @Get('chats/:customerPhone/turns')
  listTurns(
    @Param('accountId') accountId: string,
    @Param('customerPhone') customerPhone: string,
    @Query() query: { limit?: unknown; before?: unknown },
  ) {
    return this.answer(
      this.agentService.listTurns(accountId, customerPhone, query),
      'Failed to get why the AI answered',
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

  @WhatsappResourceType('account')
  @Post('chats/:customerPhone/take-over')
  @HttpCode(200)
  takeOver(
    @Param('accountId') accountId: string,
    @Param('customerPhone') customerPhone: string,
    @Req() req: any,
  ) {
    return this.answer(
      this.agentService.takeOver(accountId, customerPhone, req.user?.id),
      'Failed to take the chat from the AI',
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
