# DynamoDB storage analysis — `adventra`

**Scope:** Read-only inspection of DynamoDB table `adventra` in `ap-south-1`.
No table data, indexes, or settings were modified.

## Executive findings

- At the time of `DescribeTable`, the base table was **731,511,589 bytes**
  (about **697.8 MiB**) with **871,151** items. It was `ACTIVE`,
  `PAY_PER_REQUEST`, and had **no GSIs**.
- A complete sequential scan returned **871,300** items in 698 pages and
  consumed **89,623 read-capacity units**. The scan's item count differs
  slightly from `DescribeTable.ItemCount`, which is an approximate,
  asynchronously updated metric.
- The largest category is `MarketplaceAmazonOrder`: **689,355 items** and
  about **558.3 MiB** estimated (**80.3%** of stored item bytes).
- The next largest are `MarketplaceAmazonOrderItem` (**133,572 items**,
  **100.0 MiB**, 14.4%) and `MarketplaceAmazonListing` (**30,593 items**,
  **25.7 MiB**, 3.7%). Together the three categories account for about
  **684.0 MiB / 98.4%** of the estimated table data.
- **Tally XML is not the cause.** The scan found no large inline XML body.
  XML-related values were only `xmlPath` / `xmlSha256` metadata, about 16 KB
  in total. Tally batches account for about **0.162 MiB** across 104 records.
- `MarketplaceAmazonOrder` contains ordinary order fields, including
  `deliveryAddress` and `taxInformation`; the size is primarily the very high
  row count, not a few huge files. The largest estimated attributes across all
  item types were `deliveryAddress` (**58.8 MiB**) and `taxInformation`
  (**34.2 MiB**).
- Deleting the GSIs did **not** remove their key attributes from stored items.
  The remaining `gsi1pk`, `gsi1sk`, `gsi2pk`, and `gsi2sk` fields total an
  estimated **139.2 MiB** (about **20.0%** of table data). Removing them could
  save storage only after the application no longer relies on those keys and
  stops writing them.
- The table grew from **629,202,290 bytes / 748,019 items** in the earlier
  2026-11-26 metadata check to **731,511,589 bytes / 871,151 items** in this
  check: approximately **102.3 MB** and **123,132 items** more. This is
  consistent with continuing record writes after the GSIs were removed.

## Data size method and limitations

The AWS table-size figure is the authoritative whole-table measurement.
For attribution, the scan estimated each item's DynamoDB size from UTF-8
attribute names and values, with DynamoDB-style overhead for nested maps and
lists. The aggregate estimate was **695.1 MiB**, close to the AWS size of
about **697.8 MiB**. Per-attribute and per-entity figures are therefore
estimates and may not add exactly to AWS's reported size.

The JSON serialization of the scanned items would be about 847.8 MiB; this is
not the billed DynamoDB storage size. No stored values or personal/business
record contents are included in this report.

## Full entity inventory

Estimated sizes below are for the base-table items only. “Top field(s)” names
the largest attributes by estimated bytes within that entity; keys are included
when they are among the largest fields.

