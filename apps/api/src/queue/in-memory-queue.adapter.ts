import { Injectable } from '@nestjs/common';
import {
  queueEventEnvelopeSchema,
  type QueueEnqueueResult,
  type QueueEventEnvelope,
  type QueuePort,
} from '@ledgera/contracts';

export const QUEUE_PORT_TOKEN = Symbol('QUEUE_PORT');

@Injectable()
export class InMemoryQueueAdapter implements QueuePort {
  private readonly seenKeys = new Map<string, string>();
  private readonly items: QueueEventEnvelope[] = [];

  async enqueue(envelope: QueueEventEnvelope): Promise<QueueEnqueueResult> {
    const validated = queueEventEnvelopeSchema.parse(envelope);
    const scopeKey = `${validated.tenantId}:${validated.idempotencyKey}`;
    const existingMessageId = this.seenKeys.get(scopeKey);

    if (existingMessageId) {
      return {
        messageId: existingMessageId,
        idempotencyKey: validated.idempotencyKey,
        accepted: true,
        deduplicated: true,
      };
    }

    this.seenKeys.set(scopeKey, validated.messageId);
    this.items.push(validated);
    return {
      messageId: validated.messageId,
      idempotencyKey: validated.idempotencyKey,
      accepted: true,
      deduplicated: false,
    };
  }

  async isHealthy(): Promise<boolean> {
    return true;
  }

  listEnqueued(): readonly QueueEventEnvelope[] {
    return [...this.items];
  }
}
