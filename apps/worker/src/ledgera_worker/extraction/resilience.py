"""Dayanıklılık bileşenleri: Idempotency, Bounded Retry, Exponential Backoff, DLQ, Circuit Breaker ve AI Kota."""

from __future__ import annotations

import hashlib
import time
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any, Callable, TypeVar

from ledgera_worker.extraction.interfaces import PermanentExtractionError, TransientProviderError

T = TypeVar("T")


@dataclass(frozen=True)
class RetryPolicy:
    max_attempts: int = 3
    base_delay_seconds: float = 1.0
    max_delay_seconds: float = 30.0
    timeout_seconds: float = 45.0

    def compute_backoff_seconds(self, attempt: int, jitter_seed: str = "") -> float:
        """Deterministik sınırlı jitter ile exponential backoff gecikmesi hesaplar."""
        if attempt < 1:
            attempt = 1
        raw = min(self.max_delay_seconds, self.base_delay_seconds * (2 ** (attempt - 1)))
        if not jitter_seed:
            return round(raw, 3)
        digest = hashlib.sha256(f"{jitter_seed}:{attempt}".encode("utf-8")).digest()
        jitter_fraction = (digest[0] / 255.0) * 0.25  # +%0..%25 jitter
        return round(min(self.max_delay_seconds, raw * (1.0 + jitter_fraction)), 3)


@dataclass(frozen=True)
class DeadLetterMessage:
    tenant_id: str
    company_id: str
    document_id: str
    idempotency_key: str
    correlation_id: str
    source_queue: str
    error_code: str
    attempts: int
    poison_message: bool
    dead_lettered_at_epoch: float


@dataclass
class TaskExecutionOutcome:
    status: str  # SUCCEEDED | DEDUPLICATED | DEAD_LETTERED
    attempts: int
    backoff_schedule_seconds: list[float] = field(default_factory=list)
    result: Any = None
    dead_letter: DeadLetterMessage | None = None


class IdempotentTaskRunner:
    """Idempotent task yürütme, bounded retry, exponential backoff, timeout ve DLQ/poison-message yönetimi."""

    def __init__(
        self,
        *,
        retry_policy: RetryPolicy | None = None,
        sleep_fn: Callable[[float], None] | None = None,
        clock_fn: Callable[[], float] | None = None,
    ) -> None:
        self.retry_policy = retry_policy or RetryPolicy()
        self._sleep_fn = sleep_fn or (lambda _sec: None)
        self._clock_fn = clock_fn or time.monotonic
        self._completed: dict[tuple[str, str], Any] = {}
        self._dlq: list[DeadLetterMessage] = []

    @property
    def dead_letter_queue(self) -> list[DeadLetterMessage]:
        return list(self._dlq)

    def run(
        self,
        *,
        tenant_id: str,
        company_id: str,
        document_id: str,
        idempotency_key: str,
        correlation_id: str,
        source_queue: str,
        fn: Callable[[int], T],
    ) -> TaskExecutionOutcome:
        scope_key = (tenant_id, idempotency_key)
        if scope_key in self._completed:
            return TaskExecutionOutcome(
                status="DEDUPLICATED",
                attempts=0,
                result=self._completed[scope_key],
            )

        backoffs: list[float] = []
        last_error_code = "UNKNOWN_ERROR"
        start_time = self._clock_fn()

        for attempt in range(1, self.retry_policy.max_attempts + 1):
            if (self._clock_fn() - start_time) > self.retry_policy.timeout_seconds:
                last_error_code = "TASK_TIMEOUT_EXCEEDED"
                dl = DeadLetterMessage(
                    tenant_id=tenant_id,
                    company_id=company_id,
                    document_id=document_id,
                    idempotency_key=idempotency_key,
                    correlation_id=correlation_id,
                    source_queue=source_queue,
                    error_code=last_error_code,
                    attempts=attempt - 1,
                    poison_message=False,
                    dead_lettered_at_epoch=time.time(),
                )
                self._dlq.append(dl)
                return TaskExecutionOutcome(
                    status="DEAD_LETTERED",
                    attempts=attempt - 1,
                    backoff_schedule_seconds=backoffs,
                    dead_letter=dl,
                )

            try:
                value = fn(attempt)
                self._completed[scope_key] = value
                return TaskExecutionOutcome(
                    status="SUCCEEDED",
                    attempts=attempt,
                    backoff_schedule_seconds=backoffs,
                    result=value,
                )
            except PermanentExtractionError as exc:
                # Poison message: tekrar denemeden doğrudan DLQ'ya yönlendir
                dl = DeadLetterMessage(
                    tenant_id=tenant_id,
                    company_id=company_id,
                    document_id=document_id,
                    idempotency_key=idempotency_key,
                    correlation_id=correlation_id,
                    source_queue=source_queue,
                    error_code=str(exc)[:64] or "POISON_MESSAGE",
                    attempts=attempt,
                    poison_message=True,
                    dead_lettered_at_epoch=time.time(),
                )
                self._dlq.append(dl)
                return TaskExecutionOutcome(
                    status="DEAD_LETTERED",
                    attempts=attempt,
                    backoff_schedule_seconds=backoffs,
                    dead_letter=dl,
                )
            except (TransientProviderError, TimeoutError, RuntimeError) as exc:
                last_error_code = type(exc).__name__
                if attempt < self.retry_policy.max_attempts:
                    delay = self.retry_policy.compute_backoff_seconds(attempt, idempotency_key)
                    backoffs.append(delay)
                    self._sleep_fn(delay)

        dl = DeadLetterMessage(
            tenant_id=tenant_id,
            company_id=company_id,
            document_id=document_id,
            idempotency_key=idempotency_key,
            correlation_id=correlation_id,
            source_queue=source_queue,
            error_code=last_error_code,
            attempts=self.retry_policy.max_attempts,
            poison_message=False,
            dead_lettered_at_epoch=time.time(),
        )
        self._dlq.append(dl)
        return TaskExecutionOutcome(
            status="DEAD_LETTERED",
            attempts=self.retry_policy.max_attempts,
            backoff_schedule_seconds=backoffs,
            dead_letter=dl,
        )


