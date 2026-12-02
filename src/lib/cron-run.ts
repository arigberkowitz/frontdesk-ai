import "server-only";
import * as Sentry from "@sentry/nextjs";
import { authorizeCron } from "@/lib/cron-auth";
import { flushErrorReports } from "@/lib/error-report";
import { logger } from "@/lib/logger";

/**
 * Every scheduled job runs through here, for three reasons:
 *
 *  1. A job that THROWS used to bubble to the platform as a bare 500 with
 *     nothing in Sentry the owner would see. Now it's logged, reported, and
 *     answered with a JSON 500 so the Vercel cron log shows why.
 *  2. A job that finishes but reports failure (status 500, `ok:false`) is
 *     reported too — those are the "every business failed tonight" runs.
 *  3. Each run checks in with a Sentry Cron Monitor. That is the only thing
 *     that can notice a job that stops running AT ALL (a deploy that broke
 *     the schedule, a bad CRON_SECRET) — silence has nothing to throw. The
 *     monitor alerts on a missed or failed check-in. No-op until SENTRY_DSN.
 *
 * `CRON_SCHEDULES` must stay in step with vercel.json (a test enforces it).
 */

/** Crontab (UTC) of each job — the union of its vercel.json entries. */
export const CRON_SCHEDULES: Record<string, string> = {
  "health-check": "30 13 * * *",
  "day-recap": "50 0-5,21-23 * * *",
  "quote-followup": "40 1,3,5,15,17,19,21,23 * * *",
  retention: "45 12 * * *",
  digest: "0 14 * * *",
  "weekly-report": "0 15 * * 1",
  "qa-review": "30 8 * * *",
  "nightly-improve": "0 9 * * *",
  "outbound-recovery": "0 17 * * *",
  "quiet-line": "0 17 * * *",
  "appointment-reminders": "0 16-19 * * *",
  "review-requests": "0 0-3,13-23 * * *",
  recall: "30 18 * * *",
  "daily-briefing": "0 10-17 * * *",
  "missed-call-callbacks": "45 16 * * *",
  "tollfree-status": "20 15 * * *",
  "sms-queue": "2 * * * *",
  "morning-unbooked": "15 12-18 * * *",
  winback: "10 17,20,23 * * *",
  "message-fallback": "25 * * * *",
};

/** Minutes a check-in may arrive late before it counts as missed. */
const CHECKIN_MARGIN_MIN = 30;
/** Function maxDuration is 300s; past this the run is considered hung. */
const MAX_RUNTIME_MIN = 6;

type Handler = (req: Request) => Promise<Response>;

export function cronRoute(name: string, handler: Handler): (req: Request) => Promise<Response> {
  return async (req) => {
    const denied = authorizeCron(req, name);
    if (denied) return denied;

    const schedule = CRON_SCHEDULES[name];
    const monitorConfig = schedule
      ? {
          schedule: { type: "crontab" as const, value: schedule },
          timezone: "UTC",
          checkinMargin: CHECKIN_MARGIN_MIN,
          maxRuntime: MAX_RUNTIME_MIN,
          failureIssueThreshold: 1,
          recoveryThreshold: 1,
        }
      : undefined;
    const slug = `cron-${name}`;
    const started = Date.now();
    let checkInId: string | undefined;
    try {
      checkInId = Sentry.captureCheckIn({ monitorSlug: slug, status: "in_progress" }, monitorConfig);
    } catch {
      /* monitoring must never stop the job */
    }
    const finish = (status: "ok" | "error") => {
      try {
        Sentry.captureCheckIn({
          monitorSlug: slug,
          status,
          checkInId,
          duration: (Date.now() - started) / 1000,
        });
      } catch {
        /* ignore */
      }
    };

    try {
      const res = await handler(req);
      if (res.status >= 500) {
        logger.error("cron.reported_failure", { route: name, status: res.status });
        finish("error");
      } else {
        finish("ok");
      }
      await flushErrorReports();
      return res;
    } catch (err) {
      // logger.error also reports the real Error (with its stack) to Sentry.
      logger.error("cron.threw", { route: name, error: err });
      finish("error");
      await flushErrorReports();
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : "failed" },
        { status: 500 },
      );
    }
  };
}
