import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  patchDocumentFieldsSchema,
  resolveDuplicateInputSchema,
  runValidationInputSchema,
  type DocumentFieldState,
  type DocumentStatus,
  type DocumentValidationResult,
  type DuplicateCandidate,
  type OcrCandidate,
  type PatchDocumentFieldsInput,
  type ResolveDuplicateInput,
  type RunValidationInput,
} from '@ledgera/contracts';
import { AuditService } from '../audit/audit.service.js';
import type { RequestMeta } from '../auth/auth.service.js';
import {
  AUDIT_SERVICE_TOKEN,
  CRYPTO_SERVICE_TOKEN,
  IDENTITY_STORE_TOKEN,
  type AuthenticatedContext,
} from '../auth/auth.types.js';
import { CryptoService } from '../auth/crypto.service.js';
import type { IdentityStore } from '../auth/identity.store.js';
import type { DocumentStore } from '../documents/document.store.js';
import { DOCUMENT_STORE_TOKEN } from '../documents/document.types.js';
import type { ExtractionStore } from '../extraction/extraction.store.js';
import {
  EXTRACTION_STORE_TOKEN,
  type DocumentExtractionRecord,
} from '../extraction/extraction.types.js';
import { evaluateDeterministicValidation } from './reconciliation-engine.js';
import { listValidationRuleCatalog } from './rule-catalog.js';
import {
  VALIDATION_CONFIG_TOKEN,
  VALIDATION_STORE_TOKEN,
  type DocumentValidationIndexEntry,
  type DuplicateResolutionRecord,
  type ValidationRuntimeConfig,
  type ValidationStore,
} from './validation.types.js';

const INACTIVE_DOC_STATUSES: ReadonlySet<DocumentStatus> = new Set([
  'DELETED',
  'REJECTED',
  'QUARANTINED',
  'ARCHIVED',
  'DUPLICATE_SKIPPED',
]);

function normalizeSuggestion(
  fieldName: string,
  sourceValue: string | null,
): { suggestedValue: string | null; suggestionReasonCode: string | null } {
  if (!sourceValue) return { suggestedValue: null, suggestionReasonCode: null };
  const trimmed = sourceValue.trim();
  if (fieldName === 'currency') {
    const upper = trimmed.toUpperCase();
    if (upper !== sourceValue) {
      return { suggestedValue: upper, suggestionReasonCode: 'NORMALIZE_UPPERCASE_CURRENCY' };
    }
  }
  if (fieldName === 'iban' || fieldName === 'supplierIban') {
    const compact = trimmed.replace(/\s+/g, '').toUpperCase();
    if (compact !== sourceValue) {
      return { suggestedValue: compact, suggestionReasonCode: 'NORMALIZE_COMPACT_IBAN' };
    }
  }
  if (fieldName === 'documentNumber') {
    const upper = trimmed.toUpperCase();
    if (upper !== sourceValue) {
      return { suggestedValue: upper, suggestionReasonCode: 'NORMALIZE_UPPERCASE_DOC_NO' };
    }
  }
  if (trimmed !== sourceValue) {
    return { suggestedValue: trimmed, suggestionReasonCode: 'NORMALIZE_TRIM_WHITESPACE' };
  }
  return { suggestedValue: null, suggestionReasonCode: null };
}

function hasConflictingCandidates(candidates: readonly OcrCandidate[]): boolean {
  const normalizedValues = new Set(
    candidates
      .map((c) => (c.value === null ? null : c.value.trim()))
      .filter((v): v is string => v !== null && v.length > 0),
  );
  return normalizedValues.size > 1;
}

@Injectable()
export class ValidationService {
  constructor(
    @Inject(VALIDATION_STORE_TOKEN) private readonly validationStore: ValidationStore,
    @Inject(EXTRACTION_STORE_TOKEN) private readonly extractionStore: ExtractionStore,
    @Inject(DOCUMENT_STORE_TOKEN) private readonly docStore: DocumentStore,
    @Inject(IDENTITY_STORE_TOKEN) private readonly identityStore: IdentityStore,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
    @Inject(VALIDATION_CONFIG_TOKEN) private readonly config: ValidationRuntimeConfig,
  ) {}

