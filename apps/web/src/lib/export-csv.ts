import { formatDateTr } from './invoice-parser';
import type { JournalEntry } from './workspace-types';

const FORMULA_TRIGGER_RE = /^[\s]*[=+\-@\t\r]/;

export type ExportFormat = 'csv_utf8' | 'csv_tr_excel' | 'json';

function csvCell(value: string, delimiter: string): string {
  const safe = FORMULA_TRIGGER_RE.test(value) ? `'${value}` : value;
  const needsQuotes =
    safe.includes(delimiter) || safe.includes('"') || safe.includes('\n') || safe.includes('\r');
  if (!needsQuotes) {
    return safe;
  }
  return `"${safe.replace(/"/g, '""')}"`;
}

export function buildJournalExportContent(
  entries: readonly JournalEntry[],
  format: ExportFormat,
): { content: string; mimeType: string; extension: string } {
  if (format === 'json') {
    return {
      content: JSON.stringify(entries, null, 2),
      mimeType: 'application/json;charset=utf-8',
      extension: 'json',
    };
  }

  const delimiter = format === 'csv_tr_excel' ? ';' : ',';
  const headers = [
    'FIS_NO',
    'TARIH',
    'SATIR_NO',
    'HESAP_KODU',
    'HESAP_ADI',
    'BORC',
    'ALACAK',
    'PARA_BIRIMI',
    'ACIKLAMA',
    'DURUM',
  ];

  const rows: string[] = [headers.map((h) => csvCell(h, delimiter)).join(delimiter)];

  for (const entry of entries) {
    const formattedDate = format === 'csv_tr_excel' ? formatDateTr(entry.date) : entry.date;
    entry.lines.forEach((line, index) => {
      const debitFormatted = format === 'csv_tr_excel' ? line.debit.replace('.', ',') : line.debit;
      const creditFormatted =
        format === 'csv_tr_excel' ? line.credit.replace('.', ',') : line.credit;
      const cols = [
        entry.voucherNo,
        formattedDate,
        String(index + 1),
        line.accountCode,
        line.accountName,
        debitFormatted,
        creditFormatted,
        entry.currency,
        line.description || entry.description,
        entry.status === 'approved'
          ? 'ONAYLANDI'
          : entry.status === 'exported'
            ? 'DISA_AKTARILDI'
            : 'TASLAK',
      ];
      rows.push(cols.map((c) => csvCell(c, delimiter)).join(delimiter));
    });
  }

  // UTF-8 BOM Türkçe karakterlerin Excel'de bozulmamasını sağlar
  const bom = '\uFEFF';
  return {
    content: `${bom}${rows.join('\r\n')}`,
    mimeType: 'text/csv;charset=utf-8',
    extension: 'csv',
  };
}

export function triggerBrowserDownload(content: string, fileName: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
