import "server-only";
import { eq, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { rateLimitBuckets } from "@/db/schema";
import { logger } from "@/lib/logger";
import { clearAttempts, consumeAttempt, type RateLimitResult } from "@/lib/rate-limit";

/**
 * Brute-force throttle for guess-able secrets (staff edit code, trial access
 * code, comp code), counted in POSTGRES so every serverless instance shares one
 * number.
 *
 * The in-memory limiter (rate-limit.ts) counts per warm instance. Vercel runs
 * many instances, and a loop of guesses lands on a different one each time, so
 * the "5 tries per 10 minutes" it advertised was closer to "5 tries per
 * instance per 10 minutes" — effectively unlimited for someone patient. Here
 * one atomic upsert per attempt does the counting:
 *
 *   - first attempt, or the window has expired → count 1, window restarts
 *   - otherwise                                → count + 1 (window unchanged)
 *
 * and the attempt is allowed while the returned count is within the limit.
 *
 * If the database can't be reached (or the table doesn't exist yet: apply
 * drizzle/manual/0025_rate_limit_buckets.sql), it falls back to the in-memory
 * limiter and logs a warning — never fail open entirely, never lock everyone out.
 */
export async function consumeSharedAttempt(
  key: string,
  limit = 5,
  windowMs = 10 * 60_000,
): Promise<RateLimitResult> {
  const windowSec = Math.max(1, Math.ceil(windowMs / 1000));
  try {
    const t = rateLimitBuckets;
    const expired = sql`${t.resetAt} <= now()`;
    const [row] = await db
      .insert(t)
      .values({ key, count: 1, resetAt: sql`now() + make_interval(secs => ${windowSec})` })
      .onConflictDoUpdate({
        target: t.key,
        set: {
          count: sql`case when ${expired} then 1 else ${t.count} + 1 end`,
          resetAt: sql`case when ${expired} then now() + make_interval(secs => ${windowSec}) else ${t.resetAt} end`,
        },
      })
      .returning({
        count: t.count,
        retryAfterSec: sql<number>`greatest(0, ceil(extract(epoch from (${t.resetAt} - now()))))::int`,
      });
    if (!row) throw new Error("no row returned");
    if (row.count > limit) return { ok: false, retryAfterSec: Math.max(1, Number(row.retryAfterSec)) };
    return { ok: true, retryAfterSec: 0 };
  } catch (err) {
    logger.warn("rate_limit.shared_unavailable", {
      key: key.split(":")[0],
      error: err instanceof Error ? err.message : String(err),
    });
    return consumeAttempt(key, limit, windowMs);
  }
}

/** Wipe the counter after a genuine success so honest typos don't accumulate. */
export async function clearSharedAttempts(key: string): Promise<void> {
  clearAttempts(key);
  try {
    await db.delete(rateLimitBuckets).where(eq(rateLimitBuckets.key, key));
  } catch (err) {
    logger.warn("rate_limit.shared_clear_failed", { error: err instanceof Error ? err.message : String(err) });
  }
}

/** Housekeeping: drop expired buckets (rides the retention cron). */
export async function purgeExpiredRateLimits(): Promise<number> {
  try {
    const rows = await db
      .delete(rateLimitBuckets)
      .where(lt(rateLimitBuckets.resetAt, sql`now() - interval '1 day'`))
      .returning({ key: rateLimitBuckets.key });
    return rows.length;
  } catch {
    return 0;
  }
}