  getRuleCatalog() {
    return listValidationRuleCatalog();
  }

  private async buildOrMergeFieldStates(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
    extraction: DocumentExtractionRecord,
    ocrConflicts?: Record<string, OcrCandidate[]>,
  ): Promise<Record<string, DocumentFieldState>> {
    const existing = await this.validationStore.getFieldStates(ctx.tenantId, companyId, documentId);
    const merged: Record<string, DocumentFieldState> = existing ? { ...existing } : {};

    // Çıkarım alanlarını kaynak katman olarak bağla (mevcut immutable sourceValue korunur)
    for (const [fieldName, extField] of Object.entries(extraction.fields)) {
      const incomingCandidates = ocrConflicts?.[fieldName] ?? [];
      const current = merged[fieldName];
      if (!current) {
        const { suggestedValue, suggestionReasonCode } = normalizeSuggestion(
          fieldName,
          extField.value,
        );
        merged[fieldName] = {
          fieldName,
          sourceValue: extField.value,
          sourceConfidence: extField.confidence,
          sourceExtractor: extField.extractor,
          sourceTier: extField.tier,
          sourceLocation: extField.source,
          ocrCandidates: incomingCandidates,
          hasOcrConflict: hasConflictingCandidates(incomingCandidates),
          suggestedValue,
          suggestionReasonCode,
          userCorrectedValue: null,
          correctedByUserId: null,
          correctedAt: null,
          correctionReason: null,
          conflictResolved: false,
          effectiveValue: suggestedValue ?? extField.value,
          validationStatus: 'VALID',
          ruleCodes: [],
        };
      } else if (incomingCandidates.length > 0) {
        merged[fieldName] = {
          ...current,
          ocrCandidates: incomingCandidates,
          hasOcrConflict: hasConflictingCandidates(incomingCandidates),
        };
      }
    }

    // Yalnızca ocrConflicts içinde gelen yeni alanlar varsa ekle
    if (ocrConflicts) {
      for (const [fieldName, candidates] of Object.entries(ocrConflicts)) {
        if (!merged[fieldName] && candidates.length > 0) {
          const primary = candidates[0]!;
          merged[fieldName] = {
            fieldName,
            sourceValue: primary.value,
            sourceConfidence: primary.confidence,
            sourceExtractor: primary.extractor,
            sourceTier: primary.tier,
            sourceLocation: { page: 1, bbox: null, xpath: null, rawTextRef: null },
            ocrCandidates: candidates,
            hasOcrConflict: hasConflictingCandidates(candidates),
            suggestedValue: null,
            suggestionReasonCode: null,
            userCorrectedValue: null,
            correctedByUserId: null,
            correctedAt: null,
            correctionReason: null,
            conflictResolved: false,
            effectiveValue: primary.value,
            validationStatus: 'VALID',
            ruleCodes: [],
          };
        }
      }
    }

    return merged;
  }

