import { runRetention } from "@/lib/retention";
import { runWaitlistHousekeeping } from "@/lib/agents/waitlist-housekeeping";
import { runTrialHold, runTrialLapse } from "@/lib/trial-lapse";
import { runTrialReminders } from "@/lib/lifecycle";
import { authorizeCron } from "@/lib/cron-auth";
import { liveReleaseDeps, sweepClosedAccountNumbers } from "@/lib/account-close-numbers";
import { purgeExpiredRateLimits } from "@/lib/rate-limit-shared";
import { runTrialMinuteCapSweep } from "@/lib/trial-minute-cap";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Retention purge cron — makes the privacy policy's deletion promise true.
 * Daily; almost every run deletes nothing and that's the correct outcome.
 * Same auth as the other crons: `Authorization: Bearer $CRON_SECRET`.
 */
export async function GET(req: Request): Promise<Response> {
  const denied = authorizeCron(req, "retention");
  if (denied) return denied;

  const result = await runRetention();
  // Rides along here rather than claiming a cron slot of its own: it sends
  // nothing, it only has to run about once a day, and Hobby crons are
  // once-a-day regardless.
  const waitlist = await runWaitlistHousekeeping();
  // Free trials that ended unpaid hand their phone number back — the one
  // thing a lapsed signup would otherwise keep costing. Same daily slot.
  const lapsed = await runTrialLapse();
  // Trials that ended unpaid (but are inside that grace) switch to taking
  // messages only. After the release above, so a business released today
  // isn't republished first for nothing.
  const held = await runTrialHold();
  // And the two check-in emails before that point (7 days out, 1 day out).
  const reminders = await runTrialReminders();
  // Closed accounts must not keep a phone number (it bills every month): finish
  // any whose release failed at close time, or that closed before releases ran.
  const closedNumbers = await sweepClosedAccountNumbers(await liveReleaseDeps()).catch(() => ({ released: 0, failed: -1 }));
  // Backstop for the per-call trial minute cap (trial-minute-cap.ts).
  const trialCap = await runTrialMinuteCapSweep().catch(() => ({ capped: 0, failed: -1 }));
  const rateLimitsPurged = await purgeExpiredRateLimits();
  return Response.json({
    ok: true,
    clientsPurged: result.clientsPurged,
    webhookPayloadsCleared: result.webhookPayloadsCleared,
    callRawPayloadsCleared: result.callRawPayloadsCleared,
    waitlistExpired: waitlist.expired,
    waitlistRequeued: waitlist.requeued,
    trialNumbersReleased: lapsed.released,
    trialReleaseFailed: lapsed.failed,
    trialHeldMessagesOnly: held.held,
    trialHoldFailed: held.failed,
    trialRemindersSent: reminders.sent,
    trialRemindersFailed: reminders.failed,
    closedAccountNumbersReleased: closedNumbers.released,
    closedAccountNumbersFailed: closedNumbers.failed,
    trialMinuteCapped: trialCap.capped,
    trialMinuteCapFailed: trialCap.failed,
    rateLimitBucketsPurged: rateLimitsPurged,
  });
}
