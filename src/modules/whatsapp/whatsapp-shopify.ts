import { createHmac, timingSafeEqual } from 'crypto';
import * as jwt from 'jsonwebtoken';

// Instagram sends its account id (digits only) as `state`, so this prefix is
// enough to tell the two connects apart on the shared `/shopify/callback`.
const STATE_PREFIX = 'wa.';
const STATE_EXPIRES_IN = '10m';

export function createWhatsappState(accountId: string, secret: string): string {
  return STATE_PREFIX + jwt.sign({ accountId }, secret, { expiresIn: STATE_EXPIRES_IN });
}

/** Only tells which connect a callback belongs to. `readWhatsappState` checks that it is genuine. */
export function isWhatsappState(state: unknown): state is string {
  return typeof state === 'string' && state.startsWith(STATE_PREFIX);
}

/** The WhatsApp account id inside `state`, or null if it was changed or has expired. */
export function readWhatsappState(state: unknown, secret: string): string | null {
  if (!isWhatsappState(state)) return null;
  try {
    const payload = jwt.verify(state.slice(STATE_PREFIX.length), secret, {
      algorithms: ['HS256'],
    });
    const accountId = typeof payload === 'object' ? payload.accountId : null;
    return typeof accountId === 'string' && accountId ? accountId : null;
  } catch {
    return null;
  }
}

/**
 * Checks that a callback really came from Shopify: `hmac` must be the signature
 * of all the other query parameters, sorted by name.
 */
export function isSignedByShopify(query: Record<string, unknown>, secret: string): boolean {
  if (typeof query.hmac !== 'string') return false;

  const params = new URLSearchParams();
  for (const key of Object.keys(query).sort()) {
    if (key === 'hmac' || key === 'signature') continue;
    const value = query[key];
    if (typeof value !== 'string') return false;
    params.append(key, value);
  }

  const expected = Buffer.from(
    createHmac('sha256', secret).update(params.toString()).digest('hex'),
  );
  const received = Buffer.from(query.hmac);
  return expected.length === received.length && timingSafeEqual(expected, received);
}
