import type { Request } from "express";
import { config } from "../config.js";

/**
 * Which client id Amazon data is stored and read under.
 *
 * Every user is connected to the same Amazon seller account (the credentials in
 * the server's .env). With AMAZON_SHARED_CLIENT_ID set, all Amazon data lives
 * under that one id, so the sync runs once instead of once per user and every
 * user sees the same orders, listings, returns and invoices.
 *
 * Without it, each user keeps their own copy, exactly as before.
 */
export function sharedAmazonClientId(): string | null {
  return config.amazon.sharedClientId;
}

/** Client id an Amazon request reads and writes under. */
export function amazonClientIdFor(userId: string): string {
  return sharedAmazonClientId() ?? userId;
}

/** Client id for an authenticated Amazon route. */
export function amazonClientId(req: Request): string {
  const userId = (req as any).user?.userId;
  if (!userId) throw new Error("amazonClientId called without an authenticated user");
  return amazonClientIdFor(userId);
}

/**
 * Client ids the scheduled background sync should run for: only the shared id
 * when one is configured, otherwise every user id (old behaviour).
 */
export function amazonSyncClientIds(allUserIds: string[]): string[] {
  const shared = sharedAmazonClientId();
  if (shared) return [shared];
  return Array.from(new Set(allUserIds.filter(Boolean)));
}
