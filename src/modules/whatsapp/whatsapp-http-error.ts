import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Maps the WhatsApp services' tagged errors onto HTTP statuses, so the frontend
 * gets a usable message instead of a blanket 500. Meta's own error message is
 * passed through: it is what tells the user why something was refused.
 */
export function toWhatsappHttpException(
  error: unknown,
  fallback: string,
): HttpException {
  if (error instanceof HttpException) return error;

  const code = (error as any)?.code;
  const message = (error as Error)?.message ?? fallback;

  if (code === 'WHATSAPP_NOT_CONNECTED') {
    return new HttpException(
      'WhatsApp is not connected',
      HttpStatus.BAD_REQUEST,
    );
  }
  if (code === 'BAD_REQUEST') {
    return new HttpException(message, HttpStatus.BAD_REQUEST);
  }
  if (code === 'META_API_ERROR') {
    return new HttpException(
      { message, details: (error as any)?.details ?? null },
      HttpStatus.BAD_GATEWAY,
    );
  }

  console.error(`${fallback}:`, error);
  return new HttpException(fallback, HttpStatus.INTERNAL_SERVER_ERROR);
}
