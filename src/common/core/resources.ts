import { ceil, parseQuantity, toNumber } from "./quantity";

export type Amounts = Record<string, number>;
export type Quantities = Record<string, string | number>;

// Allocatable keys that no container requests: `pods` is a slot count and
// attachable volumes are a CSI limit.
const NON_REQUESTABLE_PREFIX = "attachable-volumes-";

/** Millicores, rounded up like the scheduler's MilliValue(). */
export function convertCpu(cpu: string | number): number {
  const { num, den } = parseQuantity(cpu);

  return ceil({ num: num * 1000n, den });
}

/** Decimal kB (1000 bytes), the unit the frontend expects. */
export function convertMemory(memory: string | number): number {
  const { num, den } = parseQuantity(memory);

  return toNumber({ num, den: den * 1000n });
}

/** Every requestable resource other than cpu and memory. */
export function isExtended(name: string): boolean {
  return !["cpu", "memory", "pods"].includes(name) && !name.startsWith(NON_REQUESTABLE_PREFIX);
}

export function isBytes(name: string): boolean {
  return name === "ephemeral-storage" || name.startsWith("hugepages-");
}

/** Device plugins always advertise vendor-prefixed names (nvidia.com/gpu). */
export function isDevice(name: string): boolean {
  return name.includes("/");
}

/** kB for byte-sized resources, a plain count for everything else. */
export function convertExtended(name: string, quantity: string | number): number {
  return isBytes(name) ? convertMemory(quantity) : toNumber(parseQuantity(quantity));
}

export function extractExtended(resources: Quantities | null | undefined): Amounts {
  return Object.fromEntries(
    Object.entries(resources ?? {})
      .filter(([name]) => isExtended(name))
      .map(([name, quantity]) => [name, convertExtended(name, quantity)]),
  );
}
