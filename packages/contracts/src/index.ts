import { z } from 'zod';

export const API_VERSION = 'v1';
export const API_PREFIX = `/api/${API_VERSION}`;
export const CORRELATION_ID_HEADER = 'x-correlation-id';
export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;
export const EVENT_SCHEMA_VERSION = '1.0' as const;

export const correlationIdSchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/);

export const apiErrorDetailSchema = z.object({
  field: z.string().optional(),
  reason: z.string(),
});

export const apiErrorResponseSchema = z.object({
  statusCode: z.number().int().min(400).max(599),
  error: z.object({
    code: z.string().min(2),
    message: z.string().min(1),
    details: z.array(apiErrorDetailSchema).default([]),
  }),
  correlationId: correlationIdSchema,
  timestamp: z.string().datetime(),
  path: z.string().min(1),
});

export type ApiErrorResponse = z.infer<typeof apiErrorResponseSchema>;

export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  cursor: z.string().min(1).max(256).optional(),
});

export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

export const paginationMetaSchema = z.object({
  limit: z.number().int().min(1).max(MAX_PAGE_LIMIT),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
  totalCount: z.number().int().min(0).optional(),
});

export type PaginationMeta = z.infer<typeof paginationMetaSchema>;

export function createPaginatedResponseSchema<T extends z.ZodTypeAny>(itemSchema: T) {
  return z.object({
    data: z.array(itemSchema),
    meta: paginationMetaSchema,
    correlationId: correlationIdSchema,
  });
}

export const livenessResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.string(),
  version: z.string(),
  timestamp: z.string().datetime(),
  correlationId: correlationIdSchema,
});

export type LivenessResponse = z.infer<typeof livenessResponseSchema>;

export const dependencyStatusSchema = z.enum(['up', 'down', 'skipped']);

export const readinessResponseSchema = z.object({
  status: z.enum(['ready', 'degraded']),
  service: z.string(),
  version: z.string(),
  checks: z.object({
    database: dependencyStatusSchema,
    redis: dependencyStatusSchema,
    queue: dependencyStatusSchema,
  }),
  timestamp: z.string().datetime(),
  correlationId: correlationIdSchema,
});

export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;

export const queueEventTypeSchema = z.enum([
  'document.parse.requested.v1',
  'export.generate.requested.v1',
  'dsr.purge.requested.v1',
]);

export type QueueEventType = z.infer<typeof queueEventTypeSchema>;

export const documentParsePayloadSchema = z.object({
  documentId: z.string().uuid(),
  storageBucket: z.string().min(3),
  storageObjectKey: z.string().min(3).max(512),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  mimeType: z.enum(['application/xml', 'text/xml', 'application/pdf', 'image/png', 'image/jpeg']),
});

export const queueEventEnvelopeSchema = z.object({
  schemaVersion: z.literal(EVENT_SCHEMA_VERSION),
  messageId: z.string().uuid(),
  eventType: queueEventTypeSchema,
  occurredAt: z.string().datetime(),
  correlationId: correlationIdSchema,
  idempotencyKey: z.string().min(8).max(256),
  tenantId: z.string().uuid(),
  companyId: z.string().uuid(),
  actorUserId: z.string().uuid(),
  payload: z.record(z.string(), z.unknown()),
});

export type QueueEventEnvelope = z.infer<typeof queueEventEnvelopeSchema>;

export interface QueueEnqueueResult {
  messageId: string;
  idempotencyKey: string;
  accepted: boolean;
  deduplicated: boolean;
}

export interface QueuePort {
  enqueue(envelope: QueueEventEnvelope): Promise<QueueEnqueueResult>;
  isHealthy(): Promise<boolean>;
}
