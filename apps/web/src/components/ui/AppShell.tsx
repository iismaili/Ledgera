'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { useWorkspace } from '../../lib/workspace-context';
import { ConfirmDialog } from './ConfirmDialog';
import { StatusBadge } from './StatusBadge';

const NAV_ITEMS = [
  { href: '/', label: 'Genel Bakış' },
  { href: '/documents', label: 'Belge Yükleme & Kuyruk' },
  { href: '/review', label: 'Belge İnceleme & Onay' },
  { href: '/rules-export', label: 'Kurallar & Dışa Aktarma' },
] as const;

const ROLE_LABELS: Record<string, string> = {
  tenant_admin: 'Tenant Yöneticisi',
  approver: 'SMMM / Onaylayıcı',
  accountant: 'Muhasebe Personeli',
  uploader: 'Belge Yükleyici',
  viewer: 'Görüntüleyici',
};

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { tenants, activeTenant, activeCompany, hasUnsavedChanges, selectCompany, announcement } =
    useWorkspace();

  const [pendingSwitch, setPendingSwitch] = useState<{
    tenantId: string;
    companyId: string;
    companyName: string;
  } | null>(null);

  const quotaPct = Math.min(
    100,
    Math.round((activeCompany.quotaUsed / Math.max(1, activeCompany.quotaLimit)) * 100),
  );
  const quotaClass =
    quotaPct >= 90
      ? 'quota-meter quota-meter-danger'
      : quotaPct >= 75
        ? 'quota-meter quota-meter-warning'
        : 'quota-meter';

  function handleContextChange(nextCompositeValue: string) {
    const [tenantId, companyId] = nextCompositeValue.split('::');
    const tenant = tenants.find((t) => t.id === tenantId);
    const company = tenant?.companies.find((c) => c.id === companyId);
    if (!tenant || !company) {
      return;
    }

    if (hasUnsavedChanges) {
      setPendingSwitch({ tenantId: tenant.id, companyId: company.id, companyName: company.name });
      return;
    }

    selectCompany(tenant.id, company.id);
  }

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link visually-hidden">
        Ana içeriğe geç
      </a>

      <header className="app-header">
        <div className="app-header-top">
          <div className="brand-group">
            <Link href="/" className="brand-logo">
              <span className="brand-mark" aria-hidden="true">
                LG
              </span>
              <span>Ledgera</span>
            </Link>
            <StatusBadge
              tone="info"
              symbol="◆"
              label={ROLE_LABELS[activeCompany.role] ?? activeCompany.role}
            />
          </div>

          <div className="context-bar">
            <div className="context-field">
              <label htmlFor="tenant-company-switcher" className="context-label">
                Aktif Tenant / Firma (VKN: {activeCompany.taxId})
              </label>
              <select
                id="tenant-company-switcher"
                className="context-select"
                value={`${activeTenant.id}::${activeCompany.id}`}
                onChange={(event) => handleContextChange(event.target.value)}
              >
                {tenants.map((tenant) => (
                  <optgroup key={tenant.id} label={tenant.name}>
                    {tenant.companies.map((company) => (
                      <option key={company.id} value={`${tenant.id}::${company.id}`}>
                        {company.name} — VKN {company.taxId}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </div>

            <div className="quota-widget" aria-label="AI ve OCR aylık kota kullanımı">
              <div className="quota-header">
                <span>AI/OCR Kota</span>
                <span className="mono">
                  {activeCompany.quotaUsed}/{activeCompany.quotaLimit} (%{quotaPct})
                </span>
              </div>
              <progress
                className={quotaClass}
                value={activeCompany.quotaUsed}
                max={activeCompany.quotaLimit}
                aria-label={`AI ve OCR kotası yüzde ${quotaPct} kullanıldı`}
              />
              <span className="text-xs muted">Yenileme: {activeCompany.quotaResetDate}</span>
            </div>
          </div>
        </div>

        <div className="app-nav-wrap">
          <nav className="app-nav" aria-label="Ana menü">
            <ul className="nav-list">
              {NAV_ITEMS.map((item) => {
                const isActive = pathname === item.href;
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      className={isActive ? 'nav-link nav-link-active' : 'nav-link'}
                      aria-current={isActive ? 'page' : undefined}
                    >
                      {item.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
        </div>
      </header>

      <main id="main-content" className="app-main" tabIndex={-1}>
        {children}
      </main>

      <footer className="app-footer">
        <div className="app-footer-inner">
          <span>
            Ledgera · Veri Yerleşimi: Türkiye (tr-istanbul) · İnsan onayı kapısı zorunludur.
          </span>
          <nav aria-label="Durum ve hukuki bağlantılar">
            <Link href="/help">Yardım &amp; Onboarding</Link>
            {' · '}
            <Link href="/status">Sistem Durumu</Link>
            {' · '}
            <Link href="/legal">Hukuki &amp; KVKK</Link>
            {' · '}
            <Link href="/legal/kvkk-basvuru">İlgili Kişi Başvurusu</Link>
            {' · '}
            <Link href="/security-policy">Güvenlik Politikası</Link>
          </nav>
        </div>
      </footer>

      <div className="visually-hidden" aria-live="polite" aria-atomic="true">
        {announcement?.politeness === 'polite' ? announcement.message : ''}
      </div>
      <div className="visually-hidden" role="alert" aria-atomic="true">
        {announcement?.politeness === 'assertive' ? announcement.message : ''}
      </div>

      <ConfirmDialog
        open={pendingSwitch !== null}
        title="Kaydedilmemiş düzenlemeler var"
        confirmLabel="Değişiklikleri Bırak ve Firmayı Değiştir"
        cancelLabel="Mevcut Firmada Kal"
        confirmTone="danger"
        onConfirm={() => {
          if (pendingSwitch) {
            selectCompany(pendingSwitch.tenantId, pendingSwitch.companyId);
          }
          setPendingSwitch(null);
        }}
        onCancel={() => setPendingSwitch(null)}
      >
        <p>
          <strong>{activeCompany.name}</strong> firmasında kaydedilmemiş taslak düzenlemeleriniz
          bulunuyor.
        </p>
        <p>
          <strong>{pendingSwitch?.companyName}</strong> bağlamına geçerseniz yerel taslak
          değişiklikleri sıfırlanır ve önceki firmaya ait bellek önbelleği temizlenir.
        </p>
      </ConfirmDialog>
    </div>
  );
}
