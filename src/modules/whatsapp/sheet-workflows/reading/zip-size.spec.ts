import { describe, expect, it } from '@jest/globals';
import { deflateRawSync } from 'node:zlib';
import { isZip, zipUnpackedSize } from './zip-size';

interface Entry {
  name?: string;
  data: Buffer;
  stored?: boolean;
  streamed?: boolean;
  declared?: number;
  localDeclared?: number;
  method?: number;
  extra?: Buffer;
  localExtra?: Buffer;
}

const LIMIT = 1024 * 1024;
const ZIP64_FIELD = Buffer.from([0x01, 0x00, 0x04, 0x00, 0, 0, 0, 0]);

const zipOf = (entries: Entry[], count = entries.length): Buffer => {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  entries.forEach((entry, index) => {
    const name = Buffer.from(entry.name ?? `file-${index}.xml`);
    const body = entry.stored ? entry.data : deflateRawSync(entry.data);
    const declared = entry.declared ?? entry.data.length;
    const method = entry.method ?? (entry.stored ? 0 : 8);
    const flags = entry.streamed ? 8 : 0;
    const localExtra = entry.localExtra ?? Buffer.alloc(0);
    const extra = entry.extra ?? Buffer.alloc(0);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(entry.streamed ? 0 : body.length, 18);
    local.writeUInt32LE(
      entry.streamed ? 0 : (entry.localDeclared ?? declared),
      22,
    );
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(localExtra.length, 28);
    const descriptor = Buffer.alloc(entry.streamed ? 16 : 0);
    if (entry.streamed) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(body.length, 8);
      descriptor.writeUInt32LE(declared, 12);
    }
    const file = Buffer.concat([local, name, localExtra, body, descriptor]);

    const listed = Buffer.alloc(46);
    listed.writeUInt32LE(0x02014b50, 0);
    listed.writeUInt16LE(flags, 8);
    listed.writeUInt16LE(method, 10);
    listed.writeUInt32LE(body.length, 20);
    listed.writeUInt32LE(declared, 24);
    listed.writeUInt16LE(name.length, 28);
    listed.writeUInt16LE(extra.length, 30);
    listed.writeUInt32LE(offset, 42);

    files.push(file);
    directory.push(listed, name, extra);
    offset += file.length;
  });
  const listing = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(listing.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, listing, end]);
};

const text = (length: number): Buffer => Buffer.alloc(length, 'a');

describe('zipUnpackedSize', () => {
  it('adds up what the entries unpack to, deflated, stored or written as a stream', () => {
    expect(
      zipUnpackedSize(
        zipOf([
          { data: text(5000) },
          { data: text(300), stored: true },
          { data: text(70_000), streamed: true },
          { data: Buffer.alloc(0) },
        ]),
        LIMIT,
      ),
    ).toBe(75_300);
    expect(zipUnpackedSize(zipOf([]), LIMIT)).toBe(0);
  });

  it('answers a size over the limit as the zip states it', () => {
    expect(
      zipUnpackedSize(
        zipOf([{ data: text(10) }, { data: text(10), declared: 5 * LIMIT }]),
        LIMIT,
      ),
    ).toBe(5 * LIMIT + 10);
  });

  it('counts an entry listed twice, twice', () => {
    const zip = zipOf([{ data: text(4000) }]);
    const end = zip.length - 22;
    const listing = zip.subarray(zip.readUInt32LE(end + 16), end);
    const twice = Buffer.concat([
      zip.subarray(0, end),
      listing,
      zip.subarray(end),
    ]);
    twice.writeUInt16LE(2, twice.length - 22 + 8);
    expect(zipUnpackedSize(twice, LIMIT)).toBe(8000);
  });

  it('refuses an entry that unpacks to more than it states', () => {
    expect(
      zipUnpackedSize(zipOf([{ data: text(200_000), declared: 100 }]), LIMIT),
    ).toBeNull();
    expect(
      zipUnpackedSize(
        zipOf([{ data: text(200_000), declared: 100, streamed: true }]),
        LIMIT,
      ),
    ).toBeNull();
    expect(
      zipUnpackedSize(
        zipOf([{ data: text(1), declared: 0, streamed: true }]),
        LIMIT,
      ),
    ).toBeNull();
  });

  it('refuses an entry whose own header and the directory state different sizes', () => {
    expect(
      zipUnpackedSize(
        zipOf([{ data: text(100), localDeclared: 50 * LIMIT }]),
        LIMIT,
      ),
    ).toBeNull();
    expect(
      zipUnpackedSize(
        zipOf([{ data: text(100), stored: true, declared: 10 }]),
        LIMIT,
      ),
    ).toBeNull();
  });

  it('refuses zip64, in the counts and in an entry’s extra fields', () => {
    expect(
      zipUnpackedSize(zipOf([{ data: text(10) }], 0xffff), LIMIT),
    ).toBeNull();
    expect(
      zipUnpackedSize(zipOf([{ data: text(10), declared: 0xffffffff }]), LIMIT),
    ).toBeNull();
    expect(
      zipUnpackedSize(zipOf([{ data: text(10), extra: ZIP64_FIELD }]), LIMIT),
    ).toBeNull();
    expect(
      zipUnpackedSize(
        zipOf([{ data: text(10), localExtra: ZIP64_FIELD }]),
        LIMIT,
      ),
    ).toBeNull();
  });

  it('refuses bytes that are no zip, a zip cut short, and a way of packing it does not know', () => {
    const zip = zipOf([{ data: text(5000) }, { data: text(5000) }]);
    expect(
      zipUnpackedSize(Buffer.from('Name,Phone\nAsha,98765\n'), LIMIT),
    ).toBeNull();
    expect(zipUnpackedSize(Buffer.alloc(0), LIMIT)).toBeNull();
    expect(zipUnpackedSize(zip.subarray(0, zip.length - 30), LIMIT)).toBeNull();
    expect(zipUnpackedSize(zip.subarray(40), LIMIT)).toBeNull();
    expect(
      zipUnpackedSize(zipOf([{ data: text(10), method: 9 }]), LIMIT),
    ).toBeNull();
    expect(
      zipUnpackedSize(
        zipOf([{ data: Buffer.from('not deflated'), stored: true, method: 8 }]),
        LIMIT,
      ),
    ).toBeNull();
  });
});

describe('isZip', () => {
  it('knows a zip by its first bytes, as the spreadsheet reader does', () => {
    expect(isZip(zipOf([{ data: text(10) }]))).toBe(true);
    expect(isZip(zipOf([]))).toBe(true);
    expect(isZip(Buffer.from('PK\u0001\u0002rest'))).toBe(true);
    expect(isZip(Buffer.from('PKWARE,1\n'))).toBe(false);
    expect(isZip(Buffer.from('Pincode\n110001\n'))).toBe(false);
    expect(isZip(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))).toBe(false);
    expect(isZip(Buffer.from('PK'))).toBe(false);
  });
});
