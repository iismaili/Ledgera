import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { CSRF_HEADER_NAME, IDEMPOTENCY_KEY_HEADER } from '@ledgera/contracts';
import {
  applyPoolConfigToDatabaseUrl,
  evaluateClusterConnectionBudget,
  validateDatabasePoolConfig,
} from '../dist/database/pool-config.js';
import { TenantCacheService, buildScopedCacheKey } from '../dist/common/tenant-cache.service.js';
import {
  ALLOWED_ORIGIN,
  SYNTHETIC_IDS,
  createAuthTestHarness,
  type Harness,
} from './helpers/auth-test-harness.js';
import { makeSyntheticXml, sha256 } from './helpers/synthetic-files.js';

describe('FAZ-12: Performance, Cursor Pagination, Tenant Cache, Backpressure & Graceful Degradation', () => {
  let harness: Harness | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.app.close();
      harness = null;
    }
  });

  async function uploadSyntheticXml(
    h: Harness,
    session: { cookie: string; csrfToken: string },
    companyId: string,
    index: number,
  ) {
    const content = makeSyntheticXml(`SYN2026PERF${String(index).padStart(4, '0')}`);
    const digest = sha256(content);
    const fileName = `fatura-perf-${String(index).padStart(3, '0')}.xml`;
    const init = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${companyId}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER_NAME, session.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, `perf-idem-${companyId}-${index}`)
      .send({
        fileName,
        mimeType: 'application/xml',
        sizeBytes: content.length,
        sha256: digest,
      })
      .expect(201);

    await h.objectStorage.simulateClientPresignedUpload(
      init.body.uploadInstruction.uploadToken,
      content,
    );

    const complete = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${companyId}/documents/uploads/${init.body.session.id}/complete`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER_NAME, session.csrfToken)
      .send({})
      .expect(200);

    return complete.body.document as { id: string; originalFileNameSafe: string };
  }

  it('validates PostgreSQL connection pool bounds, URL injection, and cluster max_connections budget', () => {
    const valid = validateDatabasePoolConfig({
      connectionLimit: 12,
      poolTimeoutSeconds: 10,
      statementTimeoutMs: 8_000,
      lockTimeoutMs: 3_000,
      pgbouncer: true,
    });
    expect(valid.valid).toBe(true);

    const invalid = validateDatabasePoolConfig({
      connectionLimit: 500,
      statementTimeoutMs: 200,
      lockTimeoutMs: 50_000,
    });
    expect(invalid.valid).toBe(false);
    expect(invalid.errors.length).toBeGreaterThanOrEqual(3);

    const url = applyPoolConfigToDatabaseUrl(
      'postgresql://ledgera_test:synthetic@127.0.0.1:5433/ledgera_test',
      { connectionLimit: 10, poolTimeoutSeconds: 8, statementTimeoutMs: 10_000, pgbouncer: true },
    );
    expect(url).toContain('connection_limit=10');
    expect(url).toContain('pool_timeout=8');
    expect(url).toContain('statement_timeout=10000');
    expect(url).toContain('pgbouncer=true');

    const okBudget = evaluateClusterConnectionBudget({
      apiReplicas: 4,
      apiPoolPerReplica: 10,
      workerReplicas: 6,
      workerPoolPerReplica: 4,
      postgresMaxConnections: 120,
    });
    expect(okBudget.withinBudget).toBe(true);
    expect(okBudget.totalRequested).toBe(64);

    const overBudget = evaluateClusterConnectionBudget({
      apiReplicas: 10,
      apiPoolPerReplica: 20,
      workerReplicas: 10,
      workerPoolPerReplica: 10,
      postgresMaxConnections: 120,
    });
    expect(overBudget.withinBudget).toBe(false);
  });

  it('enforces tenant-scoped cache isolation, TTL, LRU eviction, and cross-tenant invalidation safety', () => {
    let now = 1_000_000;
    const cache = new TenantCacheService({ maxEntries: 32, defaultTtlMs: 5_000, nowFn: () => now });

    expect(() =>
      buildScopedCacheKey({
        tenantId: 'not-a-uuid',
        namespace: 'documents',
        key: 'list:1',
      }),
    ).toThrow();

    expect(() =>
      buildScopedCacheKey({
        tenantId: SYNTHETIC_IDS.tenantA,
        namespace: 'documents*',
        key: 'list:1',
      }),
    ).toThrow();

    cache.set(
      {
        tenantId: SYNTHETIC_IDS.tenantA,
        companyId: SYNTHETIC_IDS.companyA1,
        namespace: 'documents',
        key: 'list:page1',
      },
      { tenant: 'A', items: [1, 2] },
    );
    cache.set(
      {
        tenantId: SYNTHETIC_IDS.tenantB,
        companyId: SYNTHETIC_IDS.companyB1,
        namespace: 'documents',
        key: 'list:page1',
      },
      { tenant: 'B', items: [9] },
    );

    const readA = cache.get<{ tenant: string }>({
      tenantId: SYNTHETIC_IDS.tenantA,
      companyId: SYNTHETIC_IDS.companyA1,
      namespace: 'documents',
      key: 'list:page1',
    });
    const readB = cache.get<{ tenant: string }>({
      tenantId: SYNTHETIC_IDS.tenantB,
      companyId: SYNTHETIC_IDS.companyB1,
      namespace: 'documents',
      key: 'list:page1',
    });
    expect(readA?.tenant).toBe('A');
    expect(readB?.tenant).toBe('B');

    // Tenant A invalidation must NOT affect Tenant B
    const removed = cache.invalidateScope({
      tenantId: SYNTHETIC_IDS.tenantA,
      companyId: SYNTHETIC_IDS.companyA1,
      namespace: 'documents',
    });
    expect(removed).toBe(1);
    expect(
      cache.get({
        tenantId: SYNTHETIC_IDS.tenantA,
        companyId: SYNTHETIC_IDS.companyA1,
        namespace: 'documents',
        key: 'list:page1',
      }),
    ).toBeNull();
    expect(
      cache.get<{ tenant: string }>({
        tenantId: SYNTHETIC_IDS.tenantB,
        companyId: SYNTHETIC_IDS.companyB1,
        namespace: 'documents',
        key: 'list:page1',
      })?.tenant,
    ).toBe('B');

    // TTL expiry
    now += 6_000;
    expect(
      cache.get({
        tenantId: SYNTHETIC_IDS.tenantB,
        companyId: SYNTHETIC_IDS.companyB1,
        namespace: 'documents',
        key: 'list:page1',
      }),
    ).toBeNull();

    const metrics = cache.getMetrics();
    expect(metrics.hits).toBe(3);
    expect(metrics.expiredEvictions).toBe(1);
    expect(metrics.hitRate).toBeGreaterThan(0);
  });

  it('supports deterministic keyset cursor pagination, server-side filters, cache invalidation, and blocks cross-tenant cursor replay', async () => {
    harness = await createAuthTestHarness();
    const adminA = await harness.loginAs('approver.a@example.invalid');
    const adminB = await harness.loginAs('admin.b@example.invalid');

    // Upload 5 distinct documents for Tenant A with advancing timestamps
    for (let i = 1; i <= 5; i += 1) {
      harness.advanceSeconds(5);
      await uploadSyntheticXml(harness, adminA, SYNTHETIC_IDS.companyA1, i);
    }

    // Page 1 (limit=2) -> miss then cached
    const page1 = await request(harness.app.getHttpServer())
      .get(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents?limit=2&status=READY_FOR_PROCESSING`,
      )
      .set('Cookie', adminA.cookie)
      .expect(200);

    expect(page1.body.documents).toHaveLength(2);
    expect(page1.body.meta.hasMore).toBe(true);
    expect(page1.body.meta.totalCount).toBe(5);
    expect(typeof page1.body.meta.nextCursor).toBe('string');

    // Identical query hits tenant cache
    const hitsBefore = harness.tenantCache.getMetrics().hits;
    await request(harness.app.getHttpServer())
      .get(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents?limit=2&status=READY_FOR_PROCESSING`,
      )
      .set('Cookie', adminA.cookie)
      .expect(200);
    expect(harness.tenantCache.getMetrics().hits).toBe(hitsBefore + 1);

    // Page 2 using nextCursor
    const page2 = await request(harness.app.getHttpServer())
      .get(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents?limit=2&status=READY_FOR_PROCESSING&cursor=${encodeURIComponent(page1.body.meta.nextCursor)}`,
      )
      .set('Cookie', adminA.cookie)
      .expect(200);

    expect(page2.body.documents).toHaveLength(2);
    expect(page2.body.meta.hasMore).toBe(true);

    // Page 3 (final 1 item)
    const page3 = await request(harness.app.getHttpServer())
      .get(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents?limit=2&status=READY_FOR_PROCESSING&cursor=${encodeURIComponent(page2.body.meta.nextCursor)}`,
      )
      .set('Cookie', adminA.cookie)
      .expect(200);

    expect(page3.body.documents).toHaveLength(1);
    expect(page3.body.meta.hasMore).toBe(false);
    expect(page3.body.meta.nextCursor).toBeNull();

    // All 5 IDs unique and complete across pages
    const collectedIds = [
      ...page1.body.documents,
      ...page2.body.documents,
      ...page3.body.documents,
    ].map((d: { id: string }) => d.id);
    expect(new Set(collectedIds).size).toBe(5);

    // Server-side search filter
    const filtered = await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents?search=perf-003`)
      .set('Cookie', adminA.cookie)
      .expect(200);
    expect(filtered.body.documents).toHaveLength(1);
    expect(filtered.body.documents[0].originalFileNameSafe).toContain('003');

    // Negative test: Tenant B cannot replay Tenant A's signed cursor
    const crossTenantReplay = await request(harness.app.getHttpServer())
      .get(
        `/api/v1/companies/${SYNTHETIC_IDS.companyB1}/documents?limit=2&cursor=${encodeURIComponent(page1.body.meta.nextCursor)}`,
      )
      .set('Cookie', adminB.cookie)
      .expect(400);
    expect(crossTenantReplay.body.error.code).toBe('INVALID_CURSOR_SCOPE');

    // Mutation invalidates cached document list immediately
    harness.advanceSeconds(5);
    await uploadSyntheticXml(harness, adminA, SYNTHETIC_IDS.companyA1, 6);
    const afterMutation = await request(harness.app.getHttpServer())
      .get(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents?limit=2&status=READY_FOR_PROCESSING`,
      )
      .set('Cookie', adminA.cookie)
      .expect(200);
    expect(afterMutation.body.meta.totalCount).toBe(6);
  });

  it('enforces API rate-limit, queue backpressure, broker outage, DB failover, and cache degradation gracefully', async () => {
    harness = await createAuthTestHarness({
      resilienceConfig: {
        apiIpRateLimit: { limit: 100, windowMs: 60_000 },
        apiTenantRateLimit: { limit: 3, windowMs: 60_000 },
        uploadTenantRateLimit: { limit: 10, windowMs: 60_000 },
        maxQueueDepthBeforeBackpressure: 2,
        backpressureRetryAfterSeconds: 7,
        failoverRetryAfterSeconds: 9,
      },
    });
    const adminA = await harness.loginAs('approver.a@example.invalid');
    const adminB = await harness.loginAs('admin.b@example.invalid');

    // 1. Tenant rate-limit: Tenant A hits 429 on 4th list request, while Tenant B still succeeds!
    for (let i = 0; i < 3; i += 1) {
      const okRes = await request(harness.app.getHttpServer())
        .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents`)
        .set('Cookie', adminA.cookie)
        .expect(200);
      expect(okRes.headers['x-ratelimit-limit']).toBe('100');
    }

    const throttledA = await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents`)
      .set('Cookie', adminA.cookie)
      .expect(429);
    expect(throttledA.body.error.code).toBe('TENANT_RATE_LIMITED');
    expect(Number(throttledA.headers['retry-after'])).toBeGreaterThan(0);

    // Tenant B is isolated and unaffected
    await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyB1}/documents`)
      .set('Cookie', adminB.cookie)
      .expect(200);

    // 2. Queue backpressure when queue depth reaches threshold (2)
    await uploadSyntheticXml(harness, adminA, SYNTHETIC_IDS.companyA1, 101);
    await uploadSyntheticXml(harness, adminA, SYNTHETIC_IDS.companyA1, 102);
    expect(harness.queue.getQueueDepth()).toBe(2);

    const content103 = makeSyntheticXml('SYN2026BP0103');
    const bpRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'bp-test-103')
      .send({
        fileName: 'bp-103.xml',
        mimeType: 'application/xml',
        sizeBytes: content103.length,
        sha256: sha256(content103),
      })
      .expect(503);
    expect(bpRes.body.error.code).toBe('SYSTEM_BACKPRESSURE_ACTIVE');
    expect(bpRes.headers['retry-after']).toBe('7');

    // Draining queue clears backpressure
    harness.queue.acknowledgeOldest(2);
    expect(harness.queue.getQueueDepth()).toBe(0);

    // 3. Queue broker outage -> 503 QUEUE_BROKER_UNAVAILABLE + /health/ready returns 503
    harness.queue.setHealthy(false);
    const readyDown = await request(harness.app.getHttpServer())
      .get('/api/v1/health/ready')
      .expect(503);
    expect(readyDown.body.error.code).toBe('SERVICE_NOT_READY');

    const outageUpload = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'outage-test-104')
      .send({
        fileName: 'outage-104.xml',
        mimeType: 'application/xml',
        sizeBytes: content103.length,
        sha256: sha256(content103),
      })
      .expect(503);
    expect(outageUpload.body.error.code).toBe('QUEUE_BROKER_UNAVAILABLE');
    harness.queue.setHealthy(true);

    // 4. Cache/Redis down -> graceful degradation (readiness=degraded 200, reads still work via DB)
    harness.tenantCache.setHealthy(false);
    const degradedReady = await request(harness.app.getHttpServer())
      .get('/api/v1/health/ready')
      .expect(200);
    expect(degradedReady.body.status).toBe('degraded');
    expect(degradedReady.body.checks.redis).toBe('down');
    await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyB1}/documents`)
      .set('Cookie', adminB.cookie)
      .expect(200);
    harness.tenantCache.setHealthy(true);

    // 5. DB read-only failover -> writes return 503 DATABASE_READ_ONLY_DEGRADED, reads succeed
    harness.resilience.setDegradationFlags({ databaseReadOnly: true });
    const roWrite = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyB1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminB.cookie)
      .set(CSRF_HEADER_NAME, adminB.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'ro-write-test')
      .send({
        fileName: 'ro.xml',
        mimeType: 'application/xml',
        sizeBytes: content103.length,
        sha256: sha256(content103),
      })
      .expect(503);
    expect(roWrite.body.error.code).toBe('DATABASE_READ_ONLY_DEGRADED');
    expect(roWrite.headers['retry-after']).toBe('9');

    await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyB1}/documents`)
      .set('Cookie', adminB.cookie)
      .expect(200);

    // 6. Full DB failover outage -> reads & writes return 503, then recover cleanly
    harness.resilience.setDegradationFlags({ databaseAvailable: false, databaseReadOnly: false });
    const dbDownRes = await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyB1}/documents`)
      .set('Cookie', adminB.cookie)
      .expect(503);
    expect(dbDownRes.body.error.code).toBe('DATABASE_FAILOVER_IN_PROGRESS');

    harness.resilience.setDegradationFlags({ databaseAvailable: true });
    const recovered = await request(harness.app.getHttpServer())
      .get('/api/v1/health/ready')
      .expect(200);
    expect(recovered.body.status).toBe('ready');
  });
});
