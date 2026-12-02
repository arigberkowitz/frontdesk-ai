import "server-only";
import { eq, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { smsSendClaims } from "@/db/schema";
import { logger } from "@/lib/logger";

/**
 * Atomic claim on one scheduled text. Returns true when THIS caller owns the
 * send, false when another run already took it.
 *
 * The insert is a single statement (`ON CONFLICT DO NOTHING RETURNING`), so two
 * concurrent runs cannot both win — unlike a "SELECT has it been sent?" then
 * send, which is what let a double-fired cron text people twice.
 *
 * Fail-OPEN on a database error (e.g. the table isn't migrated yet): a missed
 * reminder is worse than the pre-existing small chance of a duplicate, and the
 * failure is logged loudly.
 */
export async function claimSmsSend(key: string): Promise<boolean> {
  try {
    const rows = await db
      .insert(smsSendClaims)
      .values({ key })
      .onConflictDoNothing({ target: smsSendClaims.key })
      .returning({ key: smsSendClaims.key });
    return rows.length > 0;
  } catch (err) {
    logger.error("sms_claim.unavailable", {
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return true;
  }
}

/**
 * Give a claim back when the text turned out NOT to leave (the provider
 * refused or was unreachable), so the next run may try again. Never throws.
 */
export async function releaseSmsClaim(key: string): Promise<void> {
  try {
    await db.delete(smsSendClaims).where(eq(smsSendClaims.key, key));
  } catch {
    // Nothing to release if the ledger isn't there.
  }
}

/** Retention: claims only need to outlive the longest cron window. */
export async function purgeOldSmsClaims(olderThanDays = 60): Promise<number> {
  try {
    const rows = await db
      .delete(smsSendClaims)
      .where(lt(smsSendClaims.createdAt, sql`now() - make_interval(days => ${olderThanDays})`))
      .returning({ key: smsSendClaims.key });
    return rows.length;
  } catch {
    return 0;
  }
}
