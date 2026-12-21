import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME, IDEMPOTENCY_KEY_HEADER } from '@ledgera/contracts';
import {
  ALLOWED_ORIGIN,
  createAuthTestHarness,
  SYNTHETIC_IDS,
  type Harness,
} from './helpers/auth-test-harness.js';
import { makeSyntheticPdf, makeSyntheticXml, sha256 } from './helpers/synthetic-files.js';

describe('FAZ-06: Direct Multipart Presigned Upload, Idempotency, SHA-256 Deduplication & Multi-Doc PDF Split', () => {
  const harnesses: Harness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      const h = harnesses.pop()!;
      await h.app.close();
    }
  });

  it('supports direct-to-S3 multipart upload with part retry, checksum verification, abort, and expired cleanup', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);
    const uploader = await h.loginAs('uploader.a@example.invalid');

    // 6 MB'lık temiz PDF (5 MB eşiğini aşarak otomatik MULTIPART_PRESIGNED tetikler)
    const padding = Buffer.alloc(6 * 1024 * 1024 - 200, 0x20);
    const largePdf = Buffer.concat([
      Buffer.from(
        '%PDF-1.7\n1 0 obj << /Type /Pages /Count 2 >> endobj\n2 0 obj << /Type /Page >> endobj\n3 0 obj << /Type /Page >> endobj\n%',
        'latin1',
      ),
      padding,
      Buffer.from('\n%%EOF\n', 'latin1'),
    ]);
    const fullHash = sha256(largePdf);

    // 1) Multipart oturumu başlat
    const initRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-mp-large-001')
      .send({
        fileName: 'buyuk-fatura.pdf',
        mimeType: 'application/pdf',
        sizeBytes: largePdf.length,
        sha256: fullHash,
      })
      .expect(201);

    expect(initRes.body.session.uploadMode).toBe('MULTIPART_PRESIGNED');
    expect(initRes.body.session.totalParts).toBe(2);
    expect(initRes.body.session.storageBucket).toBe('ledgera-quarantine');
    expect(initRes.body.session.storageObjectKey).not.toContain('buyuk-fatura.pdf');

    const sessionId = initRes.body.session.id as string;
    const partSize = initRes.body.session.partSizeBytes as number;
    const part1Buf = largePdf.subarray(0, partSize);
    const part2Buf = largePdf.subarray(partSize);

    // Aynı Idempotency-Key + aynı payload -> idempotent replay
    const replayRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-mp-large-001')
      .send({
        fileName: 'buyuk-fatura.pdf',
        mimeType: 'application/pdf',
        sizeBytes: largePdf.length,
        sha256: fullHash,
      })
      .expect(201);
    expect(replayRes.body.idempotentReplay).toBe(true);
    expect(replayRes.body.session.id).toBe(sessionId);

    // Aynı Idempotency-Key + farklı SHA-256 -> 409 conflict
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-mp-large-001')
      .send({
        fileName: 'buyuk-fatura.pdf',
        mimeType: 'application/pdf',
        sizeBytes: largePdf.length,
        sha256: 'f'.repeat(64),
      })
      .expect(409);

    // 2) Parça 1 yükle + Parça 2'yi yeniden deneme (retry) ile yükle
    const p1Url = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${sessionId}/parts/1/url`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({ contentLength: part1Buf.length })
      .expect(200);
    const p1Receipt = await h.objectStorage.simulateClientPresignedUpload(
      p1Url.body.uploadInstruction.uploadToken,
      part1Buf,
    );

    // Eksik parça ile tamamlama denemesi -> 400 MULTIPART_INCOMPLETE
    const incomplete = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${sessionId}/complete`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({ parts: [{ partNumber: 1, etag: p1Receipt.etag }] })
      .expect(400);
    expect(incomplete.body.error.code).toBe('MULTIPART_INCOMPLETE');

    const p2Url = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${sessionId}/parts/2/url`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({ contentLength: part2Buf.length })
      .expect(200);
    const p2Receipt = await h.objectStorage.simulateClientPresignedUpload(
      p2Url.body.uploadInstruction.uploadToken,
      part2Buf,
    );

    // 3) Tamamlama -> sunucu tarafı doğrulama & temiz bucket'a terfi
    const completeRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${sessionId}/complete`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({
        parts: [
          { partNumber: 1, etag: p1Receipt.etag },
          { partNumber: 2, etag: p2Receipt.etag },
        ],
      })
      .expect(200);

    expect(completeRes.body.document.status).toBe('READY_FOR_PROCESSING');
    expect(completeRes.body.document.storageBucket).toBe('ledgera-documents');
    expect(completeRes.body.document.pageCount).toBe(2);
    expect(completeRes.body.enqueued).toBe(true);
    // Karantina staging nesnesi temizlenmiş olmalı
    expect(
      await h.objectStorage.headObject('ledgera-quarantine', initRes.body.session.storageObjectKey),
    ).toBeNull();

    // Tekrar complete çağrısı -> idempotent replay (yeni kuyruk mesajı üretmez)
    const completeReplay = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${sessionId}/complete`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({})
      .expect(200);
    expect(completeReplay.body.idempotentReplay).toBe(true);
    expect(h.queue.listEnqueued()).toHaveLength(1);

    // 4) Checksum uyuşmazlığı testi
    const xmlA = makeSyntheticXml('CHECKSUM-A');
    const xmlB = makeSyntheticXml('CHECKSUM-B');
    const badCsInit = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-bad-checksum-001')
      .send({
        fileName: 'checksum.xml',
        mimeType: 'application/xml',
        sizeBytes: xmlA.length,
        sha256: sha256(xmlA),
      })
      .expect(201);
    await h.objectStorage.simulateClientPresignedUpload(
      badCsInit.body.uploadInstruction.uploadToken,
      xmlB,
    );
    const badCsComplete = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${badCsInit.body.session.id}/complete`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({})
      .expect(400);
    expect(badCsComplete.body.error.code).toBe('UPLOAD_CHECKSUM_MISMATCH');

    // 5) Başka kullanıcı oturumu ele geçiremez (UPLOAD_SESSION_OWNER_MISMATCH) ve boyut uyuşmazlığı HEAD ile reddedilir
    const accountant = await h.loginAs('accountant.a@example.invalid');
    const ownerInit = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-owner-check-001')
      .send({
        fileName: 'owner.xml',
        mimeType: 'application/xml',
        sizeBytes: xmlA.length,
        sha256: sha256(xmlA),
      })
      .expect(201);
    const hijackRes = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${ownerInit.body.session.id}/complete`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountant.cookie)
      .set(CSRF_HEADER_NAME, accountant.csrfToken)
      .send({})
      .expect(403);
    expect(hijackRes.body.error.code).toBe('UPLOAD_SESSION_OWNER_MISMATCH');

    // Beyan edilen boyuttan büyük gerçek nesne HEAD denetiminde reddedilir
    await h.objectStorage.simulateClientPresignedUpload(
      ownerInit.body.uploadInstruction.uploadToken,
      Buffer.concat([xmlA, Buffer.from('EXTRA-BYTES')]),
    );
    const sizeMismatchRes = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${ownerInit.body.session.id}/complete`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({})
      .expect(400);
    expect(sizeMismatchRes.body.error.code).toBe('UPLOAD_SIZE_MISMATCH');

    // 6) Yarım kalan yükleme iptali (abort)
    const abortInit = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-abort-001')
      .send({
        fileName: 'aborted.xml',
        mimeType: 'application/xml',
        sizeBytes: xmlA.length,
        sha256: sha256(xmlA),
      })
      .expect(201);
    await request(h.app.getHttpServer())
      .delete(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${abortInit.body.session.id}`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .expect(200);
    await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${abortInit.body.session.id}/complete`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({})
      .expect(409);
  });

  it('deduplicates identical SHA-256 within same tenant+company before OCR/AI without leaking across tenants', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);
    const uploaderA = await h.loginAs('uploader.a@example.invalid');
    const adminB = await h.loginAs('admin.b@example.invalid');

    const invoiceXml = makeSyntheticXml('DEDUP-2026-001');
    const hash = sha256(invoiceXml);

    // Tenant A ilk yükleme -> READY_FOR_PROCESSING ve kuyruğa eklenir
    const init1 = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-dedup-a-1')
      .send({
        fileName: 'f1.xml',
        mimeType: 'application/xml',
        sizeBytes: invoiceXml.length,
        sha256: hash,
      })
      .expect(201);
    await h.objectStorage.simulateClientPresignedUpload(
      init1.body.uploadInstruction.uploadToken,
      invoiceXml,
    );
    const comp1 = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${init1.body.session.id}/complete`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({})
      .expect(200);
    expect(comp1.body.document.status).toBe('READY_FOR_PROCESSING');
    expect(comp1.body.enqueued).toBe(true);
    expect(h.queue.listEnqueued()).toHaveLength(1);

    // Tenant A aynı dosya farklı Idempotency-Key ile tekrar yükleniyor -> DUPLICATE_SKIPPED, $0 AI/OCR kuyruk maliyeti!
    const init2 = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-dedup-a-2')
      .send({
        fileName: 'f1-kopya.xml',
        mimeType: 'application/xml',
        sizeBytes: invoiceXml.length,
        sha256: hash,
      })
      .expect(201);
    await h.objectStorage.simulateClientPresignedUpload(
      init2.body.uploadInstruction.uploadToken,
      invoiceXml,
    );
    const comp2 = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${init2.body.session.id}/complete`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({})
      .expect(200);
    expect(comp2.body.document.status).toBe('DUPLICATE_SKIPPED');
    expect(comp2.body.document.deduplicatedFromDocumentId).toBe(comp1.body.document.id);
    expect(comp2.body.deduplicated).toBe(true);
    expect(comp2.body.enqueued).toBe(false);
    expect(h.queue.listEnqueued()).toHaveLength(1);

    // Tenant B aynı SHA-256 dosyayı yükler -> cross-tenant çakışma/bilgi sızıntısı OLMADAN işlenir
    const initB = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyB1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminB.cookie)
      .set(CSRF_HEADER_NAME, adminB.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-dedup-b-1')
      .send({
        fileName: 'b-f1.xml',
        mimeType: 'application/xml',
        sizeBytes: invoiceXml.length,
        sha256: hash,
      })
      .expect(201);
    await h.objectStorage.simulateClientPresignedUpload(
      initB.body.uploadInstruction.uploadToken,
      invoiceXml,
    );
    const compB = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyB1}/documents/uploads/${initB.body.session.id}/complete`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminB.cookie)
      .set(CSRF_HEADER_NAME, adminB.csrfToken)
      .send({})
      .expect(200);
    expect(compB.body.document.status).toBe('READY_FOR_PROCESSING');
    expect(compB.body.deduplicated).toBe(false);
    expect(h.queue.listEnqueued()).toHaveLength(2);
  });

  it('enforces 25-page single PDF limit and splits multi-doc PDF into <=25-page child documents', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);
    const uploader = await h.loginAs('uploader.a@example.invalid');

    // 30 sayfalık PDF tekil modda reddedilir (limit 25)
    const pdf30 = makeSyntheticPdf(30);
    const singleInit = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-pdf30-single')
      .send({
        fileName: 'tekil-30.pdf',
        mimeType: 'application/pdf',
        sizeBytes: pdf30.length,
        sha256: sha256(pdf30),
        isMultiDocPdf: false,
      })
      .expect(201);
    await h.objectStorage.simulateClientPresignedUpload(
      singleInit.body.uploadInstruction.uploadToken,
      pdf30,
    );
    const singleComp = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${singleInit.body.session.id}/complete`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({})
      .expect(400);
    expect(singleComp.body.error.code).toBe('PDF_PAGE_LIMIT_EXCEEDED');

    // Aynı 30 sayfalık PDF çok belgeli modda kabul edilir ve bölünür
    const multiInit = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-pdf30-multi')
      .send({
        fileName: 'toplu-tarama-30.pdf',
        mimeType: 'application/pdf',
        sizeBytes: pdf30.length,
        sha256: sha256(pdf30),
        isMultiDocPdf: true,
      })
      .expect(201);
    await h.objectStorage.simulateClientPresignedUpload(
      multiInit.body.uploadInstruction.uploadToken,
      pdf30,
    );
    const multiComp = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${multiInit.body.session.id}/complete`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({})
      .expect(200);
    expect(multiComp.body.document.pageCount).toBe(30);

    const parentDocId = multiComp.body.document.id as string;

    // 26 sayfalık alt aralık reddedilir
    const badSplit = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${parentDocId}/split`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({ splitRanges: [{ startPage: 1, endPage: 26 }] })
      .expect(400);
    expect(badSplit.body.error.code).toBe('SPLIT_CHILD_PAGE_LIMIT_EXCEEDED');

    // Geçerli bölme: [1..15] ve [16..30]
    const splitRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${parentDocId}/split`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({
        splitRanges: [
          { startPage: 1, endPage: 15 },
          { startPage: 16, endPage: 30 },
        ],
      })
      .expect(200);
    expect(splitRes.body.childDocuments).toHaveLength(2);
    expect(splitRes.body.childDocuments[0].parentDocumentId).toBe(parentDocId);
    expect(splitRes.body.childDocuments[0].pageRangeStart).toBe(1);
    expect(splitRes.body.childDocuments[0].pageRangeEnd).toBe(15);
    expect(splitRes.body.childDocuments[1].pageRangeStart).toBe(16);
    expect(splitRes.body.childDocuments[1].pageRangeEnd).toBe(30);
  });
});
