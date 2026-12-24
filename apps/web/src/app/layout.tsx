import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { AppShell } from '../components/ui/AppShell';
import { WorkspaceProvider } from '../lib/workspace-context';
import './globals.css';

export const metadata: Metadata = {
  title: 'Ledgera — Muhasebe Otomasyonu',
  description: 'Fatura yükleme, belge inceleme ve yevmiye kayıt yönetimi',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="tr">
      <body>
        <WorkspaceProvider>
          <AppShell>{children}</AppShell>
        </WorkspaceProvider>
      </body>
    </html>
  );
}
