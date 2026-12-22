import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { SheetReadError } from './sheet-read.error';

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type ResolveHost = (hostname: string) => Promise<ResolvedAddress[]>;

export const resolveHost: ResolveHost = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));

const PRIVATE = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  PRIVATE.addSubnet(network, prefix, 'ipv6');
}

/** The eight 16-bit groups of a valid IPv6 address. A dotted IPv4 tail is two groups; a zone is dropped. */
const groupsOf = (address: string): number[] => {
  let text = address.split('%')[0];
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const groups = (part: string | undefined): number[] =>
    part ? part.split(':').map((group) => parseInt(group, 16)) : [];
  const [head, tail] = text.split('::');
  const front = groups(head);
  const back = groups(tail);
  return [
    ...front,
    ...Array<number>(8 - front.length - back.length).fill(0),
    ...back,
  ];
};

const ipv4Of = (high: number, low: number): string =>
  [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');

/** The IPv4 address an IPv6 one carries: IPv4-compatible, -mapped or -translated, 6to4, or a Teredo client. */
const embeddedIpv4 = (address: string): string | null => {
  const g = groupsOf(address);
  const zeroUpTo = (end: number) => g.slice(0, end).every((group) => !group);
  if (zeroUpTo(5) && (g[5] === 0 || g[5] === 0xffff)) return ipv4Of(g[6], g[7]);
  if (zeroUpTo(4) && g[4] === 0xffff && g[5] === 0) return ipv4Of(g[6], g[7]);
  if (g[0] === 0x2002) return ipv4Of(g[1], g[2]);
  if (g[0] === 0x2001 && g[1] === 0) {
    return ipv4Of(g[6] ^ 0xffff, g[7] ^ 0xffff);
  }
  return null;
};

/** Private, loopback, link-local, carrier NAT, multicast, documentation or reserved. An IPv6 address carrying an IPv4 one counts as that IPv4. */
export const isPrivateAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 4) return PRIVATE.check(address, 'ipv4');
  if (family !== 6) return true;
  if (PRIVATE.check(address, 'ipv6')) return true;
  const carried = embeddedIpv4(address);
  return carried !== null && PRIVATE.check(carried, 'ipv4');
};

/** Refuses anything but an https address without a password in it. */
export const httpsUrlOf = (raw: string): URL => {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new SheetReadError('This is not a web address');
  }
  if (url.protocol !== 'https:') {
    throw new SheetReadError('The link must start with https://');
  }
  if (url.username || url.password) {
    throw new SheetReadError('The link may not carry a password');
  }
  return url;
};

/**
 * Checks the address and every IP its host resolves to. Returns those IPs so the request
 * connects only to them: a second DNS answer can't point it at our own network.
 */
export const checkUrl = async (
  raw: string,
  resolve: ResolveHost = resolveHost,
): Promise<{ url: URL; addresses: ResolvedAddress[] }> => {
  const url = httpsUrlOf(raw);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: ResolvedAddress[];
  if (isIP(host)) {
    addresses = [{ address: host, family: isIP(host) === 6 ? 6 : 4 }];
  } else {
    addresses = await resolve(host).catch(() => []);
  }
  if (addresses.length === 0) {
    throw new SheetReadError(`The site ${host} was not found`);
  }
  if (addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new SheetReadError(
      `${host} is a private address, which cannot be read`,
    );
  }
  return { url, addresses };
};
