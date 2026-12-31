import { BadRequestException } from '@nestjs/common';

/**
 * Where the agent looks up order status (the Agent page's Orders tab), saved on
 * the agent row as `orders`. whatsapp_agent reads it: see orders/ there.
 *
 *   { source: { type: 'none' } }                                     off
 *   { source: { type: 'upload', columns? } }                         an uploaded CSV / Excel file
 *   { source: { type: 'url', url, refresh_minutes, columns? } }      a sheet link (CSV / Excel)
 *   { source: { type: 'api', url, method, params: [{ name, value, in, secret }] } }
 *       the business's own API. {order} = the order number the customer gave,
 *       {phone} = their WhatsApp number. A secret value (an API key) is never sent
 *       back to the page: it shows `has_value` and keeps the saved value when the
 *       page sends none.
 *   { source: { type: 'shipprime' } }
 *       ShipPrime's webhook (the shipprime_webhook Lambda) keeps each shipment in
 *       the shipprime_orders table; the agent looks it up there by order number,
 *       the customer's number or AWB. Nothing to set here.
 */

/** The order fields a file's columns can be picked for. */
export const ORDER_FIELDS = [
  'number',
  'status',
  'phone',
  'ordered_on',
  'dispatched_on',
  'courier',
  'tracking_number',
  'tracking_url',
  'expected_on',
  'items',
  'updated_on',
] as const;
export type OrderField = (typeof ORDER_FIELDS)[number];

export const ORDER_SOURCES = [
  'none',
  'upload',
  'url',
  'api',
  'shipprime',
] as const;
export const PARAM_PLACES = ['query', 'header', 'body'] as const;
const MAX_PARAMS = 15;

export interface OrderParam {
  name: string;
  value: string;
  in: (typeof PARAM_PLACES)[number];
  secret: boolean;
}

export interface OrdersSetting {
  source:
    | { type: 'none' }
    | { type: 'upload'; columns?: Partial<Record<OrderField, string>> }
    | {
        type: 'url';
        url: string;
        refresh_minutes: number;
        columns?: Partial<Record<OrderField, string>>;
      }
    | {
        type: 'api';
        url: string;
        method: 'GET' | 'POST';
        params: OrderParam[];
      }
    | { type: 'shipprime' };
}

/** A parameter as the page sees it: a secret's value is left out. */
export type ShownParam = Omit<OrderParam, 'value'> & {
  value: string;
  has_value?: boolean;
};

type Input = Record<string, unknown>;

const bad = (message: string) => new BadRequestException(message);

function objectOf(value: unknown, label: string): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw bad(`${label} must be an object.`);
  }
  return value as Input;
}

function onlyKeys(value: Input, allowed: string[], label: string) {
  const unknown = Object.keys(value).filter((k) => !allowed.includes(k));
  if (unknown.length) {
    throw bad(`${label} has unknown settings: ${unknown.join(', ')}.`);
  }
}

function httpsUrl(value: unknown, label: string): string {
  const url = typeof value === 'string' ? value.trim() : '';
  if (!/^https:\/\/[^\s]{4,500}$/.test(url)) {
    throw bad(`${label} must start with https://.`);
  }
  return url;
}

function columnsOf(
  value: unknown,
): Partial<Record<OrderField, string>> | undefined {
  if (value === undefined || value === null) return undefined;
  const given = objectOf(value, 'columns');
  const out: Partial<Record<OrderField, string>> = {};
  for (const [field, column] of Object.entries(given)) {
    if (!(ORDER_FIELDS as readonly string[]).includes(field)) {
      throw bad(`${field} is not an order field (${ORDER_FIELDS.join(', ')}).`);
    }
    if (typeof column !== 'string' || !column.trim() || column.length > 100) {
      throw bad(`The column for ${field} needs a name.`);
    }
    out[field as OrderField] = column;
  }
  return out;
}

/** The saved value of each secret parameter, by name. */
function savedSecrets(saved: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const source = (saved as { source?: { type?: string; params?: unknown } })
    ?.source;
  if (source?.type !== 'api' || !Array.isArray(source.params)) return out;
  for (const p of source.params as Partial<OrderParam>[]) {
    if (
      p?.secret &&
      typeof p.name === 'string' &&
      typeof p.value === 'string'
    ) {
      out.set(p.name, p.value);
    }
  }
  return out;
}

