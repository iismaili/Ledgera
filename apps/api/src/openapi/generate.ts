import 'reflect-metadata';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildOpenApiDocument, createApiApp } from '../app.factory.js';

async function main(): Promise<void> {
  const checkOnly = process.argv.includes('--check');
  const outputPath = resolve(process.cwd(), 'openapi.json');

  const app = await createApiApp();
  await app.init();

  try {
    const document = buildOpenApiDocument(app);
    const serialized = `${JSON.stringify(document, null, 2)}\n`;

    if (checkOnly) {
      if (!existsSync(outputPath)) {
        console.error(
          'OpenAPI dosyası bulunamadı: apps/api/openapi.json. Önce openapi:generate çalıştırın.',
        );
        process.exitCode = 1;
        return;
      }
      const existing = readFileSync(outputPath, 'utf-8');
      if (existing !== serialized) {
        console.error(
          'OpenAPI sözleşme sapması (drift) tespit edildi! `pnpm openapi:generate` çalıştırıp diff inceleyin.',
        );
        process.exitCode = 1;
        return;
      }
      console.log('OpenAPI sözleşmesi güncel.');
      return;
    }

    writeFileSync(outputPath, serialized, 'utf-8');
    console.log(`OpenAPI sözleşmesi üretildi: ${outputPath}`);
  } finally {
    await app.close();
  }
}

main().catch((err: unknown) => {
  console.error('OpenAPI üretim hatası:', err instanceof Error ? err.message : err);
  process.exit(1);
});
