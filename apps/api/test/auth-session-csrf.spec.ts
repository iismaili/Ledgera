import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME, SESSION_COOKIE_PROD_NAME } from '@ledgera/contracts';
import { AuthService } from '../dist/auth/auth.service.js';
import {
  ALLOWED_ORIGIN,
  SYNTHETIC_IDS,
  SYNTHETIC_PASS,
  createAuthTestHarness,
  type Harness,
} from './helpers/auth-test-harness.js';

describe('FAZ-05: Auth, Session Cookies, CSRF, Rate-Limit & One-Time Tokens', () => {
  let harness: Harness | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.app.close();
      harness = null;
    }
  });

  it('issues __Host- Secure HttpOnly SameSite=Lax cookie without Domain in production mode', async () => {
    harness = await createAuthTestHarness({ secureCookies: true, enableHsts: true });

    const res = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'viewer.a@example.invalid', password: SYNTHETIC_PASS })
      .expect(200);

    const setCookie = (res.headers['set-cookie'] as unknown as string[])?.[0] ?? '';
    expect(setCookie.startsWith(`${SESSION_COOKIE_PROD_NAME}=`)).toBe(true);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).not.toMatch(/Domain=/i);

    // Ham oturum tokenı asla veritabanında düz metin saklanmaz
    const rawCookieToken = decodeURIComponent((setCookie.split(';')[0] ?? '').split('=')[1] ?? '');
    const storedByHash = await harness.store.findSessionByTokenHash(
      harness.crypto.sha256Hex(rawCookieToken),
    );
    expect(storedByHash).not.toBeNull();
    expect(storedByHash?.tokenHash).not.toBe(rawCookieToken);
    expect(storedByHash?.csrfTokenHash).not.toBe(res.body.csrfToken);
  });

  it('prevents account enumeration on login and password reset requests', async () => {
    harness = await createAuthTestHarness();

    const unknownUserRes = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'nonexistent.user@example.invalid', password: SYNTHETIC_PASS })
      .expect(401);

    const wrongPassRes = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'viewer.a@example.invalid', password: 'WrongPassword!12345' })
      .expect(401);

    expect(unknownUserRes.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(wrongPassRes.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(unknownUserRes.body.error.message).toBe(wrongPassRes.body.error.message);

    const resetKnown = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/password-reset/request')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'viewer.a@example.invalid' })
      .expect(200);

    const resetUnknown = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/password-reset/request')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'ghost.user@example.invalid' })
      .expect(200);

    expect(resetKnown.body).toEqual(resetUnknown.body);
  });

  it('enforces CSRF token and Origin validation on mutating authenticated requests', async () => {
    harness = await createAuthTestHarness();
    const session = await harness.loginAs('viewer.a@example.invalid');

    // Eksik CSRF token -> 403
    const missingCsrf = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', session.cookie)
      .expect(403);
    expect(missingCsrf.body.error.code).toBe('INVALID_CSRF_TOKEN');

    // Yanlış CSRF token -> 403
    const badCsrf = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER_NAME, 'wrong-csrf-token-value-1234567890')
      .expect(403);
    expect(badCsrf.body.error.code).toBe('INVALID_CSRF_TOKEN');

    // Kötü niyetli Origin -> 403
    const badOrigin = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Origin', 'https://attacker.invalid')
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER_NAME, session.csrfToken)
      .expect(403);
    expect(badOrigin.body.error.code).toBe('CORS_ORIGIN_NOT_ALLOWED');

    // Geçerli CSRF + Origin -> 200 ve anında oturum iptali
    const logoutRes = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER_NAME, session.csrfToken)
      .expect(200);
    expect(logoutRes.body.loggedOut).toBe(true);
    expect((logoutRes.headers['set-cookie'] as unknown as string[])?.[0] ?? '').toContain(
      'Max-Age=0',
    );

    // Çıkış sonrası aynı çerezle erişim anında 401
    await request(harness.app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', session.cookie)
      .expect(401);

    // JSON dışı Content-Type (form/text CSRF denemesi) reddedilir
    const secondSession = await harness.loginAs('viewer.a@example.invalid');
    const badContentType = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/switch-company')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', secondSession.cookie)
      .set(CSRF_HEADER_NAME, secondSession.csrfToken)
      .set('Content-Type', 'text/plain')
      .send('companyId=foo')
      .expect(403);
    expect(badContentType.body.error.code).toBe('UNSUPPORTED_CONTENT_TYPE');

    // Tüm cihazlardan çıkış (/auth/logout-all) tüm oturumları anında iptal eder
    const thirdSession = await harness.loginAs('viewer.a@example.invalid');
    const logoutAllRes = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/logout-all')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', secondSession.cookie)
      .set(CSRF_HEADER_NAME, secondSession.csrfToken)
      .expect(200);
    expect(logoutAllRes.body.revokedCount).toBeGreaterThanOrEqual(2);

    await request(harness.app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', thirdSession.cookie)
      .expect(401);
  });

  it('rotates session cookie & CSRF on step-up and expires sessions after idle/absolute TTL', async () => {
    harness = await createAuthTestHarness();
    const initial = await harness.loginAs('viewer.a@example.invalid');

    const rotated = await harness.stepUpWithPassword(initial);
    expect(rotated.cookie).not.toBe(initial.cookie);
    expect(rotated.csrfToken).not.toBe(initial.csrfToken);

    // Eski çerez geçersizleştirilmiş olmalı (session fixation koruması)
    await request(harness.app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', initial.cookie)
      .expect(401);

    // Yeni çerez geçerli
    await request(harness.app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', rotated.cookie)
      .expect(200);

    // 30 dk hareketsizlik (idle TTL = 1800 sn) sonrası oturum düşmeli
    harness.advanceSeconds(1801);
    await request(harness.app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', rotated.cookie)
      .expect(401);

    // Mutlak 12 saat (43200 sn) sınırı aktif kullanımda bile dolmalı
    const fresh = await harness.loginAs('viewer.a@example.invalid');
    for (let i = 0; i < 24; i += 1) {
      harness.advanceSeconds(1700);
      await request(harness.app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Cookie', fresh.cookie)
        .expect(200);
    }
    harness.advanceSeconds(2500);
    await request(harness.app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', fresh.cookie)
      .expect(401);
  });

  it('throttles login brute-force attempts and locks account temporarily (429)', async () => {
    harness = await createAuthTestHarness();

    for (let i = 0; i < 5; i += 1) {
      await request(harness.app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('Origin', ALLOWED_ORIGIN)
        .send({ email: 'uploader.a@example.invalid', password: 'WrongPassword!12345' })
        .expect(401);
    }

    // 6. deneme (doğru parola olsa dahi) 429 ile engellenir
    const blocked = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'uploader.a@example.invalid', password: SYNTHETIC_PASS })
      .expect(429);
    expect(['LOGIN_THROTTLED', 'ACCOUNT_LOCKED']).toContain(blocked.body.error.code);
  });

  it('handles single-use hashed password reset tokens, expiry, and revokes all active sessions', async () => {
    harness = await createAuthTestHarness();
    const session1 = await harness.loginAs('viewer.a@example.invalid');
    const session2 = await harness.loginAs('viewer.a@example.invalid');

    const authService = harness.app.get(AuthService);
    const issued = await authService.requestPasswordReset('viewer.a@example.invalid', {
      correlationId: 'corr-reset-test-1',
      sourceIp: '127.0.0.1',
      userAgent: 'vitest',
    });
    expect(issued.issuedTokenForTesting).toBeDefined();
    const resetToken = issued.issuedTokenForTesting!;

    // Token veritabanında yalnızca SHA-256 hash ile saklanır
    const storedToken = await harness.store.findOneTimeTokenByHash(
      harness.crypto.sha256Hex(resetToken),
    );
    expect(storedToken).not.toBeNull();
    expect(storedToken?.tokenHash).not.toBe(resetToken);

    // Zayıf parola reddedilir
    await request(harness.app.getHttpServer())
      .post('/api/v1/auth/password-reset/confirm')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ token: resetToken, newPassword: 'short' })
      .expect(400);

    // Geçerli yeni parola ile sıfırlama başarılı ve tüm mevcut oturumlar iptal
    const newPassword = 'BrandNewStrongPassword!2026#99';
    await request(harness.app.getHttpServer())
      .post('/api/v1/auth/password-reset/confirm')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ token: resetToken, newPassword })
      .expect(200);

    // Aynı token tekrar kullanılamaz (single-use)
    await request(harness.app.getHttpServer())
      .post('/api/v1/auth/password-reset/confirm')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ token: resetToken, newPassword: 'AnotherStrongPassword!2026#99' })
      .expect(400);

    // Önceki tüm oturumlar anında iptal edilmiş olmalı
    await request(harness.app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', session1.cookie)
      .expect(401);
    await request(harness.app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', session2.cookie)
      .expect(401);

    // Yeni parola ile giriş başarılı
    await harness.loginAs('viewer.a@example.invalid', newPassword);

    // Süresi dolmuş token (15 dk + 1 sn) reddedilir
    const secondIssued = await authService.requestPasswordReset('viewer.a@example.invalid', {
      correlationId: 'corr-reset-test-2',
      sourceIp: '127.0.0.1',
      userAgent: 'vitest',
    });
    harness.advanceSeconds(15 * 60 + 1);
    await request(harness.app.getHttpServer())
      .post('/api/v1/auth/password-reset/confirm')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ token: secondIssued.issuedTokenForTesting, newPassword: 'ThirdStrongPassword!2026' })
      .expect(400);
  });

  it('handles single-use hashed invite tokens with step-up MFA and rejects cross-tenant company invites', async () => {
    harness = await createAuthTestHarness();
    const adminSession = await harness.loginAs('admin.a@example.invalid');

    // Step-up olmadan davet üretilemez
    await request(harness.app.getHttpServer())
      .post('/api/v1/tenant/invites')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set(CSRF_HEADER_NAME, adminSession.csrfToken)
      .send({
        email: 'new.accountant@example.invalid',
        tenantRole: 'MEMBER',
        companyId: SYNTHETIC_IDS.companyA1,
        companyRole: 'ACCOUNTANT',
      })
      .expect(403);

    const stepped = await harness.stepUpWithPassword(adminSession);

    // Başka tenant firmasına davet engellenir
    await request(harness.app.getHttpServer())
      .post('/api/v1/tenant/invites')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .send({
        email: 'new.accountant@example.invalid',
        tenantRole: 'MEMBER',
        companyId: SYNTHETIC_IDS.companyB1,
        companyRole: 'ACCOUNTANT',
      })
      .expect(403);

    // Geçerli davet oluştur
    const inviteRes = await request(harness.app.getHttpServer())
      .post('/api/v1/tenant/invites')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .send({
        email: 'new.accountant@example.invalid',
        tenantRole: 'MEMBER',
        companyId: SYNTHETIC_IDS.companyA1,
        companyRole: 'ACCOUNTANT',
      })
      .expect(201);

    const inviteToken = String(inviteRes.body.inviteToken);

    // Kabul et
    const acceptRes = await request(harness.app.getHttpServer())
      .post('/api/v1/auth/invites/accept')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        token: inviteToken,
        fullName: 'Yeni Sentetik Uzman',
        password: 'InvitedUserStrongPass!2026',
      })
      .expect(200);
    expect(acceptRes.body.tenantId).toBe(SYNTHETIC_IDS.tenantA);

    // Tekrar kullanılamaz
    await request(harness.app.getHttpServer())
      .post('/api/v1/auth/invites/accept')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        token: inviteToken,
        fullName: 'Tekrar Deneme',
        password: 'InvitedUserStrongPass!2026',
      })
      .expect(400);

    // Davet edilen kullanıcı giriş yapıp companyA1'e erişebilir
    const invitedSession = await harness.loginAs(
      'new.accountant@example.invalid',
      'InvitedUserStrongPass!2026',
    );
    await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}`)
      .set('Cookie', invitedSession.cookie)
      .expect(200);
  });
});
