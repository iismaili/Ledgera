import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { CSRF_HEADER_NAME } from '@ledgera/contracts';
import { StructuredLogger } from '@ledgera/logger';
import { createApiApp } from '../../dist/app.factory.js';
import type { AuthRuntimeConfig } from '../../dist/auth/auth.types.js';
import { CryptoService } from '../../dist/auth/crypto.service.js';
import { InMemoryIdentityStore } from '../../dist/auth/identity.store.js';
import { RateLimitService } from '../../dist/auth/rate-limit.service.js';
import { InMemoryDocumentStore } from '../../dist/documents/document.store.js';
import { DeterministicSignatureScannerAdapter } from '../../dist/documents/security/malware-scanner.port.js';
import { InMemoryObjectStorageAdapter } from '../../dist/documents/storage/object-storage.port.js';
import type { ExportsRuntimeConfig } from '../../dist/exports/exports.types.js';
import type { OperationsRuntimeConfig } from '../../dist/operations/operations.types.js';
import { SandboxMockIntegrationAdapter } from '../../dist/exports/integration-adapters.js';
import { InMemoryQueueAdapter } from '../../dist/queue/in-memory-queue.adapter.js';
import {
  RESILIENCE_SERVICE_TOKEN,
  type ResilienceConfig,
  type ResilienceService,
} from '../../dist/common/resilience.service.js';
import {
  TENANT_CACHE_SERVICE_TOKEN,
  type TenantCacheService,
} from '../../dist/common/tenant-cache.service.js';

export const SYNTHETIC_IDS = {
  tenantA: '11111111-1111-4111-8111-111111111111',
  tenantB: '22222222-2222-4222-8222-222222222222',
  companyA1: '33333333-3333-4333-8333-333333333331',
  companyA2: '33333333-3333-4333-8333-333333333332',
  companyB1: '44444444-4444-4444-8444-444444444441',
  adminA: '55555555-5555-4555-8555-555555555551',
  approverA: '55555555-5555-4555-8555-555555555552',
  accountantA: '55555555-5555-4555-8555-555555555553',
  uploaderA: '55555555-5555-4555-8555-555555555554',
  viewerA: '55555555-5555-4555-8555-555555555555',
  adminB: '66666666-6666-4666-8666-666666666661',
  fileA1: '77777777-7777-4777-8777-777777777771',
  fileA1Quarantined: '77777777-7777-4777-8777-777777777772',
  fileB1: '88888888-8888-4888-8888-888888888881',
} as const;

export const SYNTHETIC_PASS = 'SyntheticTestPass!2026#Safe';
export const ALLOWED_ORIGIN = 'https://app.ledgera.example';

export interface Harness {
  app: INestApplication;
  store: InMemoryIdentityStore;
  documentStore: InMemoryDocumentStore;
  objectStorage: InMemoryObjectStorageAdapter;
  malwareScanner: DeterministicSignatureScannerAdapter;
  queue: InMemoryQueueAdapter;
  sandboxIntegrationAdapter: SandboxMockIntegrationAdapter;
  crypto: CryptoService;
  rateLimit: RateLimitService;
  tenantCache: TenantCacheService;
  resilience: ResilienceService;
  logs: string[];
  nowMs: number;
  advanceSeconds: (sec: number) => void;
  loginAs: (
    email: string,
    password?: string,
  ) => Promise<{ cookie: string; csrfToken: string; body: Record<string, unknown> }>;
  stepUpWithPassword: (
    session: { cookie: string; csrfToken: string },
    password?: string,
  ) => Promise<{ cookie: string; csrfToken: string }>;
}

