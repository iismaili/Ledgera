import { describe, expect, it } from 'vitest';
import { parseApiConfig, parseWebConfig } from '../src/index.js';

function makeBaseEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    NODE_ENV: 'development',
    APP_ENV: 'development',
    DATA_RESIDENCY_REGION: 'tr-istanbul',
    LOG_LEVEL: 'info',
    API_HOST: '127.0.0.1',
    API_PORT: '4000',
    API_PUBLIC_URL: 'http://localhost:4000',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
    SESSION_SECRET: 'local_dev_session_secret_value_1234567890',
    CSRF_SECRET: 'local_dev_csrf_secret_value_0987654321',
    DATABASE_URL: 'postgresql://ledgera:pass@127.0.0.1:5432/ledgera_dev',
    REDIS_URL: 'redis://:pass@127.0.0.1:6379/0',
    RABBITMQ_URL: 'amqp://ledgera:pass@127.0.0.1:5672/ledgera',
    S3_ENDPOINT: 'http://127.0.0.1:9000',
    S3_REGION: 'tr-istanbul',
    S3_BUCKET_DOCUMENTS: 'ledgera-documents-dev',
    S3_BUCKET_QUARANTINE: 'ledgera-quarantine-dev',
    S3_BUCKET_EXPORTS: 'ledgera-exports-dev',
    S3_ACCESS_KEY: 'localkey',
    S3_SECRET_KEY: 'localsecretkey123',
    EXTERNAL_AI_ENABLED: 'false',
    AI_DAILY_HARD_BUDGET_USD: '0.00',
    AI_TENANT_MONTHLY_QUOTA_DOCS: '0',
    CSP_MODE: 'report-only',
    ...overrides,
  };
}

describe('@ledgera/config', () => {
  it('parses valid development config with MVP-0 defaults', () => {
    const cfg = parseApiConfig(makeBaseEnv());
    expect(cfg.APP_ENV).toBe('development');
    expect(cfg.EXTERNAL_AI_ENABLED).toBe(false);
    expect(cfg.CORS_ALLOWED_ORIGINS).toEqual(['http://localhost:3000']);
  });

  it('rejects wildcard CORS origin', () => {
    expect(() => parseApiConfig(makeBaseEnv({ CORS_ALLOWED_ORIGINS: '*' }))).toThrow(/wildcard/i);
  });

  it('rejects identical SESSION_SECRET and CSRF_SECRET', () => {
    const shared = 'identical_secret_value_exceeding_32_characters';
    expect(() =>
      parseApiConfig(makeBaseEnv({ SESSION_SECRET: shared, CSRF_SECRET: shared })),
    ).toThrow(/aynı değer olamaz/i);
  });

  it('enforces strict TLS, TR residency, non-placeholder secrets and CSP enforce in production', () => {
    expect(() =>
      parseApiConfig(
        makeBaseEnv({
          NODE_ENV: 'production',
          APP_ENV: 'production',
          SESSION_SECRET: 'replace-with-local-dev-session-secret-minimum-32-chars',
        }),
      ),
    ).toThrow(/placeholder|https|enforce/i);

    const validProd = parseApiConfig(
      makeBaseEnv({
        NODE_ENV: 'production',
        APP_ENV: 'production',
        DATA_RESIDENCY_REGION: 'tr-istanbul',
        API_PUBLIC_URL: 'https://api.ledgera.example.com.tr',
        CORS_ALLOWED_ORIGINS: 'https://app.ledgera.example.com.tr',
        CSP_MODE: 'enforce',
        SESSION_SECRET: 'k9X2mP7qL4vN8wR1tY6zB3cF5hJ0dS2aE4uI9oW1',
        CSRF_SECRET: 'q4W8eR2tY6uI0oP3aS7dF1gH5jK9lZ2xC6vB4nM8',
        S3_SECRET_KEY: 'p8Q2rS5tU9vW1xY4zA7bC0dE3fG6hI',
      }),
    );
    expect(validProd.APP_ENV).toBe('production');
    expect(validProd.CSP_MODE).toBe('enforce');
  });

  it('rejects non-TR residency in production per ADR-0008', () => {
    expect(() =>
      parseApiConfig(
        makeBaseEnv({
          NODE_ENV: 'production',
          APP_ENV: 'production',
          DATA_RESIDENCY_REGION: 'eu-central-1',
          API_PUBLIC_URL: 'https://api.ledgera.example.com.tr',
          CORS_ALLOWED_ORIGINS: 'https://app.ledgera.example.com.tr',
          CSP_MODE: 'enforce',
          SESSION_SECRET: 'k9X2mP7qL4vN8wR1tY6zB3cF5hJ0dS2aE4uI9oW1',
          CSRF_SECRET: 'q4W8eR2tY6uI0oP3aS7dF1gH5jK9lZ2xC6vB4nM8',
          S3_SECRET_KEY: 'p8Q2rS5tU9vW1xY4zA7bC0dE3fG6hI',
        }),
      ),
    ).toThrow(/ADR-0008/i);
  });

  it('parses web config safely', () => {
    const webCfg = parseWebConfig({
      NODE_ENV: 'test',
      APP_ENV: 'test',
      NEXT_PUBLIC_API_BASE_URL: 'http://localhost:4000/api/v1',
      CSP_MODE: 'report-only',
    });
    expect(webCfg.NEXT_PUBLIC_API_BASE_URL).toBe('http://localhost:4000/api/v1');
  });
});
