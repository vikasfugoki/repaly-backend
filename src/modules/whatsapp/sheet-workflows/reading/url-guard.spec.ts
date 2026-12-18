import { describe, expect, it, jest } from '@jest/globals';
import { SheetReadError } from './sheet-read.error';
import { checkUrl, isPrivateAddress, type ResolveHost } from './url-guard';

describe('isPrivateAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.9',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    'not-an-address',
  ])('refuses %s', (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each(['142.250.72.14', '8.8.8.8', '2607:f8b0:4005:80a::200e'])(
    'lets the public address %s through',
    (address) => {
      expect(isPrivateAddress(address)).toBe(false);
    },
  );
});

describe('checkUrl', () => {
  const publicHost = () =>
    Promise.resolve([{ address: '142.250.72.14', family: 4 as const }]);

  it('answers the addresses the host resolves to, to connect only to those', async () => {
    await expect(
      checkUrl('https://docs.google.com/x', publicHost),
    ).resolves.toMatchObject({
      url: new URL('https://docs.google.com/x'),
      addresses: [{ address: '142.250.72.14', family: 4 }],
    });
  });

  it('refuses a host that resolves to our own network, even next to a public address', async () => {
    const resolve = () =>
      Promise.resolve([
        { address: '142.250.72.14', family: 4 as const },
        { address: '10.0.0.5', family: 4 as const },
      ]);

    await expect(
      checkUrl('https://sheets.evil.example/x', resolve),
    ).rejects.toThrow(
      new SheetReadError(
        'sheets.evil.example is a private address, which cannot be read',
      ),
    );
  });

  it.each([
    'https://127.0.0.1/x',
    'https://[::1]/x',
    'https://169.254.169.254/latest',
  ])('refuses the address %s without asking DNS', async (url) => {
    const resolve = jest.fn<ResolveHost>();

    await expect(checkUrl(url, resolve)).rejects.toThrow('private address');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('says so when the host does not exist', async () => {
    await expect(
      checkUrl('https://nowhere.example/x', () =>
        Promise.reject(new Error('ENOTFOUND')),
      ),
    ).rejects.toThrow(
      new SheetReadError('The site nowhere.example was not found'),
    );
  });

  it('refuses a link that is not https', async () => {
    await expect(
      checkUrl('ftp://files.acme.com/x', publicHost),
    ).rejects.toThrow('The link must start with https://');
  });
});
