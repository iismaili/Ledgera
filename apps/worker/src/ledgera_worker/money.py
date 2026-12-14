"""Tek dönüşüm sınırlı Decimal para aritmetiği modülü (ADR-0007).

TypeScript `@ledgera/money` paketi ile birebir aynı ölçek ve yuvarlama kurallarını uygular:
- Kuruş ölçeği: 2 ondalık basamak (`0.01`), `ROUND_HALF_UP`
- Oran / birim fiyat ölçeği: 6 ondalık basamak (`0.000001`), `ROUND_HALF_UP`
- IEEE-754 `float` girişi kesinlikle reddedilir.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP, localcontext

AMOUNT_QUANT = Decimal("0.01")
RATE_QUANT = Decimal("0.000001")
DECIMAL_STRING_RE = re.compile(r"^[+-]?(?:\d+\.?\d*|\.\d+)$")
CURRENCY_RE = re.compile(r"^[A-Z]{3}$")


class MoneyError(ValueError):
    """Parasal doğrulama veya aritmetik kural ihlali."""


def _parse_strict_decimal(raw: str) -> Decimal:
    if not isinstance(raw, str):
        raise MoneyError(
            "Parasal değer yalnızca ondalık string olarak verilebilir; float/int doğrudan yasaktır."
        )
    trimmed = raw.strip()
    if not trimmed or not DECIMAL_STRING_RE.match(trimmed):
        raise MoneyError(f'Geçersiz ondalık tutar biçimi: "{raw}"')
    try:
        value = Decimal(trimmed)
    except InvalidOperation as exc:
        raise MoneyError(f'Ondalık değer ayrıştırılamadı: "{raw}"') from exc
    if not value.is_finite():
        raise MoneyError(f'Sonlu olmayan değer reddedildi: "{raw}"')
    return value


@dataclass(frozen=True)
class Money:
    amount: Decimal
    currency: str = "TRY"

    def __post_init__(self) -> None:
        if not CURRENCY_RE.match(self.currency):
            raise MoneyError(f"Geçersiz ISO-4217 para birimi kodu: {self.currency}")
        if not isinstance(self.amount, Decimal) or not self.amount.is_finite():
            raise MoneyError("Money.amount sonlu bir Decimal olmalıdır.")
        quantized = self.amount.quantize(AMOUNT_QUANT, rounding=ROUND_HALF_UP)
        object.__setattr__(self, "amount", quantized)

    @classmethod
    def from_string(cls, raw: str, currency: str = "TRY") -> Money:
        return cls(_parse_strict_decimal(raw), currency)

    @classmethod
    def zero(cls, currency: str = "TRY") -> Money:
        return cls(Decimal("0.00"), currency)

    def _assert_same_currency(self, other: Money) -> None:
        if self.currency != other.currency:
            raise MoneyError(
                f"Farklı para birimleri doğrudan işlenemez: {self.currency} vs {other.currency}"
            )

    def add(self, other: Money) -> Money:
        self._assert_same_currency(other)
        with localcontext() as ctx:
            ctx.prec = 28
            return Money(self.amount + other.amount, self.currency)

    def subtract(self, other: Money) -> Money:
        self._assert_same_currency(other)
        with localcontext() as ctx:
            ctx.prec = 28
            return Money(self.amount - other.amount, self.currency)

    def multiply_by_rate(self, rate_string: str) -> Money:
        rate = _parse_strict_decimal(rate_string)
        with localcontext() as ctx:
            ctx.prec = 28
            return Money(self.amount * rate, self.currency)

    def to_fixed(self) -> str:
        return format(self.amount, "f")

    def is_zero(self) -> bool:
        return self.amount == Decimal("0.00")

    def is_negative(self) -> bool:
        return self.amount < Decimal("0.00")


def normalize_rate_string(raw: str) -> str:
    value = _parse_strict_decimal(raw)
    return format(value.quantize(RATE_QUANT, rounding=ROUND_HALF_UP), "f")


def check_journal_balance(
    lines: list[tuple[Money, Money]], currency: str = "TRY"
) -> tuple[bool, Money, Money, Money]:
    """(balanced, total_debit, total_credit, difference) döndürür."""
    total_debit = Money.zero(currency)
    total_credit = Money.zero(currency)
    for debit, credit in lines:
        if debit.is_negative() or credit.is_negative():
            raise MoneyError("Yevmiye satırında negatif borç veya alacak tutarı olamaz.")
        if not debit.is_zero() and not credit.is_zero():
            raise MoneyError("Tek bir yevmiye satırında hem borç hem alacak aynı anda dolu olamaz.")
        total_debit = total_debit.add(debit)
        total_credit = total_credit.add(credit)

    diff = total_debit.subtract(total_credit)
    return (diff.is_zero() and not total_debit.is_zero(), total_debit, total_credit, diff)
