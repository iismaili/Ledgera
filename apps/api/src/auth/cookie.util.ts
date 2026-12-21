import { SESSION_COOKIE_DEV_NAME, SESSION_COOKIE_PROD_NAME } from '@ledgera/contracts';

export interface SessionCookieConfig {
  secureCookies: boolean;
  sameSite?: 'Lax' | 'Strict';
  maxAgeSeconds: number;
}

export function getSessionCookieName(secureCookies: boolean): string {
  return secureCookies ? SESSION_COOKIE_PROD_NAME : SESSION_COOKIE_DEV_NAME;
}

/**
 * ADR-0004: `__Host-ledgera_sid` (üretimde Secure; HttpOnly; SameSite=Lax; Path=/; Domain yok).
 */
export function buildSessionCookieHeader(token: string, config: SessionCookieConfig): string {
  const name = getSessionCookieName(config.secureCookies);
  const parts = [
    `${name}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `SameSite=${config.sameSite ?? 'Lax'}`,
    `Max-Age=${Math.max(0, Math.floor(config.maxAgeSeconds))}`,
  ];
  if (config.secureCookies) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function buildClearSessionCookieHeader(secureCookies: boolean): string {
  const name = getSessionCookieName(secureCookies);
  const parts = [
    `${name}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (secureCookies) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) {
    return {};
  }
  const cookies: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = part.slice(0, eqIndex).trim();
    const rawValue = part.slice(eqIndex + 1).trim();
    if (!name) {
      continue;
    }
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }
  return cookies;
}
