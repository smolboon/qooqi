// FILE: skillsInstaller.testUtils.ts
// Purpose: Pure-TS ZIP archive fixture builder for skillsInstaller adversarial tests.
// Layer: Server skills installer test helper

import * as zlib from "node:zlib";

export interface TestZipEntrySpec {
  readonly name: string;
  readonly localName?: string;
  readonly data?: Uint8Array | string;
  readonly method?: 0 | 8 | 99;
  readonly flags?: number;
  readonly externalAttrs?: number;
  readonly overrideDeclaredUncompressedSize?: number;
  readonly overrideDeclaredCompressedSize?: number;
  readonly overrideCrc32?: number;
  readonly precompressedDeflate?: Uint8Array;
}

export function buildTestZip(
  entries: ReadonlyArray<TestZipEntrySpec>,
  options: { readonly multiDisk?: boolean; readonly zip64TotalEntries?: boolean } = {},
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cdNameBytes = Buffer.from(entry.name, "utf8");
    const localNameBytes = Buffer.from(entry.localName ?? entry.name, "utf8");
    const rawData =
      entry.data === undefined
        ? Buffer.alloc(0)
        : typeof entry.data === "string"
          ? Buffer.from(entry.data, "utf8")
          : Buffer.from(entry.data);
    const isDir = entry.name.endsWith("/");
    const method = entry.method ?? (isDir ? 0 : 8);
    const flags = entry.flags ?? 0x0800; // UTF-8
    const payload =
      entry.precompressedDeflate !== undefined
        ? Buffer.from(entry.precompressedDeflate)
        : method === 8
          ? zlib.deflateRawSync(rawData)
          : rawData;
    const crc32 = entry.overrideCrc32 ?? zlib.crc32(rawData) >>> 0;
    const declaredCompressedSize = entry.overrideDeclaredCompressedSize ?? payload.length;
    const declaredUncompressedSize = entry.overrideDeclaredUncompressedSize ?? rawData.length;
    const externalAttrs = entry.externalAttrs ?? (isDir ? 0o040755 << 16 : 0o100644 << 16);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(crc32 >>> 0, 14);
    localHeader.writeUInt32LE(declaredCompressedSize >>> 0, 18);
    localHeader.writeUInt32LE(declaredUncompressedSize >>> 0, 22);
    localHeader.writeUInt16LE(localNameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const localOffset = offset;
    localParts.push(localHeader, localNameBytes, payload);
    offset += localHeader.length + localNameBytes.length + payload.length;

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix creator
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(flags, 8);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt32LE(crc32 >>> 0, 16);
    cdHeader.writeUInt32LE(declaredCompressedSize >>> 0, 20);
    cdHeader.writeUInt32LE(declaredUncompressedSize >>> 0, 24);
    cdHeader.writeUInt16LE(cdNameBytes.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(externalAttrs >>> 0, 38);
    cdHeader.writeUInt32LE(localOffset >>> 0, 42);

    centralParts.push(cdHeader, cdNameBytes);
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options.multiDisk ? 1 : 0, 4);
  eocd.writeUInt16LE(0, 6);
  const entryCount = options.zip64TotalEntries ? 0xffff : entries.length;
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, eocd]);
}