class CircuitBreaker:
    """Harici AI/OCR sağlayıcı kesintisinde yerel OCR / insan incelemesine düşmeyi sağlayan devre kesici."""

    def __init__(
        self,
        *,
        failure_threshold: int = 3,
        recovery_timeout_seconds: float = 60.0,
        clock_fn: Callable[[], float] | None = None,
    ) -> None:
        self.failure_threshold = failure_threshold
        self.recovery_timeout_seconds = recovery_timeout_seconds
        self._clock_fn = clock_fn or time.monotonic
        self._consecutive_failures = 0
        self._opened_at: float | None = None
        self._state = "CLOSED"

    @property
    def state(self) -> str:
        if self._state == "OPEN" and self._opened_at is not None:
            if (self._clock_fn() - self._opened_at) >= self.recovery_timeout_seconds:
                self._state = "HALF_OPEN"
        return self._state

    def allow_request(self) -> bool:
        return self.state in ("CLOSED", "HALF_OPEN")

    def record_success(self) -> None:
        self._consecutive_failures = 0
        self._opened_at = None
        self._state = "CLOSED"

    def record_failure(self) -> None:
        self._consecutive_failures += 1
        if self._consecutive_failures >= self.failure_threshold:
            self._state = "OPEN"
            self._opened_at = self._clock_fn()


@dataclass(frozen=True)
class TenantQuotaPolicy:
    tenant_id: str
    external_ai_enabled: bool = False
    monthly_doc_quota: int = 0
    company_monthly_doc_quota: int | None = None
    daily_hard_budget_usd: Decimal = Decimal("0.00")
    per_document_cost_cap_usd: Decimal = Decimal("0.05")
    budget_alert_ratio: Decimal = Decimal("0.80")


@dataclass(frozen=True)
class QuotaDecision:
    allowed: bool
    reason_code: str
    budget_alert_triggered: bool = False
    remaining_docs: int = 0
    remaining_budget_usd: str = "0.000000"


@dataclass(frozen=True)
class BudgetAlertEvent:
    tenant_id: str
    company_id: str
    reason_code: str
    spent_usd: str
    hard_budget_usd: str


