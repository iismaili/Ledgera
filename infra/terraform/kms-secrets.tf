# Ledgera KMS, Secret Manager, Anahtar Rotasyonu ve Least-Privilege IAM (FAZ-14)
# Üretimde .env dosyası kullanılmaz; tüm gizliler KMS şifreli Secret Manager üzerinden enjekte edilir.

resource "aws_kms_key" "ledgera_master" {
  description             = "Ledgera ${var.environment} veri ve yedekleme KMS ana anahtari (TR)"
  deletion_window_in_days = 30
  enable_key_rotation     = true
  rotation_period_in_days = 90
  tags                    = local.common_tags
}

resource "aws_kms_alias" "ledgera_master" {
  name          = "alias/ledgera-${var.environment}-master"
  target_key_id = aws_kms_key.ledgera_master.key_id
}

resource "aws_secretsmanager_secret" "api_runtime" {
  name                    = "ledgera/${var.environment}/api-runtime"
  description             = "SESSION_SECRET, CSRF_SECRET, DATABASE_URL, REDIS_URL, METRICS_AUTH_TOKEN"
  kms_key_id              = aws_kms_key.ledgera_master.arn
  recovery_window_in_days = 30
  tags                    = local.common_tags
}

resource "aws_secretsmanager_secret" "worker_runtime" {
  name                    = "ledgera/${var.environment}/worker-runtime"
  description             = "RABBITMQ_URL, S3 kimlikleri ve (yalnizca onayliysa) OCR/AI anahtari"
  kms_key_id              = aws_kms_key.ledgera_master.arn
  recovery_window_in_days = 30
  tags                    = local.common_tags
}

resource "aws_secretsmanager_secret" "backup_encryption" {
  name                    = "ledgera/${var.environment}/backup-encryption"
  description             = "PostgreSQL sifreli yedekleme anahtar zarfi (90 gun rotasyon)"
  kms_key_id              = aws_kms_key.ledgera_master.arn
  recovery_window_in_days = 30
  tags                    = local.common_tags
}

# Least-privilege IAM: API yalnızca kendi secret'ını ve belirlenen S3 bucket'larını okuyabilir
resource "aws_iam_role" "api_workload" {
  name = "ledgera-${var.environment}-api-role"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "pods.eks.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
  tags = local.common_tags
}

resource "aws_iam_role_policy" "api_least_privilege" {
  name = "ledgera-${var.environment}-api-least-privilege"
  role = aws_iam_role.api_workload.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadApiSecretOnly"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [aws_secretsmanager_secret.api_runtime.arn]
      },
      {
        Sid      = "ScopedKmsDataKey"
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = [aws_kms_key.ledgera_master.arn]
      },
      {
        Sid      = "ScopedObjectStorage"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = [
          "${aws_s3_bucket.documents.arn}/*",
          "${aws_s3_bucket.quarantine.arn}/*",
          "${aws_s3_bucket.exports.arn}/*"
        ]
      }
    ]
  })
}

# Least-privilege IAM: Worker yedek bucket'ına veya API secret'ına erişemez
resource "aws_iam_role" "worker_workload" {
  name = "ledgera-${var.environment}-worker-role"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "pods.eks.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
  tags = local.common_tags
}

resource "aws_iam_role_policy" "worker_least_privilege" {
  name = "ledgera-${var.environment}-worker-least-privilege"
  role = aws_iam_role.worker_workload.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadWorkerSecretOnly"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [aws_secretsmanager_secret.worker_runtime.arn]
      },
      {
        Sid      = "ReadDocumentsAndQuarantineOnly"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = [
          "${aws_s3_bucket.documents.arn}/*",
          "${aws_s3_bucket.quarantine.arn}/*"
        ]
      },
      {
        Sid      = "DecryptDocumentObjects"
        Effect   = "Allow"
        Action   = ["kms:Decrypt"]
        Resource = [aws_kms_key.ledgera_master.arn]
      }
    ]
  })
}
