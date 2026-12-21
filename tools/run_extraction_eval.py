#!/usr/bin/env python3
"""FAZ-07 sentetik belge çıkarım değerlendirme koşucusu (.agents/skills/extraction-eval/SKILL.md).

Yalnızca `fixtures/eval/` altındaki sentetik/anonim etiketli örnekleri sahte maliyet sayacıyla
çalıştırır; belge içeriği veya kişisel veri olmadan `docs/eval/<tarih>.md` raporu üretir.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
WORKER_SRC = REPO_ROOT / "apps" / "worker" / "src"
if str(WORKER_SRC) not in sys.path:
    sys.path.insert(0, str(WORKER_SRC))

from ledgera_worker.extraction import (  # noqa: E402
    AiQuotaTracker,
    ExtractionMetricsCollector,
    ExtractionPipeline,
    PagePayload,
    PaidExternalOcrLlmAdapter,
    SupplierProfileRecord,
    SupplierProfileStore,
    TenantQuotaPolicy,
    reconcile_monetary_fields,
)
from ledgera_worker.logger import StructuredLogger  # noqa: E402

EVAL_TENANT_ID = "a1b2c3d4-7777-4777-8777-a1b2c3d4e5f0"
EVAL_COMPANY_ID = "c3d4e5f6-7777-4777-8777-c3d4e5f6a7b0"


def _make_text_pdf(lines: list[str]) -> bytes:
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


def _materialize_sample(
    sample: dict[str, object],
    resolved_cache: dict[str, tuple[bytes, tuple[PagePayload, ...]]],
) -> tuple[bytes, tuple[PagePayload, ...]]:
    if "repeatSampleId" in sample:
        return resolved_cache[str(sample["repeatSampleId"])]

    if "fixtureRelativePath" in sample:
        raw = (REPO_ROOT / str(sample["fixtureRelativePath"])).read_bytes()
        if "salt" in sample:
            # XML yorumu olarak salt ekle: ayrı içerik hash'i, geçerli XML
            raw = raw + f"\n<!-- {sample['salt']} -->\n".encode("utf-8")
        return raw, ()

    if "embedUblFromRelativePath" in sample:
        ubl = (REPO_ROOT / str(sample["embedUblFromRelativePath"])).read_bytes()
        return b"%PDF-1.4\n%embedded_ubl\n" + ubl + b"\n%%EOF\n", ()

    if "syntheticPdfLines" in sample:
        lines = [str(x) for x in sample["syntheticPdfLines"]]  # type: ignore[union-attr]
        return _make_text_pdf(lines), ()

    if "syntheticImagePages" in sample:
        raw_pages = sample["syntheticImagePages"]  # type: ignore[assignment]
        pages: list[PagePayload] = []
        hash_parts: list[bytes] = []
        for p in raw_pages:  # type: ignore[union-attr]
            hint = str(p.get("textHint", ""))
            stub = (
                b"\x89PNG\r\n\x1a\n"
                + f"{sample['sampleId']}:p{p['pageNumber']}:{hint}".encode("utf-8")
            )
            hash_parts.append(stub)
            pages.append(
                PagePayload(
                    page_number=int(p["pageNumber"]),
                    text_hint=hint,
                    image_bytes=stub,
                    width=int(p.get("width", 1200)),
                    height=int(p.get("height", 1600)),
                    dpi=int(p.get("dpi", 240)),
                    deskew_angle_deg=str(p.get("deskewAngleDeg", "0.0")),
                )
            )
        return b"".join(hash_parts), tuple(pages)

    raise ValueError(f"Desteklenmeyen eval örneği: {sample.get('sampleId')}")


def run_eval(dataset_path: Path, report_path: Path) -> dict[str, object]:
    data = json.loads(dataset_path.read_text(encoding="utf-8"))
    if data.get("syntheticOnly") is not True:
        raise RuntimeError("Değerlendirme kümesi syntheticOnly=true olmalıdır.")

    profiles = SupplierProfileStore()
    for sp in data.get("approvedSupplierProfiles", []):
        profiles.upsert_approved_profile(
            SupplierProfileRecord(
                tenant_id=EVAL_TENANT_ID,
                company_id=EVAL_COMPANY_ID,
                supplier_tax_number=sp["supplierTaxNumber"],
                supplier_name=sp["supplierName"],
                default_document_category=sp.get("defaultDocumentCategory"),
                default_vat_rate=sp.get("defaultVatRate"),
                default_currency=sp.get("defaultCurrency", "TRY"),
                default_expense_account_code=sp.get("defaultExpenseAccountCode"),
                auto_approve_allowed=False,
            )
        )

    quota = AiQuotaTracker()
    quota.set_policy(
        TenantQuotaPolicy(
            tenant_id=EVAL_TENANT_ID,
            external_ai_enabled=True,
            monthly_doc_quota=1000,
            daily_hard_budget_usd=Decimal("50.00"),
        )
    )
    metrics = ExtractionMetricsCollector()
    ext_adapter = PaidExternalOcrLlmAdapter()
    pipeline = ExtractionPipeline(
        supplier_profiles=profiles,
        quota_tracker=quota,
        external_ai=ext_adapter,
        metrics=metrics,
        logger=StructuredLogger(sink=lambda _line: None),
    )

    quality_counts: Counter[str] = Counter()
    field_stats: dict[str, dict[str, int]] = defaultdict(
        lambda: {"total": 0, "exact": 0, "missing_or_wrong": 0, "low_conf": 0}
    )
    category_exact = 0
    direction_exact = 0
    tier_exact = 0
    reconciliation_total = 0
    reconciliation_ok_count = 0
    resolved_cache: dict[str, tuple[bytes, tuple[PagePayload, ...]]] = {}
    sample_rows: list[dict[str, object]] = []

    samples = data["samples"]
    for idx, sample in enumerate(samples, start=1):
        sid = str(sample["sampleId"])
        bucket = str(sample["qualityBucket"])
        quality_counts[bucket] += 1
        file_bytes, pages = _materialize_sample(sample, resolved_cache)
        resolved_cache[sid] = (file_bytes, pages)

        doc_id = f"e5f6a7b8-7777-4777-8777-{idx:012d}"
        res = pipeline.process(
            tenant_id=EVAL_TENANT_ID,
            company_id=EVAL_COMPANY_ID,
            document_id=doc_id,
            correlation_id=f"corr-eval-{idx:04d}",
            mime_type=str(sample["mimeType"]),
            file_bytes=file_bytes,
            company_tax_number=str(sample.get("companyTaxNumber", data["companyTaxNumber"])),
            pages=pages,
            content_hash=hashlib.sha256(file_bytes).hexdigest(),
        )

        exp = sample["expected"]
        if res.document_category == exp["documentCategory"]:
            category_exact += 1
        if res.invoice_direction == exp["invoiceDirection"]:
            direction_exact += 1
        if res.selected_tier == exp["expectedTier"]:
            tier_exact += 1

        if res.document_category != "DESPATCH_ADVICE":
            reconciliation_total += 1
            rec_ok, _ = reconcile_monetary_fields(res.fields)
            if rec_ok:
                reconciliation_ok_count += 1

        for fname, expected_val in exp["fields"].items():
            st = field_stats[fname]
            st["total"] += 1
            got_field = res.fields.get(fname)
            if got_field is None or got_field.value != expected_val:
                st["missing_or_wrong"] += 1
            else:
                st["exact"] += 1
            if got_field is None or got_field.confidence_decimal < Decimal("0.8500"):
                st["low_conf"] += 1

        sample_rows.append(
            {
                "sampleId": sid,
                "bucket": bucket,
                "tier": res.selected_tier,
                "categoryMatch": res.document_category == exp["documentCategory"],
                "directionMatch": res.invoice_direction == exp["invoiceDirection"],
                "needsHumanReview": res.needs_human_review,
                "cacheHit": res.cost_metrics.cache_hit,
                "aiCalls": res.cost_metrics.ai_call_count,
                "tokens": res.cost_metrics.input_tokens + res.cost_metrics.output_tokens,
                "costUsd": res.cost_metrics.estimated_cost_usd,
                "durationMs": res.duration_ms,
            }
        )

    snap = metrics.snapshot()
    total_samples = len(samples)
    required_buckets = ("xml", "digital_pdf", "scan", "phone_photo", "thermal_receipt")
    missing_buckets = [b for b in required_buckets if quality_counts[b] == 0]

    # PII ve belge içeriği içermeyen Markdown değerlendirme raporu üret
    lines: list[str] = [
        f"# Belge Çıkarım Değerlendirme Raporu ({report_path.stem})",
        "",
        "> **Not:** Bu rapor yalnızca `fixtures/eval/dataset.json` içindeki sentetik/anonim etiketli örnekler ve sahte maliyet sayacı ile üretilmiştir; gerçek müşteri verisi, belge içeriği veya PII içermez.",
        "",
        "## 1. Değerlendirme Kümesi ve Kalite Dağılımı",
        "",
        f"- **Toplam koşum:** {total_samples} örnek (10 benzersiz sentetik belge + 2 önbellek tekrar koşumu)",
        f"- **Eksik belge kalite türü:** {', '.join(missing_buckets) if missing_buckets else 'Yok (tüm 5 kalite sınıfı kapsandı)'}",
        "",
        "| Kalite Sınıfı | Örnek Sayısı |",
        "|---|---:|",
    ]
    for b in required_buckets:
        lines.append(f"| `{b}` | {quality_counts[b]} |")

    rec_rate = (
        round((reconciliation_ok_count / reconciliation_total) * 100, 2)
        if reconciliation_total
        else 0.0
    )
    lines.extend(
        [
            "",
            "## 2. Özet Doğruluk ve Maliyet Metrikleri",
            "",
            "| Metrik | Ölçülen Değer |",
            "|---|---:|",
            f"| Belge türü sınıflandırma doğruluğu | {category_exact}/{total_samples} ({round(category_exact / total_samples * 100, 2)}%) |",
            f"| Fatura yönü / VKN eşleştirme doğruluğu | {direction_exact}/{total_samples} ({round(direction_exact / total_samples * 100, 2)}%) |",
            f"| Beklenen kademe eşleşmesi | {tier_exact}/{total_samples} ({round(tier_exact / total_samples * 100, 2)}%) |",
            f"| Tutar/vergi mutabakat başarısı | {reconciliation_ok_count}/{reconciliation_total} ({rec_rate}%) |",
            f"| İnsan incelemesine düşen belge oranı | {snap['humanReviewCount']}/{total_samples} ({round(snap['humanReviewRate'] * 100, 2)}%) |",
            f"| Önbellek isabet oranı (Kademe 0) | {snap['cacheHitCount']}/{total_samples} ({round(snap['cacheHitRate'] * 100, 2)}%) |",
            f"| Belge başına ortalama AI maliyeti (sahte sayaç) | `${snap['costUsdPerDoc']['avg']}` |",
            f"| Belge başına p95 AI maliyeti (sahte sayaç) | `${snap['costUsdPerDoc']['p95']}` |",
            f"| Toplam AI maliyeti (küme geneli) | `${snap['costUsdPerDoc']['total']}` |",
            f"| Belge başına ortalama / p95 token | {snap['tokensPerDoc']['avg']} / {snap['tokensPerDoc']['p95']} |",
            f"| İşleme süresi ortalama / p95 (ms) | {snap['durationMs']['avg']} / {snap['durationMs']['p95']} |",
            "",
            "## 3. Kademe Dağılımı (Tier 0–4)",
            "",
            "| Kademe | Yöntem | Belge Sayısı | Oran |",
            "|---:|---|---:|---:|",
        ]
    )
    tier_names = {
        "0": "Kademe 0 — Sonuç Önbelleği ($0)",
        "1": "Kademe 1 — UBL-TR XML Deterministik ($0)",
        "2": "Kademe 2 — PDF Metin Katmanı / Gömülü XML ($0)",
        "3": "Kademe 3 — Yerel OCR (PaddleOCR) + Tedarikçi Profili ($0 API)",
        "4": "Kademe 4 — Ücretli OCR/LLM (Yalnızca Eşik Altı Alanlar)",
    }
    for t_key in ("0", "1", "2", "3", "4"):
        cnt = snap["tierDistribution"][t_key]
        pct = round(cnt / total_samples * 100, 2) if total_samples else 0.0
        lines.append(f"| {t_key} | {tier_names[t_key]} | {cnt} | {pct}% |")

    lines.extend(
        [
            "",
            "## 4. Alan Bazlı Doğruluk Metrikleri",
            "",
            "| Alan | Örnek | Tam Eşleşme | Boş/Yanlış Oranı | Düşük Güvenli (<0.85) Oranı |",
            "|---|---:|---:|---:|---:|",
        ]
    )
    for fname in sorted(field_stats.keys()):
        st = field_stats[fname]
        tot = st["total"]
        exact_pct = round(st["exact"] / tot * 100, 2)
        err_pct = round(st["missing_or_wrong"] / tot * 100, 2)
        low_pct = round(st["low_conf"] / tot * 100, 2)
        lines.append(
            f"| `{fname}` | {tot} | {st['exact']}/{tot} ({exact_pct}%) | {err_pct}% | {low_pct}% |"
        )

    lines.extend(
        [
            "",
            "## 5. Örnek Bazlı Koşum Özeti (İçeriksiz / PII'sız)",
            "",
            "| Örnek ID | Kalite | Kademe | Kategori | Yön | İnceleme | Önbellek | AI Çağrı | Token | Maliyet (USD) | Süre (ms) |",
            "|---|---|---:|---|---|---|---|---:|---:|---:|---:|",
        ]
    )
    for row in sample_rows:
        lines.append(
            f"| `{row['sampleId']}` | `{row['bucket']}` | {row['tier']} | "
            f"{'OK' if row['categoryMatch'] else 'FAIL'} | "
            f"{'OK' if row['directionMatch'] else 'FAIL'} | "
            f"{'Evet' if row['needsHumanReview'] else 'Hayır'} | "
            f"{'Hit' if row['cacheHit'] else 'Miss'} | "
            f"{row['aiCalls']} | {row['tokens']} | `${row['costUsd']}` | {row['durationMs']} |"
        )

    zero_cost_count = sum(
        snap["tierDistribution"][k] for k in ("0", "1", "2", "3")
    )
    zero_cost_pct = round(zero_cost_count / total_samples * 100, 2) if total_samples else 0.0
    tier4_count = snap["tierDistribution"]["4"]
    lines.extend(
        [
            "",
            "## 6. Önceki Ölçümle Karşılaştırma ve Öneriler",
            "",
            "- **Karşılaştırma:** Bu rapor FAZ-07 ilk baz çizgisidir (baseline); önceki ölçüm yoktur. Sonraki prompt/OCR/çıkarım değişikliklerinde bu baz çizgiye göre gerileme kontrolü zorunludur.",
            f"- **Ölçüm bulgusu:** Sentetik karma kümede belgelerin **%{zero_cost_pct}'i ({zero_cost_count}/{total_samples})** Kademe 0–3 içinde `$0` harici AI maliyetiyle çözüldü; yalnızca düşük güvenli/bulanık {tier4_count} örnekte Kademe 4 hedefli alan çağrısı yapıldı ve ortalama belge başı maliyet `${snap['costUsdPerDoc']['avg']}` seviyesinde kaldı.",
            "- **Öneri:** Pilot (FAZ-15) aşamasında anonimleştirilmiş gerçek termal fiş ve telefon fotoğrafı kümesiyle Kademe 3/4 güven eşiği (`0.85`) yeniden kalibre edilmelidir.",
            "",
        ]
    )

    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text("\n".join(lines), encoding="utf-8")

    return {
        "totalSamples": total_samples,
        "categoryExact": category_exact,
        "directionExact": direction_exact,
        "tierExact": tier_exact,
        "reconciliationOk": reconciliation_ok_count,
        "reconciliationTotal": reconciliation_total,
        "metrics": snap,
        "reportPath": str(report_path),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Ledgera FAZ-07 sentetik çıkarım değerlendirme koşucusu")
    parser.add_argument(
        "--dataset",
        default=str(REPO_ROOT / "fixtures" / "eval" / "dataset.json"),
    )
    parser.add_argument(
        "--out",
        default=str(
            REPO_ROOT
            / "docs"
            / "eval"
            / f"{datetime.now(timezone.utc).strftime('%Y-%m-%d')}.md"
        ),
    )
    args = parser.parse_args()
    summary = run_eval(Path(args.dataset), Path(args.out))
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
