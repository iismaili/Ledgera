import { randomBytes, randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { CORRELATION_ID_HEADER, correlationIdSchema } from '@ledgera/contracts';

export const TRACEPARENT_HEADER = 'traceparent';

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const ALL_ZERO_TRACE_ID = '00000000000000000000000000000000';
const ALL_ZERO_SPAN_ID = '0000000000000000';

export interface CorrelatedRequest extends Request {
  correlationId?: string;
  traceId?: string;
  spanId?: string;
}

export function parseOrCreateTraceContext(incomingHeader?: string): {
  traceId: string;
  spanId: string;
  traceparent: string;
} {
  const match = incomingHeader ? TRACEPARENT_RE.exec(incomingHeader.trim()) : null;
  const incomingTraceId = match?.[1]?.toLowerCase();
  const incomingParentSpanId = match?.[2]?.toLowerCase();

  const traceId =
    incomingTraceId && incomingTraceId !== ALL_ZERO_TRACE_ID
      ? incomingTraceId
      : randomBytes(16).toString('hex');
  const spanId = randomBytes(8).toString('hex');
  const safeSpanId =
    spanId === ALL_ZERO_SPAN_ID || spanId === incomingParentSpanId
      ? randomBytes(8).toString('hex')
      : spanId;

  return {
    traceId,
    spanId: safeSpanId,
    traceparent: `00-${traceId}-${safeSpanId}-01`,
  };
}

export function correlationIdMiddleware(
  req: CorrelatedRequest,
  res: Response,
  next: NextFunction,
): void {
  const incoming = req.header(CORRELATION_ID_HEADER);
  const parsed = incoming ? correlationIdSchema.safeParse(incoming) : null;
  const correlationId = parsed?.success ? parsed.data : randomUUID();
  const trace = parseOrCreateTraceContext(req.header(TRACEPARENT_HEADER));

  req.correlationId = correlationId;
  req.traceId = trace.traceId;
  req.spanId = trace.spanId;

  res.setHeader(CORRELATION_ID_HEADER, correlationId);
  res.setHeader(TRACEPARENT_HEADER, trace.traceparent);
  next();
}
