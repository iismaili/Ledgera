import { describe, expect, it } from 'vitest';
import { REDACTED, StructuredLogger, redactString, sanitizeLogMeta } from '../src/index.js';

describe('@ledgera/logger', () => {
  it('drops non-allowlisted fields and redacts sensitive keys', () => {
    const lines: string[] = [];
    const logger = new StructuredLogger({
      service: 'api',
      level: 'info',
      sink: (line) => lines.push(line),
    });

    logger.info('Belge alındı', {
      correlationId: 'corr-123',
      tenantId: 'ten-1',
      password: 'super-secret-value',
      ocrText: 'Müşteri fatura ham metni',
      rawXml: '<Invoice>gizli</Invoice>',
      unexpectedField: 'should-not-appear',
    });

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? '{}') as {
      service: string;
      meta: Record<string, unknown>;
    };
    expect(parsed.service).toBe('api');
    expect(parsed.meta.correlationId).toBe('corr-123');
    expect(parsed.meta.tenantId).toBe('ten-1');
    expect(parsed.meta.password).toBe(REDACTED);
    expect(parsed.meta.ocrText).toBe(REDACTED);
    expect(parsed.meta.rawXml).toBe(REDACTED);
    expect(parsed.meta.unexpectedField).toBeUndefined();
  });

  it('redacts inline Bearer tokens, IBANs, emails and connection strings', () => {
    const redacted = redactString(
      'Auth Bearer eyJhbGciOi.payload.sig email test@example.com iban TR330006100519786457841326 db postgresql://user:pass@localhost:5432/db',
    );
    expect(redacted).not.toContain('eyJhbGciOi');
    expect(redacted).not.toContain('test@example.com');
    expect(redacted).not.toContain('TR330006100519786457841326');
    expect(redacted).not.toContain('user:pass');
  });

  it('handles undefined metadata safely', () => {
    expect(sanitizeLogMeta(undefined)).toEqual({});
  });
});
