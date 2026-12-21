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

  const isProdLike = config.APP_ENV === 'production' || config.APP_ENV === 'staging';
  const app = await createApiApp({
    corsAllowedOrigins: config.CORS_ALLOWED_ORIGINS,
    logger,
    enableHsts: isProdLike,
    authConfig: {
      secureCookies: isProdLike,
      idleTtlSeconds: config.SESSION_IDLE_TTL_SECONDS,
      absoluteTtlSeconds: config.SESSION_ABSOLUTE_TTL_SECONDS,
      enforceMfaForPrivilegedRoles: config.APP_ENV === 'production',
    },
    operationsConfig: {
      dataResidencyRegion: config.DATA_RESIDENCY_REGION,
      metricsAuthToken: config.METRICS_AUTH_TOKEN,
      quarantineRetentionDays: config.RETENTION_QUARANTINE_DAYS,
      aiBudgetAlertThresholdPct: config.AI_BUDGET_ALERT_THRESHOLD_PERCENT,
    },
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
