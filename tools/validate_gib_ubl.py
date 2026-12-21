#!/usr/bin/env python3
"""Ledgera CI GİB UBL-TR 1.2 şema ve şematron doğrulama betiği.

Kullanım:
    python3 -I tools/validate_gib_ubl.py
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKER_SRC = ROOT / "apps" / "worker" / "src"
if str(WORKER_SRC) not in sys.path:
    sys.path.insert(0, str(WORKER_SRC))

from ledgera_worker.validation import GIB_SCHEMATRON_VERSION, validate_gib_ubl_xml  # noqa: E402


def main() -> int:
    gib_dir = ROOT / "fixtures" / "gib"
    synthetic_dir = ROOT / "fixtures" / "synthetic" / "ubl"

    gib_files = sorted(gib_dir.glob("*.xml")) if gib_dir.is_dir() else []
    syn_files = sorted(synthetic_dir.glob("*.xml")) if synthetic_dir.is_dir() else []

    if not gib_files:
        print("HATA: fixtures/gib altında doğrulanacak sentetik GİB XML dosyası bulunamadı.")
        return 1

    failures = 0
    print(f"Ledgera GİB UBL-TR Şematron Kontrolü ({GIB_SCHEMATRON_VERSION})")

    for path in gib_files:
        report = validate_gib_ubl_xml(path.read_bytes(), strict_tax_checksum=True)
        rel = path.relative_to(ROOT)
        if report.valid:
            print(f"  [OK]   {rel} ({report.root_type}, ID={report.document_id})")
        else:
            failures += 1
            print(f"  [FAIL] {rel} ({report.error_count} hata):")
            for issue in report.issues:
                print(f"         - {issue.rule_id} [{issue.severity}] {issue.xpath}: {issue.message}")

    # Mevcut FAZ-03 sentetik fixture'larında yapısal+mutabakat kontrolü (placeholder VKN hariç)
    for path in syn_files:
        report = validate_gib_ubl_xml(path.read_bytes(), strict_tax_checksum=False)
        rel = path.relative_to(ROOT)
        if report.valid:
            print(f"  [OK]   {rel} (sentetik yapı+mutabakat, {report.root_type})")
        else:
            failures += 1
            print(f"  [FAIL] {rel} ({report.error_count} hata):")
            for issue in report.issues:
                print(f"         - {issue.rule_id} [{issue.severity}] {issue.xpath}: {issue.message}")

    if failures > 0:
        print(f"HATA: {failures} dosya GİB UBL-TR şema/şematron kontrolünden geçemedi.")
        return 1

    print(
        f"TAMAM: {len(gib_files)} strict GİB + {len(syn_files)} sentetik UBL-TR belgesi doğrulandı."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
