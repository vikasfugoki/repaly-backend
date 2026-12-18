import { inflateRawSync } from 'node:zlib';

const END_OF_DIRECTORY = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const ZIP64_FIELD = 0x0001;
const STORED = 0;
const DEFLATED = 8;
const NO_COUNT = 0xffff;
const NO_SIZE = 0xffffffff;
const MIN_CHUNK = 64;

interface DeflatedEntry {
  from: number;
  packed: number;
  declared: number;
}

export const isZip = (bytes: Buffer): boolean =>
  bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] < 9 && bytes[3] < 9;

const hasZip64Field = (
  bytes: Buffer,
  from: number,
  length: number,
): boolean => {
  const end = from + length;
  for (let at = from; at + 4 <= end; at += 4 + bytes.readUInt16LE(at + 2)) {
    if (bytes.readUInt16LE(at) === ZIP64_FIELD) return true;
  }
  return false;
};

const declaredSize = (bytes: Buffer, limit: number): number | null => {
  const end = bytes.lastIndexOf(END_OF_DIRECTORY);
  if (end < 0) return null;
  const count = bytes.readUInt16LE(end + 8);
  let at = bytes.readUInt32LE(end + 16);
  if (count === NO_COUNT || at === NO_SIZE) return null;

  let total = 0;
  const deflated: DeflatedEntry[] = [];
  for (let entry = 0; entry < count; entry++) {
    const packed = bytes.readUInt32LE(at + 20);
    const declared = bytes.readUInt32LE(at + 24);
    const extraAt = at + 46 + bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const local = bytes.readUInt32LE(at + 42);
    if (
      bytes.readUInt32LE(at) !== DIRECTORY_ENTRY ||
      [packed, declared, local].includes(NO_SIZE) ||
      hasZip64Field(bytes, extraAt, extraLength) ||
      bytes.readUInt32LE(local) !== LOCAL_HEADER
    ) {
      return null;
    }
    at = extraAt + extraLength + bytes.readUInt16LE(at + 32);

    const method = bytes.readUInt16LE(local + 8);
    const localPacked = bytes.readUInt32LE(local + 18);
    const localDeclared = bytes.readUInt32LE(local + 22);
    const localExtraAt = local + 30 + bytes.readUInt16LE(local + 26);
    const localExtraLength = bytes.readUInt16LE(local + 28);
    if (hasZip64Field(bytes, localExtraAt, localExtraLength)) return null;
    if (method === STORED) {
      if (localPacked !== declared) return null;
    } else if (
      method !== DEFLATED ||
      (localDeclared !== 0 && localDeclared !== declared)
    ) {
      return null;
    } else {
      deflated.push({
        from: localExtraAt + localExtraLength,
        packed,
        declared,
      });
    }
    total += declared;
  }
  if (total > limit) return total;

  for (const { from, packed, declared } of deflated) {
    const unpacked = inflateRawSync(bytes.subarray(from, from + packed), {
      chunkSize: Math.max(declared + 1, MIN_CHUNK),
      maxOutputLength: Math.max(declared, 1),
    });
    if (unpacked.length > declared) return null;
  }
  return total;
};

/**
 * How many bytes a zip unpacks to, or null when it can't be trusted: broken, zip64, or an
 * entry that unpacks to more than it states. The Excel reader believes the stated sizes,
 * so a small file that lies about them could fill the memory.
 */
export const zipUnpackedSize = (
  bytes: Buffer,
  limit: number,
): number | null => {
  try {
    return declaredSize(bytes, limit);
  } catch {
    return null;
  }
};
