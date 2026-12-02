import { afterEach, describe, expect, it } from "vitest";
import { config } from "../../config.js";
import {
  amazonClientId,
  amazonClientIdFor,
  amazonSyncClientIds,
} from "../../lib/amazon-client.js";

// config is declared `as const`; tests flip the setting through a writable view.
const amazonConfig = config.amazon as { sharedClientId: string | null };
const original = amazonConfig.sharedClientId;
afterEach(() => {
  amazonConfig.sharedClientId = original;
});

const reqFor = (userId?: string) => ({ user: userId ? { userId } : undefined }) as any;

describe("shared Amazon client id", () => {
  it("keeps one copy per user when no shared id is set (old behaviour)", () => {
    amazonConfig.sharedClientId = null;
    expect(amazonClientIdFor("user-a")).toBe("user-a");
    expect(amazonClientId(reqFor("user-b"))).toBe("user-b");
    expect(amazonSyncClientIds(["user-a", "user-b", "user-a", ""])).toEqual(["user-a", "user-b"]);
  });

  it("reads and syncs every user's Amazon data under the shared id when set", () => {
    amazonConfig.sharedClientId = "shared-owner";
    expect(amazonClientIdFor("user-a")).toBe("shared-owner");
    expect(amazonClientId(reqFor("user-b"))).toBe("shared-owner");
    // The background sync runs once per cycle, not once per user.
    expect(amazonSyncClientIds(["user-a", "user-b", "user-c"])).toEqual(["shared-owner"]);
  });

  it("refuses an unauthenticated request", () => {
    amazonConfig.sharedClientId = "shared-owner";
    expect(() => amazonClientId(reqFor())).toThrow();
  });
});
