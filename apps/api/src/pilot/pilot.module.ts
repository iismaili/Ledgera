import { DynamicModule, Module } from '@nestjs/common';
import { PilotController } from './pilot.controller.js';
import { PilotService } from './pilot.service.js';
import { InMemoryPilotStore } from './pilot.store.js';
import {
  DEFAULT_PILOT_RUNTIME_CONFIG,
  PILOT_CONFIG_TOKEN,
  PILOT_STORE_TOKEN,
  type PilotRuntimeConfig,
  type PilotStore,
} from './pilot.types.js';

export interface PilotModuleRegisterOptions {
  readonly store?: PilotStore;
  readonly config?: Partial<PilotRuntimeConfig>;
}

@Module({})
export class PilotModule {
  static register(options: PilotModuleRegisterOptions = {}): DynamicModule {
    const store = options.store ?? new InMemoryPilotStore();
    const config: PilotRuntimeConfig = {
      ...DEFAULT_PILOT_RUNTIME_CONFIG,
      ...options.config,
    };

    return {
      module: PilotModule,
      controllers: [PilotController],
      providers: [
        { provide: PILOT_STORE_TOKEN, useValue: store },
        { provide: PILOT_CONFIG_TOKEN, useValue: config },
        PilotService,
      ],
      exports: [PILOT_STORE_TOKEN, PILOT_CONFIG_TOKEN, PilotService],
    };
  }
}
