# Ledgera Üretim Altyapısı — Terraform / OpenTofu Değişkenleri (ADR-0008 / ADR-0018)
# Veri yerleşimi zorunlu olarak Türkiye (tr-*) bölgesindedir.

terraform {
  required_version = ">= 1.8.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
  }
}

variable "environment" {
  type        = string
  description = "Hedef ortam adı (staging veya production)."
  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "environment yalnızca staging veya production olabilir."
  }
}

variable "data_residency_region" {
  type        = string
  default     = "tr-istanbul"
  description = "ADR-0008 uyarınca Türkiye veri bölgesi etiketi (tr-*)."
  validation {
    condition     = startswith(var.data_residency_region, "tr-")
    error_message = "ADR-0008: Üretim veri yerleşimi Türkiye (tr-*) olmalıdır."
  }
}

variable "vpc_cidr" {
  type        = string
  default     = "10.40.0.0/16"
  description = "Özel ağ VPC CIDR bloğu."
}

variable "quarantine_retention_days" {
  type        = number
  default     = 14
  description = "Karantina bucket otomatik kalıcı silme süresi (gün)."
  validation {
    condition     = var.quarantine_retention_days >= 1 && var.quarantine_retention_days <= 30
    error_message = "quarantine_retention_days 1 ile 30 gün arasında olmalıdır."
  }
}

variable "export_retention_days" {
  type        = number
  default     = 90
  description = "Dışa aktarma dosyalarının S3 lifecycle otomatik silme süresi (gün)."
}

variable "backup_retention_days" {
  type        = number
  default     = 35
  description = "PostgreSQL PITR ve şifreli yedek saklama süresi (gün)."
  validation {
    condition     = var.backup_retention_days >= 14 && var.backup_retention_days <= 90
    error_message = "backup_retention_days 14 ile 90 gün arasında olmalıdır."
  }
}

variable "allowed_admin_cidrs" {
  type        = list(string)
  default     = []
  description = "Yalnızca bastion/VPN üzerinden yönetim erişimi için dar IP listesi (0.0.0.0/0 yasaktır)."
  validation {
    condition     = !contains(var.allowed_admin_cidrs, "0.0.0.0/0")
    error_message = "Yönetim erişiminde 0.0.0.0/0 kesinlikle yasaktır."
  }
}

locals {
  common_tags = {
    Project       = "ledgera"
    Environment   = var.environment
    DataResidency = var.data_residency_region
    ManagedBy     = "terraform"
    Compliance    = "kvkk-vuk-ttk"
  }
}
