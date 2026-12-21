import { z } from 'zod';

const PLACEHOLDER_RE = /(replace-with|change-me|example|changeme)/i;

const booleanStringSchema = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((v) => v === true || v === 'true' || v === '1');

export const appEnvSchema = z.enum(['development', 'test', 'staging', 'production']);
export type AppEnv = z.infer<typeof appEnvSchema>;

export const apiEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_ENV: appEnvSchema.default('development'),
    DATA_RESIDENCY_REGION: z.string().min(2).default('tr-istanbul'),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

    API_HOST: z.string().min(1).default('127.0.0.1'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    API_PUBLIC_URL: z.string().url().default('http://localhost:4000'),
    CORS_ALLOWED_ORIGINS: z
      .string()
      .min(1)
      .transform((val) =>
        val
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean),
      ),

    SESSION_SECRET: z.string().min(32, 'SESSION_SECRET en az 32 karakter olmalıdır.'),
    CSRF_SECRET: z.string().min(32, 'CSRF_SECRET en az 32 karakter olmalıdır.'),
    SESSION_IDLE_TTL_SECONDS: z.coerce.number().int().min(300).max(7200).default(1800),
    SESSION_ABSOLUTE_TTL_SECONDS: z.coerce.number().int().min(3600).max(86400).default(43200),

    DATABASE_URL: z
      .string()
      .min(1)
      .refine((v) => v.startsWith('postgresql://') || v.startsWith('postgres://'), {
        message: 'DATABASE_URL geçerli bir PostgreSQL bağlantı dizgesi olmalıdır.',
      }),
    REDIS_URL: z
      .string()
      .min(1)
      .refine((v) => v.startsWith('redis://') || v.startsWith('rediss://'), {
        message: 'REDIS_URL geçerli bir Redis bağlantı dizgesi olmalıdır.',
      }),
    RABBITMQ_URL: z
      .string()
      .min(1)
      .refine((v) => v.startsWith('amqp://') || v.startsWith('amqps://'), {
        message: 'RABBITMQ_URL geçerli bir AMQP bağlantı dizgesi olmalıdır.',
      }),

    S3_ENDPOINT: z.string().url(),
    S3_REGION: z.string().min(2).default('tr-istanbul'),
    S3_BUCKET_DOCUMENTS: z.string().min(3),
    S3_BUCKET_QUARANTINE: z.string().min(3),
    S3_BUCKET_EXPORTS: z.string().min(3),
    S3_ACCESS_KEY: z.string().min(3),
    S3_SECRET_KEY: z.string().min(8),
    S3_FORCE_PATH_STYLE: booleanStringSchema.default(true),

    EXTERNAL_AI_ENABLED: booleanStringSchema.default(false),
    AI_DAILY_HARD_BUDGET_USD: z
      .string()
      .regex(/^\d+(?:\.\d{1,2})?$/, 'AI_DAILY_HARD_BUDGET_USD geçerli ondalık tutar olmalıdır.')
      .default('0.00'),
    AI_MONTHLY_HARD_BUDGET_USD: z
      .string()
      .regex(/^\d+(?:\.\d{1,2})?$/, 'AI_MONTHLY_HARD_BUDGET_USD geçerli ondalık tutar olmalıdır.')
      .default('0.00'),
    AI_BUDGET_ALERT_THRESHOLD_PERCENT: z.coerce.number().int().min(50).max(99).default(80),
    AI_TENANT_MONTHLY_QUOTA_DOCS: z.coerce.number().int().min(0).default(0),
    CSP_MODE: z.enum(['report-only', 'enforce']).default('report-only'),
    CSP_REPORT_URI: z.string().min(1).default('/api/v1/security/csp-report'),
    METRICS_AUTH_TOKEN: z.string().min(24).optional(),
    KMS_KEY_ID: z.string().min(4).optional(),
    RETENTION_QUARANTINE_DAYS: z.coerce.number().int().min(1).max(90).default(14),
    RETENTION_EXPORT_DAYS: z.coerce.number().int().min(1).max(365).default(90),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.CORS_ALLOWED_ORIGINS.includes('*')) {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ALLOWED_ORIGINS'],
        message: 'CORS_ALLOWED_ORIGINS wildcard (*) içeremez.',
      });
    }

    if (cfg.SESSION_SECRET === cfg.CSRF_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['CSRF_SECRET'],
        message: 'CSRF_SECRET ile SESSION_SECRET aynı değer olamaz.',
      });
    }

    if (cfg.APP_ENV === 'staging' || cfg.APP_ENV === 'production') {
      for (const field of ['SESSION_SECRET', 'CSRF_SECRET', 'S3_SECRET_KEY'] as const) {
        if (PLACEHOLDER_RE.test(cfg[field])) {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `${field} staging/production ortamında varsayılan placeholder değer alamaz.`,
          });
        }
      }
      if (cfg.METRICS_AUTH_TOKEN && PLACEHOLDER_RE.test(cfg.METRICS_AUTH_TOKEN)) {
        ctx.addIssue({
          code: 'custom',
          path: ['METRICS_AUTH_TOKEN'],
          message: 'METRICS_AUTH_TOKEN staging/production ortamında placeholder değer alamaz.',
        });
      }
      if (cfg.KMS_KEY_ID && PLACEHOLDER_RE.test(cfg.KMS_KEY_ID)) {
        ctx.addIssue({
          code: 'custom',
          path: ['KMS_KEY_ID'],
          message: 'KMS_KEY_ID staging/production ortamında placeholder değer alamaz.',
        });
      }
    }

    if (cfg.APP_ENV === 'production') {
      if (!cfg.DATA_RESIDENCY_REGION.startsWith('tr-')) {
        ctx.addIssue({
          code: 'custom',
          path: ['DATA_RESIDENCY_REGION'],
          message: 'ADR-0008 uyarınca production veri bölgesi tr-* (Türkiye) olmalıdır.',
        });
      }
      if (!cfg.API_PUBLIC_URL.startsWith('https://')) {
        ctx.addIssue({
          code: 'custom',
          path: ['API_PUBLIC_URL'],
          message: 'Production ortamında API_PUBLIC_URL https:// zorunludur.',
        });
      }
      if (cfg.CORS_ALLOWED_ORIGINS.some((origin) => !origin.startsWith('https://'))) {
        ctx.addIssue({
          code: 'custom',
          path: ['CORS_ALLOWED_ORIGINS'],
          message: 'Production ortamında tüm CORS origin değerleri https:// olmalıdır.',
        });
      }
      if (cfg.CSP_MODE !== 'enforce') {
        ctx.addIssue({
          code: 'custom',
          path: ['CSP_MODE'],
          message: 'Production ortamında CSP_MODE=enforce zorunludur (ADR-0004).',
        });
      }
    }
  });

export type ApiConfig = z.infer<typeof apiEnvSchema>;

export function parseApiConfig(env: Record<string, string | undefined>): ApiConfig {
  const result = apiEnvSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Geçersiz API yapılandırması: ${details}`);
  }
  return result.data;
}

export const webEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_ENV: appEnvSchema.default('development'),
  NEXT_PUBLIC_API_BASE_URL: z.string().url().default('http://localhost:4000/api/v1'),
  CSP_MODE: z.enum(['report-only', 'enforce']).default('report-only'),
});

export type WebConfig = z.infer<typeof webEnvSchema>;

export function parseWebConfig(env: Record<string, string | undefined>): WebConfig {
  const result = webEnvSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Geçersiz Web yapılandırması: ${details}`);
  }
  return result.data;
}
