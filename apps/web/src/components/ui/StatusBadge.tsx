import type { JournalEntryStatus, UploadedDocStatus } from '../../lib/workspace-types';

export type BadgeTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

export function StatusBadge({
  tone,
  symbol,
  label,
}: {
  tone: BadgeTone;
  symbol?: string;
  label: string;
}) {
  return (
    <span className={`badge badge-${tone}`}>
      {symbol ? <span aria-hidden="true">{symbol}</span> : null}
      <span>{label}</span>
    </span>
  );
}

const UPLOADED_STATUS_META: Record<UploadedDocStatus, { label: string; tone: BadgeTone }> = {
  processing: { label: 'İşleniyor', tone: 'info' },
  pending_review: { label: 'Bekliyor', tone: 'warning' },
  approved: { label: 'Onaylandı', tone: 'success' },
  rejected: { label: 'Reddedildi', tone: 'danger' },
};

export function UploadedDocBadge({ status }: { status: UploadedDocStatus }) {
  const meta = UPLOADED_STATUS_META[status];
  return <StatusBadge tone={meta.tone} label={meta.label} />;
}

const JOURNAL_STATUS_META: Record<JournalEntryStatus, { label: string; tone: BadgeTone }> = {
  draft: { label: 'Taslak', tone: 'warning' },
  approved: { label: 'Onaylandı', tone: 'success' },
  exported: { label: 'Aktarıldı', tone: 'info' },
};

export function JournalStatusBadge({ status }: { status: JournalEntryStatus }) {
  const meta = JOURNAL_STATUS_META[status];
  return <StatusBadge tone={meta.tone} label={meta.label} />;
}
