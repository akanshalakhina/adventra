const WORKFLOW_LINK_FIELDS = [
  "salesOrderId",
  "salesOrderNumber",
  "invoiceRecordId",
  "dispatchId",
  "dispatchNumber",
  "warehouseTaskId",
  "internalSku",
  "productId",
  "courier",
  "awbNumber",
  "trackingStatus",
  "shippedAt",
  "deliveredAt",
] as const;

export function isAmazonOrderWithinRetention(
  orderDate: string | null | undefined,
  retentionDays: number,
  now = Date.now(),
): boolean {
  const timestamp = Date.parse(orderDate ?? "");
  if (!Number.isFinite(timestamp)) return false;
  return timestamp >= now - retentionDays * 86_400_000;
}

export function hasAmazonOrderWorkflowLinks(order: object): boolean {
  const record = order as Record<string, unknown>;
  return (
    WORKFLOW_LINK_FIELDS.some((field) => {
      const value = record[field];
      return value !== undefined && value !== null && value !== "";
    }) ||
    record.whizunikStatus !== undefined &&
      record.whizunikStatus !== null &&
      record.whizunikStatus !== ""
  );
}
