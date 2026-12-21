import { NextResponse, type NextRequest } from 'next/server';
import { buildSecurityHeaders, type CspMode } from './lib/security-headers';

export function middleware(request: NextRequest): NextResponse {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const nonce = btoa(String.fromCharCode(...bytes));

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  const cspMode: CspMode = process.env.CSP_MODE === 'enforce' ? 'enforce' : 'report-only';
  const enableHsts =
    process.env.APP_ENV === 'production' ||
    process.env.APP_ENV === 'staging' ||
    process.env.ENABLE_HSTS === 'true';
  const cspReportUri = process.env.CSP_REPORT_URI || '/api/v1/security/csp-report';
  const headers = buildSecurityHeaders(nonce, cspMode, { enableHsts, cspReportUri });
  for (const [key, value] of Object.entries(headers)) {
    response.headers.set(key, value);
  }

  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
