import { runRetention } from "@/lib/retention";
import { runWaitlistHousekeeping } from "@/lib/agents/waitlist-housekeeping";
import { runTrialHold, runTrialLapse } from "@/lib/trial-lapse";
import { runTrialReminders } from "@/lib/lifecycle";
import { cronRoute } from "@/lib/cron-run";
import { runSteps } from "@/lib/cron-steps";
import { liveReleaseDeps, sweepClosedAccountNumbers } from "@/lib/account-close-numbers";
import { purgeExpiredRateLimits } from "@/lib/rate-limit-shared";
import { runTrialMinuteCapSweep } from "@/lib/trial-minute-cap";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Retention purge cron — makes the privacy policy's deletion promise true.
 * Daily; almost every run deletes nothing and that's the correct outcome.
 * Same auth as the other crons: `Authorization: Bearer $CRON_SECRET`.
 *
 * The steps are independent, so each runs in its own guard (`runSteps`): a
 * failure in the purge or the waitlist cleanup must never skip that day's
 * trial jobs. A step that threw is reported to Sentry and turns the run's
 * status into a 500 — but only after every other step has had its turn.
 */
export const GET = cronRoute("retention", async () => {
  const { results, failed } = await runSteps("retention", {
    purge: () => runRetention(),
    // Rides along here rather than claiming a cron slot of its own: it sends
    // nothing, it only has to run about once a day.
    waitlist: () => runWaitlistHousekeeping(),
    // Free trials that ended unpaid hand their phone number back — the one
    // thing a lapsed signup would otherwise keep costing. Same daily slot.
    lapsed: () => runTrialLapse(),
    // Trials that ended unpaid (but are inside that grace) switch to taking
    // messages only. After the release above, so a business released today
    // isn't republished first for nothing.
    held: () => runTrialHold(),
    // And the two check-in emails before that point (7 days out, 1 day out).
    reminders: () => runTrialReminders(),
    // Closed accounts must not keep a phone number (it bills every month): finish
    // any whose release failed at close time, or that closed before releases ran.
    closedNumbers: async () => sweepClosedAccountNumbers(await liveReleaseDeps()),
    // Backstop for the per-call trial minute cap (trial-minute-cap.ts).
    trialCap: () => runTrialMinuteCapSweep(),
    rateLimits: () => purgeExpiredRateLimits().then((n) => ({ purged: n })),
  });
  const { purge, waitlist, lapsed, held, reminders, closedNumbers, trialCap, rateLimits } = results;
  return Response.json(
    {
      ok: failed.length === 0,
      ...(failed.length > 0 ? { failedSteps: failed } : {}),
      clientsPurged: purge?.clientsPurged ?? 0,
      webhookPayloadsCleared: purge?.webhookPayloadsCleared ?? 0,
      callRawPayloadsCleared: purge?.callRawPayloadsCleared ?? 0,
      waitlistExpired: waitlist?.expired ?? 0,
      waitlistRequeued: waitlist?.requeued ?? 0,
      trialNumbersReleased: lapsed?.released ?? 0,
      trialReleaseFailed: lapsed?.failed ?? 0,
      trialHeldMessagesOnly: held?.held ?? 0,
      trialHoldFailed: held?.failed ?? 0,
      trialRemindersSent: reminders?.sent ?? 0,
      trialRemindersFailed: reminders?.failed ?? 0,
      closedAccountNumbersReleased: closedNumbers?.released ?? 0,
      closedAccountNumbersFailed: closedNumbers?.failed ?? 0,
      trialMinuteCapped: trialCap?.capped ?? 0,
      trialMinuteCapFailed: trialCap?.failed ?? 0,
      rateLimitBucketsPurged: rateLimits?.purged ?? 0,
    },
    { status: failed.length === 0 ? 200 : 500 },
  );
});