export async function createAuthTestHarness(options?: {
  secureCookies?: boolean;
  enforceMfaForPrivilegedRoles?: boolean;
  enableHsts?: boolean;
  authConfig?: Partial<AuthRuntimeConfig>;
  exportsConfig?: Partial<ExportsRuntimeConfig>;
  resilienceConfig?: Partial<ResilienceConfig>;
  operationsConfig?: Partial<OperationsRuntimeConfig>;
}): Promise<Harness> {
  let currentNowMs = Date.parse('2026-12-20T12:00:00.000Z');
  const nowDate = () => new Date(currentNowMs);
  const store = new InMemoryIdentityStore();
  const documentStore = new InMemoryDocumentStore();
  const objectStorage = new InMemoryObjectStorageAdapter({ now: nowDate });
  const malwareScanner = new DeterministicSignatureScannerAdapter();
  const queue = new InMemoryQueueAdapter();
  const sandboxIntegrationAdapter = new SandboxMockIntegrationAdapter({ now: nowDate });
  const crypto = new CryptoService({
    encryptionSecret: 'synthetic-test-aead-encryption-secret-32-chars-min',
  });
  const rateLimit = new RateLimitService(() => currentNowMs);
  const logs: string[] = [];
  const logger = new StructuredLogger({
    service: 'ledgera-api-test',
    level: 'debug',
    sink: (line) => logs.push(line),
  });

  const passwordHash = await crypto.hash(SYNTHETIC_PASS);
  const createdAt = nowDate();

  // Tenant A (Sentetik Ofis A) ve Tenant B (Sentetik Ofis B)
  await store.createTenant({
    id: SYNTHETIC_IDS.tenantA,
    slug: 'ofis-a-test',
    name: 'Sentetik SMMM Ofisi A',
    status: 'ACTIVE',
    dataResidencyRegion: 'tr-istanbul',
    planCode: 'mvp0_xml_only',
    monthlyAiDocQuota: 0,
    dailyAiHardBudgetUsd: '0.00',
    externalAiEnabled: false,
    createdAt,
    updatedAt: createdAt,
  });

  await store.createTenant({
    id: SYNTHETIC_IDS.tenantB,
    slug: 'ofis-b-test',
    name: 'Sentetik SMMM Ofisi B',
    status: 'ACTIVE',
    dataResidencyRegion: 'tr-istanbul',
    planCode: 'mvp1_starter',
    monthlyAiDocQuota: 100,
    dailyAiHardBudgetUsd: '10.00',
    externalAiEnabled: true,
    createdAt,
    updatedAt: createdAt,
  });

  // Firmalar
  await store.createCompany({
    id: SYNTHETIC_IDS.companyA1,
    tenantId: SYNTHETIC_IDS.tenantA,
    code: 'A-001',
    legalName: 'Sentetik Alfa Ticaret Ltd. Şti.',
    taxNumber: '1111111111',
    defaultCurrency: 'TRY',
    approvalThreshold: '50000.00',
    monthlyAiDocQuotaOverride: null,
    externalAiEnabledOverride: null,
    legalHold: false,
    retentionUntil: null,
    processingRestricted: false,
    status: 'ACTIVE',
    createdAt,
    updatedAt: createdAt,
  });

  await store.createCompany({
    id: SYNTHETIC_IDS.companyA2,
    tenantId: SYNTHETIC_IDS.tenantA,
    code: 'A-002',
    legalName: 'Sentetik Beta Tekstil A.Ş.',
    taxNumber: '2222222222',
    defaultCurrency: 'TRY',
    approvalThreshold: '25000.00',
    monthlyAiDocQuotaOverride: null,
    externalAiEnabledOverride: null,
    legalHold: true,
    retentionUntil: new Date('2031-12-31T00:00:00.000Z'),
    processingRestricted: false,
    status: 'ACTIVE',
    createdAt,
    updatedAt: createdAt,
  });

  await store.createCompany({
    id: SYNTHETIC_IDS.companyB1,
    tenantId: SYNTHETIC_IDS.tenantB,
    code: 'B-001',
    legalName: 'Sentetik Rakip Ofis Firması Ltd. Şti.',
    taxNumber: '3333333333',
    defaultCurrency: 'TRY',
    approvalThreshold: '10000.00',
    monthlyAiDocQuotaOverride: null,
    externalAiEnabledOverride: null,
    legalHold: false,
    retentionUntil: null,
    processingRestricted: false,
    status: 'ACTIVE',
    createdAt,
    updatedAt: createdAt,
  });

  // Kullanıcılar
  const usersToSeed = [
    { id: SYNTHETIC_IDS.adminA, email: 'admin.a@example.invalid', name: 'Ofis A Yönetici' },
    { id: SYNTHETIC_IDS.approverA, email: 'approver.a@example.invalid', name: 'Ofis A SMMM' },
    { id: SYNTHETIC_IDS.accountantA, email: 'accountant.a@example.invalid', name: 'Ofis A Uzman' },
    { id: SYNTHETIC_IDS.uploaderA, email: 'uploader.a@example.invalid', name: 'Ofis A Yükleyici' },
    { id: SYNTHETIC_IDS.viewerA, email: 'viewer.a@example.invalid', name: 'Ofis A İzleyici' },
    { id: SYNTHETIC_IDS.adminB, email: 'admin.b@example.invalid', name: 'Ofis B Yönetici' },
  ];

  for (const u of usersToSeed) {
    await store.createUser({
      id: u.id,
      email: u.email,
      fullName: u.name,
      passwordHash,
      status: 'ACTIVE',
      mfaEnabled: false,
      mfaSecretEncrypted: null,
      mfaKeyVersion: 1,
      mfaRecoveryCodeHashes: [],
      processingRestricted: false,
      failedLoginCount: 0,
      lockedUntil: null,
      anonymizedAt: null,
      createdAt,
      updatedAt: createdAt,
    });
  }

  // Tenant üyelikleri
  await store.upsertTenantMembership({
    id: '90000000-0000-4000-8000-000000000001',
    tenantId: SYNTHETIC_IDS.tenantA,
    userId: SYNTHETIC_IDS.adminA,
    role: 'TENANT_ADMIN',
    status: 'ACTIVE',
    createdAt,
    updatedAt: createdAt,
  });
  for (const memberId of [
    SYNTHETIC_IDS.approverA,
    SYNTHETIC_IDS.accountantA,
    SYNTHETIC_IDS.uploaderA,
    SYNTHETIC_IDS.viewerA,
  ]) {
    await store.upsertTenantMembership({
      id: `90000000-0000-4000-8000-0000000000${memberId.slice(-2)}`,
      tenantId: SYNTHETIC_IDS.tenantA,
      userId: memberId,
      role: 'MEMBER',
      status: 'ACTIVE',
      createdAt,
      updatedAt: createdAt,
    });
  }
  await store.upsertTenantMembership({
    id: '90000000-0000-4000-8000-000000000099',
    tenantId: SYNTHETIC_IDS.tenantB,
    userId: SYNTHETIC_IDS.adminB,
    role: 'TENANT_ADMIN',
    status: 'ACTIVE',
    createdAt,
    updatedAt: createdAt,
  });

  // Firma üyelikleri (Dikkat: adminA'nın companyA1 üzerinde firma rolü YOK -> minimum yetki testi!)
  await store.upsertCompanyMembership({
    id: '91000000-0000-4000-8000-000000000001',
    tenantId: SYNTHETIC_IDS.tenantA,
    companyId: SYNTHETIC_IDS.companyA1,
    userId: SYNTHETIC_IDS.approverA,
    role: 'APPROVER',
    maxApprovalAmount: null,
    canExportApproved: true,
    status: 'ACTIVE',
    createdAt,
    updatedAt: createdAt,
  });
  await store.upsertCompanyMembership({
    id: '91000000-0000-4000-8000-000000000002',
    tenantId: SYNTHETIC_IDS.tenantA,
    companyId: SYNTHETIC_IDS.companyA1,
    userId: SYNTHETIC_IDS.accountantA,
    role: 'ACCOUNTANT',
    maxApprovalAmount: '10000.00',
    canExportApproved: false,
    status: 'ACTIVE',
    createdAt,
    updatedAt: createdAt,
  });
  await store.upsertCompanyMembership({
    id: '91000000-0000-4000-8000-000000000003',
    tenantId: SYNTHETIC_IDS.tenantA,
    companyId: SYNTHETIC_IDS.companyA1,
    userId: SYNTHETIC_IDS.uploaderA,
    role: 'UPLOADER',
    maxApprovalAmount: null,
    canExportApproved: false,
    status: 'ACTIVE',
    createdAt,
    updatedAt: createdAt,
  });
  await store.upsertCompanyMembership({
    id: '91000000-0000-4000-8000-000000000004',
    tenantId: SYNTHETIC_IDS.tenantA,
    companyId: SYNTHETIC_IDS.companyA1,
    userId: SYNTHETIC_IDS.viewerA,
    role: 'VIEWER',
    maxApprovalAmount: null,
    canExportApproved: false,
    status: 'ACTIVE',
    createdAt,
    updatedAt: createdAt,
  });
  // Tenant B admini kendi firmasında approver
  await store.upsertCompanyMembership({
    id: '91000000-0000-4000-8000-000000000099',
    tenantId: SYNTHETIC_IDS.tenantB,
    companyId: SYNTHETIC_IDS.companyB1,
    userId: SYNTHETIC_IDS.adminB,
    role: 'APPROVER',
    maxApprovalAmount: null,
    canExportApproved: true,
    status: 'ACTIVE',
    createdAt,
    updatedAt: createdAt,
  });

  // Dosya metadata kayıtları
  await store.createCompanyFile({
    id: SYNTHETIC_IDS.fileA1,
    tenantId: SYNTHETIC_IDS.tenantA,
    companyId: SYNTHETIC_IDS.companyA1,
    uploadedByUserId: SYNTHETIC_IDS.uploaderA,
    storageBucket: 'ledgera-documents',
    storageObjectKey: `tenants/${SYNTHETIC_IDS.tenantA}/companies/${SYNTHETIC_IDS.companyA1}/${SYNTHETIC_IDS.fileA1}/synthetic-1.xml`,
    safeFileName: 'fatura-a1.xml',
    mimeType: 'application/xml',
    sizeBytes: 2048,
    sha256: 'a'.repeat(64),
    quarantined: false,
    legalHold: false,
    deletedAt: null,
    createdAt,
  });
  await store.createCompanyFile({
    id: SYNTHETIC_IDS.fileA1Quarantined,
    tenantId: SYNTHETIC_IDS.tenantA,
    companyId: SYNTHETIC_IDS.companyA1,
    uploadedByUserId: SYNTHETIC_IDS.uploaderA,
    storageBucket: 'ledgera-quarantine',
    storageObjectKey: `tenants/${SYNTHETIC_IDS.tenantA}/companies/${SYNTHETIC_IDS.companyA1}/${SYNTHETIC_IDS.fileA1Quarantined}/suspicious.pdf`,
    safeFileName: 'suspicious.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 4096,
    sha256: 'b'.repeat(64),
    quarantined: true,
    legalHold: false,
    deletedAt: null,
    createdAt,
  });
  await store.createCompanyFile({
    id: SYNTHETIC_IDS.fileB1,
    tenantId: SYNTHETIC_IDS.tenantB,
    companyId: SYNTHETIC_IDS.companyB1,
    uploadedByUserId: SYNTHETIC_IDS.adminB,
    storageBucket: 'ledgera-documents',
    storageObjectKey: `tenants/${SYNTHETIC_IDS.tenantB}/companies/${SYNTHETIC_IDS.companyB1}/${SYNTHETIC_IDS.fileB1}/synthetic-b1.xml`,
    safeFileName: 'fatura-b1.xml',
    mimeType: 'application/xml',
    sizeBytes: 1024,
    sha256: 'c'.repeat(64),
    quarantined: false,
    legalHold: false,
    deletedAt: null,
    createdAt,
  });

  const app = await createApiApp({
    corsAllowedOrigins: [ALLOWED_ORIGIN],
    logger,
    enableHsts: options?.enableHsts ?? false,
    identityStore: store,
    documentStore,
    objectStorage,
    malwareScanner,
    queueAdapter: queue,
    sandboxIntegrationAdapter,
    exportsConfig: options?.exportsConfig,
    resilienceConfig: options?.resilienceConfig,
    operationsConfig: options?.operationsConfig,
    tenantCacheOptions: { nowFn: () => currentNowMs },
    cryptoService: crypto,
    rateLimitService: rateLimit,
    authConfig: {
      secureCookies: options?.secureCookies ?? false,
      enforceMfaForPrivilegedRoles: options?.enforceMfaForPrivilegedRoles ?? false,
      exposeInviteTokenInResponse: true,
      now: nowDate,
      ...options?.authConfig,
    },
  });
  await app.init();
  const tenantCache = app.get<TenantCacheService>(TENANT_CACHE_SERVICE_TOKEN);
  const resilience = app.get<ResilienceService>(RESILIENCE_SERVICE_TOKEN);

  const extractSessionCookie = (setCookieHeader: string[] | string | undefined): string => {
    const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
    if (!raw) {
      throw new Error('Set-Cookie başlığı bulunamadı.');
    }
    return raw.split(';')[0] ?? '';
  };

  return {
    app,
    store,
    documentStore,
    objectStorage,
    malwareScanner,
    queue,
    sandboxIntegrationAdapter,
    crypto,
    rateLimit,
    tenantCache,
    resilience,
    logs,
    get nowMs() {
      return currentNowMs;
    },
    advanceSeconds: (sec: number) => {
      currentNowMs += sec * 1000;
    },
    loginAs: async (email: string, password = SYNTHETIC_PASS) => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('Origin', ALLOWED_ORIGIN)
        .send({ email, password })
        .expect(200);
      return {
        cookie: extractSessionCookie(res.headers['set-cookie']),
        csrfToken: String(res.body.csrfToken),
        body: res.body as Record<string, unknown>,
      };
    },
    stepUpWithPassword: async (
      session: { cookie: string; csrfToken: string },
      password = SYNTHETIC_PASS,
    ) => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/step-up')
        .set('Origin', ALLOWED_ORIGIN)
        .set('Cookie', session.cookie)
        .set(CSRF_HEADER_NAME, session.csrfToken)
        .send({ password })
        .expect(200);
      return {
        cookie: extractSessionCookie(res.headers['set-cookie']),
        csrfToken: String(res.body.csrfToken),
      };
    },
  };
}