function paramsOf(value: unknown, saved: unknown): OrderParam[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw bad('params must be a list.');
  if (value.length > MAX_PARAMS) {
    throw bad(`An API can have at most ${MAX_PARAMS} parameters.`);
  }
  const secrets = savedSecrets(saved);
  const names = new Set<string>();
  return value.map((raw, i) => {
    const p = objectOf(raw, `Parameter ${i + 1}`);
    onlyKeys(
      p,
      ['name', 'value', 'in', 'secret', 'has_value'],
      `Parameter ${i + 1}`,
    );
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (!/^[A-Za-z0-9_.\-[\]]{1,60}$/.test(name)) {
      throw bad(
        `Parameter ${i + 1} needs a name of letters, digits, - or _ (at most 60).`,
      );
    }
    const place = (p.in ?? 'query') as OrderParam['in'];
    if (!PARAM_PLACES.includes(place)) {
      throw bad(`Parameter ${name}: "in" must be query, header or body.`);
    }
    const key = `${place}:${name.toLowerCase()}`;
    if (names.has(key)) throw bad(`Parameter ${name} is there twice.`);
    names.add(key);
    const secret = p.secret === true;
    let v = typeof p.value === 'string' ? p.value : '';
    // The page never gets a secret back: no value sent = keep the saved one.
    if (secret && !v && secrets.has(name)) v = secrets.get(name) as string;
    if (v.length > 500 || /[\r\n]/.test(v)) {
      throw bad(
        `Parameter ${name}: the value must be one line, at most 500 characters.`,
      );
    }
    if (secret && !v) throw bad(`Parameter ${name} needs its value.`);
    return { name, value: v, in: place, secret };
  });
}

/**
 * Checks the Orders tab's setting. `saved` = the setting saved now, for the secret
 * values the page does not send back. Throws a message for the user.
 */
export function parseOrders(value: unknown, saved?: unknown): OrdersSetting {
  const setting = objectOf(value, 'orders');
  onlyKeys(setting, ['source'], 'orders');
  const src = objectOf(setting.source ?? { type: 'none' }, 'orders.source');
  const type = src.type as OrdersSetting['source']['type'];
  if (!ORDER_SOURCES.includes(type)) {
    throw bad(
      'orders.source.type must be none, upload, url, api or shipprime.',
    );
  }
  if (type === 'none' || type === 'shipprime') {
    onlyKeys(src, ['type'], 'orders.source');
    return { source: { type } };
  }
  if (type === 'upload') {
    onlyKeys(src, ['type', 'columns'], 'orders.source');
    const columns = columnsOf(src.columns);
    return { source: { type, ...(columns && { columns }) } };
  }
  if (type === 'url') {
    onlyKeys(
      src,
      ['type', 'url', 'refresh_minutes', 'columns'],
      'orders.source',
    );
    const refresh = Number(src.refresh_minutes ?? 30);
    if (!Number.isInteger(refresh) || refresh < 5 || refresh > 1440) {
      throw bad('refresh_minutes must be a whole number from 5 to 1440.');
    }
    const columns = columnsOf(src.columns);
    return {
      source: {
        type,
        url: httpsUrl(src.url, 'The order sheet link'),
        refresh_minutes: refresh,
        ...(columns && { columns }),
      },
    };
  }
  onlyKeys(src, ['type', 'url', 'method', 'params'], 'orders.source');
  const method = (
    typeof src.method === 'string' ? src.method : 'GET'
  ).toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    throw bad('method must be GET or POST.');
  }
  const url = httpsUrl(src.url, 'The API address');
  const params = paramsOf(src.params, saved);
  const used = url + params.map((p) => p.value).join(' ');
  if (!used.includes('{order}') && !used.includes('{phone}')) {
    throw bad(
      'Put {order} or {phone} in the address or a parameter, so each customer’s order is asked.',
    );
  }
  if (method === 'GET' && params.some((p) => p.in === 'body')) {
    throw bad(
      'A GET request has no body: send those parameters as query or header.',
    );
  }
  return { source: { type, url, method, params } };
}

/** The saved setting as the page sees it: secret values left out. */
export function shownOrders(saved: unknown): {
  source: Record<string, unknown>;
} {
  const source = (saved as { source?: Record<string, unknown> } | undefined)
    ?.source;
  if (!source || typeof source !== 'object')
    return { source: { type: 'none' } };
  if (source.type !== 'api' || !Array.isArray(source.params)) {
    return { source: { ...source } };
  }
  return {
    source: {
      ...source,
      params: (source.params as OrderParam[]).map(
        (p): ShownParam =>
          p.secret
            ? { ...p, value: '', has_value: Boolean(p.value) }
            : { ...p },
      ),
    },
  };
}