  private async detectDuplicatesInCompany(
    tenantId: string,
    companyId: string,
    currentEntry: DocumentValidationIndexEntry,
    resolutions: readonly DuplicateResolutionRecord[],
  ): Promise<DuplicateCandidate[]> {
    const companyEntries = await this.validationStore.listCompanyDuplicateIndex(
      tenantId,
      companyId,
    );
    const resolutionMap = new Map(resolutions.map((r) => [r.matchedDocumentId, r]));
    const candidates: DuplicateCandidate[] = [];

    for (const other of companyEntries) {
      if (other.documentId === currentEntry.documentId) {
        continue;
      }
      const otherDoc = await this.docStore.findDocumentByIdInTenant(
        tenantId,
        companyId,
        other.documentId,
      );
      if (!otherDoc || INACTIVE_DOC_STATUSES.has(otherDoc.status)) {
        continue;
      }

      const res = resolutionMap.get(other.documentId);
      const resolvedAsFalsePositive = res?.action === 'MARKED_FALSE_POSITIVE';
      const resolutionReason = res?.reason ?? null;

      // 1. Birebir dosya SHA-256 hash eşleşmesi
      if (currentEntry.contentHash && other.contentHash === currentEntry.contentHash) {
        candidates.push({
          matchedDocumentId: other.documentId,
          matchKind: 'EXACT_CONTENT_HASH',
          blocking: true,
          matchedFields: ['sha256'],
          resolvedAsFalsePositive,
          resolutionReason,
        });
        continue;
      }

      // Farklı belge kategorisi (örn. DESPATCH_ADVICE vs PURCHASE_INVOICE veya RETURN_INVOICE vs SALES_INVOICE)
      // yanlış pozitif mükerrer üretmemelidir.
      if (other.documentCategory !== currentEntry.documentCategory) {
        continue;
      }

      // 2. ETTN / UUID eşleşmesi
      if (
        currentEntry.ettn &&
        other.ettn &&
        currentEntry.ettn.toLowerCase() === other.ettn.toLowerCase()
      ) {
        candidates.push({
          matchedDocumentId: other.documentId,
          matchKind: 'EXACT_ETTN_UUID',
          blocking: true,
          matchedFields: ['ettn'],
          resolvedAsFalsePositive,
          resolutionReason,
        });
        continue;
      }

      // 3. İş anahtarı: Fatura No + Satıcı VKN + Belge Tarihi + Tutar + Para Birimi
      const sameSupplier =
        Boolean(currentEntry.supplierTaxNumber) &&
        currentEntry.supplierTaxNumber === other.supplierTaxNumber;
      const sameDate =
        Boolean(currentEntry.issueDate) && currentEntry.issueDate === other.issueDate;
      const sameAmount =
        Boolean(currentEntry.payableAmount) &&
        currentEntry.payableAmount === other.payableAmount &&
        currentEntry.currency === other.currency;
      const sameDocNo =
        Boolean(currentEntry.documentNumber) &&
        Boolean(other.documentNumber) &&
        currentEntry.documentNumber!.toUpperCase() === other.documentNumber!.toUpperCase();

      if (sameDocNo && sameSupplier && sameDate && sameAmount) {
        candidates.push({
          matchedDocumentId: other.documentId,
          matchKind: 'EXACT_BUSINESS_KEY',
          blocking: true,
          matchedFields: [
            'documentNumber',
            'supplierTaxNumber',
            'issueDate',
            'payableAmount',
            'currency',
          ],
          resolvedAsFalsePositive,
          resolutionReason,
        });
        continue;
      }

      // 4. Kısmi eşleşme (aynı satıcı + aynı tarih + aynı tutar, farklı belge no) -> uyarı, bloklamaz
      if (sameSupplier && sameDate && sameAmount && !sameDocNo) {
        candidates.push({
          matchedDocumentId: other.documentId,
          matchKind: 'POSSIBLE_DUPLICATE_PARTIAL',
          blocking: false,
          matchedFields: ['supplierTaxNumber', 'issueDate', 'payableAmount', 'currency'],
          resolvedAsFalsePositive,
          resolutionReason,
        });
      }
    }

    return candidates;
  }

  async validateDocument(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
    rawInput: unknown,
    meta: RequestMeta,
  ): Promise<{ documentStatus: DocumentStatus; validation: DocumentValidationResult }> {
    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }
    const company = await this.identityStore.findCompanyInTenant(ctx.tenantId, companyId);
    if (!company) {
      throw new NotFoundException({ code: 'COMPANY_NOT_FOUND', message: 'Firma bulunamadı.' });
    }

    if (doc.status === 'QUARANTINED' || doc.status === 'REJECTED' || doc.status === 'DELETED') {
      throw new ConflictException({
        code: 'DOCUMENT_NOT_ELIGIBLE_FOR_VALIDATION',
        message: `Belge mevcut durumunda (${doc.status}) doğrulanamaz.`,
      });
    }

