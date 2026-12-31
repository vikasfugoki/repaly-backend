import { describe, expect, it } from '@jest/globals';
import { parseOrders, shownOrders } from './agent-orders';

const API = {
  source: {
    type: 'api',
    url: 'https://shop.in/api/orders',
    method: 'get',
    params: [
      { name: 'order_id', value: '{order}', in: 'query' },
      { name: 'x-api-key', value: 'KEY-1', in: 'header', secret: true },
    ],
  },
};

describe('parseOrders', () => {
  it('takes each kind of source', () => {
    expect(parseOrders({ source: { type: 'none' } })).toEqual({
      source: { type: 'none' },
    });
    expect(parseOrders({})).toEqual({ source: { type: 'none' } });
    expect(parseOrders({ source: { type: 'shipprime' } })).toEqual({
      source: { type: 'shipprime' },
    });
    expect(
      parseOrders({
        source: { type: 'upload', columns: { number: 'Order ID' } },
      }),
    ).toEqual({
      source: { type: 'upload', columns: { number: 'Order ID' } },
    });
    expect(
      parseOrders({
        source: { type: 'url', url: 'https://shop.in/orders.csv' },
      }),
    ).toEqual({
      source: {
        type: 'url',
        url: 'https://shop.in/orders.csv',
        refresh_minutes: 30,
      },
    });
    expect(parseOrders(API)).toEqual({
      source: {
        type: 'api',
        url: 'https://shop.in/api/orders',
        method: 'GET',
        params: [
          { name: 'order_id', value: '{order}', in: 'query', secret: false },
          { name: 'x-api-key', value: 'KEY-1', in: 'header', secret: true },
        ],
      },
    });
  });

  it('refuses what the agent could not use', () => {
    const bad = (source: object) => () => parseOrders({ source });
    expect(bad({ type: 'shopify' })).toThrow(
      'none, upload, url, api or shipprime',
    );
    expect(bad({ type: 'shipprime', url: 'https://x.in' })).toThrow(
      'unknown settings: url',
    );
    expect(bad({ type: 'url', url: 'http://shop.in/o.csv' })).toThrow(
      'https://',
    );
    expect(
      bad({ type: 'url', url: 'https://shop.in/o.csv', refresh_minutes: 2 }),
    ).toThrow('5 to 1440');
    expect(bad({ type: 'upload', columns: { amount: 'Total' } })).toThrow(
      'not an order field',
    );
    expect(
      bad({
        type: 'api',
        url: 'https://shop.in/api',
        params: [{ name: 'k', value: 'v' }],
      }),
    ).toThrow('{order} or {phone}');
    expect(
      bad({
        type: 'api',
        url: 'https://shop.in/{order}',
        params: [{ name: 'a', value: 'x', in: 'body' }],
      }),
    ).toThrow('no body');
    expect(
      bad({
        type: 'api',
        url: 'https://shop.in/{order}',
        params: [{ name: 'bad name', value: 'x' }],
      }),
    ).toThrow('needs a name');
    expect(
      bad({
        type: 'api',
        url: 'https://shop.in/{order}',
        params: [
          { name: 'a', value: '1' },
          { name: 'A', value: '2' },
        ],
      }),
    ).toThrow('twice');
    expect(
      bad({
        type: 'api',
        url: 'https://shop.in/{order}',
        params: [{ name: 'k', value: 'a\nb' }],
      }),
    ).toThrow('one line');
    expect(() => parseOrders({ source: { type: 'none' }, extra: 1 })).toThrow(
      'unknown settings',
    );
  });

  it('keeps a saved secret when the page sends none, and never shows it', () => {
    const saved = parseOrders(API);
    const shown = shownOrders(saved);
    expect(JSON.stringify(shown)).not.toContain('KEY-1');
    expect((shown.source.params as any[])[1]).toEqual({
      name: 'x-api-key',
      value: '',
      in: 'header',
      secret: true,
      has_value: true,
    });
    // The page sends back what it was shown: the saved key stays.
    const again = parseOrders(shown, saved);
    expect((again.source as any).params[1].value).toBe('KEY-1');
    // A new key replaces it; a secret with no value at all is refused.
    const changed = parseOrders(
      {
        source: {
          ...API.source,
          params: [
            API.source.params[0],
            { ...API.source.params[1], value: 'KEY-2' },
          ],
        },
      },
      saved,
    );
    expect((changed.source as any).params[1].value).toBe('KEY-2');
    expect(() => parseOrders(shown)).toThrow('needs its value');
  });

  it('shows nothing saved as none', () => {
    expect(shownOrders(undefined)).toEqual({ source: { type: 'none' } });
  });
});
