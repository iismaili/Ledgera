#!/usr/bin/env node
/**
 * FAZ-13 Canlı HTTP Güvenlik Başlıkları, CORS, Hata Maskeleme ve security.txt Doğrulama Aracı.
 * Derlenmiş NestJS API'sini geçici 127.0.0.1 loopback portunda başlatıp gerçek HTTP yanıt başlıklarını doğrular.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createApiApp } from '../apps/api/dist/app.factory.js';

const ROOT = resolve(import.meta.dirname, '..');

function assert(condition, message) {
  if (!condition) {
    throw new Error(`GUVENLIK_BASLIK_HATASI: ${message}`);
  }
}

async function main() {
  const app = await createApiApp({
    corsAllowedOrigins: ['https://app.ledgera.example'],
    enableHsts: true,
  });
  await app.listen(0, '127.0.0.1');

  const address = app.getHttpServer().address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}/api/v1`;

  try {
    // 1. Sağlık ucu canlı güvenlik başlıkları
    const liveRes = await fetch(`${baseUrl}/health/live`);
    assert(liveRes.status === 200, `/health/live HTTP 200 dönmeli (aldı: ${liveRes.status})`);
    assert(!liveRes.headers.get('x-powered-by'), 'X-Powered-By başlığı kaldırılmış olmalı');
    assert(
      liveRes.headers.get('x-content-type-options') === 'nosniff',
      'X-Content-Type-Options: nosniff zorunlu',
    );
    assert(liveRes.headers.get('x-frame-options') === 'DENY', 'X-Frame-Options: DENY zorunlu');
    assert(
      liveRes.headers.get('referrer-policy') === 'strict-origin-when-cross-origin',
      'Referrer-Policy: strict-origin-when-cross-origin zorunlu',
    );
    assert(
      (liveRes.headers.get('permissions-policy') ?? '').includes('camera=()'),
      'Permissions-Policy kullanılmayan özellikleri kapatmalı',
    );
    assert(
      liveRes.headers.get('cross-origin-opener-policy') === 'same-origin',
      'Cross-Origin-Opener-Policy: same-origin zorunlu',
    );
    assert(
      (liveRes.headers.get('content-security-policy') ?? '').includes("frame-ancestors 'none'"),
      'API CSP frame-ancestors none içermeli',
    );
    assert(
      (liveRes.headers.get('content-security-policy') ?? '').includes(
        'report-uri /api/v1/security/csp-report',
      ),
      'API CSP report-uri içermeli',
    );
    assert(
      (liveRes.headers.get('reporting-endpoints') ?? '').includes('/api/v1/security/csp-report'),
      'Reporting-Endpoints başlığı tanımlı olmalı',
    );
    assert(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/.test(liveRes.headers.get('traceparent') ?? ''),
      'W3C traceparent başlığı üretilmeli',
    );
    assert(
      liveRes.headers.get('strict-transport-security') === 'max-age=31536000; includeSubDomains',
      'HSTS max-age=31536000; includeSubDomains zorunlu',
    );
    assert(
      liveRes.headers.get('cache-control') === 'no-store',
      'API Cache-Control: no-store zorunlu',
    );

    // 1b. Canlı CSP rapor toplayıcı, herkese açık durum ucu ve korumalı metrik ucu
    const cspRes = await fetch(`${baseUrl}/security/csp-report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/csp-report' },
      body: JSON.stringify({
        'csp-report': {
          'document-uri': 'https://app.ledgera.example/status',
          'blocked-uri': 'inline',
          'violated-directive': 'script-src',
        },
      }),
    });
    assert(cspRes.status === 204, `/security/csp-report HTTP 204 dönmeli (aldı: ${cspRes.status})`);

    const statusRes = await fetch(`${baseUrl}/status`);
    assert(statusRes.status === 200, `/status HTTP 200 dönmeli (aldı: ${statusRes.status})`);
    const statusJson = await statusRes.json();
    assert(statusJson.overallStatus === 'operational', '/status operational dönmeli');

    const unauthMetrics = await fetch(`${baseUrl}/metrics`);
    assert(
      unauthMetrics.status === 401,
      `/metrics yetkisiz erişimde 401 dönmeli (aldı: ${unauthMetrics.status})`,
    );

    // 2. İzinli CORS Origin testi (credentials: true, wildcard yok)
    const allowedCors = await fetch(`${baseUrl}/health/live`, {
      headers: { Origin: 'https://app.ledgera.example' },
    });
    assert(
      allowedCors.headers.get('access-control-allow-origin') === 'https://app.ledgera.example',
      'İzinli origin Access-Control-Allow-Origin olarak dönmeli',
    );
    assert(
      allowedCors.headers.get('access-control-allow-credentials') === 'true',
      'Access-Control-Allow-Credentials: true olmalı',
    );

    // 3. Yasaklı CORS Origin testi -> 403
    const deniedCors = await fetch(`${baseUrl}/health/live`, {
      headers: { Origin: 'https://evil-attacker.invalid' },
    });
    assert(deniedCors.status === 403, `Yasaklı origin 403 dönmeli (aldı: ${deniedCors.status})`);
    assert(
      !deniedCors.headers.get('access-control-allow-origin'),
      'Yasaklı origin için ACAO başlığı dönmemeli',
    );

    // 4. 404 hata yanıtında stack trace sızıntısı olmaması
    const notFound = await fetch(`${baseUrl}/non-existent-security-probe`);
    assert(notFound.status === 404, 'Bilinmeyen uç 404 dönmeli');
    const errText = await notFound.text();
    assert(
      !errText.includes('at ') && !errText.includes('node_modules'),
      'Hata yanıtı stack trace sızdırmamalı',
    );

    // 5. Web security.txt kontrolü
    const securityTxtPath = join(ROOT, 'apps', 'web', 'public', '.well-known', 'security.txt');
    assert(existsSync(securityTxtPath), 'apps/web/public/.well-known/security.txt bulunmalı');
    const secTxt = readFileSync(securityTxtPath, 'utf8');
    assert(
      secTxt.includes('Contact:') && secTxt.includes('Expires:'),
      'security.txt RFC 9116 alanlarını içermeli',
    );

    console.log(
      'TAMAM: Canlı API güvenlik başlıkları (CSP, HSTS, nosniff, DENY, COOP, Referrer-Policy, Permissions-Policy, CORS allowlist, no-stack-trace) ve security.txt doğrulandı.',
    );
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
