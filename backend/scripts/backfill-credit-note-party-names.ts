/**
 * Backfill `counterparty` on existing credit/debit notes so it stores the
 * company name (customer company / supplier company) instead of the contact
 * person. This matches the API GET enrichment and the Tally voucher party
 * resolution.
 *
 * Usage:
 *   npx tsx scripts/backfill-credit-note-party-names.ts --dry-run
 *   npx tsx scripts/backfill-credit-note-party-names.ts --apply
 *   npx tsx scripts/backfill-credit-note-party-names.ts --apply --client-id <id>
 */
import { listAllByType } from "../src/dynamodb.js";
import * as CDNote from "../src/models/credit-debit-note.js";
import * as Invoice from "../src/models/invoice.js";
import * as Debtor from "../src/models/debtor.js";
import * as PurchaseInvoice from "../src/models/purchase-invoice.js";
import * as Supplier from "../src/models/supplier.js";
import * as Vendor from "../src/models/vendor.js";

const apply = process.argv.includes("--apply");

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const clientIdFilter = argValue("--client-id") || process.env.BACKFILL_CLIENT_ID || undefined;
const limit = Math.max(0, parseInt(argValue("--limit") || "0", 10) || 0);

const norm = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();

function newCache() {
  return {
    invoices: new Map<string, any>(),
    purchases: new Map<string, any>(),
    debtors: new Map<string, any>(),
    suppliers: new Map<string, any>(),
    vendors: new Map<string, any>(),
  };
}

async function cached<T>(map: Map<string, any>, id: string, load: () => Promise<T>) {
  if (!map.has(id)) map.set(id, await load().catch(() => null));
  return map.get(id);
}

async function resolvePartyCompany(note: any, cache: ReturnType<typeof newCache>): Promise<string | null> {
  const invRef =
    note.invoiceId ||
    note.sourceInvoiceId ||
    note.appliedInvoiceId ||
    note.marketplaceLinks?.invoiceRecordId ||
    null;
  if (invRef) {
    const inv: any = await cached(cache.invoices, invRef, () => Invoice.get(invRef));
    if (inv?.debtorId) {
      const debtor: any = await cached(cache.debtors, inv.debtorId, () => Debtor.get(inv.debtorId));
      if (norm(debtor?.name)) return norm(debtor.name);
    }
  }

  if (note.supplierId) {
    const supplier: any = await cached(cache.suppliers, note.supplierId, () => Supplier.get(note.supplierId));
    if (norm(supplier?.companyName)) return norm(supplier.companyName);
    const vendor: any = await cached(cache.vendors, note.supplierId, () => Vendor.get(note.supplierId));
    if (norm(vendor?.name)) return norm(vendor.name);
  }

  const piRef = note.purchaseInvoiceId || note.sourcePurchaseInvoiceId || null;
  if (piRef) {
    const pi: any = await cached(cache.purchases, piRef, () => PurchaseInvoice.get(piRef));
    const partyId = pi?.vendorId || pi?.supplierId;
    if (partyId) {
      const supplier: any = await cached(cache.suppliers, partyId, () => Supplier.get(partyId));
      if (norm(supplier?.companyName)) return norm(supplier.companyName);
      const vendor: any = await cached(cache.vendors, partyId, () => Vendor.get(partyId));
      if (norm(vendor?.name)) return norm(vendor.name);
    }
    if (norm(pi?.supplierName)) return norm(pi.supplierName);
  }

  return null;
}

async function main() {
  const notes = (await listAllByType("CreditDebitNote")) as any[];
  const scoped = clientIdFilter ? notes.filter((n) => n.clientId === clientIdFilter) : notes;
  const cache = newCache();

  let scanned = 0;
  let resolvable = 0;
  let updated = 0;
  let alreadyCompany = 0;
  let skipped = 0;
  const changes: { id: string; noteNumber: string; from: string | null; to: string }[] = [];

  for (const note of scoped) {
    if (limit > 0 && scanned >= limit) break;
    scanned++;

    const resolved = await resolvePartyCompany(note, cache);
    if (!resolved) {
      skipped++;
      continue;
    }
    resolvable++;

    const current = norm(note.counterparty) || null;
    if (current === resolved) {
      alreadyCompany++;
      continue;
    }

    if (changes.length < 50) {
      changes.push({ id: note.id, noteNumber: note.noteNumber, from: current, to: resolved });
    }

    if (apply) {
      await CDNote.update(note.id, { counterparty: resolved });
    }
    updated++;
  }

  console.log(
    JSON.stringify(
      {
        mode: apply ? "apply" : "dry-run",
        clientId: clientIdFilter ?? null,
        scanned,
        resolvable,
        updated,
        alreadyCompany,
        skipped,
        changes,
        moreChanges: updated > changes.length,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error("Credit note party-name backfill failed:", err);
  process.exit(1);
});
