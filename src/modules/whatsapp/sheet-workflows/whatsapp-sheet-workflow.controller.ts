import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { WhatsappOwnershipGuard } from '../../auth/whatsapp-ownership.guard';
import { WhatsappResourceType } from '../../auth/whatsapp-resource-type.decorator';
import { toWhatsappHttpException } from '../whatsapp-http-error';
import {
  WhatsappSheetWorkflowService,
  WorkflowInput,
} from './whatsapp-sheet-workflow.service';

/**
 * A WhatsApp number follows a spreadsheet by its public link: it sends a
 * template when something happens to a row, and its AI chatbot can answer from
 * the sheet. `:accountId` is the WhatsApp phone_number_id, as in
 * `WhatsappController`.
 */
@ApiTags('WhatsApp Sheet Workflows')
@Controller('whatsapp')
@UseGuards(WhatsappOwnershipGuard)
export class WhatsappSheetWorkflowController {
  constructor(private readonly workflowService: WhatsappSheetWorkflowService) {}

  /** Reads a link and returns its columns and first rows. Nothing is saved. */
  @WhatsappResourceType('account')
  @Post(':accountId/sheet-workflows/preview')
  async preview(@Body() body: { url: string }) {
    try {
      return await this.workflowService.preview(body);
    } catch (error) {
      throw toWhatsappHttpException(error, 'Failed to read the sheet');
    }
  }

  @WhatsappResourceType('account')
  @Post(':accountId/sheet-workflows')
  async create(
    @Param('accountId') accountId: string,
    @Body() body: WorkflowInput,
  ) {
    try {
      return await this.workflowService.create(accountId, body);
    } catch (error) {
      throw toWhatsappHttpException(
        error,
        'Failed to create the sheet workflow',
      );
    }
  }

  @WhatsappResourceType('account')
  @Get(':accountId/sheet-workflows')
  async list(@Param('accountId') accountId: string) {
    try {
      return await this.workflowService.list(accountId);
    } catch (error) {
      throw toWhatsappHttpException(error, 'Failed to get the sheet workflows');
    }
  }

  @WhatsappResourceType('account')
  @Get(':accountId/sheet-workflows/:workflowId')
  async get(
    @Param('accountId') accountId: string,
    @Param('workflowId') workflowId: string,
  ) {
    try {
      return await this.workflowService.get(accountId, workflowId);
    } catch (error) {
      throw toWhatsappHttpException(error, 'Failed to get the sheet workflow');
    }
  }

  /** Changes what is sent: rules, columns, pace, paused. The link cannot change, nor a key column that is set. */
  @WhatsappResourceType('account')
  @Put(':accountId/sheet-workflows/:workflowId')
  async update(
    @Param('accountId') accountId: string,
    @Param('workflowId') workflowId: string,
    @Body() body: WorkflowInput,
  ) {
    try {
      return await this.workflowService.update(accountId, workflowId, body);
    } catch (error) {
      throw toWhatsappHttpException(
        error,
        'Failed to update the sheet workflow',
      );
    }
  }

  /** Reads the sheet now instead of waiting for its turn. */
  @WhatsappResourceType('account')
  @Post(':accountId/sheet-workflows/:workflowId/check')
  async check(
    @Param('accountId') accountId: string,
    @Param('workflowId') workflowId: string,
  ) {
    try {
      return await this.workflowService.checkNow(accountId, workflowId);
    } catch (error) {
      throw toWhatsappHttpException(error, 'Failed to check the sheet');
    }
  }

  /** Remembers the sheet as it is now and sends nothing, for after a bulk edit. */
  @WhatsappResourceType('account')
  @Post(':accountId/sheet-workflows/:workflowId/skip-changes')
  async skipChanges(
    @Param('accountId') accountId: string,
    @Param('workflowId') workflowId: string,
  ) {
    try {
      return await this.workflowService.skipChanges(accountId, workflowId);
    } catch (error) {
      throw toWhatsappHttpException(
        error,
        'Failed to skip the changes of the sheet',
      );
    }
  }

  /** What a row would be sent, without sending it. */
  @WhatsappResourceType('account')
  @Post(':accountId/sheet-workflows/:workflowId/test')
  async test(
    @Param('accountId') accountId: string,
    @Param('workflowId') workflowId: string,
    @Body()
    body: { row?: Record<string, string>; rowKey?: string; ruleId?: string },
  ) {
    try {
      return await this.workflowService.test(accountId, workflowId, body);
    } catch (error) {
      throw toWhatsappHttpException(error, 'Failed to test the sheet workflow');
    }
  }

  /** What the AI chatbot has of the sheet, for one customer (`phone`) or for everyone. */
  @WhatsappResourceType('account')
  @Get(':accountId/sheet-workflows/:workflowId/chatbot')
  async chatbotView(
    @Param('accountId') accountId: string,
    @Param('workflowId') workflowId: string,
    @Query() query: { phone?: string },
  ) {
    try {
      return await this.workflowService.chatbotView(
        accountId,
        workflowId,
        query,
      );
    } catch (error) {
      throw toWhatsappHttpException(
        error,
        'Failed to get what the chatbot has of the sheet',
      );
    }
  }

  /** The messages it made, the newest first. */
  @WhatsappResourceType('account')
  @Get(':accountId/sheet-workflows/:workflowId/sends')
  async sends(
    @Param('accountId') accountId: string,
    @Param('workflowId') workflowId: string,
    @Query() query: { limit?: string; cursor?: string },
  ) {
    try {
      return await this.workflowService.sends(accountId, workflowId, query);
    } catch (error) {
      throw toWhatsappHttpException(error, 'Failed to get the sent messages');
    }
  }

  @WhatsappResourceType('account')
  @Delete(':accountId/sheet-workflows/:workflowId')
  async remove(
    @Param('accountId') accountId: string,
    @Param('workflowId') workflowId: string,
  ) {
    try {
      return await this.workflowService.remove(accountId, workflowId);
    } catch (error) {
      throw toWhatsappHttpException(
        error,
        'Failed to delete the sheet workflow',
      );
    }
  }
}
