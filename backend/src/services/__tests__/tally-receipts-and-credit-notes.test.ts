import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => new Map<string, any>());
const batches = vi.hoisted(() => new Map<string, any>());
const exportRecs = vi.hoisted(() => new Map<string, any>());

vi.mock("../../dynamodb.js", () => ({
  nowISO: () => "2026-12-01T10:00:00.000Z",
  todayDate: () => "2026-12-01",
  getItem: vi.fn(async (pk: string) => store.get(pk) ?? null),
  putItem: vi.fn(async (item: any) => {
    store.set(item.pk, item);
    return item;
  }),
  listAllByType: vi.fn(async (entityType: string) =>
    [...store.values()].filter((item) => item.entityType === entityType),
  ),
  queryByPk: vi.fn(async () => ({ items: [] as any[], lastKey: undefined })),
}));

vi.mock("../../models/tally.js", async () => {
  const actual = await vi.importActual<typeof import("../../models/tally.js")>("../../models/tally.js");
  return {
    ...actual,
    getConfig: vi.fn(async (cid: string) => store.get(`TALLY_CONFIG#${cid}`) ?? null),
    listExportRecords: vi.fn(async () => [...exportRecs.values()]),
    listBatchSummaries: vi.fn(async () => [...batches.values()]),
    createBatch: vi.fn(async (data: any) => {
      const batch = { ...data, batchNumber: `TALLY-TEST-${batches.size + 1}` };
      batches.set(batch.id, batch);
      return batch;
    }),
    upsertExportRecord: vi.fn(async (_cid: string, rec: any) => {
      exportRecs.set(`${rec.exportType}|${rec.sourceId}`, rec);
      return rec;
    }),
  };
});

import { SUGGESTED_MAPPING } from "../../models/tally.js";
import { generateBatch, listSelectable, validateRecords } from "../tally/engine.js";

const CLIENT_ID = "client-1";
const DEBTOR_ID = "debtor-1";
const PRODUCT_ID = "prod-1";

function seedBaseFixtures() {
  store.clear();
  batches.clear();
  exportRecs.clear();

  store.set("TALLY_CONFIG#shared", {
    pk: "TALLY_CONFIG#shared",
    sk: "TALLY_CONFIG#shared",
    entityType: "TallyConfig",
    clientId: "shared",
    companyName: "Whizunik",
    homeState: "Uttar Pradesh",
    gstin: "09AABCU9603R1ZM",
    gstRegistrationType: "Regular",
    dispatchFromName: "Whizunik Dispatch",
    dispatchFromAddress: "Plot 10, Sector 18",
    dispatchFromPlace: "Noida",
    dispatchFromPincode: "201301",
    godownName: "Main Warehouse",
    defaultUnit: "pics",
    stockGroup: "Primary",
    batchName: "Primary Batch",
    gstApplicableFrom: "2026-04-01",
    allowDuplicateReExport: false,
    mappings: {
      ...SUGGESTED_MAPPING,
      salesLedger: "Sales",
      bankLedger: "HDFC Bank",
      roundOffLedger: "Round Off",
    },
  });

  store.set(`DEBTOR#${DEBTOR_ID}`, {
    pk: `DEBTOR#${DEBTOR_ID}`,
    sk: `DEBTOR#${DEBTOR_ID}`,
    entityType: "Debtor",
    id: DEBTOR_ID,
    name: "Metro Retail Pvt Ltd",
    state: "Uttar Pradesh",
    billingAddress: "12 MG Road, Lucknow",
  });

  store.set(`PRODUCT#${PRODUCT_ID}`, {
    pk: `PRODUCT#${PRODUCT_ID}`,
    sk: `PRODUCT#${PRODUCT_ID}`,
    entityType: "Product",
    id: PRODUCT_ID,
    sku: "SHOE-001",
    name: "Running Shoes",
    hsnCode: "64041100",
    unitOfMeasure: "pics",
    gstRate: 18,
  });
}

