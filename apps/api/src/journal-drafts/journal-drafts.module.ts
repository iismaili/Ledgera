import { DynamicModule, Module } from '@nestjs/common';
import { JournalDraftsController } from './journal-drafts.controller.js';
import { JournalDraftsService } from './journal-drafts.service.js';
import { InMemoryJournalDraftsStore } from './journal-drafts.store.js';
import {
  DEFAULT_JOURNAL_DRAFTS_RUNTIME_CONFIG,
  JOURNAL_DRAFTS_CONFIG_TOKEN,
  JOURNAL_DRAFTS_STORE_TOKEN,
  type JournalDraftsRuntimeConfig,
  type JournalDraftsStore,
} from './journal-drafts.types.js';

export interface JournalDraftsModuleRegisterOptions {
  store?: JournalDraftsStore;
  config?: Partial<JournalDraftsRuntimeConfig>;
}

@Module({})
export class JournalDraftsModule {
  static register(options: JournalDraftsModuleRegisterOptions = {}): DynamicModule {
    const mergedConfig: JournalDraftsRuntimeConfig = {
      ...DEFAULT_JOURNAL_DRAFTS_RUNTIME_CONFIG,
      ...options.config,
    };
    const store = options.store ?? new InMemoryJournalDraftsStore();

    return {
      module: JournalDraftsModule,
      controllers: [JournalDraftsController],
      providers: [
        { provide: JOURNAL_DRAFTS_CONFIG_TOKEN, useValue: mergedConfig },
        { provide: JOURNAL_DRAFTS_STORE_TOKEN, useValue: store },
        JournalDraftsService,
      ],
      exports: [JOURNAL_DRAFTS_STORE_TOKEN, JournalDraftsService],
    };
  }
}
