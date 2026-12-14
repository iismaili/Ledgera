import { describe, expect, it } from 'vitest';
import {
  MAX_PAGE_LIMIT,
  apiErrorResponseSchema,
  documentParsePayloadSchema,
  paginationQuerySchema,
  queueEventEnvelopeSchema,
} from '../src/index.js';

describe('@ledgera/contracts', () => {
  it('enforces pagination upper limit (OWASP API4)', () => {
    expect(paginationQuerySchema.parse({}).limit).toBe(20);
    expect(paginationQuerySchema.parse({ limit: '100' }).limit).toBe(MAX_PAGE_LIMIT);
    expect(() => paginationQuerySchema.parse({ limit: '101' })).toThrow();
    expect(() => paginationQuerySchema.parse({ limit: '0' })).toThrow();
  });

  it('validates standard API error envelope', () => {
    const parsed = apiErrorResponseSchema.parse({
      statusCode: 403,
      error: {
        code: 'FORBIDDEN_TENANT_SCOPE',
        message: 'Bu kaynağa erişim yetkiniz yok.',
        details: [],
      },
      correlationId: 'corr-12345678',
      timestamp: '2026-12-14T12:00:00.000Z',
      path: '/api/v1/documents/123',
    });
    expect(parsed.error.code).toBe('FORBIDDEN_TENANT_SCOPE');
  });

  it('validates versioned async queue event envelope and document payload', () => {
    const payload = documentParsePayloadSchema.parse({
      documentId: '11111111-1111-4111-8111-111111111111',
      storageBucket: 'ledgera-documents-dev',
      storageObjectKey: 'tenants/t1/companies/c1/doc.xml',
      sha256: 'a'.repeat(64),
      mimeType: 'application/xml',
    });

    const envelope = queueEventEnvelopeSchema.parse({
      schemaVersion: '1.0',
      messageId: '22222222-2222-4222-8222-222222222222',
      eventType: 'document.parse.requested.v1',
      occurredAt: '2026-12-14T12:00:00.000Z',
      correlationId: 'corr-98765432',
      idempotencyKey: 'tenant1:doc1:parse:v1',
      tenantId: '33333333-3333-4333-8333-333333333333',
      companyId: '44444444-4444-4444-8444-444444444444',
      actorUserId: '55555555-5555-4555-8555-555555555555',
      payload,
    });

    expect(envelope.schemaVersion).toBe('1.0');
    expect(envelope.eventType).toBe('document.parse.requested.v1');
  });
});