    const parsed = runValidationInputSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_VALIDATION_REQUEST',
        message: 'Doğrulama isteği geçersiz parametreler içeriyor.',
        details: parsed.error.issues.map((i) => ({
          field: i.path.join('.'),
          reason: i.message,
        })),
      });
    }
    const input: RunValidationInput = parsed.data;

    const extraction = await this.extractionStore.findLatestExtraction(
      ctx.tenantId,
      companyId,
      documentId,
    );
    if (!extraction) {
      throw new ConflictException({
        code: 'EXTRACTION_REQUIRED_BEFORE_VALIDATION',
        message: 'Doğrulama öncesinde belge çıkarımı tamamlanmış olmalıdır.',
      });
    }

    const fieldStates = await this.buildOrMergeFieldStates(
      ctx,
      companyId,
      documentId,
      extraction,
      input.ocrConflicts,
    );

    const eff = (key: string): string | null => {
      const f = fieldStates[key];
      const v = f?.userCorrectedValue ?? f?.suggestedValue ?? f?.sourceValue ?? null;
      return v && v.trim().length > 0 ? v.trim() : null;
    };

    const currentIndexEntry: DocumentValidationIndexEntry = {
      tenantId: ctx.tenantId,
      companyId,
      documentId: doc.id,
      contentHash: doc.sha256,
      documentCategory: extraction.documentCategory,
      invoiceDirection: extraction.invoiceDirection,
      ettn: eff('ettn'),
      documentNumber: eff('documentNumber'),
      supplierTaxNumber: eff('supplierTaxNumber'),
      issueDate: eff('issueDate'),
      payableAmount: eff('payableAmount'),
      currency: (eff('currency') ?? 'TRY').toUpperCase(),
    };

    const resolutions = await this.validationStore.listDuplicateResolutions(
      ctx.tenantId,
      companyId,
      documentId,
    );
    const duplicates = await this.detectDuplicatesInCompany(
      ctx.tenantId,
      companyId,
      currentIndexEntry,
      resolutions,
    );

    const now = this.config.now();
    const todayIso = now.toISOString().slice(0, 10);
    const activeFiscalPeriodYm =
      input.activeFiscalPeriodYm ?? this.config.defaultActiveFiscalPeriodYm;

    const evaluated = evaluateDeterministicValidation({
      documentCategory: extraction.documentCategory,
      isUblXml: doc.documentType === 'UBL_TR_XML',
      referenceTodayIso: todayIso,
      activeFiscalPeriodYm,
      fieldStates,
      lines: input.lines,
      duplicates,
      exchangeRateSource: input.exchangeRateSource,
      exchangeRateDate: input.exchangeRateDate,
      smmmFxPolicyApproved: input.smmmFxPolicyApproved,
    });

    await this.validationStore.saveFieldStates(
      ctx.tenantId,
      companyId,
      documentId,
      evaluated.updatedFieldStates,
    );

    const validationResult: DocumentValidationResult = {
      validationRunId: randomUUID(),
      rulesetVersion: evaluated.rulesetVersion,
      documentId: doc.id,
      tenantId: ctx.tenantId,
      companyId,
      documentCategory: extraction.documentCategory,
      outcome: evaluated.outcome,
      eligibleForJournalEntry: evaluated.eligibleForJournalEntry,
      requiresHumanApproval: true,
      despatchMatchingScope: evaluated.despatchMatchingScope,
      errorCount: evaluated.errorCount,
      warningCount: evaluated.warningCount,
      findings: evaluated.findings,
      reconciliation: evaluated.reconciliation,
      duplicates,
      fieldStates: evaluated.updatedFieldStates,
      validatedAt: now.toISOString(),
    };

    await this.validationStore.saveValidationRun(validationResult);
    if (evaluated.outcome !== 'FAILED') {
      await this.validationStore.upsertDuplicateIndex(currentIndexEntry);
    }

    const nextDocStatus: DocumentStatus =
      evaluated.outcome === 'FAILED'
        ? 'VALIDATION_FAILED'
        : evaluated.outcome === 'CLASSIFIED_NO_ENTRY'
          ? 'CLASSIFIED_NO_ENTRY'
          : evaluated.outcome === 'NEEDS_REVIEW'
            ? 'NEEDS_HUMAN_REVIEW'
            : 'VALIDATED_READY';

    await this.docStore.updateDocumentInTenant(ctx.tenantId, companyId, doc.id, {
      status: nextDocStatus,
      updatedAt: now,
    });

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'document.validation.executed',
      resourceType: 'document',
      resourceId: doc.id,
      outcome: evaluated.outcome === 'FAILED' ? 'error' : 'success',
      reasonCode: evaluated.findings[0]?.code,
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        validationRunId: validationResult.validationRunId,
        rulesetVersion: validationResult.rulesetVersion,
        validationOutcome: evaluated.outcome,
        eligibleForJournalEntry: evaluated.eligibleForJournalEntry,
        errorCount: evaluated.errorCount,
        warningCount: evaluated.warningCount,
        duplicateCount: duplicates.length,
        documentStatus: nextDocStatus,
      },
    });

    return {
      documentStatus: nextDocStatus,
      validation: validationResult,
    };
  }

  async getDocumentValidation(ctx: AuthenticatedContext, companyId: string, documentId: string) {
    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }
    const latest = await this.validationStore.findLatestValidationRun(
      ctx.tenantId,
      companyId,
      documentId,
    );
    const fieldStates =
      (await this.validationStore.getFieldStates(ctx.tenantId, companyId, documentId)) ?? {};
    const resolutions = await this.validationStore.listDuplicateResolutions(
      ctx.tenantId,
      companyId,
      documentId,
    );

    return {
      documentId: doc.id,
      documentStatus: doc.status,
      latestValidation: latest,
      fieldStates,
      duplicateResolutions: resolutions,
    };
  }

  async patchDocumentFields(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
    rawInput: unknown,
    meta: RequestMeta,
  ) {
    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }
    const extraction = await this.extractionStore.findLatestExtraction(
      ctx.tenantId,
      companyId,
      documentId,
    );
    if (!extraction) {
      throw new ConflictException({
        code: 'EXTRACTION_REQUIRED_BEFORE_CORRECTION',
        message: 'Alan düzeltmesi için önce belge çıkarımı tamamlanmalıdır.',
      });
    }

    const parsed = patchDocumentFieldsSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_FIELD_CORRECTION_INPUT',
        message: 'Alan düzeltme isteği geçersiz.',
        details: parsed.error.issues.map((i) => ({
          field: i.path.join('.'),
          reason: i.message,
        })),
      });
    }
    const input: PatchDocumentFieldsInput = parsed.data;
    const states = await this.buildOrMergeFieldStates(ctx, companyId, documentId, extraction);
    const now = this.config.now();
    const nowIso = now.toISOString();

    for (const item of input.corrections) {
      const existing = states[item.fieldName];
      const cleanedVal = item.value === null ? null : item.value.trim();
      if (existing) {
        // Kaynak değer (sourceValue) kesinlikle korunur (immutable); yalnızca kullanıcı düzeltmesi güncellenir
        states[item.fieldName] = {
          ...existing,
          userCorrectedValue: cleanedVal,
          correctedByUserId: ctx.userId,
          correctedAt: nowIso,
          correctionReason: item.reason,
          conflictResolved:
            item.resolveOcrConflict === true || existing.hasOcrConflict
              ? true
              : existing.conflictResolved,
          effectiveValue: cleanedVal ?? existing.suggestedValue ?? existing.sourceValue,
        };
      } else {
        states[item.fieldName] = {
          fieldName: item.fieldName,
          sourceValue: null,
          sourceConfidence: '0.0000',
          sourceExtractor: 'manual_entry',
          sourceTier: 0,
          sourceLocation: { page: null, bbox: null, xpath: null, rawTextRef: null },
          ocrCandidates: [],
          hasOcrConflict: false,
          suggestedValue: null,
          suggestionReasonCode: null,
          userCorrectedValue: cleanedVal,
          correctedByUserId: ctx.userId,
          correctedAt: nowIso,
          correctionReason: item.reason,
          conflictResolved: true,
          effectiveValue: cleanedVal,
          validationStatus: 'VALID',
          ruleCodes: [],
        };
      }
    }

    await this.validationStore.saveFieldStates(ctx.tenantId, companyId, documentId, states);

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'document.fields.corrected',
      resourceType: 'document',
      resourceId: doc.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        correctedFields: input.corrections.map((c) => c.fieldName),
        correctionCount: input.corrections.length,
      },
    });

    // Düzeltme sonrası otomatik deterministik yeniden doğrulama
    return this.validateDocument(
      ctx,
      companyId,
      documentId,
      {
        lines: input.lines,
        activeFiscalPeriodYm: input.activeFiscalPeriodYm,
      },
      meta,
    );
  }

  async resolveDuplicateDecision(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
    rawInput: unknown,
    meta: RequestMeta,
  ) {
    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }
    const parsed = resolveDuplicateInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_DUPLICATE_RESOLUTION_INPUT',
        message: 'Mükerrer çözüm kararı geçersiz.',
        details: parsed.error.issues.map((i) => ({
          field: i.path.join('.'),
          reason: i.message,
        })),
      });
    }
    const input: ResolveDuplicateInput = parsed.data;
    const matchedDoc = await this.docStore.findDocumentByIdInTenant(
      ctx.tenantId,
      companyId,
      input.matchedDocumentId,
    );
    if (!matchedDoc) {
      throw new NotFoundException({
        code: 'MATCHED_DOCUMENT_NOT_FOUND',
        message: 'Eşleşen belge bu firmada bulunamadı.',
      });
    }

    const now = this.config.now();
    const decision: DuplicateResolutionRecord = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      documentId: doc.id,
      matchedDocumentId: input.matchedDocumentId,
      action: input.action,
      reason: input.reason,
      decidedByUserId: ctx.userId,
      correlationId: meta.correlationId,
      createdAt: now,
    };
    await this.validationStore.saveDuplicateResolution(decision);

    if (input.action === 'CONFIRMED_DUPLICATE') {
      await this.docStore.updateDocumentInTenant(ctx.tenantId, companyId, doc.id, {
        status: 'DUPLICATE_SKIPPED',
        updatedAt: now,
      });
    }

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'document.duplicate.resolved',
      resourceType: 'document',
      resourceId: doc.id,
      outcome: 'success',
      reasonCode: input.action,
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        matchedDocumentId: input.matchedDocumentId,
        action: input.action,
      },
    });

    if (input.action === 'MARKED_FALSE_POSITIVE') {
      const revalidated = await this.validateDocument(ctx, companyId, documentId, {}, meta);
      return {
        decision,
        ...revalidated,
      };
    }

    return {
      decision,
      documentStatus: 'DUPLICATE_SKIPPED' as DocumentStatus,
    };
  }

  /**
   * FAZ-09 / FAZ-10 fiş üretimi ve onay kapısı:
   * Mutabakatı geçmeyen belgeler ve irsaliyeler kesinlikle fiş üretimine alınamaz.
   */
  async assertEligibleForJournalEntry(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
  ): Promise<DocumentValidationResult> {
    const latest = await this.validationStore.findLatestValidationRun(
      ctx.tenantId,
      companyId,
      documentId,
    );
    if (!latest) {
      throw new ConflictException({
        code: 'VALIDATION_REQUIRED_BEFORE_JOURNAL',
        message: 'Finansal doğrulama ve mutabakat tamamlanmadan fiş taslağı üretilemez.',
      });
    }
    if (latest.documentCategory === 'DESPATCH_ADVICE') {
      throw new ConflictException({
        code: 'DESPATCH_NO_STANDALONE_JOURNAL_ENTRY',
        message:
          'İrsaliye belgeleri tek başına yevmiye fişi üretemez (ADR-0001). Fatura eşleştirmesi v2 kapsamındadır.',
      });
    }
    if (!latest.eligibleForJournalEntry || latest.outcome !== 'PASSED') {
      throw new ConflictException({
        code: 'VALIDATION_NOT_PASSED',
        message: `Belge mutabakatı geçemedi (${latest.outcome}); bloklayıcı hatalar veya bekleyen inceleme uyarıları çözülmeden fiş kesinleştirilemez.`,
      });
    }
    return latest;
  }
}
