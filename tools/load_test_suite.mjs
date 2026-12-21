#!/usr/bin/env node
/**
 * FAZ-12: Ledgera Gerçekçi Çok Kiracılı Yük, Spike, Soak, Chaos ve Kapasite Ölçüm Paketi.
 *
 * - %100 sentetik veri kullanır (gerçek kişi, VKN, belge veya üretim sırrı içermez).
 * - Gerçek derlenmiş NestJS uygulamasını (`apps/api/dist/app.factory.js`) loopback portta başlatır.
 * - API, upload, object storage, tenant cache, rate-limit, backpressure, queue broker kesintisi,
 *   DB failover ve hızlandırılmış soak (bellek kararlılığı) senaryolarını ölçer.
 */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { StructuredLogger } from '../packages/logger/dist/index.js';
import { createApiApp } from '../apps/api/dist/app.factory.js';
import { CryptoService } from '../apps/api/dist/auth/crypto.service.js';
import { InMemoryIdentityStore } from '../apps/api/dist/auth/identity.store.js';
import { RateLimitService } from '../apps/api/dist/auth/rate-limit.service.js';
import { InMemoryDocumentStore } from '../apps/api/dist/documents/document.store.js';
import { DeterministicSignatureScannerAdapter } from '../apps/api/dist/documents/security/malware-scanner.port.js';
import { InMemoryObjectStorageAdapter } from '../apps/api/dist/documents/storage/object-storage.port.js';
import { InMemoryQueueAdapter } from '../apps/api/dist/queue/in-memory-queue.adapter.js';
import { RESILIENCE_SERVICE_TOKEN } from '../apps/api/dist/common/resilience.service.js';
import { TENANT_CACHE_SERVICE_TOKEN } from '../apps/api/dist/common/tenant-cache.service.js';

const ORIGIN = 'https://loadtest.ledgera.invalid';
const PASSWORD = 'SyntheticLoadPass!2026#Safe';

