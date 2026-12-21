#!/usr/bin/env node
/**
 * FAZ-14 Üretim Hazırlık, IaC, Dockerfile, Gözlemlenebilirlik, CD & Hukuki Sayfa Doğrulama Aracı.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

function assert(condition, message) {
  if (!condition) {
    throw new Error(`PROD_READINESS_ERROR: ${message}`);
  }
}

function read(relPath) {
  const full = join(ROOT, relPath);
  assert(existsSync(full), `Eksik dosya: ${relPath}`);
  return readFileSync(full, 'utf8');
}

function main() {
  // 1. Dockerfiles: sabit taban imajı, non-root kullanıcı (10001), HEALTHCHECK
  for (const df of ['apps/api/Dockerfile', 'apps/web/Dockerfile', 'apps/worker/Dockerfile']) {
    const content = read(df);
    assert(!/:latest\b/.test(content), `${df} içinde yasaklı :latest etiketi var`);
    assert(content.includes('USER 10001:10001'), `${df} non-root USER 10001:10001 içermeli`);
    assert(content.includes('HEALTHCHECK'), `${df} HEALTHCHECK tanımı içermeli`);
  }

  // 2. Terraform IaC: TR veri bölgesi, KMS rotasyonu, public S3 kapalı, private encrypted PostgreSQL
  const tfVars = read('infra/terraform/variables.tf');
  const tfNet = read('infra/terraform/network-waf-tls.tf');
  const tfKms = read('infra/terraform/kms-secrets.tf');
  const tfStorage = read('infra/terraform/storage-backup-dr.tf');

  assert(
    tfVars.includes('startswith(var.data_residency_region, "tr-")'),
    'Terraform TR veri bölgesi kuralı eksik',
  );
  assert(
    tfVars.includes('!contains(var.allowed_admin_cidrs, "0.0.0.0/0")'),
    'Terraform 0.0.0.0/0 yasağı eksik',
  );
  assert(tfNet.includes('aws_wafv2_web_acl'), 'WAF yapılandırması eksik');
  assert(
    tfNet.includes('map_public_ip_on_launch = false'),
    'Özel alt ağlarda public IP kapalı olmalı',
  );
  assert(tfKms.includes('enable_key_rotation     = true'), 'KMS anahtar rotasyonu etkin olmalı');
  assert(tfKms.includes('aws_secretsmanager_secret'), 'Secret Manager tanımı eksik');
  assert(tfStorage.includes('block_public_acls       = true'), 'S3 block_public_acls zorunlu');
  assert(
    tfStorage.includes('restrict_public_buckets = true'),
    'S3 restrict_public_buckets zorunlu',
  );
  assert(tfStorage.includes('sse_algorithm     = "aws:kms"'), 'S3 SSE-KMS şifreleme zorunlu');
  assert(
    tfStorage.includes('publicly_accessible             = false'),
    'PostgreSQL publicly_accessible=false zorunlu',
  );
  assert(
    tfStorage.includes('storage_encrypted               = true'),
    'PostgreSQL storage_encrypted=true zorunlu',
  );

  // 3. Kubernetes manifests: default-deny NetworkPolicy, hardened securityContext, CronJobs
  const k8sNet = read('infra/k8s/namespace-and-network-policies.yaml');
  const k8sDeploy = read('infra/k8s/deployments-and-canary.yaml');
  const k8sIngress = read('infra/k8s/ingress-tls-headers.yaml');
  const k8sCron = read('infra/k8s/cronjob-retention-and-backup.yaml');

  assert(k8sNet.includes('name: default-deny-all'), 'K8s default-deny-all NetworkPolicy zorunlu');
  assert(k8sDeploy.includes('runAsNonRoot: true'), 'K8s runAsNonRoot zorunlu');
  assert(k8sDeploy.includes('readOnlyRootFilesystem: true'), 'K8s readOnlyRootFilesystem zorunlu');
  assert(
    k8sDeploy.includes('allowPrivilegeEscalation: false'),
    'K8s allowPrivilegeEscalation=false zorunlu',
  );
  assert(
    k8sDeploy.includes('automountServiceAccountToken: false'),
    'K8s automountServiceAccountToken=false zorunlu',
  );
  assert(
    !/:latest\b/.test(k8sDeploy) && !/:latest\b/.test(k8sCron),
    'K8s manifestlerinde :latest yasak',
  );
  assert(k8sIngress.includes('TLSv1.3'), 'Ingress TLSv1.3 içermeli');
  assert(
    k8sCron.includes('ledgera-retention-sweep') &&
      k8sCron.includes('ledgera-postgres-encrypted-backup'),
    'Retention ve yedekleme CronJob eksik',
  );

  // 4. Observability & Alerts
  const otel = read('infra/observability/otel-collector-config.yaml');
  const alerts = read('infra/observability/prometheus-alerts.yml');
  read('infra/observability/alertmanager.yml');
  assert(otel.includes('attributes/scrub_pii'), 'OTel PII temizleme işlemcisi zorunlu');
  assert(alerts.includes('LedgeraApiHigh5xxRate'), 'API 5xx alarmı eksik');
  assert(
    alerts.includes('LedgeraAiBudgetWarning80Pct') &&
      alerts.includes('LedgeraAiHardBudgetBreached'),
    'AI bütçe alarmları eksik',
  );
  assert(
    alerts.includes('LedgeraExternalOcrProviderDegraded'),
    'AI/OCR sağlayıcı kesintisi alarmı eksik',
  );
  assert(alerts.includes('LedgeraRetentionSchedulerOverdue'), 'Retention zamanlayıcı alarmı eksik');

  // 5. Production CD workflow: approval gate, cosign signing, immutable digest, rollback
  const cd = read('.github/workflows/deploy-production.yml');
  assert(cd.includes('sigstore/cosign-installer'), 'CD imaj imzalama (Cosign) eksik');
  assert(cd.includes('actions/attest-sbom'), 'CD SBOM attestation eksik');
  assert(cd.includes('rollback-to-immutable-digest'), 'CD rollback işi eksik');
  assert(cd.includes('environment:'), 'CD onay kapısı için GitHub Environment tanımı eksik');

  // 6. Backup/Restore scripts
  read('infra/backup/backup-postgres.sh');
  read('infra/backup/restore-and-verify.sh');

  // 7. Legal, Status, Security Policy & security.txt
  for (const webPath of [
    'apps/web/public/.well-known/security.txt',
    'apps/web/src/app/status/page.tsx',
    'apps/web/src/app/security-policy/page.tsx',
    'apps/web/src/app/legal/page.tsx',
    'apps/web/src/app/legal/kvkk-aydinlatma/page.tsx',
    'apps/web/src/app/legal/gizlilik/page.tsx',
    'apps/web/src/app/legal/kullanim-sartlari/page.tsx',
    'apps/web/src/app/legal/cerez-politikasi/page.tsx',
    'apps/web/src/app/legal/kvkk-basvuru/page.tsx',
  ]) {
    read(webPath);
  }

  console.log(
    'TAMAM: FAZ-14 üretim hazırlık kontrolleri (3 Dockerfile, Terraform IaC, K8s NetworkPolicy/Canary/CronJob, OTel/Prometheus/Alertmanager, Cosign CD/Rollback, Backup betikleri, Hukuki/Durum/Güvenlik sayfaları) doğrulandı.',
  );
}

main();
