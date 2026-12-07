/**
 * Marketplace orders → WhizUnik Sales Orders.
 *
 * Every order synced from a marketplace (Amazon, and optionally Flipkart and
 * Myntra) is also saved as a Sales Order, so it shows in the ordinary Sales
 * Order list. One Sales Order per marketplace order, never two:
 *
 *   - A lookup record per (channel, marketplace order id) is claimed with a
 *     conditional write before the Sales Order is created, so two sync runs
 *     cannot both create it.
 *   - Later runs only update the Sales Order when the marketplace status or
 *     lines change.
 *
 * Status mapping (the marketplace is the source of truth for these orders):
 *   open      → "warehouse_pending" (to be picked, packed and dispatched)
 *   shipped   → "fully_dispatched"  (already shipped; dispatched qty = ordered)
 *   cancelled → "cancelled"
 *
 * Nothing here reserves or moves stock and nothing goes to Tally: marketplace
 * invoices follow the month-end export, not the ordinary sales queue. An order
 * already cancelled when first seen never became a sale, so it gets no Sales
 * Order.
 */
import { createHash } from "crypto";
import * as db from "../dynamodb.js";
import * as GoodsSO from "../models/goods-sales-order.js";
import * as AmazonOrder from "../models/marketplace-amazon-order.js";
import * as AmazonSkuMapping from "../models/marketplace-amazon-sku-mapping.js";
import * as FlipkartOrder from "../models/marketplace-flipkart-order.js";
import * as Myntra from "../models/marketplace-myntra.js";
import * as Product from "../models/product.js";

export type MarketplaceChannel = "Amazon" | "Flipkart" | "Myntra";
export type ChannelOrderState = "open" | "shipped" | "cancelled";

export interface ChannelOrderLine {
  sku: string;
  name: string;
  quantity: number;
  /** Price per unit as charged by the marketplace (GST included). */
  unitPrice: number;
}

export interface ChannelOrder {
  channel: MarketplaceChannel;
  externalOrderId: string;
  orderDate: string | null;
  state: ChannelOrderState;
  fulfilment: string | null;
  address: string | null;
  city: string | null;
  stateName: string | null;
  lines: ChannelOrderLine[];
}

export interface SalesOrderSyncResult {
  channel: MarketplaceChannel;
  seen: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  failed: number;
  errors: string[];
}

const SO_PREFIX: Record<MarketplaceChannel, string> = { Amazon: "AMZ", Flipkart: "FK", Myntra: "MYN" };

// ── Lookup records: one per (channel, marketplace order id) ──────────────────

interface SalesOrderRef {
  pk: string;
  sk: string;
  entityType: "MarketplaceSalesOrderRef";
  channel: MarketplaceChannel;
  externalOrderId: string;
  salesOrderId: string | null;
  state: ChannelOrderState;
  contentHash: string;
  createdAt: string;
  updatedAt: string;
}

const refPk = (channel: MarketplaceChannel) => `MARKETPLACE_SO_REF#${channel}`;

async function loadRefs(channel: MarketplaceChannel): Promise<Map<string, SalesOrderRef>> {
  const refs = new Map<string, SalesOrderRef>();
  let startKey: Record<string, any> | undefined;
  do {
    const page = await db.queryByPk(refPk(channel), { limit: 1000, exclusiveStartKey: startKey });
    for (const r of page.items as SalesOrderRef[]) refs.set(r.externalOrderId, r);
    startKey = page.lastKey;
  } while (startKey);
  return refs;
}

// ── Pure helpers (exported for tests) ────────────────────────────────────────

export function soStatusFor(state: ChannelOrderState): GoodsSO.GoodsSalesOrderStatus {
  if (state === "shipped") return "fully_dispatched";
  if (state === "cancelled") return "cancelled";
  return "warehouse_pending";
}

