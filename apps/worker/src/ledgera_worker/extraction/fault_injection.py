"""Yük ve dayanıklılık testleri için sahte (mock) dış OCR/AI sağlayıcı ve hata/gecikme enjeksiyonu.

Kural (.agents/rules/ai-cost.md & testing.md):
- Yük/soak/unit testlerinde ASLA gerçek ücretli OCR/LLM API'si çağrılmaz.
- Gecikme, timeout, 5xx ve sağlayıcı kesintileri deterministik olarak simüle edilir.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable

from ledgera_worker.extraction.interfaces import PagePayload, TransientProviderError
from ledgera_worker.extraction.pdf_text_extractor import parse_turkish_document_text


@dataclass(frozen=True)
class FaultInjectionProfile:
    base_latency_ms: float = 15.0
    spike_latency_ms: float = 180.0
    spike_every_n: int = 0
    fail_every_n: int = 0
    timeout_every_n: int = 0
    outage_start_call: int = 0
    outage_end_call: int = 0
    sleep_real_time: bool = False


@dataclass
class FaultInjectionStats:
    total_calls: int = 0
    succeeded_calls: int = 0
    injected_5xx_failures: int = 0
    injected_timeouts: int = 0
    injected_outage_failures: int = 0
    simulated_latencies_ms: list[float] = field(default_factory=list)


class FaultInjectingMockExternalProvider:
    """PaidExternalOcrLlmAdapter.provider_fn arayüzüyle uyumlu sahte hata/gecikme enjektörü."""

    def __init__(
        self,
        profile: FaultInjectionProfile | None = None,
        *,
        sleep_fn: Callable[[float], None] | None = None,
    ) -> None:
        self.profile = profile or FaultInjectionProfile()
        self._sleep_fn = sleep_fn
        self.stats = FaultInjectionStats()

    def __call__(
        self,
        pages: tuple[PagePayload, ...],
        requested_fields: tuple[str, ...],
        _user_payload: str,
    ) -> dict[str, tuple[str | None, str, int]]:
        self.stats.total_calls += 1
        call_no = self.stats.total_calls

        latency_ms = self.profile.base_latency_ms
        if self.profile.spike_every_n > 0 and (call_no % self.profile.spike_every_n == 0):
            latency_ms = self.profile.spike_latency_ms
        self.stats.simulated_latencies_ms.append(latency_ms)

        if self.profile.sleep_real_time and self._sleep_fn is not None:
            self._sleep_fn(latency_ms / 1000.0)

        if (
            self.profile.outage_start_call > 0
            and self.profile.outage_start_call <= call_no <= self.profile.outage_end_call
        ):
            self.stats.injected_outage_failures += 1
            raise TransientProviderError("MOCK_EXTERNAL_PROVIDER_OUTAGE_503")

        if self.profile.timeout_every_n > 0 and (call_no % self.profile.timeout_every_n == 0):
            self.stats.injected_timeouts += 1
            raise TransientProviderError("MOCK_EXTERNAL_PROVIDER_TIMEOUT_504")

        if self.profile.fail_every_n > 0 and (call_no % self.profile.fail_every_n == 0):
            self.stats.injected_5xx_failures += 1
            raise TransientProviderError("MOCK_EXTERNAL_PROVIDER_ERROR_502")

        excerpt = "\n".join(p.text_hint or "" for p in pages)
        parsed = parse_turkish_document_text(
            excerpt.replace("[LOW_CONF]", "").replace("[BLUR]", ""),
            page=pages[0].page_number if pages else 1,
            extractor_name="mock_fault_injected_ai",
            tier=4,
            base_confidence="0.9300",
        )
        self.stats.succeeded_calls += 1
        return {
            field_name: (
                parsed[field_name].value if field_name in parsed else None,
                "0.9300" if field_name in parsed else "0.0000",
                pages[0].page_number if pages else 1,
            )
            for field_name in requested_fields
        }
