import { DynamicModule, Module } from '@nestjs/common';
import { AccountingRulesController } from './accounting-rules.controller.js';
import { AccountingRulesService } from './accounting-rules.service.js';
import { InMemoryAccountingRulesStore } from './accounting-rules.store.js';
import {
  ACCOUNTING_RULES_CONFIG_TOKEN,
  ACCOUNTING_RULES_STORE_TOKEN,
  DEFAULT_ACCOUNTING_RULES_RUNTIME_CONFIG,
  type AccountingRulesRuntimeConfig,
  type AccountingRulesStore,
} from './accounting-rules.types.js';

export interface AccountingRulesModuleRegisterOptions {
  store?: AccountingRulesStore;
  config?: Partial<AccountingRulesRuntimeConfig>;
}

@Module({})
export class AccountingRulesModule {
  static register(options: AccountingRulesModuleRegisterOptions = {}): DynamicModule {
    const mergedConfig: AccountingRulesRuntimeConfig = {
      ...DEFAULT_ACCOUNTING_RULES_RUNTIME_CONFIG,
      ...options.config,
    };
    const store = options.store ?? new InMemoryAccountingRulesStore();

    return {
      module: AccountingRulesModule,
      controllers: [AccountingRulesController],
      providers: [
        { provide: ACCOUNTING_RULES_CONFIG_TOKEN, useValue: mergedConfig },
        { provide: ACCOUNTING_RULES_STORE_TOKEN, useValue: store },
        AccountingRulesService,
      ],
      exports: [ACCOUNTING_RULES_STORE_TOKEN, AccountingRulesService],
    };
  }
}
