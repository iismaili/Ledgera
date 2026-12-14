import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CORRELATION_ID_HEADER,
  apiErrorResponseSchema,
  livenessResponseSchema,
  readinessResponseSchema,
} from '@ledgera/contracts';
import { buildOpenApiDocument, createApiApp } from '../dist/app.factory.js';

describe('API Contract & OpenAPI Suite (/api/v1)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createApiApp({
      corsAllowedOrigins: ['http://localhost:3000'],
    });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('exposes valid OpenAPI 3.0 document with versioned health endpoints and error schema', () => {
    const doc = buildOpenApiDocument(app);
    expect(doc.openapi.startsWith('3.')).toBe(true);
    expect(doc.info.title).toBe('Ledgera API');
    expect(doc.paths['/api/v1/health/live']).toBeDefined();
    expect(doc.paths['/api/v1/health/ready']).toBeDefined();
    expect(doc.components?.schemas?.ApiErrorResponseDto).toBeDefined();
  });

  it('serves GET /api/v1/health/live matching contract schema and echoes X-Correlation-Id', async () => {
    const customCorrelationId = 'corr-contract-test-001';
    const res = await request(app.getHttpServer())
      .get('/api/v1/health/live')
      .set(CORRELATION_ID_HEADER, customCorrelationId)
      .expect(200);

    expect(res.headers[CORRELATION_ID_HEADER]).toBe(customCorrelationId);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['x-powered-by']).toBeUndefined();

    const parsed = livenessResponseSchema.parse(res.body);
    expect(parsed.status).toBe('ok');
    expect(parsed.correlationId).toBe(customCorrelationId);
  });

  it('serves GET /api/v1/health/ready matching readiness contract', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health/ready').expect(200);

    expect(typeof res.headers[CORRELATION_ID_HEADER]).toBe('string');
    const parsed = readinessResponseSchema.parse(res.body);
    expect(parsed.status).toBe('ready');
    expect(parsed.checks.queue).toBe('up');
  });

  it('returns standard API error envelope without stack traces on unknown routes', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/does-not-exist').expect(404);

    const parsed = apiErrorResponseSchema.parse(res.body);
    expect(parsed.statusCode).toBe(404);
    expect(parsed.path).toBe('/api/v1/does-not-exist');
    expect(JSON.stringify(res.body)).not.toContain('node_modules');
    expect(JSON.stringify(res.body)).not.toContain('at ');
  });

  it('replaces invalid incoming correlation ID with a safe server-generated UUID', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/health/live')
      .set(CORRELATION_ID_HEADER, '<script>alert(1)</script>')
      .expect(200);

    const headerValue = res.headers[CORRELATION_ID_HEADER];
    expect(headerValue).toBeDefined();
    expect(headerValue).not.toContain('<script>');
  });
});
