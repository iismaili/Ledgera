import { randomUUID } from 'node:crypto';
import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import type { Response } from 'express';
import type { ApiErrorResponse } from '@ledgera/contracts';
import { StructuredLogger } from '@ledgera/logger';
import type { CorrelatedRequest } from './correlation-id.middleware.js';

@Catch()
export class GlobalHttpExceptionFilter implements ExceptionFilter {
  constructor(private readonly logger: StructuredLogger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<CorrelatedRequest>();
    const response = ctx.getResponse<Response>();

    const correlationId = request.correlationId ?? randomUUID();
    let statusCode = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'INTERNAL_SERVER_ERROR';
    let message = 'Beklenmeyen bir sunucu hatası oluştu.';
    const details: Array<{ field?: string; reason: string }> = [];

    if (exception instanceof HttpException) {
      statusCode = exception.getStatus();
      code = HttpStatus[statusCode] ?? `HTTP_${statusCode}`;
      const body = exception.getResponse();
      if (typeof body === 'string') {
        message = body;
      } else if (typeof body === 'object' && body !== null) {
        const record = body as Record<string, unknown>;
        if (typeof record.code === 'string') {
          code = record.code;
        }
        if (typeof record.retryAfterSeconds === 'number' && record.retryAfterSeconds > 0) {
          response.setHeader('Retry-After', String(Math.ceil(record.retryAfterSeconds)));
        }
        if (typeof record.message === 'string') {
          message = record.message;
        } else if (Array.isArray(record.message)) {
          message = 'İstek doğrulaması başarısız oldu.';
          for (const item of record.message) {
            if (typeof item === 'string') {
              details.push({ reason: item });
            }
          }
        }
      }
    } else {
      this.logger.error('İşlenmeyen sunucu hatası', {
        correlationId,
        method: request.method,
        path: request.url,
        statusCode,
        errorCode: code,
      });
    }

    const payload: ApiErrorResponse = {
      statusCode,
      error: {
        code,
        message,
        details,
      },
      correlationId,
      timestamp: new Date().toISOString(),
      path: request.originalUrl || request.url,
    };

    response.status(statusCode).json(payload);
  }
}
