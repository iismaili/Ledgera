import { DynamicModule, Global, Module } from '@nestjs/common';
import { StructuredLogger } from '@ledgera/logger';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationGuard, CsrfOriginGuard, SessionAuthGuard } from './auth.guards.js';
import { AuthService } from './auth.service.js';
import {
  AUDIT_SERVICE_TOKEN,
  AUTH_CONFIG_TOKEN,
  CRYPTO_SERVICE_TOKEN,
  DEFAULT_AUTH_RUNTIME_CONFIG,
  IDENTITY_STORE_TOKEN,
  RATE_LIMIT_SERVICE_TOKEN,
  type AuthRuntimeConfig,
} from './auth.types.js';
import { CompanyService } from './company.service.js';
import { AuthController } from './controllers/auth.controller.js';
import { CompanyController } from './controllers/company.controller.js';
import { KvkkDsrController } from './controllers/kvkk-dsr.controller.js';
import { TenantAdminController } from './controllers/tenant-admin.controller.js';
import { CryptoService } from './crypto.service.js';
import { InMemoryIdentityStore, type IdentityStore } from './identity.store.js';
import { KvkkDsrService } from './kvkk-dsr.service.js';
import { QuotaService } from './quota.service.js';
import { RateLimitService } from './rate-limit.service.js';
import { TenantAdminService } from './tenant-admin.service.js';

export interface AuthModuleRegisterOptions {
  store?: IdentityStore;
  crypto?: CryptoService;
  rateLimit?: RateLimitService;
  logger?: StructuredLogger;
  config?: Partial<AuthRuntimeConfig>;
}

@Global()
@Module({})
export class AuthModule {
  static register(options: AuthModuleRegisterOptions = {}): DynamicModule {
    const mergedConfig: AuthRuntimeConfig = {
      ...DEFAULT_AUTH_RUNTIME_CONFIG,
      ...options.config,
    };
    const store = options.store ?? new InMemoryIdentityStore();
    const crypto = options.crypto ?? new CryptoService();
    const rateLimit = options.rateLimit ?? new RateLimitService(() => mergedConfig.now().getTime());
    const logger = options.logger ?? new StructuredLogger({ service: 'ledgera-api' });
    const audit = new AuditService(store, logger, mergedConfig.now);

    return {
      module: AuthModule,
      controllers: [AuthController, TenantAdminController, CompanyController, KvkkDsrController],
      providers: [
        { provide: AUTH_CONFIG_TOKEN, useValue: mergedConfig },
        { provide: IDENTITY_STORE_TOKEN, useValue: store },
        { provide: CRYPTO_SERVICE_TOKEN, useValue: crypto },
        { provide: RATE_LIMIT_SERVICE_TOKEN, useValue: rateLimit },
        { provide: AUDIT_SERVICE_TOKEN, useValue: audit },
        AuthService,
        TenantAdminService,
        CompanyService,
        QuotaService,
        KvkkDsrService,
        SessionAuthGuard,
        CsrfOriginGuard,
        AuthorizationGuard,
      ],
      exports: [
        IDENTITY_STORE_TOKEN,
        CRYPTO_SERVICE_TOKEN,
        RATE_LIMIT_SERVICE_TOKEN,
        AUDIT_SERVICE_TOKEN,
        AUTH_CONFIG_TOKEN,
        AuthService,
        TenantAdminService,
        CompanyService,
        QuotaService,
        KvkkDsrService,
        SessionAuthGuard,
        CsrfOriginGuard,
        AuthorizationGuard,
      ],
    };
  }
}
