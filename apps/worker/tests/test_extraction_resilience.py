"""FAZ-07 dayanıklılık testleri: idempotency, retry/backoff, timeout, DLQ/poison-message, kota ve devre kesici."""

from __future__ import annotations

import unittest
from decimal import Decimal

from ledgera_worker.extraction import (
    AiQuotaTracker,
    CircuitBreaker,
    ExtractionMetricsCollector,
    ExtractionPipeline,
    IdempotentTaskRunner,
    PagePayload,
    PaidExternalOcrLlmAdapter,
    PermanentExtractionError,
    RetryPolicy,
    TenantQuotaPolicy,
    TransientProviderError,
)

TENANT_A = "11111111-1111-4111-8111-111111111111"
COMPANY_A = "33333333-3333-4333-8333-333333333333"
DOC_1 = "55555555-5555-4555-8555-555555555551"
DOC_2 = "55555555-5555-4555-8555-555555555552"
DOC_3 = "55555555-5555-4555-8555-555555555553"


class ExtractionResilienceTests(unittest.TestCase):
    def test_idempotent_runner_bounded_retry_exponential_backoff_and_dlq(self) -> None:
        recorded_sleeps: list[float] = []
        runner = IdempotentTaskRunner(
            retry_policy=RetryPolicy(max_attempts=3, base_delay_seconds=1.0, max_delay_seconds=10.0),
            sleep_fn=recorded_sleeps.append,
        )

        # 1. Geçici hata 2 kez olur, 3. denemede başarı
        calls = {"n": 0}

        def flaky_task(_attempt: int) -> str:
            calls["n"] += 1
            if calls["n"] < 3:
                raise TransientProviderError("503 temporary")
            return "ok"

        out = runner.run(
            tenant_id=TENANT_A,
            company_id=COMPANY_A,
            document_id=DOC_1,
            idempotency_key="idem-flaky-001",
            correlation_id="corr-res-001",
            source_queue="ledgera.documents.ai_external",
            fn=flaky_task,
        )
        self.assertEqual(out.status, "SUCCEEDED")
        self.assertEqual(out.attempts, 3)
        self.assertEqual(len(out.backoff_schedule_seconds), 2)
        self.assertGreater(out.backoff_schedule_seconds[1], out.backoff_schedule_seconds[0])

        # Aynı idempotencyKey tekrar çağrıldığında iş tekrar çalışmaz
        dup = runner.run(
            tenant_id=TENANT_A,
            company_id=COMPANY_A,
            document_id=DOC_1,
            idempotency_key="idem-flaky-001",
            correlation_id="corr-res-002",
            source_queue="ledgera.documents.ai_external",
            fn=flaky_task,
        )
        self.assertEqual(dup.status, "DEDUPLICATED")
        self.assertEqual(calls["n"], 3)

        # 2. Poison message: tek denemede retry etmeden doğrudan DLQ'ya düşer
        poison_out = runner.run(
            tenant_id=TENANT_A,
            company_id=COMPANY_A,
            document_id=DOC_2,
            idempotency_key="idem-poison-001",
            correlation_id="corr-res-003",
            source_queue="ledgera.documents.xml",
            fn=lambda _a: (_ for _ in ()).throw(PermanentExtractionError("MALFORMED_XML_POISON")),
        )
        self.assertEqual(poison_out.status, "DEAD_LETTERED")
        self.assertEqual(poison_out.attempts, 1)
        self.assertIsNotNone(poison_out.dead_letter)
        self.assertTrue(poison_out.dead_letter.poison_message)  # type: ignore[union-attr]

        # 3. Sürekli geçici hata: max_attempts (3) sonunda DLQ
        exhaust_out = runner.run(
            tenant_id=TENANT_A,
            company_id=COMPANY_A,
            document_id=DOC_3,
            idempotency_key="idem-exhaust-001",
            correlation_id="corr-res-004",
            source_queue="ledgera.documents.ai_external",
            fn=lambda _a: (_ for _ in ()).throw(TransientProviderError("still down")),
        )
        self.assertEqual(exhaust_out.status, "DEAD_LETTERED")
        self.assertEqual(exhaust_out.attempts, 3)
        self.assertEqual(len(runner.dead_letter_queue), 2)

    def test_timeout_routes_to_dlq(self) -> None:
        now = {"t": 0.0}

        def fake_clock() -> float:
            now["t"] += 20.0
            return now["t"]

        runner = IdempotentTaskRunner(
            retry_policy=RetryPolicy(max_attempts=3, timeout_seconds=10.0),
            clock_fn=fake_clock,
        )
        out = runner.run(
            tenant_id=TENANT_A,
            company_id=COMPANY_A,
            document_id=DOC_1,
            idempotency_key="idem-timeout-001",
            correlation_id="corr-timeout-01",
            source_queue="ledgera.documents.ocr_local",
            fn=lambda _a: "never",
        )
        self.assertEqual(out.status, "DEAD_LETTERED")
        self.assertEqual(out.dead_letter.error_code, "TASK_TIMEOUT_EXCEEDED")  # type: ignore[union-attr]

    def test_quota_exceeded_holds_document_and_triggers_budget_alert(self) -> None:
        quota = AiQuotaTracker()
        quota.set_policy(
            TenantQuotaPolicy(
                tenant_id=TENANT_A,
                external_ai_enabled=True,
                monthly_doc_quota=1,
                daily_hard_budget_usd=Decimal("0.02"),
            )
        )
        ext = PaidExternalOcrLlmAdapter()
        metrics = ExtractionMetricsCollector()
        pipeline = ExtractionPipeline(quota_tracker=quota, external_ai=ext, metrics=metrics)

        low_conf_page = PagePayload(
            page_number=1,
            text_hint=(
                "FATURA NO: Q-1\nTARIH: 2026-12-19\nSATICI VKN: 5555555555\n"
                "ALICI VKN: 2222222222\nMATRAH: 100,00\nKDV (%20): 20,00\n"
                "[LOW_CONF] ODENECEK TUTAR: 120,00"
            ),
        )
        # 1. belge kotayı doldurur
        res1 = pipeline.process(
            tenant_id=TENANT_A,
            company_id=COMPANY_A,
            document_id=DOC_1,
            correlation_id="corr-quota-01",
            mime_type="image/png",
            file_bytes=b"img-q-1",
            company_tax_number="2222222222",
            pages=(low_conf_page,),
        )
        self.assertEqual(res1.selected_tier, 4)
        self.assertEqual(res1.cost_metrics.ai_call_count, 1)

        # 2. belge kotayı aşar -> iş kaybolmaz, QUOTA_HOLD ve bütçe alarmı üretilir
        res2 = pipeline.process(
            tenant_id=TENANT_A,
            company_id=COMPANY_A,
            document_id=DOC_2,
            correlation_id="corr-quota-02",
            mime_type="image/png",
            file_bytes=b"img-q-2",
            company_tax_number="2222222222",
            pages=(low_conf_page,),
        )
        self.assertEqual(res2.document_status, "QUOTA_HOLD")
        self.assertTrue(res2.cost_metrics.fallback_used)
        self.assertEqual(res2.cost_metrics.ai_call_count, 0)
        self.assertTrue(any("AI_QUOTA_EXCEEDED" in r for r in res2.review_reasons))
        self.assertGreaterEqual(len(quota.alerts), 1)
        snap = metrics.snapshot()
        self.assertEqual(snap["quotaHoldCount"], 1)

    def test_circuit_breaker_opens_on_provider_outage_and_falls_back_to_local_ocr(self) -> None:
        now = {"t": 100.0}
        breaker = CircuitBreaker(
            failure_threshold=2,
            recovery_timeout_seconds=60.0,
            clock_fn=lambda: now["t"],
        )
        quota = AiQuotaTracker()
        quota.set_policy(
            TenantQuotaPolicy(
                tenant_id=TENANT_A,
                external_ai_enabled=True,
                monthly_doc_quota=100,
                daily_hard_budget_usd=Decimal("10.00"),
            )
        )
        ext = PaidExternalOcrLlmAdapter(simulate_outage=True)
        pipeline = ExtractionPipeline(
            quota_tracker=quota,
            circuit_breaker=breaker,
            external_ai=ext,
        )
        low_page = PagePayload(
            page_number=1,
            text_hint=(
                "FATURA NO: CB-1\nTARIH: 2026-12-19\nSATICI VKN: 5555555555\n"
                "ALICI VKN: 2222222222\nMATRAH: 100,00\nKDV (%20): 20,00\n"
                "[LOW_CONF] ODENECEK TUTAR: 120,00"
            ),
        )

        # İlk 2 kesinti hatası devre kesiciyi OPEN durumuna geçirir
        r1 = pipeline.process(
            tenant_id=TENANT_A,
            company_id=COMPANY_A,
            document_id=DOC_1,
            correlation_id="corr-cb-01",
            mime_type="image/png",
            file_bytes=b"img-cb-1",
            company_tax_number="2222222222",
            pages=(low_page,),
        )
        r2 = pipeline.process(
            tenant_id=TENANT_A,
            company_id=COMPANY_A,
            document_id=DOC_2,
            correlation_id="corr-cb-02",
            mime_type="image/png",
            file_bytes=b"img-cb-2",
            company_tax_number="2222222222",
            pages=(low_page,),
        )
        self.assertEqual(breaker.state, "OPEN")
        self.assertTrue(r1.cost_metrics.fallback_used)
        self.assertTrue(r2.cost_metrics.fallback_used)

        # 3. istekte devre kesici açık olduğu için harici sağlayıcı hiç çağrılmadan yerel fallback döner
        r3 = pipeline.process(
            tenant_id=TENANT_A,
            company_id=COMPANY_A,
            document_id=DOC_3,
            correlation_id="corr-cb-03",
            mime_type="image/png",
            file_bytes=b"img-cb-3",
            company_tax_number="2222222222",
            pages=(low_page,),
        )
        self.assertEqual(r3.cost_metrics.circuit_breaker_state, "OPEN")
        self.assertTrue(any("CIRCUIT_BREAKER_OPEN" in reason for reason in r3.review_reasons))
        self.assertEqual(r3.document_status, "NEEDS_HUMAN_REVIEW")

        # Recovery süresi dolunca HALF_OPEN ve sağlayıcı düzelince CLOSED
        now["t"] += 65.0
        self.assertEqual(breaker.state, "HALF_OPEN")
        ext.simulate_outage = False
        r4 = pipeline.process(
            tenant_id=TENANT_A,
            company_id=COMPANY_A,
            document_id="55555555-5555-4555-8555-555555555554",
            correlation_id="corr-cb-04",
            mime_type="image/png",
            file_bytes=b"img-cb-4",
            company_tax_number="2222222222",
            pages=(low_page,),
        )
        self.assertEqual(breaker.state, "CLOSED")
        self.assertEqual(r4.selected_tier, 4)


if __name__ == "__main__":
    unittest.main()
