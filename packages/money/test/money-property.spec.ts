import { describe, expect, it } from 'vitest';
import {
  Money,
  MoneyError,
  checkJournalBalance,
  multiplyDecimalsToMoney,
  normalizeRateString,
  sumMoney,
} from '../src/index.js';

/**
 * Deterministik Xorshift32 PRNG — her çalıştırmada aynı 500+ sentetik property test
 * vakasını üretir (harici bağımlılık gerektirmez, CI'da tekrarlanabilir).
 */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

function randomInt(rng: () => number, min: number, max: number): number {
  return Math.floor(rng() * (max - min + 1)) + min;
}

function randomMoneyString(rng: () => number, maxMajor = 500000): string {
  const major = randomInt(rng, 0, maxMajor);
  const minor = randomInt(rng, 0, 99);
  return `${major}.${String(minor).padStart(2, '0')}`;
}

describe('FAZ-13 Finansal Property Testleri (Decimal Hassasiyet, Yuvarlama, Borç=Alacak)', () => {
  it('satisfies commutativity, associativity, additive identity & inverse across 500 random Decimal amounts', () => {
    const rng = createSeededRng(20261221);

    for (let i = 0; i < 500; i += 1) {
      const a = Money.fromString(randomMoneyString(rng, 9999999));
      const b = Money.fromString(randomMoneyString(rng, 9999999));
      const c = Money.fromString(randomMoneyString(rng, 9999999));

      // Değişme özelliği: a + b == b + a
      expect(a.add(b).equals(b.add(a))).toBe(true);

      // Birleşme özelliği: (a + b) + c == a + (b + c)
      expect(
        a
          .add(b)
          .add(c)
          .equals(a.add(b.add(c))),
      ).toBe(true);

      // Etkisiz eleman ve ters eleman: (a + b) - b == a, a - a == 0
      expect(a.add(b).subtract(b).equals(a)).toBe(true);
      expect(a.subtract(a).isZero()).toBe(true);

      // Minor-unit (kuruş bigint) gidiş-dönüş kayıpsızlığı
      expect(Money.fromMinorUnits(a.toMinorUnits(), a.currency).equals(a)).toBe(true);
    }
  });

  it('prevents IEEE-754 floating-point drift on classic binary representation traps', () => {
    // 0.1 + 0.2 === 0.30 (float'ta 0.30000000000000004)
    expect(Money.fromString('0.1').add(Money.fromString('0.2')).toFixed()).toBe('0.30');

    // 1000 kez 0.01 toplanınca tam 10.00 olmalı
    const pennies = Array.from({ length: 1000 }, () => Money.fromString('0.01'));
    expect(sumMoney(pennies).toFixed()).toBe('10.00');

    // Yüksek tutarlı kuruş hassasiyeti (999.999.999.999,99 + 0,01)
    const huge = Money.fromString('999999999999.99');
    expect(huge.add(Money.fromString('0.01')).toFixed()).toBe('1000000000000.00');

    // Yüksek hassasiyetli birim fiyat * miktar ara yuvarlamasız (ROUND_HALF_UP)
    expect(multiplyDecimalsToMoney('3', '33.333333').toFixed()).toBe('100.00');
    expect(multiplyDecimalsToMoney('1.005', '1').toFixed()).toBe('1.01');
    expect(multiplyDecimalsToMoney('2.675', '1').toFixed()).toBe('2.68');
    expect(normalizeRateString('34.5678915')).toBe('34.567892');
  });

  it('maintains debit == credit invariant across 300 randomized multi-line multi-VAT & withholding invoices', () => {
    const rng = createSeededRng(13092026);
    const vatRates = ['0', '1', '10', '20'];

    for (let i = 0; i < 300; i += 1) {
      const lineCount = randomInt(rng, 1, 8);
      const debitLines: Array<{ debit: Money; credit: Money }> = [];
      let totalNet = Money.zero('TRY');
      let totalVat = Money.zero('TRY');

      for (let l = 0; l < lineCount; l += 1) {
        // Sıfırdan büyük satır tutarı
        const net = Money.fromString(
          `${randomInt(rng, 1, 50000)}.${String(randomInt(rng, 0, 99)).padStart(2, '0')}`,
          'TRY',
        );
        const rate = vatRates[randomInt(rng, 0, vatRates.length - 1)]!;
        const vat = net.percentage(rate);

        debitLines.push({ debit: net, credit: Money.zero('TRY') });
        if (!vat.isZero()) {
          debitLines.push({ debit: vat, credit: Money.zero('TRY') });
        }

        totalNet = totalNet.add(net);
        totalVat = totalVat.add(vat);
      }

      const gross = totalNet.add(totalVat);
      // Opsiyonel tevkifat (KDV'nin 5/10'u veya 9/10'u)
      const applyWithholding = !totalVat.isZero() && rng() > 0.65;
      const withholding = applyWithholding
        ? totalVat.fraction(rng() > 0.5 ? 5 : 9, 10)
        : Money.zero('TRY');
      const payableToSupplier = gross.subtract(withholding);

      const creditLines: Array<{ debit: Money; credit: Money }> = [
        { debit: Money.zero('TRY'), credit: payableToSupplier },
      ];
      if (!withholding.isZero()) {
        creditLines.push({ debit: Money.zero('TRY'), credit: withholding });
      }

      const result = checkJournalBalance([...debitLines, ...creditLines], 'TRY');
      expect(result.balanced).toBe(true);
      expect(result.difference.isZero()).toBe(true);
      expect(result.totalDebit.equals(gross)).toBe(true);
      expect(result.totalCredit.equals(gross)).toBe(true);

      // 1 kuruşluk bozulma dengesizliği anında yakalamalı
      const tamperedCredits = [
        { debit: Money.zero('TRY'), credit: payableToSupplier.add(Money.fromString('0.01')) },
        ...(withholding.isZero() ? [] : [{ debit: Money.zero('TRY'), credit: withholding }]),
      ];
      const unbalanced = checkJournalBalance([...debitLines, ...tamperedCredits], 'TRY');
      expect(unbalanced.balanced).toBe(false);
      expect(unbalanced.difference.abs().toFixed()).toBe('0.01');
    }
  });

  it('rejects mixed currencies, invalid inputs, negative debit/credit, and dual-sided journal lines', () => {
    const tryAmt = Money.fromString('100.00', 'TRY');
    const usdAmt = Money.fromString('100.00', 'USD');

    expect(() => tryAmt.add(usdAmt)).toThrow(MoneyError);
    expect(() => tryAmt.subtract(usdAmt)).toThrow(MoneyError);
    expect(() => tryAmt.compare(usdAmt)).toThrow(MoneyError);
    expect(() => Money.fromString('NaN')).toThrow(MoneyError);
    expect(() => Money.fromString('Infinity')).toThrow(MoneyError);
    expect(() => Money.fromString('100,50')).toThrow(MoneyError);
    expect(() => Money.fromString('=100+20')).toThrow(MoneyError);
    expect(() =>
      checkJournalBalance([
        { debit: Money.fromString('-10.00'), credit: Money.zero() },
        { debit: Money.zero(), credit: Money.fromString('-10.00') },
      ]),
    ).toThrow(MoneyError);
    expect(() =>
      checkJournalBalance([
        { debit: Money.fromString('10.00'), credit: Money.fromString('10.00') },
      ]),
    ).toThrow(MoneyError);

    // Döviz çevrimi: deterministik ROUND_HALF_UP
    const converted = usdAmt.convertCurrency('35.425500', 'TRY');
    expect(converted.currency).toBe('TRY');
    expect(converted.toFixed()).toBe('3542.55');
  });
});
