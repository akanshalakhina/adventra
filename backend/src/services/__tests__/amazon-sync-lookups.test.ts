/**
 * Listings, inventory and returns sync must look existing records up once per run
 * (all pages), not query the client's records again for every SKU / order.
 *
 * The old per-record lookup read the newest 1000 listings (or 500 returns) for
 * every single record: that was most of the DynamoDB read bill, and anything past
 * the first page was saved again as a duplicate on every sync.
 *
 * Runs the real sync and models against an in-memory table; only the AWS SDK and
 * the SP-API calls are replaced.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@aws-sdk/client-dynamodb", () => ({ DynamoDBClient: class {} }));
vi.mock("@aws-sdk/lib-dynamodb", async () => import("./helpers/fake-dynamo.js"));

const fake = await import("./helpers/fake-dynamo.js");
const { config } = await import("../../config.js");
const { amazonSpApi } = await import("../amazon-spapi.service.js");
const { amazonSync } = await import("../amazon-sync.service.js");

const CLIENT = "client-1";
const rows = (type: string) => [...fake.table.values()].filter((i: any) => i.entityType === type);
const queriesDuring = async (fn: () => Promise<unknown>) => {
  const before = fake.sentCommands.length;
  await fn();
  return fake.sentCommands.slice(before).filter((c) => c === "QueryCommand").length;
};

const listings = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    sku: `SKU-${String(i).padStart(5, "0")}`,
    summaries: [{ marketplaceId: "", asin: `B0${i}`, itemName: `Item ${i}`, status: ["BUYABLE"] }],
  }));

const cancelledOrders = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    AmazonOrderId: `403-0000000-${String(i).padStart(7, "0")}`,
    PurchaseDate: "2026-11-20T00:00:00Z",
    LastUpdateDate: "2026-11-20T00:00:00Z",
    OrderStatus: "Canceled",
    NumberOfItems: 1,
  }));

let listingPage: any[];
let returnOrders: any[];

beforeEach(() => {
  fake.table.clear();
  fake.sentCommands.length = 0;
  (config.amazon as any).isConfigured = true;
  listingPage = [];
  returnOrders = [];
  vi.restoreAllMocks();
  vi.spyOn(amazonSpApi, "getListingsItems").mockImplementation(async () => ({ items: listingPage }) as any);
  vi.spyOn(amazonSpApi, "getOrders").mockImplementation(async () => ({ payload: { Orders: returnOrders, NextToken: null } }) as any);
  vi.spyOn(amazonSpApi, "getOrderItems").mockImplementation(async () => ({ payload: { OrderItems: [] } }) as any);
});

describe("listings sync lookups", () => {
  it("keeps one record per SKU across repeated syncs, even past 1000 listings", async () => {
    listingPage = listings(1500);

    await amazonSync.run("listings", CLIENT);
    await amazonSync.run("listings", CLIENT);
    await amazonSync.run("listings", CLIENT);

    const saved = rows("MarketplaceAmazonListing");
    expect(saved).toHaveLength(1500);
    expect(new Set(saved.map((l: any) => l.sellerSku)).size).toBe(1500);
  });

  it("reads existing listings once per run, not once per SKU", async () => {
    listingPage = listings(1500);
    await amazonSync.run("listings", CLIENT);

    const queries = await queriesDuring(() => amazonSync.run("listings", CLIENT));
    // A couple of pages for the listing map plus sync-status reads; the old code
    // ran one query per SKU (1500+).
    expect(queries).toBeLessThan(20);
  });
});

describe("returns sync lookups", () => {
  it("keeps one return per order across repeated syncs, even past 500 returns", async () => {
    returnOrders = cancelledOrders(700);

    await amazonSync.run("returns", CLIENT);
    await amazonSync.run("returns", CLIENT);

    const saved = rows("MarketplaceAmazonReturn");
    expect(saved).toHaveLength(700);
    expect(new Set(saved.map((r: any) => r.amazonOrderId)).size).toBe(700);
  });

  it("reads existing returns once per run, not once per order", async () => {
    returnOrders = cancelledOrders(700);
    await amazonSync.run("returns", CLIENT);

    const queries = await queriesDuring(() => amazonSync.run("returns", CLIENT));
    expect(queries).toBeLessThan(20);
    // Orders that already have a return are not fetched from Amazon again.
    expect(vi.mocked(amazonSpApi.getOrderItems).mock.calls.length).toBe(700);
  });
});
