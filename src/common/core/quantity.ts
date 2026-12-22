/** An exact Kubernetes quantity. Floats would round `0.07` up to 71 millicores. */
export interface Quantity {
  num: bigint;
  den: bigint;
}

const EXPONENTS: Record<string, number> = { n: -3, u: -2, m: -1, k: 1, K: 1, M: 2, G: 3, T: 4, P: 5, E: 6 };
const DECIMAL = /^([+-]?)(\d*)\.?(\d*)(?:[eE]([+-]?\d{1,3}))?$/;

function scale(q: Quantity, base: bigint, exponent: number): Quantity {
  return exponent >= 0
    ? { num: q.num * base ** BigInt(exponent), den: q.den }
    : { num: q.num, den: q.den * base ** BigInt(-exponent) };
}

export function parseQuantity(quantity: string | number): Quantity {
  const text = String(quantity);
  const binary = text.endsWith("i") && text.length >= 2;
  const suffix = binary ? text.at(-2) : text.at(-1);
  const exponent = suffix === undefined ? undefined : EXPONENTS[suffix];
  const number = exponent === undefined ? text : text.slice(0, binary ? -2 : -1);
  const match = DECIMAL.exec(number.trim());

  if (!match || (!match[2] && !match[3])) {
    throw new Error(`Invalid number format: ${number}`);
  }
  if (binary && suffix === "k") {
    throw new Error(`${text} has unknown suffix`);
  }

  const [, sign, whole, fraction, e] = match;
  const digits = BigInt(`${whole}${fraction}`);
  const plain = scale({ num: sign === "-" ? -digits : digits, den: 1n }, 10n, Number(e ?? 0) - fraction.length);

  return exponent === undefined ? plain : scale(plain, binary ? 1024n : 1000n, exponent);
}

export function toNumber({ num, den }: Quantity): number {
  // Below 2^53 both sides are exact, so the division is rounded only once.
  return Number.isSafeInteger(Number(num)) && Number.isSafeInteger(Number(den))
    ? Number(num) / Number(den)
    : Number(num / den) + Number(num % den) / Number(den);
}

export function ceil({ num, den }: Quantity): number {
  const whole = num / den;

  return Number(num % den > 0n ? whole + 1n : whole);
}
