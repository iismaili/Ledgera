import { describe, expect, it } from 'vitest';
import { buildCspHeader, buildSecurityHeaders } from '../src/lib/security-headers';

describe('@ledgera/web security headers', () => {
  it('builds nonce-based CSP without unsafe-inline or unsafe-eval', () => {
    const csp = buildCspHeader('test-nonce-123');
    expect(csp).toContain("script-src 'self' 'nonce-test-nonce-123' 'strict-dynamic'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
  });

  it('switches between Report-Only and Enforce modes cleanly', () => {
    const reportOnly = buildSecurityHeaders('n1', 'report-only');
    expect(reportOnly['Content-Security-Policy-Report-Only']).toBeDefined();
    expect(reportOnly['Content-Security-Policy']).toBeUndefined();
    expect(reportOnly['X-Content-Type-Options']).toBe('nosniff');
    expect(reportOnly['X-Frame-Options']).toBe('DENY');

    const enforce = buildSecurityHeaders('n2', 'enforce');
    expect(enforce['Content-Security-Policy']).toBeDefined();
    expect(enforce['Content-Security-Policy-Report-Only']).toBeUndefined();
  });
});
