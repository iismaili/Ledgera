'use client';

import { useState, type FormEvent } from 'react';
import { AccountSelect } from '../../components/ui/AccountSelect';
import { ExportIcon, PlusIcon, TrashIcon } from '../../components/ui/Icons';
import { StatusBadge } from '../../components/ui/StatusBadge';
import {
  buildJournalExportContent,
  triggerBrowserDownload,
  type ExportFormat,
} from '../../lib/export-csv';
import { todayIsoDate } from '../../lib/invoice-parser';
import { useWorkspace } from '../../lib/workspace-context';
import type { InvoiceDirection } from '../../lib/workspace-types';

export default function RulesAndExportPage() {
  const { journalEntries, accounts, rules, profile, addRule, deleteRule, markEntriesExported } =
    useWorkspace();

  const [exportFormat, setExportFormat] = useState<ExportFormat>('csv_tr_excel');
  const [notice, setNotice] = useState<string | null>(null);

  // Firma kuralı formu
  const [ruleName, setRuleName] = useState('');
  const [taxId, setTaxId] = useState('');
  const [direction, setDirection] = useState<InvoiceDirection>('purchase');
  const [expenseAccountCode, setExpenseAccountCode] = useState(profile.defaultExpenseAccount);
  const [vatAccountCode, setVatAccountCode] = useState(profile.defaultPurchaseVatAccount);
  const [counterpartyAccountCode, setCounterpartyAccountCode] = useState(
    profile.defaultVendorAccount,
  );
  const [ruleError, setRuleError] = useState<string | null>(null);

  const exportableEntries = journalEntries.filter(
    (e) => e.status === 'approved' || e.status === 'exported',
  );

  function handleExport() {
    if (exportableEntries.length === 0) return;
    const payload = buildJournalExportContent(exportableEntries, exportFormat);
    const stamp = todayIsoDate();
    triggerBrowserDownload(
      payload.content,
      `ledgera-yevmiye-${stamp}.${payload.extension}`,
      payload.mimeType,
    );
    markEntriesExported(exportableEntries.map((e) => e.id));
    setNotice(`${exportableEntries.length} muhasebe fişi dışa aktarıldı.`);
  }

  function handleAddRule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleanTax = taxId.replace(/\D/g, '');
    if (cleanTax.length < 10 || cleanTax.length > 11) {
      setRuleError('Geçerli bir 10 veya 11 haneli VKN/TCKN girin.');
      return;
    }
    if (!ruleName.trim()) {
      setRuleError('Kural adı zorunludur.');
      return;
    }

    setRuleError(null);
    addRule({
      name: ruleName.trim(),
      taxId: cleanTax,
      direction,
      expenseAccountCode,
      vatAccountCode,
      counterpartyAccountCode,
    });
    setRuleName('');
    setTaxId('');
    setNotice('Otomatik hesap eşleme kuralı eklendi.');
  }

  return (
    <div className="page-stack">
      <div className="page-header">
        <div className="page-header-copy">
          <h1>Dışa Aktarma ve Kurallar</h1>
          <p className="page-subtitle">
            Onaylı muhasebe kayıtlarını indirin ve firma bazlı hesap eşlemelerini yönetin.
          </p>
        </div>
      </div>

      {notice ? (
        <div className="banner banner-success" role="status">
          <span>{notice}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setNotice(null)}
          >
            Kapat
          </button>
        </div>
      ) : null}

      <div className="two-col-grid">
        {/* Dışa Aktarma Kartı */}
        <section className="card card-pad stack-md" aria-labelledby="exp-title">
          <div className="row-between">
            <h2 id="exp-title">Muhasebe Kayıtlarını Dışa Aktar</h2>
            <StatusBadge
              tone={exportableEntries.length > 0 ? 'success' : 'neutral'}
              label={`${exportableEntries.length} fiş hazır`}
            />
          </div>

          <div className="form-field">
            <label htmlFor="export-format" className="form-label">
              Dosya Biçimi
            </label>
            <select
              id="export-format"
              className="select"
              value={exportFormat}
              onChange={(e) => setExportFormat(e.target.value as ExportFormat)}
            >
              <option value="csv_tr_excel">Excel Uyumlu CSV (TR · Noktalı Virgül)</option>
              <option value="csv_utf8">Standart CSV (UTF-8)</option>
              <option value="json">JSON Veri Aktarımı</option>
            </select>
          </div>

          <div className="row-wrap">
            <button
              type="button"
              className="btn btn-primary"
              disabled={exportableEntries.length === 0}
              onClick={handleExport}
            >
              <ExportIcon size={16} />
              <span>Dosyayı İndir</span>
            </button>
          </div>

          {exportableEntries.length === 0 ? (
            <p className="text-xs muted">
              Dışa aktarmak için önce fatura yükleyip muhasebe kaydı oluşturun.
            </p>
          ) : null}
        </section>

        {/* Otomatik Hesap Eşleme Kuralı */}
        <section className="card card-pad stack-md" aria-labelledby="rule-title">
          <h2 id="rule-title">Firma Hesap Eşleme Kuralı</h2>

          <form onSubmit={handleAddRule} className="stack-sm">
            <div className="two-col-grid">
              <div className="form-field">
                <label htmlFor="rule-name" className="form-label">
                  Kural Adı
                </label>
                <input
                  id="rule-name"
                  type="text"
                  className="input"
                  placeholder="Örn. Telekom Gideri"
                  value={ruleName}
                  onChange={(e) => setRuleName(e.target.value)}
                />
              </div>

              <div className="form-field">
                <label htmlFor="rule-vkn" className="form-label">
                  Firma VKN / TCKN
                </label>
                <input
                  id="rule-vkn"
                  type="text"
                  inputMode="numeric"
                  className="input mono"
                  placeholder="10 veya 11 hane"
                  value={taxId}
                  onChange={(e) => setTaxId(e.target.value)}
                />
              </div>
            </div>

            <div className="two-col-grid">
              <div className="form-field">
                <label htmlFor="rule-dir" className="form-label">
                  Fatura Yönü
                </label>
                <select
                  id="rule-dir"
                  className="select"
                  value={direction}
                  onChange={(e) => setDirection(e.target.value as InvoiceDirection)}
                >
                  <option value="purchase">Alış Faturası</option>
                  <option value="sale">Satış Faturası</option>
                </select>
              </div>

              <div className="form-field">
                <label htmlFor="rule-exp" className="form-label">
                  Gider / Gelir Hesabı
                </label>
                <AccountSelect
                  id="rule-exp"
                  value={expenseAccountCode}
                  accounts={accounts}
                  onChange={setExpenseAccountCode}
                />
              </div>
            </div>

            <div className="two-col-grid">
              <div className="form-field">
                <label htmlFor="rule-vat" className="form-label">
                  KDV Hesabı
                </label>
                <AccountSelect
                  id="rule-vat"
                  value={vatAccountCode}
                  accounts={accounts}
                  onChange={setVatAccountCode}
                />
              </div>

              <div className="form-field">
                <label htmlFor="rule-cari" className="form-label">
                  Cari Hesap
                </label>
                <AccountSelect
                  id="rule-cari"
                  value={counterpartyAccountCode}
                  accounts={accounts}
                  onChange={setCounterpartyAccountCode}
                />
              </div>
            </div>

            {ruleError ? (
              <div className="banner banner-danger" role="alert">
                <span>{ruleError}</span>
              </div>
            ) : null}

            <div className="row-wrap">
              <button type="submit" className="btn btn-primary">
                <PlusIcon size={15} />
                <span>Kural Ekle</span>
              </button>
            </div>
          </form>
        </section>
      </div>

      {/* Kayıtlı Kurallar */}
      <section className="card" aria-labelledby="saved-rules-title">
        <div className="card-section-header">
          <h2 id="saved-rules-title">Kayıtlı Eşleme Kuralları ({rules.length})</h2>
        </div>

        {rules.length === 0 ? (
          <div className="empty-state">
            <strong className="text-sm">Henüz kural tanımlanmadı</strong>
            <p className="text-xs muted">
              Sık çalıştığınız tedarikçilerin VKN bilgilerini ekleyerek hesapların otomatik
              seçilmesini sağlayabilirsiniz.
            </p>
          </div>
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Kural Adı</th>
                  <th scope="col">VKN / TCKN</th>
                  <th scope="col">Yön</th>
                  <th scope="col">Gider / Gelir</th>
                  <th scope="col">KDV</th>
                  <th scope="col">Cari</th>
                  <th scope="col" className="text-right">
                    İşlem
                  </th>
                </tr>
              </thead>
              <tbody>
                {rules.map((rule) => (
                  <tr key={rule.id}>
                    <th scope="row" className="font-medium">
                      {rule.name}
                    </th>
                    <td className="mono text-xs">{rule.taxId}</td>
                    <td>{rule.direction === 'purchase' ? 'Alış' : 'Satış'}</td>
                    <td className="mono text-xs">{rule.expenseAccountCode}</td>
                    <td className="mono text-xs">{rule.vatAccountCode}</td>
                    <td className="mono text-xs">{rule.counterpartyAccountCode}</td>
                    <td className="text-right">
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        aria-label={`${rule.name} kuralını sil`}
                        onClick={() => deleteRule(rule.id)}
                      >
                        <TrashIcon size={14} />
                      </button>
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