| Entity type | Items | Est. MiB | Est. share | Largest fields |
|---|---:|---:|---:|---|
| MarketplaceAmazonOrder | 689,355 | 558.305 | 80.32% | deliveryAddress, taxInformation |
| MarketplaceAmazonOrderItem | 133,572 | 100.017 | 14.39% | productName |
| MarketplaceAmazonListing | 30,593 | 25.657 | 3.69% | productTitle |
| MarketplaceAmazonOrderRef | 9,880 | 4.033 | 0.58% | key/index fields |
| MarketplaceAmazonReturn | 4,175 | 3.207 | 0.46% | key/index fields |
| StockMovement | 691 | 0.762 | 0.11% | key/index fields |
| ForecastVariable | 50 | 0.563 | 0.08% | forecastJson |
| AuditLog | 881 | 0.550 | 0.08% | detail, userAgent |
| MarketplaceMyntraApiCall | 61 | 0.221 | 0.03% | responseBody, requestBody |
| ReminderLog | 449 | 0.218 | 0.03% | key/index fields |
| DocTimeline | 305 | 0.212 | 0.03% | text, key/index fields |
| MarketplaceMyntraEvent | 92 | 0.188 | 0.03% | rawPayload, responseBody |
| TallyBatch | 104 | 0.162 | 0.02% | records, XML metadata |
| WorkflowTask | 168 | 0.145 | 0.02% | requiredAction, linkedDocs |
| NotificationLog | 145 | 0.113 | 0.02% | recipients, subject |
| MarketplaceMyntraOrder | 41 | 0.104 | 0.01% | rawPayload, orderLines |
| GoodsSalesOrder | 33 | 0.075 | 0.01% | lines, addresses |
| TallyExportRecord | 106 | 0.074 | 0.01% | contentHash |
| Product | 60 | 0.063 | 0.01% | imageUrl |
| Invoice | 24 | 0.055 | 0.01% | lines, lineItems |
| MarketplaceAmazonSyncStatus | 59 | 0.051 | 0.01% | error, key/index fields |
| GoodsPurchaseOrder | 15 | 0.040 | <0.01% | lines, delivery/vendor address fields |
| GoodsDispatch | 13 | 0.030 | <0.01% | lines, handlingInstructions |
| MarketplaceFlipkartOrder | 24 | 0.020 | <0.01% | deliveryAddress, title |
| SkuMaster | 40 | 0.018 | <0.01% | key/index fields |
| PurchaseInvoice | 11 | 0.017 | <0.01% | lines |
| Debtor | 19 | 0.017 | <0.01% | billingAddresses, shippingAddresses |
| ExpectedInflow | 22 | 0.015 | <0.01% | key/index fields |
| POClause | 29 | 0.015 | <0.01% | value |
| MarketplaceFlipkartInventory | 20 | 0.013 | <0.01% | title, key/index fields |
| MarketplaceFlipkartListing | 20 | 0.013 | <0.01% | title, key/index fields |
| DomainEvent | 22 | 0.013 | <0.01% | payload, key/index fields |
| Alert | 21 | 0.011 | <0.01% | message |
| PurchaseOrder | 6 | 0.009 | <0.01% | lines, supplierContact |
| CreditDebitNote | 9 | 0.009 | <0.01% | lineItems, marketplaceLinks |
| Supplier | 13 | 0.008 | <0.01% | notes, addressLine |
| MarketplaceDemoOrder | 10 | 0.008 | <0.01% | correlationId, key/index fields |
| DebtorPaymentTerm | 11 | 0.007 | <0.01% | key/index fields |
| WorkflowTaskRef | 34 | 0.006 | <0.01% | taskId, tenantId |
| GoodsReceipt | 4 | 0.005 | <0.01% | lines |
| User | 9 | 0.005 | <0.01% | passwordHash, key/index fields |
| NotificationLogRef | 24 | 0.005 | <0.01% | notificationId, key fields |
| MarketplaceMyntraInventory | 11 | 0.004 | <0.01% | key/index fields |
| MarketplaceSettlement | 3 | 0.004 | <0.01% | reconciliation, breakdown |
| MarketplaceMyntraReturn | 4 | 0.004 | <0.01% | rawPayload, sellerOrderId |
| MarketplaceAmazonInvoiceRecord | 4 | 0.004 | <0.01% | notes, attachmentUrl |
| StockLocation | 7 | 0.003 | <0.01% | key/index fields |
| ExpectedOutflow | 5 | 0.003 | <0.01% | key/index fields |
| MarketplaceFlipkartReturn | 4 | 0.003 | <0.01% | title, key/index fields |
| CashFlowSettings | 7 | 0.003 | <0.01% | key/index fields |
| PurchaseReturn | 2 | 0.003 | <0.01% | lines |
| RecurringExpense | 4 | 0.002 | <0.01% | key/index fields |
| TallyConfig | 2 | 0.002 | <0.01% | mappings |
| NoaToken | 9 | 0.002 | <0.01% | invoiceId |
| Advance | 3 | 0.002 | <0.01% | purchaseOrderId |
| MarketplaceAmazonRefund | 2 | 0.001 | <0.01% | whizunikSalesOrderId |
| MarketplaceAmazonSkuMapping | 2 | 0.001 | <0.01% | key/index fields |
| Quotation | 1 | 0.001 | <0.01% | lines |
| InvoiceTemplate | 1 | 0.001 | <0.01% | companyAddress |
| PaymentReceipt | 1 | 0.001 | <0.01% | invoiceId |
| MarketplaceDemoInvoice | 1 | 0.001 | <0.01% | correlationId |
| CashAccount | 1 | 0.001 | <0.01% | lastUpdatedBy |
| Transporter | 1 | 0.001 | <0.01% | clientId |
| Lead | 1 | 0.001 | <0.01% | assignedTo, clientId |
| UserEmail | 3 | <0.001 | <0.01% | email, userId |
| ReminderSettings | 1 | <0.001 | <0.01% | scheduleDays, updatedBy |

## Largest attributes across all entity types

These are estimated aggregate attribute bytes, not values or row counts for a
single record.

