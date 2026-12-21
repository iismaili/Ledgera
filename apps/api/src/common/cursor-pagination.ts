import { createHmac, timingSafeEqual } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from '@ledgera/contracts';

export interface CursorScope {
  readonly tenantId: string;
  readonly companyId: string;
  readonly resource: string;
}

export interface KeysetCursorPayload {
  readonly createdAtIso: string;
  readonly id: string;
}

export interface CursorPageMeta {
  readonly limit: number;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly totalCount: number;
}

export interface CursorPageResult<T> {
  readonly items: T[];
  readonly meta: CursorPageMeta;
}

const DEFAULT_CURSOR_HMAC_SECRET = 'ledgera-cursor-integrity-v1-local';

function resolveCursorSecret(): string {
  return (
    process.env.CURSOR_HMAC_SECRET || process.env.SESSION_HMAC_SECRET || DEFAULT_CURSOR_HMAC_SECRET
  );
}

function signCursorBody(bodyB64: string, scope: CursorScope): string {
  return createHmac('sha256', resolveCursorSecret())
    .update(`${scope.tenantId}|${scope.companyId}|${scope.resource}|${bodyB64}`)
    .digest('base64url');
}

/**
 * Tenant + firma + kaynak kapsamına HMAC ile bağlı, opak keyset cursor üretir.
 * Başka bir tenant veya farklı bir liste kaynağına ait cursor yeniden oynatılamaz.
 */
export function encodeKeysetCursor(payload: KeysetCursorPayload, scope: CursorScope): string {
  const bodyB64 = Buffer.from(
    JSON.stringify({ t: payload.createdAtIso, i: payload.id }),
    'utf8',
  ).toString('base64url');
  const sig = signCursorBody(bodyB64, scope);
  return `${bodyB64}.${sig}`;
}

export function decodeKeysetCursor(cursor: string, scope: CursorScope): KeysetCursorPayload {
  if (!cursor || cursor.length > 256) {
    throw new BadRequestException({
      code: 'INVALID_CURSOR',
      message: 'Geçersiz sayfalama imleci (cursor).',
    });
  }

  const parts = cursor.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new BadRequestException({
      code: 'INVALID_CURSOR',
      message: 'Sayfalama imleci formatı geçersiz.',
    });
  }

  const [bodyB64, providedSig] = parts;
  const expectedSig = signCursorBody(bodyB64, scope);
  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    throw new BadRequestException({
      code: 'INVALID_CURSOR_SCOPE',
      message: 'Sayfalama imleci aktif tenant/firma kapsamıyla uyuşmuyor veya değiştirilmiş.',
    });
  }

  try {
    const parsed = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8')) as {
      t?: unknown;
      i?: unknown;
    };
    if (
      typeof parsed.t !== 'string' ||
      typeof parsed.i !== 'string' ||
      Number.isNaN(Date.parse(parsed.t)) ||
      parsed.i.length === 0
    ) {
      throw new Error('MALFORMED');
    }
    return { createdAtIso: parsed.t, id: parsed.i };
  } catch {
    throw new BadRequestException({
      code: 'INVALID_CURSOR',
      message: 'Sayfalama imleci çözümlenemedi.',
    });
  }
}

export function normalizePageLimit(rawLimit: number | string | undefined): number {
  if (rawLimit === undefined || rawLimit === null || rawLimit === '') {
    return DEFAULT_PAGE_LIMIT;
  }
  const n = typeof rawLimit === 'number' ? rawLimit : Number(rawLimit);
  if (!Number.isInteger(n) || n < 1) {
    throw new BadRequestException({
      code: 'INVALID_PAGE_LIMIT',
      message: `limit değeri 1 ile ${MAX_PAGE_LIMIT} arasında tam sayı olmalıdır.`,
    });
  }
  return Math.min(MAX_PAGE_LIMIT, n);
}

/**
 * `(createdAt DESC, id DESC)` sıralı veri kümesi üzerinde deterministik keyset cursor sayfalama uygular.
 * SQL karşılığı: `WHERE (created_at, id) < ($cursorTs, $cursorId) ORDER BY created_at DESC, id DESC LIMIT $limit + 1`.
 */
export function applyKeysetPagination<T>(
  records: readonly T[],
  options: {
    readonly scope: CursorScope;
    readonly limit?: number | string;
    readonly cursor?: string;
    readonly getCreatedAtIso: (item: T) => string;
    readonly getId: (item: T) => string;
  },
): CursorPageResult<T> {
  const limit = normalizePageLimit(options.limit);
  const sorted = [...records].sort((a, b) => {
    const tsCmp = options.getCreatedAtIso(b).localeCompare(options.getCreatedAtIso(a));
    if (tsCmp !== 0) {
      return tsCmp;
    }
    return options.getId(b).localeCompare(options.getId(a));
  });

  const totalCount = sorted.length;
  let filtered = sorted;

  if (options.cursor) {
    const decoded = decodeKeysetCursor(options.cursor, options.scope);
    filtered = sorted.filter((item) => {
      const itemTs = options.getCreatedAtIso(item);
      if (itemTs < decoded.createdAtIso) {
        return true;
      }
      if (itemTs > decoded.createdAtIso) {
        return false;
      }
      return options.getId(item) < decoded.id;
    });
  }

  const hasMore = filtered.length > limit;
  const pageItems = hasMore ? filtered.slice(0, limit) : filtered;
  const lastItem = pageItems.length > 0 ? pageItems[pageItems.length - 1] : null;
  const nextCursor =
    hasMore && lastItem
      ? encodeKeysetCursor(
          {
            createdAtIso: options.getCreatedAtIso(lastItem),
            id: options.getId(lastItem),
          },
          options.scope,
        )
      : null;

  return {
    items: pageItems,
    meta: {
      limit,
      nextCursor,
      hasMore,
      totalCount,
    },
  };
}
