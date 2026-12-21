import { DynamicModule, Module } from '@nestjs/common';
import type { QueuePort } from '@ledgera/contracts';
import { InMemoryQueueAdapter, QUEUE_PORT_TOKEN } from '../queue/in-memory-queue.adapter.js';
import { DocumentIngestionService } from './document-ingestion.service.js';
import { InMemoryDocumentStore, type DocumentStore } from './document.store.js';
import {
  DEFAULT_DOCUMENT_RUNTIME_CONFIG,
  DOCUMENT_CONFIG_TOKEN,
  DOCUMENT_STORE_TOKEN,
  type DocumentRuntimeConfig,
} from './document.types.js';
import { DocumentsController } from './documents.controller.js';
import {
  DeterministicSignatureScannerAdapter,
  MALWARE_SCANNER_PORT_TOKEN,
  type MalwareScannerPort,
} from './security/malware-scanner.port.js';
import {
  InMemoryObjectStorageAdapter,
  OBJECT_STORAGE_PORT_TOKEN,
  type ObjectStoragePort,
} from './storage/object-storage.port.js';

export interface DocumentsModuleRegisterOptions {
  store?: DocumentStore;
  storage?: ObjectStoragePort;
  scanner?: MalwareScannerPort;
  queue?: QueuePort;
  config?: Partial<DocumentRuntimeConfig>;
}

@Module({})
export class DocumentsModule {
  static register(options: DocumentsModuleRegisterOptions = {}): DynamicModule {
    const mergedConfig: DocumentRuntimeConfig = {
      ...DEFAULT_DOCUMENT_RUNTIME_CONFIG,
      ...options.config,
    };
    const store = options.store ?? new InMemoryDocumentStore();
    const storage = options.storage ?? new InMemoryObjectStorageAdapter({ now: mergedConfig.now });
    const scanner = options.scanner ?? new DeterministicSignatureScannerAdapter();
    const queue = options.queue ?? new InMemoryQueueAdapter();

    return {
      module: DocumentsModule,
      controllers: [DocumentsController],
      providers: [
        { provide: DOCUMENT_CONFIG_TOKEN, useValue: mergedConfig },
        { provide: DOCUMENT_STORE_TOKEN, useValue: store },
        { provide: OBJECT_STORAGE_PORT_TOKEN, useValue: storage },
        { provide: MALWARE_SCANNER_PORT_TOKEN, useValue: scanner },
        { provide: QUEUE_PORT_TOKEN, useValue: queue },
        DocumentIngestionService,
      ],
      exports: [
        DOCUMENT_STORE_TOKEN,
        OBJECT_STORAGE_PORT_TOKEN,
        MALWARE_SCANNER_PORT_TOKEN,
        QUEUE_PORT_TOKEN,
        DocumentIngestionService,
      ],
    };
  }
}
