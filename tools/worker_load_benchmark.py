#!/usr/bin/env python3
"""FAZ-12: Python Worker Uçtan Uca Kapasite, Maliyet/Kademe Dağılımı, Adalet ve Fault-Injection Ölçüm Aracı.

- Gerçek ücretli OCR/LLM API'si ÇAĞIRMAZ (yalnızca deterministik mock sağlayıcı).
- Gerçekçi karma belge dağılımı (Tier 0 cache, Tier 1 XML, Tier 2 PDF metin, Tier 3 yerel OCR, Tier 4 mock ücretli)
  ile belge başına süre (p50/p95/p99), token ve USD maliyet ölçer.
- Çok kiracılı adalet (noisy neighbor) ve autoscaling kararlarını ölçer.
"""

from __future__ import annotations

from decimal import Decimal
import json
import os
import resource
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "apps" / "worker" / "src"))

from ledgera_worker.extraction.fair_scheduler import (
    DEFAULT_AUTOSCALE_POLICIES,
    PRIORITY_BULK,
    PRIORITY_INTERACTIVE,
    ScheduledWorkItem,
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
from ledgera_worker.logger import StructuredLogger


def pct(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    idx = min(len(s) - 1, max(0, int(round((len(s) - 1) * p))))
    return round(s[idx], 3)


def make_ubl_xml(doc_no: str, payable: str = "1200.00", tax_excl: str = "1000.00", vat: str = "200.00") -> bytes:
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" '
        'xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" '
        'xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">'
        f"<cbc:ID>{doc_no}</cbc:ID>"
        "<cbc:UUID>11111111-1111-4111-8111-111111111111</cbc:UUID>"
        "<cbc:IssueDate>2026-12-20</cbc:IssueDate>"
        "<cbc:InvoiceTypeCode>SATIS</cbc:InvoiceTypeCode>"
        "<cbc:DocumentCurrencyCode>TRY</cbc:DocumentCurrencyCode>"
        "<cac:AccountingSupplierParty><cac:Party>"
        '<cac:PartyIdentification><cbc:ID schemeID="VKN">2222222222</cbc:ID></cac:PartyIdentification>'
        "<cac:PartyName><cbc:Name>Sentetik Tedarik A.S.</cbc:Name></cac:PartyName>"
        "</cac:Party></cac:AccountingSupplierParty>"
        "<cac:AccountingCustomerParty><cac:Party>"
        '<cac:PartyIdentification><cbc:ID schemeID="VKN">1111111111</cbc:ID></cac:PartyIdentification>'
        "<cac:PartyName><cbc:Name>Sentetik Alici Ltd.</cbc:Name></cac:PartyName>"
        "</cac:Party></cac:AccountingCustomerParty>"
        f'<cac:TaxTotal><cbc:TaxAmount currencyID="TRY">{vat}</cbc:TaxAmount>'
        f'<cac:TaxSubtotal><cbc:TaxableAmount currencyID="TRY">{tax_excl}</cbc:TaxableAmount>'
        f'<cbc:TaxAmount currencyID="TRY">{vat}</cbc:TaxAmount><cbc:Percent>20</cbc:Percent>'
        "</cac:TaxSubtotal></cac:TaxTotal>"
        "<cac:LegalMonetaryTotal>"
        f'<cbc:LineExtensionAmount currencyID="TRY">{tax_excl}</cbc:LineExtensionAmount>'
        f'<cbc:TaxExclusiveAmount currencyID="TRY">{tax_excl}</cbc:TaxExclusiveAmount>'
        f'<cbc:TaxInclusiveAmount currencyID="TRY">{payable}</cbc:TaxInclusiveAmount>'
        f'<cbc:PayableAmount currencyID="TRY">{payable}</cbc:PayableAmount>'
        "</cac:LegalMonetaryTotal></Invoice>"
    ).encode("utf-8")


def make_digital_pdf(doc_no: str) -> bytes:
    lines = [
        f"FATURA NO: {doc_no}",
        "TARIH: 2026-12-20",
        "SATICI VKN: 2222222222",
        "SATICI: SENTETIK PDF TEDARIK A.S.",
        "ALICI VKN: 1111111111",
        "PARA BIRIMI: TRY",
        "MATRAH: 1.000,00",
        "KDV (%20): 200,00",
        "ODENECEK TUTAR: 1.200,00",
    ]
    stream_lines = ["BT", "/F1 10 Tf", "40 760 Td"]
    for idx, line in enumerate(lines):
        escaped = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        if idx > 0:
            stream_lines.append("0 -14 Td")
        stream_lines.append(f"({escaped}) Tj")
    stream_lines.append("ET")
    body = "\n".join(stream_lines).encode("utf-8")
    return (
        b"%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n"
        b"2 0 obj << /Length "
        + str(len(body)).encode("ascii")
        + b" >>\nstream\n"
        + body
        + b"\nendstream\nendobj\n%%EOF\n"
    )


def make_scanned_png(doc_no: str, *, low_conf: bool) -> bytes:
    tag = "[LOW_CONF] " if low_conf else ""
    payload = (
        "LEDGERA_OCR_TEXT:"
        f"FATURA NO: {doc_no}\n"
        "TARIH: 2026-12-20\n"
        "SATICI VKN: 2222222222\n"
        "SATICI: SENTETIK OCR TEDARIK A.S.\n"
        "ALICI VKN: 1111111111\n"
        "PARA BIRIMI: TRY\n"
        f"{tag}MATRAH: 1.000,00\n"
        f"{tag}KDV (%20): 200,00\n"
        f"{tag}ODENECEK TUTAR: 1.200,00\n"
    ).encode("utf-8")
    return b"\x89PNG\r\n\x1a\n" + payload


def run_extraction_mix_benchmark() -> dict:
    mock_provider = FaultInjectingMockExternalProvider(
        FaultInjectionProfile(
            base_latency_ms=25.0,
            spike_latency_ms=150.0,
            spike_every_n=4,
            fail_every_n=5,
        )
    )
    quota = AiQuotaTracker()
    tenants = [f"10000000-1111-4111-8111-{str(i).zfill(12)}" for i in range(1, 6)]
    for tid in tenants:
        quota.set_policy(
            TenantQuotaPolicy(
                tenant_id=tid,
                external_ai_enabled=True,
                monthly_doc_quota=50,
                daily_hard_budget_usd=Decimal("5.00"),
                per_document_cost_cap_usd=Decimal("0.05"),
            )
        )

    pipeline = ExtractionPipeline(
        quota_tracker=quota,
        circuit_breaker=CircuitBreaker(failure_threshold=3, recovery_timeout_seconds=30.0),
        external_ai=PaidExternalOcrLlmAdapter(provider_fn=mock_provider),
        logger=StructuredLogger(service="ledgera-worker-bench", sink=lambda _: None),
    )

    # 200 belge karma profili:
    # 100 UBL XML (Tier 1) + 30 mükerrer XML (Tier 0 cache) + 40 Dijital PDF (Tier 2)
    # + 20 Yerel OCR (Tier 3) + 10 Düşük Güvenli Görsel (Tier 4 mock)
    workload: list[tuple[str, str, str, bytes]] = []
    cached_xml_samples: list[tuple[str, bytes]] = []

    for i in range(100):
        tid = tenants[i % len(tenants)]
        xml_bytes = make_ubl_xml(f"SYN2026XML{i:05d}")
        workload.append((tid, f"xml-{i}", "application/xml", xml_bytes))
        if i < 30:
            cached_xml_samples.append((tid, xml_bytes))

    for i, (tid, xml_bytes) in enumerate(cached_xml_samples):
        workload.append((tid, f"cache-{i}", "application/xml", xml_bytes))

    for i in range(40):
        tid = tenants[i % len(tenants)]
        workload.append((tid, f"pdf-{i}", "application/pdf", make_digital_pdf(f"SYN2026PDF{i:05d}")))

    for i in range(20):
        tid = tenants[i % len(tenants)]
        workload.append((tid, f"ocr-{i}", "image/png", make_scanned_png(f"SYN2026OCR{i:05d}", low_conf=False)))

    for i in range(10):
        tid = tenants[i % len(tenants)]
        workload.append((tid, f"ai-{i}", "image/png", make_scanned_png(f"SYN2026AI{i:05d}", low_conf=True)))

    latencies_ms: list[float] = []
    tier_latencies_ms: dict[int, list[float]] = {0: [], 1: [], 2: [], 3: [], 4: []}

    t_start = time.perf_counter()
    for idx, (tid, doc_id, mime, raw_bytes) in enumerate(workload):
        t0 = time.perf_counter()
        res = pipeline.process(
            tenant_id=tid,
            company_id=f"20000000-1111-4111-8111-{str((idx % 5) + 1).zfill(12)}",
            document_id=doc_id,
            correlation_id=f"bench-{idx:04d}",
            mime_type=mime,
            file_bytes=raw_bytes,
            company_tax_number="1111111111",
        )
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        latencies_ms.append(elapsed_ms)
        tier_latencies_ms.setdefault(res.selected_tier, []).append(elapsed_ms)
    total_sec = time.perf_counter() - t_start

    snap = pipeline.metrics.snapshot()
    return {
        "totalDocuments": len(workload),
        "elapsedSeconds": round(total_sec, 4),
        "throughputDocsPerSec": round(len(workload) / max(0.0001, total_sec), 2),
        "projectedDocsPerHourSingleCore": int(round((len(workload) / max(0.0001, total_sec)) * 3600)),
        "latencyMs": {
            "p50": pct(latencies_ms, 0.50),
            "p95": pct(latencies_ms, 0.95),
            "p99": pct(latencies_ms, 0.99),
        },
        "tierLatencyP95Ms": {str(k): pct(v, 0.95) for k, v in sorted(tier_latencies_ms.items())},
        "metricsSnapshot": snap,
        "mockFaultStats": {
            "totalCalls": mock_provider.stats.total_calls,
            "succeededCalls": mock_provider.stats.succeeded_calls,
            "injected5xxFailures": mock_provider.stats.injected_5xx_failures,
            "injectedTimeouts": mock_provider.stats.injected_timeouts,
        },
    }


def run_fairness_and_autoscale_benchmark() -> dict:
    scheduler = TenantFairPriorityScheduler(
        max_global_concurrency=8,
        max_per_tenant_concurrency=2,
        max_total_queued=2000,
        max_per_tenant_queued=500,
    )
    # Noisy neighbor Tenant-1: 200 toplu belge
    for i in range(200):
        scheduler.enqueue(
            ScheduledWorkItem(
                item_id=f"t1-bulk-{i}",
                tenant_id="tenant-noisy-1",
                company_id="comp-1",
                document_id=f"doc-n1-{i}",
                priority=PRIORITY_BULK,
                enqueued_at_ms=0.0,
            )
        )
    # Normal Tenant-2..5: her biri 10 etkileşimli belge
    for t_idx in range(2, 6):
        for j in range(10):
            scheduler.enqueue(
                ScheduledWorkItem(
                    item_id=f"t{t_idx}-int-{j}",
                    tenant_id=f"tenant-normal-{t_idx}",
                    company_id=f"comp-{t_idx}",
                    document_id=f"doc-t{t_idx}-{j}",
                    priority=PRIORITY_INTERACTIVE,
                    enqueued_at_ms=10.0 + j * 15.0,
                )
            )

    clock_ms = 15.0
    in_flight: list[tuple[float, str]] = []
    while scheduler.total_queued > 0 or in_flight:
        still = []
        for finish_ms, item_id in in_flight:
            if finish_ms <= clock_ms:
                scheduler.complete(item_id)
            else:
                still.append((finish_ms, item_id))
        in_flight = still

        while True:
            disp = scheduler.dispatch_next(clock_ms)
            if disp is None:
                break
            in_flight.append((clock_ms + 25.0, disp.item.item_id))
        clock_ms += 5.0

    fairness = scheduler.fairness_snapshot()
    autoscale_samples = {
        pool: {
            "peakDecision": evaluate_worker_autoscale(
                policy,
                current_replicas=policy.min_replicas,
                queue_depth=policy.target_queue_depth_per_replica * 4,
                queue_lag_p95_ms=policy.target_lag_p95_ms * 1.5,
                seconds_since_last_scale=300,
            ).__dict__,
            "idleDecision": evaluate_worker_autoscale(
                policy,
                current_replicas=min(policy.max_replicas, policy.min_replicas + 2),
                queue_depth=0,
                queue_lag_p95_ms=0.0,
                seconds_since_last_scale=policy.scale_down_cooldown_seconds + 10,
            ).__dict__,
        }
        for pool, policy in DEFAULT_AUTOSCALE_POLICIES.items()
    }
    return {"fairness": fairness, "autoscale": autoscale_samples}


def main() -> None:
    os.environ.setdefault("APP_ENV", "test")
    extraction_report = run_extraction_mix_benchmark()
    fairness_report = run_fairness_and_autoscale_benchmark()
    max_rss_kb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    output = {
        "workerPeakRssMb": round(max_rss_kb / 1024.0, 2),
        "extractionMix": extraction_report,
        "fairnessAndAutoscale": fairness_report,
    }
    print(json.dumps(output, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