| Attribute | Present in items | Est. MiB |
|---|---:|---:|
| deliveryAddress | 689,450 | 58.829 |
| sk | 871,300 | 51.559 |
| pk | 871,300 | 51.065 |
| gsi1sk | 871,192 | 44.586 |
| gsi1pk | 871,192 | 40.675 |
| clientId | 869,658 | 36.491 |
| taxInformation | 689,355 | 34.186 |
| gsi2sk | 861,350 | 30.416 |
| id | 861,224 | 29.538 |
| entityType | 871,300 | 27.156 |
| createdAt | 860,524 | 27.082 |
| updatedAt | 859,269 | 27.042 |
| amazonOrderId | 836,990 | 25.543 |
| productName | 822,979 | 24.234 |
| gsi2pk | 861,350 | 23.539 |
| orderDate | 689,453 | 19.067 |
| amazonOrderStatus | 689,355 | 16.068 |
| fulfilmentType | 689,379 | 15.779 |
| expectedDispatchDate | 689,408 | 13.807 |
| invoiceStatus | 689,355 | 13.148 |
| sellingPrice | 689,421 | 10.047 |
| shippingMethod | 689,355 | 9.204 |
| quantity | 823,663 | 7.855 |
| discount | 689,355 | 6.574 |
| amazonSku | 689,355 | 6.108 |
| orderId | 143,497 | 5.883 |
| colour | 689,357 | 4.602 |
| sellerSku | 164,165 | 4.549 |
| productTitle | 30,593 | 3.680 |
| size | 689,417 | 3.287 |
| forecastJson | 50 | 0.513 |
| rawPayload | 137 | 0.211 |
| responseBody | 153 | 0.189 |
| detail | 881 | 0.090 |
| userAgent | 698 | 0.080 |

## XML and file storage

- Tally batch metadata is stored in DynamoDB, including `xmlPath`, `xmlSha256`,
  `xmlBytes`, and a compact `records` summary. The batch XML body is written to
  the application filesystem by [engine.ts](</C:/Users/ramsh/Desktop/current projects/adventra-platform/backend/src/services/tally/engine.ts:1525>),
  using `TALLY_EXPORT_DIR` or the default `tally-exports` directory. This is
  not the DynamoDB table.
- General uploaded documents are sent to S3 by [s3.ts](</C:/Users/ramsh/Desktop/current projects/adventra-platform/backend/src/s3.ts:16>).
  DynamoDB may contain references/metadata for those uploads, but the object
  bodies are not included in this table's storage measurement.
- S3 bucket usage and server disk usage were not measured in this DynamoDB
  report; they are separate storage/billing categories.

## Safe next steps

1. The biggest potential reduction is to review the 689,355 Amazon order rows
   and their retention needs, not remove XML files or small log/config
   entities.
2. Before deleting or archiving orders, measure duplicate `amazonOrderId`
   records and distinguish real historical orders from duplicate imports.
   The scan counted rows, not unique order IDs. The table has 9,880
   `MarketplaceAmazonOrderRef` rows versus 689,355 order rows; this mismatch is
   a reason to investigate legacy/backfill history, not proof that rows are
   duplicates. The application model documents this lookup as a deduplication
   aid in [marketplace-amazon-order.ts](</C:/Users/ramsh/Desktop/current projects/adventra-platform/backend/src/models/marketplace-amazon-order.ts:70>).
3. Do not bulk-delete the order entities until the duplicate analysis, a
   recoverable backup, product requirements, and accounting/data-retention
   requirements are reviewed. Archiving old records to S3 can reduce DynamoDB
   storage, but changes how historical order queries work.
4. Because both GSIs are currently absent, restore the required indexes (or
   complete the staged replacement-index migration) before relying on
   application query paths that use them. Removing records is not a substitute
   for restoring those indexes.
5. If the application is deliberately migrated away from both GSIs, remove
   the four unused GSI key attributes from existing rows and stop generating
   them in new writes. The current write helper adds GSI2 keys in
   [entity-index.ts](</C:/Users/ramsh/Desktop/current projects/adventra-platform/backend/src/lib/entity-index.ts>),
   and models also store GSI1 keys. Do not remove these fields while planning
   to recreate or use those indexes.

## Follow-up duplicate and seven-day age audit

The user requested a seven-day Amazon-order retention target. A corrected
read-only scan completed after approval. Its cutoff was
**2026-11-23 07:24:48 UTC** (the instant seven days before the scan).

