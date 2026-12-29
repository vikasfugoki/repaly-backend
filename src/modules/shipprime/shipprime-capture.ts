import { createHash } from 'crypto';

// Headers that may carry the webhook secret, a signature or an auth value:
// never logged in clear, only as a short hash (to tell which one holds the token).
const SECRET_HEADER = /secret|token|signature|sign|auth|key|hmac|cookie/i;

export const shortHash = (value: string): string =>
  createHash('sha256').update(value).digest('hex').slice(0, 12);

/** Long digit runs (phone numbers, AWBs) kept to their last 4 digits. */
export const maskNumbers = (text: string): string =>
  text.replace(/\d{10,}/g, (d) => `…${d.slice(-4)}`);

export const safeHeaders = (
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(headers)) {
    // Added by API Gateway: a full copy of the request, secret included.
    if (name.toLowerCase().startsWith('x-apigateway')) continue;
    const value = Array.isArray(raw) ? raw.join(', ') : (raw ?? '');
    out[name] =
      SECRET_HEADER.test(name) || value.startsWith('sp_')
        ? `<hidden len=${value.length} sha=${shortHash(value)}>`
        : maskNumbers(value);
  }
  return out;
};

export const WEBHOOK_NAME = /^[a-z0-9_-]{1,64}$/i;

/** One log line describing a webhook call, safe to keep in CloudWatch. */
export const captureLine = (
  name: string,
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
  query: Record<string, unknown>,
) =>
  JSON.stringify({
    shipprime_capture: name,
    headers: safeHeaders(headers),
    query_keys: Object.keys(query ?? {}),
    body_len: rawBody.length,
    body_sha: shortHash(rawBody),
    body: maskNumbers(rawBody).slice(0, 8000),
  });
