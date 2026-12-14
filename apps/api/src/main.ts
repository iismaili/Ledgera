import 'reflect-metadata';
import { SwaggerModule } from '@nestjs/swagger';
import { parseApiConfig } from '@ledgera/config';
import { StructuredLogger } from '@ledgera/logger';
import { buildOpenApiDocument, createApiApp } from './app.factory.js';

async function bootstrap(): Promise<void> {
  const config = parseApiConfig(process.env);
  const logger = new StructuredLogger({
    service: 'ledgera-api',
    level: config.LOG_LEVEL,
  });

  const app = await createApiApp({
    corsAllowedOrigins: config.CORS_ALLOWED_ORIGINS,
    logger,
  });

  if (config.APP_ENV === 'development') {
    const doc = buildOpenApiDocument(app);
    SwaggerModule.setup('api/v1/docs', app, doc);
  }

  await app.listen(config.API_PORT, config.API_HOST);
  logger.info('Ledgera API başlatıldı', {
    component: 'bootstrap',
    version: '0.1.0',
  });
}

bootstrap().catch((err: unknown) => {
  const fallbackLogger = new StructuredLogger({ service: 'ledgera-api', level: 'error' });
  fallbackLogger.error(err instanceof Error ? err.message : 'API başlatma hatası', {
    component: 'bootstrap',
    errorCode: 'BOOTSTRAP_FAILED',
  });
  process.exit(1);
});
