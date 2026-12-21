"""Çok kiracılı adil zamanlayıcı (Tenant-Fair Priority Scheduler), geri basınç ve Worker Autoscaling politikası."""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from typing import Any

PRIORITY_INTERACTIVE = "interactive"
PRIORITY_BULK = "bulk"


class SchedulerBackpressureError(RuntimeError):
    """Kuyruk veya tenant bekleyen iş limiti dolduğunda yükseltilen geri basınç hatası."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class ScheduledWorkItem:
    item_id: str
    tenant_id: str
    company_id: str
    document_id: str
    priority: str  # "interactive" | "bulk"
    enqueued_at_ms: float
    payload: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class DispatchedWorkItem:
    item: ScheduledWorkItem
    started_at_ms: float
    queue_wait_ms: float


def _percentile_float(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = int(round((len(ordered) - 1) * pct))
    return round(ordered[max(0, min(len(ordered) - 1, idx))], 3)


class TenantFairPriorityScheduler:
    """Öncelik şeritli + kiracı başına adil (round-robin) ve eşzamanlılık sınırlı kuyruk zamanlayıcı.

    Tasarım hedefleri (FAZ-12):
    - Bir tenant'ın toplu yüklemesi (noisy neighbor) diğer tenantların kuyruk bekleme süresini bozmamalıdır.
    - Etkileşimli tekil yüklemeler toplu işlerin önünde yer alır; ancak toplu işler aç bırakılmaz (4:1 oran).
    - Global ve tenant bazlı eşzamanlılık ile kuyruk üst limitleri geri basınç uygular.
    """

    def __init__(
        self,
        *,
        max_global_concurrency: int = 8,
        max_per_tenant_concurrency: int = 2,
        max_total_queued: int = 2000,
        max_per_tenant_queued: int = 500,
        interactive_burst_ratio: int = 4,
    ) -> None:
        if max_global_concurrency < 1 or max_per_tenant_concurrency < 1:
            raise ValueError("Concurrency limits must be >= 1")
        self.max_global_concurrency = max_global_concurrency
        self.max_per_tenant_concurrency = max_per_tenant_concurrency
        self.max_total_queued = max_total_queued
        self.max_per_tenant_queued = max_per_tenant_queued
        self.interactive_burst_ratio = max(1, interactive_burst_ratio)

        self._lanes: dict[str, dict[str, deque[ScheduledWorkItem]]] = {
            PRIORITY_INTERACTIVE: {},
            PRIORITY_BULK: {},
        }
        self._rr_order: dict[str, deque[str]] = {
            PRIORITY_INTERACTIVE: deque(),
            PRIORITY_BULK: deque(),
        }
        self._tenant_queued_counts: dict[str, int] = {}
        self._total_queued = 0

        self._active_global = 0
        self._active_per_tenant: dict[str, int] = {}
        self._active_items: dict[str, ScheduledWorkItem] = {}

        self._interactive_streak = 0
        self._wait_ms_by_tenant: dict[str, list[float]] = {}
        self._wait_ms_by_priority: dict[str, list[float]] = {
            PRIORITY_INTERACTIVE: [],
            PRIORITY_BULK: [],
        }
        self._backpressure_rejections = 0
        self._completed_count = 0

    def enqueue(self, item: ScheduledWorkItem) -> None:
        priority = item.priority if item.priority in self._lanes else PRIORITY_BULK
        if self._total_queued >= self.max_total_queued:
            self._backpressure_rejections += 1
            raise SchedulerBackpressureError(
                "QUEUE_HIGH_WATERMARK_EXCEEDED",
                "Global iş kuyruğu tavanına ulaştı; geri basınç etkin.",
            )
        tenant_q = self._tenant_queued_counts.get(item.tenant_id, 0)
        if tenant_q >= self.max_per_tenant_queued:
            self._backpressure_rejections += 1
            raise SchedulerBackpressureError(
                "TENANT_QUEUE_QUOTA_EXCEEDED",
                "Tenant kuyruk kotası doldu; diğer tenantların adil erişimi korunuyor.",
            )

        lane = self._lanes[priority]
        if item.tenant_id not in lane:
            lane[item.tenant_id] = deque()
            self._rr_order[priority].append(item.tenant_id)
        lane[item.tenant_id].append(item)

        self._tenant_queued_counts[item.tenant_id] = tenant_q + 1
        self._total_queued += 1

    def _pop_next_from_lane(self, priority: str) -> ScheduledWorkItem | None:
        rr = self._rr_order[priority]
        lane = self._lanes[priority]
        rotations = len(rr)

        for _ in range(rotations):
            tenant_id = rr.popleft()
            q = lane.get(tenant_id)
            if not q:
                lane.pop(tenant_id, None)
                continue

            if self._active_per_tenant.get(tenant_id, 0) >= self.max_per_tenant_concurrency:
                # Bu tenant eşzamanlılık tavanında; sıranın sonuna al ve diğer tenant'a geç
                rr.append(tenant_id)
                continue

            item = q.popleft()
            if q:
                rr.append(tenant_id)
            else:
                lane.pop(tenant_id, None)
            return item

        return None

    def dispatch_next(self, now_ms: float) -> DispatchedWorkItem | None:
        if self._active_global >= self.max_global_concurrency or self._total_queued == 0:
            return None

        # Öncelik şeridi seçimi (aç bırakmama korumalı 4:1 kuralı)
        has_bulk = bool(self._rr_order[PRIORITY_BULK])
        if self._interactive_streak >= self.interactive_burst_ratio and has_bulk:
            lane_order = (PRIORITY_BULK, PRIORITY_INTERACTIVE)
        else:
            lane_order = (PRIORITY_INTERACTIVE, PRIORITY_BULK)

        chosen_item: ScheduledWorkItem | None = None
        chosen_lane: str | None = None
        for lane_name in lane_order:
            candidate = self._pop_next_from_lane(lane_name)
            if candidate is not None:
                chosen_item = candidate
                chosen_lane = lane_name
                break

        if chosen_item is None or chosen_lane is None:
            return None

        if chosen_lane == PRIORITY_INTERACTIVE:
            self._interactive_streak += 1
        else:
            self._interactive_streak = 0

        self._total_queued -= 1
        remaining_q = max(0, self._tenant_queued_counts.get(chosen_item.tenant_id, 1) - 1)
        if remaining_q == 0:
            self._tenant_queued_counts.pop(chosen_item.tenant_id, None)
        else:
            self._tenant_queued_counts[chosen_item.tenant_id] = remaining_q

        self._active_global += 1
        self._active_per_tenant[chosen_item.tenant_id] = (
            self._active_per_tenant.get(chosen_item.tenant_id, 0) + 1
        )
        self._active_items[chosen_item.item_id] = chosen_item

        wait_ms = max(0.0, now_ms - chosen_item.enqueued_at_ms)
        self._wait_ms_by_tenant.setdefault(chosen_item.tenant_id, []).append(wait_ms)
        self._wait_ms_by_priority[chosen_lane].append(wait_ms)

        return DispatchedWorkItem(item=chosen_item, started_at_ms=now_ms, queue_wait_ms=wait_ms)

    def complete(self, item_id: str) -> None:
        item = self._active_items.pop(item_id, None)
        if item is None:
            return
        self._active_global = max(0, self._active_global - 1)
        left = max(0, self._active_per_tenant.get(item.tenant_id, 1) - 1)
        if left == 0:
            self._active_per_tenant.pop(item.tenant_id, None)
        else:
            self._active_per_tenant[item.tenant_id] = left
        self._completed_count += 1

    @property
    def total_queued(self) -> int:
        return self._total_queued

    @property
    def active_global(self) -> int:
        return self._active_global

    def active_for_tenant(self, tenant_id: str) -> int:
        return self._active_per_tenant.get(tenant_id, 0)

    def fairness_snapshot(self) -> dict[str, Any]:
        per_tenant: dict[str, dict[str, float | int]] = {}
        for tid, waits in sorted(self._wait_ms_by_tenant.items()):
            per_tenant[tid] = {
                "dispatched": len(waits),
                "p50WaitMs": _percentile_float(waits, 0.50),
                "p95WaitMs": _percentile_float(waits, 0.95),
                "p99WaitMs": _percentile_float(waits, 0.99),
                "maxWaitMs": round(max(waits), 3) if waits else 0.0,
            }

        return {
            "totalQueued": self._total_queued,
            "activeGlobal": self._active_global,
            "completedCount": self._completed_count,
            "backpressureRejections": self._backpressure_rejections,
            "interactiveWaitMs": {
                "p50": _percentile_float(self._wait_ms_by_priority[PRIORITY_INTERACTIVE], 0.50),
                "p95": _percentile_float(self._wait_ms_by_priority[PRIORITY_INTERACTIVE], 0.95),
                "p99": _percentile_float(self._wait_ms_by_priority[PRIORITY_INTERACTIVE], 0.99),
            },
            "bulkWaitMs": {
                "p50": _percentile_float(self._wait_ms_by_priority[PRIORITY_BULK], 0.50),
                "p95": _percentile_float(self._wait_ms_by_priority[PRIORITY_BULK], 0.95),
                "p99": _percentile_float(self._wait_ms_by_priority[PRIORITY_BULK], 0.99),
            },
            "perTenant": per_tenant,
        }


@dataclass(frozen=True)
class WorkerAutoscalePolicy:
    pool_name: str
    min_replicas: int
    max_replicas: int
    target_queue_depth_per_replica: int
    target_lag_p95_ms: float
    scale_up_step: int = 2
    scale_down_step: int = 1
    scale_down_cooldown_seconds: int = 180
    memory_limit_mb_per_replica: int = 512


@dataclass(frozen=True)
class AutoscaleDecision:
    pool_name: str
    current_replicas: int
    desired_replicas: int
    action: str  # "scale_up" | "scale_down" | "hold"
    reason: str
    estimated_memory_mb: int


DEFAULT_AUTOSCALE_POLICIES: dict[str, WorkerAutoscalePolicy] = {
    "xml_deterministic": WorkerAutoscalePolicy(
        pool_name="xml_deterministic",
        min_replicas=2,
        max_replicas=10,
        target_queue_depth_per_replica=40,
        target_lag_p95_ms=1500.0,
        scale_up_step=2,
        scale_down_step=1,
        scale_down_cooldown_seconds=120,
        memory_limit_mb_per_replica=384,
    ),
    "ocr_local": WorkerAutoscalePolicy(
        pool_name="ocr_local",
        min_replicas=1,
        max_replicas=8,
        target_queue_depth_per_replica=8,
        target_lag_p95_ms=10000.0,
        scale_up_step=2,
        scale_down_step=1,
        scale_down_cooldown_seconds=300,
        memory_limit_mb_per_replica=1536,
    ),
    "ai_external": WorkerAutoscalePolicy(
        pool_name="ai_external",
        min_replicas=1,
        max_replicas=4,
        target_queue_depth_per_replica=10,
        target_lag_p95_ms=15000.0,
        scale_up_step=1,
        scale_down_step=1,
        scale_down_cooldown_seconds=300,
        memory_limit_mb_per_replica=512,
    ),
}


def evaluate_worker_autoscale(
    policy: WorkerAutoscalePolicy,
    *,
    current_replicas: int,
    queue_depth: int,
    queue_lag_p95_ms: float,
    seconds_since_last_scale: int,
) -> AutoscaleDecision:
    """Kuyruk derinliği ve p95 gecikmeye göre HPA/KEDA uyumlu deterministik ölçekleme kararı üretir."""
    safe_current = max(policy.min_replicas, min(policy.max_replicas, current_replicas))
    depth_needed = (
        (queue_depth + policy.target_queue_depth_per_replica - 1)
        // max(1, policy.target_queue_depth_per_replica)
        if queue_depth > 0
        else policy.min_replicas
    )
    lag_pressure = queue_lag_p95_ms > policy.target_lag_p95_ms

    if depth_needed > safe_current or lag_pressure:
        target = max(depth_needed, safe_current + 1 if lag_pressure else safe_current)
        capped_step = min(target, safe_current + policy.scale_up_step)
        desired = min(policy.max_replicas, capped_step)
        if desired > safe_current:
            reason = (
                "QUEUE_LAG_AND_DEPTH_PRESSURE"
                if (depth_needed > safe_current and lag_pressure)
                else ("QUEUE_LAG_EXCEEDED" if lag_pressure else "QUEUE_DEPTH_EXCEEDED")
            )
            return AutoscaleDecision(
                pool_name=policy.pool_name,
                current_replicas=safe_current,
                desired_replicas=desired,
                action="scale_up",
                reason=reason,
                estimated_memory_mb=desired * policy.memory_limit_mb_per_replica,
            )
        return AutoscaleDecision(
            pool_name=policy.pool_name,
            current_replicas=safe_current,
            desired_replicas=safe_current,
            action="hold",
            reason="AT_MAX_REPLICAS_CEILING",
            estimated_memory_mb=safe_current * policy.memory_limit_mb_per_replica,
        )

    if depth_needed < safe_current and not lag_pressure:
        if seconds_since_last_scale < policy.scale_down_cooldown_seconds:
            return AutoscaleDecision(
                pool_name=policy.pool_name,
                current_replicas=safe_current,
                desired_replicas=safe_current,
                action="hold",
                reason="SCALE_DOWN_COOLDOWN_ACTIVE",
                estimated_memory_mb=safe_current * policy.memory_limit_mb_per_replica,
            )
        desired = max(policy.min_replicas, safe_current - policy.scale_down_step)
        return AutoscaleDecision(
            pool_name=policy.pool_name,
            current_replicas=safe_current,
            desired_replicas=desired,
            action="scale_down" if desired < safe_current else "hold",
            reason="LOW_QUEUE_PRESSURE" if desired < safe_current else "AT_MIN_REPLICAS",
            estimated_memory_mb=desired * policy.memory_limit_mb_per_replica,
        )

    return AutoscaleDecision(
        pool_name=policy.pool_name,
        current_replicas=safe_current,
        desired_replicas=safe_current,
        action="hold",
        reason="WITHIN_TARGET_BAND",
        estimated_memory_mb=safe_current * policy.memory_limit_mb_per_replica,
    )
