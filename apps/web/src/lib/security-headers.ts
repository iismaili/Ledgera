export type CspMode = 'report-only' | 'enforce';

export const DEFAULT_CSP_REPORT_URI = '/api/v1/security/csp-report';

export function buildCspHeader(nonce: string, reportUri: string = DEFAULT_CSP_REPORT_URI): string {
  const directives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    'upgrade-insecure-requests',
  ];

  if (reportUri.trim().length > 0) {
    directives.push(`report-uri ${reportUri.trim()}`);
    directives.push('report-to csp-endpoint');
  }

  return directives.join('; ');
}

export interface SecurityHeaderOptions {
  readonly enableHsts?: boolean;
  readonly cspReportUri?: string;
}

export function buildSecurityHeaders(
  nonce: string,
  cspMode: CspMode,
  options: SecurityHeaderOptions = {},
): Record<string, string> {
  const cspHeaderName =
    cspMode === 'enforce' ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only';
  const reportUri = options.cspReportUri ?? DEFAULT_CSP_REPORT_URI;

  const headers: Record<string, string> = {
    [cspHeaderName]: buildCspHeader(nonce, reportUri),
    'Reporting-Endpoints': `csp-endpoint="${reportUri}"`,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
  };

  if (options.enableHsts) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }

  return headers;
}
