'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useMemo, useState } from 'react';
import { DocumentViewer } from '../../components/review/DocumentViewer';
import { AccountSelect } from '../../components/ui/AccountSelect';
import { PlusIcon, ScanReviewIcon, TrashIcon } from '../../components/ui/Icons';
import {
  buildJournalLinesFromDocument,
  computeLineTotalDecimal,
  formatMoneyTr,
  normalizeDecimalInput,
  recalculateInvoiceTotals,
  resolveAccountsForDocument,
  safeMoney,
} from '../../lib/invoice-parser';
import { sanitizeUntrustedText } from '../../lib/safe-preview';
import { useWorkspace } from '../../lib/workspace-context';
import type {
  InvoiceDirection,
  InvoiceLineItem,
  UploadedDocument,
} from '../../lib/workspace-types';

const SOURCE_LABELS: Record<UploadedDocument['extractionSource'], string> = {
  xml: 'XML Okundu',
  pdf_text: 'PDF Okundu',
  ocr: 'OCR Okundu',
  manual: 'İnceleme Hazır',
};

function ReviewWorkspaceInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const {
    documents,
    accounts,
    rules,
    profile,
    setUploadModalOpen,
    reanalyzeDocument,
    updateDocument,
    createJournalFromDocument,
    reopenDocument,
    addRule,
  } = useWorkspace();

  const queryId = searchParams.get('id');
  const [selectedId, setSelectedId] = useState<string>('');
  const [analyzing, setAnalyzing] = useState(false);
  const [notice, setNotice] = useState<{
    tone: 'success' | 'warning' | 'danger';
    text: string;
    showEntriesLink?: boolean;
  } | null>(null);

  const activeDoc = useMemo(() => {
    const preferred = queryId || selectedId;
    if (preferred) {
      const found = documents.find((d) => d.id === preferred);
      if (found) return found;
    }
    return documents[0] ?? null;
  }, [documents, queryId, selectedId]);

  const journalPreview = useMemo(() => {
    if (!activeDoc) return null;
    return buildJournalLinesFromDocument(activeDoc, accounts);
  }, [activeDoc, accounts]);

  function selectDocument(nextId: string) {
    setSelectedId(nextId);
    setNotice(null);
    router.replace(`/review?id=${encodeURIComponent(nextId)}`);
  }

  function updateField(patch: Partial<UploadedDocument>) {
    if (!activeDoc) return;
    setNotice(null);
    updateDocument(activeDoc.id, patch);
  }

  function handleDirectionChange(nextDirection: InvoiceDirection) {
    if (!activeDoc) return;
    const accs = resolveAccountsForDocument(
      { direction: nextDirection, supplierTaxId: activeDoc.supplierTaxId },
      rules,
      profile,
    );
    updateField({ direction: nextDirection, ...accs });
  }

  function handleLineChange(
    lineId: string,
    field: keyof Pick<InvoiceLineItem, 'description' | 'quantity' | 'unitPrice' | 'vatRate'>,
    value: string,
  ) {
    if (!activeDoc) return;
    const nextItems = activeDoc.lineItems.map((item) => {
      if (item.id !== lineId) return item;
      const updated: InvoiceLineItem = { ...item, [field]: value };
      const lineTotal = computeLineTotalDecimal(
        updated.quantity,
        updated.unitPrice,
        activeDoc.currency,
      );
      return { ...updated, lineTotal };
    });
    const totals = recalculateInvoiceTotals(nextItems, activeDoc.currency);
    updateField({
      lineItems: nextItems,
      subtotal: totals.subtotal,
      vatTotal: totals.vatTotal,
      grandTotal: totals.grandTotal,
    });
  }

  function addLineItem() {
    if (!activeDoc) return;
    const nextItem: InvoiceLineItem = {
      id: `line-${Date.now()}`,
      description: '',
      quantity: '1',
      unitPrice: '0.00',
      vatRate: '20',
      lineTotal: '0.00',
    };
    updateField({ lineItems: [...activeDoc.lineItems, nextItem] });
  }

  function removeLineItem(lineId: string) {
    if (!activeDoc || activeDoc.lineItems.length <= 1) return;
    const nextItems = activeDoc.lineItems.filter((item) => item.id !== lineId);
    const totals = recalculateInvoiceTotals(nextItems, activeDoc.currency);
    updateField({
      lineItems: nextItems,
      subtotal: totals.subtotal,
      vatTotal: totals.vatTotal,
      grandTotal: totals.grandTotal,
    });
  }

  function handleTotalOverride(field: 'subtotal' | 'vatTotal', value: string) {
    if (!activeDoc) return;
    const norm = normalizeDecimalInput(value);
    const sub =
      field === 'subtotal'
        ? safeMoney(norm, activeDoc.currency)
        : safeMoney(activeDoc.subtotal, activeDoc.currency);
    const vat =
      field === 'vatTotal'
        ? safeMoney(norm, activeDoc.currency)
        : safeMoney(activeDoc.vatTotal, activeDoc.currency);
    updateField({
      [field]: norm,
      grandTotal: sub.add(vat).toFixed(),
    });
  }

  function handleSaveDraft() {
    if (!activeDoc) return;
    updateDocument(activeDoc.id, { status: 'pending_review' });
    setNotice({ tone: 'success', text: 'Belge taslağı kaydedildi.' });
  }

  function handleReject() {
    if (!activeDoc) return;
    updateDocument(activeDoc.id, { status: 'rejected' });
    setNotice({ tone: 'warning', text: 'Belge reddedildi olarak işaretlendi.' });
  }

  async function handleReanalyze() {
    if (!activeDoc || analyzing) return;
    setAnalyzing(true);
    setNotice(null);
    try {
      const outcome = await reanalyzeDocument(activeDoc.id);
      setNotice({
        tone: outcome.ok ? 'success' : 'warning',
        text: outcome.message,
      });
    } finally {
      setAnalyzing(false);
    }
  }

  function handleCreateAccountingEntry() {
    if (!activeDoc) return;
    const grand = safeMoney(activeDoc.grandTotal, activeDoc.currency);
    if (grand.isZero() || grand.isNegative()) {
      setNotice({
        tone: 'danger',
        text: 'Muhasebe kaydı oluşturmak için geçerli bir fatura tutarı girin.',
      });
      return;
    }
    const created = createJournalFromDocument(activeDoc.id);
    if (!created) {
      setNotice({
        tone: 'danger',
        text: 'Dengeli yevmiye satırları oluşturulamadı. Tutar ve hesap kodlarını kontrol edin.',
      });
      return;
    }
    setNotice({
      tone: 'success',
      text: `${created.voucherNo} numaralı yevmiye fişi oluşturuldu.`,
      showEntriesLink: true,
    });
  }

  if (!activeDoc) {
    return (
      <div className="page-stack">
        <div className="page-header">
          <div className="page-header-copy">
            <h1>Belge ve OCR İnceleme</h1>
            <p className="page-subtitle">Fatura verilerini kontrol edin ve muhasebeleştirin.</p>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setUploadModalOpen(true)}
          >
            <PlusIcon />
            <span>Yeni Belge Yükle</span>
          </button>
        </div>

        <section className="card">
          <div className="empty-state">
            <div className="empty-state-icon">
              <ScanReviewIcon size={22} />
            </div>
            <div className="stack-xs">
              <strong className="text-sm">İncelenecek belge bulunmuyor</strong>
              <p className="text-xs muted">
                Kendi XML, PDF veya görsel faturanızı yükleyin; önizleme ve çıkarılan alanlar burada
                yan yana açılır.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setUploadModalOpen(true)}
            >
              <PlusIcon size={14} />
              <span>Yeni Belge Yükle</span>
            </button>
          </div>
        </section>
      </div>
    );
  }

  const isApproved = activeDoc.status === 'approved';
  const cleanVkn = activeDoc.supplierTaxId.replace(/\D/g, '');
  const canSaveRule =
    !isApproved &&
    (cleanVkn.length === 10 || cleanVkn.length === 11) &&
    !rules.some((r) => r.taxId === cleanVkn && r.direction === activeDoc.direction);

  function handleQuickSaveRule() {
    if (!activeDoc || !canSaveRule) return;
    addRule({
      name: activeDoc.supplierName.trim() || `VKN ${cleanVkn}`,
      taxId: cleanVkn,
      direction: activeDoc.direction,
      expenseAccountCode: activeDoc.expenseAccountCode,
      vatAccountCode: activeDoc.vatAccountCode,
      counterpartyAccountCode: activeDoc.counterpartyAccountCode,
    });
    setNotice({ tone: 'success', text: 'Bu firma için hesap eşlemesi kural olarak kaydedildi.' });
  }

  return (
    <div className="page-stack">
      <div className="page-header">
        <div className="page-header-copy">
          <h1>Belge ve OCR İnceleme</h1>
          <p className="page-subtitle">Belge verilerini doğrulayın ve muhasebe kaydına aktarın.</p>
        </div>

        <div className="page-actions">
          {documents.length > 1 ? (
            <select
              aria-label="İncelenecek belge seç"
              className="select filter-select"
              value={activeDoc.id}
              onChange={(e) => selectDocument(e.target.value)}
            >
              {documents.map((doc) => (
                <option key={doc.id} value={doc.id}>
                  {doc.invoiceNo || doc.fileName}
                </option>
              ))}
            </select>
          ) : null}

          <div className="status-pill-header">
            <span
              className={
                isApproved || activeDoc.extractionSource !== 'manual'
                  ? 'status-dot'
                  : 'status-dot status-dot-warning'
              }
              aria-hidden="true"
            />
            <span>
              {isApproved
                ? 'Muhasebeleştirildi'
                : activeDoc.extractionSource === 'ocr' &&
                    typeof activeDoc.ocrConfidence === 'number'
                  ? `${SOURCE_LABELS.ocr} (%${activeDoc.ocrConfidence})`
                  : SOURCE_LABELS[activeDoc.extractionSource]}
              {' • '}
              <span className="mono">{activeDoc.invoiceNo || activeDoc.fileName}</span>
            </span>
          </div>
        </div>
      </div>

      {activeDoc.ocrWarnings && activeDoc.ocrWarnings.length > 0 && !isApproved ? (
        <div className="banner banner-warning" role="status">
          <span>{activeDoc.ocrWarnings.join(' ')}</span>
        </div>
      ) : null}

      {notice ? (
        <div className={`banner banner-${notice.tone}`} role="status">
          <span>{notice.text}</span>
          <div className="row-wrap">
            {notice.showEntriesLink ? (
              <Link href="/entries" className="btn btn-primary btn-sm">
                Muhasebe Kayıtlarına Git
              </Link>
            ) : null}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setNotice(null)}
            >
              Kapat
            </button>
          </div>
        </div>
      ) : null}

      <div className="split-review-grid">
        <DocumentViewer
          document={activeDoc}
          onRotate={(nextRotation) => updateField({ previewRotation: nextRotation })}
        />

        <section className="card" aria-label="Çıkarılan Veriler">
          <div className="card-section-header">
            <h2>Çıkarılan Veriler</h2>
            <div className="row-wrap">
              {!isApproved && activeDoc.format !== 'xml' ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={analyzing}
                  onClick={() => void handleReanalyze()}
                >
                  {analyzing ? 'Analiz ediliyor...' : 'Tekrar Analiz Et'}
                </button>
              ) : null}
              <select
                aria-label="Fatura yönü"
                className="select input-compact input-inline"
                value={activeDoc.direction}
                disabled={isApproved}
                onChange={(e) => handleDirectionChange(e.target.value as InvoiceDirection)}
              >
                <option value="purchase">Alış Faturası</option>
                <option value="sale">Satış Faturası</option>
              </select>
            </div>
          </div>

          <div className="card-pad stack-lg">
            {/* Satıcı Bilgileri */}
            <div className="stack-sm">
              <h3 className="text-sm font-semibold">
                {activeDoc.direction === 'purchase' ? 'Satıcı Bilgileri' : 'Müşteri Bilgileri'}
              </h3>

              <div className="form-field">
                <label htmlFor="rev-supplier-name" className="form-label">
                  Firma Ünvanı
                </label>
                <input
                  id="rev-supplier-name"
                  type="text"
                  className="input"
                  placeholder="Firma adını girin"
                  value={activeDoc.supplierName}
                  disabled={isApproved}
                  onChange={(e) => updateField({ supplierName: e.target.value })}
                />
              </div>

              <div className="three-col-grid">
                <div className="form-field">
                  <label htmlFor="rev-tax-id" className="form-label">
                    Vergi Kimlik No
                  </label>
                  <input
                    id="rev-tax-id"
                    type="text"
                    inputMode="numeric"
                    className="input mono"
                    placeholder="10 veya 11 hane"
                    value={activeDoc.supplierTaxId}
                    disabled={isApproved}
                    onChange={(e) => updateField({ supplierTaxId: e.target.value })}
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="rev-invoice-no" className="form-label">
                    Fatura No
                  </label>
                  <input
                    id="rev-invoice-no"
                    type="text"
                    className="input mono"
                    value={activeDoc.invoiceNo}
                    disabled={isApproved}
                    onChange={(e) => updateField({ invoiceNo: e.target.value })}
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="rev-invoice-date" className="form-label">
                    Tarih
                  </label>
                  <input
                    id="rev-invoice-date"
                    type="date"
                    className="input tabular"
                    value={activeDoc.invoiceDate}
                    disabled={isApproved}
                    onChange={(e) => updateField({ invoiceDate: e.target.value })}
                  />
                </div>
              </div>
            </div>

            {/* Kalemler */}
            <div className="stack-sm">
              <div className="row-between">
                <h3 className="text-sm font-semibold">Kalemler</h3>
                {!isApproved ? (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={addLineItem}>
                    <PlusIcon size={14} />
                    <span>Kalem Ekle</span>
                  </button>
                ) : null}
              </div>

              <div className="table-scroll">
                <table className="items-edit-table">
                  <thead>
                    <tr>
                      <th>Açıklama</th>
                      <th>Miktar</th>
                      <th>Birim</th>
                      <th>KDV %</th>
                      <th className="text-right">Toplam</th>
                      <th aria-label="Sil" />
                    </tr>
                  </thead>
                  <tbody>
                    {activeDoc.lineItems.map((item) => (
                      <tr key={item.id}>
                        <td>
                          <input
                            type="text"
                            aria-label="Kalem açıklaması"
                            className="input input-compact"
                            placeholder="Ürün veya hizmet"
                            value={item.description}
                            disabled={isApproved}
                            onChange={(e) =>
                              handleLineChange(item.id, 'description', e.target.value)
                            }
                          />
                        </td>
                        <td>
                          <input
                            type="text"
                            inputMode="decimal"
                            aria-label="Miktar"
                            className="input input-compact tabular"
                            value={item.quantity}
                            disabled={isApproved}
                            onChange={(e) => handleLineChange(item.id, 'quantity', e.target.value)}
                          />
                        </td>
                        <td>
                          <input
                            type="text"
                            inputMode="decimal"
                            aria-label="Birim fiyat"
                            className="input input-compact tabular"
                            value={item.unitPrice}
                            disabled={isApproved}
                            onChange={(e) => handleLineChange(item.id, 'unitPrice', e.target.value)}
                          />
                        </td>
                        <td>
                          <select
                            aria-label="KDV oranı"
                            className="select input-compact tabular"
                            value={item.vatRate}
                            disabled={isApproved}
                            onChange={(e) => handleLineChange(item.id, 'vatRate', e.target.value)}
                          >
                            <option value="0">%0</option>
                            <option value="1">%1</option>
                            <option value="8">%8</option>
                            <option value="10">%10</option>
                            <option value="18">%18</option>
                            <option value="20">%20</option>
                          </select>
                        </td>
                        <td className="text-right tabular font-medium">
                          {formatMoneyTr(item.lineTotal, activeDoc.currency)}
                        </td>
                        <td>
                          {!isApproved && activeDoc.lineItems.length > 1 ? (
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon"
                              aria-label="Kalemi sil"
                              onClick={() => removeLineItem(item.id)}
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

              <div className="summary-box">
                <div className="summary-row">
                  <span>Ara Toplam</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    aria-label="Ara Toplam"
                    className="input input-compact input-inline text-right tabular"
                    value={activeDoc.subtotal}
                    disabled={isApproved}
                    onChange={(e) => handleTotalOverride('subtotal', e.target.value)}
                  />
                </div>
                <div className="summary-row">
                  <span>KDV Toplamı</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    aria-label="KDV Toplamı"
                    className="input input-compact input-inline text-right tabular"
                    value={activeDoc.vatTotal}
                    disabled={isApproved}
                    onChange={(e) => handleTotalOverride('vatTotal', e.target.value)}
                  />
                </div>
                <div className="summary-row summary-row-total">
                  <span>Genel Toplam</span>
                  <span className="tabular">
                    {formatMoneyTr(activeDoc.grandTotal, activeDoc.currency)}
                  </span>
                </div>
              </div>
            </div>

            {/* Hesap Eşleşmesi */}
            <div className="stack-sm">
              <div className="row-between">
                <h3 className="text-sm font-semibold">Muhasebe Hesapları</h3>
                {canSaveRule ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={handleQuickSaveRule}
                  >
                    Bu VKN için hatırla
                  </button>
                ) : null}
              </div>
              <div className="three-col-grid">
                <div className="form-field">
                  <label htmlFor="acc-exp" className="form-label">
                    {activeDoc.direction === 'purchase' ? 'Gider Hesabı' : 'Gelir Hesabı'}
                  </label>
                  <AccountSelect
                    id="acc-exp"
                    className="select input-compact"
                    value={activeDoc.expenseAccountCode}
                    disabled={isApproved}
                    accounts={accounts}
                    onChange={(v) => updateField({ expenseAccountCode: v })}
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="acc-vat" className="form-label">
                    KDV Hesabı
                  </label>
                  <AccountSelect
                    id="acc-vat"
                    className="select input-compact"
                    value={activeDoc.vatAccountCode}
                    disabled={isApproved}
                    accounts={accounts}
                    onChange={(v) => updateField({ vatAccountCode: v })}
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="acc-cari" className="form-label">
                    Cari Hesap
                  </label>
                  <AccountSelect
                    id="acc-cari"
                    className="select input-compact"
                    value={activeDoc.counterpartyAccountCode}
                    disabled={isApproved}
                    accounts={accounts}
                    onChange={(v) => updateField({ counterpartyAccountCode: v })}
                  />
                </div>
              </div>
            </div>

            {activeDoc.extractedText ? (
              <details className="stack-xs">
                <summary className="text-xs muted ocr-raw-summary">
                  Belgeden okunan ham metni göster
                </summary>
                <pre className="xml-code-box">
                  {sanitizeUntrustedText(activeDoc.extractedText, 8000)}
                </pre>
              </details>
            ) : null}
          </div>

          <div className="review-footer-actions">
            {isApproved ? (
              <>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    reopenDocument(activeDoc.id);
                    setNotice({ tone: 'warning', text: 'Belge tekrar düzenlemeye açıldı.' });
                  }}
                >
                  Düzenlemeye Al
                </button>
                <Link href="/entries" className="btn btn-primary">
                  Muhasebe Kaydını Görüntüle
                </Link>
              </>
            ) : (
              <>
                <button type="button" className="btn btn-ghost" onClick={handleReject}>
                  Reddet
                </button>
                <button type="button" className="btn btn-secondary" onClick={handleSaveDraft}>
                  Taslağı Kaydet
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!journalPreview?.balanced}
                  onClick={handleCreateAccountingEntry}
                >
                  Muhasebe Kaydı Oluştur
                </button>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

export default function ReviewPage() {
  return (
    <Suspense
      fallback={
        <div className="card card-pad">
          <p className="text-sm muted">Yükleniyor...</p>
        </div>
      }
    >
      <ReviewWorkspaceInner />
    </Suspense>
  );
}
