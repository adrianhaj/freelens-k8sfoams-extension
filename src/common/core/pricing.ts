import data from "../upstream/data.json";

// On-demand node prices: a bundled snapshot, refreshed live where the cloud's
// pricing API is reachable. Pricing is decoration, so nothing here may fail a
// request: a missing price is null and the page warns about the node.

/** AWS and Azure: USD per instance type. GCP: USD per `family/core`, `family/ram` and `gpu/model`. */
export type PriceTable = Record<string, number>;
export type Provider = "aws" | "azure" | "gcp";
export type FetchPrices = (provider: Provider, region: string, types: string[]) => Promise<PriceTable>;

export interface PriceSnapshot {
  generated?: string;
  prices?: Partial<Record<Provider, Record<string, PriceTable>>>;
}

export interface Price {
  hourly: number;
  source: "live" | "snapshot";
}

const HOUR = 3_600_000;
const LIVE_TTL = 24 * HOUR;
const RETRY_AFTER = HOUR;

const SCHEMES: Record<string, Provider> = { aws: "aws", azure: "azure", gce: "gcp" };
/** Label values reach a pricing API query only in this form. */
const SAFE = /^[A-Za-z0-9._-]{1,63}$/;
const GCP_TYPE = /^([a-z0-9]+)-(standard|highmem|highcpu)-(\d+)$/;

const own = <T>(record: Record<string, unknown> | undefined, key: string): T | undefined =>
  record && Object.hasOwn(record, key) ? (record[key] as T) : undefined;

/** The cloud of a node's spec.providerID, or null for kind, bare metal and the rest. */
export function providerOf(providerId: string | null | undefined): Provider | null {
  return providerId?.includes("://") ? (own<Provider>(SCHEMES, providerId.split("://", 1)[0]) ?? null) : null;
}

type Shape = [family: string, vcpu: number, gib: number];
type GpuShape = [vcpu: number, gib: number, gpu: string, count: number];

const gpuShape = (machineType: string) => own<GpuShape>(data.gcp.gpuTypes, machineType);

/** Family, vCPU and GiB of a predefined machine type, or null for one the tables do not know. */
export function gcpShape(machineType: string): Shape | null {
  const shared = own<Shape>(data.gcp.sharedCore, machineType);
  const gpu = gpuShape(machineType);

  if (shared) {
    return shared;
  }
  if (gpu) {
    return [machineType.split("-")[0], gpu[0], gpu[1]];
  }

  const [, family, machineClass, vcpu] = GCP_TYPE.exec(machineType) ?? [];
  const ratio = family && own<number>(own(data.gcp.gibPerVcpu, family), machineClass);

  return ratio ? [family, Number(vcpu), Number(vcpu) * ratio] : null;
}

export function gcpLookup(rates: PriceTable, machineType: string): number | null {
  const shape = gcpShape(machineType);

  if (!shape) {
    return null;
  }

  const [family, vcpu, gib] = shape;
  const core = own<number>(rates, `${family}/core`);
  const ram = own<number>(rates, `${family}/ram`);
  const [, , gpu, gpus] = gpuShape(machineType) ?? [0, 0, "", 0];
  const gpuRate = gpus ? own<number>(rates, `gpu/${gpu}`) : 0;

  return core === undefined || ram === undefined || gpuRate === undefined
    ? null
    : vcpu * core + gib * ram + gpus * gpuRate;
}

function lookup(provider: Provider, table: PriceTable | undefined, instanceType: string): number | null {
  if (!table) {
    return null;
  }

  return provider === "gcp" ? gcpLookup(table, instanceType) : (own<number>(table, instanceType) ?? null);
}

/** Hourly USD on-demand price per provider, region and instance type. */
export class PriceBook {
  private readonly live = new Map<string, PriceTable>();
  private readonly retryAt = new Map<string, number>();
  private readonly wanted = new Map<string, Set<string>>();
  private readonly errors = new Map<Provider, string>();
  private isFetching = false;

  /** Without `fetchPrices` only the snapshot answers. `onUpdate` runs when live prices or an error came in. */
  constructor(
    private readonly snapshot: PriceSnapshot,
    private readonly fetchPrices?: FetchPrices,
    private readonly onUpdate?: () => void,
  ) {}

  price(provider: Provider | null, region: string | null, instanceType: string | null): Price | null {
    if (!provider || !region || !instanceType || !SAFE.test(region) || !SAFE.test(instanceType)) {
      return null;
    }
    this.want(provider, region, instanceType);

    const live = lookup(provider, this.live.get(`${provider} ${region}`), instanceType);

    if (live !== null) {
      return { hourly: live, source: "live" };
    }

    const hourly = lookup(provider, own(this.snapshot.prices?.[provider], region), instanceType);

    return hourly === null ? null : { hourly, source: "snapshot" };
  }

  status() {
    return { generated: this.snapshot.generated ?? null, liveErrors: Object.fromEntries(this.errors) };
  }

  private want(provider: Provider, region: string, instanceType: string): void {
    const table = `${provider} ${region}`;
    const key = `${table} ${instanceType}`;

    if (!this.fetchPrices || Date.now() < (this.retryAt.get(key) ?? 0)) {
      return;
    }
    // Set before the fetch, so the next lookup does not ask again.
    this.retryAt.set(key, Date.now() + RETRY_AFTER);
    this.wanted.set(table, (this.wanted.get(table) ?? new Set()).add(instanceType));
    if (!this.isFetching) {
      this.isFetching = true;
      // After the current run of lookups, so their types go out in one request.
      queueMicrotask(() => this.fetchWanted(this.fetchPrices as FetchPrices));
    }
  }

  private async fetchWanted(fetchPrices: FetchPrices): Promise<void> {
    for (const [key, types] of this.wanted) {
      const [provider, region] = key.split(" ") as [Provider, string];

      this.wanted.delete(key);
      try {
        const table = await fetchPrices(provider, region, [...types].sort());

        this.live.set(key, { ...this.live.get(key), ...table });
        this.errors.delete(provider);
        for (const type of types) {
          this.retryAt.set(`${key} ${type}`, Date.now() + LIVE_TTL);
        }
      } catch (error) {
        this.errors.set(provider, error instanceof Error ? error.message : String(error));
      }
    }
    this.isFetching = false;
    this.onUpdate?.();
  }
}
