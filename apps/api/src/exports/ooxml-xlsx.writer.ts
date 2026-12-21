import { deflateRawSync } from 'node:zlib';

/**
 * Harici npm bağımlılığı olmadan standart ISO/IEC 29500 OOXML (.xlsx) üreten
 * deterministik, bellek kontrollü ve formül-enjeksiyonuna dayanıklı Excel yazıcı.
 *
 * Özellikler:
 * - Metin hücreleri `t="inlineStr"` + `@` metin stili (`s="2"`) ile yazılır; VKN/hesap/belge no
 *   baştaki sıfırları Excel, LibreOffice Calc, Google Sheets ve muhasebe programlarında korunur.
 * - Sayısal tutar hücreleri `t="n"` + `0.00` stili (`s="3"`) ile Decimal string'den doğrudan yazılır (float yok).
 * - Sabit DOS zaman damgası sayesinde aynı girdi byte-for-byte birebir aynı `.xlsx` ve SHA-256 üretir.
 */

export type XlsxCell =
  | { readonly kind: 'header'; readonly value: string }
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'integer'; readonly value: number }
  | { readonly kind: 'decimal'; readonly value: string };

interface ZipEntry {
  readonly name: string;
  readonly content: Buffer;
}

// IEEE 802.3 CRC-32 tablosu (Node 20.18+ tüm alt sürümlerde garanti çalışması için deterministik yerleşik hesaplama)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function columnIndexToLetter(colIndexZeroBased: number): string {
  let n = colIndexZeroBased + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function buildWorksheetXml(
  headers: readonly string[],
  rows: readonly (readonly XlsxCell[])[],
  colWidths: readonly number[],
): Buffer {
  // Büyük dosyalarda tek devasa string birleştirmesi yerine chunk listesi kullan
  const chunks: Buffer[] = [];
  const pushStr = (s: string) => chunks.push(Buffer.from(s, 'utf8'));

  const lastColLetter = columnIndexToLetter(Math.max(0, headers.length - 1));
  const lastRowNum = rows.length + 1;

  pushStr(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      `<dimension ref="A1:${lastColLetter}${lastRowNum}"/>` +
      '<sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
      '<sheetFormatPr defaultRowHeight="18"/>',
  );

  if (colWidths.length > 0) {
    pushStr('<cols>');
    for (let i = 0; i < colWidths.length; i += 1) {
      const idx = i + 1;
      const width = colWidths[i] ?? 16;
      pushStr(`<col min="${idx}" max="${idx}" width="${width}" customWidth="1"/>`);
    }
    pushStr('</cols>');
  }

  pushStr('<sheetData>');

  // Başlık satırı (satır 1, kalın + açık dolgu s="1")
  const headerCells: string[] = [];
  for (let c = 0; c < headers.length; c += 1) {
    const ref = `${columnIndexToLetter(c)}1`;
    headerCells.push(
      `<c r="${ref}" t="inlineStr" s="1"><is><t xml:space="preserve">${escapeXml(headers[c] ?? '')}</t></is></c>`,
    );
  }
  pushStr(`<row r="1">${headerCells.join('')}</row>`);

  // Veri satırları (chunked üretim)
  const CHUNK_SIZE = 200;
  for (let start = 0; start < rows.length; start += CHUNK_SIZE) {
    const end = Math.min(rows.length, start + CHUNK_SIZE);
    const parts: string[] = [];
    for (let r = start; r < end; r += 1) {
      const rowNum = r + 2;
      const row = rows[r]!;
      const cellXmls: string[] = [];
      for (let c = 0; c < row.length; c += 1) {
        const cell = row[c]!;
        const ref = `${columnIndexToLetter(c)}${rowNum}`;
        if (cell.kind === 'decimal') {
          if (!/^\d+\.\d{2}$/.test(cell.value)) {
            throw new Error(`XLSX sayısal hücre için geçersiz Decimal değer: ${cell.value}`);
          }
          cellXmls.push(`<c r="${ref}" t="n" s="3"><v>${cell.value}</v></c>`);
        } else if (cell.kind === 'integer') {
          if (!Number.isInteger(cell.value)) {
            throw new Error(`XLSX tamsayı hücre geçersiz: ${String(cell.value)}`);
          }
          cellXmls.push(`<c r="${ref}" t="n" s="4"><v>${cell.value}</v></c>`);
        } else {
          const styleId = cell.kind === 'header' ? '1' : '2';
          cellXmls.push(
            `<c r="${ref}" t="inlineStr" s="${styleId}"><is><t xml:space="preserve">${escapeXml(cell.value)}</t></is></c>`,
          );
        }
      }
      parts.push(`<row r="${rowNum}">${cellXmls.join('')}</row>`);
    }
    pushStr(parts.join(''));
  }

  pushStr('</sheetData></worksheet>');
  return Buffer.concat(chunks);
}

