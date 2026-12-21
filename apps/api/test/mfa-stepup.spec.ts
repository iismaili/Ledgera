import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME } from '@ledgera/contracts';
import {
  ALLOWED_ORIGIN,
  SYNTHETIC_IDS,
  createAuthTestHarness,
  type Harness,
} from './helpers/auth-test-harness.js';

describe('FAZ-05: MFA (TOTP + Recovery Codes) & Step-Up Enforcement', () => {
  let harness: Harness | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.app.close();
      harness = null;
    }
  });

  it('encrypts TOTP secret at rest, requires MFA verification on login, rotates session, and supports single-use recovery code', async () => {
    harness = await createAuthTestHarness();
    const initial = await harness.loginAs('admin.a@example.invalid');

    // MFA kurulumu
    const setupRes = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/mfa/setup')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', initial.cookie)
      .set(CSRF_HEADER_NAME, initial.csrfToken)
      .expect(200);

    const secretBase32 = String(setupRes.body.secretBase32);
    const recoveryCodes = setupRes.body.recoveryCodes as string[];
    expect(setupRes.body.otpauthUri).toContain('otpauth://totp/');
    expect(recoveryCodes.length).toBe(8);

    // Veritabanında TOTP sırrı AEAD şifreli tutulmalı (düz metin yok)
    const userInDb = await harness.store.findUserById(SYNTHETIC_IDS.adminA);
    expect(userInDb?.mfaSecretEncrypted).toBeTruthy();
    expect(userInDb?.mfaSecretEncrypted).not.toContain(secretBase32);
    expect(userInDb?.mfaRecoveryCodeHashes).not.toContain(recoveryCodes[0]);

    // TOTP koduyla doğrula ve etkinleştir
    const code = harness.crypto.generateTotpCode(secretBase32, harness.nowMs);
    const verifyRes = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/mfa/verify')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', initial.cookie)
      .set(CSRF_HEADER_NAME, initial.csrfToken)
      .send({ code })
      .expect(200);
    expect(verifyRes.body.mfaVerified).toBe(true);

    // Yeni girişte mfaPending = true olmalı ve korumalı uçlar 403 MFA_REQUIRED dönmeli
    const secondLogin = await harness.loginAs('admin.a@example.invalid');
    expect(secondLogin.body.mfaRequired).toBe(true);

    const blockedRes = await request(harness.app.getHttpServer())
      .get('/api/v1/tenant/members')
      .set('Cookie', secondLogin.cookie)
      .expect(403);
    expect(blockedRes.body.error.code).toBe('MFA_REQUIRED');

    // Tek kullanımlık kurtarma kodu ile MFA tamamla
    const recoveryVerify = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/mfa/verify')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', secondLogin.cookie)
      .set(CSRF_HEADER_NAME, secondLogin.csrfToken)
      .send({ recoveryCode: recoveryCodes[0] })
      .expect(200);

    const rotatedCookie =
      ((recoveryVerify.headers['set-cookie'] as unknown as string[])?.[0] ?? '').split(';')[0] ??
      '';
    expect(rotatedCookie).not.toBe(secondLogin.cookie);

    // Eski MFA-bekleyen çerez iptal edilmiş, yeni çerez korumalı uca erişebilir
    await request(harness.app.getHttpServer())
      .get('/api/v1/tenant/members')
      .set('Cookie', secondLogin.cookie)
      .expect(401);
    await request(harness.app.getHttpServer())
      .get('/api/v1/tenant/members')
      .set('Cookie', rotatedCookie)
      .expect(200);

    // Aynı kurtarma kodu bir daha kullanılamaz
    const thirdLogin = await harness.loginAs('admin.a@example.invalid');
    await request(harness.app.getHttpServer())
      .post('/api/v1/auth/mfa/verify')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', thirdLogin.cookie)
      .set(CSRF_HEADER_NAME, thirdLogin.csrfToken)
      .send({ recoveryCode: recoveryCodes[0] })
      .expect(401);
  });

  it('revokes session after 5 failed MFA verification attempts', async () => {
    harness = await createAuthTestHarness();
    const session = await harness.loginAs('approver.a@example.invalid');
    const setupRes = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/mfa/setup')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER_NAME, session.csrfToken)
      .expect(200);

    const validCode = harness.crypto.generateTotpCode(
      String(setupRes.body.secretBase32),
      harness.nowMs,
    );
    const wrongCode = validCode === '000000' ? '999999' : '000000';

    for (let i = 0; i < 5; i += 1) {
      await request(harness.app.getHttpServer())
        .post('/api/v1/auth/mfa/verify')
        .set('Origin', ALLOWED_ORIGIN)
        .set('Cookie', session.cookie)
        .set(CSRF_HEADER_NAME, session.csrfToken)
        .send({ code: wrongCode })
        .expect(401);
    }

    // 6. deneme oturumu iptal eder (429 MFA_CHALLENGE_REVOKED)
    const revoked = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/mfa/verify')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER_NAME, session.csrfToken)
      .send({ code: validCode })
      .expect(429);
    expect(revoked.body.error.code).toBe('MFA_CHALLENGE_REVOKED');

    // İptal edilen oturum artık /auth/me dahi çağıramaz
    await request(harness.app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', session.cookie)
      .expect(401);
  });

  it('enforces mandatory MFA policy for TENANT_ADMIN and APPROVER and expires step-up after 15 minutes', async () => {
    harness = await createAuthTestHarness({ enforceMfaForPrivilegedRoles: true });

    // Ayrıcalıklı rol (TENANT_ADMIN) MFA kurulu değilse korumalı uca erişemez
    const adminLogin = await harness.loginAs('admin.a@example.invalid');
    expect(adminLogin.body.mfaEnrollmentRequired).toBe(true);
    await request(harness.app.getHttpServer())
      .get('/api/v1/tenant/members')
      .set('Cookie', adminLogin.cookie)
      .expect(403);

    // MFA kur + doğrula
    const setupRes = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/mfa/setup')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminLogin.cookie)
      .set(CSRF_HEADER_NAME, adminLogin.csrfToken)
      .expect(200);
    const secret = String(setupRes.body.secretBase32);
    const totp = harness.crypto.generateTotpCode(secret, harness.nowMs);

    const verifyRes = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/mfa/verify')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminLogin.cookie)
      .set(CSRF_HEADER_NAME, adminLogin.csrfToken)
      .send({ code: totp })
      .expect(200);

    const verifiedCookie =
      ((verifyRes.headers['set-cookie'] as unknown as string[])?.[0] ?? '').split(';')[0] ?? '';
    const verifiedCsrf = String(verifyRes.body.csrfToken);

    // MFA politika gereği ayrıcalıklı rolde kapatılamaz
    const disableRes = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/mfa/disable')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', verifiedCookie)
      .set(CSRF_HEADER_NAME, verifiedCsrf)
      .expect(403);
    expect(disableRes.body.error.code).toBe('MFA_REQUIRED_BY_POLICY');

    // Step-up 15 dk içinde geçerli: üye rolü güncellemesi başarılı
    await request(harness.app.getHttpServer())
      .patch(`/api/v1/tenant/members/${SYNTHETIC_IDS.approverA}/role`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', verifiedCookie)
      .set(CSRF_HEADER_NAME, verifiedCsrf)
      .send({ role: 'TENANT_ADMIN' })
      .expect(200);

    // 15 dk + 1 sn sonra step-up düşer -> kritik aksiyon 403 STEP_UP_REQUIRED
    harness.advanceSeconds(15 * 60 + 1);
    const expiredStepUp = await request(harness.app.getHttpServer())
      .patch(`/api/v1/tenant/members/${SYNTHETIC_IDS.approverA}/role`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', verifiedCookie)
      .set(CSRF_HEADER_NAME, verifiedCsrf)
      .send({ role: 'MEMBER' })
      .expect(403);
    expect(expiredStepUp.body.error.code).toBe('STEP_UP_REQUIRED');

    // Taze TOTP ile step-up yenile ve işlemi tamamla
    const freshTotp = harness.crypto.generateTotpCode(secret, harness.nowMs);
    const stepUpRes = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/step-up')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', verifiedCookie)
      .set(CSRF_HEADER_NAME, verifiedCsrf)
      .send({ totpCode: freshTotp })
      .expect(200);

    const freshCookie =
      ((stepUpRes.headers['set-cookie'] as unknown as string[])?.[0] ?? '').split(';')[0] ?? '';
    const freshCsrf = String(stepUpRes.body.csrfToken);

    await request(harness.app.getHttpServer())
      .patch(`/api/v1/tenant/members/${SYNTHETIC_IDS.approverA}/role`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', freshCookie)
      .set(CSRF_HEADER_NAME, freshCsrf)
      .send({ role: 'MEMBER' })
      .expect(200);
  });
});
