import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME, IDEMPOTENCY_KEY_HEADER } from '@ledgera/contracts';
import { EICAR_TEST_SIGNATURE } from '../dist/documents/security/malware-scanner.port.js';
import {
  ALLOWED_ORIGIN,
  createAuthTestHarness,
  SYNTHETIC_IDS,
  type Harness,
} from './helpers/auth-test-harness.js';
import {
  makeSyntheticPdf,
  makeSyntheticPng,
  makeSyntheticXml,
  makeSyntheticZip,
  sha256,
} from './helpers/synthetic-files.js';

describe('FAZ-06: Upload Security Gates, Malware Quarantine, XXE/PDF/ZIP/Polyglot & RLS', () => {
  const harnesses: Harness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      const h = harnesses.pop()!;
      await h.app.close();
    }
  });

  async function uploadDirectAndComplete(
    h: Harness,
    session: { cookie: string; csrfToken: string },
    params: {
      companyId?: string;
      fileName: string;
      mimeType: string;
      content: Buffer;
      idempotencyKey: string;
      isMultiDocPdf?: boolean;
    },
  ) {
    const companyId = params.companyId ?? SYNTHETIC_IDS.companyA1;
    const initRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${companyId}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER_NAME, session.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, params.idempotencyKey)
      .send({
        fileName: params.fileName,
        mimeType: params.mimeType,
        sizeBytes: params.content.length,
        sha256: sha256(params.content),
        isMultiDocPdf: params.isMultiDocPdf,
      })
      .expect(201);

    await h.objectStorage.simulateClientPresignedUpload(
      initRes.body.uploadInstruction.uploadToken,
      params.content,
    );

    const completeRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${companyId}/documents/uploads/${initRes.body.session.id}/complete`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER_NAME, session.csrfToken)
      .send({})
      .expect(200);

    return { init: initRes.body, complete: completeRes.body };
  }

  it('rejects path traversal filenames, disallowed extensions/MIMEs, oversized files, and >20 batch files', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);
    const uploader = await h.loginAs('uploader.a@example.invalid');

    const base = `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`;
    const sampleHash = sha256(makeSyntheticXml());

    // Path traversal dosya adı
    const traversal = await request(h.app.getHttpServer())
      .post(base)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-traversal-001')
      .send({
        fileName: '../../etc/passwd.xml',
        mimeType: 'application/xml',
        sizeBytes: 120,
        sha256: sampleHash,
      })
      .expect(400);
    expect(traversal.body.error.code).toBe('UNSAFE_FILENAME_PATH_TRAVERSAL');

    // İzin verilmeyen uzantı (.exe / .html / .svg)
    const badExt = await request(h.app.getHttpServer())
      .post(base)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-badext-001')
      .send({
        fileName: 'invoice.svg',
        mimeType: 'image/svg+xml',
        sizeBytes: 120,
        sha256: sampleHash,
      })
      .expect(400);
    expect(badExt.body.error.code).toBe('UNSUPPORTED_FILE_EXTENSION');

    // Uzantı / MIME uyuşmazlığı
    const mismatch = await request(h.app.getHttpServer())
      .post(base)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-mismatch-001')
      .send({
        fileName: 'invoice.xml',
        mimeType: 'application/pdf',
        sizeBytes: 120,
        sha256: sampleHash,
      })
      .expect(400);
    expect(mismatch.body.error.code).toBe('EXTENSION_MIME_MISMATCH');

    // 6 MB XML (> 5 MB limiti) -> 413 Payload Too Large
    const bigXml = await request(h.app.getHttpServer())
      .post(base)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-bigxml-001')
      .send({
        fileName: 'big.xml',
        mimeType: 'application/xml',
        sizeBytes: 6 * 1024 * 1024,
        sha256: sampleHash,
      })
      .expect(413);
    expect(bigXml.body.error.code).toBe('FILE_TOO_LARGE');

    // Toplu yükleme > 20 dosya limiti
    const tooManyFiles = Array.from({ length: 21 }, (_, idx) => ({
      fileName: `fatura-${idx}.xml`,
      mimeType: 'application/xml',
      sizeBytes: 100,
      sha256: sampleHash,
    }));
    const batchRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/batch-init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-batch-too-many')
      .send({ files: tooManyFiles })
      .expect(400);
    expect(batchRes.body.error.code).toBe('BATCH_FILE_COUNT_EXCEEDED');
  });

  it('quarantines EICAR malware, PE executables, and fails closed when scanner errors', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);
    const uploader = await h.loginAs('uploader.a@example.invalid');

    // 1) EICAR antivirüs test dosyası
    const eicarXml = Buffer.from(
      `<?xml version="1.0"?><Invoice><Note>${EICAR_TEST_SIGNATURE}</Note></Invoice>`,
      'utf8',
    );
    const eicarRes = await uploadDirectAndComplete(h, uploader, {
      fileName: 'eicar-fatura.xml',
      mimeType: 'application/xml',
      content: eicarXml,
      idempotencyKey: 'idem-eicar-001',
    });
    expect(eicarRes.complete.document.status).toBe('QUARANTINED');
    expect(eicarRes.complete.document.malwareScanStatus).toBe('INFECTED');
    expect(eicarRes.complete.document.storageBucket).toBe('ledgera-quarantine');
    expect(eicarRes.complete.document.storageObjectKey).not.toContain('eicar-fatura.xml');
    expect(eicarRes.complete.enqueued).toBe(false);
    expect(h.queue.listEnqueued()).toHaveLength(0);

    // Karantinadaki belge indirilemez (403)
    await request(h.app.getHttpServer())
      .get(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${eicarRes.complete.document.id}/download`,
      )
      .set('Cookie', uploader.cookie)
      .expect(403);

    // 2) .xml uzantılı PE çalıştırılabilir ikili (MZ header)
    const peFakeXml = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
    const peRes = await uploadDirectAndComplete(h, uploader, {
      fileName: 'sahte-fatura.xml',
      mimeType: 'application/xml',
      content: peFakeXml,
      idempotencyKey: 'idem-pe-001',
    });
    expect(peRes.complete.document.status).toBe('QUARANTINED');
    expect(peRes.complete.document.malwareScanStatus).toBe('INFECTED');
    expect(h.queue.listEnqueued()).toHaveLength(0);

    // 3) Tarayıcı kesintisi -> Fail-closed karantina (temiz bucket'a geçemez!)
    h.malwareScanner.setSimulatedFailure('CLAMAV_SCAN_TIMEOUT');
    try {
      const cleanXml = makeSyntheticXml('SYN-OUTAGE-1');
      const outageRes = await uploadDirectAndComplete(h, uploader, {
        fileName: 'outage-fatura.xml',
        mimeType: 'application/xml',
        content: cleanXml,
        idempotencyKey: 'idem-scanner-outage-001',
      });
      expect(outageRes.complete.document.status).toBe('QUARANTINED');
      expect(outageRes.complete.document.malwareScanStatus).toBe('ERROR');
      expect(outageRes.complete.document.storageBucket).toBe('ledgera-quarantine');
      expect(outageRes.complete.enqueued).toBe(false);
      expect(h.queue.listEnqueued()).toHaveLength(0);
    } finally {
      h.malwareScanner.setSimulatedFailure(null);
    }
  });

  it('quarantines XXE/SSRF, UBL embedded XSLT script, PDF active content, polyglots, and pixel/ZIP bombs', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);
    const uploader = await h.loginAs('uploader.a@example.invalid');

    // XXE + SSRF
    const xxe = Buffer.from(
      '<?xml version="1.0"?><!DOCTYPE foo [ <!ENTITY xxe SYSTEM "http://169.254.169.254/latest/meta-data/"> ]><Invoice><ID>&xxe;</ID></Invoice>',
      'utf8',
    );
    const r1 = await uploadDirectAndComplete(h, uploader, {
      fileName: 'xxe.xml',
      mimeType: 'application/xml',
      content: xxe,
      idempotencyKey: 'idem-xxe-001',
    });
    expect(r1.complete.document.status).toBe('QUARANTINED');
    expect(r1.complete.document.quarantineReason).toBe('XML_XXE_DOCTYPE_FORBIDDEN');

    // UBL-TR gömülü base64 XSLT <script>
    const evilXsltB64 = Buffer.from(
      '<xsl:stylesheet><script>alert(1)</script></xsl:stylesheet>',
    ).toString('base64');
    const ublXslt = Buffer.from(
      `<?xml version="1.0"?><Invoice><EmbeddedDocumentBinaryObject>${evilXsltB64}</EmbeddedDocumentBinaryObject></Invoice>`,
      'utf8',
    );
    const r2 = await uploadDirectAndComplete(h, uploader, {
      fileName: 'ubl-xslt.xml',
      mimeType: 'application/xml',
      content: ublXslt,
      idempotencyKey: 'idem-ubl-xslt-001',
    });
    expect(r2.complete.document.status).toBe('QUARANTINED');
    expect(r2.complete.document.quarantineReason).toBe('UBL_EMBEDDED_XSLT_SCRIPT_FORBIDDEN');

    // PDF aktif içerik (/JavaScript & /OpenAction)
    const jsPdf = makeSyntheticPdf(2, '/OpenAction << /S /JavaScript /JS (app.alert(1)) >>');
    const r3 = await uploadDirectAndComplete(h, uploader, {
      fileName: 'aktif.pdf',
      mimeType: 'application/pdf',
      content: jsPdf,
      idempotencyKey: 'idem-pdf-js-001',
    });
    expect(r3.complete.document.status).toBe('QUARANTINED');
    expect(r3.complete.document.quarantineReason).toBe('PDF_ACTIVE_CONTENT_FORBIDDEN');

    // PDF + ZIP polyglot
    const polyZip = makeSyntheticZip([{ name: 'a.xml', content: makeSyntheticXml('POLY-1') }]);
    const polyPdfZip = Buffer.concat([makeSyntheticPdf(1), polyZip]);
    const r4 = await uploadDirectAndComplete(h, uploader, {
      fileName: 'polyglot.pdf',
      mimeType: 'application/pdf',
      content: polyPdfZip,
      idempotencyKey: 'idem-poly-pdfzip-001',
    });
    expect(r4.complete.document.status).toBe('QUARANTINED');
    expect(r4.complete.document.quarantineReason).toBe('POLYGLOT_PDF_ZIP_DETECTED');

    // PNG piksel bombası (20000 x 10000 = 200 MP > 100 MP)
    const pixelBomb = makeSyntheticPng(20_000, 10_000);
    const r5 = await uploadDirectAndComplete(h, uploader, {
      fileName: 'bomb.png',
      mimeType: 'image/png',
      content: pixelBomb,
      idempotencyKey: 'idem-png-bomb-001',
    });
    expect(r5.complete.document.status).toBe('QUARANTINED');
    expect(r5.complete.document.quarantineReason).toBe('IMAGE_PIXEL_BOMB_DETECTED');

    // Magic-byte uyuşmazlığı (PNG baytları .xml olarak yükleniyor)
    const fakeXmlPng = makeSyntheticPng(400, 300);
    const r6 = await uploadDirectAndComplete(h, uploader, {
      fileName: 'spoofed.xml',
      mimeType: 'application/xml',
      content: fakeXmlPng,
      idempotencyKey: 'idem-spoof-001',
    });
    expect(r6.complete.document.status).toBe('QUARANTINED');
    expect(r6.complete.document.quarantineReason).toBe('MAGIC_BYTE_MIME_MISMATCH');

    // ZIP-slip, symlink, nested zip ve >20x ZIP-bomb
    const zipSlip = makeSyntheticZip([{ name: '../../evil.xml', content: makeSyntheticXml() }]);
    const r7 = await uploadDirectAndComplete(h, uploader, {
      fileName: 'slip.zip',
      mimeType: 'application/zip',
      content: zipSlip,
      idempotencyKey: 'idem-zip-slip-001',
    });
    expect(r7.complete.document.quarantineReason).toBe('ZIP_SLIP_PATH_TRAVERSAL');

    const zipSymlink = makeSyntheticZip([
      { name: 'sym.xml', content: Buffer.from('/etc/passwd'), externalAttr: 0o120777 << 16 },
    ]);
    const r8 = await uploadDirectAndComplete(h, uploader, {
      fileName: 'symlink.zip',
      mimeType: 'application/zip',
      content: zipSymlink,
      idempotencyKey: 'idem-zip-sym-001',
    });
    expect(r8.complete.document.quarantineReason).toBe('ZIP_SYMLINK_FORBIDDEN');

    const zipBombXml = Buffer.from(
      `<?xml version="1.0"?><Invoice>${'A'.repeat(200_000)}</Invoice>`,
    );
    const zipBomb = makeSyntheticZip([{ name: 'bomb.xml', content: zipBombXml, compress: true }]);
    const r9 = await uploadDirectAndComplete(h, uploader, {
      fileName: 'bomb.zip',
      mimeType: 'application/zip',
      content: zipBomb,
      idempotencyKey: 'idem-zip-bomb-001',
    });
    expect(r9.complete.document.quarantineReason).toBe('ZIP_BOMB_COMPRESSION_RATIO');

    // Hiçbir zararlı dosya işleme kuyruğuna girmemiş olmalı!
    expect(h.queue.listEnqueued()).toHaveLength(0);

    // Kısmi başarılı ZIP toplu XML: 1 temiz + 1 XXE XML -> temiz kuyruğa girer, XXE raporlanır
    const mixedZip = makeSyntheticZip([
      { name: 'temiz-01.xml', content: makeSyntheticXml('ZIP-CLEAN-01'), compress: true },
      { name: 'zararli-02.xml', content: xxe, compress: true },
    ]);
    const rMixed = await uploadDirectAndComplete(h, uploader, {
      fileName: 'toplu-xml.zip',
      mimeType: 'application/zip',
      content: mixedZip,
      idempotencyKey: 'idem-zip-mixed-001',
    });
    expect(rMixed.complete.document.status).toBe('SPLIT_PARENT');
    expect(rMixed.complete.childDocuments).toHaveLength(1);
    expect(rMixed.complete.childDocuments[0].status).toBe('READY_FOR_PROCESSING');
    expect(rMixed.complete.rejectedEntries).toEqual([
      { entryName: 'zararli-02.xml', reasonCode: 'XML_XXE_DOCTYPE_FORBIDDEN' },
    ]);
    expect(h.queue.listEnqueued()).toHaveLength(1);
  });

  it('verifies FAZ-06 Prisma migration enforces ENABLE and FORCE ROW LEVEL SECURITY on all new tables', () => {
    const migrationPath = resolve(
      process.cwd(),
      'prisma/migrations/20261220120000_faz06_document_ingestion_storage/migration.sql',
    );
    const sql = readFileSync(migrationPath, 'utf8');
    for (const table of ['documents', 'upload_sessions', 'document_lifecycle_events']) {
      expect(sql).toContain(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`CREATE POLICY "${table}_tenant_isolation" ON "${table}"`);
    }
  });
});