function buildStylesXml(): Buffer {
  // s=0 genel, s=1 başlık (kalın+gri dolgu), s=2 metin ('@' numFmtId=49), s=3 tutar ('0.00' numFmtId=164), s=4 tamsayı ('0' numFmtId=1)
  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<numFmts count="1">' +
    '<numFmt numFmtId="164" formatCode="0.00"/>' +
    '</numFmts>' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="11"/><name val="Calibri"/></font>' +
    '</fonts>' +
    '<fills count="3">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF5"/><bgColor indexed="64"/></patternFill></fill>' +
    '</fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="5">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="49" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyNumberFormat="1"/>' +
    '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '</cellXfs>' +
    '</styleSheet>';
  return Buffer.from(xml, 'utf8');
}

function buildContentTypesXml(): Buffer {
  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '</Types>';
  return Buffer.from(xml, 'utf8');
}

function buildRootRelsXml(): Buffer {
  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';
  return Buffer.from(xml, 'utf8');
}

function buildWorkbookXml(sheetName: string): Buffer {
  const safeSheet = escapeXml(sheetName.replace(/[\\/*?:[\]]/g, '').slice(0, 31) || 'Yevmiye');
  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${safeSheet}" sheetId="1" r:id="rId1"/></sheets>` +
    '</workbook>';
  return Buffer.from(xml, 'utf8');
}

function buildWorkbookRelsXml(): Buffer {
  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';
  return Buffer.from(xml, 'utf8');
}

/**
 * Deterministik ZIP arşivi (PKZIP 2.0, deflate sıkıştırma, sabit DOS zaman damgası 2026-01-01 00:00:00).
 */
function buildDeterministicZip(entries: readonly ZipEntry[]): Buffer {
  const FIXED_DOS_TIME = 0x0000;
  const FIXED_DOS_DATE = 0x5c21; // 2026-01-01

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.content;
    const compressed = deflateRawSync(uncompressed, { level: 6 });
    const entryCrc = crc32(uncompressed);

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // compression: deflate
    localHeader.writeUInt16LE(FIXED_DOS_TIME, 10);
    localHeader.writeUInt16LE(FIXED_DOS_DATE, 12);
    localHeader.writeUInt32LE(entryCrc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, compressed);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(FIXED_DOS_TIME, 12);
    centralHeader.writeUInt16LE(FIXED_DOS_DATE, 14);
    centralHeader.writeUInt32LE(entryCrc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // local header offset

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const endOfCentralDir = Buffer.alloc(22);
  endOfCentralDir.writeUInt32LE(0x06054b50, 0);
  endOfCentralDir.writeUInt16LE(0, 4);
  endOfCentralDir.writeUInt16LE(0, 6);
  endOfCentralDir.writeUInt16LE(entries.length, 8);
  endOfCentralDir.writeUInt16LE(entries.length, 10);
  endOfCentralDir.writeUInt32LE(centralDirectory.length, 12);
  endOfCentralDir.writeUInt32LE(offset, 16);
  endOfCentralDir.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, endOfCentralDir]);
}

export function buildDeterministicXlsxBuffer(params: {
  sheetName: string;
  headers: readonly string[];
  rows: readonly (readonly XlsxCell[])[];
  colWidths?: readonly number[];
}): Buffer {
  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', content: buildContentTypesXml() },
    { name: '_rels/.rels', content: buildRootRelsXml() },
    { name: 'xl/workbook.xml', content: buildWorkbookXml(params.sheetName) },
    { name: 'xl/_rels/workbook.xml.rels', content: buildWorkbookRelsXml() },
    { name: 'xl/styles.xml', content: buildStylesXml() },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: buildWorksheetXml(params.headers, params.rows, params.colWidths ?? []),
    },
  ];
  return buildDeterministicZip(entries);
}
