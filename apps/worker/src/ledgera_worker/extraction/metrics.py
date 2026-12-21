"""Kuyruk derinliği, işleme süresi, worker kapasitesi, kademe dağılımı ve AI maliyet metrik toplayıcısı.

Hiçbir metrik veya özet belge içeriği, OCR ham metni veya kişisel veri (PII) içermez.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from decimal import Decimal, ROUND_HALF_UP
from typing import Any

from ledgera_worker.extraction.schema import ExtractionResult


def _percentile(values: list[int], pct: float) -> int:
    if not values:
        return 0
    ordered = sorted(values)
    idx = int(round((len(ordered) - 1) * pct))
    return ordered[max(0, min(len(ordered) - 1, idx))]


def _percentile_decimal(values: list[Decimal], pct: float) -> Decimal:
    if not values:
        return Decimal("0.000000")
    ordered = sorted(values)
    idx = int(round((len(ordered) - 1) * pct))
    return ordered[max(0, min(len(ordered) - 1, idx))].quantize(
        Decimal("0.000001"), rounding=ROUND_HALF_UP
    )


@dataclass
class ExtractionMetricsCollector:
    queue_depths: dict[str, int] = field(default_factory=dict)
    worker_capacity: dict[str, dict[str, int]] = field(default_factory=dict)
    tier_counts: dict[int, int] = field(default_factory=lambda: {0: 0, 1: 0, 2: 0, 3: 0, 4: 0})
    durations_ms: list[int] = field(default_factory=list)
    costs_usd: list[Decimal] = field(default_factory=list)
    total_tokens_per_doc: list[int] = field(default_factory=list)
    total_processed: int = 0
    cache_hits: int = 0
    human_review_count: int = 0
    fallback_count: int = 0
    quota_hold_count: int = 0
    failure_count: int = 0
    dlq_count: int = 0

    def set_queue_depth(self, queue_name: str, depth: int) -> None:
        self.queue_depths[queue_name] = max(0, depth)

    def set_worker_capacity(self, profile: str, active: int, max_concurrency: int) -> None:
        self.worker_capacity[profile] = {
            "active": max(0, active),
            "maxConcurrency": max(1, max_concurrency),
        }

    def record_extraction(self, result: ExtractionResult) -> None:
        self.total_processed += 1
        self.tier_counts[result.selected_tier] = self.tier_counts.get(result.selected_tier, 0) + 1
        self.durations_ms.append(max(0, result.duration_ms))
        self.costs_usd.append(Decimal(result.cost_metrics.estimated_cost_usd))
        self.total_tokens_per_doc.append(
            result.cost_metrics.input_tokens + result.cost_metrics.output_tokens
        )
        if result.cost_metrics.cache_hit:
            self.cache_hits += 1
        if result.needs_human_review:
            self.human_review_count += 1
        if result.cost_metrics.fallback_used:
            self.fallback_count += 1
        if result.document_status == "QUOTA_HOLD":
            self.quota_hold_count += 1

    def record_failure(self, *, dead_lettered: bool = False) -> None:
        self.failure_count += 1
        if dead_lettered:
            self.dlq_count += 1

    def snapshot(self) -> dict[str, Any]:
        total = self.total_processed
        avg_duration = int(round(sum(self.durations_ms) / total)) if total else 0
        p95_duration = _percentile(self.durations_ms, 0.95)
        avg_cost = (
            (sum(self.costs_usd, Decimal("0")) / Decimal(total)).quantize(
                Decimal("0.000001"), rounding=ROUND_HALF_UP
            )
            if total
            else Decimal("0.000000")
        )
        p95_cost = _percentile_decimal(self.costs_usd, 0.95)
        avg_tokens = int(round(sum(self.total_tokens_per_doc) / total)) if total else 0
        p95_tokens = _percentile(self.total_tokens_per_doc, 0.95)
        cache_rate = round(self.cache_hits / total, 4) if total else 0.0
        review_rate = round(self.human_review_count / total, 4) if total else 0.0

        return {
            "totalProcessed": total,
            "tierDistribution": {str(k): v for k, v in sorted(self.tier_counts.items())},
            "cacheHitCount": self.cache_hits,
            "cacheHitRate": cache_rate,
            "humanReviewCount": self.human_review_count,
            "humanReviewRate": review_rate,
            "fallbackCount": self.fallback_count,
            "quotaHoldCount": self.quota_hold_count,
            "failureCount": self.failure_count,
            "dlqCount": self.dlq_count,
            "durationMs": {"avg": avg_duration, "p95": p95_duration},
            "costUsdPerDoc": {
                "avg": format(avg_cost, "f"),
                "p95": format(p95_cost, "f"),
                "total": format(
                    sum(self.costs_usd, Decimal("0.000000")).quantize(
                        Decimal("0.000001"), rounding=ROUND_HALF_UP
                    ),
                    "f",
                ),
            },
            "tokensPerDoc": {"avg": avg_tokens, "p95": p95_tokens},
            "queueDepths": dict(self.queue_depths),
            "workerCapacity": dict(self.worker_capacity),
        }
