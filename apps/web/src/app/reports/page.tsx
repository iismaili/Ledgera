'use client';

import { Money } from '@ledgera/money';
import { useMemo } from 'react';
import { ReportsIcon } from '../../components/ui/Icons';
import { formatMoneyTr, safeMoney } from '../../lib/invoice-parser';
import { useWorkspace } from '../../lib/workspace-context';

interface AccountBalanceRow {
  readonly code: string;
  readonly name: string;
  readonly debit: string;
  readonly credit: string;
  readonly balance: string;
}

export default function ReportsPage() {
  const { journalEntries, profile } = useWorkspace();
  const currency = profile.defaultCurrency || 'TRY';

  const summary = useMemo(() => {
    let totalDebit = Money.zero(currency);
    let totalCredit = Money.zero(currency);
    let deductibleVat = Money.zero(currency);
    let calculatedVat = Money.zero(currency);

    const byAccount = new Map<string, { name: string; debit: Money; credit: Money }>();

    for (const entry of journalEntries) {
      for (const line of entry.lines) {
        const d = safeMoney(line.debit, currency);
        const c = safeMoney(line.credit, currency);
        totalDebit = totalDebit.add(d);
        totalCredit = totalCredit.add(c);

        if (line.accountCode.startsWith('191')) {
          deductibleVat = deductibleVat.add(d);
        }
        if (line.accountCode.startsWith('391')) {
          calculatedVat = calculatedVat.add(c);
        }

        const existing = byAccount.get(line.accountCode);
        if (existing) {
          existing.debit = existing.debit.add(d);
          existing.credit = existing.credit.add(c);
        } else {
          byAccount.set(line.accountCode, {
            name: line.accountName,
            debit: d,
            credit: c,
          });
        }
      }
    }

    const rows: AccountBalanceRow[] = Array.from(byAccount.entries())
      .sort(([a], [b]) => a.localeCompare(b, 'tr'))
      .map(([code, agg]) => ({
        code,
        name: agg.name,
        debit: agg.debit.toFixed(),
        credit: agg.credit.toFixed(),
        balance: agg.debit.subtract(agg.credit).toFixed(),
      }));

    return {
      totalDebit: totalDebit.toFixed(),
      totalCredit: totalCredit.toFixed(),
      deductibleVat: deductibleVat.toFixed(),
      calculatedVat: calculatedVat.toFixed(),
      netVat: calculatedVat.subtract(deductibleVat).toFixed(),
      rows,
    };
  }, [journalEntries, currency]);

  return (
    <div className="page-stack">
      <div className="page-header">
        <div className="page-header-copy">
          <h1>Raporlar</h1>
          <p className="page-subtitle">Hesap bazlı mizan ve KDV özeti.</p>
        </div>
      </div>

      <section className="kpi-grid" aria-label="Finansal özet">
        <article className="kpi-card">
          <span className="kpi-label">Toplam Borç</span>
          <span className="kpi-value text-xl">{formatMoneyTr(summary.totalDebit, currency)}</span>
          <span className="kpi-meta">{journalEntries.length} fiş üzerinden</span>
        </article>

        <article className="kpi-card">
          <span className="kpi-label">İndirilecek KDV (191)</span>
          <span className="kpi-value text-xl">
            {formatMoneyTr(summary.deductibleVat, currency)}
          </span>
          <span className="kpi-meta">Alış faturaları</span>
        </article>

        <article className="kpi-card">
          <span className="kpi-label">Hesaplanan KDV (391)</span>
          <span className="kpi-value text-xl">
            {formatMoneyTr(summary.calculatedVat, currency)}
          </span>
          <span className="kpi-meta">Satış faturaları</span>
        </article>

        <article className="kpi-card">
          <span className="kpi-label">Net KDV Durumu</span>
          <span className="kpi-value text-xl">{formatMoneyTr(summary.netVat, currency)}</span>
          <span className="kpi-meta">Hesaplanan − İndirilecek</span>
        </article>
      </section>

      <section className="card" aria-labelledby="mizan-title">
        <div className="card-section-header">
          <h2 id="mizan-title">Mizan Özeti</h2>
        </div>

        {summary.rows.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-icon">
              <ReportsIcon size={22} />
            </div>
            <strong className="text-sm">Henüz raporlanacak kayıt yok</strong>
            <p className="text-xs muted">
              Muhasebe kayıtları oluştukça hesap bazlı mizan ve KDV toplamları burada otomatik
              güncellenir.
            </p>
          </div>
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Hesap Kodu</th>
                  <th scope="col">Hesap Adı</th>
                  <th scope="col" className="text-right">
                    Borç Toplamı
                  </th>
                  <th scope="col" className="text-right">
                    Alacak Toplamı
                  </th>
                  <th scope="col" className="text-right">
                    Bakiye
                  </th>
                </tr>
              </thead>
              <tbody>
                {summary.rows.map((row) => (
                  <tr key={row.code}>
                    <th scope="row" className="mono font-medium">
                      {row.code}
                    </th>
                    <td>{row.name}</td>
                    <td className="text-right tabular">{formatMoneyTr(row.debit, currency)}</td>
                    <td className="text-right tabular">{formatMoneyTr(row.credit, currency)}</td>
                    <td className="text-right tabular font-medium">
                      {formatMoneyTr(row.balance, currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
