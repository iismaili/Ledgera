import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sanitizeUntrustedText, parseSafeXmlPreviewLines } from '../src/lib/safe-preview';
import { buildCspHeader, buildSecurityHeaders } from '../src/lib/security-headers';

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry)) {
      results.push(full);
    }
  }
  return results;
}

describe('FAZ-13 Web Güvenlik Sertleştirme Doğrulaması (WEB-GUVENLIK-SERTLESTIRME.md)', () => {
  it('enforces all required HTTP security headers including optional HSTS and strict nonce CSP', () => {
    const csp = buildCspHeader('nonce-faz13-abc');
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self' 'nonce-nonce-faz13-abc' 'strict-dynamic'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');

    const prodHeaders = buildSecurityHeaders('nonce-faz13-abc', 'enforce', { enableHsts: true });
    expect(prodHeaders['Content-Security-Policy']).toBeDefined();
    expect(prodHeaders['Content-Security-Policy']).toContain(
      'report-uri /api/v1/security/csp-report',
    );
    expect(prodHeaders['Content-Security-Policy']).toContain('report-to csp-endpoint');
    expect(prodHeaders['Reporting-Endpoints']).toBe('csp-endpoint="/api/v1/security/csp-report"');
    expect(prodHeaders['Content-Security-Policy-Report-Only']).toBeUndefined();
    expect(prodHeaders['Strict-Transport-Security']).toBe('max-age=31536000; includeSubDomains');
    expect(prodHeaders['X-Content-Type-Options']).toBe('nosniff');
    expect(prodHeaders['X-Frame-Options']).toBe('DENY');
    expect(prodHeaders['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
    expect(prodHeaders['Permissions-Policy']).toContain('camera=()');
    expect(prodHeaders['Cross-Origin-Opener-Policy']).toBe('same-origin');

    const devHeaders = buildSecurityHeaders('nonce-dev', 'report-only', { enableHsts: false });
    expect(devHeaders['Strict-Transport-Security']).toBeUndefined();
  });

  it('publishes RFC 9116 compliant /.well-known/security.txt', () => {
    const securityTxtPath = resolve(__dirname, '../public/.well-known/security.txt');
    const content = readFileSync(securityTxtPath, 'utf8');
    expect(content).toContain('Contact:');
    expect(content).toContain('Expires:');
    expect(content).toContain('Preferred-Languages: tr, en');
    expect(content).toContain('Canonical:');
  });

  it('contains zero dangerous DOM sinks (dangerouslySetInnerHTML, innerHTML, eval, new Function) in web source', () => {
    const srcRoot = resolve(__dirname, '../src');
    const files = collectSourceFiles(srcRoot);
    expect(files.length).toBeGreaterThan(0);

    const forbiddenPatterns = [
      /dangerouslySetInnerHTML/,
      /\.innerHTML\s*=/,
      /document\.write\s*\(/,
      /\beval\s*\(/,
      /\bnew\s+Function\s*\(/,
    ];

    for (const file of files) {
      const contentWithoutComments = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|\s)\/\/.*$/gm, '');
      for (const pattern of forbiddenPatterns) {
        expect(
          pattern.test(contentWithoutComments),
          `${file} içinde yasaklı desen bulundu: ${pattern}`,
        ).toBe(false);
      }
    }
  });

  it('sanitizes XSS/bidi/control characters in untrusted OCR/XML preview without executing HTML', () => {
    const malicious =
      '\u202E<script>alert("xss")</script>\u0000\n<Invoice><Note>Test</Note></Invoice>';
    const sanitized = sanitizeUntrustedText(malicious);
    expect(sanitized).not.toContain('\u202E');
    expect(sanitized).not.toContain('\u0000');

    const lines = parseSafeXmlPreviewLines(malicious, [{ key: 'note', value: 'Test' }]);
    expect(lines.length).toBe(2);
    expect(lines[1]?.matchedFieldKey).toBe('note');
  });
});
