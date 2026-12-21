import { DynamicModule, Module } from '@nestjs/common';
import { CRYPTO_SERVICE_TOKEN } from '../auth/auth.types.js';
import { CryptoService } from '../auth/crypto.service.js';
import { ExportsController } from './exports.controller.js';
import { ExportsService } from './exports.service.js';
import { InMemoryExportsStore } from './exports.store.js';
import {
  DEFAULT_EXPORTS_RUNTIME_CONFIG,
  EXPORTS_CONFIG_TOKEN,
  EXPORTS_STORE_TOKEN,
  EXTERNAL_INTEGRATION_REGISTRY_TOKEN,
  SECRET_MANAGER_PORT_TOKEN,
  type ExportsRuntimeConfig,
  type ExportsStore,
  type SecretManagerPort,
} from './exports.types.js';
import {
  EncryptedSecretManagerAdapter,
  ExternalIntegrationRegistry,
  SandboxMockIntegrationAdapter,
} from './integration-adapters.js';

export interface ExportsModuleRegisterOptions {
  store?: ExportsStore;
  secretManager?: SecretManagerPort;
  integrationRegistry?: ExternalIntegrationRegistry;
  sandboxAdapter?: SandboxMockIntegrationAdapter;
  config?: Partial<ExportsRuntimeConfig>;
}

@Module({})
export class ExportsModule {
  static register(options: ExportsModuleRegisterOptions = {}): DynamicModule {
    const mergedConfig: ExportsRuntimeConfig = {
      ...DEFAULT_EXPORTS_RUNTIME_CONFIG,
      ...options.config,
    };
    const store = options.store ?? new InMemoryExportsStore();
    const integrationRegistry =
      options.integrationRegistry ?? new ExternalIntegrationRegistry(options.sandboxAdapter);

    return {
      module: ExportsModule,
      controllers: [ExportsController],
      providers: [
        { provide: EXPORTS_CONFIG_TOKEN, useValue: mergedConfig },
        { provide: EXPORTS_STORE_TOKEN, useValue: store },
        {
          provide: SECRET_MANAGER_PORT_TOKEN,
          useFactory: (crypto: CryptoService) =>
            options.secretManager ?? new EncryptedSecretManagerAdapter(crypto),
          inject: [CRYPTO_SERVICE_TOKEN],
        },
        { provide: EXTERNAL_INTEGRATION_REGISTRY_TOKEN, useValue: integrationRegistry },
        ExportsService,
      ],
      exports: [
        EXPORTS_STORE_TOKEN,
        SECRET_MANAGER_PORT_TOKEN,
        EXTERNAL_INTEGRATION_REGISTRY_TOKEN,
        ExportsService,
      ],
    };
  }
}
