"""Kademe 0: Tenant + içerik hash + extractor/prompt sürümü anahtarlı sonuç önbelleği."""

from __future__ import annotations

from dataclasses import dataclass

from ledgera_worker.extraction.schema import ExtractionResult


@dataclass(frozen=True)
class CacheKey:
    tenant_id: str
    content_hash: str
    extractor_version: str
    prompt_version: str

    def as_storage_key(self) -> str:
        return (
            f"extract_cache:{self.tenant_id}:{self.content_hash}:"
            f"{self.extractor_version}:{self.prompt_version}"
        )


class ExtractionResultCache:
    """Aynı belgenin aynı tenant içinde ikinci kez ücretli OCR/LLM çağrısı üretmesini engeller."""

    def __init__(self) -> None:
        self._entries: dict[str, ExtractionResult] = {}
        self._hits: int = 0
        self._misses: int = 0

    def get(self, key: CacheKey) -> ExtractionResult | None:
        storage_key = key.as_storage_key()
        found = self._entries.get(storage_key)
        if found is None:
            self._misses += 1
            return None
        self._hits += 1
        return found

    def put(self, key: CacheKey, result: ExtractionResult) -> None:
        self._entries[key.as_storage_key()] = result

    @property
    def hits(self) -> int:
        return self._hits

    @property
    def misses(self) -> int:
        return self._misses

    @property
    def hit_rate(self) -> float:
        total = self._hits + self._misses
        if total == 0:
            return 0.0
        return round(self._hits / total, 4)
