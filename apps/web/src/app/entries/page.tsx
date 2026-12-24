'use client';

import { checkJournalBalance } from '@ledgera/money';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { AccountSelect } from '../../components/ui/AccountSelect';
import {
  CheckCircleIcon,
  CloseIcon,
  ExportIcon,
  LedgerIcon,
  PlusIcon,
  SearchIcon,
  TrashIcon,
} from '../../components/ui/Icons';
import { JournalStatusBadge } from '../../components/ui/StatusBadge';
import { buildJournalExportContent, triggerBrowserDownload } from '../../lib/export-csv';
import {
  findAccountName,
  formatDateTr,
  formatMoneyTr,
  normalizeDecimalInput,
  safeMoney,
  todayIsoDate,
} from '../../lib/invoice-parser';
import { useWorkspace } from '../../lib/workspace-context';
import type { JournalEntryLine, JournalEntryStatus } from '../../lib/workspace-types';

interface FlatLedgerRow {
  readonly entryId: string;
  readonly lineId: string;
  readonly isFirstLine: boolean;
  readonly date: string;
  readonly voucherNo: string;
  readonly accountCode: string;
  readonly accountName: string;
  readonly debit: string;
  readonly credit: string;
  readonly description: string;
  readonly status: JournalEntryStatus;
  readonly currency: string;
}

interface DraftVoucherLine {
  id: string;
  accountCode: string;
  description: string;
  debit: string;
  credit: string;
}

