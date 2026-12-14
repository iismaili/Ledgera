#!/usr/bin/env node
/**
 * Next.js production bundle boyutu bütçe kontrolü (FAZ-03 performans bütçesi).
 * `.next/static/chunks` içindeki ilk yükleme ve toplam JS boyutlarını eşik değerlerle denetler.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const MAX_SINGLE_CHUNK_KB = 250;
const MAX_TOTAL_JS_KB = 900;

const chunksDir = resolve(process.cwd(), 'apps/web/.next/static/chunks');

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

if (failed) {
  process.exit(1);
}
console.log('TAMAM: Next.js bundle boyutu bütçe içinde.');
