import * as Sentry from "@sentry/nextjs";

/**
 * Every caught server error goes through here on its way to Sentry.
 *
 * Sentry's automatic hooks only see errors that ESCAPE a handler
 * (`onRequestError` in instrumentation.ts). This codebase catches nearly
 * everything on purpose — a failed text must not fail the webhook — so before
 * this, the errors that mattered most were written to a function log that
 * disappears after an hour and never reached Sentry at all.
 *
 * `logger.error` (and `logger.warn` when it carries an `error`) call
 * `reportCaught`, so the ~100 existing call sites report with no edits.
 * Everything is a no-op until SENTRY_DSN is set (Sentry.init never ran), and a
 * reporting failure must never break the code that is reporting.
 */

type Meta = Record<string, unknown>;

/** The Error to report: the real one when we have it, else one built from the log line. */
export function toReportableError(msg: string, meta?: Meta): Error {
  const raw = meta?.error ?? meta?.err;
  if (raw instanceof Error) return raw;
  const detail = typeof raw === "string" && raw ? raw : raw != null ? JSON.stringify(raw) : "";
  return new Error(detail ? `${msg}: ${detail}` : msg);
}

/** Primitives only, strings clipped: log meta can carry phone numbers or transcript text. */
export function safeExtra(meta?: Meta): Meta | undefined {
  if (!meta) return undefined;
  const out: Meta = {};
  for (const [k, v] of Object.entries(meta)) {
    if (typeof v === "string") out[k] = v.length > 200 ? `${v.slice(0, 200)}…` : v;
    else if (typeof v === "number" || typeof v === "boolean" || v == null) out[k] = v;
  }
  return out;
}

export function reportCaught(
  level: "error" | "warning",
  msg: string,
  meta?: Meta,
): void {
  try {
    Sentry.captureException(toReportableError(msg, meta), {
      level,
      // One Sentry issue per kind of failure, not one per message text.
      fingerprint: typeof meta?.route === "string" ? [msg, meta.route] : [msg],
      tags: { log: msg },
      extra: safeExtra(meta),
    });
  } catch {
    /* reporting must never throw into the caller */
  }
}

/**
 * Serverless functions freeze the moment the response goes out, so a report
 * still in flight is lost. Await this at the end of a cron run.
 */
export async function flushErrorReports(timeoutMs = 2000): Promise<void> {
  try {
    await Sentry.flush(timeoutMs);
  } catch {
    /* best effort */
  }
}