export default function EntriesPage() {
  const {
    journalEntries,
    accounts,
    profile,
    addManualJournalEntry,
    deleteJournalEntry,
    markEntriesExported,
  } = useWorkspace();

  const [searchQuery, setSearchQuery] = useState('');
  const [dateFilter, setDateFilter] = useState<'all' | '7d' | '30d' | 'month'>('all');
  const [accountFilter, setAccountFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<'all' | JournalEntryStatus>('all');
  const [modalOpen, setModalOpen] = useState(false);

  // Manuel fiş modal durumu
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();
  const [voucherDate, setVoucherDate] = useState(todayIsoDate());
  const [voucherDesc, setVoucherDesc] = useState('');
  const [draftLines, setDraftLines] = useState<DraftVoucherLine[]>([
    {
      id: 'm1',
      accountCode: profile.defaultExpenseAccount,
      description: '',
      debit: '0.00',
      credit: '0.00',
    },
    {
      id: 'm2',
      accountCode: profile.defaultVendorAccount,
      description: '',
      debit: '0.00',
      credit: '0.00',
    },
  ]);
  const [modalError, setModalError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (modalOpen && !dialog.open) {
      setModalError(null);
      dialog.showModal();
    } else if (!modalOpen && dialog.open) {
      dialog.close();
    }
  }, [modalOpen]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const now = new Date();
    return journalEntries.filter((entry) => {
      if (statusFilter !== 'all' && entry.status !== statusFilter) return false;
      if (dateFilter !== 'all') {
        const d = new Date(entry.date);
        if (!Number.isNaN(d.getTime())) {
          const diffDays = (now.getTime() - d.getTime()) / (1000 * 60 * 60 * 24);
          if (dateFilter === '7d' && diffDays > 7) return false;
          if (dateFilter === '30d' && diffDays > 30) return false;
          if (
            dateFilter === 'month' &&
            (d.getMonth() !== now.getMonth() || d.getFullYear() !== now.getFullYear())
          ) {
            return false;
          }
        }
      }
      if (accountFilter !== 'all') {
        if (!entry.lines.some((l) => l.accountCode === accountFilter)) return false;
      }
      if (!q) return true;
      return (
        entry.voucherNo.toLowerCase().includes(q) ||
        entry.description.toLowerCase().includes(q) ||
        entry.lines.some(
          (l) =>
            l.accountCode.toLowerCase().includes(q) ||
            l.accountName.toLowerCase().includes(q) ||
            l.description.toLowerCase().includes(q),
        )
      );
    });
  }, [journalEntries, searchQuery, dateFilter, accountFilter, statusFilter]);

  const flatRows: readonly FlatLedgerRow[] = useMemo(() => {
    const rows: FlatLedgerRow[] = [];
    for (const entry of filteredEntries) {
      entry.lines.forEach((line, index) => {
        if (accountFilter !== 'all' && line.accountCode !== accountFilter) return;
        rows.push({
          entryId: entry.id,
          lineId: line.id,
          isFirstLine: index === 0,
          date: entry.date,
          voucherNo: entry.voucherNo,
          accountCode: line.accountCode,
          accountName: line.accountName,
          debit: line.debit,
          credit: line.credit,
          description: line.description || entry.description,
          status: entry.status,
          currency: entry.currency,
        });
      });
    }
    return rows;
  }, [filteredEntries, accountFilter]);

  const ledgerTotals = useMemo(() => {
    const check = checkJournalBalance(
      flatRows.map((r) => ({
        debit: safeMoney(r.debit, profile.defaultCurrency),
        credit: safeMoney(r.credit, profile.defaultCurrency),
      })),
      profile.defaultCurrency,
    );
    return {
      totalDebit: check.totalDebit.toFixed(),
      totalCredit: check.totalCredit.toFixed(),
      balanced: check.balanced,
    };
  }, [flatRows, profile.defaultCurrency]);

  const draftBalance = useMemo(() => {
    const check = checkJournalBalance(
      draftLines.map((l) => ({
        debit: safeMoney(l.debit, profile.defaultCurrency),
        credit: safeMoney(l.credit, profile.defaultCurrency),
      })),
      profile.defaultCurrency,
    );
    return {
      totalDebit: check.totalDebit.toFixed(),
      totalCredit: check.totalCredit.toFixed(),
      balanced: check.balanced && !check.totalDebit.isZero(),
    };
  }, [draftLines, profile.defaultCurrency]);

  function handleExportCsv() {
    if (filteredEntries.length === 0) return;
    const payload = buildJournalExportContent(filteredEntries, 'csv_tr_excel');
    const stamp = todayIsoDate();
    triggerBrowserDownload(
      payload.content,
      `ledgera-muhasebe-kayitlari-${stamp}.csv`,
      payload.mimeType,
    );
    markEntriesExported(filteredEntries.map((e) => e.id));
  }

  function handleSaveManualVoucher(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draftBalance.balanced) {
      setModalError('Borç ve Alacak toplamları sıfırdan büyük ve birbirine eşit olmalıdır.');
      return;
    }

    const validLines: JournalEntryLine[] = draftLines
      .map((l) => ({
        id: l.id,
        accountCode: l.accountCode,
        accountName: findAccountName(l.accountCode, accounts),
        description: l.description.trim() || voucherDesc.trim() || 'Yevmiye Kaydı',
        debit: safeMoney(normalizeDecimalInput(l.debit), profile.defaultCurrency).toFixed(),
        credit: safeMoney(normalizeDecimalInput(l.credit), profile.defaultCurrency).toFixed(),
      }))
      .filter((l) => l.debit !== '0.00' || l.credit !== '0.00');

    if (validLines.length < 2) {
      setModalError('En az iki satır (borç ve alacak) girilmelidir.');
      return;
    }

    addManualJournalEntry({
      date: voucherDate,
      description: voucherDesc,
      currency: profile.defaultCurrency,
      lines: validLines,
    });

    setModalOpen(false);
    setVoucherDesc('');
    setDraftLines([
      {
        id: `m1-${Date.now()}`,
        accountCode: profile.defaultExpenseAccount,
        description: '',
        debit: '0.00',
        credit: '0.00',
      },
      {
        id: `m2-${Date.now()}`,
        accountCode: profile.defaultVendorAccount,
        description: '',
        debit: '0.00',
        credit: '0.00',
      },
    ]);
  }

  return (
    <div className="page-stack">
      <div className="page-header">
        <div className="page-header-copy">
          <h1>Muhasebe Kayıtları</h1>
          <p className="page-subtitle">Yevmiye defteri ve muhasebe fiş kayıtları.</p>
        </div>

        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={filteredEntries.length === 0}
            onClick={handleExportCsv}
          >
            <ExportIcon size={16} />
            <span>Dışa Aktar</span>
          </button>
          <button type="button" className="btn btn-primary" onClick={() => setModalOpen(true)}>
            <PlusIcon />
            <span>Fiş Ekle</span>
          </button>
        </div>
      </div>

      <section className="card" aria-label="Muhasebe kayıt listesi">
        <div className="filter-bar">
          <div className="search-box">
            <span className="search-box-icon">
              <SearchIcon />
            </span>
            <input
              type="search"
              aria-label="Fiş no, hesap veya açıklama ara"
              className="input input-compact"
              placeholder="Ara"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          <select
            aria-label="Tarih aralığı"
            className="select input-compact filter-select"
            value={dateFilter}
            onChange={(e) => setDateFilter(e.target.value as 'all' | '7d' | '30d' | 'month')}
          >
            <option value="all">Tarih Aralığı: Tümü</option>
            <option value="7d">Son 7 Gün</option>
            <option value="30d">Son 30 Gün</option>
            <option value="month">Bu Ay</option>
          </select>

          <AccountSelect
            ariaLabel="Hesap kodu filtresi"
            className="select input-compact filter-select"
            value={accountFilter}
            accounts={accounts}
            includeAllLabel="Hesap Kodu: Tümü"
            onChange={setAccountFilter}
          />

          <select
            aria-label="Durum filtresi"
            className="select input-compact filter-select"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | JournalEntryStatus)}
          >
            <option value="all">Durum: Tümü</option>
            <option value="approved">Onaylandı</option>
            <option value="exported">Aktarıldı</option>
            <option value="draft">Taslak</option>
          </select>
        </div>

        {flatRows.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-icon">
              <LedgerIcon size={22} />
            </div>
            <div className="stack-xs">
              <strong className="text-sm">
                {journalEntries.length === 0
                  ? 'Henüz muhasebe kaydı yok'
                  : 'Filtreye uygun kayıt bulunamadı'}
              </strong>
              <p className="text-xs muted">
                {journalEntries.length === 0
                  ? 'Fatura yükleyip onaylayarak veya yeni fiş ekleyerek yevmiye kaydı oluşturabilirsiniz.'
                  : 'Filtreleri temizleyerek tüm kayıtları görüntüleyebilirsiniz.'}
              </p>
            </div>
            {journalEntries.length === 0 ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setModalOpen(true)}
              >
                <PlusIcon size={14} />
                <span>Fiş Ekle</span>
              </button>
            ) : null}
          </div>
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Tarih</th>
                  <th scope="col">Fiş No</th>
                  <th scope="col">Hesap Kodu</th>
                  <th scope="col">Hesap Adı</th>
                  <th scope="col" className="text-right">
                    Borç
                  </th>
                  <th scope="col" className="text-right">
                    Alacak
                  </th>
                  <th scope="col">Açıklama</th>
                  <th scope="col">Durum</th>
                  <th scope="col" aria-label="İşlem" />
                </tr>
              </thead>
              <tbody>
                {flatRows.map((row) => (
                  <tr key={`${row.entryId}-${row.lineId}`}>
                    <td className="tabular">{formatDateTr(row.date)}</td>
                    <th scope="row" className="mono text-xs font-medium">
                      {row.voucherNo}
                    </th>
                    <td className="mono text-xs">{row.accountCode}</td>
                    <td>{row.accountName}</td>
                    <td className="text-right tabular">
                      {row.debit === '0.00' ? '—' : formatMoneyTr(row.debit, row.currency)}
                    </td>
                    <td className="text-right tabular">
                      {row.credit === '0.00' ? '—' : formatMoneyTr(row.credit, row.currency)}
                    </td>
                    <td className="text-secondary">{row.description}</td>
                    <td>
                      <JournalStatusBadge status={row.status} />
                    </td>
                    <td className="text-right">
                      {row.isFirstLine ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          aria-label={`${row.voucherNo} fişini sil`}
                          onClick={() => deleteJournalEntry(row.entryId)}
                        >
                          <TrashIcon size={14} />
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="ledger-footer-bar">
          <div className="row-wrap tabular">
            <span className="muted">Toplam:</span>
            <span>
              Borç ={' '}
              <strong>{formatMoneyTr(ledgerTotals.totalDebit, profile.defaultCurrency)}</strong>
            </span>
            <span className="muted">|</span>
            <span>
              Alacak ={' '}
              <strong>{formatMoneyTr(ledgerTotals.totalCredit, profile.defaultCurrency)}</strong>
            </span>
          </div>

          <div className={ledgerTotals.balanced ? 'ledger-balance-ok' : 'ledger-balance-err'}>
            <CheckCircleIcon size={16} />
            <span>{ledgerTotals.balanced ? 'Dengede' : 'Dengesiz'}</span>
          </div>
        </div>
      </section>

      {/* Manuel Fiş Ekleme Modalı */}
      <dialog
        ref={dialogRef}
        className="app-dialog app-dialog-lg"
        aria-labelledby={titleId}
        onClose={() => setModalOpen(false)}
      >
        <form className="dialog-body" onSubmit={handleSaveManualVoucher}>
          <div className="row-between">
            <h2 id={titleId} className="dialog-title">
              Yeni Yevmiye Fişi
            </h2>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              aria-label="Kapat"
              onClick={() => setModalOpen(false)}
            >
              <CloseIcon />
            </button>
          </div>

          <div className="two-col-grid">
            <div className="form-field">
              <label htmlFor="v-date" className="form-label">
                Fiş Tarihi
              </label>
              <input
                id="v-date"
                type="date"
                className="input"
                value={voucherDate}
                onChange={(e) => setVoucherDate(e.target.value)}
                required
              />
            </div>

            <div className="form-field">
              <label htmlFor="v-desc" className="form-label">
                Genel Açıklama
              </label>
              <input
                id="v-desc"
                type="text"
                className="input"
                placeholder="Örn. Kira gideri tahakkuku"
                value={voucherDesc}
                onChange={(e) => setVoucherDesc(e.target.value)}
              />
            </div>
          </div>

          <div className="stack-xs">
            <div className="row-between">
              <span className="form-label">Satırlar</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() =>
                  setDraftLines((prev) => [
                    ...prev,
                    {
                      id: `m-${Date.now()}`,
                      accountCode: accounts[0]?.code ?? '770.01',
                      description: '',
                      debit: '0.00',
                      credit: '0.00',
                    },
                  ])
                }
              >
                <PlusIcon size={14} />
                <span>Satır Ekle</span>
              </button>
            </div>

            <table className="items-edit-table">
              <thead>
                <tr>
                  <th>Hesap</th>
                  <th>Açıklama</th>
                  <th>Borç</th>
                  <th>Alacak</th>
                  <th aria-label="Sil" />
                </tr>
              </thead>
              <tbody>
                {draftLines.map((line) => (
                  <tr key={line.id}>
                    <td>
                      <AccountSelect
                        ariaLabel="Hesap kodu"
                        className="select input-compact"
                        value={line.accountCode}
                        accounts={accounts}
                        onChange={(v) =>
                          setDraftLines((prev) =>
                            prev.map((x) => (x.id === line.id ? { ...x, accountCode: v } : x)),
                          )
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="text"
                        aria-label="Satır açıklaması"
                        className="input input-compact"
                        value={line.description}
                        onChange={(e) =>
                          setDraftLines((prev) =>
                            prev.map((x) =>
                              x.id === line.id ? { ...x, description: e.target.value } : x,
                            ),
                          )
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="text"
                        inputMode="decimal"
                        aria-label="Borç"
                        className="input input-compact text-right tabular"
                        value={line.debit}
                        onChange={(e) =>
                          setDraftLines((prev) =>
                            prev.map((x) =>
                              x.id === line.id ? { ...x, debit: e.target.value } : x,
                            ),
                          )
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="text"
                        inputMode="decimal"
                        aria-label="Alacak"
                        className="input input-compact text-right tabular"
                        value={line.credit}
                        onChange={(e) =>
                          setDraftLines((prev) =>
                            prev.map((x) =>
                              x.id === line.id ? { ...x, credit: e.target.value } : x,
                            ),
                          )
                        }
                      />
                    </td>
                    <td>
                      {draftLines.length > 2 ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          aria-label="Satırı sil"
                          onClick={() =>
                            setDraftLines((prev) => prev.filter((x) => x.id !== line.id))
                          }
                        >
                          <TrashIcon size={14} />
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            <div className="row-between text-xs tabular">
              <span className="muted">
                Borç:{' '}
                <strong>{formatMoneyTr(draftBalance.totalDebit, profile.defaultCurrency)}</strong>
                {' · '}
                Alacak:{' '}
                <strong>{formatMoneyTr(draftBalance.totalCredit, profile.defaultCurrency)}</strong>
              </span>
              <span className={draftBalance.balanced ? 'ledger-balance-ok' : 'ledger-balance-err'}>
                {draftBalance.balanced ? 'Dengede' : 'Borç ve Alacak eşit olmalı'}
              </span>
            </div>
          </div>

          {modalError ? (
            <div className="banner banner-danger" role="alert">
              <span>{modalError}</span>
            </div>
          ) : null}

          <div className="dialog-actions">
            <button type="button" className="btn btn-secondary" onClick={() => setModalOpen(false)}>
              Vazgeç
            </button>
            <button type="submit" className="btn btn-primary" disabled={!draftBalance.balanced}>
              Fişi Kaydet
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
