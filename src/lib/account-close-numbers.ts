import "server-only";
import { and, eq, isNotNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { clients, clientTollfree } from "@/db/schema";
import { logger } from "@/lib/logger";
import { releaseNumberSteps, type ControlDeps, type StepResult } from "@/lib/operator/controls";

/**
 * Closing an account gives its phone numbers back.
 *
 * Closing used to pause the agent and cancel billing, but the Retell number
 * ($2/mo) and any Twilio texting number we bought for the business stayed
 * bought, and kept billing Ari every month for a customer who had left. Both
 * are released here with the same steps the operator's "Release number" button
 * runs (detach, release at the vendor, clear our pointer, hold auto-buy so a
 * stray webhook can't buy a replacement).
 *
 * `sweepClosedAccountNumbers` is the backstop: it runs daily with the retention
 * job and finishes any closed account whose release failed at close time (the
 * vendor was down) or that was closed before this existed.
 */
export interface NumberReleaseResult {
  /** Every step finished (or had nothing to do). */
  ok: boolean;
  steps: StepResult[];
  /** Human-readable names of the steps that failed. */
  failed: string[];
}

export async function releaseAccountNumbers(deps: ControlDeps, clientId: string): Promise<NumberReleaseResult> {
  const steps: StepResult[] = [];
  await releaseNumberSteps(deps, clientId, steps);
  const failed = steps.filter((s) => s.status === "failed");
  return {
    ok: failed.length === 0,
    steps,
    failed: failed.map((s) => `${s.label}${s.error ? ` — ${s.error}` : ""}`),
  };
}

/** One line for the "Account closed" email to the operator. */
export function numbersLine(r: NumberReleaseResult): string {
  const released = r.steps.filter((s) => (s.status === "done" || s.status === "already_gone") && s.step !== "hold_auto_buy");
  if (!r.ok) return `FAILED — ${r.failed.join("; ")}. The daily cleanup retries; check the vendor if it keeps failing.`;
  return released.length ? `released ${released.map((s) => s.detail ?? s.label).join(", ")}` : "no numbers on file";
}

/** Closed (soft-deleted) accounts that still hold a Retell or Twilio number. */
export async function closedAccountsHoldingNumbers(now: Date, limit: number): Promise<string[]> {
  // An hour of slack so a close that is still releasing its own numbers isn't raced.
  const cutoff = new Date(now.getTime() - 60 * 60 * 1000);
  const rows = await db
    .select({ id: clients.id })
    .from(clients)
    .leftJoin(clientTollfree, eq(clientTollfree.clientId, clients.id))
    .where(
      and(
        isNotNull(clients.deletedAt),
        lt(clients.deletedAt, cutoff),
        or(
          isNotNull(clients.retellPhoneNumber),
          sql`${clientTollfree.phoneNumberSid} is not null`,
        ),
      ),
    )
    .limit(limit);
  return rows.map((r) => r.id);
}

export async function sweepClosedAccountNumbers(
  deps: ControlDeps,
  now = new Date(),
  limit = 20,
): Promise<{ released: number; failed: number }> {
  let released = 0;
  let failed = 0;
  for (const id of await closedAccountsHoldingNumbers(now, limit)) {
    try {
      const r = await releaseAccountNumbers(deps, id);
      if (r.ok) {
        released += 1;
        logger.info("account.closed.numbers_swept", { clientId: id });
      } else {
        failed += 1;
        logger.error("account.closed.numbers_sweep_failed", { clientId: id, failed: r.failed });
      }
    } catch (err) {
      failed += 1;
      logger.error("account.closed.numbers_sweep_failed", {
        clientId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { released, failed };
}

/** The real vendors + database, built lazily (the vendor module pulls in Twilio, Retell and Stripe clients). */
export async function liveReleaseDeps(): Promise<ControlDeps> {
  const [{ liveProviders }, { liveStore }] = await Promise.all([
    import("@/lib/operator/providers"),
    import("@/lib/operator/store"),
  ]);
  return { providers: liveProviders(), store: liveStore() };
}
