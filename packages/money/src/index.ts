import { Decimal } from 'decimal.js';

export const MONEY_PRECISION = 28;
export const MONEY_AMOUNT_SCALE = 2;
export const MONEY_RATE_SCALE = 6;
export const DEFAULT_CURRENCY = 'TRY';

const CurrencyDecimal = Decimal.clone({
  precision: MONEY_PRECISION,
  rounding: Decimal.ROUND_HALF_UP,
});

const DECIMAL_STRING_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyError';
  }
}

export type CurrencyCode = string;

function assertValidCurrency(currency: string): CurrencyCode {
  if (!CURRENCY_CODE_RE.test(currency)) {
    throw new MoneyError(`Geçersiz ISO-4217 para birimi kodu: ${currency}`);
  }
  return currency;
}

function parseStrictDecimalString(raw: string): Decimal {
  if (typeof raw !== 'string') {
    throw new MoneyError(
      'Parasal değer yalnızca ondalık string olarak verilebilir; floating-point number yasaktır.',
    );
  }
  const trimmed = raw.trim();
  if (!trimmed || !DECIMAL_STRING_RE.test(trimmed)) {
    throw new MoneyError(`Geçersiz ondalık tutar biçimi: "${raw}"`);
  }
  const value = new CurrencyDecimal(trimmed);
  if (!value.isFinite()) {
    throw new MoneyError(`Sonlu olmayan parasal değer reddedildi: "${raw}"`);
  }
  return value;
}

export class Money {
  private readonly value: Decimal;
  public readonly currency: CurrencyCode;

  private constructor(value: Decimal, currency: CurrencyCode) {
    this.value = value.toDecimalPlaces(MONEY_AMOUNT_SCALE, Decimal.ROUND_HALF_UP);
    this.currency = assertValidCurrency(currency);
  }

  static fromString(raw: string, currency: CurrencyCode = DEFAULT_CURRENCY): Money {
    return new Money(parseStrictDecimalString(raw), currency);
  }

  static zero(currency: CurrencyCode = DEFAULT_CURRENCY): Money {
    return new Money(new CurrencyDecimal(0), currency);
  }

  static fromMinorUnits(minorUnits: bigint, currency: CurrencyCode = DEFAULT_CURRENCY): Money {
    if (typeof minorUnits !== 'bigint') {
      throw new MoneyError('fromMinorUnits yalnızca bigint kabul eder.');
    }
    const scaled = new CurrencyDecimal(minorUnits.toString()).div(100);
    return new Money(scaled, currency);
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new MoneyError(
        `Farklı para birimleri doğrudan toplanamaz/karşılaştırılamaz: ${this.currency} vs ${other.currency}`,
      );
    }
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.value.plus(other.value), this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.value.minus(other.value), this.currency);
  }

  multiplyByRate(rateString: string): Money {
    const rate = parseStrictDecimalString(rateString);
    return new Money(this.value.times(rate), this.currency);
  }

  percentage(percentString: string): Money {
    const percent = parseStrictDecimalString(percentString);
    return new Money(this.value.times(percent).div(100), this.currency);
  }

  fraction(numerator: number, denominator: number): Money {
    if (!Number.isInteger(numerator) || !Number.isInteger(denominator) || denominator <= 0) {
      throw new MoneyError('Kesir payı tam sayı, paydası pozitif tam sayı olmalıdır.');
    }
    return new Money(this.value.times(numerator).div(denominator), this.currency);
  }

  convertCurrency(exchangeRateString: string, targetCurrency: CurrencyCode): Money {
    const rate = parseStrictDecimalString(exchangeRateString);
    if (rate.lte(0)) {
      throw new MoneyError('Döviz kuru pozitif olmalıdır.');
    }
    return new Money(this.value.times(rate), targetCurrency);
  }

  compare(other: Money): -1 | 0 | 1 {
    this.assertSameCurrency(other);
    const cmp = this.value.comparedTo(other.value);
    if (cmp < 0) return -1;
    if (cmp > 0) return 1;
    return 0;
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.value.equals(other.value);
  }

  isZero(): boolean {
    return this.value.isZero();
  }

  isNegative(): boolean {
    return this.value.isNegative();
  }

  abs(): Money {
    return new Money(this.value.abs(), this.currency);
  }

  toFixed(): string {
    return this.value.toFixed(MONEY_AMOUNT_SCALE, Decimal.ROUND_HALF_UP);
  }

  toDbNumeric(): string {
    return this.toFixed();
  }

  toMinorUnits(): bigint {
    const scaled = this.value.times(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    return BigInt(scaled.toFixed(0));
  }

  toJSON(): { amount: string; currency: CurrencyCode } {
    return { amount: this.toFixed(), currency: this.currency };
  }
}

export function normalizeRateString(raw: string): string {
  const rate = parseStrictDecimalString(raw);
  return rate.toFixed(MONEY_RATE_SCALE, Decimal.ROUND_HALF_UP);
}

/**
 * Miktar ve yüksek hassasiyetli birim fiyat (örn. 6 ondalık) gibi iki ondalık string'i
 * ara yuvarlama olmadan çarpar ve hedef para biriminde scale=2 (ROUND_HALF_UP) Money üretir.
 */
export function multiplyDecimalsToMoney(
  leftRaw: string,
  rightRaw: string,
  currency: CurrencyCode = DEFAULT_CURRENCY,
): Money {
  const left = parseStrictDecimalString(leftRaw);
  const right = parseStrictDecimalString(rightRaw);
  const product = left.times(right);
  return Money.fromString(product.toFixed(MONEY_AMOUNT_SCALE, Decimal.ROUND_HALF_UP), currency);
}

export function isValidPositiveDecimalString(raw: string): boolean {
  try {
    const parsed = parseStrictDecimalString(raw);
    return parsed.gt(0);
  } catch {
    return false;
  }
}

export function isValidNonNegativeDecimalString(raw: string): boolean {
  try {
    const parsed = parseStrictDecimalString(raw);
    return parsed.gte(0);
  } catch {
    return false;
  }
}

export function sumMoney(
  items: readonly Money[],
  currency: CurrencyCode = DEFAULT_CURRENCY,
): Money {
  return items.reduce((acc, item) => acc.add(item), Money.zero(currency));
}

export interface JournalBalanceLine {
  debit: Money;
  credit: Money;
}

export interface BalanceCheckResult {
  balanced: boolean;
  totalDebit: Money;
  totalCredit: Money;
  difference: Money;
}

export function checkJournalBalance(
  lines: readonly JournalBalanceLine[],
  currency: CurrencyCode = DEFAULT_CURRENCY,
): BalanceCheckResult {
  let totalDebit = Money.zero(currency);
  let totalCredit = Money.zero(currency);

  for (const line of lines) {
    if (line.debit.isNegative() || line.credit.isNegative()) {
      throw new MoneyError('Yevmiye satırında negatif borç veya alacak tutarı olamaz.');
    }
    if (!line.debit.isZero() && !line.credit.isZero()) {
      throw new MoneyError('Tek bir yevmiye satırında hem borç hem alacak aynı anda dolu olamaz.');
    }
    totalDebit = totalDebit.add(line.debit);
    totalCredit = totalCredit.add(line.credit);
  }

  const difference = totalDebit.subtract(totalCredit);
  return {
    balanced: difference.isZero() && !totalDebit.isZero(),
    totalDebit,
    totalCredit,
    difference,
  };
}