export function linesHash(order: Pick<ChannelOrder, "lines">): string {
  const canonical = order.lines
    .map((l) => `${l.sku}|${l.quantity}|${Math.round(l.unitPrice * 100)}`)
    .sort()
    .join(";");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export interface ProductIndex {
  bySku: Map<string, { id: string; sku: string | null; name: string; unit: string; hsnCode: string | null; mrp: number | null; color: string | null; size: string | null; model: string | null }>;
  /** Marketplace SKU → WhizUnik SKU (Amazon SKU mappings). */
  mapped: Map<string, string>;
}

export function buildSoLines(order: ChannelOrder, products: ProductIndex): GoodsSO.GoodsSalesOrderLine[] {
  const shipped = order.state === "shipped";
  return order.lines.map((l) => {
    const whizunikSku = products.mapped.get(l.sku.toUpperCase()) ?? l.sku;
    const p = products.bySku.get(whizunikSku.toUpperCase()) ?? null;
    const qty = Math.max(0, Number(l.quantity) || 0);
    return {
      productId: p?.id ?? "",
      sku: p?.sku ?? l.sku,
      name: p?.name ?? l.name ?? l.sku,
      unit: p?.unit ?? "piece",
      orderedQty: qty,
      dispatchedQty: shipped ? qty : 0,
      unitPrice: Math.round((Number(l.unitPrice) || 0) * 100) / 100,
      discountPct: null,
      // Marketplace prices already include GST; leave the rate empty so the
      // order total equals what the marketplace charged.
      gstRate: null,
      color: p?.color ?? null,
      size: p?.size ?? null,
      productCode: p?.model ?? p?.sku ?? l.sku,
      mrp: p?.mrp ?? null,
      hsnCode: p?.hsnCode ?? null,
      lineTotal: 0,
      notes: p
        ? `${order.channel} SKU ${l.sku}`
        : `${order.channel} SKU ${l.sku} (not mapped to a WhizUnik product)`,
    };
  });
}

function soFields(order: ChannelOrder, products: ProductIndex) {
  const status = soStatusFor(order.state);
  const open = order.state === "open";
  return {
    status,
    lines: buildSoLines(order, products),
    stockStatus: null as any,
    currentOwnerRole: open ? "warehouse" : null,
    nextRequiredAction: open ? "Pick, pack and dispatch" : null,
    workflowStatus: open ? "warehouse_pending" : order.state === "shipped" ? "closed" : "cancelled",
  };
}

// ── Core: sync one channel's orders into Sales Orders ────────────────────────

export async function syncChannelOrders(
  clientId: string,
  channel: MarketplaceChannel,
  orders: ChannelOrder[],
  products?: ProductIndex,
): Promise<SalesOrderSyncResult> {
  const result: SalesOrderSyncResult = { channel, seen: orders.length, created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0, errors: [] };
  if (!orders.length) return result;
  const index = products ?? (await loadProductIndex(clientId));
  const refs = await loadRefs(channel);
  const now = () => db.nowISO();

  for (const order of orders) {
    const id = String(order.externalOrderId || "").trim();
    if (!id) {
      result.skipped += 1;
      continue;
    }
    const usableLines = order.lines.filter((l) => l.sku && Number(l.quantity) > 0);
    const hash = linesHash({ lines: usableLines });
    const ref = refs.get(id);

    try {
      if (!ref || !ref.salesOrderId) {
        // Never became a sale, or the marketplace has not sent its items yet.
        if (order.state === "cancelled" || !usableLines.length) {
          result.skipped += 1;
          continue;
        }
        const claimed = await db.putItemIfAbsent({
          pk: refPk(channel),
          sk: id,
          entityType: "MarketplaceSalesOrderRef",
          channel,
          externalOrderId: id,
          salesOrderId: null,
          state: order.state,
          contentHash: hash,
          createdAt: now(),
          updatedAt: now(),
        });
        if (!claimed) {
          // Someone else holds this order. Take it over only when an earlier
          // attempt left a claim without a Sales Order more than 10 minutes ago;
          // otherwise another run is creating it right now.
          const stale =
            !!ref && !ref.salesOrderId && Date.now() - Date.parse(ref.updatedAt || "") > 10 * 60_000;
          if (!stale) {
            result.unchanged += 1;
            continue;
          }
          await db.updateItem(refPk(channel), id, { updatedAt: now() });
        }
        const fields = soFields({ ...order, lines: usableLines }, index);
        let so: GoodsSO.GoodsSalesOrder;
        try {
          so = await GoodsSO.create({
            clientId,
            soNumber: `SO-${SO_PREFIX[channel]}-${id}`,
            orderDate: (order.orderDate || db.todayDate()).slice(0, 10),
            customerId: null,
            customerName: channel,
            customerType: "Others",
            billingAddress: order.address,
            deliveryAddress: order.address,
            state: order.stateName,
            city: order.city,
            buyerOrderNo: id,
            referenceNo: `${channel}${order.fulfilment ? ` · ${order.fulfilment}` : ""}`,
            paymentTerms: `Collected by ${channel}; paid in the marketplace settlement`,
            notes: `${channel} order ${id}. Prices include GST as charged by ${channel}; the tax invoice is issued by ${channel}.`,
            channel,
            externalOrderId: id,
            ...fields,
          });
        } catch (err) {
          // Release the claim so the next run retries.
          if (claimed) await db.deleteItem(refPk(channel), id).catch(() => undefined);
          throw err;
        }
        if (order.state !== "open") {
          // create() fills workflow pointers with sales defaults; a shipped or
          // cancelled marketplace order has no next action.
          await GoodsSO.update(so.id, {
            stockStatus: null as any,
            currentOwnerRole: null,
            nextRequiredAction: null,
            workflowStatus: fields.workflowStatus,
          });
        }
        await db.updateItem(refPk(channel), id, { salesOrderId: so.id, state: order.state, contentHash: hash, updatedAt: now() });
        refs.set(id, { ...(ref as SalesOrderRef), externalOrderId: id, salesOrderId: so.id, state: order.state, contentHash: hash } as SalesOrderRef);
        result.created += 1;
        continue;
      }

      // Existing Sales Order: follow the marketplace when its status or lines change.
      const stateChanged = ref.state !== order.state;
      const linesChanged = usableLines.length > 0 && ref.contentHash !== hash;
      if (!stateChanged && !linesChanged) {
        result.unchanged += 1;
        continue;
      }
      const so = await GoodsSO.get(ref.salesOrderId);
      if (!so) {
        // The Sales Order was deleted in WhizUnik: respect that, stop following it.
        await db.updateItem(refPk(channel), id, { state: order.state, contentHash: hash, updatedAt: now() });
        result.skipped += 1;
        continue;
      }
      const fields = soFields({ ...order, lines: usableLines }, index);
      const patch: Partial<GoodsSO.GoodsSalesOrder> = {};
      if (stateChanged) {
        patch.status = fields.status;
        patch.currentOwnerRole = fields.currentOwnerRole;
        patch.nextRequiredAction = fields.nextRequiredAction;
        patch.workflowStatus = fields.workflowStatus;
        if (order.state !== "open") patch.stockStatus = null as any;
      }
      // Lines follow the marketplace only while nobody in WhizUnik has worked
      // on the order yet; a shipped order gets every line marked dispatched.
      const untouched = ["draft", "warehouse_pending"].includes(so.status);
      if (linesChanged && (untouched || stateChanged)) {
        patch.lines = fields.lines;
      } else if (stateChanged && order.state === "shipped") {
        patch.lines = so.lines.map((l) => ({ ...l, dispatchedQty: l.orderedQty }));
      }
      if (Object.keys(patch).length) await GoodsSO.update(ref.salesOrderId, patch);
      await db.updateItem(refPk(channel), id, {
        state: order.state,
        contentHash: usableLines.length ? hash : ref.contentHash,
        updatedAt: now(),
      });
      result.updated += 1;
    } catch (err: any) {
      result.failed += 1;
      if (result.errors.length < 20) result.errors.push(`${channel} ${id}: ${err?.message || err}`);
    }
  }
  return result;
}

export async function loadProductIndex(clientId: string): Promise<ProductIndex> {
  const [products, mappings] = await Promise.all([
    Product.list().catch(() => [] as Product.Product[]),
    AmazonSkuMapping.list(clientId).catch(() => [] as AmazonSkuMapping.MarketplaceAmazonSkuMapping[]),
  ]);
  const bySku: ProductIndex["bySku"] = new Map();
  for (const p of products as any[]) {
    if (!p?.sku) continue;
    bySku.set(String(p.sku).toUpperCase(), {
      id: p.id,
      sku: p.sku ?? null,
      name: p.name,
      unit: p.unitOfMeasure || "piece",
      hsnCode: p.hsnCode ?? null,
      mrp: p.mrp ?? null,
      color: p.color ?? null,
      size: p.size ?? null,
      model: p.model ?? null,
    });
  }
  const mapped = new Map<string, string>();
  for (const m of mappings as any[]) {
    if (!m?.channelSku || !m?.whizunikSku) continue;
    if (m.status && !["Mapped", "Active"].includes(m.status)) continue;
    mapped.set(String(m.channelSku).toUpperCase(), String(m.whizunikSku));
  }
  return { bySku, mapped };
}

// ── Channel adapters ─────────────────────────────────────────────────────────

export function amazonState(status: string | null | undefined): ChannelOrderState {
  const s = String(status || "").toLowerCase();
  if (s === "cancelled" || s === "canceled") return "cancelled";
  if (["shipped", "delivered", "returned", "refunded"].includes(s)) return "shipped";
  return "open";
}

function joinAddress(parts: (string | null | undefined)[]): string | null {
  const text = parts.map((p) => String(p ?? "").trim()).filter(Boolean).join(", ");
  return text || null;
}

/** Amazon orders of one client, with their item lines. */
export async function amazonChannelOrders(clientId: string): Promise<ChannelOrder[]> {
  const orders = await AmazonOrder.list(clientId, 20_000);
  const out: ChannelOrder[] = [];
  for (const o of orders as any[]) {
    if (!o?.amazonOrderId || o.isDemoData) continue;
    out.push({
      channel: "Amazon",
      externalOrderId: o.amazonOrderId,
      orderDate: o.orderDate ?? null,
      state: amazonState(o.amazonOrderStatus),
      fulfilment: o.fulfilmentType ?? null,
      address: joinAddress([
        o.deliveryAddress?.addressLine1,
        o.deliveryAddress?.addressLine2,
        o.deliveryAddress?.city,
        o.deliveryAddress?.state,
        o.deliveryAddress?.postalCode,
      ]),
      city: o.deliveryAddress?.city || null,
      stateName: o.deliveryAddress?.state || null,
      // The order carries its first item; real item lines are loaded below
      // only for orders that need creating or updating.
      lines: o.amazonSku
        ? [{ sku: o.amazonSku, name: o.productName || o.amazonSku, quantity: Number(o.quantity) || 0, unitPrice: Number(o.sellingPrice) || 0 }]
        : [],
    });
  }
  return out;
}

/** All item lines of one Amazon order (current OrderItemId-keyed records win over older copies). */
export async function amazonOrderLines(amazonOrderId: string): Promise<ChannelOrderLine[]> {
  const { items } = await db.queryByPk(`MARKETPLACE_AMAZON_ORDER_ITEM#${amazonOrderId}`, { limit: 200 });
  const keyed = (items as any[]).filter((i) => i.orderItemId);
  const rows = keyed.length ? keyed : (items as any[]);
  const bySku = new Map<string, ChannelOrderLine>();
  for (const i of rows) {
    const sku = String(i.sellerSku || "").trim();
    const qty = Number(i.quantity) || 0;
    if (!sku || qty <= 0) continue;
    const key = keyed.length ? String(i.orderItemId) : sku;
    bySku.set(key, { sku, name: i.productName || sku, quantity: qty, unitPrice: Number(i.unitPrice) || 0 });
  }
  return [...bySku.values()];
}

export function flipkartState(status: string | null | undefined): ChannelOrderState {
  const s = String(status || "").toUpperCase();
  if (s.includes("CANCEL")) return "cancelled";
  if (["SHIPPED", "DELIVERED", "RETURNED", "RETURN_REQUESTED", "COMPLETED"].some((x) => s.includes(x))) return "shipped";
  return "open";
}

export async function flipkartChannelOrders(clientId: string): Promise<ChannelOrder[]> {
  const rows = await FlipkartOrder.list(clientId);
  const byOrder = new Map<string, ChannelOrder>();
  for (const r of rows as any[]) {
    if (!r?.flipkartOrderId || r.isDemoData) continue;
    const order =
      byOrder.get(r.flipkartOrderId) ??
      {
        channel: "Flipkart" as const,
        externalOrderId: r.flipkartOrderId,
        orderDate: r.orderDate ?? null,
        state: flipkartState(r.orderStatus),
        fulfilment: r.fulfilmentType ?? null,
        address: joinAddress([r.deliveryAddress?.addressLine1, r.deliveryAddress?.city, r.deliveryAddress?.state, r.deliveryAddress?.pincode]),
        city: r.deliveryAddress?.city || null,
        stateName: r.deliveryAddress?.state || null,
        lines: [] as ChannelOrderLine[],
      };
    // One row per order item; the same item may appear more than once.
    if (!order.lines.some((l) => (l as any).itemId === r.orderItemId)) {
      order.lines.push({ sku: r.sku, name: r.title || r.sku, quantity: Number(r.quantity) || 0, unitPrice: Number(r.sellingPrice) || 0, itemId: r.orderItemId } as any);
    }
    byOrder.set(r.flipkartOrderId, order);
  }
  return [...byOrder.values()];
}

export function myntraState(status: string | null | undefined): ChannelOrderState {
  const s = String(status || "").toUpperCase();
  if (s.includes("CANCEL") || s === "LOST") return "cancelled";
  if (["SHIPPED", "DELIVERED", "RTO", "RETURN"].some((x) => s.includes(x))) return "shipped";
  return "open";
}

export async function myntraChannelOrders(): Promise<ChannelOrder[]> {
  const orders = await Myntra.listOrders();
  return (orders as any[])
    .filter((o) => o?.sellerOrderId && !o.isDemoData)
    .map((o) => ({
      channel: "Myntra" as const,
      externalOrderId: o.sellerOrderId,
      orderDate: o.orderDate ?? null,
      state: myntraState(o.status),
      fulfilment: o.warehouse ? `Warehouse ${o.warehouse}` : null,
      address: joinAddress([o.receiverCity, o.receiverState, o.receiverZipcode]),
      city: o.receiverCity || null,
      stateName: o.receiverState || null,
      lines: (o.orderLines ?? []).map((l: any) => {
        const qty = Number(l.quantity) || 0;
        const amount = Number(l.lineFinalAmount ?? l.mrp ?? 0) || 0;
        return { sku: l.sku, name: l.sku, quantity: qty, unitPrice: qty > 0 ? amount / qty : amount };
      }),
    }));
}

/**
 * Channels to mirror into Sales Orders, from MARKETPLACE_SO_CHANNELS
 * (comma-separated: amazon, flipkart, myntra). Default: amazon only, since the
 * Flipkart and Myntra connections still carry test orders.
 */
export function enabledChannels(raw = process.env.MARKETPLACE_SO_CHANNELS): MarketplaceChannel[] {
  const names = String(raw ?? "amazon")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const all: Record<string, MarketplaceChannel> = { amazon: "Amazon", flipkart: "Flipkart", myntra: "Myntra" };
  if (names.includes("none") || names.includes("off")) return [];
  return [...new Set(names.map((n) => all[n]).filter(Boolean))];
}

/** Amazon: load full item lines only for orders that will be created or changed. */
async function withAmazonLines(orders: ChannelOrder[]): Promise<ChannelOrder[]> {
  const refs = await loadRefs("Amazon");
  const out: ChannelOrder[] = [];
  for (const o of orders) {
    const ref = refs.get(o.externalOrderId);
    const needsLines =
      (!ref || !ref.salesOrderId) ? o.state !== "cancelled" : ref.state !== o.state;
    if (needsLines) {
      const lines = await amazonOrderLines(o.externalOrderId).catch(() => [] as ChannelOrderLine[]);
      out.push(lines.length ? { ...o, lines } : o);
    } else {
      out.push(ref ? { ...o, lines: [] } : o);
    }
  }
  return out;
}

/** Mirror every enabled channel's orders into Sales Orders. Safe to run on every sync. */
export async function syncMarketplaceSalesOrders(
  clientId: string,
  channels: MarketplaceChannel[] = enabledChannels(),
): Promise<SalesOrderSyncResult[]> {
  const results: SalesOrderSyncResult[] = [];
  if (!channels.length) return results;
  const index = await loadProductIndex(clientId);
  for (const channel of channels) {
    try {
      const orders =
        channel === "Amazon"
          ? await withAmazonLines(await amazonChannelOrders(clientId))
          : channel === "Flipkart"
            ? await flipkartChannelOrders(clientId)
            : await myntraChannelOrders();
      results.push(await syncChannelOrders(clientId, channel, orders, index));
    } catch (err: any) {
      results.push({ channel, seen: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 1, errors: [String(err?.message || err)] });
    }
  }
  return results;
}
