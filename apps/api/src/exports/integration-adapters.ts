import type { IntegrationProviderCode } from '@ledgera/contracts';
import { CryptoService } from '../auth/crypto.service.js';
import type {
  ExportCanonicalJournal,
  ExternalDispatchItemOutcome,
  ExternalIntegrationAdapter,
  ExternalIntegrationDispatchResult,
  IntegrationCredentialRecord,
  IntegrationSecretPayload,
  SecretManagerPort,
  StoredSecretEnvelope,
} from './exports.types.js';

export class SecretScopeMismatchError extends Error {
  readonly code = 'SECRET_SCOPE_MISMATCH';
  constructor() {
    super('Şifreli entegrasyon kimliği aktif tenant/firma kapsamıyla eşleşmiyor.');
    this.name = 'SecretScopeMismatchError';
  }
}

export class ExternalIntegrationError extends Error {
  constructor(
    readonly code:
      | 'LIVE_API_CONTRACT_UNVERIFIED'
      | 'TOKEN_EXPIRED'
      | 'UPSTREAM_TIMEOUT'
      | 'UPSTREAM_REJECTED'
      | 'AUTH_FAILED',
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'ExternalIntegrationError';
  }
}

/**
 * Tenant + firma kapsamına bağlı AES-256-GCM Secret Manager adaptörü.
 * Plaintext gizli veri yalnızca ilgili tenant+company bağlamıyla açılabilir;
 * çapraz tenant çözme girişimi SecretScopeMismatchError ile reddedilir.
 */
export class EncryptedSecretManagerAdapter implements SecretManagerPort {
  constructor(private readonly crypto: CryptoService) {}

  sealSecret(
    tenantId: string,
    companyId: string,
    payload: IntegrationSecretPayload,
  ): StoredSecretEnvelope {
    const envelopeJson = JSON.stringify({
      scopeTenantId: tenantId,
      scopeCompanyId: companyId,
      payload,
    });
    const encrypted = this.crypto.encryptSecret(envelopeJson);
    const fingerprint = this.crypto.sha256Hex(
      `${tenantId}:${companyId}:${payload.clientSecret}:${payload.apiKey ?? ''}`,
    );
    return {
      ciphertext: encrypted.ciphertext,
      keyVersion: encrypted.keyVersion,
      fingerprint,
    };
  }

  unsealSecret(tenantId: string, companyId: string, ciphertext: string): IntegrationSecretPayload {
    const plaintext = this.crypto.decryptSecret(ciphertext);
    const parsed = JSON.parse(plaintext) as {
      scopeTenantId?: string;
      scopeCompanyId?: string;
      payload?: IntegrationSecretPayload;
    };
    if (
      parsed.scopeTenantId !== tenantId ||
      parsed.scopeCompanyId !== companyId ||
      !parsed.payload
    ) {
      throw new SecretScopeMismatchError();
    }
    return parsed.payload;
  }
}

/**
 * Zirve / Logo / Luca canlı API adaptörleri için fail-closed sözleşme koruyucusu.
 * Canlı API sözleşmesi ayrıca doğrulanmadan harici çağrı yapmaz.
 */
export class LockedExternalIntegrationAdapter implements ExternalIntegrationAdapter {
  readonly liveContractVerified = false;

  constructor(
    readonly providerCode: IntegrationProviderCode,
    readonly contractStatusNoteTr: string,
  ) {}

  async refreshAccessToken(): Promise<{ accessToken: string; expiresAt: string }> {
    throw new ExternalIntegrationError(
      'LIVE_API_CONTRACT_UNVERIFIED',
      this.contractStatusNoteTr,
      false,
    );
  }

  async sendJournals(): Promise<ExternalIntegrationDispatchResult> {
    throw new ExternalIntegrationError(
      'LIVE_API_CONTRACT_UNVERIFIED',
      this.contractStatusNoteTr,
      false,
    );
  }
}

export type SandboxScenarioMode =
  | 'SUCCESS_ALL'
  | 'PARTIAL_FAILURE'
  | 'TRANSIENT_TIMEOUT_THEN_SUCCESS'
  | 'PERSISTENT_TIMEOUT'
  | 'TOKEN_EXPIRED_ONCE_THEN_SUCCESS';

export interface SandboxMockAdapterOptions {
  readonly now?: () => Date;
  readonly defaultMode?: SandboxScenarioMode;
}

/**
 * Test ve sandbox doğrulaması için sahte harici muhasebe API adaptörü.
 * Kısmi başarısızlık, timeout + yeniden deneme, token süresi dolması + yenileme ve
 * hata kuyruğu senaryolarını deterministik olarak doğrular (gerçek ağ çağrısı yapmaz).
 */
export class SandboxMockIntegrationAdapter implements ExternalIntegrationAdapter {
  readonly providerCode: IntegrationProviderCode = 'SANDBOX_MOCK_API';
  readonly liveContractVerified = true;
  readonly contractStatusNoteTr =
    'Test ve sandbox dayanıklılık doğrulaması için deterministik sahte entegrasyon adaptörü.';

  private mode: SandboxScenarioMode;
  private readonly now: () => Date;
  private readonly attemptByKey = new Map<string, number>();
  private readonly expiredTokens = new Set<string>();
  private tokenCounter = 0;

