import { describe, expect, it } from "vitest";
import {
  hasAmazonOrderWorkflowLinks,
  isAmazonOrderWithinRetention,
} from "../../lib/amazon-order-retention.js";

describe("Amazon order retention", () => {
  const now = Date.parse("2026-11-30T00:00:00.000Z");

  it("uses the configured rolling window and rejects invalid dates", () => {
    expect(isAmazonOrderWithinRetention("2026-11-23T00:00:00.000Z", 7, now)).toBe(true);
    expect(isAmazonOrderWithinRetention("2026-11-22T23:59:59.999Z", 7, now)).toBe(false);
    expect(isAmazonOrderWithinRetention("unknown", 7, now)).toBe(false);
  });

  it("recognizes workflow-linked old orders for preservation", () => {
    expect(hasAmazonOrderWorkflowLinks({ salesOrderId: "so-1" })).toBe(true);
    expect(hasAmazonOrderWorkflowLinks({ whizunikStatus: "Fulfilled" })).toBe(true);
    expect(hasAmazonOrderWorkflowLinks({ amazonOrderStatus: "Shipped" })).toBe(false);
  });
});
