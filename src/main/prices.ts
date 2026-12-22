import { GetProductsCommand, PricingClient } from "@aws-sdk/client-pricing";
import { GoogleAuth } from "google-auth-library";
import {
  type AzureItem,
  awsProductPrice,
  type GcpSku,
  gcpRates,
  isAzureLinuxOnDemand,
} from "../common/core/cloud-prices";

import type { FetchPrices, PriceTable, Provider } from "../common/core/pricing";

const TIMEOUT = 10_000;
const AZURE_URL = "https://prices.azure.com/api/retail/prices";
/** The SKUs of Compute Engine. */
const GCP_URL = "https://cloudbilling.googleapis.com/v1/services/6F81-5844-456A/skus";
const AWS_FILTERS = {
  operatingSystem: "Linux",
  tenancy: "Shared",
  preInstalledSw: "NA",
  capacitystatus: "Used",
  licenseModel: "No License required",
};

type Fetch = typeof globalThis.fetch;

async function getJson<T>(fetch: Fetch, url: string | URL, headers?: Record<string, string>): Promise<T> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT) });

  if (!response.ok) {
    throw new Error(`${new URL(url).host} answered ${response.status}`);
  }

  return (await response.json()) as T;
}

/** Public, needs no credentials. */
async function fetchAzure(fetch: Fetch, region: string, types: string[]): Promise<PriceTable> {
  const table: PriceTable = {};

  for (const type of types) {
    const filter =
      "serviceName eq 'Virtual Machines' and priceType eq 'Consumption' " +
      `and armRegionName eq '${region}' and armSkuName eq '${type}'`;
    let url: string | null = `${AZURE_URL}?${new URLSearchParams({ $filter: filter })}`;

    while (url) {
      const page: { Items?: AzureItem[]; NextPageLink?: string | null } = await getJson(fetch, url);

      for (const item of page.Items ?? []) {
        if (item.armSkuName && item.retailPrice && isAzureLinuxOnDemand(item)) {
          table[item.armSkuName] = Math.min(item.retailPrice, table[item.armSkuName] ?? Number.POSITIVE_INFINITY);
        }
      }
      url = page.NextPageLink ?? null;
    }
  }

  return table;
}

/**
 * Needs the AWS credentials of the user.
 *
 * ponytail: the SDK sends its own requests, past the proxy preference of Freelens.
 * Give it a requestHandler over Main.Util.fetch if somebody needs that.
 */
async function fetchAws(region: string, types: string[]): Promise<PriceTable> {
  // The Price List API of every region is served from us-east-1.
  const client = new PricingClient({ region: "us-east-1" });
  const table: PriceTable = {};

  for (const instanceType of types) {
    const { PriceList = [] } = await client.send(
      new GetProductsCommand({
        ServiceCode: "AmazonEC2",
        Filters: Object.entries({ ...AWS_FILTERS, regionCode: region, instanceType }).map(([Field, Value]) => ({
          Type: "TERM_MATCH",
          Field,
          Value,
        })),
      }),
      { abortSignal: AbortSignal.timeout(TIMEOUT) },
    );

    for (const entry of PriceList) {
      const [name, price] = awsProductPrice(JSON.parse(String(entry)));

      if (name && price) {
        table[name] = price;
      }
    }
  }

  return table;
}

/** Needs the Application Default Credentials of the user. */
async function fetchGcp(fetch: Fetch, region: string): Promise<PriceTable> {
  const auth = new GoogleAuth({ scopes: "https://www.googleapis.com/auth/cloud-billing.readonly" });
  const headers = { Authorization: `Bearer ${await auth.getAccessToken()}` };
  const skus: GcpSku[] = [];
  let pageToken = "";

  do {
    const query = new URLSearchParams({ pageSize: "5000", currencyCode: "USD", ...(pageToken && { pageToken }) });
    const page = await getJson<{ skus?: GcpSku[]; nextPageToken?: string }>(fetch, `${GCP_URL}?${query}`, headers);

    skus.push(...(page.skus ?? []));
    pageToken = page.nextPageToken ?? "";
  } while (pageToken);

  const rates = gcpRates(skus)[region];

  if (!rates) {
    throw new Error(`No Compute Engine rates for region ${region}`);
  }

  return rates;
}

/** The live prices of some instance types. For GCP, the rates of the whole region. */
export function createFetchPrices(fetch: Fetch): FetchPrices {
  const fetchers: Record<Provider, (region: string, types: string[]) => Promise<PriceTable>> = {
    aws: fetchAws,
    azure: (region, types) => fetchAzure(fetch, region, types),
    gcp: (region) => fetchGcp(fetch, region),
  };

  return (provider, region, types) => fetchers[provider](region, types);
}