describe("Tally receipts and credit notes export", () => {
  beforeEach(() => {
    seedBaseFixtures();
  });

  it("lists and exports synthetic receipts from paid invoices without 'No records selected for export'", async () => {
    store.set("INVOICE#inv-1", {
      pk: "INVOICE#inv-1",
      sk: "INVOICE#inv-1",
      entityType: "Invoice",
      id: "inv-1",
      clientId: CLIENT_ID,
      debtorId: DEBTOR_ID,
      invoiceNumber: "ADV-26/27-SI-001",
      issueDate: "2026-11-20",
      paidDate: "2026-11-25",
      status: "paid",
      amount: 1180,
      grandTotal: 1180,
      amountReceived: 1180,
      utrReference: "UTR-BULK-001",
    });

    const selectable = await listSelectable(CLIENT_ID, "receipts");
    expect(selectable).toHaveLength(1);
    expect(selectable[0].sourceId).toBe("invoice-receipt:inv-1");
    expect(selectable[0].amount).toBe(1180);

    const validation = await validateRecords(CLIENT_ID, "receipts", ["invoice-receipt:inv-1"]);
    expect(validation.configError).toBeNull();
    expect(validation.records).toHaveLength(1);
    expect(validation.records[0].errors).toEqual([]);

    const batchRes = await generateBatch({
      clientId: CLIENT_ID,
      exportType: "receipts",
      ids: ["invoice-receipt:inv-1"],
      force: true,
    });
    expect(batchRes.validationFailed).toBe(false);
    if (!batchRes.validationFailed) {
      expect(batchRes.batch.recordCount).toBe(1);
      expect(batchRes.batch.totals.grandTotal).toBe(1180);
      expect(batchRes.xml).toContain('<VOUCHER VCHTYPE="Receipt" ACTION="Create"');
      expect(batchRes.xml).toContain("<NAME>ADV-26/27-SI-001</NAME>");
      expect(batchRes.xml).toContain("<LEDGERNAME>HDFC Bank</LEDGERNAME>");
      expect(batchRes.xml).toContain("<LEDGERNAME>Metro Retail Pvt Ltd</LEDGERNAME>");
    }
  });

  it("computes remaining synthetic receipt amount accurately alongside partial PaymentReceipts", async () => {
    store.set("INVOICE#inv-2", {
      pk: "INVOICE#inv-2",
      sk: "INVOICE#inv-2",
      entityType: "Invoice",
      id: "inv-2",
      clientId: CLIENT_ID,
      debtorId: DEBTOR_ID,
      invoiceNumber: "ADV-26/27-SI-002",
      issueDate: "2026-11-20",
      paidDate: "2026-11-26",
      status: "paid",
      amount: 1000,
      grandTotal: 1000,
      amountReceived: 1000,
    });
    store.set("PAYRECEIPT#rct-1", {
      pk: "PAYRECEIPT#rct-1",
      sk: "PAYRECEIPT#rct-1",
      entityType: "PaymentReceipt",
      id: "rct-1",
      clientId: CLIENT_ID,
      invoiceId: "inv-2",
      invoiceNumber: "ADV-26/27-SI-002",
      amount: 400,
      receiptDate: "2026-11-22",
      submittedAt: "2026-11-22",
      status: "verified",
      utr: "UTR-PART-1",
    });

    const selectable = await listSelectable(CLIENT_ID, "receipts");
    expect(selectable.map((r) => [r.sourceId, r.amount])).toEqual([
      ["rct-1", 400],
      ["invoice-receipt:inv-2", 600],
    ]);

    const syntheticOnly = await generateBatch({
      clientId: CLIENT_ID,
      exportType: "receipts",
      ids: ["invoice-receipt:inv-2"],
      force: true,
    });
    expect(syntheticOnly.validationFailed).toBe(false);
    if (!syntheticOnly.validationFailed) {
      expect(syntheticOnly.batch.totals.grandTotal).toBe(600);
      expect(syntheticOnly.xml).toContain("<AMOUNT>600.00</AMOUNT>");
    }
  });

  it("lists and exports both sales-return and accounting credit notes in the credit-notes tab", async () => {
    store.set("INVOICE#inv-3", {
      pk: "INVOICE#inv-3",
      sk: "INVOICE#inv-3",
      entityType: "Invoice",
      id: "inv-3",
      clientId: CLIENT_ID,
      debtorId: DEBTOR_ID,
      invoiceNumber: "ADV-26/27-SI-003",
      issueDate: "2026-11-18",
      status: "approved",
      amount: 2360,
      grandTotal: 2360,
    });

    // 1. Sales return credit note with inventory line item
    store.set("CD_NOTE#cn-return", {
      pk: "CD_NOTE#cn-return",
      sk: "CD_NOTE#cn-return",
      entityType: "CreditDebitNote",
      id: "cn-return",
      clientId: CLIENT_ID,
      kind: "credit",
      noteNumber: "CR-20261201-0001",
      noteDate: "2026-12-01",
      amount: 1180,
      subtotal: 1000,
      taxRate: 18,
      taxAmount: 180,
      status: "pending",
      invoiceId: "inv-3",
      counterparty: "Metro Retail Pvt Ltd",
      reason: "Damaged goods",
      source: "sales-return",
      lineItems: [
        {
          productId: PRODUCT_ID,
          sku: "SHOE-001",
          name: "Running Shoes",
          unit: "pics",
          hsnCode: "64041100",
          quantity: 1,
          unitPrice: 1180,
          gstRate: 18,
          lineTotal: 1180,
        },
      ],
    });

    // 2. Non-inventory credit note created from Credit & Debit Notes page
    store.set("CD_NOTE#cn-discount", {
      pk: "CD_NOTE#cn-discount",
      sk: "CD_NOTE#cn-discount",
      entityType: "CreditDebitNote",
      id: "cn-discount",
      clientId: CLIENT_ID,
      kind: "credit",
      noteNumber: "CN-DISC-001",
      noteDate: "2026-12-01",
      amount: 590,
      subtotal: 500,
      taxRate: 18,
      taxAmount: 90,
      status: "pending",
      invoiceId: "inv-3",
      counterparty: "Metro Retail Pvt Ltd",
      reason: "Volume rebate",
      source: "generated",
      lineItems: [
        {
          description: "Quarterly discount",
          quantity: 1,
          unitPrice: 500,
          lineTotal: 500,
        },
      ],
    });

    const selectable = await listSelectable(CLIENT_ID, "credit-notes");
    expect(selectable.map((r) => r.sourceId)).toEqual(["cn-return", "cn-discount"]);

    const batchRes = await generateBatch({
      clientId: CLIENT_ID,
      exportType: "credit-notes",
      ids: ["cn-return", "cn-discount"],
      force: true,
    });
    expect(batchRes.validationFailed).toBe(false);
    if (!batchRes.validationFailed) {
      expect(batchRes.batch.recordCount).toBe(2);
      expect(batchRes.xml).toContain("<REFERENCE>CR-20261201-0001</REFERENCE>");
      expect(batchRes.xml).toContain("<STOCKITEMNAME>Running Shoes</STOCKITEMNAME>");
      expect(batchRes.xml).toContain("<REFERENCE>CN-DISC-001</REFERENCE>");
      expect(batchRes.xml).toContain('OBJVIEW="Accounting Voucher View"');
    }
  });
});
