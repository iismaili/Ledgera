import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import { StructuredLogger } from '@ledgera/logger';
import { AppModule } from './app.module.js';
import { correlationIdMiddleware } from './common/correlation-id.middleware.js';
import { GlobalHttpExceptionFilter } from './common/http-exception.filter.js';
import { ApiErrorResponseDto } from './health/health.dto.js';

export interface CreateApiAppOptions {
  corsAllowedOrigins?: string[];
  logger?: StructuredLogger;
}

export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Ledgera API')
    .setDescription(
      'Çok kiracılı akıllı muhasebe ve belge işleme otomasyonu REST API sözleşmesi (/api/v1).',
    )
    .setVersion('0.1.0')
    .addServer('/api/v1', 'v1 API kökü')
    .build();

  return SwaggerModule.createDocument(app, config, {
    extraModels: [ApiErrorResponseDto],
  });
}

export async function createApiApp(options: CreateApiAppOptions = {}): Promise<INestApplication> {
  const logger = options.logger ?? new StructuredLogger({ service: 'ledgera-api' });
  const app = await NestFactory.create(AppModule, { logger: false });

  app.setGlobalPrefix('api/v1');
  app.use(correlationIdMiddleware);

  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.removeHeader('X-Powered-By');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const allowedOrigins = options.corsAllowedOrigins ?? ['http://localhost:3000'];
  app.enableCors({
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(new Error('CORS_ORIGIN_NOT_ALLOWED'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'X-Correlation-Id'],
  });

  app.useGlobalFilters(new GlobalHttpExceptionFilter(logger));
  return app;
}
