import { DynamicModule, Global, Module } from '@nestjs/common';
import { AuthModule, type AuthModuleRegisterOptions } from './auth/auth.module.js';
import {
  DocumentsModule,
  type DocumentsModuleRegisterOptions,
} from './documents/documents.module.js';
import {
  ExtractionModule,
  type ExtractionModuleRegisterOptions,
} from './extraction/extraction.module.js';
import {
  ValidationModule,
  type ValidationModuleRegisterOptions,
} from './validation/validation.module.js';
import {
  AccountingRulesModule,
  type AccountingRulesModuleRegisterOptions,
} from './accounting-rules/accounting-rules.module.js';
import {
  JournalDraftsModule,
  type JournalDraftsModuleRegisterOptions,
} from './journal-drafts/journal-drafts.module.js';
import { ExportsModule, type ExportsModuleRegisterOptions } from './exports/exports.module.js';
import {
  OperationsModule,
  type OperationsModuleRegisterOptions,
} from './operations/operations.module.js';
import { PilotModule, type PilotModuleRegisterOptions } from './pilot/pilot.module.js';
import {
  HEALTH_PROBES_TOKEN,
  HealthController,
  type DependencyHealthProbes,
} from './health/health.controller.js';
import { InMemoryQueueAdapter, QUEUE_PORT_TOKEN } from './queue/in-memory-queue.adapter.js';
import {
  RESILIENCE_SERVICE_TOKEN,
  ResilienceService,
  type ResilienceConfig,
} from './common/resilience.service.js';
import {
  TENANT_CACHE_SERVICE_TOKEN,
  TenantCacheService,
  type TenantCacheOptions,
} from './common/tenant-cache.service.js';

export interface AppModuleRegisterOptions {
  auth?: AuthModuleRegisterOptions;
  documents?: DocumentsModuleRegisterOptions;
  extraction?: ExtractionModuleRegisterOptions;
  validation?: ValidationModuleRegisterOptions;
  accountingRules?: AccountingRulesModuleRegisterOptions;
  journalDrafts?: JournalDraftsModuleRegisterOptions;
  exports?: ExportsModuleRegisterOptions;
  operations?: OperationsModuleRegisterOptions;
  pilot?: PilotModuleRegisterOptions;
  tenantCache?: TenantCacheService;
  tenantCacheOptions?: TenantCacheOptions;
  resilience?: ResilienceService;
  resilienceConfig?: Partial<ResilienceConfig>;
  healthProbes?: DependencyHealthProbes;
}

@Global()
@Module({})
export class AppModule {
  static register(options: AppModuleRegisterOptions = {}): DynamicModule {
    const authModule = AuthModule.register(options.auth ?? {});
    const queue = options.documents?.queue ?? new InMemoryQueueAdapter();
    const tenantCache = options.tenantCache ?? new TenantCacheService(options.tenantCacheOptions);
    const resilience =
      options.resilience ??
      new ResilienceService({
        rateLimit: options.auth?.rateLimit,
        queuePort: queue,
        config: options.resilienceConfig,
      });
    const documentsModule = DocumentsModule.register({
      ...options.documents,
      queue,
    });
    const extractionModule = ExtractionModule.register(options.extraction ?? {});
    const validationModule = ValidationModule.register(options.validation ?? {});
    const accountingRulesModule = AccountingRulesModule.register(options.accountingRules ?? {});
    const journalDraftsModule = JournalDraftsModule.register(options.journalDrafts ?? {});
    const exportsModule = ExportsModule.register(options.exports ?? {});
    const operationsModule = OperationsModule.register(options.operations ?? {});
    const pilotModule = PilotModule.register(options.pilot ?? {});

    return {
      module: AppModule,
      imports: [
        authModule,
        documentsModule,
        extractionModule,
        validationModule,
        accountingRulesModule,
        journalDraftsModule,
        exportsModule,
        operationsModule,
        pilotModule,
      ],
      controllers: [HealthController],
      providers: [
        {
          provide: QUEUE_PORT_TOKEN,
          useValue: queue,
        },
        {
          provide: TENANT_CACHE_SERVICE_TOKEN,
          useValue: tenantCache,
        },
        {
          provide: RESILIENCE_SERVICE_TOKEN,
          useValue: resilience,
        },
        {
          provide: HEALTH_PROBES_TOKEN,
          useValue: options.healthProbes ?? {},
        },
      ],
      exports: [
        QUEUE_PORT_TOKEN,
        TENANT_CACHE_SERVICE_TOKEN,
        RESILIENCE_SERVICE_TOKEN,
        HEALTH_PROBES_TOKEN,
        authModule,
        documentsModule,
        extractionModule,
        validationModule,
        accountingRulesModule,
        journalDraftsModule,
        exportsModule,
        operationsModule,
        pilotModule,
      ],
    };
  }
}
