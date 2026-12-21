import { createHmac, createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { DOCUMENT_UPLOAD_LIMITS } from '@ledgera/contracts';

export const OBJECT_STORAGE_PORT_TOKEN = Symbol('OBJECT_STORAGE_PORT');

export interface PresignedUploadInstruction {
  readonly url: string;
  readonly method: 'PUT';
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: string;
  readonly expiresInSeconds: number;
  readonly uploadToken: string;
}

export interface PresignedDownloadInstruction {
  readonly url: string;
  readonly method: 'GET';
  readonly expiresAt: string;
  readonly expiresInSeconds: number;
  readonly downloadToken: string;
}

export interface StoredObjectMetadata {
  readonly bucket: string;
  readonly objectKey: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly versionId: string;
  readonly serverSideEncryption: 'AES256' | 'aws:kms';
  readonly createdAt: Date;
}

export interface UploadedPartReceipt {
  readonly partNumber: number;
  readonly etag: string;
  readonly sizeBytes: number;
}

export interface BackupSnapshotRecord {
  readonly snapshotId: string;
  readonly bucket: string;
  readonly objectKey: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly versionId: string;
  readonly capturedAt: Date;
}

export interface ObjectStoragePort {
  createPresignedPutUrl(params: {
    bucket: string;
    objectKey: string;
    contentType: string;
    contentLength: number;
    sha256Hex: string;
    expiresInSeconds?: number;
  }): Promise<PresignedUploadInstruction>;

  initiateMultipartUpload(params: {
    bucket: string;
    objectKey: string;
    contentType: string;
  }): Promise<{ uploadId: string }>;

  createPresignedUploadPartUrl(params: {
    bucket: string;
    objectKey: string;
    uploadId: string;
    partNumber: number;
    contentLength: number;
    expiresInSeconds?: number;
  }): Promise<PresignedUploadInstruction>;

  completeMultipartUpload(params: {
    bucket: string;
    objectKey: string;
    uploadId: string;
    parts: ReadonlyArray<{ partNumber: number; etag: string }>;
  }): Promise<StoredObjectMetadata>;

  abortMultipartUpload(params: {
    bucket: string;
    objectKey: string;
    uploadId: string;
  }): Promise<void>;

  createPresignedGetUrl(params: {
    bucket: string;
    objectKey: string;
    contentDisposition: string;
    contentType: string;
    expiresInSeconds?: number;
  }): Promise<PresignedDownloadInstruction>;

  putObjectDirect(params: {
    bucket: string;
    objectKey: string;
    body: Buffer;
    contentType: string;
  }): Promise<StoredObjectMetadata>;

  headObject(bucket: string, objectKey: string): Promise<StoredObjectMetadata | null>;
  getObjectBuffer(
    bucket: string,
    objectKey: string,
  ): Promise<{
    body: Buffer;
    metadata: StoredObjectMetadata;
  } | null>;
  copyObject(params: {
    sourceBucket: string;
    sourceKey: string;
    destBucket: string;
    destKey: string;
    contentType: string;
  }): Promise<StoredObjectMetadata>;
  deleteObject(bucket: string, objectKey: string): Promise<boolean>;
  createBackupSnapshot(bucket: string, objectKey: string): Promise<BackupSnapshotRecord | null>;
  restoreFromBackupSnapshot(
    snapshotId: string,
    expectedBucket: string,
    expectedKey: string,
    expectedSha256: string,
  ): Promise<StoredObjectMetadata>;
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export interface S3SigV4Config {
  readonly endpoint: string;
  readonly region: string;
  readonly accessKey: string;
  readonly secretKey: string;
  readonly forcePathStyle?: boolean;
  readonly now?: () => Date;
}

/**
 * Standart AWS Signature Version 4 imzalı URL üretici (harici SDK bağımlılığı olmadan MinIO/S3 uyumlu).
 * Public ACL asla üretmez; süre üst sınırı upload <= 300sn, download <= 120sn olarak zorlanır.
 */
export class S3SigV4Presigner {
  private readonly endpointUrl: URL;
  private readonly region: string;
  private readonly accessKey: string;
  private readonly secretKey: string;
  private readonly forcePathStyle: boolean;
  private readonly now: () => Date;

  constructor(config: S3SigV4Config) {
    this.endpointUrl = new URL(config.endpoint);
    this.region = config.region;
    this.accessKey = config.accessKey;
    this.secretKey = config.secretKey;
    this.forcePathStyle = config.forcePathStyle ?? true;
    this.now = config.now ?? (() => new Date());
  }

  signUrl(params: {
    method: 'GET' | 'PUT';
    bucket: string;
    objectKey: string;
    expiresInSeconds: number;
    extraQuery?: Record<string, string>;
  }): { url: string; expiresAt: string } {
    if (params.bucket.includes('..') || params.objectKey.includes('..')) {
      throw new Error('INVALID_STORAGE_PATH');
    }
    const clampedTtl = Math.max(
      10,
      Math.min(
        params.method === 'GET'
          ? DOCUMENT_UPLOAD_LIMITS.presignedDownloadTtlSeconds
          : DOCUMENT_UPLOAD_LIMITS.presignedUploadTtlSeconds,
        Math.floor(params.expiresInSeconds),
      ),
    );
    const current = this.now();
    const amzDate = current.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;

    const encodedKey = params.objectKey
      .split('/')
      .map((seg) => encodeRfc3986(seg))
      .join('/');

    const host = this.forcePathStyle
      ? this.endpointUrl.host
      : `${params.bucket}.${this.endpointUrl.host}`;
    const canonicalUri = this.forcePathStyle
      ? `/${encodeRfc3986(params.bucket)}/${encodedKey}`
      : `/${encodedKey}`;

    const queryEntries: Record<string, string> = {
      ...(params.extraQuery ?? {}),
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${this.accessKey}/${credentialScope}`,
      'X-Amz-Date': amzDate,
      'X-Amz-Expires': String(clampedTtl),
      'X-Amz-SignedHeaders': 'host',
    };

    const canonicalQueryString = Object.keys(queryEntries)
      .sort()
      .map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(queryEntries[k]!)}`)
      .join('&');

    const canonicalRequest = [
      params.method,
      canonicalUri,
      canonicalQueryString,
      `host:${host}\n`,
      'host',
      'UNSIGNED-PAYLOAD',
    ].join('\n');

    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmacSha256(`AWS4${this.secretKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = hmacSha256(kSigning, stringToSign).toString('hex');

    const finalUrl = `${this.endpointUrl.protocol}//${host}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
    const expiresAt = new Date(current.getTime() + clampedTtl * 1000).toISOString();
    return { url: finalUrl, expiresAt };
  }
}

interface StoredObjectEntry {
  body: Buffer;
  metadata: StoredObjectMetadata;
}

interface MultipartSessionEntry {
  uploadId: string;
  bucket: string;
  objectKey: string;
  contentType: string;
  parts: Map<number, { body: Buffer; etag: string }>;
  createdAt: Date;
}

interface SignedTokenPayload {
  kind: 'PUT' | 'PUT_PART' | 'GET';
  bucket: string;
  objectKey: string;
  uploadId?: string;
  partNumber?: number;
  maxContentLength?: number;
  contentType?: string;
  expiresAtMs: number;
}

/**
 * Private S3 uyumlu bellek içi test/yerel adaptör.
 * Doğrudan nesne depolamaya presigned PUT / multipart part yükleme, kopyalama, sürümleme
 * ve yedekten geri yükleme davranışlarını API sunucusundan bayt geçirmeden simüle eder.
 */
export class InMemoryObjectStorageAdapter implements ObjectStoragePort {
  private readonly objects = new Map<string, StoredObjectEntry>();
  private readonly multipartSessions = new Map<string, MultipartSessionEntry>();
  private readonly backups = new Map<
    string,
    { record: BackupSnapshotRecord; body: Buffer; contentType: string }
  >();
  private readonly presigner: S3SigV4Presigner;
  private readonly tokenSecret: string;
  private readonly now: () => Date;

  constructor(options?: {
    endpoint?: string;
    region?: string;
    accessKey?: string;
    secretKey?: string;
    now?: () => Date;
  }) {
    this.now = options?.now ?? (() => new Date());
    this.tokenSecret = options?.secretKey ?? 'synthetic-local-storage-signing-secret-32c';
    this.presigner = new S3SigV4Presigner({
      endpoint: options?.endpoint ?? 'http://127.0.0.1:9000',
      region: options?.region ?? 'tr-istanbul',
      accessKey: options?.accessKey ?? 'ledgera_local_s3_key',
      secretKey: this.tokenSecret,
      forcePathStyle: true,
      now: this.now,
    });
  }

  private compositeKey(bucket: string, objectKey: string): string {
    return `${bucket}::${objectKey}`;
  }

  private signToken(payload: SignedTokenPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = createHmac('sha256', this.tokenSecret).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  private verifyToken(token: string): SignedTokenPayload {
    const parts = token.split('.');
    if (parts.length !== 2) {
      throw new Error('INVALID_PRESIGNED_TOKEN');
    }
    const [encoded, sig] = parts;
    const expected = createHmac('sha256', this.tokenSecret).update(encoded!).digest('base64url');
    const sigBuf = Buffer.from(sig!, 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      throw new Error('INVALID_PRESIGNED_TOKEN_SIGNATURE');
    }
    const payload = JSON.parse(
      Buffer.from(encoded!, 'base64url').toString('utf8'),
    ) as SignedTokenPayload;
    if (payload.expiresAtMs <= this.now().getTime()) {
      throw new Error('PRESIGNED_URL_EXPIRED');
    }
    return payload;
  }

  async createPresignedPutUrl(params: {
    bucket: string;
    objectKey: string;
    contentType: string;
    contentLength: number;
    sha256Hex: string;
    expiresInSeconds?: number;
  }): Promise<PresignedUploadInstruction> {
    const ttl = Math.min(
      DOCUMENT_UPLOAD_LIMITS.presignedUploadTtlSeconds,
      Math.max(30, params.expiresInSeconds ?? DOCUMENT_UPLOAD_LIMITS.presignedUploadTtlSeconds),
    );
    const signed = this.presigner.signUrl({
      method: 'PUT',
      bucket: params.bucket,
      objectKey: params.objectKey,
      expiresInSeconds: ttl,
    });
    const uploadToken = this.signToken({
      kind: 'PUT',
      bucket: params.bucket,
      objectKey: params.objectKey,
      maxContentLength: params.contentLength,
      contentType: params.contentType,
      expiresAtMs: this.now().getTime() + ttl * 1000,
    });
    return {
      url: signed.url,
      method: 'PUT',
      headers: {
        'Content-Type': params.contentType,
        'Content-Length': String(params.contentLength),
        'x-amz-checksum-sha256': Buffer.from(params.sha256Hex, 'hex').toString('base64'),
        'x-amz-server-side-encryption': 'AES256',
      },
      expiresAt: signed.expiresAt,
      expiresInSeconds: ttl,
      uploadToken,
    };
  }

  async initiateMultipartUpload(params: {
    bucket: string;
    objectKey: string;
    contentType: string;
  }): Promise<{ uploadId: string }> {
    const uploadId = randomUUID();
    this.multipartSessions.set(uploadId, {
      uploadId,
      bucket: params.bucket,
      objectKey: params.objectKey,
      contentType: params.contentType,
      parts: new Map(),
      createdAt: this.now(),
    });
    return { uploadId };
  }

  async createPresignedUploadPartUrl(params: {
    bucket: string;
    objectKey: string;
    uploadId: string;
    partNumber: number;
    contentLength: number;
    expiresInSeconds?: number;
  }): Promise<PresignedUploadInstruction> {
    const mp = this.multipartSessions.get(params.uploadId);
    if (!mp || mp.bucket !== params.bucket || mp.objectKey !== params.objectKey) {
      throw new Error('MULTIPART_UPLOAD_NOT_FOUND');
    }
    const ttl = Math.min(
      DOCUMENT_UPLOAD_LIMITS.presignedUploadTtlSeconds,
      Math.max(30, params.expiresInSeconds ?? DOCUMENT_UPLOAD_LIMITS.presignedUploadTtlSeconds),
    );
    const signed = this.presigner.signUrl({
      method: 'PUT',
      bucket: params.bucket,
      objectKey: params.objectKey,
      expiresInSeconds: ttl,
      extraQuery: {
        partNumber: String(params.partNumber),
        uploadId: params.uploadId,
      },
    });
    const uploadToken = this.signToken({
      kind: 'PUT_PART',
      bucket: params.bucket,
      objectKey: params.objectKey,
      uploadId: params.uploadId,
      partNumber: params.partNumber,
      maxContentLength: params.contentLength,
      expiresAtMs: this.now().getTime() + ttl * 1000,
    });
    return {
      url: signed.url,
      method: 'PUT',
      headers: {
        'Content-Length': String(params.contentLength),
      },
      expiresAt: signed.expiresAt,
      expiresInSeconds: ttl,
      uploadToken,
    };
  }

  /**
   * İstemcinin doğrudan S3'e (API sunucusunu baypas ederek) presigned token ile bayt yüklemesi.
   */
  async simulateClientPresignedUpload(
    uploadToken: string,
    body: Buffer,
  ): Promise<{ etag: string; sizeBytes: number; sha256: string }> {
    const payload = this.verifyToken(uploadToken);
    if (payload.kind === 'PUT') {
      const meta = await this.putObjectDirect({
        bucket: payload.bucket,
        objectKey: payload.objectKey,
        body,
        contentType: payload.contentType ?? 'application/octet-stream',
      });
      return {
        etag: `"${meta.sha256.slice(0, 32)}"`,
        sizeBytes: meta.sizeBytes,
        sha256: meta.sha256,
      };
    }
    if (payload.kind === 'PUT_PART' && payload.uploadId && payload.partNumber) {
      const mp = this.multipartSessions.get(payload.uploadId);
      if (!mp) {
        throw new Error('MULTIPART_UPLOAD_NOT_FOUND');
      }
      const partHash = sha256Hex(body);
      const etag = `"${partHash.slice(0, 32)}"`;
      mp.parts.set(payload.partNumber, { body: Buffer.from(body), etag });
      return { etag, sizeBytes: body.length, sha256: partHash };
    }
    throw new Error('INVALID_UPLOAD_TOKEN_KIND');
  }

  async completeMultipartUpload(params: {
    bucket: string;
    objectKey: string;
    uploadId: string;
    parts: ReadonlyArray<{ partNumber: number; etag: string }>;
  }): Promise<StoredObjectMetadata> {
    const mp = this.multipartSessions.get(params.uploadId);
    if (!mp || mp.bucket !== params.bucket || mp.objectKey !== params.objectKey) {
      throw new Error('MULTIPART_UPLOAD_NOT_FOUND');
    }
    const sorted = [...params.parts].sort((a, b) => a.partNumber - b.partNumber);
    if (sorted.length === 0) {
      throw new Error('MULTIPART_PARTS_EMPTY');
    }
    const buffers: Buffer[] = [];
    for (const part of sorted) {
      const stored = mp.parts.get(part.partNumber);
      if (!stored || stored.etag !== part.etag) {
        throw new Error(`MULTIPART_PART_MISSING_OR_MISMATCH:${part.partNumber}`);
      }
      buffers.push(stored.body);
    }
    const combined = Buffer.concat(buffers);
    this.multipartSessions.delete(params.uploadId);
    return this.putObjectDirect({
      bucket: mp.bucket,
      objectKey: mp.objectKey,
      body: combined,
      contentType: mp.contentType,
    });
  }

  async abortMultipartUpload(params: {
    bucket: string;
    objectKey: string;
    uploadId: string;
  }): Promise<void> {
    const mp = this.multipartSessions.get(params.uploadId);
    if (mp && mp.bucket === params.bucket && mp.objectKey === params.objectKey) {
      this.multipartSessions.delete(params.uploadId);
    }
  }

  async createPresignedGetUrl(params: {
    bucket: string;
    objectKey: string;
    contentDisposition: string;
    contentType: string;
    expiresInSeconds?: number;
  }): Promise<PresignedDownloadInstruction> {
    const ttl = Math.min(
      DOCUMENT_UPLOAD_LIMITS.presignedDownloadTtlSeconds,
      Math.max(15, params.expiresInSeconds ?? DOCUMENT_UPLOAD_LIMITS.presignedDownloadTtlSeconds),
    );
    const signed = this.presigner.signUrl({
      method: 'GET',
      bucket: params.bucket,
      objectKey: params.objectKey,
      expiresInSeconds: ttl,
      extraQuery: {
        'response-content-disposition': params.contentDisposition,
        'response-content-type': params.contentType,
      },
    });
    const downloadToken = this.signToken({
      kind: 'GET',
      bucket: params.bucket,
      objectKey: params.objectKey,
      contentType: params.contentType,
      expiresAtMs: this.now().getTime() + ttl * 1000,
    });
    return {
      url: signed.url,
      method: 'GET',
      expiresAt: signed.expiresAt,
      expiresInSeconds: ttl,
      downloadToken,
    };
  }

  async putObjectDirect(params: {
    bucket: string;
    objectKey: string;
    body: Buffer;
    contentType: string;
  }): Promise<StoredObjectMetadata> {
    const copy = Buffer.from(params.body);
    const metadata: StoredObjectMetadata = {
      bucket: params.bucket,
      objectKey: params.objectKey,
      sizeBytes: copy.length,
      sha256: sha256Hex(copy),
      contentType: params.contentType,
      versionId: randomUUID(),
      serverSideEncryption: 'AES256',
      createdAt: this.now(),
    };
    this.objects.set(this.compositeKey(params.bucket, params.objectKey), {
      body: copy,
      metadata,
    });
    return metadata;
  }

  async headObject(bucket: string, objectKey: string): Promise<StoredObjectMetadata | null> {
    const entry = this.objects.get(this.compositeKey(bucket, objectKey));
    return entry ? { ...entry.metadata } : null;
  }

  async getObjectBuffer(
    bucket: string,
    objectKey: string,
  ): Promise<{ body: Buffer; metadata: StoredObjectMetadata } | null> {
    const entry = this.objects.get(this.compositeKey(bucket, objectKey));
    if (!entry) {
      return null;
    }
    return {
      body: Buffer.from(entry.body),
      metadata: { ...entry.metadata },
    };
  }

  async copyObject(params: {
    sourceBucket: string;
    sourceKey: string;
    destBucket: string;
    destKey: string;
    contentType: string;
  }): Promise<StoredObjectMetadata> {
    const source = this.objects.get(this.compositeKey(params.sourceBucket, params.sourceKey));
    if (!source) {
      throw new Error('SOURCE_OBJECT_NOT_FOUND');
    }
    return this.putObjectDirect({
      bucket: params.destBucket,
      objectKey: params.destKey,
      body: source.body,
      contentType: params.contentType,
    });
  }

  async deleteObject(bucket: string, objectKey: string): Promise<boolean> {
    return this.objects.delete(this.compositeKey(bucket, objectKey));
  }

  async createBackupSnapshot(
    bucket: string,
    objectKey: string,
  ): Promise<BackupSnapshotRecord | null> {
    const entry = this.objects.get(this.compositeKey(bucket, objectKey));
    if (!entry) {
      return null;
    }
    const record: BackupSnapshotRecord = {
      snapshotId: randomUUID(),
      bucket: entry.metadata.bucket,
      objectKey: entry.metadata.objectKey,
      sha256: entry.metadata.sha256,
      sizeBytes: entry.metadata.sizeBytes,
      versionId: entry.metadata.versionId,
      capturedAt: this.now(),
    };
    this.backups.set(record.snapshotId, {
      record,
      body: Buffer.from(entry.body),
      contentType: entry.metadata.contentType,
    });
    return record;
  }

  async restoreFromBackupSnapshot(
    snapshotId: string,
    expectedBucket: string,
    expectedKey: string,
    expectedSha256: string,
  ): Promise<StoredObjectMetadata> {
    const snapshot = this.backups.get(snapshotId);
    if (!snapshot) {
      throw new Error('BACKUP_SNAPSHOT_NOT_FOUND');
    }
    if (snapshot.record.bucket !== expectedBucket || snapshot.record.objectKey !== expectedKey) {
      throw new Error('BACKUP_TENANT_SCOPE_MISMATCH');
    }
    const recomputed = sha256Hex(snapshot.body);
    if (recomputed !== expectedSha256.toLowerCase()) {
      throw new Error('BACKUP_CHECKSUM_CORRUPTED');
    }
    return this.putObjectDirect({
      bucket: expectedBucket,
      objectKey: expectedKey,
      body: snapshot.body,
      contentType: snapshot.contentType,
    });
  }

  hasActiveMultipartSession(uploadId: string): boolean {
    return this.multipartSessions.has(uploadId);
  }
}
