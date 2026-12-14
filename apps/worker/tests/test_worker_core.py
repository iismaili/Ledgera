"""Ledgera Python worker çekirdek birim testleri (standart unittest + pytest uyumlu)."""

from __future__ import annotations

import json
import unittest

from ledgera_worker.celery_app import healthcheck
from ledgera_worker.config import WorkerConfigError, load_worker_config
from ledgera_worker.contracts import EnvelopeValidationError, parse_event_envelope
from ledgera_worker.logger import REDACTED, StructuredLogger
from ledgera_worker.money import (
    Money,
    MoneyError,
    check_journal_balance,
    normalize_rate_string,
)


class WorkerMoneyTests(unittest.TestCase):
    def test_decimal_precision_and_round_half_up(self) -> None:
        total = Money.from_string("0.10").add(Money.from_string("0.20"))
        self.assertEqual(total.to_fixed(), "0.30")
        self.assertEqual(Money.from_string("10.005").to_fixed(), "10.01")
        self.assertEqual(Money.from_string("10.004").to_fixed(), "10.00")
        self.assertEqual(Money.from_string("123.45").multiply_by_rate("0.18").to_fixed(), "22.22")
        self.assertEqual(normalize_rate_string("0.2"), "0.200000")

    def test_rejects_float_and_invalid_inputs(self) -> None:
        with self.assertRaises(MoneyError):
            Money.from_string(10.5)  # type: ignore[arg-type]
        with self.assertRaises(MoneyError):
            Money.from_string("NaN")
        with self.assertRaises(MoneyError):
            Money.from_string("1e5")
        with self.assertRaises(MoneyError):
            Money.from_string("100.00", "TRY").add(Money.from_string("100.00", "EUR"))

    def test_journal_balance_invariant(self) -> None:
        balanced, debit, credit, diff = check_journal_balance(
            [
                (Money.from_string("1000.00"), Money.zero()),
                (Money.from_string("200.00"), Money.zero()),
                (Money.zero(), Money.from_string("1200.00")),
            ]
        )
        self.assertTrue(balanced)
        self.assertEqual(debit.to_fixed(), "1200.00")
        self.assertEqual(credit.to_fixed(), "1200.00")
        self.assertTrue(diff.is_zero())

        unbalanced, _, _, diff2 = check_journal_balance(
            [
                (Money.from_string("100.00"), Money.zero()),
                (Money.zero(), Money.from_string("99.99")),
            ]
        )
        self.assertFalse(unbalanced)
        self.assertEqual(diff2.to_fixed(), "0.01")


class WorkerConfigTests(unittest.TestCase):
    def _base_env(self, **overrides: str) -> dict[str, str]:
        env = {
            "APP_ENV": "development",
            "DATA_RESIDENCY_REGION": "tr-istanbul",
            "LOG_LEVEL": "info",
            "RABBITMQ_URL": "amqp://ledgera:localpass@127.0.0.1:5672/ledgera",
            "DATABASE_URL": "postgresql://ledgera:localpass@127.0.0.1:5432/ledgera_dev",
            "S3_ENDPOINT": "http://127.0.0.1:9000",
            "S3_BUCKET_DOCUMENTS": "ledgera-documents-dev",
            "S3_BUCKET_QUARANTINE": "ledgera-quarantine-dev",
            "EXTERNAL_AI_ENABLED": "false",
        }
        env.update(overrides)
        return env

    def test_loads_valid_dev_config(self) -> None:
        cfg = load_worker_config(self._base_env())
        self.assertEqual(cfg.app_env, "development")
        self.assertFalse(cfg.external_ai_enabled)

    def test_enforces_tls_and_tr_residency_in_production(self) -> None:
        with self.assertRaises(WorkerConfigError):
            load_worker_config(
                self._base_env(
                    APP_ENV="production",
                    DATA_RESIDENCY_REGION="eu-central-1",
                    RABBITMQ_URL="amqps://u:secretpass123@mq.tr.internal:5671/ledgera",
                    S3_ENDPOINT="https://s3.tr.internal",
                )
            )
        cfg = load_worker_config(
            self._base_env(
                APP_ENV="production",
                DATA_RESIDENCY_REGION="tr-istanbul",
                RABBITMQ_URL="amqps://u:strongpass123@mq.tr.internal:5671/ledgera",
                DATABASE_URL="postgresql://u:strongpass123@db.tr.internal:5432/ledgera",
                S3_ENDPOINT="https://s3.tr.internal",
            )
        )
        self.assertEqual(cfg.data_residency_region, "tr-istanbul")


class WorkerLoggerAndContractTests(unittest.TestCase):
    def test_logger_redacts_secrets_and_drops_unknown_fields(self) -> None:
        lines: list[str] = []
        log = StructuredLogger(sink=lines.append)
        log.info(
            "Belge işlendi email test@example.com iban TR330006100519786457841326 Bearer abc.def.ghi",
            {
                "correlationId": "corr-worker-1",
                "tenantId": "ten-1",
                "ocrText": "Gizli fatura metni",
                "tckn": "11111111110",
                "unlistedField": "drop-me",
            },
        )
        entry = json.loads(lines[0])
        self.assertNotIn("test@example.com", entry["message"])
        self.assertNotIn("TR330006100519786457841326", entry["message"])
        self.assertNotIn("abc.def.ghi", entry["message"])
        self.assertEqual(entry["meta"]["ocrText"], REDACTED)
        self.assertEqual(entry["meta"]["tckn"], REDACTED)
        self.assertNotIn("unlistedField", entry["meta"])

    def test_validates_event_envelope_and_health(self) -> None:
        envelope = parse_event_envelope(
            {
                "schemaVersion": "1.0",
                "messageId": "11111111-1111-4111-8111-111111111111",
                "eventType": "document.parse.requested.v1",
                "occurredAt": "2026-12-14T12:00:00Z",
                "correlationId": "corr-envelope-01",
                "idempotencyKey": "tenant1:doc1:parse:v1",
                "tenantId": "22222222-2222-4222-8222-222222222222",
                "companyId": "33333333-3333-4333-8333-333333333333",
                "actorUserId": "44444444-4444-4444-8444-444444444444",
                "payload": {"documentId": "55555555-5555-4555-8555-555555555555"},
            }
        )
        self.assertEqual(envelope.event_type, "document.parse.requested.v1")
        self.assertEqual(healthcheck()["status"], "ok")

        with self.assertRaises(EnvelopeValidationError):
            parse_event_envelope({"schemaVersion": "2.0"})


if __name__ == "__main__":
    unittest.main()
