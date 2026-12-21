import { Injectable } from '@nestjs/common';
import {
  queueEventEnvelopeSchema,
  type QueueEnqueueResult,
  type QueueEventEnvelope,
  type QueuePort,
} from '@ledgera/contracts';

export const QUEUE_PORT_TOKEN = Symbol('QUEUE_PORT');

export interface QueueLagSnapshot {
  readonly pendingCount: number;
  readonly totalEnqueued: number;
  readonly totalAcknowledged: number;
  readonly deduplicatedCount: number;
  readonly healthy: boolean;
  readonly maxPendingAgeMs: number;
}

@Injectable()
export class InMemoryQueueAdapter implements QueuePort {
  private readonly seenKeys = new Map<string, string>();
  private readonly items: QueueEventEnvelope[] = [];
  private readonly pendingTimestamps: number[] = [];
  private healthy = true;
  private totalEnqueued = 0;
  private totalAcknowledged = 0;
  private deduplicatedCount = 0;

  setHealthy(isHealthy: boolean): void {
    this.healthy = isHealthy;
  }

  async enqueue(envelope: QueueEventEnvelope): Promise<QueueEnqueueResult> {
    if (!this.healthy) {
      throw new Error('QUEUE_BROKER_UNAVAILABLE');
    }

    const validated = queueEventEnvelopeSchema.parse(envelope);
    const scopeKey = `${validated.tenantId}:${validated.idempotencyKey}`;
    const existingMessageId = this.seenKeys.get(scopeKey);

    if (existingMessageId) {
      this.deduplicatedCount += 1;
      return {
        messageId: existingMessageId,
        idempotencyKey: validated.idempotencyKey,
        accepted: true,
        deduplicated: true,
      };
    }

    this.seenKeys.set(scopeKey, validated.messageId);
    this.items.push(validated);
    this.pendingTimestamps.push(Date.now());
    this.totalEnqueued += 1;
    return {
      messageId: validated.messageId,
      idempotencyKey: validated.idempotencyKey,
      accepted: true,
      deduplicated: false,
    };
  }

  async isHealthy(): Promise<boolean> {
    return this.healthy;
  }

  getQueueDepth(): number {
    return this.pendingTimestamps.length;
  }

  /**
   * Yük/backpressure testlerinde worker tüketimini simüle ederek bekleyen kuyruk derinliğini azaltır.
   */
  acknowledgeOldest(count = 1): number {
    const n = Math.max(0, Math.min(count, this.pendingTimestamps.length));
    this.pendingTimestamps.splice(0, n);
    this.totalAcknowledged += n;
    return n;
  }

  getLagSnapshot(): QueueLagSnapshot {
    const oldest = this.pendingTimestamps[0];
    const maxPendingAgeMs = oldest ? Math.max(0, Date.now() - oldest) : 0;
    return {
      pendingCount: this.pendingTimestamps.length,
      totalEnqueued: this.totalEnqueued,
      totalAcknowledged: this.totalAcknowledged,
      deduplicatedCount: this.deduplicatedCount,
      healthy: this.healthy,
      maxPendingAgeMs,
    };
  }

  listEnqueued(): readonly QueueEventEnvelope[] {
    return [...this.items];
  }
}
