import { Module } from '@nestjs/common';
import { HEALTH_PROBES_TOKEN, HealthController } from './health/health.controller.js';
import { InMemoryQueueAdapter, QUEUE_PORT_TOKEN } from './queue/in-memory-queue.adapter.js';

@Module({
  controllers: [HealthController],
  providers: [
    InMemoryQueueAdapter,
    {
      provide: QUEUE_PORT_TOKEN,
      useExisting: InMemoryQueueAdapter,
    },
    {
      provide: HEALTH_PROBES_TOKEN,
      useValue: {},
    },
  ],
  exports: [QUEUE_PORT_TOKEN],
})
export class AppModule {}
