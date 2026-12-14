import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'Ledgera — Akıllı Muhasebe Otomasyonu',
  description: 'Çok kiracılı belge işleme ve muhasebe taslak inceleme platformu',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="tr">
      <body>{children}</body>
    </html>
  );
}
