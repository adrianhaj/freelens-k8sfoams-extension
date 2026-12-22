// Python's rounding and ordering, so that results equal those of upstream.

/** Half to even on the exact binary value, like Python's round() and format(). */
export function toFixed(value: number, digits = 0): string {
  const text = value.toFixed(digits);
  // A finite double below 1e21 whose decimals end within 100 digits shows in full here.
  const exact = Math.abs(value).toFixed(100);
  const rest = exact.slice(exact.indexOf(".") + 1 + digits);
  const isTie = /^50*$/.test(rest);
  const lastDigit = Number(text.at(-1));

  if (!isTie || lastDigit % 2 === 0) {
    return text;
  }

  // JavaScript rounded the tie away from zero, to an odd digit. The even one is a step closer to zero.
  const step = 10 ** -digits;

  return (value - Math.sign(value) * (step / 2)).toFixed(digits);
}

export const round = (value: number, digits = 0): number => Number(toFixed(value, digits));

export const compare = (a: string | number, b: string | number): number => (a < b ? -1 : a > b ? 1 : 0);

/** Sorts by several keys, the first difference deciding, like a Python tuple. */
export function sortBy<T>(items: Iterable<T>, keys: (item: T) => (string | number)[]): T[] {
  return [...items]
    .map((item) => ({ item, key: keys(item) }))
    .sort((a, b) => a.key.map((k, i) => compare(k, b.key[i])).find((order) => order !== 0) ?? 0)
    .map(({ item }) => item);
}

/** How often each value occurs, in order of first appearance. */
export function count<T>(values: Iterable<T>): Map<T, number> {
  const counts = new Map<T, number>();

  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }

  return counts;
}

export function groupBy<T, K>(items: Iterable<T>, key: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();

  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);

    if (group) {
      group.push(item);
    } else {
      groups.set(k, [item]);
    }
  }

  return groups;
}

/** Neumaier's compensated sum, as in Python since 3.12: equal nodes must tie here too. */
export function sum(values: Iterable<number>): number {
  let total = 0;
  let lost = 0;

  for (const value of values) {
    const next = total + value;

    lost += Math.abs(total) >= Math.abs(value) ? total - next + value : value - next + total;
    total = next;
  }

  return total + lost;
}