  constructor(options: SandboxMockAdapterOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.mode = options.defaultMode ?? 'SUCCESS_ALL';
  }

  setScenarioMode(mode: SandboxScenarioMode): void {
    this.mode = mode;
    this.attemptByKey.clear();
  }

  markTokenExpired(token: string): void {
    this.expiredTokens.add(token);
  }

  async refreshAccessToken(params: {
    credential: IntegrationCredentialRecord;
    secret: IntegrationSecretPayload;
  }): Promise<{ accessToken: string; expiresAt: string }> {
    if (!params.secret.clientSecret || params.secret.clientSecret.length < 8) {
      throw new ExternalIntegrationError('AUTH_FAILED', 'Geçersiz clientSecret.', false);
    }
    this.tokenCounter += 1;
    const expiresAt = new Date(this.now().getTime() + 15 * 60 * 1000).toISOString();
    return {
      accessToken: `sandbox-token-${this.tokenCounter}`,
      expiresAt,
    };
  }

  async sendJournals(params: {
    credential: IntegrationCredentialRecord;
    accessToken: string;
    journals: readonly ExportCanonicalJournal[];
    idempotencyKey: string;
  }): Promise<ExternalIntegrationDispatchResult> {
    const attempt = (this.attemptByKey.get(params.idempotencyKey) ?? 0) + 1;
    this.attemptByKey.set(params.idempotencyKey, attempt);

    if (
      this.expiredTokens.has(params.accessToken) ||
      (this.mode === 'TOKEN_EXPIRED_ONCE_THEN_SUCCESS' && attempt === 1)
    ) {
      throw new ExternalIntegrationError(
        'TOKEN_EXPIRED',
        'Harici API erişim token süresi doldu (401).',
        true,
      );
    }

    if (this.mode === 'PERSISTENT_TIMEOUT') {
      throw new ExternalIntegrationError(
        'UPSTREAM_TIMEOUT',
        'Harici muhasebe API zaman aşımına uğradı (timeout).',
        true,
      );
    }

    if (this.mode === 'TRANSIENT_TIMEOUT_THEN_SUCCESS' && attempt === 1) {
      throw new ExternalIntegrationError(
        'UPSTREAM_TIMEOUT',
        'Geçici ağ zaman aşımı (yeniden denenebilir).',
        true,
      );
    }

    const itemResults: ExternalDispatchItemOutcome[] = params.journals.map((j, idx) => {
      if (this.mode === 'PARTIAL_FAILURE' && idx === params.journals.length - 1) {
        return {
          draftId: j.draftId,
          documentNumber: j.documentNumber,
          status: 'FAILED',
          externalRefId: null,
          errorCode: 'REMOTE_ACCOUNT_PERIOD_LOCKED',
          errorMessage: `Hedef sistemde ${j.fiscalPeriodYm} dönemi geçici olarak kilitli.`,
          retryable: true,
          attempts: attempt,
          totalDebit: j.totalDebit,
          totalCredit: j.totalCredit,
          currency: j.currency,
        };
      }
      return {
        draftId: j.draftId,
        documentNumber: j.documentNumber,
        status: 'SUCCEEDED',
        externalRefId: `EXT-${j.journalGroupNo}-${idx + 1}`,
        errorCode: null,
        errorMessage: null,
        retryable: false,
        attempts: attempt,
        totalDebit: j.totalDebit,
        totalCredit: j.totalCredit,
        currency: j.currency,
      };
    });

    return { itemResults, tokenRefreshed: false };
  }
}

export class ExternalIntegrationRegistry {
  private readonly adapters = new Map<IntegrationProviderCode, ExternalIntegrationAdapter>();

  constructor(sandboxAdapter?: SandboxMockIntegrationAdapter) {
    this.register(
      new LockedExternalIntegrationAdapter(
        'ZIRVE_API',
        'Zirve canlı API sözleşmesi henüz doğrulanmadığı için doğrudan gönderim kilitlidir (ADR-0015). Standart Excel/CSV dışa aktarımını kullanın.',
      ),
    );
    this.register(
      new LockedExternalIntegrationAdapter(
        'LOGO_API',
        'Logo canlı API sözleşmesi henüz doğrulanmadığı için doğrudan gönderim kilitlidir (ADR-0015). Standart Excel/CSV dışa aktarımını kullanın.',
      ),
    );
    this.register(
      new LockedExternalIntegrationAdapter(
        'LUCA_API',
        'Luca canlı API sözleşmesi henüz doğrulanmadığı için doğrudan gönderim kilitlidir (ADR-0015). Standart Excel/CSV dışa aktarımını kullanın.',
      ),
    );
    this.register(sandboxAdapter ?? new SandboxMockIntegrationAdapter());
  }

  register(adapter: ExternalIntegrationAdapter): void {
    this.adapters.set(adapter.providerCode, adapter);
  }

  get(code: IntegrationProviderCode): ExternalIntegrationAdapter | null {
    return this.adapters.get(code) ?? null;
  }

  listSummaries(): Array<{
    providerCode: IntegrationProviderCode;
    liveContractVerified: boolean;
    contractStatusNoteTr: string;
  }> {
    return [...this.adapters.values()].map((a) => ({
      providerCode: a.providerCode,
      liveContractVerified: a.liveContractVerified,
      contractStatusNoteTr: a.contractStatusNoteTr,
    }));
  }
}
