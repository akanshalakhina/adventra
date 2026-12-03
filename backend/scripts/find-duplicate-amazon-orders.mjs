// Finds duplicate Amazon order records in DynamoDB and, only when asked, deletes them.
//
// Default is a DRY RUN: it only reads (ScanCommand) and changes nothing.
//
// Delete mode needs all three flags:
//   node scripts/find-duplicate-amazon-orders.mjs --apply --i-have-a-backup --expect=<N>
// where <N> is the "PLANNED DELETES" number from the dry run. If the fresh scan
// plans a different number, or any (user + order) pair would lose all its copies,
// it stops before deleting anything.
//
// Delete mode removes ONLY MarketplaceAmazonOrder records listed as DELETE.
// Each delete is conditional: the record must still be a MarketplaceAmazonOrder
// with the same clientId and amazonOrderId, so nothing else can be removed.
// Order items, ref records, other users' copies and every other record type are
// never touched.
//
// A duplicate is a second (or third...) MarketplaceAmazonOrder record for the
// same user (clientId) and the same Amazon Order ID. Copies of one Amazon order
// under different users are NOT counted here: those wait for the shared-access
// change and are only reported as a number.
//
// For every (clientId, amazonOrderId) group the script picks ONE record to keep:
//   1. the record the lookup ("ref") record points at, if it still exists;
//   2. otherwise the record with workflow links (sales order, dispatch, invoice...);
//   3. otherwise the most recently updated record.
// Every other record in the group is a planned delete, unless it is protected:
//   - it has workflow links of its own, or
//   - another record in the table mentions its id.
//
// Run from the backend folder:
//   node scripts/find-duplicate-amazon-orders.mjs
//
// Output: a summary on screen, and a CSV of every planned delete in
// backend/backups/ (git-ignored).

import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";

const TABLE = process.env.DYNAMODB_TABLE || "adventra";
const REGION = process.env.AWS_REGION || "ap-south-1";

const ARGS = process.argv.slice(2);
const APPLY = ARGS.includes("--apply");
const HAVE_BACKUP = ARGS.includes("--i-have-a-backup");
const EXPECT_ARG = ARGS.find((a) => a.startsWith("--expect="));
const EXPECTED = EXPECT_ARG ? Number(EXPECT_ARG.split("=")[1]) : null;
const CONCURRENCY = 10;

if (APPLY && (!HAVE_BACKUP || !Number.isInteger(EXPECTED))) {
  console.error("Delete mode needs: --apply --i-have-a-backup --expect=<PLANNED DELETES from the dry run>");
  process.exit(1);
}

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

// Same fields Ram's retention script treats as "this order is in use".
const WORKFLOW_LINK_FIELDS = [
  "salesOrderId", "salesOrderNumber", "invoiceRecordId", "dispatchId", "dispatchNumber",
  "warehouseTaskId", "internalSku", "productId", "courier", "awbNumber",
  "trackingStatus", "shippedAt", "deliveredAt", "whizunikStatus",
];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function hasWorkflowLinks(row) {
  return WORKFLOW_LINK_FIELDS.some((f) => row[f] !== undefined && row[f] !== null && row[f] !== "");
}

function isDemo(row) {
  return Boolean(row.isDemoData) || /demo/i.test(String(row.amazonOrderId)) || /demo/i.test(String(row.clientId));
}

