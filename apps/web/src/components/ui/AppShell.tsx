'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { useWorkspace } from '../../lib/workspace-context';
import {
  AccountsIcon,
  BrandMarkIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DashboardIcon,
  DocumentsIcon,
  ExportIcon,
  LedgerIcon,
  MenuIcon,
  ReportsIcon,
  ScanReviewIcon,
  SettingsIcon,
} from './Icons';
import { UploadModal } from './UploadModal';

const NAV_ITEMS = [
  { href: '/', label: 'Genel Bakış', icon: DashboardIcon },
  { href: '/documents', label: 'Belgeler', icon: DocumentsIcon },
  { href: '/review', label: 'OCR İnceleme', icon: ScanReviewIcon },
  { href: '/entries', label: 'Muhasebe Kayıtları', icon: LedgerIcon },
  { href: '/accounts', label: 'Hesap Planı', icon: AccountsIcon },
  { href: '/rules-export', label: 'Dışa Aktarma', icon: ExportIcon },
  { href: '/reports', label: 'Raporlar', icon: ReportsIcon },
  { href: '/settings', label: 'Ayarlar', icon: SettingsIcon },
] as const;

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'L';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase();
}

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { profile } = useWorkspace();

  // İnceleme ve Muhasebe Kayıtları ekranlarında referans görseldeki gibi dar menü tercih edilebilir
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);

  const autoCompact = pathname === '/review' || pathname === '/entries';
  const collapsed = userCollapsed ?? autoCompact;

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link visually-hidden">
        Ana içeriğe geç
      </a>

      {mobileOpen ? (
        <div className="mobile-backdrop" aria-hidden="true" onClick={() => setMobileOpen(false)} />
      ) : null}

      <aside
        className={`sidebar ${collapsed ? 'sidebar-collapsed' : ''} ${mobileOpen ? 'sidebar-mobile-open' : ''}`}
        aria-label="Ana menü"
      >
        <div className="sidebar-header">
          <Link href="/" className="sidebar-brand" onClick={() => setMobileOpen(false)}>
            <span className="sidebar-brand-icon">
              <BrandMarkIcon size={20} />
            </span>
            {!collapsed ? <span>Ledgera</span> : null}
          </Link>

          {!collapsed ? (
            <button
              type="button"
              className="sidebar-toggle-btn"
              aria-label="Menüyü daralt"
              title="Menüyü daralt"
              onClick={() => setUserCollapsed(true)}
            >
              <ChevronLeftIcon size={15} />
            </button>
          ) : null}
        </div>

        <nav className="sidebar-nav">
          <ul className="sidebar-nav-list">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive =
                item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    className={isActive ? 'sidebar-link sidebar-link-active' : 'sidebar-link'}
                    aria-current={isActive ? 'page' : undefined}
                    title={collapsed ? item.label : undefined}
                    onClick={() => setMobileOpen(false)}
                  >
                    <span className="sidebar-link-icon">
                      <Icon size={18} />
                    </span>
                    {!collapsed ? <span>{item.label}</span> : null}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="sidebar-footer">
          {collapsed ? (
            <button
              type="button"
              className="sidebar-toggle-btn"
              aria-label="Menüyü genişlet"
              title="Menüyü genişlet"
              onClick={() => setUserCollapsed(false)}
            >
              <ChevronRightIcon size={16} />
            </button>
          ) : (
            <Link href="/settings" className="sidebar-profile" onClick={() => setMobileOpen(false)}>
              <span className="sidebar-avatar" aria-hidden="true">
                {getInitials(profile.userName || profile.companyName)}
              </span>
              <span className="sidebar-profile-copy">
                <span className="sidebar-profile-company">{profile.companyName || 'Şirketim'}</span>
                <span className="sidebar-profile-user">{profile.userName || 'Kullanıcı'}</span>
              </span>
            </Link>
          )}
        </div>
      </aside>

      <div className="app-content-wrap">
        <header className="mobile-topbar">
          <Link href="/" className="sidebar-brand">
            <BrandMarkIcon size={20} />
            <span>Ledgera</span>
          </Link>
          <button
            type="button"
            className="sidebar-toggle-btn"
            aria-label="Menüyü aç"
            onClick={() => setMobileOpen((v) => !v)}
          >
            <MenuIcon size={20} />
          </button>
        </header>

        <main id="main-content" className="app-main" tabIndex={-1}>
          {children}
        </main>
      </div>

      <UploadModal />
    </div>
  );
}
