import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

export interface Case {
  args: any[];
  result?: unknown;
  error?: string;
}

export function readSpec<T>(name: string): T {
  return JSON.parse(gunzipSync(readFileSync(new URL(`spec/${name}.json.gz`, import.meta.url))).toString("utf8"));
}

/** JSON as the page gets it, with floats cut to 12 digits: sums may differ in the last bits. */
export function normalized(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value ?? null, (_key, v) => (typeof v === "number" ? Number(v.toPrecision(12)) : v)),
  );
}