function percentile(values, pct) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * pct) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarizeLatencies(values, durationSec) {
  const avg = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  return {
    count: values.length,
    avgMs: Number(avg.toFixed(2)),
    p50Ms: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    maxMs: values.length ? Number(Math.max(...values).toFixed(2)) : 0,
    throughputRps: durationSec > 0 ? Number((values.length / durationSec).toFixed(2)) : 0,
  };
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeXml(id) {
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><Invoice><ID>${id}</ID><PayableAmount>2400.00</PayableAmount></Invoice>`,
    'utf8',
  );
}

function uuidFor(prefixHex, n) {
  return `${prefixHex}-1111-4111-8111-${String(n).padStart(12, '0')}`;
}

async function seedTenants(identityStore, crypto, tenantCount) {
  const now = new Date('2026-12-21T08:00:00.000Z');
  const passwordHash = await crypto.hash(PASSWORD);
  const seeded = [];

  for (let i = 1; i <= tenantCount; i += 1) {
    const tenantId = uuidFor('10000000', i);
    const companyId = uuidFor('20000000', i);
    const userId = uuidFor('30000000', i);
    const email = `load.tenant${i}@example.invalid`;
    const isHeavySmmm = i <= 2;

    await identityStore.createTenant({
      id: tenantId,
      slug: `load-tenant-${i}`,
      name: isHeavySmmm ? `Sentetik Büyük SMMM Ofisi ${i}` : `Sentetik KOBİ ${i}`,
      status: 'ACTIVE',
      dataResidencyRegion: 'tr-istanbul',
      planCode: isHeavySmmm ? 'mvp1_smmm_pro' : 'mvp0_xml_only',
      monthlyAiDocQuota: isHeavySmmm ? 2000 : 100,
      dailyAiHardBudgetUsd: isHeavySmmm ? '25.00' : '2.00',
      externalAiEnabled: isHeavySmmm,
      createdAt: now,
      updatedAt: now,
    });

    await identityStore.createCompany({
      id: companyId,
      tenantId,
      code: `COMP${String(i).padStart(3, '0')}`,
      legalName: `Sentetik Firma ${i} A.Ş.`,
      taxNumber: `${String(1000000000 + i)}`,
      defaultCurrency: 'TRY',
      activeFiscalPeriodYm: '2026-12',
      approvalThreshold: '50000.00',
      monthlyAiDocQuotaOverride: null,
      externalAiEnabledOverride: null,
      legalHold: false,
      retentionUntil: null,
      processingRestricted: false,
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    });

    await identityStore.createUser({
      id: userId,
      email,
      fullName: `Sentetik Kullanıcı ${i}`,
      passwordHash,
      status: 'ACTIVE',
      mfaEnabled: false,
      mfaSecretEncrypted: null,
      mfaKeyVersion: 1,
      mfaRecoveryCodeHashes: [],
      processingRestricted: false,
      failedLoginCount: 0,
      lockedUntil: null,
      anonymizedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    await identityStore.upsertTenantMembership({
      id: uuidFor('40000000', i),
      tenantId,
      userId,
      role: 'TENANT_ADMIN',
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    });

    await identityStore.upsertCompanyMembership({
      id: uuidFor('50000000', i),
      tenantId,
      companyId,
      userId,
      role: 'APPROVER',
      maxApprovalAmount: null,
      canExportApproved: true,
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    });

    seeded.push({ index: i, tenantId, companyId, userId, email, isHeavySmmm });
  }

  return seeded;
}

async function login(baseUrl, email) {
  const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!res.ok) {
    throw new Error(`Login başarısız (${email}): HTTP ${res.status}`);
  }
  const setCookie = res.headers.get('set-cookie') ?? '';
  const cookie = setCookie.split(';')[0];
  const body = await res.json();
  return { cookie, csrfToken: body.csrfToken };
}

async function main() {
  const identityStore = new InMemoryIdentityStore();
  const documentStore = new InMemoryDocumentStore();
  const objectStorage = new InMemoryObjectStorageAdapter();
  const malwareScanner = new DeterministicSignatureScannerAdapter();
  const queue = new InMemoryQueueAdapter();
  const crypto = new CryptoService({
    encryptionSecret: 'synthetic-load-aead-encryption-secret-32-chars-min',
  });
  const rateLimit = new RateLimitService();

  const tenants = await seedTenants(identityStore, crypto, 10);

  const app = await createApiApp({
    corsAllowedOrigins: [ORIGIN],
    logger: new StructuredLogger({ service: 'ledgera-api-load', level: 'error', sink: () => {} }),
    identityStore,
    documentStore,
    objectStorage,
    malwareScanner,
    queueAdapter: queue,
    cryptoService: crypto,
    rateLimitService: rateLimit,
    resilienceConfig: {
      apiIpRateLimit: { limit: 20_000, windowMs: 60_000 },
      apiTenantRateLimit: { limit: 5_000, windowMs: 60_000 },
      uploadTenantRateLimit: { limit: 1_000, windowMs: 60_000 },
      maxGlobalInFlightHeavy: 64,
      maxTenantInFlightHeavy: 16,
      maxQueueDepthBeforeBackpressure: 2_000,
    },
  });

  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;
  const cacheService = app.get(TENANT_CACHE_SERVICE_TOKEN);
  const resilienceService = app.get(RESILIENCE_SERVICE_TOKEN);

  const memStartMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
  const heapStartMb = Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2));

  try {
    // 1. Oturum açma (10 tenant)
    const sessions = [];
    for (const t of tenants) {
      const sess = await login(baseUrl, t.email);
      sessions.push({ ...t, ...sess });
    }

    // 2. Upload + Object Storage + Queue Ingestion Kapasite Testi (80 sentetik belge, Pareto dağılımlı)
    const uploadInitLatencies = [];
    const storagePutLatencies = [];
    const uploadCompleteLatencies = [];
    let uploadErrors = 0;
    let totalUploadedBytes = 0;

    const uploadStart = performance.now();
    const uploadTasks = [];
    for (let i = 0; i < 80; i += 1) {
      // Pareto dağılımı: %50 trafik ilk 2 büyük SMMM ofisinden, %50 diğer 8 tenanttan
      const s = i % 2 === 0 ? sessions[i % 2] : sessions[2 + (i % 8)];
      uploadTasks.push({ s, seq: i + 1 });
    }

    // 8 eşzamanlı dalga halinde yürüt
    const CONCURRENCY = 8;
    for (let offset = 0; offset < uploadTasks.length; offset += CONCURRENCY) {
      const wave = uploadTasks.slice(offset, offset + CONCURRENCY);
      await Promise.all(
        wave.map(async ({ s, seq }) => {
          const xml = makeXml(`SYN2026LOAD${String(seq).padStart(5, '0')}`);
          const digest = sha256(xml);
          totalUploadedBytes += xml.length;

          const t0 = performance.now();
          const initRes = await fetch(
            `${baseUrl}/api/v1/companies/${s.companyId}/documents/uploads/init`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                origin: ORIGIN,
                cookie: s.cookie,
                'x-csrf-token': s.csrfToken,
                'idempotency-key': `load-upload-${s.tenantId}-${seq}`,
              },
              body: JSON.stringify({
                fileName: `fatura-load-${seq}.xml`,
                mimeType: 'application/xml',
                sizeBytes: xml.length,
                sha256: digest,
              }),
            },
          );
          uploadInitLatencies.push(performance.now() - t0);
          if (!initRes.ok) {
            uploadErrors += 1;
            return;
          }
          const initBody = await initRes.json();

          const tPut = performance.now();
          await objectStorage.simulateClientPresignedUpload(
            initBody.uploadInstruction.uploadToken,
            xml,
          );
          storagePutLatencies.push(performance.now() - tPut);

          const tComp = performance.now();
          const compRes = await fetch(
            `${baseUrl}/api/v1/companies/${s.companyId}/documents/uploads/${initBody.session.id}/complete`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                origin: ORIGIN,
                cookie: s.cookie,
                'x-csrf-token': s.csrfToken,
              },
              body: JSON.stringify({}),
            },
          );
          uploadCompleteLatencies.push(performance.now() - tComp);
          if (!compRes.ok) {
            uploadErrors += 1;
          }
        }),
      );
    }
    const uploadElapsedSec = (performance.now() - uploadStart) / 1000;

    // 3. API Liste + Cursor Pagination + Tenant Cache Kapasite Testi (300 istek)
    const apiReadLatencies = [];
    let apiReadErrors = 0;
    let crossTenantLeaks = 0;
    const readStart = performance.now();

    for (let wave = 0; wave < 30; wave += 1) {
      await Promise.all(
        sessions.map(async (s) => {
          const t0 = performance.now();
          const res = await fetch(
            `${baseUrl}/api/v1/companies/${s.companyId}/documents?limit=5&status=READY_FOR_PROCESSING`,
            { headers: { cookie: s.cookie } },
          );
          apiReadLatencies.push(performance.now() - t0);
          if (!res.ok) {
            apiReadErrors += 1;
            return;
          }
          const body = await res.json();
          const expectedPrefix = `tenants/${s.tenantId}/companies/${s.companyId}/`;
          for (const doc of body.documents ?? []) {
            if (
              doc.companyId !== s.companyId ||
              !String(doc.storageObjectKey ?? '').startsWith(expectedPrefix)
            ) {
              crossTenantLeaks += 1;
            }
          }
        }),
      );
    }
    const readElapsedSec = (performance.now() - readStart) / 1000;

    // 4. Hızlandırılmış Soak + Spike Testi (10 dalga x 40 istek = 400 istek; 5. dalgada 5x spike)
    const soakLatencies = [];
    let soakErrors = 0;
    const soakStart = performance.now();
    for (let wave = 1; wave <= 10; wave += 1) {
      const waveSize = wave === 5 ? 100 : 30; // Dalga 5: ani trafik artışı (spike)
      const batch = Array.from(
        { length: waveSize },
        (_, idx) => sessions[(wave + idx) % sessions.length],
      );
      await Promise.all(
        batch.map(async (s) => {
          const t0 = performance.now();
          const res = await fetch(`${baseUrl}/api/v1/companies/${s.companyId}/documents?limit=10`, {
            headers: { cookie: s.cookie },
          });
          soakLatencies.push(performance.now() - t0);
          if (!res.ok) {
            soakErrors += 1;
          }
        }),
      );
    }
    const soakElapsedSec = (performance.now() - soakStart) / 1000;

    // 5. Chaos: Queue Broker Kesintisi + DB Failover + Kurtarma Doğrulaması
    queue.setHealthy(false);
    const brokerOutageReady = await fetch(`${baseUrl}/api/v1/health/ready`);
    const sampleXml = makeXml('SYN2026CHAOS01');
    const brokerOutageUpload = await fetch(
      `${baseUrl}/api/v1/companies/${sessions[0].companyId}/documents/uploads/init`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          cookie: sessions[0].cookie,
          'x-csrf-token': sessions[0].csrfToken,
          'idempotency-key': 'chaos-broker-outage-1',
        },
        body: JSON.stringify({
          fileName: 'chaos.xml',
          mimeType: 'application/xml',
          sizeBytes: sampleXml.length,
          sha256: sha256(sampleXml),
        }),
      },
    );
    queue.setHealthy(true);

    resilienceService.setDegradationFlags({ databaseReadOnly: true });
    const dbRoRead = await fetch(
      `${baseUrl}/api/v1/companies/${sessions[0].companyId}/documents?limit=5`,
      { headers: { cookie: sessions[0].cookie } },
    );
    const dbRoWrite = await fetch(
      `${baseUrl}/api/v1/companies/${sessions[0].companyId}/documents/uploads/init`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          cookie: sessions[0].cookie,
          'x-csrf-token': sessions[0].csrfToken,
          'idempotency-key': 'chaos-db-ro-1',
        },
        body: JSON.stringify({
          fileName: 'chaos-ro.xml',
          mimeType: 'application/xml',
          sizeBytes: sampleXml.length,
          sha256: sha256(sampleXml),
        }),
      },
    );
    resilienceService.setDegradationFlags({ databaseAvailable: false, databaseReadOnly: false });
    const dbDownRead = await fetch(
      `${baseUrl}/api/v1/companies/${sessions[0].companyId}/documents?limit=5`,
      { headers: { cookie: sessions[0].cookie } },
    );
    resilienceService.setDegradationFlags({ databaseAvailable: true });
    const recoveredReady = await fetch(`${baseUrl}/api/v1/health/ready`);

    const memEndMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
    const heapEndMb = Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2));
    const cacheMetrics = cacheService.getMetrics();
    const queueLag = queue.getLagSnapshot();
    const resilienceMetrics = resilienceService.getMetrics();

    const report = {
      timestamp: new Date().toISOString(),
      environment: {
        nodeVersion: process.version,
        tenants: tenants.length,
        dataMode: 'synthetic-in-memory-store-loopback-http',
      },
      apiReadList: {
        ...summarizeLatencies(apiReadLatencies, readElapsedSec),
        errorCount: apiReadErrors,
        errorRatePct: Number(((apiReadErrors / apiReadLatencies.length) * 100).toFixed(4)),
        nfrP95TargetMs: 300,
        nfrP99TargetMs: 800,
        meetsNfr:
          percentile(apiReadLatencies, 0.95) <= 300 &&
          percentile(apiReadLatencies, 0.99) <= 800 &&
          apiReadErrors === 0,
      },
      uploadAndStorage: {
        init: summarizeLatencies(uploadInitLatencies, uploadElapsedSec),
        objectStoragePut: summarizeLatencies(storagePutLatencies, uploadElapsedSec),
        complete: summarizeLatencies(uploadCompleteLatencies, uploadElapsedSec),
        totalDocuments: 80,
        totalBytes: totalUploadedBytes,
        errorCount: uploadErrors,
        nfrUploadAcceptP95TargetMs: 1500,
        meetsNfr:
          percentile(uploadInitLatencies, 0.95) <= 1500 &&
          percentile(uploadCompleteLatencies, 0.95) <= 1500 &&
          uploadErrors === 0,
      },
      soakAndSpike: {
        ...summarizeLatencies(soakLatencies, soakElapsedSec),
        errorCount: soakErrors,
        rssStartMb: memStartMb,
        rssEndMb: memEndMb,
        rssDeltaMb: Number((memEndMb - memStartMb).toFixed(2)),
        heapStartMb,
        heapEndMb,
        heapDeltaMb: Number((heapEndMb - heapStartMb).toFixed(2)),
        crossTenantLeaks,
      },
      chaosResilience: {
        brokerOutageReadyStatus: brokerOutageReady.status,
        brokerOutageUploadStatus: brokerOutageUpload.status,
        dbReadOnlyReadStatus: dbRoRead.status,
        dbReadOnlyWriteStatus: dbRoWrite.status,
        dbFullOutageReadStatus: dbDownRead.status,
        recoveredReadyStatus: recoveredReady.status,
        allPassed:
          brokerOutageReady.status === 503 &&
          brokerOutageUpload.status === 503 &&
          dbRoRead.status === 200 &&
          dbRoWrite.status === 503 &&
          dbDownRead.status === 503 &&
          recoveredReady.status === 200,
      },
      cacheMetrics,
      queueLag,
      resilienceMetrics,
    };

    console.log(JSON.stringify(report, null, 2));

    if (
      !report.apiReadList.meetsNfr ||
      !report.uploadAndStorage.meetsNfr ||
      report.soakAndSpike.crossTenantLeaks > 0 ||
      report.soakAndSpike.errorCount > 0 ||
      !report.chaosResilience.allPassed
    ) {
      console.error('HATA: Yük/dayanıklılık kapılarından biri başarısız oldu.');
      process.exit(1);
    }
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  console.error('Yük testi hatası:', err instanceof Error ? err.message : err);
  process.exit(1);
});
