import { describe, expect, it } from '@jest/globals';
import {
  captureLine,
  maskNumbers,
  safeHeaders,
  shortHash,
} from './shipprime-capture';

describe('ShipPrime capture', () => {
  it('hides secret-looking headers and sp_ values', () => {
    const h = safeHeaders({
      'x-webhook-secret': 'abc',
      'x-other': 'sp_123',
      'content-type': 'application/json',
    });
    expect(h['x-webhook-secret']).toBe(
      `<hidden len=3 sha=${shortHash('abc')}>`,
    );
    expect(h['x-other']).toContain('<hidden');
    expect(h['content-type']).toBe('application/json');
  });

  it('masks long numbers to the last 4 digits', () => {
    expect(maskNumbers('phone 916388769332 order 123')).toBe(
      'phone …9332 order 123',
    );
  });

  it('never puts the secret in the line', () => {
    const line = captureLine(
      'vikas_silks',
      { authorization: 'Bearer sp_secret' },
      '{"a":1}',
      {},
    );
    expect(line).not.toContain('sp_secret');
    expect((JSON.parse(line) as { body: string }).body).toBe('{"a":1}');
  });

  it('leaves out the API Gateway copy of the request', () => {
    const h = safeHeaders({
      'x-apigateway-event': '%7B%22X-Secret%22%3A%22sp_abc%22%7D',
      'x-apigateway-context': '{}',
      accept: '*/*',
    });
    expect(Object.keys(h)).toEqual(['accept']);
  });
});
