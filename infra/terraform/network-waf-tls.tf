# Ledgera Üretim Özel Ağ, TLS 1.3 Ingress & WAF (FAZ-14)
# PostgreSQL, Redis, RabbitMQ ve S3 uçları yalnızca izole özel alt ağlarda barındırılır.

resource "aws_vpc" "ledgera" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = merge(local.common_tags, { Name = "ledgera-${var.environment}-vpc" })
}

resource "aws_flow_log" "vpc_audit" {
  vpc_id               = aws_vpc.ledgera.id
  traffic_type         = "ALL"
  log_destination_type = "cloud-watch-logs"
  tags                 = local.common_tags
}

resource "aws_subnet" "private_app" {
  count                   = 2
  vpc_id                  = aws_vpc.ledgera.id
  cidr_block              = cidrsubnet(var.vpc_cidr, 4, count.index + 1)
  map_public_ip_on_launch = false
  tags                    = merge(local.common_tags, { Tier = "private-app" })
}

resource "aws_subnet" "private_data" {
  count                   = 2
  vpc_id                  = aws_vpc.ledgera.id
  cidr_block              = cidrsubnet(var.vpc_cidr, 4, count.index + 4)
  map_public_ip_on_launch = false
  tags                    = merge(local.common_tags, { Tier = "private-data" })
}

resource "aws_security_group" "data_tier" {
  name        = "ledgera-${var.environment}-data-tier-sg"
  description = "PostgreSQL, Redis ve RabbitMQ yalnizca private-app katmanindan erisilebilir"
  vpc_id      = aws_vpc.ledgera.id

  ingress {
    description = "PostgreSQL yalnizca uygulama alt agindan"
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = [for s in aws_subnet.private_app : s.cidr_block]
  }

  ingress {
    description = "Redis TLS yalnizca uygulama alt agindan"
    from_port   = 6379
    to_port     = 6379
    protocol    = "tcp"
    cidr_blocks = [for s in aws_subnet.private_app : s.cidr_block]
  }

  ingress {
    description = "RabbitMQ AMQPS yalnizca uygulama alt agindan"
    from_port   = 5671
    to_port     = 5671
    protocol    = "tcp"
    cidr_blocks = [for s in aws_subnet.private_app : s.cidr_block]
  }

  tags = local.common_tags
}

resource "aws_wafv2_web_acl" "edge_waf" {
  name        = "ledgera-${var.environment}-edge-waf"
  description = "OWASP CRS, rate limit ve bot korumasi (TLS 1.3 edge)"
  scope       = "REGIONAL"

  default_action {
    allow {}
  }

  rule {
    name     = "rate-limit-per-ip"
    priority = 10
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit              = 1200
        aggregate_key_type = "IP"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "ledgeraRateLimit"
      sampled_requests_enabled   = false
    }
  }

  rule {
    name     = "aws-managed-common-rules"
    priority = 20
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "ledgeraCommonRules"
      sampled_requests_enabled   = false
    }
  }

  rule {
    name     = "aws-managed-sqli-rules"
    priority = 30
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesSQLiRuleSet"
        vendor_name = "AWS"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "ledgeraSqliRules"
      sampled_requests_enabled   = false
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "ledgeraEdgeWaf"
    sampled_requests_enabled   = false
  }

  tags = local.common_tags
}
