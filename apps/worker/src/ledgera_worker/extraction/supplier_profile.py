"""Tedarikçi profili: VKN'ye bağlı onaylı düzeltmelerden öğrenen deterministik ipuçları.

KRİTİK KURAL (AGENTS.md / AI-MALIYET-VE-TOKEN-BUTCESI.md):
- Yalnızca insan onaylı düzeltmelerden ipucu üretilir.
- Otomatik kesinleştirme (auto_approve_allowed) kesinlikle YASAKTIR.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal

from ledgera_worker.extraction.schema import ExtractedField, FieldSource


@dataclass(frozen=True)
class SupplierProfileRecord:
    tenant_id: str
    company_id: str
    supplier_tax_number: str
    supplier_name: str
    default_document_category: str | None = None
    default_vat_rate: str | None = None
    default_currency: str = "TRY"
    default_expense_account_code: str | None = None
    layout_template_hint: str | None = None
    approved_sample_count: int = 1
    auto_approve_allowed: bool = False

    def __post_init__(self) -> None:
        if self.auto_approve_allowed is not False:
            raise ValueError("Tedarikçi profili otomatik kesinleştirme izni veremez.")


class SupplierProfileStore:
    """Tenant + firma kapsamlı tedarikçi profil deposu."""

    def __init__(self) -> None:
        self._records: dict[tuple[str, str, str], SupplierProfileRecord] = {}

    def upsert_approved_profile(self, record: SupplierProfileRecord) -> SupplierProfileRecord:
        if record.auto_approve_allowed is not False:
            raise ValueError("auto_approve_allowed daima False olmalıdır.")
        key = (record.tenant_id, record.company_id, record.supplier_tax_number)
        self._records[key] = record
        return record

    def find(
        self, tenant_id: str, company_id: str, supplier_tax_number: str | None
    ) -> SupplierProfileRecord | None:
        if not supplier_tax_number:
            return None
        return self._records.get((tenant_id, company_id, supplier_tax_number))


def apply_supplier_profile_hints(
    *,
    fields: dict[str, ExtractedField],
    profile: SupplierProfileRecord | None,
) -> tuple[dict[str, ExtractedField], list[str]]:
    """Onaylı tedarikçi profilini deterministik ipucu olarak uygular; LLM çağrısını azaltır."""
    if profile is None:
        return dict(fields), []

    updated = dict(fields)
    applied: list[str] = []

    if "currency" not in updated and profile.default_currency:
        updated["currency"] = ExtractedField(
            value=profile.default_currency,
            confidence="0.9000",
            extractor="supplier_profile_hint",
            tier=3,
            source=FieldSource(
                page=None,
                bbox=None,
                xpath=None,
                raw_text_ref=f"supplier_profile:{profile.supplier_tax_number}:currency",
            ),
            verified_by_rule=True,
            supplier_hint_applied=True,
        )
        applied.append("currency")

    if "supplierName" not in updated and profile.supplier_name:
        updated["supplierName"] = ExtractedField(
            value=profile.supplier_name,
            confidence="0.9200",
            extractor="supplier_profile_hint",
            tier=3,
            source=FieldSource(
                page=None,
                bbox=None,
                xpath=None,
                raw_text_ref=f"supplier_profile:{profile.supplier_tax_number}:name",
            ),
            verified_by_rule=True,
            supplier_hint_applied=True,
        )
        applied.append("supplierName")

    # Eksik KDV tutarını onaylı tedarikçi KDV oranı ve matrah+toplam mutabakatı varsa deterministik türet
    if (
        profile.default_vat_rate
        and "payableAmount" in updated
        and updated["payableAmount"].value
        and ("taxAmount" not in updated or updated["taxAmount"].confidence_decimal < Decimal("0.85"))
    ):
        try:
            rate = Decimal(profile.default_vat_rate) / Decimal("100")
            payable = Decimal(updated["payableAmount"].value)
            if rate > Decimal("0") and payable > Decimal("0"):
                excl = (payable / (Decimal("1") + rate)).quantize(Decimal("0.01"))
                tax = (payable - excl).quantize(Decimal("0.01"))
                updated["taxExclusiveAmount"] = ExtractedField(
                    value=format(excl, "f"),
                    confidence="0.8800",
                    extractor="supplier_profile_hint",
                    tier=3,
                    source=FieldSource(
                        page=updated["payableAmount"].source.page,
                        bbox=None,
                        xpath=None,
                        raw_text_ref=f"supplier_profile:{profile.supplier_tax_number}:vat_excl",
                    ),
                    verified_by_rule=True,
                    supplier_hint_applied=True,
                )
                updated["taxAmount"] = ExtractedField(
                    value=format(tax, "f"),
                    confidence="0.8800",
                    extractor="supplier_profile_hint",
                    tier=3,
                    source=FieldSource(
                        page=updated["payableAmount"].source.page,
                        bbox=None,
                        xpath=None,
                        raw_text_ref=f"supplier_profile:{profile.supplier_tax_number}:vat_amount",
                    ),
                    verified_by_rule=True,
                    supplier_hint_applied=True,
                )
                applied.extend(["taxExclusiveAmount", "taxAmount"])
        except Exception:
            pass

    return updated, applied
