'use client';

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { SYNTHETIC_TENANTS } from './prototype-data';
import type { CompanyInfo, TenantInfo } from './prototype-types';

export interface WorkspaceAnnouncement {
  readonly id: number;
  readonly politeness: 'polite' | 'assertive';
  readonly message: string;
}

interface WorkspaceContextValue {
  readonly tenants: readonly TenantInfo[];
  readonly activeTenant: TenantInfo;
  readonly activeCompany: CompanyInfo;
  readonly hasUnsavedChanges: boolean;
  readonly setHasUnsavedChanges: (dirty: boolean) => void;
  readonly selectCompany: (tenantId: string, companyId: string) => void;
  readonly announcement: WorkspaceAnnouncement | null;
  readonly announce: (message: string, politeness?: 'polite' | 'assertive') => void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const initialTenant = SYNTHETIC_TENANTS[0]!;
  const initialCompany = initialTenant.companies[0]!;

  const [activeTenantId, setActiveTenantId] = useState(initialTenant.id);
  const [activeCompanyId, setActiveCompanyId] = useState(initialCompany.id);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [announcement, setAnnouncement] = useState<WorkspaceAnnouncement | null>(null);

  const activeTenant = useMemo(
    () => SYNTHETIC_TENANTS.find((t) => t.id === activeTenantId) ?? initialTenant,
    [activeTenantId, initialTenant],
  );

  const activeCompany = useMemo(
    () =>
      activeTenant.companies.find((c) => c.id === activeCompanyId) ?? activeTenant.companies[0]!,
    [activeTenant, activeCompanyId],
  );

  const announce = useCallback((message: string, politeness: 'polite' | 'assertive' = 'polite') => {
    setAnnouncement({ id: Date.now(), politeness, message });
  }, []);

  const selectCompany = useCallback(
    (tenantId: string, companyId: string) => {
      const targetTenant = SYNTHETIC_TENANTS.find((t) => t.id === tenantId);
      const targetCompany = targetTenant?.companies.find((c) => c.id === companyId);
      if (!targetTenant || !targetCompany) {
        return;
      }
      setActiveTenantId(targetTenant.id);
      setActiveCompanyId(targetCompany.id);
      setHasUnsavedChanges(false);
      announce(
        `Aktif çalışma bağlamı değiştirildi: ${targetTenant.name} / ${targetCompany.name} (VKN ${targetCompany.taxId}).`,
      );
    },
    [announce],
  );

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      tenants: SYNTHETIC_TENANTS,
      activeTenant,
      activeCompany,
      hasUnsavedChanges,
      setHasUnsavedChanges,
      selectCompany,
      announcement,
      announce,
    }),
    [activeTenant, activeCompany, hasUnsavedChanges, selectCompany, announcement, announce],
  );

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) {
    throw new Error('useWorkspace yalnızca WorkspaceProvider içinde kullanılabilir.');
  }
  return ctx;
}
