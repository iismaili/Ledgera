import { describe, expect, it } from 'vitest';
import {
  Money,
  MoneyError,
  checkJournalBalance,
  isValidNonNegativeDecimalString,
  isValidPositiveDecimalString,
  multiplyDecimalsToMoney,
  normalizeRateString,
  sumMoney,
} from '../src/index.js';

describe('@ledgera/money', () => {
  it('avoids IEEE-754 floating point drift on 0.1 + 0.2', () => {
    const result = Money.fromString('0.10').add(Money.fromString('0.20'));
    expect(result.toFixed()).toBe('0.30');
    expect(result.toMinorUnits()).toBe(30n);
  });

  it('applies ROUND_HALF_UP consistently to 2 decimal places', () => {
    expect(Money.fromString('10.005').toFixed()).toBe('10.01');
    expect(Money.fromString('10.004').toFixed()).toBe('10.00');
    expect(Money.fromString('-10.005').toFixed()).toBe('-10.01');
    expect(Money.fromString('100.00').multiplyByRate('0.20').toFixed()).toBe('20.00');
    expect(Money.fromString('123.45').multiplyByRate('0.18').toFixed()).toBe('22.22');
  });

  it('handles large 18-digit Turkish accounting amounts without precision loss', () => {
    const a = Money.fromString('999999999999999.99');
    const b = Money.fromString('0.01');
    expect(a.add(b).toDbNumeric()).toBe('1000000000000000.00');
  });

  it('rejects floating-point numbers, NaN, Infinity and scientific notation', () => {
    expect(() => Money.fromString(10.5 as unknown as string)).toThrow(MoneyError);
    expect(() => Money.fromString('NaN')).toThrow(MoneyError);
    expect(() => Money.fromString('Infinity')).toThrow(MoneyError);
    expect(() => Money.fromString('1e5')).toThrow(MoneyError);
    expect(() => Money.fromString('1,250.00')).toThrow(MoneyError);
    expect(() => Money.fromString('')).toThrow(MoneyError);
  });

  it('rejects mixing different currencies', () => {
    const tryAmount = Money.fromString('100.00', 'TRY');
    const usdAmount = Money.fromString('100.00', 'USD');
    expect(() => tryAmount.add(usdAmount)).toThrow(MoneyError);
    expect(() => Money.fromString('10.00', 'TL')).toThrow(MoneyError);
  });

  it('converts minor units via bigint safely', () => {
    const m = Money.fromMinorUnits(123456n, 'TRY');
    expect(m.toFixed()).toBe('1234.56');
    expect(m.toMinorUnits()).toBe(123456n);
  });

  it('normalizes rates to 6 decimal places', () => {
    expect(normalizeRateString('0.2')).toBe('0.200000');
    expect(normalizeRateString('34.1234567')).toBe('34.123457');
  });

  it('enforces debit = credit invariant on journal lines', () => {
    const balanced = checkJournalBalance([
      { debit: Money.fromString('1000.00'), credit: Money.zero() },
      { debit: Money.fromString('200.00'), credit: Money.zero() },
      { debit: Money.zero(), credit: Money.fromString('1200.00') },
    ]);
    expect(balanced.balanced).toBe(true);
    expect(balanced.difference.isZero()).toBe(true);

    const unbalanced = checkJournalBalance([
      { debit: Money.fromString('1000.00'), credit: Money.zero() },
      { debit: Money.zero(), credit: Money.fromString('999.99') },
    ]);
    expect(unbalanced.balanced).toBe(false);
    expect(unbalanced.difference.toFixed()).toBe('0.01');

    expect(() =>
      checkJournalBalance([
        { debit: Money.fromString('10.00'), credit: Money.fromString('10.00') },
      ]),
    ).toThrow(MoneyError);

    expect(() =>
      checkJournalBalance([{ debit: Money.fromString('-10.00'), credit: Money.zero() }]),
    ).toThrow(MoneyError);
  });

  it('sums collections deterministically', () => {
    const total = sumMoney([
      Money.fromString('33.33'),
      Money.fromString('33.33'),
      Money.fromString('33.34'),
    ]);
    expect(total.toFixed()).toBe('100.00');
  });

  it('computes VAT percentage, withholding fractions, currency conversion and high-precision line multiplication', () => {
    expect(Money.fromString('1000.00').percentage('20').toFixed()).toBe('200.00');
    expect(Money.fromString('0.05').percentage('10').toFixed()).toBe('0.01');
    expect(Money.fromString('200.00').fraction(9, 10).toFixed()).toBe('180.00');
    expect(() => Money.fromString('100.00').fraction(1, 0)).toThrow(MoneyError);

    const usd = Money.fromString('100.00', 'USD');
    const converted = usd.convertCurrency('35.125000', 'TRY');
    expect(converted.currency).toBe('TRY');
    expect(converted.toFixed()).toBe('3512.50');
    expect(() => usd.convertCurrency('0', 'TRY')).toThrow(MoneyError);
    expect(() => usd.convertCurrency('-1.5', 'TRY')).toThrow(MoneyError);

    expect(multiplyDecimalsToMoney('10.500', '12.3456', 'TRY').toFixed()).toBe('129.63');
    expect(Money.fromString('10.00').compare(Money.fromString('10.01'))).toBe(-1);
    expect(Money.fromString('10.01').compare(Money.fromString('10.01'))).toBe(0);
    expect(Money.fromString('10.02').compare(Money.fromString('10.01'))).toBe(1);
    expect(isValidPositiveDecimalString('0.0001')).toBe(true);
    expect(isValidPositiveDecimalString('0')).toBe(false);
    expect(isValidNonNegativeDecimalString('0')).toBe(true);
    expect(isValidNonNegativeDecimalString('-0.01')).toBe(false);
  });
});
