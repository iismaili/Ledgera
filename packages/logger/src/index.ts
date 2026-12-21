export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_KEY_RE =
  /(password|passwd|secret|token|cookie|authorization|api[_-]?key|private[_-]?key|tckn|vkn|iban|ocr[_-]?text|raw[_-]?xml|document[_-]?body|email|phone|credit[_-]?card)/i;

const ALLOWED_META_KEYS = new Set([
  'correlationId',
  'traceId',
  'spanId',
  'tenantId',
  'companyId',
  'actorUserId',
  'documentId',
  'draftId',
  'exportId',
  'jobId',
  'method',
  'path',
  'statusCode',
  'durationMs',
  'errorCode',
  'eventType',
  'queue',
  'attempt',
  'component',
  'version',
  'alertSeverity',
  'outcome',
  'violatedDirective',
  'budgetUtilizationPct',
]);

const INLINE_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\b(?:AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g,
  /(?:__Host-ledgera_sid|ledgera_sid|__Host-ledgera_session|ledgera_session|session_token|password|api_key)=[^;\s&]+/gi,
  /TR\d{2}(?:\s?\d{4}){5}\s?\d{2}\b/gi,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  /(?:postgres(?:ql)?|redis|amqps?):\/\/[^:\s]+:[^@\s]+@/gi,
];

export const REDACTED = '[REDACTED]';

export function redactString(input: string): string {
  let out = input;
  for (const pattern of INLINE_SECRET_PATTERNS) {
    out = out.replace(pattern, REDACTED);
  }
  return out;
}

export function sanitizeLogMeta(meta?: Record<string, unknown>): Record<string, unknown> {
  if (!meta) {
    return {};
  }
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      clean[key] = REDACTED;
      continue;
    }
    if (!ALLOWED_META_KEYS.has(key)) {
      continue;
    }
    if (typeof value === 'string') {
      clean[key] = redactString(value);
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      clean[key] = value;
    }
  }
  return clean;
}

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  service: string;
  message: string;
  meta: Record<string, unknown>;
}

export interface LoggerOptions {
  service: string;
  level?: LogLevel;
  sink?: (line: string) => void;
}

export class StructuredLogger {
  private readonly service: string;
  private readonly minWeight: number;
  private readonly sink: (line: string) => void;

  constructor(options: LoggerOptions) {
    this.service = options.service;
    this.minWeight = LEVEL_WEIGHT[options.level ?? 'info'];
    this.sink =
      options.sink ??
      ((line) => {
        const proc = (
          globalThis as { process?: { stdout?: { write: (chunk: string) => unknown } } }
        ).process;
        proc?.stdout?.write(`${line}\n`);
      });
  }

  private write(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    if (LEVEL_WEIGHT[level] < this.minWeight) {
      return;
    }
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      service: this.service,
      message: redactString(message),
      meta: sanitizeLogMeta(meta),
    };
    this.sink(JSON.stringify(entry));
  }

  debug(message: string, meta?: Record<string, unknown>): void {
    this.write('debug', message, meta);
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.write('info', message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.write('warn', message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.write('error', message, meta);
  }
}
