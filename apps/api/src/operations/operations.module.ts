import { DynamicModule, Module } from '@nestjs/common';
import { StructuredLogger } from '@ledgera/logger';
import { MetricsService } from './metrics.service.js';
import { OperationsController } from './operations.controller.js';
import { OperationsService } from './operations.service.js';
import {
  DEFAULT_OPERATIONS_RUNTIME_CONFIG,
  METRICS_SERVICE_TOKEN,
  OPERATIONS_CONFIG_TOKEN,
  type OperationsRuntimeConfig,
} from './operations.types.js';

export interface OperationsModuleRegisterOptions {
  readonly config?: Partial<OperationsRuntimeConfig>;
  readonly metrics?: MetricsService;
  readonly logger?: StructuredLogger;
}

@Module({})
export class OperationsModule {
  static register(options: OperationsModuleRegisterOptions = {}): DynamicModule {
    const mergedConfig: OperationsRuntimeConfig = {
      ...DEFAULT_OPERATIONS_RUNTIME_CONFIG,
      ...options.config,
    };
    const metrics = options.metrics ?? new MetricsService();
    const logger = options.logger ?? new StructuredLogger({ service: 'ledgera-api' });

    return {
      module: OperationsModule,
      controllers: [OperationsController],
      providers: [
        { provide: OPERATIONS_CONFIG_TOKEN, useValue: mergedConfig },
        { provide: METRICS_SERVICE_TOKEN, useValue: metrics },
        { provide: StructuredLogger, useValue: logger },
        OperationsService,
      ],
      exports: [METRICS_SERVICE_TOKEN, OPERATIONS_CONFIG_TOKEN, OperationsService],
    };
  }
}
