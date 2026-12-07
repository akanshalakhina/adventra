/**
 * Marketplace orders must also appear as WhizUnik Sales Orders: one per order,
 * never duplicated, following the marketplace status. Runs the real service
 * and models against an in-memory table; only the AWS SDK is replaced.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@aws-sdk/client-dynamodb", () => ({ DynamoDBClient: class {} }));
vi.mock("@aws-sdk/lib-dynamodb", async () => import("./helpers/fake-dynamo.js"));

const fake = await import("./helpers/fake-dynamo.js");
const db = await import("../../dynamodb.js");
const AmazonOrder = await import("../../models/marketplace-amazon-order.js");
const Product = await import("../../models/product.js");
const SO = await import("../marketplace-sales-orders.service.js");

const CLIENT = "client-1";
const salesOrders = () => [...fake.table.values()].filter((i: any) => i.entityType === "GoodsSalesOrder") as any[];
const soFor = (orderId: string) => salesOrders().find((s) => s.externalOrderId === orderId);

async function amazonOrder(id: string, status: string, sku = "AMZ-SKU-1", price = 500, qty = 1) {
  const o = await AmazonOrder.create({
    clientId: CLIENT,
    amazonOrderId: id,
    orderDate: "2026-12-01T10:00:00Z",
    amazonSku: sku,
    productName: `Product ${sku}`,
    colour: null,
    size: null,
    quantity: qty,
    sellingPrice: price,
    discount: 0,
    shippingMethod: "Standard",
    fulfilmentType: "SellerFlex",
    deliveryAddress: { addressLine1: "12 MG Road", addressLine2: null, city: "Pune", state: "Maharashtra", postalCode: "411001", country: "IN" } as any,
  });
  await AmazonOrder.update(o.id, { amazonOrderStatus: status as any });
  return o;
}

async function amazonItem(orderId: string, itemId: string, sku: string, qty: number, unitPrice: number) {
  await db.putItem({
    pk: `MARKETPLACE_AMAZON_ORDER_ITEM#${orderId}`,
    sk: `MARKETPLACE_AMAZON_ORDER_ITEM#${orderId}#${itemId}`,
    entityType: "MarketplaceAmazonOrderItem",
    amazonOrderId: orderId,
    orderItemId: itemId,
    sellerSku: sku,
    productName: `Item ${sku}`,
    quantity: qty,
    unitPrice,
  });
}

beforeEach(() => {
  fake.table.clear();
});

describe("marketplace orders → Sales Orders", () => {
  it("creates one Sales Order per Amazon order and none twice", async () => {
    await amazonOrder("402-1111111-0000001", "Pending");
    await amazonOrder("402-1111111-0000002", "Shipped");

    const first = await SO.syncMarketplaceSalesOrders(CLIENT, ["Amazon"]);
    expect(first[0]).toMatchObject({ created: 2, failed: 0 });

    const again = await SO.syncMarketplaceSalesOrders(CLIENT, ["Amazon"]);
    expect(again[0]).toMatchObject({ created: 0, updated: 0, failed: 0 });
    expect(salesOrders()).toHaveLength(2);

    const open = soFor("402-1111111-0000001");
    expect(open).toMatchObject({
      soNumber: "SO-AMZ-402-1111111-0000001",
      channel: "Amazon",
      buyerOrderNo: "402-1111111-0000001",
      customerName: "Amazon",
      status: "warehouse_pending",
      city: "Pune",
      state: "Maharashtra",
    });
    expect(open.lines[0]).toMatchObject({ sku: "AMZ-SKU-1", orderedQty: 1, dispatchedQty: 0, unitPrice: 500, gstRate: null });
    expect(open.grandTotal).toBe(500);

    const shipped = soFor("402-1111111-0000002");
    expect(shipped.status).toBe("fully_dispatched");
    expect(shipped.lines[0].dispatchedQty).toBe(1);
    expect(shipped.nextRequiredAction).toBeNull();
  });

  it("uses every item line of a multi-item order", async () => {
    await amazonOrder("402-2222222-0000001", "Pending", "A", 100, 1);
    await amazonItem("402-2222222-0000001", "item-1", "A", 2, 100);
    await amazonItem("402-2222222-0000001", "item-2", "B", 1, 250);

    await SO.syncMarketplaceSalesOrders(CLIENT, ["Amazon"]);
    const so = soFor("402-2222222-0000001");
    expect(so.lines.map((l: any) => [l.sku, l.orderedQty, l.unitPrice])).toEqual([
      ["A", 2, 100],
      ["B", 1, 250],
    ]);
    expect(so.grandTotal).toBe(450);
  });

  it("skips orders already cancelled when first seen", async () => {
    await amazonOrder("402-3333333-0000001", "Cancelled");
    const [r] = await SO.syncMarketplaceSalesOrders(CLIENT, ["Amazon"]);
    expect(r).toMatchObject({ created: 0, skipped: 1 });
    expect(salesOrders()).toHaveLength(0);
  });

  it("follows the marketplace when an open order ships or is cancelled", async () => {
    const a = await amazonOrder("402-4444444-0000001", "Pending");
    const b = await amazonOrder("402-4444444-0000002", "Pending");
    await SO.syncMarketplaceSalesOrders(CLIENT, ["Amazon"]);

    await AmazonOrder.update(a.id, { amazonOrderStatus: "Shipped" as any });
    await AmazonOrder.update(b.id, { amazonOrderStatus: "Cancelled" as any });
    const [r] = await SO.syncMarketplaceSalesOrders(CLIENT, ["Amazon"]);
    expect(r).toMatchObject({ updated: 2, created: 0, failed: 0 });

    const shipped = soFor("402-4444444-0000001");
    expect(shipped.status).toBe("fully_dispatched");
    expect(shipped.lines[0].dispatchedQty).toBe(1);
    expect(soFor("402-4444444-0000002").status).toBe("cancelled");
    expect(salesOrders()).toHaveLength(2);
  });

  it("does not undo work done on the Sales Order in WhizUnik", async () => {
    await amazonOrder("402-5555555-0000001", "Pending", "A", 100, 1);
    await SO.syncMarketplaceSalesOrders(CLIENT, ["Amazon"]);
    const so = soFor("402-5555555-0000001");
    await db.updateItem(so.pk, so.sk, { status: "warehouse_approved", warehouseStatus: "approved" });

    // Items arrive later with a different quantity; the order is still open.
    await amazonItem("402-5555555-0000001", "item-1", "A", 3, 100);
    await SO.syncMarketplaceSalesOrders(CLIENT, ["Amazon"]);
    const after = soFor("402-5555555-0000001");
    expect(after.status).toBe("warehouse_approved");
  });

  it("links lines to the WhizUnik product when the SKU matches", async () => {
    const p = await Product.create({ clientId: CLIENT, name: "Running Shoe White 40", sku: "AMZ-SKU-9", unitOfMeasure: "pair" } as any);
    await amazonOrder("402-6666666-0000001", "Pending", "AMZ-SKU-9");
    await SO.syncMarketplaceSalesOrders(CLIENT, ["Amazon"]);
    const line = soFor("402-6666666-0000001").lines[0];
    expect(line).toMatchObject({ productId: p.id, name: "Running Shoe White 40", unit: "pair" });
  });

  it("maps marketplace statuses and reads the channel setting", () => {
    expect(SO.amazonState("Pending")).toBe("open");
    expect(SO.amazonState("PartiallyShipped")).toBe("open");
    expect(SO.amazonState("Delivered")).toBe("shipped");
    expect(SO.amazonState("Canceled")).toBe("cancelled");
    expect(SO.myntraState("WORK_IN_PROGRESS")).toBe("open");
    expect(SO.myntraState("DELIVERED")).toBe("shipped");
    expect(SO.flipkartState("CANCELLED")).toBe("cancelled");
    expect(SO.enabledChannels(undefined)).toEqual(["Amazon"]);
    expect(SO.enabledChannels("amazon, myntra")).toEqual(["Amazon", "Myntra"]);
    expect(SO.enabledChannels("none")).toEqual([]);
  });
});
