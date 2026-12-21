#!/usr/bin/env node
/**
 * Next.js production bundle boyutu bütçe kontrolü (FAZ-03 & FAZ-04 performans bütçesi).
 * `.next/static/chunks` toplam/tekil chunk limitlerini ve `app-build-manifest.json`
 * üzerinden route başına JS (gzip ve sıkıştırılmamış) bütçesini denetler.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const MAX_SINGLE_CHUNK_KB = 250;
const MAX_TOTAL_JS_KB = 900;
const MAX_ROUTE_GZIP_JS_KB = 150;
const MAX_ROUTE_RAW_JS_KB = 450;

const nextDir = resolve(process.cwd(), 'apps/web/.next');
const chunksDir = join(nextDir, 'static/chunks');

if (!existsSync(chunksDir)) {
  console.error(`Bundle klasörü bulunamadı: ${chunksDir}. Önce "pnpm build" çalıştırın.`);
  process.exit(1);
}

function collectJsFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(fullPath));
    } else if (entry.name.endsWith('.js')) {
      results.push({ path: fullPath, bytes: statSync(fullPath).size });
    }
  }
  return results;
}

const files = collectJsFiles(chunksDir);
if (files.length === 0) {
  console.error('Hiç üretilmiş JS chunk dosyası bulunamadı.');
  process.exit(1);
}

const totalBytes = files.reduce((acc, f) => acc + f.bytes, 0);
const totalKb = totalBytes / 1024;
const largest = files.reduce((max, f) => (f.bytes > max.bytes ? f : max), files[0]);
const largestKb = largest.bytes / 1024;

console.log(
  `Bundle bütçesi kontrolü: ${files.length} JS chunk | Toplam: ${totalKb.toFixed(1)} KB (limit: ${MAX_TOTAL_JS_KB} KB) | En büyük: ${largestKb.toFixed(1)} KB (limit: ${MAX_SINGLE_CHUNK_KB} KB)`,
);

let failed = false;
if (totalKb > MAX_TOTAL_JS_KB) {
  console.error(
    `HATA: Toplam JS boyutu bütçeyi aştı (${totalKb.toFixed(1)} KB > ${MAX_TOTAL_JS_KB} KB).`,
  );
  failed = true;
}
if (largestKb > MAX_SINGLE_CHUNK_KB) {
  console.error(
    `HATA: Tekil JS chunk boyutu bütçeyi aştı (${largestKb.toFixed(1)} KB > ${MAX_SINGLE_CHUNK_KB} KB): ${largest.path}`,
  );
  failed = true;
}

const appManifestPath = join(nextDir, 'app-build-manifest.json');
if (existsSync(appManifestPath)) {
  const manifest = JSON.parse(readFileSync(appManifestPath, 'utf8'));
  const pages = manifest.pages ?? {};
  for (const [route, assets] of Object.entries(pages)) {
    if (!Array.isArray(assets) || !route.endsWith('/page')) {
      continue;
    }
    const jsAssets = [...new Set(assets.filter((a) => typeof a === 'string' && a.endsWith('.js')))];
    let routeRawBytes = 0;
    let routeGzipBytes = 0;
    for (const rel of jsAssets) {
      const full = join(nextDir, rel);
      if (existsSync(full)) {
        const content = readFileSync(full);
        routeRawBytes += content.length;
        routeGzipBytes += gzipSync(content).length;
      }
    }
    const routeRawKb = routeRawBytes / 1024;
    const routeGzipKb = routeGzipBytes / 1024;
    console.log(
      `  Route ${route}: ${routeGzipKb.toFixed(1)} KB gzip (limit: ${MAX_ROUTE_GZIP_JS_KB} KB) | ${routeRawKb.toFixed(1)} KB raw (limit: ${MAX_ROUTE_RAW_JS_KB} KB)`,
    );
    if (routeGzipKb > MAX_ROUTE_GZIP_JS_KB) {
      console.error(
        `HATA: Route gzip JS bütçesi aşıldı (${route}: ${routeGzipKb.toFixed(1)} KB > ${MAX_ROUTE_GZIP_JS_KB} KB).`,
      );
      failed = true;
    }
    if (routeRawKb > MAX_ROUTE_RAW_JS_KB) {
      console.error(
        `HATA: Route raw JS bütçesi aşıldı (${route}: ${routeRawKb.toFixed(1)} KB > ${MAX_ROUTE_RAW_JS_KB} KB).`,
      );
      failed = true;
    }
  }
}

if (failed) {
  process.exit(1);
}
console.log('TAMAM: Next.js toplam, tekil ve route bazlı JS bütçesi sınırlar içinde.');
