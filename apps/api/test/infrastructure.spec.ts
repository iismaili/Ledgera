import { describe, expect, it } from 'vitest';
import { assertIsolatedTestDatabaseUrl, assertValidTenantUuid } from '../src/database/test-db.js';
import { InMemoryQueueAdapter } from '../src/queue/in-memory-queue.adapter.js';

describe('API Infrastructure Guards', () => {
  it('allows only local _test databases in test DB isolation helper', () => {
    expect(
      assertIsolatedTestDatabaseUrl('postgresql://ledgera:pass@127.0.0.1:5432/ledgera_test'),
    ).toBe('ledgera_test');

    expect(() =>
      assertIsolatedTestDatabaseUrl('postgresql://ledgera:pass@127.0.0.1:5432/ledgera_prod'),
    ).toThrow(/izolasyon ihlali/i);

    expect(() =>
      assertIsolatedTestDatabaseUrl('postgresql://ledgera:pass@db.prod.internal:5432/ledgera_test'),
    ).toThrow(/izolasyon ihlali/i);
  });

  it('validates tenant UUID before RLS SET LOCAL context', () => {
    const valid = '11111111-1111-4111-8111-111111111111';
    expect(assertValidTenantUuid(valid)).toBe(valid);
    expect(() => assertValidTenantUuid("'; DROP TABLE tenants; --")).toThrow(/UUID/i);
  });

  it('deduplicates queue messages per tenant and idempotency key', async () => {
    const queue = new InMemoryQueueAdapter();
    const baseEnvelope = {
      schemaVersion: '1.0' as const,
      messageId: '22222222-2222-4222-8222-222222222222',
      eventType: 'document.parse.requested.v1' as const,
      occurredAt: '2026-12-14T12:00:00.000Z',
      correlationId: 'corr-queue-001',
      idempotencyKey: 'tenantA:doc1:parse:v1',
      tenantId: '11111111-1111-4111-8111-111111111111',
      companyId: '33333333-3333-4333-8333-333333333333',
      actorUserId: '44444444-4444-4444-8444-444444444444',
      payload: { documentId: '55555555-5555-4555-8555-555555555555' },
    };

    const first = await queue.enqueue(baseEnvelope);
    const duplicate = await queue.enqueue({
      ...baseEnvelope,
      messageId: '66666666-6666-4666-8666-666666666666',
    });

    expect(first.deduplicated).toBe(false);
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.messageId).toBe(first.messageId);
    expect(queue.listEnqueued()).toHaveLength(1);
  });
});