class AiQuotaTracker:
    """Tenant/firma aylık AI kotası, günlük sert bütçe, belge başı maliyet tavanı ve bütçe aşımı alarmı."""

    def __init__(self) -> None:
        self._policies: dict[str, TenantQuotaPolicy] = {}
        self._company_docs_used: dict[tuple[str, str], int] = {}
        self._tenant_docs_used: dict[str, int] = {}
        self._tenant_spent_usd: dict[str, Decimal] = {}
        self.alerts: list[BudgetAlertEvent] = []

    def set_policy(self, policy: TenantQuotaPolicy) -> None:
        self._policies[policy.tenant_id] = policy

    def check_before_external_call(
        self,
        *,
        tenant_id: str,
        company_id: str,
        estimated_cost_usd: Decimal,
    ) -> QuotaDecision:
        policy = self._policies.get(tenant_id, TenantQuotaPolicy(tenant_id=tenant_id))
        if not policy.external_ai_enabled:
            return QuotaDecision(allowed=False, reason_code="EXTERNAL_AI_DISABLED")

        if estimated_cost_usd > policy.per_document_cost_cap_usd:
            self.alerts.append(
                BudgetAlertEvent(
                    tenant_id=tenant_id,
                    company_id=company_id,
                    reason_code="PER_DOCUMENT_COST_CAP_EXCEEDED",
                    spent_usd=format(estimated_cost_usd, "f"),
                    hard_budget_usd=format(policy.per_document_cost_cap_usd, "f"),
                )
            )
            return QuotaDecision(allowed=False, reason_code="PER_DOCUMENT_COST_CAP_EXCEEDED")

        tenant_docs = self._tenant_docs_used.get(tenant_id, 0)
        company_docs = self._company_docs_used.get((tenant_id, company_id), 0)
        eff_company_quota = (
            policy.company_monthly_doc_quota
            if policy.company_monthly_doc_quota is not None
            else policy.monthly_doc_quota
        )

        if tenant_docs + 1 > policy.monthly_doc_quota or company_docs + 1 > eff_company_quota:
            self.alerts.append(
                BudgetAlertEvent(
                    tenant_id=tenant_id,
                    company_id=company_id,
                    reason_code="AI_MONTHLY_DOC_QUOTA_EXCEEDED",
                    spent_usd=format(self._tenant_spent_usd.get(tenant_id, Decimal("0")), "f"),
                    hard_budget_usd=format(policy.daily_hard_budget_usd, "f"),
                )
            )
            return QuotaDecision(allowed=False, reason_code="AI_QUOTA_EXCEEDED")

        current_spent = self._tenant_spent_usd.get(tenant_id, Decimal("0.000000"))
        projected = current_spent + estimated_cost_usd
        if projected > policy.daily_hard_budget_usd:
            self.alerts.append(
                BudgetAlertEvent(
                    tenant_id=tenant_id,
                    company_id=company_id,
                    reason_code="AI_DAILY_BUDGET_EXCEEDED",
                    spent_usd=format(current_spent, "f"),
                    hard_budget_usd=format(policy.daily_hard_budget_usd, "f"),
                )
            )
            return QuotaDecision(allowed=False, reason_code="AI_BUDGET_EXCEEDED")

        alert = False
        if policy.daily_hard_budget_usd > Decimal("0") and (
            projected / policy.daily_hard_budget_usd
        ) >= policy.budget_alert_ratio:
            alert = True
            self.alerts.append(
                BudgetAlertEvent(
                    tenant_id=tenant_id,
                    company_id=company_id,
                    reason_code="AI_BUDGET_SOFT_THRESHOLD_REACHED",
                    spent_usd=format(projected, "f"),
                    hard_budget_usd=format(policy.daily_hard_budget_usd, "f"),
                )
            )

        return QuotaDecision(
            allowed=True,
            reason_code="ALLOWED",
            budget_alert_triggered=alert,
            remaining_docs=max(0, min(policy.monthly_doc_quota - tenant_docs, eff_company_quota - company_docs) - 1),
            remaining_budget_usd=format(
                (policy.daily_hard_budget_usd - projected).quantize(Decimal("0.000001")), "f"
            ),
        )

    def record_consumption(
        self,
        *,
        tenant_id: str,
        company_id: str,
        actual_cost_usd: Decimal,
    ) -> None:
        self._tenant_docs_used[tenant_id] = self._tenant_docs_used.get(tenant_id, 0) + 1
        self._company_docs_used[(tenant_id, company_id)] = (
            self._company_docs_used.get((tenant_id, company_id), 0) + 1
        )
        self._tenant_spent_usd[tenant_id] = (
            self._tenant_spent_usd.get(tenant_id, Decimal("0.000000")) + actual_cost_usd
        )
