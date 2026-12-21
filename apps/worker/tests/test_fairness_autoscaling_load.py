"""FAZ-12: Çok kiracılı adalet, öncelik kuyruğu, autoscaling ve sahte OCR/AI hata enjeksiyon testleri."""

from __future__ import annotations

from decimal import Decimal
import unittest

from ledgera_worker.extraction.fair_scheduler import (
    DEFAULT_AUTOSCALE_POLICIES,
    PRIORITY_BULK,
    PRIORITY_INTERACTIVE,
    ScheduledWorkItem,
    SchedulerBackpressureError,
    TenantFairPriorityScheduler,
    evaluate_worker_autoscale,
)
from ledgera_worker.extraction.fault_injection import (
    FaultInjectingMockExternalProvider,
    FaultInjectionProfile,
)
from ledgera_worker.extraction.ocr_adapters import PaidExternalOcrLlmAdapter
from ledgera_worker.extraction.pipeline import ExtractionPipeline
from ledgera_worker.extraction.resilience import (
    AiQuotaTracker,
    CircuitBreaker,
    TenantQuotaPolicy,
)


def _make_low_conf_png(doc_no: str, amount: str = "1000,00", vat: str = "200,00", total: str = "1200,00") -> bytes:
    header = b"\x89PNG\r\n\x1a\n"
    payload = (
        "LEDGERA_OCR_TEXT:"
        f"FATURA NO: {doc_no}\n"
        "TARIH: 20.12.2026\n"
        "SATICI VKN: 2222222222\n"
        "ALICI VKN: 1111111111\n"
        f"[LOW_CONF] MAL HIZMET TOPLAM: {amount} TL\n"
        f"[LOW_CONF] HESAPLANAN KDV %20: {vat} TL\n"
        f"[LOW_CONF] ODENECEK TUTAR: {total} TL\n"
    ).encode("utf-8")
    return header + payload


