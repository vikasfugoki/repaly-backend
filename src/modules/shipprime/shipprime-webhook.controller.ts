import {
  Controller,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { Public } from '../auth/public.decorator';
import { captureLine, WEBHOOK_NAME } from './shipprime-capture';

type WebhookRequest = {
  rawBody?: Buffer;
  body?: Record<string, unknown>;
  headers?: Record<string, string | string[] | undefined>;
  query?: Record<string, unknown>;
};

/**
 * ShipPrime order-status webhook. For now it only records what ShipPrime
 * sends (secret headers hidden, long numbers masked) so the real receiver can
 * be built on the exact format. It stores nothing and changes nothing.
 */
@Controller('whatsapp/shipprime')
export class ShipprimeWebhookController {
  @Post('webhook/:name')
  @Public()
  @HttpCode(200)
  receive(@Param('name') name: string, @Req() req: WebhookRequest) {
    if (!WEBHOOK_NAME.test(name)) {
      throw new HttpException('Not found', HttpStatus.NOT_FOUND);
    }
    const raw =
      req.rawBody?.toString('utf8') ??
      (req.body && Object.keys(req.body).length
        ? JSON.stringify(req.body)
        : '');
    console.log(captureLine(name, req.headers ?? {}, raw, req.query ?? {}));
    return { ok: true };
  }
}
