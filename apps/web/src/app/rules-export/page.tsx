'use client';

import { useMemo, useState, type FormEvent } from 'react';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { ToastBanner } from '../../components/ui/ToastBanner';
import { dryRunAccountingRule, escapeSpreadsheetCell } from '../../lib/journal-draft';
import {
  DRAFT_EXPORT_MAPPINGS,
  SYNTHETIC_DOCUMENTS,
  SYNTHETIC_RULES,
} from '../../lib/prototype-data';
import type { AccountingRule } from '../../lib/prototype-types';
import { useWorkspace } from '../../lib/workspace-context';

const EXPORT_PROFILE_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['LEDGERA_STANDARD_XLSX_V1', 'Standart Excel (.xlsx) v1'],
  ['LEDGERA_STANDARD_CSV_UTF8_V1', 'Standart CSV (UTF-8) v1'],
  ['LEDGERA_STANDARD_CSV_TR_EXCEL_V1', 'Standart CSV (TR Excel) v1'],
  ['ZIRVE_V1_PENDING', 'Zirve (Kilitli)'],
  ['LOGO_V1_PENDING', 'Logo (Kilitli)'],
  ['LUCA_V1_PENDING', 'Luca (Kilitli)'],
];

export default function RulesAndExportPage() {
  const { activeTenant, activeCompany, announce } = useWorkspace();

  const [rules, setRules] = useState<readonly AccountingRule[]>(SYNTHETIC_RULES);
  const [ruleName, setRuleName] = useState('Sentetik Hızlı Kargo Alış Kuralı');
  const [matchTaxId, setMatchTaxId] = useState('5555555555');
  const [direction, setDirection] = useState<'purchase' | 'sale'>('purchase');
  const [expenseAccount, setExpenseAccount] = useState('760.01.005');
  const [vatAccount, setVatAccount] = useState('191.20');
  const [counterpartyAccount, setCounterpartyAccount] = useState('320.01.055');
  const [sampleDocId, setSampleDocId] = useState<string>('doc-syn-002');
  const [formError, setFormError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  // Formül enjeksiyonu önizleme testi ve sürümlü dışa aktarma profili seçimi (ADR-0015)
  const [selectedProfile, setSelectedProfile] = useState<string>('LEDGERA_STANDARD_XLSX_V1');
  const [importConfirmed, setImportConfirmed] = useState(false);
  const [sampleExportDescription, setSampleExportDescription] = useState(
    '=HYPERLINK("http://ornek.invalid","Tehlikeli Formül Testi")',
  );
  const isLockedVendorProfile = selectedProfile.endsWith('_PENDING');

  const companyDocs = useMemo(
    () =>
      SYNTHETIC_DOCUMENTS.filter(
        (d) =>
          d.tenantId === activeTenant.id &&
          d.companyId === activeCompany.id &&
          d.documentType !== 'e_dispatch',
      ),
    [activeTenant.id, activeCompany.id],
  );

  const selectedSampleDoc = useMemo(
    () => companyDocs.find((d) => d.id === sampleDocId) ?? companyDocs[0] ?? null,
    [companyDocs, sampleDocId],
  );

  const draftRule: AccountingRule = useMemo(
    () => ({
      id: 'rule-draft-preview',
      version: 'v1.5-dryrun',
      name: ruleName.trim() || 'Adsız Taslak Kural',
      matchTaxId: matchTaxId.trim(),
      direction,
      expenseOrRevenueAccount: expenseAccount.trim(),
      vatAccount: vatAccount.trim(),
      counterpartyAccount: counterpartyAccount.trim(),
      active: true,
    }),
    [ruleName, matchTaxId, direction, expenseAccount, vatAccount, counterpartyAccount],
  );

  const dryRunResult = useMemo(
    () => (selectedSampleDoc ? dryRunAccountingRule(draftRule, selectedSampleDoc) : null),
    [draftRule, selectedSampleDoc],
  );

  const formulaPreview = useMemo(
    () => escapeSpreadsheetCell(sampleExportDescription),
    [sampleExportDescription],
  );

  function handleSaveRule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!/^\d{10,11}$/.test(matchTaxId.trim())) {
      setFormError(
        'VKN/TCKN yalnızca 10 veya 11 haneli rakamlardan oluşmalıdır (sıfırlar korunur).',
      );
      return;
    }
    if (!expenseAccount.trim() || !vatAccount.trim() || !counterpartyAccount.trim()) {
      setFormError('Gider/Gelir, KDV ve Cari hesap kodları zorunludur.');
      return;
    }

    setFormError(null);
    const nextVersion = `v1.${rules.length + 3}`;
    const created: AccountingRule = {
      ...draftRule,
      id: `rule-${Date.now()}`,
      version: nextVersion,
    };
    setRules((prev) => [created, ...prev]);
    setSavedNotice(
      `Yeni sürümlü kural kaydedildi (${nextVersion}): "${created.name}". Eski taslakların kural sürümü bozulmaz.`,
    );
    announce(`Yeni muhasebe kuralı kaydedildi: ${created.name}`);
  }

  return (
    <div className="stack-lg">
      <div className="page-header">
        <div className="page-header-copy">
          <h1>Kurallar (Dry-Run) ve Dışa Aktarma</h1>
          <p className="muted text-sm">
            <strong>{activeCompany.name}</strong> (
            <span className="mono">{activeCompany.taxId}</span>)
          </p>
        </div>
      </div>

      {savedNotice ? (
        <ToastBanner
          tone="success"
          title="Kural Sürümü Kaydedildi"
          message={savedNotice}
          onDismiss={() => setSavedNotice(null)}
        />
      ) : null}

      <div className="two-col-grid">
        {/* Kural Oluşturma + Dry-Run Testi */}
        <section aria-labelledby="rule-editor-heading" className="card stack-md">
          <div className="card-header">
            <h2 id="rule-editor-heading">Muhasebe Kuralı Düzenleyici &amp; Canlı Dry-Run</h2>
            <StatusBadge tone="info" symbol="⚙" label="Sürümlü Deterministik Kural" />
          </div>

          <form onSubmit={handleSaveRule} className="stack-md" noValidate>
            <div className="form-field">
              <label htmlFor="rule-name" className="form-label">
                Kural Adı
              </label>
              <input
                id="rule-name"
                type="text"
                className="input input-compact"
                value={ruleName}
                onChange={(e) => setRuleName(e.target.value)}
                required
              />
            </div>

            <div className="two-col-grid">
              <div className="form-field">
                <label htmlFor="rule-tax-id" className="form-label">
                  Karşı Taraf VKN / TCKN (10–11 hane)
                </label>
                <input
                  id="rule-tax-id"
                  type="text"
                  inputMode="numeric"
                  className="input input-compact mono"
                  value={matchTaxId}
                  onChange={(e) => setMatchTaxId(e.target.value)}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                />
              </div>

              <div className="form-field">
                <label htmlFor="rule-direction" className="form-label">
                  Belge Yönü
                </label>
                <select
                  id="rule-direction"
                  className="select input-compact"
                  value={direction}
                  onChange={(e) => setDirection(e.target.value as 'purchase' | 'sale')}
                >
                  <option value="purchase">Alış / Gider (purchase)</option>
                  <option value="sale">Satış / Gelir (sale)</option>
                </select>
              </div>
            </div>

            <div className="two-col-grid">
              <div className="form-field">
                <label htmlFor="rule-exp-acc" className="form-label">
                  Gider / Gelir Hesap Kodu
                </label>
                <input
                  id="rule-exp-acc"
                  type="text"
                  className="input input-compact mono"
                  value={expenseAccount}
                  onChange={(e) => setExpenseAccount(e.target.value)}
                  required
                />
              </div>

              <div className="form-field">
                <label htmlFor="rule-vat-acc" className="form-label">
                  KDV Hesap Kodu
                </label>
                <input
                  id="rule-vat-acc"
                  type="text"
                  className="input input-compact mono"
                  value={vatAccount}
                  onChange={(e) => setVatAccount(e.target.value)}
                  required
                />
              </div>
            </div>

            <div className="form-field">
              <label htmlFor="rule-cari-acc" className="form-label">
                Cari Hesap Kodu (Eşleşme yoksa yeni kart uydurulmaz)
              </label>
              <input
                id="rule-cari-acc"
                type="text"
                className="input input-compact mono"
                value={counterpartyAccount}
                onChange={(e) => setCounterpartyAccount(e.target.value)}
                required
              />
            </div>

            {formError ? (
              <div className="banner banner-danger" role="alert">
                <span>{formError}</span>
              </div>
            ) : null}

            <div className="card-subtle stack-sm">
              <div className="form-field">
                <label htmlFor="dry-run-doc" className="form-label">
                  Kuralı Test Et (Dry-Run) — Örnek Belge Seçin
                </label>
                <select
                  id="dry-run-doc"
                  className="select input-compact"
                  value={selectedSampleDoc?.id ?? ''}
                  onChange={(e) => setSampleDocId(e.target.value)}
                >
                  {companyDocs.map((doc) => (
                    <option key={doc.id} value={doc.id}>
                      {doc.documentNo} — {doc.counterpartyName} (VKN {doc.counterpartyTaxId} ·{' '}
                      {doc.totalAmount} {doc.currency})
                    </option>
                  ))}
                </select>
              </div>

              {dryRunResult ? (
                <div className="stack-sm">
                  <div
                    className={
                      dryRunResult.matched ? 'banner banner-success' : 'banner banner-warning'
                    }
                    role="status"
                  >
                    <span>{dryRunResult.summary}</span>
                  </div>

                  {dryRunResult.matched ? (
                    <div
                      className="table-wrapper"
                      tabIndex={0}
                      role="region"
                      aria-label="Dry-run yevmiye önizlemesi"
                    >
                      <table className="data-table">
                        <caption className="visually-hidden">
                          Kural dry-run önizleme satırları
                        </caption>
                        <thead>
                          <tr>
                            <th scope="col">Hesap</th>
                            <th scope="col">Açıklama</th>
                            <th scope="col" className="text-right">
                              Borç
                            </th>
                            <th scope="col" className="text-right">
                              Alacak
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {dryRunResult.previewLines.map((line) => (
                            <tr key={line.id}>
                              <th scope="row" className="mono">
                                {line.accountCode}
                              </th>
                              <td className="text-xs">{line.description}</td>
                              <td className="mono text-right">{line.debit}</td>
                              <td className="mono text-right">{line.credit}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="row-wrap">
              <button type="submit" className="btn btn-primary">
                Yeni Sürüm Kaydet
              </button>
            </div>
          </form>
        </section>

        {/* Dışa Aktarma Profili (ADR-0015 Vendor-Bağımsız Excel/CSV v1) */}
        <section aria-labelledby="export-profile-heading" className="card stack-md">
          <div className="card-header">
            <h2 id="export-profile-heading">Dışa Aktarma Profili</h2>
            <StatusBadge
              tone={isLockedVendorProfile ? 'warning' : 'success'}
              symbol={isLockedVendorProfile ? '🔒' : '✓'}
              label={isLockedVendorProfile ? 'Kilitli' : 'v1 Aktif'}
            />
          </div>

          <div className="form-field">
            <label htmlFor="export-profile-select" className="form-label">
              Profil
            </label>
            <select
              id="export-profile-select"
              className="select input-compact"
              value={selectedProfile}
              onChange={(e) => {
                setSelectedProfile(e.target.value);
                setImportConfirmed(false);
              }}
            >
              {EXPORT_PROFILE_OPTIONS.map(([code, label]) => (
                <option key={code} value={code}>
                  {label}
                </option>
              ))}
            </select>
          </div>

          <div
            className={isLockedVendorProfile ? 'banner banner-warning' : 'banner banner-success'}
            role="status"
          >
            <span>
              {isLockedVendorProfile
                ? 'Resmî şablon olmadan sütun üretilmez (ADR-0001).'
                : 'Evrensel 17 sütunlu şablon: yalnızca onaylılar, manifest ve süreli indirme.'}
            </span>
          </div>

          <div
            className="table-wrapper"
            tabIndex={0}
            role="region"
            aria-labelledby="export-profile-heading"
          >
            <table className="data-table data-table-responsive">
              <thead>
                <tr>
                  <th scope="col">Sütun</th>
                  <th scope="col">Kaynak</th>
                  <th scope="col">Biçim</th>
                  <th scope="col">Durum</th>
                </tr>
              </thead>
              <tbody>
                {DRAFT_EXPORT_MAPPINGS.map((col) => (
                  <tr key={col.targetColumn}>
                    <th scope="row" className="mono">
                      {col.targetColumn}
                    </th>
                    <td className="mono text-xs">{col.sourceField}</td>
                    <td className="text-xs">{col.formatRule}</td>
                    <td>
                      <StatusBadge
                        tone={isLockedVendorProfile ? 'warning' : 'success'}
                        symbol={isLockedVendorProfile ? '!' : '✓'}
                        label={isLockedVendorProfile ? 'Kilitli' : 'v1'}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="card-subtle stack-sm">
            <h3>Formül Kaçış Önizlemesi</h3>
            <div className="form-field">
              <label htmlFor="formula-test-input" className="form-label">
                Hücre Metni
              </label>
              <input
                id="formula-test-input"
                type="text"
                className="input input-compact mono"
                value={sampleExportDescription}
                onChange={(e) => setSampleExportDescription(e.target.value)}
              />
            </div>
            <div className="row-wrap text-sm">
              <code className="mono">{formulaPreview.escaped}</code>
              <StatusBadge
                tone={formulaPreview.wasNeutralized ? 'success' : 'neutral'}
                symbol={formulaPreview.wasNeutralized ? '✓' : '·'}
                label={formulaPreview.wasNeutralized ? 'Nötralize' : 'Temiz'}
              />
            </div>
          </div>

          <div className="row-wrap">
            <button
              type="button"
              className="btn btn-primary"
              disabled={isLockedVendorProfile}
              onClick={() => {
                setSavedNotice(`${selectedProfile} hazır (120 sn süreli indirme).`);
                announce(`Export hazır: ${selectedProfile}`);
              }}
            >
              {isLockedVendorProfile ? 'Şablon Kilitli' : 'Export Üret'}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={isLockedVendorProfile || importConfirmed}
              onClick={() => {
                setImportConfirmed(true);
                setSavedNotice(
                  'Aktarıldı onaylandı (EXPORTED). Hata halinde storno/yedek uygulayın.',
                );
              }}
            >
              {importConfirmed ? '✓ Aktarıldı' : 'Aktarıldı Onayla'}
            </button>
          </div>
          <p className="text-xs muted">
            Geri alma: <code>FIS_GRUP_NO</code> ile açık dönemde iptal, kapalı dönemde storno.
          </p>
        </section>
      </div>

      <section aria-labelledby="active-rules-heading" className="card stack-sm">
        <h2 id="active-rules-heading">Kayıtlı Firma Kuralları ({rules.length})</h2>
        <div
          className="table-wrapper"
          tabIndex={0}
          role="region"
          aria-labelledby="active-rules-heading"
        >
          <table className="data-table data-table-responsive">
            <caption className="visually-hidden">Aktif firma muhasebe kuralları</caption>
            <thead>
              <tr>
                <th scope="col">Sürüm</th>
                <th scope="col">Kural Adı</th>
                <th scope="col">VKN</th>
                <th scope="col">Yön</th>
                <th scope="col">Gider/Gelir</th>
                <th scope="col">KDV</th>
                <th scope="col">Cari</th>
              </tr>
            </thead>
            <tbody>
              {rules.map((rule) => (
                <tr key={rule.id}>
                  <th scope="row" className="mono">
                    {rule.version}
                  </th>
                  <td data-label="Kural Adı">{rule.name}</td>
                  <td data-label="VKN" className="mono">
                    {rule.matchTaxId}
                  </td>
                  <td data-label="Yön">{rule.direction === 'purchase' ? 'Alış' : 'Satış'}</td>
                  <td data-label="Gider/Gelir" className="mono">
                    {rule.expenseOrRevenueAccount}
                  </td>
                  <td data-label="KDV" className="mono">
                    {rule.vatAccount}
                  </td>
                  <td data-label="Cari" className="mono">
                    {rule.counterpartyAccount}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
