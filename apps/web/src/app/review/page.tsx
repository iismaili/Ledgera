'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { SafeDocumentPreview } from '../../components/review/SafeDocumentPreview';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { ConfidenceBadge, DocumentStatusBadge, StatusBadge } from '../../components/ui/StatusBadge';
import { ToastBanner } from '../../components/ui/ToastBanner';
import {
  BULK_APPROVAL_CONFIDENCE_THRESHOLD,
  applyDraftLifecycleAction,
  deriveDocumentReviewFlags,
  evaluateBulkApprovalEligibility,
  evaluateSingleApprovalEligibility,
  resolveRecordDraftType,
  validateJournalDraft,
} from '../../lib/journal-draft';
import { SYNTHETIC_DOCUMENTS } from '../../lib/prototype-data';
import type {
  DraftAuditEntry,
  DraftComment,
  ExtractedField,
  JournalDraftLine,
  PrototypeDocument,
  RecordDraftType,
} from '../../lib/prototype-types';
import { useWorkspace } from '../../lib/workspace-context';

const TIER_LABELS: Record<ExtractedField['sourceTier'], string> = {
  1: 'K1 · XML',
  2: 'K2 · OCR',
  3: 'K3 · Vision',
  4: 'K4 · LLM',
  manual: 'Manuel',
};

const RECORD_LABELS: Record<RecordDraftType, string> = {
  journal_entry: 'ADR-0001 · Yevmiye Fişi',
  pre_accounting_invoice: 'ADR-0001 · Ön Muhasebe (v2)',
  dispatch_note: 'ADR-0001 · İrsaliye (Fiş Yok)',
};

const AUDIT_LABELS: Record<DraftAuditEntry['action'], string> = {
  created: 'Oluşturuldu',
  edited: 'Düzenlendi',
  approved: 'Onaylandı',
  bulk_approved: 'Toplu Onay',
  rejected: 'Reddedildi',
  reopened: 'Yeniden Açıldı',
  approval_revoked: 'Onay Geri Alındı',
  exported: 'Dışa Aktarıldı',
  revision_opened: 'Yeni Sürüm',
};

type LifecycleAction = 'reject' | 'reopen' | 'revoke_approval' | 'open_exported_revision';

const LIFECYCLE_META: Record<
  LifecycleAction,
  { title: string; confirm: string; tone: 'primary' | 'danger'; desc: string; defReason: string }
> = {
  reject: {
    title: 'Reddet',
    confirm: 'Reddet',
    tone: 'danger',
    desc: 'Gerekçe audit loga yazılır.',
    defReason: 'Reddedildi.',
  },
  reopen: {
    title: 'Yeniden Aç',
    confirm: 'Aç',
    tone: 'primary',
    desc: 'Taslak incelemeye açılır.',
    defReason: 'Yeniden açıldı.',
  },
  revoke_approval: {
    title: 'Onayı Geri Al',
    confirm: 'Geri Al',
    tone: 'danger',
    desc: 'Revizyon artar, iz korunur.',
    defReason: 'Onay geri alındı.',
  },
  open_exported_revision: {
    title: 'Uyarı: Yeni Sürüm',
    confirm: 'Onayla & Aç',
    tone: 'danger',
    desc: 'Eski sürüm korunur; hedef programı kontrol edin.',
    defReason: 'Dışa aktarma sonrası yeni sürüm.',
  },
};

