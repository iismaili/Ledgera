import type { DocumentStatus } from '../../lib/prototype-types';

export type BadgeTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

interface StatusMeta {
  readonly label: string;
  readonly symbol: string;
  readonly tone: BadgeTone;
}

const DOCUMENT_STATUS_META: Record<DocumentStatus, StatusMeta> = {
  uploaded: { label: 'Yüklendi', symbol: '↑', tone: 'info' },
  scanning: { label: 'Taranıyor', symbol: '◌', tone: 'info' },
  quarantined: { label: 'Karantinada', symbol: '⊘', tone: 'danger' },
  extracting: { label: 'Çıkarılıyor', symbol: '⋯', tone: 'info' },
  quota_paused: { label: 'Kota Bekliyor', symbol: '⏸', tone: 'warning' },
  validation_pending: { label: 'Doğrulama Bekliyor', symbol: '!', tone: 'warning' },
  classified_no_entry: { label: 'İrsaliye (Fiş Yok)', symbol: '≡', tone: 'neutral' },
  draft_ready: { label: 'Taslak Hazır', symbol: '◔', tone: 'info' },
  approved: { label: 'Onaylandı', symbol: '✓', tone: 'success' },
  rejected: { label: 'Reddedildi', symbol: '✕', tone: 'danger' },
  exported: { label: 'Dışa Aktarıldı', symbol: '↗', tone: 'success' },
  failed: { label: 'Hata', symbol: '×', tone: 'danger' },
};

export interface StatusBadgeProps {
  tone: BadgeTone;
  symbol: string;
  label: string;
}

export function StatusBadge({ tone, symbol, label }: StatusBadgeProps) {
  return (
    <span className={`badge badge-${tone}`}>
      <span aria-hidden="true">{symbol}</span>
      <span>{label}</span>
    </span>
  );
}

export function DocumentStatusBadge({ status }: { status: DocumentStatus }) {
  const meta = DOCUMENT_STATUS_META[status];
  return <StatusBadge tone={meta.tone} symbol={meta.symbol} label={meta.label} />;
}

export function ConfidenceBadge({ confidence }: { confidence: number }) {
  const pct = Math.round(confidence * 100);
  if (confidence >= 0.95) {
    return <StatusBadge tone="success" symbol="✓" label={`Yüksek (%${pct})`} />;
  }
  if (confidence >= 0.8) {
    return <StatusBadge tone="warning" symbol="!" label={`Orta (%${pct})`} />;
  }
  return <StatusBadge tone="danger" symbol="×" label={`Düşük (%${pct})`} />;
}
