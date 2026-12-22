// Reads the answers of the clouds' pricing APIs: Linux on-demand list prices in USD per hour.

import type { PriceTable } from "./pricing";

export interface AzureItem {
  armSkuName?: string;
  retailPrice?: number;
  type?: string;
  unitOfMeasure?: string;
  productName?: string;
  meterName?: string;
}

export function isAzureLinuxOnDemand({ type, unitOfMeasure, productName = "", meterName = "" }: AzureItem): boolean {
  return (
    type === "Consumption" &&
    unitOfMeasure === "1 Hour" &&
    !productName.includes("Windows") &&
    !meterName.includes("Spot") &&
    !meterName.includes("Low Priority")
  );
}

export interface AwsProduct {
  product?: { attributes?: { instanceType?: string } };
  terms?: {
    OnDemand?: Record<string, { priceDimensions?: Record<string, { unit?: string; pricePerUnit?: { USD?: string } }> }>;
  };
}

/** Instance type and hourly price of one GetProducts entry. */
export function awsProductPrice({ product, terms }: AwsProduct): [string | null, number | null] {
  const price = Object.values(terms?.OnDemand ?? {})
    .flatMap((term) => Object.values(term.priceDimensions ?? {}))
    .filter((dimension) => dimension.unit === "Hrs")
    .map((dimension) => Number(dimension.pricePerUnit?.USD ?? 0))
    .find((usd) => usd > 0);

  return [product?.attributes?.instanceType ?? null, price ?? null];
}

export interface GcpSku {
  description?: string;
  category?: { usageType?: string };
  serviceRegions?: string[];
  pricingInfo?: {
    pricingExpression: { tieredRates: { unitPrice: { units?: string; nanos?: number } }[] };
  }[];
}

// "N2 Instance Core running in Americas", "N1 Predefined Instance Ram running in Paris".
// Custom, Spot, sole-tenant, compute- and memory-optimized SKUs have other wordings, so they get no price.
const GCP_MACHINE_SKU = /^([A-Z][A-Z0-9]*) (?:Predefined |AMD )?Instance (Core|Ram) running in /;
// "Nvidia Tesla A100 80GB GPU running in Americas", "Nvidia L4 GPU running in Americas".
const GCP_GPU_SKU = /^Nvidia (?:Tesla )?([A-Z0-9]+(?: \d+GB)?) GPU running in /;

/** Region → its rates: `n2/core` per vCPU, `n2/ram` per GiB and `gpu/l4` per GPU. */
export function gcpRates(skus: GcpSku[]): Record<string, PriceTable> {
  const rates: Record<string, PriceTable> = {};

  for (const { description = "", category, pricingInfo, serviceRegions } of skus) {
    const machine = GCP_MACHINE_SKU.exec(description);
    const gpu = GCP_GPU_SKU.exec(description);
    const key = machine ? `${machine[1]}/${machine[2]}` : gpu && `gpu/${gpu[1].replaceAll(" ", "-")}`;
    const price = pricingInfo?.[0]?.pricingExpression.tieredRates.at(-1)?.unitPrice;

    if (category?.usageType === "OnDemand" && key && price) {
      for (const region of serviceRegions ?? []) {
        rates[region] ??= {};
        rates[region][key.toLowerCase()] = Number(price.units ?? 0) + (price.nanos ?? 0) / 1e9;
      }
    }
  }

  return rates;
}