// Collects every UUID mentioned anywhere in a record (to find records that point at an order).
function collectIds(value, out) {
  if (typeof value === "string") {
    for (const m of value.matchAll(UUID)) out.add(m[0].toLowerCase());
  } else if (Array.isArray(value)) {
    for (const v of value) collectIds(v, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectIds(v, out);
  }
}

async function scanTable() {
  const orders = [];
  const refs = new Map(); // "clientId|amazonOrderId" -> orderId
  const items = [];
  const mentionedIds = new Set(); // ids mentioned by records other than orders, refs and items
  let startKey;
  let pages = 0;
  let scanned = 0;
  let readUnits = 0;

  do {
    const res = await doc.send(new ScanCommand({
      TableName: TABLE,
      ExclusiveStartKey: startKey,
      ReturnConsumedCapacity: "TOTAL",
    }));
    pages++;
    scanned += res.ScannedCount ?? 0;
    readUnits += res.ConsumedCapacity?.CapacityUnits ?? 0;

    for (const it of res.Items ?? []) {
      switch (it.entityType) {
        case "MarketplaceAmazonOrder":
          orders.push(it);
          break;
        case "MarketplaceAmazonOrderRef":
          refs.set(`${it.clientId}|${it.amazonOrderId}`, it.orderId);
          break;
        case "MarketplaceAmazonOrderItem":
          items.push({ pk: it.pk, sk: it.sk, orderId: it.orderId, clientId: it.clientId, amazonOrderId: it.amazonOrderId });
          break;
        default: {
          const ids = new Set();
          collectIds(it, ids);
          if (it.id) ids.delete(String(it.id).toLowerCase()); // a record's own id is not a reference
          for (const id of ids) mentionedIds.add(id);
        }
      }
    }
    startKey = res.LastEvaluatedKey;
    if (pages % 25 === 0) console.error(`  scanned ${scanned} records (${pages} pages)...`);
  } while (startKey);

  return { orders, refs, items, mentionedIds, pages, scanned, readUnits };
}

function pickKeeper(rows, refOrderId) {
  const byRef = rows.find((r) => r.id === refOrderId);
  if (byRef) return { keeper: byRef, reason: "ref" };
  const newestFirst = [...rows].sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
  const linked = newestFirst.find(hasWorkflowLinks);
  if (linked) return { keeper: linked, reason: "workflow-links" };
  return { keeper: newestFirst[0], reason: "newest" };
}

function csvCell(v) {
  const s = v === undefined || v === null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function main() {
  console.log(`DRY RUN (read-only). Table=${TABLE} region=${REGION}`);
  console.log("Scanning the whole table once. This reads data only; nothing is changed.\n");

  const { orders, refs, items, mentionedIds, pages, scanned, readUnits } = await scanTable();

  const demoOrders = orders.filter(isDemo);
  const realOrders = orders.filter((o) => !isDemo(o));

  // Group real orders by user + Amazon order.
  const groups = new Map();
  for (const o of realOrders) {
    const k = `${o.clientId}|${o.amazonOrderId}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(o);
  }

  const planned = []; // records to delete
  const protectedRows = []; // duplicates we will NOT delete
  const keepIds = new Set();
  const refsToRepoint = []; // groups whose ref does not point at the keeper
  const keeperReasons = { ref: 0, "workflow-links": 0, newest: 0 };
  let duplicateGroups = 0;

  for (const [k, rows] of groups) {
    const refOrderId = refs.get(k);
    const { keeper, reason } = pickKeeper(rows, refOrderId);
    keepIds.add(keeper.id);
    if (rows.length === 1) {
      if (refOrderId !== keeper.id) refsToRepoint.push({ group: k, refOrderId: refOrderId ?? "(no ref)", keeperId: keeper.id });
      continue;
    }

    duplicateGroups++;
    keeperReasons[reason]++;
    if (refOrderId !== keeper.id) refsToRepoint.push({ group: k, refOrderId: refOrderId ?? "(no ref)", keeperId: keeper.id });

    for (const r of rows) {
      if (r.id === keeper.id) continue;
      const linked = hasWorkflowLinks(r);
      const mentioned = mentionedIds.has(String(r.id).toLowerCase());
      if (linked || mentioned) {
        keepIds.add(r.id);
        protectedRows.push({ r, keeper, why: linked ? "has workflow links" : "another record mentions this id" });
      } else {
        planned.push({ r, keeper, reason });
      }
    }
  }

  // Items: which order record does each item hang off?
  const allOrderIds = new Set(orders.map((o) => o.id));
  const plannedIds = new Set(planned.map((p) => p.r.id));
  const itemsOnDeletedOrders = items.filter((i) => plannedIds.has(i.orderId));
  const itemsAlreadyOrphaned = items.filter((i) => i.orderId && !allOrderIds.has(i.orderId));

  // Safety check: after the planned deletes, does every group still have at least one order?
  const remainingPerGroup = new Map();
  for (const o of realOrders) {
    if (plannedIds.has(o.id)) continue;
    const k = `${o.clientId}|${o.amazonOrderId}`;
    remainingPerGroup.set(k, (remainingPerGroup.get(k) ?? 0) + 1);
  }
  const groupsLost = [...groups.keys()].filter((k) => !remainingPerGroup.get(k)).length;

  const distinctAmazonOrders = new Set(realOrders.map((o) => o.amazonOrderId)).size;
  const users = new Set(realOrders.map((o) => o.clientId)).size;

  console.log("================ SUMMARY (nothing was deleted) ================");
  console.log(`Records scanned:                         ${scanned}  (${pages} pages, ~${Math.round(readUnits)} read units)`);
  console.log(`Amazon order records (all):              ${orders.length}`);
  console.log(`  demo/test orders (left alone):         ${demoOrders.length}`);
  console.log(`  real orders:                           ${realOrders.length}`);
  console.log("");
  console.log(`Distinct real Amazon orders:             ${distinctAmazonOrders}`);
  console.log(`Users (clientId) holding them:           ${users}`);
  console.log(`(user + Amazon order) pairs:             ${groups.size}   <- records that should exist`);
  console.log(`  pairs with more than one copy:         ${duplicateGroups}`);
  console.log(`    keeper chosen by ref record:         ${keeperReasons.ref}`);
  console.log(`    keeper chosen by workflow links:     ${keeperReasons["workflow-links"]}`);
  console.log(`    keeper chosen as newest:             ${keeperReasons.newest}`);
  console.log("");
  console.log(`PLANNED DELETES (same-user duplicates):  ${planned.length}`);
  console.log(`Protected duplicates (kept, review):     ${protectedRows.length}`);
  console.log(`Order records left after delete:         ${realOrders.length - planned.length}`);
  console.log(`Pairs that would lose ALL copies:        ${groupsLost}   <- must be 0`);
  console.log("");
  const refMissing = refsToRepoint.filter((x) => x.refOrderId === "(no ref)").length;
  const refToGoneOrder = refsToRepoint.filter((x) => x.refOrderId !== "(no ref)" && !allOrderIds.has(x.refOrderId)).length;
  console.log(`Ref records to re-point to the keeper:   ${refsToRepoint.length}`);
  console.log(`  order has no ref record at all:        ${refMissing}`);
  console.log(`  ref points at an order that is gone:   ${refToGoneOrder}`);
  console.log(`  ref points at a different live copy:   ${refsToRepoint.length - refMissing - refToGoneOrder}`);
  console.log(`Order items (all):                       ${items.length}`);
  console.log(`  items on orders planned for delete:    ${itemsOnDeletedOrders.length}   <- need re-pointing or delete`);
  console.log(`  items already pointing at no order:    ${itemsAlreadyOrphaned.length}`);
  console.log("");
  console.log(`Copies kept per user (not touched now):  ${groups.size - distinctAmazonOrders} extra records`);
  console.log("  (one Amazon order stored under several users; waits for the shared-access change)");
  console.log("===============================================================");

  // Detailed CSV for review.
  mkdirSync("backups", { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = `backups/duplicate-amazon-orders-dry-run-${stamp}.csv`;
  const header = ["action", "reason", "clientId", "amazonOrderId", "orderId", "createdAt", "updatedAt", "keeperOrderId", "pk", "sk"];
  const lines = [header.join(",")];
  for (const p of planned) {
    lines.push(["DELETE", `duplicate (keeper by ${p.reason})`, p.r.clientId, p.r.amazonOrderId, p.r.id, p.r.createdAt, p.r.updatedAt, p.keeper.id, p.r.pk, p.r.sk].map(csvCell).join(","));
  }
  for (const p of protectedRows) {
    lines.push(["KEEP-REVIEW", p.why, p.r.clientId, p.r.amazonOrderId, p.r.id, p.r.createdAt, p.r.updatedAt, p.keeper.id, p.r.pk, p.r.sk].map(csvCell).join(","));
  }
  writeFileSync(file, lines.join("\n") + "\n");
  console.log(`\nDetails written to backend/${file}`);

  if (!APPLY) {
    console.log("DRY RUN: nothing was deleted or changed.");
    return;
  }

  // ── Delete mode ──────────────────────────────────────────────────────────
  if (planned.length !== EXPECTED) {
    console.error(`\nSTOPPED: this scan plans ${planned.length} deletes but --expect=${EXPECTED}. Nothing was deleted. Run the dry run again and check.`);
    process.exit(1);
  }
  if (groupsLost !== 0) {
    console.error(`\nSTOPPED: ${groupsLost} (user + order) pairs would lose all copies. Nothing was deleted.`);
    process.exit(1);
  }
  if (planned.some((p) => p.r.entityType !== "MarketplaceAmazonOrder" || keepIds.has(p.r.id))) {
    console.error("\nSTOPPED: a planned delete is not a duplicate order record. Nothing was deleted.");
    process.exit(1);
  }

  console.log(`\nDELETE MODE: deleting ${planned.length} duplicate Amazon order records...`);
  const logFile = `backups/duplicate-amazon-orders-deleted-${stamp}.csv`;
  const log = ["result,clientId,amazonOrderId,orderId,pk,sk"];
  let done = 0;
  let deleted = 0;
  let skipped = 0;
  let failed = 0;

  const queue = [...planned];
  async function worker() {
    while (queue.length) {
      const { r } = queue.shift();
      let result = "deleted";
      try {
        await doc.send(new DeleteCommand({
          TableName: TABLE,
          Key: { pk: r.pk, sk: r.sk },
          // Only delete if it is still this exact duplicate order record.
          ConditionExpression: "entityType = :t AND clientId = :c AND amazonOrderId = :a AND id = :i",
          ExpressionAttributeValues: { ":t": "MarketplaceAmazonOrder", ":c": r.clientId, ":a": r.amazonOrderId, ":i": r.id },
        }));
        deleted++;
      } catch (err) {
        if (err.name === "ConditionalCheckFailedException") {
          result = "skipped-changed-or-gone";
          skipped++;
        } else {
          result = `failed-${err.name}`;
          failed++;
        }
      }
      log.push([result, r.clientId, r.amazonOrderId, r.id, r.pk, r.sk].map(csvCell).join(","));
      done++;
      if (done % 500 === 0) console.log(`  ${done}/${planned.length} (deleted ${deleted}, skipped ${skipped}, failed ${failed})`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  writeFileSync(logFile, log.join("\n") + "\n");

  console.log("\n================ DELETE RESULT ================");
  console.log(`Deleted:                      ${deleted}`);
  console.log(`Skipped (changed or gone):    ${skipped}`);
  console.log(`Failed (can be re-run):       ${failed}`);
  console.log(`Log of every record:          backend/${logFile}`);
  console.log("Run the dry run again: PLANNED DELETES should now be 0.");
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error("Dry run failed:", err);
  process.exit(1);
});
