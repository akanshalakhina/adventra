import "dotenv/config";
import { BatchWriteCommand, DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { config } from "../src/config.js";
import {
  hasAmazonOrderWorkflowLinks,
} from "../src/lib/amazon-order-retention.js";

type Key = { pk: string; sk: string };
type OrderRow = Key & {
  id: string;
  clientId: string;
  amazonOrderId: string;
  orderDate: string;
  updatedAt?: string;
  isDemoData?: boolean;
  estimatedWriteUnits: number;
  [key: string]: unknown;
};

const TABLE = config.dynamodb.tableName;
const RETENTION_DAYS = config.amazon.orderRetentionDays;
const args = new Set(process.argv.slice(2));
const APPLY = args.has("--apply");
const CONFIRM = args.has("--confirm-delete-older-than-7-days");
const HAVE_BACKUP = args.has("--i-have-a-backup");
const STOPPED_SYNC = args.has("--i-have-stopped-amazon-sync");
const CONCURRENCY = 5;
const BATCH_SIZE = 25;
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/ig;
const AMAZON_ORDER_PATTERN = /\b\d{3}-\d{7}-\d{7}\b/g;

if (APPLY && (!CONFIRM || !HAVE_BACKUP || !STOPPED_SYNC)) {
  throw new Error(
    "Deletion requires --confirm-delete-older-than-7-days, --i-have-a-backup, and --i-have-stopped-amazon-sync.",
  );
}

const client = new DynamoDBClient({
  region: config.dynamodb.region,
  endpoint: config.dynamodb.endpoint,
  ...(config.dynamodb.credentials ? { credentials: config.dynamodb.credentials } : {}),
});
const doc = DynamoDBDocumentClient.from(client, {
  marshallOptions: { removeUndefinedValues: true },
});

function pairKey(clientId: string, amazonOrderId: string): string {
  return JSON.stringify([clientId, amazonOrderId]);
}

function addStringReferences(
  value: unknown,
  clientId: string | undefined,
  references: Set<string>,
): void {
  if (typeof value === "string") {
    const identifiers = [
      ...value.matchAll(UUID_PATTERN),
      ...value.matchAll(AMAZON_ORDER_PATTERN),
    ];
    for (const match of identifiers) {
      const id = match[0].toLowerCase();
      references.add(`*|${id}`);
      if (clientId) references.add(`${clientId}|${id}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) addStringReferences(entry, clientId, references);
  } else if (value && typeof value === "object") {
    for (const child of Object.values(value)) {
      addStringReferences(child, clientId, references);
    }
  }
}

function itemOrderDate(item: Record<string, unknown>): number | null {
  const sortKey = String(item.gsi1sk ?? "");
  const match = sortKey.match(/#(\d{4}-\d{2}-\d{2})/);
  const timestamp = Date.parse(match?.[1] ?? "");
  return Number.isFinite(timestamp) ? timestamp : null;
}

function estimateItemBytes(item: Record<string, unknown>): number {
  const bytes = (value: unknown): number => {
    if (value === null || typeof value === "boolean") return 1;
    if (typeof value === "string") return Buffer.byteLength(value, "utf8");
    if (typeof value === "number") return Math.ceil(String(value).length / 2) + 1;
    if (Array.isArray(value)) return 3 + value.reduce((sum, entry) => sum + bytes(entry), 0);
    if (value && typeof value === "object") {
      return 3 + Object.entries(value).reduce(
        (sum, [name, entry]) => sum + Buffer.byteLength(name, "utf8") + bytes(entry),
        0,
      );
    }
    return 0;
  };
  return Object.entries(item).reduce(
    (sum, [name, value]) => sum + Buffer.byteLength(name, "utf8") + bytes(value),
    0,
  );
}

async function scanAndPlan(cutoff: number) {
  const groups = new Map<string, OrderRow[]>();
  const refs = new Map<string, string>();
  const externalReferences = new Set<string>();
  const oldItems: Array<{ key: Key; orderId?: string; bytes: number }> = [];
  let startKey: Record<string, unknown> | undefined;
  let pages = 0;
  let scannedItems = 0;
  let consumedCapacity = 0;
  let demoOrders = 0;
  let invalidOrders = 0;
  let unknownItemDates = 0;
  let recentItems = 0;

  do {
    const response = await doc.send(
      new ScanCommand({
        TableName: TABLE,
        ExclusiveStartKey: startKey,
        ReturnConsumedCapacity: "TOTAL",
      }),
    );
    pages++;
    scannedItems += response.ScannedCount ?? 0;
    consumedCapacity += response.ConsumedCapacity?.CapacityUnits ?? 0;

    for (const item of response.Items ?? []) {
      const type = item.entityType;
      if (type === "MarketplaceAmazonOrder") {
        if (item.isDemoData) {
          demoOrders++;
          continue;
        }
        if (
          typeof item.pk !== "string" ||
          typeof item.sk !== "string" ||
          typeof item.id !== "string" ||
          typeof item.clientId !== "string" ||
          typeof item.amazonOrderId !== "string"
        ) {
          invalidOrders++;
          continue;
        }
        const key = pairKey(item.clientId, item.amazonOrderId);
        const rows = groups.get(key) ?? [];
        const row = item as OrderRow;
        row.estimatedWriteUnits = Math.max(1, Math.ceil(estimateItemBytes(item) / 1024));
        rows.push(row);
        groups.set(key, rows);
        continue;
      }

      if (type === "MarketplaceAmazonOrderItem") {
        if (item.isDemoData) continue;
        const date = itemOrderDate(item);
        if (date === null) {
          unknownItemDates++;
        } else if (date >= cutoff) {
          recentItems++;
        } else {
          if (typeof item.pk !== "string" || typeof item.sk !== "string") {
            throw new Error("An old Amazon order-item row is missing its primary key.");
          }
          oldItems.push({
            key: { pk: item.pk, sk: item.sk },
            orderId: typeof item.orderId === "string" ? item.orderId : undefined,
            bytes: estimateItemBytes(item),
          });
        }
        continue;
      }

      if (type === "MarketplaceAmazonOrderRef") {
        if (
          typeof item.clientId === "string" &&
          typeof item.amazonOrderId === "string" &&
          typeof item.orderId === "string"
        ) {
          refs.set(pairKey(item.clientId, item.amazonOrderId), item.orderId);
        }
        continue;
      }

      addStringReferences(item, typeof item.clientId === "string" ? item.clientId : undefined, externalReferences);
    }

    startKey = response.LastEvaluatedKey as Record<string, unknown> | undefined;
    if (pages % 100 === 0) {
      console.error(`Scanned ${scannedItems} items (${pages} pages)...`);
    }
  } while (startKey);

  const orderDeletes: Key[] = [];
  const retainedOrderIds = new Set<string>();
  let oldOrders = 0;
  let recentOrders = 0;
  let linkedOldOrdersRetained = 0;
  let externalReferenceOrdersRetained = 0;
  let externalAmazonIdGroupsRetained = 0;
  let ordersWithUnknownDates = 0;
  let duplicateOldPairs = 0;
  let duplicateRecentPairs = 0;

  for (const [groupKey, rows] of groups) {
    const refId = refs.get(groupKey);
    const oldRows: OrderRow[] = [];
    const recentRows: OrderRow[] = [];
    for (const row of rows) {
      const timestamp = Date.parse(row.orderDate);
      if (Number.isFinite(timestamp) && timestamp >= cutoff) {
        recentRows.push(row);
        recentOrders++;
      } else {
        if (Number.isFinite(timestamp) && timestamp < cutoff) {
          oldRows.push(row);
          oldOrders++;
        } else {
          ordersWithUnknownDates++;
        }
      }
    }

    if (oldRows.length > 1) duplicateOldPairs++;
    if (recentRows.length > 1) duplicateRecentPairs++;

    const oldKeepers = new Set<OrderRow>();
    for (const row of oldRows) {
      if (hasAmazonOrderWorkflowLinks(row)) {
        oldKeepers.add(row);
        linkedOldOrdersRetained++;
      }
      const id = row.id.toLowerCase();
      const amazonId = row.amazonOrderId.toLowerCase();
      if (
        externalReferences.has(`${row.clientId}|${id}`) ||
        externalReferences.has(`*|${id}`)
      ) {
        oldKeepers.add(row);
        externalReferenceOrdersRetained++;
      }
      if (
        externalReferences.has(`${row.clientId}|${amazonId}`) ||
        externalReferences.has(`*|${amazonId}`)
      ) {
        const canonical = oldRows.find((candidate) => candidate.id === refId) ??
          [...oldRows].sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))[0];
        if (canonical && !oldKeepers.has(canonical)) {
          oldKeepers.add(canonical);
          externalAmazonIdGroupsRetained++;
        }
      }
    }

    for (const row of [...recentRows, ...oldKeepers]) {
      retainedOrderIds.add(row.id);
    }
    for (const row of oldRows) {
      if (!oldKeepers.has(row)) orderDeletes.push({ pk: row.pk, sk: row.sk });
    }
  }

  const itemDeletes: Key[] = [];
  let protectedItems = 0;
  for (const item of oldItems) {
    if (!item.orderId || retainedOrderIds.has(item.orderId)) {
      protectedItems++;
      continue;
    }
    itemDeletes.push(item.key);
  }

  const deletedOrderKeys = new Set(orderDeletes.map((key) => JSON.stringify([key.pk, key.sk])));
  const orderDeleteUnits = [...groups.values()]
    .flat()
    .filter((row) => deletedOrderKeys.has(JSON.stringify([row.pk, row.sk])))
    .reduce((sum, row) => sum + row.estimatedWriteUnits, 0);
  const itemDeleteUnits = oldItems
    .filter((item) => item.orderId && !retainedOrderIds.has(item.orderId))
    .reduce((sum, item) => sum + Math.max(1, Math.ceil(item.bytes / 1024)), 0);

  return {
    pages,
    scannedItems,
    consumedCapacity: Number(consumedCapacity.toFixed(1)),
    uniqueOrderPairs: groups.size,
    oldOrders,
    recentOrders,
    ordersWithUnknownDates,
    demoOrders,
    invalidOrders,
    duplicateOldPairs,
    duplicateRecentPairs,
    linkedOldOrdersRetained,
    externalReferenceOrdersRetained,
    externalAmazonIdGroupsRetained,
    oldOrderItems: oldItems.length,
    recentOrderItems: recentItems,
    unknownOrderItemDates: unknownItemDates,
    protectedOrderItems: protectedItems,
    orderDeletes,
    itemDeletes,
    estimatedDeleteWriteUnits:
      orderDeleteUnits + itemDeleteUnits,
  };
}

async function deleteKeys(keys: Key[], label: string): Promise<void> {
  const batches: Key[][] = [];
  for (let offset = 0; offset < keys.length; offset += BATCH_SIZE) {
    batches.push(keys.slice(offset, offset + BATCH_SIZE));
  }
  let nextBatch = 0;
  let completed = 0;

  const worker = async () => {
    while (nextBatch < batches.length) {
      const batch = batches[nextBatch++];
      let requests = batch.map((key) => ({ DeleteRequest: { Key: key } }));
      for (let attempt = 0; requests.length && attempt < 8; attempt++) {
        const response = await doc.send(
          new BatchWriteCommand({ RequestItems: { [TABLE]: requests } }),
        );
        requests = (response.UnprocessedItems?.[TABLE] ?? []) as typeof requests;
        if (requests.length) {
          await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** attempt));
        }
      }
      if (requests.length) {
        throw new Error(`DynamoDB left ${requests.length} ${label} deletes unprocessed after retries.`);
      }
      completed += batch.length;
      if (completed % 10_000 < BATCH_SIZE || completed === keys.length) {
        console.log(`Deleted ${completed}/${keys.length} ${label}.`);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));
}

async function main() {
  const cutoff = Date.now() - RETENTION_DAYS * 86_400_000;
  console.log(
    `Table=${TABLE} region=${config.dynamodb.region} retentionDays=${RETENTION_DAYS} cutoff=${new Date(cutoff).toISOString()}`,
  );
  console.log(APPLY ? "APPLY MODE: scanning and deleting eligible rows." : "DRY RUN: scanning only; no writes will occur.");

  const plan = await scanAndPlan(cutoff);
  console.log(JSON.stringify({
    scan: {
      pages: plan.pages,
      items: plan.scannedItems,
      readCapacityUnits: plan.consumedCapacity,
    },
    amazonOrders: {
      uniquePairs: plan.uniqueOrderPairs,
      olderThanCutoff: plan.oldOrders,
      withinRetention: plan.recentOrders,
      unknownDateRetained: plan.ordersWithUnknownDates,
      linkedOlderRowsRetained: plan.linkedOldOrdersRetained,
      otherEntityIdReferencesRetained: plan.externalReferenceOrdersRetained,
      otherEntityAmazonIdGroupsRetained: plan.externalAmazonIdGroupsRetained,
      eligibleDeletes: plan.orderDeletes.length,
      duplicateOldPairs: plan.duplicateOldPairs,
      duplicateRecentPairsNotTouched: plan.duplicateRecentPairs,
      demoRowsPreserved: plan.demoOrders,
      rowsWithMissingKeyFieldsPreserved: plan.invalidOrders,
    },
    amazonOrderItems: {
      olderThanCutoff: plan.oldOrderItems,
      withinRetention: plan.recentOrderItems,
      unknownDateRetained: plan.unknownOrderItemDates,
      protectedByRetainedOrder: plan.protectedOrderItems,
      eligibleDeletes: plan.itemDeletes.length,
    },
    estimatedDeleteWriteCapacityUnits: plan.estimatedDeleteWriteUnits,
  }, null, 2));

  if (!APPLY) {
    console.log("Dry run complete. Nothing was deleted.");
    return;
  }

  await deleteKeys(plan.orderDeletes, "Amazon order");
  await deleteKeys(plan.itemDeletes, "Amazon order-item");
  console.log("Retention cleanup complete.");
}

main()
  .catch((error) => {
    console.error("Amazon order retention failed:", error);
    process.exitCode = 1;
  })
  .finally(() => client.destroy());
