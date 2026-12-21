# Ledgera Private Object Storage (SSE-KMS, Public Access Kapalı), Lifecycle ve PostgreSQL PITR (FAZ-14)

resource "aws_s3_bucket" "documents" {
  bucket = "ledgera-${var.environment}-documents-${var.data_residency_region}"
  tags   = local.common_tags
}

resource "aws_s3_bucket" "quarantine" {
  bucket = "ledgera-${var.environment}-quarantine-${var.data_residency_region}"
  tags   = local.common_tags
}

resource "aws_s3_bucket" "exports" {
  bucket = "ledgera-${var.environment}-exports-${var.data_residency_region}"
  tags   = local.common_tags
}

resource "aws_s3_bucket" "backups" {
  bucket              = "ledgera-${var.environment}-backups-${var.data_residency_region}"
  object_lock_enabled = true
  tags                = local.common_tags
}

locals {
  all_private_buckets = {
    documents  = aws_s3_bucket.documents.id
    quarantine = aws_s3_bucket.quarantine.id
    exports    = aws_s3_bucket.exports.id
    backups    = aws_s3_bucket.backups.id
  }
}

resource "aws_s3_bucket_public_access_block" "deny_all_public" {
  for_each                = local.all_private_buckets
  bucket                  = each.value
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "enabled" {
  for_each = local.all_private_buckets
  bucket   = each.value
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "kms" {
  for_each = local.all_private_buckets
  bucket   = each.value
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.ledgera_master.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "quarantine_expiry" {
  bucket = aws_s3_bucket.quarantine.id
  rule {
    id     = "purge-quarantine-objects"
    status = "Enabled"
    expiration {
      days = var.quarantine_retention_days
    }
    noncurrent_version_expiration {
      noncurrent_days = var.quarantine_retention_days
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "exports_expiry" {
  bucket = aws_s3_bucket.exports.id
  rule {
    id     = "purge-export-files"
    status = "Enabled"
    expiration {
      days = var.export_retention_days
    }
    noncurrent_version_expiration {
      noncurrent_days = 7
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "backups_expiry" {
  bucket = aws_s3_bucket.backups.id
  rule {
    id     = "expire-old-backups"
    status = "Enabled"
    expiration {
      days = var.backup_retention_days
    }
  }
}

# PostgreSQL 16 — Özel alt ağda, şifreli, Multi-AZ ve PITR (RPO <= 5 dk, RTO <= 60 dk)
resource "aws_db_subnet_group" "postgres" {
  name       = "ledgera-${var.environment}-pg-subnets"
  subnet_ids = aws_subnet.private_data[*].id
  tags       = local.common_tags
}

resource "aws_db_instance" "postgres" {
  identifier                      = "ledgera-${var.environment}-pg"
  engine                          = "postgres"
  engine_version                  = "16.8"
  instance_class                  = var.environment == "production" ? "db.m7g.large" : "db.t4g.medium"
  allocated_storage               = 100
  max_allocated_storage           = 1000
  storage_type                    = "gp3"
  storage_encrypted               = true
  kms_key_id                      = aws_kms_key.ledgera_master.arn
  db_name                         = "ledgera"
  username                        = "ledgera_admin"
  manage_master_user_password     = true
  master_user_secret_kms_key_id   = aws_kms_key.ledgera_master.arn
  publicly_accessible             = false
  multi_az                        = var.environment == "production"
  db_subnet_group_name            = aws_db_subnet_group.postgres.name
  vpc_security_group_ids          = [aws_security_group.data_tier.id]
  backup_retention_period         = var.backup_retention_days
  backup_window                   = "00:30-01:30"
  maintenance_window              = "sun:02:00-sun:04:00"
  deletion_protection             = var.environment == "production"
  copy_tags_to_snapshot           = true
  auto_minor_version_upgrade      = false
  enabled_cloudwatch_logs_exports = ["postgresql", "upgrade"]
  tags                            = local.common_tags
}