| Audit measurement | Result |
|---|---:|
| Items scanned | 871,300 |
| Scan pages | 698 |
| Read-capacity units consumed | 89,623 |
| Amazon order rows | 689,355 |
| Unique `(clientId, amazonOrderId)` pairs | 11,603 |
| Pairs with multiple rows | 10,758 |
| Extra rows beyond one row per pair | 677,752 |
| Amazon order rows older than seven days by `orderDate` | 674,605 |
| Amazon order rows within seven days by `orderDate` | 14,750 |
| Amazon order rows without a parseable `orderDate` | 0 |
| Old Amazon order rows with direct workflow ID fields | 3 |
| Old Amazon order rows without those direct workflow IDs | 674,602 |
| Order-reference rows | 9,880 |
| Marketplace Amazon order-item rows | 133,572 |
| Order-item rows older than seven days (date parsed from `gsi1sk`) | 88,916 |
| Order-item rows within seven days | 44,656 |
| Order-item rows without a parseable date | 0 |

Of the duplicate pairs, **9,816** had only old rows, and no duplicate pair had
both old and recent rows. **9,059** duplicate pairs already had an order-ref
record. These counts establish extensive duplication by
`(clientId, amazonOrderId)`; they do not prove that every extra row is safe to
delete. The scan used only the order-row fields `invoiceRecordId`,
`salesOrderId`, `dispatchId`, and `warehouseTaskId` to identify direct workflow
links. It did not resolve every possible cross-entity reference, nor did it
compare full Amazon order snapshots to prove which duplicate is canonical.

The seven-day cutoff is based on the order's `orderDate`, not the row's
`createdAt`. A row for an old order can still have an active workflow; the
three direct links found are not a complete guarantee that no other old order
is referenced elsewhere. Before deletion, reconcile references from invoice,
dispatch, return, exception, and fulfillment entities, and choose a canonical
row per duplicate pair. A safe cleanup should preserve a backup and run first
in dry-run mode.

The backend now has an opt-in seven-day Amazon order filter
(`AMAZON_ORDER_RETENTION_DAYS`, default 7): order sync requests orders created
after the retention cutoff, ignores older returned orders, and order-item sync
fetches items only for retained recent orders. This uses Amazon's `CreatedAfter`
filter rather than the incremental `LastUpdatedAfter` filter, so changes to
orders originally created more than seven days ago will no longer be fetched by
the orders sync. Existing DynamoDB records are not deleted by this policy. The
backend also has a dry-run-first cleanup command:

```powershell
cd backend
npm run amazon:retain-orders
```

The cleanup command scans the table and reports eligible order and item row
counts without changing data. It preserves demo rows, rows with unknown dates,
workflow-linked old orders, orders with detected references from other
entities, and old items whose parent order is retained. The deletion mode
requires a backup, stopped Amazon sync, and explicit confirmation flags. It
only targets
`MarketplaceAmazonOrder` and `MarketplaceAmazonOrderItem`; it does not delete
references, listings, returns, invoices, or other Amazon entities. The code
has been typechecked and tested.

## Corrected cleanup dry run

A corrected read-only cleanup dry run completed on **2026-11-30**, using a
cutoff of **2026-11-23 08:37:30 UTC**. The first cleanup dry run had a
date-parser mismatch for order-item keys; its item counts were invalid and
were discarded. The parser was corrected before this run.

| Cleanup measurement | Result |
|---|---:|
| Items scanned | 871,300 |
| Scan pages | 698 |
| Read-capacity units consumed | 89,623 |
| Old Amazon order rows | 674,833 |
| Old rows retained because the scan detected another-entity Amazon ID reference | 3,573 |
| Eligible old Amazon order rows | 671,260 |
| Recent Amazon order rows left untouched | 14,518 |
| Demo order rows preserved | 4 |
| Old Amazon order-item rows | 88,916 |
| Old items retained because their parent order is retained | 399 |
| Eligible old Amazon order-item rows | 88,517 |
| Total eligible rows (orders and items) | 759,777 |
| Estimated delete write-capacity units | 764,559 |

This is a deletion plan, not a deletion: the command confirmed **no writes
occurred**. The write-capacity figure is an estimate; actual capacity use and
storage reduction can vary with item sizes and table activity. No AWS records
have been deleted. Before applying this plan, take a recoverable backup, stop
Amazon sync, and review the exact counts and preserved references. The
application still depends on the absent GSIs for other paths; restore them or
complete the separate read-path migration before deploying changes that rely
on those paths.

**No records were deleted.** One earlier, erroneous scan attempt failed to
advance its pagination key and was stopped; it repeatedly read the first page
and consumed about **102,800 read-capacity units**. Its partial counts were
discarded. The corrected audit and cleanup dry run above are separate,
complete scans.

