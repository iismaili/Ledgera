import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';

export function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function makeSyntheticXml(invoiceId = 'SYN2026000001'): Buffer {
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><Invoice><ID>${invoiceId}</ID><PayableAmount>1200.00</PayableAmount></Invoice>`,
    'utf8',
  );
}

export function makeSyntheticPdf(pageCount = 1, extraTokens = ''): Buffer {
  const pages = Array.from(
    { length: pageCount },
    (_, i) => `${i + 2} 0 obj << /Type /Page >> endobj`,
  ).join('\n');
  return Buffer.from(
    `%PDF-1.7\n1 0 obj << /Type /Pages /Count ${pageCount} >> endobj\n${pages}\n${extraTokens}\n%%EOF\n`,
    'latin1',
  );
}

export function makeSyntheticPng(width: number, height: number, trailing?: Buffer): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdr = Buffer.concat([ihdrLen, Buffer.from('IHDR', 'ascii'), ihdrData, Buffer.alloc(4)]);
  const iend = Buffer.concat([Buffer.alloc(4), Buffer.from('IEND', 'ascii'), Buffer.alloc(4)]);
  return trailing ? Buffer.concat([sig, ihdr, iend, trailing]) : Buffer.concat([sig, ihdr, iend]);
}

export interface SyntheticZipEntry {
  name: string;
  content: Buffer;
  compress?: boolean;
  externalAttr?: number;
}

/**
 * Standart PKZIP bellek içi sentetik arşiv üreticisi (zip-slip, symlink, zip-bomb testleri için).
 */
export function makeSyntheticZip(entries: ReadonlyArray<SyntheticZipEntry>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.compress ? 8 : 0;
    const compressed = entry.compress ? deflateRawSync(entry.content) : entry.content;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const localChunk = Buffer.concat([localHeader, nameBuf, compressed]);
    localParts.push(localChunk);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x031e, 4); // Unix
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.content.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt32LE((entry.externalAttr ?? 0) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(Buffer.concat([centralHeader, nameBuf]));
    offset += localChunk.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}