class Faz12FairnessAutoscalingFaultTests(unittest.TestCase):
    def test_noisy_neighbor_bulk_flood_does_not_starve_other_tenants(self) -> None:
        scheduler = TenantFairPriorityScheduler(
            max_global_concurrency=6,
            max_per_tenant_concurrency=2,
            max_total_queued=1000,
            max_per_tenant_queued=300,
            interactive_burst_ratio=4,
        )

        # Tenant A (noisy neighbor) t=0'da 120 toplu belge basar
        for i in range(120):
            scheduler.enqueue(
                ScheduledWorkItem(
                    item_id=f"bulk-a-{i}",
                    tenant_id="tenant-a",
                    company_id="comp-a1",
                    document_id=f"doc-a-{i}",
                    priority=PRIORITY_BULK,
                    enqueued_at_ms=0.0,
                )
            )

        # t=10ms'de Tenant B, C, D etkileşimli belgeler gönderir
        for tenant in ("tenant-b", "tenant-c", "tenant-d"):
            for j in range(5):
                scheduler.enqueue(
                    ScheduledWorkItem(
                        item_id=f"inter-{tenant}-{j}",
                        tenant_id=tenant,
                        company_id=f"comp-{tenant}",
                        document_id=f"doc-{tenant}-{j}",
                        priority=PRIORITY_INTERACTIVE,
                        enqueued_at_ms=10.0 + j * 5.0,
                    )
                )

        # Simülasyon saati: her tick 10ms, tamamlanan işler serbest bırakılır
        clock_ms = 20.0
        in_flight: list[tuple[float, str, str]] = []  # (finish_ms, item_id, tenant_id)
        max_seen_tenant_a_concurrency = 0

        while scheduler.total_queued > 0 or in_flight:
            # Bitenleri tamamla
            still_running = []
            for finish_ms, item_id, tid in in_flight:
                if finish_ms <= clock_ms:
                    scheduler.complete(item_id)
                else:
                    still_running.append((finish_ms, item_id, tid))
            in_flight = still_running

            # Slot dolana kadar dağıt
            while True:
                dispatched = scheduler.dispatch_next(clock_ms)
                if dispatched is None:
                    break
                max_seen_tenant_a_concurrency = max(
                    max_seen_tenant_a_concurrency,
                    scheduler.active_for_tenant("tenant-a"),
                )
                in_flight.append((clock_ms + 20.0, dispatched.item.item_id, dispatched.item.tenant_id))

            clock_ms += 10.0

        snap = scheduler.fairness_snapshot()
        self.assertEqual(snap["completedCount"], 135)
        self.assertLessEqual(max_seen_tenant_a_concurrency, 2)
        # Küçük etkileşimli tenantların p95 bekleme süresi, noisy neighbor toplu yükünün çok altında kalmalı
        for tenant in ("tenant-b", "tenant-c", "tenant-d"):
            self.assertLess(snap["perTenant"][tenant]["p95WaitMs"], 150.0)
        self.assertLess(snap["interactiveWaitMs"]["p95"], snap["bulkWaitMs"]["p95"])

    def test_backpressure_enforced_per_tenant_without_blocking_other_tenants(self) -> None:
        scheduler = TenantFairPriorityScheduler(
            max_global_concurrency=4,
            max_per_tenant_concurrency=2,
            max_total_queued=20,
            max_per_tenant_queued=3,
        )
        for i in range(3):
            scheduler.enqueue(
                ScheduledWorkItem(
                    item_id=f"a-{i}",
                    tenant_id="tenant-a",
                    company_id="comp-a",
                    document_id=f"doc-a-{i}",
                    priority=PRIORITY_BULK,
                    enqueued_at_ms=0.0,
                )
            )
        with self.assertRaises(SchedulerBackpressureError) as ctx:
            scheduler.enqueue(
                ScheduledWorkItem(
                    item_id="a-overflow",
                    tenant_id="tenant-a",
                    company_id="comp-a",
                    document_id="doc-a-overflow",
                    priority=PRIORITY_BULK,
                    enqueued_at_ms=0.0,
                )
            )
        self.assertEqual(ctx.exception.code, "TENANT_QUEUE_QUOTA_EXCEEDED")

        # Tenant B etkilenmeden kuyruğa girebilmeli
        scheduler.enqueue(
            ScheduledWorkItem(
                item_id="b-1",
                tenant_id="tenant-b",
                company_id="comp-b",
                document_id="doc-b-1",
                priority=PRIORITY_INTERACTIVE,
                enqueued_at_ms=1.0,
            )
        )
        self.assertEqual(scheduler.total_queued, 4)

    def test_worker_autoscale_policy_scales_up_respects_ceiling_and_cooldown(self) -> None:
        policy = DEFAULT_AUTOSCALE_POLICIES["ocr_local"]

        # Yüksek kuyruk + p95 lag -> scale_up (step=2)
        up = evaluate_worker_autoscale(
            policy,
            current_replicas=2,
            queue_depth=40,
            queue_lag_p95_ms=14_000.0,
            seconds_since_last_scale=60,
        )
        self.assertEqual(up.action, "scale_up")
        self.assertEqual(up.desired_replicas, 4)

        # Max replica tavanında tutma
        ceiling = evaluate_worker_autoscale(
            policy,
            current_replicas=policy.max_replicas,
            queue_depth=200,
            queue_lag_p95_ms=25_000.0,
            seconds_since_last_scale=60,
        )
        self.assertEqual(ceiling.action, "hold")
        self.assertEqual(ceiling.reason, "AT_MAX_REPLICAS_CEILING")

        # Cooldown içindeyken erken scale_down engellenir
        cooldown_hold = evaluate_worker_autoscale(
            policy,
            current_replicas=4,
            queue_depth=0,
            queue_lag_p95_ms=0.0,
            seconds_since_last_scale=45,
        )
        self.assertEqual(cooldown_hold.action, "hold")
        self.assertEqual(cooldown_hold.reason, "SCALE_DOWN_COOLDOWN_ACTIVE")

        # Cooldown dolunca kontrollü scale_down
        down = evaluate_worker_autoscale(
            policy,
            current_replicas=4,
            queue_depth=0,
            queue_lag_p95_ms=0.0,
            seconds_since_last_scale=360,
        )
        self.assertEqual(down.action, "scale_down")
        self.assertEqual(down.desired_replicas, 3)

    def test_fault_injected_mock_ocr_triggers_circuit_breaker_and_enforces_quota_caps(self) -> None:
        clock = [100.0]
        mock_provider = FaultInjectingMockExternalProvider(
            FaultInjectionProfile(
                base_latency_ms=20.0,
                spike_latency_ms=220.0,
                spike_every_n=2,
                outage_start_call=2,
                outage_end_call=4,  # 3 ardışık hata -> devre kesici AÇILIR
            )
        )
        external_adapter = PaidExternalOcrLlmAdapter(provider_fn=mock_provider)
        quota = AiQuotaTracker()
        quota.set_policy(
            TenantQuotaPolicy(
                tenant_id="tenant-load",
                external_ai_enabled=True,
                monthly_doc_quota=2,  # Sert kota: en fazla 2 ücretli belge
                daily_hard_budget_usd=Decimal("0.10"),
                per_document_cost_cap_usd=Decimal("0.05"),
            )
        )
        breaker = CircuitBreaker(
            failure_threshold=3,
            recovery_timeout_seconds=30.0,
            clock_fn=lambda: clock[0],
        )
        pipeline = ExtractionPipeline(
            quota_tracker=quota,
            circuit_breaker=breaker,
            external_ai=external_adapter,
        )

        # 1. belge: Tier 4 başarılı (kota 1/2)
        r1 = pipeline.process(
            tenant_id="tenant-load",
            company_id="comp-1",
            document_id="doc-fi-1",
            correlation_id="corr-fi-1",
            mime_type="image/png",
            file_bytes=_make_low_conf_png("FI20260001"),
            company_tax_number="1111111111",
        )
        self.assertEqual(r1.selected_tier, 4)

        # 2., 3., 4. belgeler: mock sağlayıcı kesintisi -> 3 hata sonrası devre kesici OPEN olur, yerel OCR fallback
        for idx in (2, 3, 4):
            res = pipeline.process(
                tenant_id="tenant-load",
                company_id="comp-1",
                document_id=f"doc-fi-{idx}",
                correlation_id=f"corr-fi-{idx}",
                mime_type="image/png",
                file_bytes=_make_low_conf_png(f"FI2026000{idx}"),
                company_tax_number="1111111111",
            )
            self.assertEqual(res.selected_tier, 3)
            self.assertTrue(res.cost_metrics.fallback_used)
            self.assertTrue(res.needs_human_review)

        self.assertEqual(breaker.state, "OPEN")
        calls_before_open = mock_provider.stats.total_calls

        # 5. belge: Devre kesici AÇIK iken dış sağlayıcıya HİÇ çağrı gitmez
        r5 = pipeline.process(
            tenant_id="tenant-load",
            company_id="comp-1",
            document_id="doc-fi-5",
            correlation_id="corr-fi-5",
            mime_type="image/png",
            file_bytes=_make_low_conf_png("FI20260005"),
            company_tax_number="1111111111",
        )
        self.assertEqual(mock_provider.stats.total_calls, calls_before_open)
        self.assertTrue(r5.cost_metrics.fallback_used)

        # 35 sn sonra devre kesici HALF_OPEN -> 6. belge başarılı -> CLOSED (kota 2/2)
        clock[0] += 35.0
        r6 = pipeline.process(
            tenant_id="tenant-load",
            company_id="comp-1",
            document_id="doc-fi-6",
            correlation_id="corr-fi-6",
            mime_type="image/png",
            file_bytes=_make_low_conf_png("FI20260006"),
            company_tax_number="1111111111",
        )
        self.assertEqual(r6.selected_tier, 4)
        self.assertEqual(breaker.state, "CLOSED")

        # 7. belge: Aylık kota (2) dolduğu için QUOTA_HOLD, ek ücretli çağrı yok
        calls_at_quota = mock_provider.stats.total_calls
        r7 = pipeline.process(
            tenant_id="tenant-load",
            company_id="comp-1",
            document_id="doc-fi-7",
            correlation_id="corr-fi-7",
            mime_type="image/png",
            file_bytes=_make_low_conf_png("FI20260007"),
            company_tax_number="1111111111",
        )
        self.assertEqual(r7.document_status, "QUOTA_HOLD")
        self.assertEqual(mock_provider.stats.total_calls, calls_at_quota)

        snap = pipeline.metrics.snapshot()
        self.assertEqual(snap["totalProcessed"], 7)
        self.assertEqual(snap["tierDistribution"]["4"], 2)
        self.assertEqual(snap["quotaHoldCount"], 1)
        self.assertEqual(mock_provider.stats.injected_outage_failures, 3)


if __name__ == "__main__":
    unittest.main()
