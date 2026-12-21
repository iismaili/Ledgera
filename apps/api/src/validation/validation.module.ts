import { DynamicModule, Module } from '@nestjs/common';
import { ValidationController } from './validation.controller.js';
import { ValidationService } from './validation.service.js';
import { InMemoryValidationStore } from './validation.store.js';
import {
  DEFAULT_VALIDATION_RUNTIME_CONFIG,
  VALIDATION_CONFIG_TOKEN,
  VALIDATION_STORE_TOKEN,
  type ValidationRuntimeConfig,
  type ValidationStore,
} from './validation.types.js';

export interface ValidationModuleRegisterOptions {
  store?: ValidationStore;
  config?: Partial<ValidationRuntimeConfig>;
}

@Module({})
export class ValidationModule {
  static register(options: ValidationModuleRegisterOptions = {}): DynamicModule {
    const mergedConfig: ValidationRuntimeConfig = {
      ...DEFAULT_VALIDATION_RUNTIME_CONFIG,
      ...options.config,
    };
    const store = options.store ?? new InMemoryValidationStore();

    return {
      module: ValidationModule,
      controllers: [ValidationController],
      providers: [
        { provide: VALIDATION_CONFIG_TOKEN, useValue: mergedConfig },
        { provide: VALIDATION_STORE_TOKEN, useValue: store },
        ValidationService,
      ],
      exports: [VALIDATION_STORE_TOKEN, ValidationService],
    };
  }
}
