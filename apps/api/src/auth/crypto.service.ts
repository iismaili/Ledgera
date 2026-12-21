import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
  type ScryptOptions,
} from 'node:crypto';

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(derivedKey);
    });
  });
}

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const SALT_BYTES = 16;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

// NIST SP 800-63B uyumlu yaygın/sızmış parola kara listesi (temel koruma çekirdeği)
const COMMON_WEAK_PASSWORDS = new Set([
  'password1234',
  '123456789012',
  'qwertyuiop12',
  'admin1234567',
  'ledgera12345',
  'muhasebe1234',
  'parola123456',
  'sifre1234567',
  'welcome12345',
  'aaaaaaaaaaaa',
]);

export interface PasswordHasher {
  hash(plainPassword: string): Promise<string>;
  verify(plainPassword: string, storedHash: string): Promise<boolean>;
  verifyDummy(plainPassword: string): Promise<void>;
}

/**
 * Harici kurumsal/bulut OIDC sağlayıcıları (Keycloak, Entra ID, Google Workspace) için
 * ADR-0009 uyumlu federasyon sözleşmesi.
 */
export interface OidcVerifiedClaims {
  readonly issuer: string;
  readonly subject: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly fullName?: string;
}

export interface OidcIdentityProviderPort {
  readonly providerName: string;
  verifyIdToken(idToken: string, expectedNonce: string): Promise<OidcVerifiedClaims>;
}

export class CryptoService implements PasswordHasher {
  private readonly encryptionKey: Buffer;
  private readonly keyVersion: number;
  private readonly dummyHashPromise: Promise<string>;

  constructor(options?: { encryptionSecret?: string; keyVersion?: number }) {
    const rawSecret =
      options?.encryptionSecret ??
      process.env.MFA_ENCRYPTION_SECRET ??
      process.env.SESSION_SECRET ??
      'dev-only-ephemeral-mfa-key-never-use-in-production-32b';
    this.encryptionKey = createHash('sha256').update(rawSecret, 'utf8').digest();
    this.keyVersion = options?.keyVersion ?? 1;
    this.dummyHashPromise = this.hash('DummyConstantTimeVerificationPassword!99');
  }

  validatePasswordPolicy(password: string): { valid: boolean; reason?: string } {
    if (typeof password !== 'string') {
      return { valid: false, reason: 'Parola metin olmalıdır.' };
    }
    if (password.length < 12) {
      return { valid: false, reason: 'Parola en az 12 karakter olmalıdır.' };
    }
    if (password.length > 128) {
      return { valid: false, reason: 'Parola en fazla 128 karakter olabilir.' };
    }
    const normalized = password.trim().toLowerCase();
    if (COMMON_WEAK_PASSWORDS.has(normalized)) {
      return { valid: false, reason: 'Yaygın veya sızmış parolalar kabul edilmez.' };
    }
    if (/^(.)\1+$/.test(password)) {
      return { valid: false, reason: 'Tek karakter tekrarından oluşan parola kabul edilmez.' };
    }
    return { valid: true };
  }

  async hash(plainPassword: string): Promise<string> {
    const salt = randomBytes(SALT_BYTES);
    const derived = await scryptAsync(plainPassword, salt, SCRYPT_KEY_LENGTH, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM,
    });

