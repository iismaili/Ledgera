#!/usr/bin/env node
/**
 * FAZ-14 Şifreli Yedekleme, Bütünlük (Tamper) ve Geri Yükleme DR Tatbikatı (Yerel Sentetik Kanıt).
 * Gerçek kişisel veya mali veri kullanmaz; AES-256-GCM zarf şifreleme, SHA-256 manifest,
 * bozulma tespiti, yanlış anahtar reddi ve borç=alacak muhasebe bütünlüğünü kanıtlar.
 */
import { Buffer } from 'node:buffer';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function assert(condition, message) {
  if (!condition) {
    throw new Error(`DR_DRILL_FAILED: ${message}`);
  }
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function encryptBackup(plaintextBuf, passphrase) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([salt, iv, authTag, ciphertext]);
}

function decryptBackup(encryptedBuf, passphrase) {
  const salt = encryptedBuf.subarray(0, 16);
  const iv = encryptedBuf.subarray(16, 28);
  const authTag = encryptedBuf.subarray(28, 44);
  const ciphertext = encryptedBuf.subarray(44);
  const key = scryptSync(passphrase, salt, 32);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function main() {
  const startedAt = Date.now();
  const workDir = mkdtempSync(join(tmpdir(), 'ledgera-dr-drill-'));

  try {
    // 1. Sentetik çok kiracılı muhasebe yedeği üret (borç = alacak kuruş cinsinden tam eşit)
    const syntheticDbDump = {
      schemaVersion: '20261222000000_faz12_perf_composite_indexes',
      dataResidencyRegion: 'tr-istanbul',
      generatedAt: new Date().toISOString(),
      tenants: ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'],
      approvedJournalEntries: [
        {
          id: 'draft-synthetic-001',
          tenantId: '11111111-1111-4111-8111-111111111111',
          currency: 'TRY',
          lines: [
            { account: '153', debitMinor: '100000', creditMinor: '0' },
            { account: '191', debitMinor: '20000', creditMinor: '0' },
            { account: '320', debitMinor: '0', creditMinor: '120000' },
          ],
        },
        {
          id: 'draft-synthetic-002',
          tenantId: '22222222-2222-4222-8222-222222222222',
          currency: 'TRY',
          lines: [
            { account: '770', debitMinor: '45000', creditMinor: '0' },
            { account: '191', debitMinor: '9000', creditMinor: '0' },
            { account: '320', debitMinor: '0', creditMinor: '54000' },
          ],
        },
      ],
    };

    const plaintext = Buffer.from(JSON.stringify(syntheticDbDump, null, 2), 'utf8');
    const passphrase = `synthetic-drill-pass-${randomBytes(16).toString('hex')}`;
    const encrypted = encryptBackup(plaintext, passphrase);

    const encPath = join(workDir, 'backup.enc');
    const manifestPath = join(workDir, 'manifest.json');
    writeFileSync(encPath, encrypted);
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          cipher: 'aes-256-gcm-scrypt',
          plaintextSha256: sha256Hex(plaintext),
          encryptedSha256: sha256Hex(encrypted),
          encryptedSizeBytes: encrypted.length,
        },
        null,
        2,
      ),
    );

    // 2. Yanlış anahtar reddi doğrulaması
    let wrongKeyFailed = false;
    try {
      decryptBackup(readFileSync(encPath), 'wrong-passphrase-value');
    } catch {
      wrongKeyFailed = true;
    }
    assert(wrongKeyFailed, 'Yanlış anahtar şifreli yedeği çözememeli');

    // 3. Tek bayt kurcalama (tamper) tespiti doğrulaması
    const tampered = Buffer.from(readFileSync(encPath));
    tampered[tampered.length - 1] ^= 0xff;
    let tamperDetected = false;
    try {
      decryptBackup(tampered, passphrase);
    } catch {
      tamperDetected = true;
    }
    assert(tamperDetected, 'AES-256-GCM kurcalanmış yedek arşivini reddetmeli');

    // 4. Temiz geri yükleme, SHA-256 bütünlük ve borç=alacak mutabakat doğrulaması
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const loadedEnc = readFileSync(encPath);
    assert(sha256Hex(loadedEnc) === manifest.encryptedSha256, 'Şifreli SHA-256 eşleşmedi');

    const restoredBuf = decryptBackup(loadedEnc, passphrase);
    assert(sha256Hex(restoredBuf) === manifest.plaintextSha256, 'Çözülen SHA-256 eşleşmedi');

    const restored = JSON.parse(restoredBuf.toString('utf8'));
    assert(restored.tenants.length === 2, 'Tenant sayısı korunmalı');
    for (const entry of restored.approvedJournalEntries) {
      let debit = 0n;
      let credit = 0n;
      for (const line of entry.lines) {
        debit += BigInt(line.debitMinor);
        credit += BigInt(line.creditMinor);
      }
      assert(debit === credit, `Yevmiye fişi dengesiz: ${entry.id}`);
    }

    const elapsedMs = Date.now() - startedAt;
    console.log(
      `TAMAM: Şifreli yedekleme + kurcalama reddi + yanlış anahtar reddi + geri yükleme & borç=alacak DR tatbikatı başarılı (${elapsedMs} ms; RPO hedefi <= 5 dk, RTO hedefi <= 60 dk).`,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main();
