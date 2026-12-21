import { DynamicModule, Module } from '@nestjs/common';
import { ExtractionController } from './extraction.controller.js';
import { ExtractionService } from './extraction.service.js';
import { InMemoryExtractionStore, type ExtractionStore } from './extraction.store.js';
import {
  DEFAULT_EXTRACTION_RUNTIME_CONFIG,
  EXTRACTION_CONFIG_TOKEN,
  EXTRACTION_STORE_TOKEN,
  type ExtractionRuntimeConfig,
} from './extraction.types.js';

export interface ExtractionModuleRegisterOptions {
  store?: ExtractionStore;
  config?: Partial<ExtractionRuntimeConfig>;
}

@Module({})
export class ExtractionModule {
  static register(options: ExtractionModuleRegisterOptions = {}): DynamicModule {
    const mergedConfig: ExtractionRuntimeConfig = {
      ...DEFAULT_EXTRACTION_RUNTIME_CONFIG,
      ...options.config,
    };
    const store = options.store ?? new InMemoryExtractionStore();

    return {
      module: ExtractionModule,
      controllers: [ExtractionController],
      providers: [
        { provide: EXTRACTION_CONFIG_TOKEN, useValue: mergedConfig },
        { provide: EXTRACTION_STORE_TOKEN, useValue: store },
        ExtractionService,
      ],
      exports: [EXTRACTION_STORE_TOKEN, ExtractionService],
    };
  }
}
