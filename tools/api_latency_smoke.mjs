#!/usr/bin/env node
/**
 * API gecikme smoke testi (FAZ-01 NFR: p95 <= 300 ms).
 * Derlenmiş NestJS uygulamasını geçici loopback portta başlatıp sağlık uçlarına örnek istek atar.
 */
import { performance } from 'node:perf_hooks';
import { createApiApp } from '../apps/api/dist/app.factory.js';

const ITERATIONS = 30;
const P95_BUDGET_MS = 300;

async function main() {
  const app = await createApiApp();
  await app.listen(0, '127.0.0.1');

  const address = app.getHttpServer().address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}/api/v1/health/live`;

  const durations = [];
  try {
    // Isınma isteği
    const warmup = await fetch(baseUrl);
    if (!warmup.ok) {
      throw new Error(`Isınma isteği başarısız: HTTP ${warmup.status}`);
    }

    for (let i = 0; i < ITERATIONS; i += 1) {
      const start = performance.now();
      const res = await fetch(baseUrl, {
        headers: { 'x-correlation-id': `smoke-latency-${i}` },
      });
      if (!res.ok) {
        throw new Error(`Smoke testi isteği başarısız: HTTP ${res.status}`);
      }
      await res.json();
      durations.push(performance.now() - start);
    }
  } finally {
    await app.close();
  }

  durations.sort((a, b) => a - b);
  const p95Index = Math.min(durations.length - 1, Math.ceil(durations.length * 0.95) - 1);
  const p95 = durations[p95Index];
  const avg = durations.reduce((a, b) => a + b, 0) / durations.length;

  console.log(
    `API gecikme smoke testi (${ITERATIONS} istek): ortalama=${avg.toFixed(2)} ms | p95=${p95.toFixed(2)} ms (limit: <= ${P95_BUDGET_MS} ms)`,
  );

  if (p95 > P95_BUDGET_MS) {
    console.error(
      `HATA: API p95 gecikmesi bütçeyi aştı (${p95.toFixed(2)} ms > ${P95_BUDGET_MS} ms).`,
    );
    process.exit(1);
  }
  console.log('TAMAM: API gecikme smoke testi bütçe içinde.');
}

main().catch((err) => {
  console.error('API gecikme smoke testi hatası:', err instanceof Error ? err.message : err);
  process.exit(1);
});