    return `$scrypt$N=${SCRYPT_N},r=${SCRYPT_R},p=${SCRYPT_P}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
  }

  async verify(plainPassword: string, storedHash: string): Promise<boolean> {
    const parts = storedHash.split('$');
    const scheme = parts[1];
    const paramStr = parts[2];
    const saltB64 = parts[3];
    const expectedB64 = parts[4];
    if (parts.length !== 5 || scheme !== 'scrypt' || !paramStr || !saltB64 || !expectedB64) {
      return false;
    }

    const params = Object.fromEntries(
      paramStr.split(',').map((pair) => {
        const [k, v] = pair.split('=');
        return [k ?? '', Number(v)];
      }),
    );

    const N = params.N;
    const r = params.r;
    const p = params.p;
    if (
      N === undefined ||
      r === undefined ||
      p === undefined ||
      !Number.isInteger(N) ||
      !Number.isInteger(r) ||
      !Number.isInteger(p)
    ) {
      return false;
    }

    const salt = Buffer.from(saltB64, 'base64url');
    const expected = Buffer.from(expectedB64, 'base64url');
    if (salt.length < 8 || expected.length < 32) {
      return false;
    }

    const actual = await scryptAsync(plainPassword, salt, expected.length, {
      N,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    });

    if (actual.length !== expected.length) {
      return false;
    }
    return timingSafeEqual(actual, expected);
  }

  async verifyDummy(plainPassword: string): Promise<void> {
    const dummyHash = await this.dummyHashPromise;
    await this.verify(plainPassword, dummyHash);
  }

  generateOpaqueToken(byteLength = 32): string {
    return randomBytes(byteLength).toString('base64url');
  }

  sha256Hex(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
  }

  timingSafeEqualStrings(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) {
      return false;
    }
    return timingSafeEqual(bufA, bufB);
  }

  encryptSecret(plaintext: string): { ciphertext: string; keyVersion: number } {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      ciphertext: `v${this.keyVersion}:${iv.toString('base64url')}:${authTag.toString('base64url')}:${encrypted.toString('base64url')}`,
      keyVersion: this.keyVersion,
    };
  }

  decryptSecret(serialized: string): string {
    const parts = serialized.split(':');
    const versionPart = parts[0];
    const ivB64 = parts[1];
    const tagB64 = parts[2];
    const encB64 = parts[3];
    if (
      parts.length !== 4 ||
      !versionPart ||
      !versionPart.startsWith('v') ||
      !ivB64 ||
      !tagB64 ||
      !encB64
    ) {
      throw new Error('Geçersiz şifreli gizli anahtar biçimi.');
    }
    const iv = Buffer.from(ivB64, 'base64url');
    const authTag = Buffer.from(tagB64, 'base64url');
    const encrypted = Buffer.from(encB64, 'base64url');

    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return decrypted.toString('utf8');
  }

  generateTotpSecret(): string {
    return base32Encode(randomBytes(20));
  }

  buildOtpAuthUri(accountEmail: string, base32Secret: string, issuer = 'Ledgera'): string {
    const label = encodeURIComponent(`${issuer}:${accountEmail}`);
    const encodedIssuer = encodeURIComponent(issuer);
    return `otpauth://totp/${label}?secret=${base32Secret}&issuer=${encodedIssuer}&algorithm=SHA1&digits=6&period=30`;
  }

  generateTotpCode(base32Secret: string, timestampMs: number = Date.now(), periodSec = 30): string {
    const counter = Math.floor(timestampMs / 1000 / periodSec);
    return computeHotp(base32Decode(base32Secret), counter);
  }

  verifyTotpCode(
    base32Secret: string,
    candidateCode: string,
    timestampMs: number = Date.now(),
    windowSteps = 1,
    periodSec = 30,
  ): boolean {
    const normalized = candidateCode.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(normalized)) {
      return false;
    }

    const secretBytes = base32Decode(base32Secret);
    const baseCounter = Math.floor(timestampMs / 1000 / periodSec);
    let matched = false;
    for (let offset = -windowSteps; offset <= windowSteps; offset += 1) {
      const expected = computeHotp(secretBytes, baseCounter + offset);
      if (this.timingSafeEqualStrings(normalized, expected)) {
        matched = true;
      }
    }
    return matched;
  }

  generateRecoveryCodes(count = 8): { plainCodes: string[]; hashes: string[] } {
    const plainCodes: string[] = [];
    const hashes: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const partA = randomBytes(3).toString('hex').toUpperCase();
      const partB = randomBytes(3).toString('hex').toUpperCase();
      const code = `${partA}-${partB}`;
      plainCodes.push(code);
      hashes.push(this.sha256Hex(code));
    }
    return { plainCodes, hashes };
  }
}

function computeHotp(secretBytes: Buffer, counter: number): string {
  const counterBuf = Buffer.alloc(8);
  const bigCounter = BigInt(counter);
  counterBuf.writeBigUInt64BE(bigCounter, 0);

  const hmac = createHmac('sha1', secretBytes).update(counterBuf).digest();
  const lastByte = hmac.at(-1) ?? 0;
  const offset = lastByte & 0x0f;
  const b0 = hmac[offset] ?? 0;
  const b1 = hmac[offset + 1] ?? 0;
  const b2 = hmac[offset + 2] ?? 0;
  const b3 = hmac[offset + 3] ?? 0;
  const binary = ((b0 & 0x7f) << 24) | ((b1 & 0xff) << 16) | ((b2 & 0xff) << 8) | (b3 & 0xff);

  const otp = binary % 1_000_000;
  return otp.toString().padStart(6, '0');
}

function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) {
      throw new Error('Geçersiz Base32 karakteri.');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}