export default function ReviewPage() {
  const { activeTenant, activeCompany, setHasUnsavedChanges, announce } = useWorkspace();
  const [documents, setDocuments] = useState<readonly PrototypeDocument[]>(SYNTHETIC_DOCUMENTS);
  const [selectedDocId, setSelectedDocId] = useState('');
  const [activeFieldKey, setActiveFieldKey] = useState<string | null>(null);
  const [shortcutsEnabled, setShortcutsEnabled] = useState(true);
  const [modalMode, setModalMode] = useState<null | 'approve' | 'bulk' | LifecycleAction>(null);
  const [actionReason, setActionReason] = useState('');
  const [ackRegulatory, setAckRegulatory] = useState(false);
  const [commentBody, setCommentBody] = useState('');
  const [commentCat, setCommentCat] = useState<DraftComment['category']>('review_note');
  const [selectedBulkIds, setSelectedBulkIds] = useState<readonly string[]>([]);
  const [feedback, setFeedback] = useState<{
    tone: 'info' | 'warning' | 'danger' | 'success';
    title: string;
    message: string;
  } | null>(null);

  const companyDocs = useMemo(
    () =>
      documents.filter((d) => d.tenantId === activeTenant.id && d.companyId === activeCompany.id),
    [documents, activeTenant.id, activeCompany.id],
  );
  const selectedDoc = companyDocs.find((d) => d.id === selectedDocId) ?? companyDocs[0] ?? null;
  const currentIndex = selectedDoc ? companyDocs.findIndex((d) => d.id === selectedDoc.id) : -1;
  const bulkEligibleDocs = useMemo(
    () => companyDocs.filter((d) => evaluateBulkApprovalEligibility(d).eligible),
    [companyDocs],
  );
  const eligibleSet = new Set(bulkEligibleDocs.map((d) => d.id));
  const activeBulkSelection = selectedBulkIds.filter((id) => eligibleSet.has(id));
  const journalValidation = selectedDoc
    ? validateJournalDraft(selectedDoc.journalLines, selectedDoc.currency)
    : validateJournalDraft([]);
  const reviewFlags = selectedDoc ? deriveDocumentReviewFlags(selectedDoc) : [];
  const singleCheck = selectedDoc
    ? evaluateSingleApprovalEligibility(selectedDoc, { acknowledgeRegulatory: ackRegulatory })
    : { eligible: false, requiresRegulatoryAck: false, blockingReasons: [] };
  const lockedEdit =
    selectedDoc?.status === 'approved' ||
    selectedDoc?.status === 'exported' ||
    selectedDoc?.status === 'rejected';

  const moveQueue = useCallback(
    (delta: number) => {
      if (companyDocs.length === 0) return;
      const nextIdx =
        ((currentIndex < 0 ? 0 : currentIndex) + delta + companyDocs.length) % companyDocs.length;
      const next = companyDocs[nextIdx];
      if (!next) return;
      setSelectedDocId(next.id);
      setActiveFieldKey(null);
      setAckRegulatory(false);
      setActionReason('');
      announce(`Belge: ${next.documentNo}`);
    },
    [companyDocs, currentIndex, announce],
  );

  useEffect(() => {
    if (!shortcutsEnabled) return;
    function onKey(e: KeyboardEvent) {
      if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || modalMode !== null) return;
      const t = e.target as HTMLElement | null;
      if (!t || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) || t.isContentEditable) return;
      const k = e.key.toLowerCase();
      if (k === 'j' || k === 'n') {
        e.preventDefault();
        moveQueue(1);
      } else if (k === 'k' || k === 'p') {
        e.preventDefault();
        moveQueue(-1);
      } else if (k === 'a' && singleCheck.eligible) {
        e.preventDefault();
        setActionReason('Belge doğrulandı.');
        setModalMode('approve');
      } else if (k === 'b' && bulkEligibleDocs.length > 0) {
        e.preventDefault();
        setSelectedBulkIds(bulkEligibleDocs.map((d) => d.id));
        setModalMode('bulk');
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shortcutsEnabled, modalMode, moveQueue, singleCheck.eligible, bulkEligibleDocs]);

  function updateFieldValue(docId: string, fieldKey: string, nextValue: string) {
    setHasUnsavedChanges(true);
    setDocuments((prev) =>
      prev.map((doc) =>
        doc.id !== docId
          ? doc
          : {
              ...doc,
              fields: doc.fields.map((f) =>
                f.key !== fieldKey
                  ? f
                  : {
                      ...f,
                      value: nextValue,
                      editedBy: nextValue !== f.originalValue ? activeCompany.role : undefined,
                      editedAt: nextValue !== f.originalValue ? '2026-12-20T18:30:00Z' : undefined,
                    },
              ),
            },
      ),
    );
  }

  function updateJournalLine(
    docId: string,
    lineId: string,
    patch: Partial<Pick<JournalDraftLine, 'accountCode' | 'debit' | 'credit'>>,
  ) {
    setHasUnsavedChanges(true);
    setDocuments((prev) =>
      prev.map((doc) => {
        if (doc.id !== docId) return doc;
        const lines = doc.journalLines.map((l) => (l.id === lineId ? { ...l, ...patch } : l));
        const bal = validateJournalDraft(lines, doc.currency);
        return {
          ...doc,
          journalLines: lines,
          status: doc.status === 'validation_pending' && bal.balanced ? 'draft_ready' : doc.status,
        };
      }),
    );
  }

  function addComment() {
    if (!selectedDoc || commentBody.trim().length < 2) return;
    const cmt: DraftComment = {
      id: `cmt-${selectedDoc.id}-${Date.now()}`,
      category: commentCat,
      author: activeCompany.role.toUpperCase(),
      timestamp: '2026-12-20T19:15:00Z',
      body: commentBody.trim(),
    };
    setDocuments((prev) =>
      prev.map((d) =>
        d.id === selectedDoc.id ? { ...d, comments: [...(d.comments ?? []), cmt] } : d,
      ),
    );
    setCommentBody('');
  }

  function runLifecycle(action: LifecycleAction | 'mark_exported', reason: string) {
    if (!selectedDoc) return;
    setDocuments((prev) =>
      prev.map((d) =>
        d.id === selectedDoc.id
          ? applyDraftLifecycleAction(d, action, {
              actor: activeCompany.role.toUpperCase(),
              reason,
              timestamp: '2026-12-20T19:25:00Z',
            })
          : d,
      ),
    );
    setModalMode(null);
    setActionReason('');
    setFeedback({
      tone: action === 'mark_exported' ? 'success' : 'warning',
      title: `İşlem Tamamlandı (${selectedDoc.documentNo})`,
      message: reason,
    });
  }

  function handleModalConfirm() {
    const actor = activeCompany.role.toUpperCase();
    const timestamp = '2026-12-20T19:20:00Z';
    if (modalMode === 'approve' && selectedDoc && singleCheck.eligible) {
      const reason = actionReason.trim() || 'Borç=alacak onaylandı.';
      setDocuments((prev) =>
        prev.map((d) =>
          d.id === selectedDoc.id
            ? applyDraftLifecycleAction(d, 'approve', { actor, reason, timestamp })
            : d,
        ),
      );
      setHasUnsavedChanges(false);
      setModalMode(null);
      setFeedback({
        tone: 'success',
        title: `Onaylandı (${selectedDoc.documentNo})`,
        message: reason,
      });
      return;
    }
    if (modalMode === 'bulk') {
      const ids = new Set(activeBulkSelection);
      setDocuments((prev) =>
        prev.map((d) =>
          ids.has(d.id) && evaluateBulkApprovalEligibility(d).eligible
            ? applyDraftLifecycleAction(d, 'bulk_approve', {
                actor,
                reason: 'Toplu onay',
                timestamp,
              })
            : d,
        ),
      );
      setSelectedBulkIds([]);
      setModalMode(null);
      setFeedback({
        tone: 'success',
        title: `${ids.size} Belge Onaylandı`,
        message: 'Kayıt kayıt audit yazıldı.',
      });
      return;
    }
    if (modalMode && modalMode !== 'approve') {
      const meta = LIFECYCLE_META[modalMode];
      runLifecycle(modalMode, actionReason.trim() || meta.defReason);
    }
  }

  const activeMeta =
    modalMode && modalMode in LIFECYCLE_META ? LIFECYCLE_META[modalMode as LifecycleAction] : null;

  return (
    <div className="stack-lg">
      <div className="page-header">
        <div className="page-header-copy">
          <h1>Yan Yana Belge İnceleme ve Onay Kuyruğu</h1>
          <p className="muted text-sm">
            <strong>{activeCompany.name}</strong> (VKN{' '}
            <span className="mono">{activeCompany.taxId}</span>) · Toplu onay ≥ %
            {Math.round(BULK_APPROVAL_CONFIDENCE_THRESHOLD * 100)}
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            aria-pressed={shortcutsEnabled}
            onClick={() => setShortcutsEnabled((v) => !v)}
          >
            Kısayollar: {shortcutsEnabled ? 'Açık' : 'Kapalı'}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={companyDocs.length < 2}
            onClick={() => moveQueue(1)}
          >
            Sonraki (<kbd className="kbd">N</kbd>)
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={bulkEligibleDocs.length === 0}
            onClick={() => {
              if (activeBulkSelection.length === 0)
                setSelectedBulkIds(bulkEligibleDocs.map((d) => d.id));
              setModalMode('bulk');
            }}
          >
            Toplu Onay ({bulkEligibleDocs.length})
          </button>
        </div>
      </div>

      {feedback ? (
        <ToastBanner
          tone={feedback.tone}
          title={feedback.title}
          message={feedback.message}
          onDismiss={() => setFeedback(null)}
        />
      ) : null}

      {!selectedDoc ? (
        <div className="card">
          <p className="muted">İnceleme bekleyen belge yok.</p>
        </div>
      ) : (
        <div className="review-layout">
          <aside aria-label="İnceleme kuyruğu" className="card stack-sm">
            <div className="card-header">
              <h2>Kuyruk ({companyDocs.length})</h2>
              <span className="text-xs muted">
                {currentIndex + 1}/{companyDocs.length}
              </span>
            </div>
            <ul className="queue-list">
              {companyDocs.map((doc) => {
                const isSel = doc.id === selectedDoc.id;
                const bulk = evaluateBulkApprovalEligibility(doc);
                const docFlags = deriveDocumentReviewFlags(doc);
                return (
                  <li key={doc.id} className="stack-sm">
                    <button
                      type="button"
                      className={isSel ? 'queue-item-btn queue-item-selected' : 'queue-item-btn'}
                      aria-current={isSel ? 'true' : undefined}
                      onClick={() => {
                        setSelectedDocId(doc.id);
                        setActiveFieldKey(null);
                        setAckRegulatory(false);
                      }}
                    >
                      <span className="mono text-sm">
                        <strong>{doc.documentNo}</strong>
                      </span>
                      <span className="text-xs">{doc.counterpartyName}</span>
                      <span className="row-wrap">
                        <DocumentStatusBadge status={doc.status} />
                        <ConfidenceBadge confidence={doc.overallConfidence} />
                        {docFlags.length > 0 ? (
                          <StatusBadge tone="warning" symbol="⚑" label={`${docFlags.length}`} />
                        ) : null}
                      </span>
                      <span className="mono text-xs muted">
                        {doc.totalAmount} {doc.currency} · v{doc.revisionNumber ?? 1}
                      </span>
                    </button>
                    {bulk.eligible ? (
                      <label className="checkbox-row text-xs">
                        <input
                          type="checkbox"
                          checked={activeBulkSelection.includes(doc.id)}
                          onChange={() =>
                            setSelectedBulkIds((p) =>
                              p.includes(doc.id) ? p.filter((x) => x !== doc.id) : [...p, doc.id],
                            )
                          }
                        />
                        <span>Toplu onay</span>
                      </label>
                    ) : (
                      <span className="text-xs muted">{bulk.reasons[0]}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          </aside>

          <SafeDocumentPreview
            document={selectedDoc}
            activeFieldKey={activeFieldKey}
            onSelectField={setActiveFieldKey}
          />

          <div className="stack-md">
            <section aria-labelledby="flags-h" className="card stack-sm">
              <div className="card-header">
                <h2 id="flags-h">Kapsam ve İnceleme Bayrakları</h2>
                <div className="row-wrap">
                  <StatusBadge
                    tone="neutral"
                    symbol="§"
                    label={RECORD_LABELS[resolveRecordDraftType(selectedDoc)]}
                  />
                  <StatusBadge
                    tone="info"
                    symbol="v"
                    label={`Rev v${selectedDoc.revisionNumber ?? 1} #${selectedDoc.version ?? 1}`}
                  />
                  <DocumentStatusBadge status={selectedDoc.status} />
                </div>
              </div>
              {reviewFlags.length === 0 ? (
                <div className="banner banner-success">
                  <span>
                    Açık uyarı yok; insan onayı sunucu tarafında zorunludur (Kural{' '}
                    {selectedDoc.ruleVersion}).
                  </span>
                </div>
              ) : (
                reviewFlags.map((flag) => (
                  <div
                    key={`${flag.code}-${flag.message}`}
                    className={
                      flag.severity === 'error' ? 'banner banner-danger' : 'banner banner-warning'
                    }
                  >
                    <div className="stack-sm">
                      <div className="row-wrap">
                        <StatusBadge
                          tone={flag.severity === 'error' ? 'danger' : 'warning'}
                          symbol={flag.blockingForApproval ? '⊘' : '!'}
                          label={flag.label}
                        />
                        {flag.fieldKey ? (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => setActiveFieldKey(flag.fieldKey ?? null)}
                          >
                            Alanı Göster
                          </button>
                        ) : null}
                      </div>
                      <span className="text-sm">
                        {flag.message} ({flag.remediation})
                      </span>
                    </div>
                  </div>
                ))
              )}
            </section>

            <section aria-labelledby="fields-h" className="card stack-md">
              <div className="card-header">
                <h2 id="fields-h">Çıkarılan Alanlar</h2>
                <span className="text-xs muted">Kaynak &amp; güven izlenebilirliği</span>
              </div>
              <div className="stack-sm">
                {selectedDoc.fields.map((field) => {
                  const isEdited = field.value !== field.originalValue;
                  const inputId = `field-${selectedDoc.id}-${field.key}`;
                  return (
                    <div
                      key={field.key}
                      className={`field-card ${activeFieldKey === field.key ? 'field-card-active' : ''} ${isEdited ? 'field-card-edited' : ''} ${field.confidence < 0.8 && !isEdited ? 'field-card-low' : ''}`}
                    >
                      <div className="card-header">
                        <label htmlFor={inputId} className="form-label">
                          {field.label}
                        </label>
                        <div className="row-wrap">
                          <StatusBadge
                            tone="neutral"
                            symbol="◎"
                            label={TIER_LABELS[field.sourceTier]}
                          />
                          <ConfidenceBadge confidence={field.confidence} />
                        </div>
                      </div>
                      <input
                        id={inputId}
                        type="text"
                        inputMode={field.key.includes('amount') ? 'decimal' : 'text'}
                        className="input input-compact mono"
                        value={field.value}
                        disabled={lockedEdit}
                        onFocus={() => setActiveFieldKey(field.key)}
                        onChange={(e) =>
                          updateFieldValue(selectedDoc.id, field.key, e.target.value)
                        }
                      />
                      <div className="row-wrap text-xs muted">
                        <span>{field.sourceRef}</span>
                        {isEdited && !lockedEdit ? (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() =>
                              updateFieldValue(selectedDoc.id, field.key, field.originalValue)
                            }
                          >
                            Orijinale Dön
                          </button>
                        ) : null}
                      </div>
                      {field.warning ? (
                        <p className="field-error" role="status">
                          {field.warning}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </section>

            <section aria-labelledby="journal-h" className="card stack-md">
              <div className="card-header">
                <h2 id="journal-h">Yevmiye Fişi Taslağı</h2>
                {journalValidation.balanced ? (
                  <StatusBadge tone="success" symbol="=" label="Borç = Alacak" />
                ) : (
                  <StatusBadge tone="danger" symbol="≠" label="Dengesiz" />
                )}
              </div>
              {selectedDoc.journalLines.length === 0 ? (
                <div className="banner banner-info">
                  <span>Bu belge için yevmiye satırı üretilmedi.</span>
                </div>
              ) : (
                <div
                  className="table-wrapper"
                  tabIndex={0}
                  role="region"
                  aria-labelledby="journal-h"
                >
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th scope="col">Hesap</th>
                        <th scope="col">Kaynak &amp; Kural</th>
                        <th scope="col" className="text-right">
                          Borç
                        </th>
                        <th scope="col" className="text-right">
                          Alacak
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedDoc.journalLines.map((line) => (
                        <tr key={line.id}>
                          <th scope="row">
                            <input
                              aria-label="Hesap kodu"
                              type="text"
                              className="input input-compact mono"
                              value={line.accountCode}
                              disabled={lockedEdit}
                              onChange={(e) =>
                                updateJournalLine(selectedDoc.id, line.id, {
                                  accountCode: e.target.value,
                                })
                              }
                            />
                          </th>
                          <td>
                            <div className="stack-sm">
                              <span className="text-sm">{line.accountName}</span>
                              <span className="text-xs muted">{line.provenance}</span>
                              {line.sourceFieldKey ? (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => setActiveFieldKey(line.sourceFieldKey ?? null)}
                                >
                                  Alan: {line.sourceFieldKey}
                                </button>
                              ) : null}
                            </div>
                          </td>
                          <td className="text-right">
                            <input
                              aria-label="Borç"
                              type="text"
                              inputMode="decimal"
                              className="input input-compact mono text-right"
                              value={line.debit}
                              disabled={lockedEdit}
                              onChange={(e) =>
                                updateJournalLine(selectedDoc.id, line.id, {
                                  debit: e.target.value,
                                })
                              }
                            />
                          </td>
                          <td className="text-right">
                            <input
                              aria-label="Alacak"
                              type="text"
                              inputMode="decimal"
                              className="input input-compact mono text-right"
                              value={line.credit}
                              disabled={lockedEdit}
                              onChange={(e) =>
                                updateJournalLine(selectedDoc.id, line.id, {
                                  credit: e.target.value,
                                })
                              }
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="card-subtle row-wrap text-sm">
                <span>
                  Borç:{' '}
                  <strong className="mono">
                    {journalValidation.totalDebit} {selectedDoc.currency}
                  </strong>
                </span>
                <span>
                  Alacak:{' '}
                  <strong className="mono">
                    {journalValidation.totalCredit} {selectedDoc.currency}
                  </strong>
                </span>
                <span>
                  Fark: <strong className="mono">{journalValidation.difference}</strong>
                </span>
              </div>

              {singleCheck.requiresRegulatoryAck && !lockedEdit ? (
                <label className="checkbox-row text-sm">
                  <input
                    type="checkbox"
                    checked={ackRegulatory}
                    onChange={(e) => setAckRegulatory(e.target.checked)}
                  />
                  <span>Mevzuat kararını (tevkifat/istisna/kur) inceledim ve onaylıyorum.</span>
                </label>
              ) : null}

              <div className="row-wrap">
                {selectedDoc.status === 'approved' ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        setActionReason('');
                        setModalMode('revoke_approval');
                      }}
                    >
                      Onayı Geri Al
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => runLifecycle('mark_exported', 'Export kapısı doğrulandı')}
                    >
                      Dışa Aktarmaya Gönder
                    </button>
                  </>
                ) : selectedDoc.status === 'exported' ? (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => {
                      setActionReason('');
                      setModalMode('open_exported_revision');
                    }}
                  >
                    Yeni Sürüm Aç (Uyarılı)
                  </button>
                ) : selectedDoc.status === 'rejected' ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => {
                      setActionReason('');
                      setModalMode('reopen');
                    }}
                  >
                    Yeniden İncelemeye Al
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!singleCheck.eligible}
                      onClick={() => {
                        setActionReason('Belge doğrulandı.');
                        setModalMode('approve');
                      }}
                    >
                      Onayla (<kbd className="kbd">A</kbd>)
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => {
                        setActionReason('');
                        setModalMode('reject');
                      }}
                    >
                      Reddet
                    </button>
                  </>
                )}
              </div>
              {singleCheck.blockingReasons[0] && !lockedEdit ? (
                <p className="text-xs muted">{singleCheck.blockingReasons[0]}</p>
              ) : null}
            </section>

            <section aria-labelledby="audit-h" className="card stack-sm">
              <div className="card-header">
                <h2 id="audit-h">Açıklamalar ve Audit Geçmişi</h2>
                <span className="text-xs muted">{(selectedDoc.auditTrail ?? []).length} kayıt</span>
              </div>
              <div className="row-wrap">
                <select
                  aria-label="Kategori"
                  className="input input-compact"
                  value={commentCat}
                  onChange={(e) => setCommentCat(e.target.value as DraftComment['category'])}
                >
                  <option value="review_note">İnceleme Notu</option>
                  <option value="correction_explanation">Düzeltme</option>
                  <option value="regulatory_note">Mevzuat</option>
                </select>
                <input
                  aria-label="Açıklama"
                  type="text"
                  className="input input-compact"
                  placeholder="Not ekleyin..."
                  value={commentBody}
                  onChange={(e) => setCommentBody(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={commentBody.trim().length < 2}
                  onClick={addComment}
                >
                  Ekle
                </button>
              </div>
              {(selectedDoc.comments ?? []).map((c) => (
                <p key={c.id} className="text-xs">
                  <strong>{c.author}</strong>: {c.body}
                </p>
              ))}
              {(selectedDoc.auditTrail ?? []).map((a) => (
                <p key={a.id} className="text-xs muted">
                  <strong>{AUDIT_LABELS[a.action]}</strong> · v{a.revisionNumber} (#{a.version}) ·{' '}
                  {a.actor} · {a.reason} ({a.beforeSummary ?? '-'} → {a.afterSummary})
                </p>
              ))}
            </section>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={modalMode !== null}
        title={
          modalMode === 'approve'
            ? 'Yevmiye Fişini Onayla'
            : modalMode === 'bulk'
              ? `Toplu Onay (${activeBulkSelection.length} Belge)`
              : (activeMeta?.title ?? 'Onay')
        }
        confirmLabel={
          modalMode === 'approve'
            ? 'Açık Onay Ver'
            : modalMode === 'bulk'
              ? `${activeBulkSelection.length} Belgeyi Onayla`
              : (activeMeta?.confirm ?? 'Onayla')
        }
        confirmTone={activeMeta?.tone ?? 'primary'}
        onConfirm={handleModalConfirm}
        onCancel={() => setModalMode(null)}
      >
        {modalMode === 'bulk' ? (
          <p>
            Yalnızca eşik üstü, uyarısız ve Borç=Alacak belgeler sunucu doğrulamasıyla kayıt kayıt
            onaylanır.
          </p>
        ) : (
          <>
            <p>
              {modalMode === 'approve' && selectedDoc
                ? `${selectedDoc.documentNo} · ${journalValidation.totalDebit} ${selectedDoc.currency}`
                : activeMeta?.desc}
            </p>
            <label htmlFor="modal-reason" className="form-label">
              Gerekçe
            </label>
            <input
              id="modal-reason"
              type="text"
              className="input input-compact"
              value={actionReason}
              onChange={(e) => setActionReason(e.target.value)}
            />
          </>
        )}
      </ConfirmDialog>
    </div>
  );
}
