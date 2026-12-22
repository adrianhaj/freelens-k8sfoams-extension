import { describe, expect, it, vi } from "vitest";
import { PriceBook } from "./pricing";
import { round } from "./python";
import { unredactStream } from "./summary";

const snapshot = { generated: "2026-11-01", prices: { aws: { "eu-west-1": { "m5.xlarge": 0.214 } } } };

describe("PriceBook", () => {
  it("prefers a live price once it is there", async () => {
    const onUpdate = vi.fn();
    const book = new PriceBook(snapshot, async () => ({ "m5.xlarge": 0.2 }), onUpdate);

    expect(book.price("aws", "eu-west-1", "m5.xlarge")).toEqual({ hourly: 0.214, source: "snapshot" });
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledOnce());
    expect(book.price("aws", "eu-west-1", "m5.xlarge")).toEqual({ hourly: 0.2, source: "live" });
  });

  it("asks once for all types of a region, and not again after a failure", async () => {
    const fetchPrices = vi.fn().mockRejectedValue(new Error("token expired"));
    const onUpdate = vi.fn();
    const book = new PriceBook(snapshot, fetchPrices, onUpdate);

    book.price("aws", "eu-west-1", "m5.xlarge");
    book.price("aws", "eu-west-1", "m5.large");
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledOnce());
    expect(book.price("aws", "eu-west-1", "m5.xlarge")?.source).toBe("snapshot");
    expect(fetchPrices.mock.calls).toEqual([["aws", "eu-west-1", ["m5.large", "m5.xlarge"]]]);
    expect(book.status().liveErrors).toEqual({ aws: "token expired" });
  });

  it("knows no price for labels that are not plain names", () => {
    const book = new PriceBook(snapshot);

    expect(book.price("aws", "eu-west-1", "constructor")).toBeNull();
    expect(book.price("aws", "eu-west-1' or '1", "m5.xlarge")).toBeNull();
  });
});

it("rounds half to even on the exact value, like Python", () => {
  expect([0.5, 1.5, 2.5, -0.5, -2.5].map((v) => round(v) + 0)).toEqual([0, 2, 2, 0, -2]);
  expect([round(0.25, 1), round(0.35, 1), round(2.675, 2), round(0.125, 2)]).toEqual([0.2, 0.3, 2.67, 0.12]);
});

it("swaps a placeholder that is split over two deltas", () => {
  const texts: string[] = [];
  const stream = unredactStream({ "workload-7": "api" }, (text) => texts.push(text));

  for (const delta of ["Scale work", "load-", "7 up, not workload", "-70"]) {
    stream.push(delta);
  }
  stream.end();
  expect(texts.join("")).toBe("Scale api up, not workload-70");
});
