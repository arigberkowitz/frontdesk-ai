import "server-only";
import { and, count, eq, gte, inArray, isNotNull, isNull, lte, max, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { calls, clients, reminders, webhookEvents } from "@/db/schema";
import { analyzeCall, type CallProblem } from "@/lib/call-health";
import { env } from "@/lib/env";
import { notifier } from "@/lib/notifier";
import { logger } from "@/lib/logger";
import { markAdminFlagged, runMinuteCapAlerts, type AdminCapFlag } from "@/lib/minute-cap-run";

/**
 * The operator health check: one email, only when something is wrong.
 *
 * This exists because both real production failures so far were SILENT.
 * Twilio rejected the credentials and every text failed for days — the only
 * trace was "Authenticate" in a database column nobody was reading. Then a
 * trial expired with nobody watching. Neither broke a page, threw to a log
 * anyone tails, or told the one person who could fix it.
 *
 * So this job reads the same tables the failures hide in — failed texts,
 * stuck webhooks, unhealthy calls, dying trials — and emails the operator a
 * short plain-English list. A morning with nothing wrong sends nothing
 * (except a Monday one-liner, so silence stays distinguishable from a cron
 * that quietly stopped running).
 */

export interface HealthIssue {
  severity: "critical" | "warning";
  /** One plain-English sentence. No codes, no table names. */
  line: string;
}

/** How far back each run looks. Daily cron + 25h window = no gaps. */
const WINDOW_HOURS = 25;
/** A webhook still unprocessed after this long is stuck, not in-flight. */
const WEBHOOK_GRACE_MIN = 15;
/** Trials get flagged this many days before they lapse. */
const TRIAL_WARN_DAYS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

/* ------------------------------ pure logic ------------------------------ */
/* Everything below takes plain rows and returns issues — tested directly.  */

export interface FailedTextRow {
  clientName: string;
  error: string | null;
}

export function issuesFromFailedTexts(rows: FailedTextRow[]): HealthIssue[] {
  if (rows.length === 0) return [];
  const issues: HealthIssue[] = [];

  // Credential rejection fails EVERY send for EVERY business — it's the
  // platform-down case, and it's the exact failure that went unseen for days.
  const credentialFailure = rows.some(
    (r) => r.error != null && (/\b20003\b/.test(r.error) || /authenticate/i.test(r.error)),
  );
  if (credentialFailure) {
    issues.push({
      severity: "critical",
      line: "Texting credentials are being REJECTED — every text from every business is failing. Re-check the three Twilio values in Vercel and redeploy.",
    });
  }

  const byClient = new Map<string, number>();
  for (const r of rows) byClient.set(r.clientName, (byClient.get(r.clientName) ?? 0) + 1);
  for (const [name, count] of byClient) {
    issues.push({
      severity: credentialFailure ? "warning" : "critical",
      line: `${name}: ${count} text${count === 1 ? "" : "s"} failed to send in the last day. The Leads and Appointments pages show who was missed.`,
    });
  }
  return issues;
}

export interface StuckWebhookRow {
  source: string;
  eventType: string;
  status: string;
}

export function issuesFromWebhooks(rows: StuckWebhookRow[]): HealthIssue[] {
  if (rows.length === 0) return [];
  const bySource = new Map<string, number>();
  for (const r of rows) bySource.set(r.source, (bySource.get(r.source) ?? 0) + 1);
  return [...bySource].map(([source, count]) => ({
    severity: "critical" as const,
    line:
      source === "stripe"
        ? `${count} Stripe event${count === 1 ? "" : "s"} failed to process — a payment may have happened without the account updating. Check the Stripe dashboard's webhook deliveries.`
        : `${count} ${source} event${count === 1 ? "" : "s"} failed to process — call records may be missing or stale for those calls.`,
  }));
}

export interface TrialClientRow {
  name: string;
  trialEndsAt: Date | null;
}

export function issuesFromTrials(rows: TrialClientRow[], now: Date): HealthIssue[] {
  const issues: HealthIssue[] = [];
  for (const c of rows) {
    if (!c.trialEndsAt) continue;
    const msLeft = c.trialEndsAt.getTime() - now.getTime();
    if (msLeft <= 0) {
      issues.push({
        severity: "critical",
        line: `${c.name}'s free trial has EXPIRED. Its AI now only takes messages, and in 3 days its number is released automatically — comp them now if you want to keep it.`,
      });
    } else if (msLeft <= TRIAL_WARN_DAYS * DAY_MS) {
      const days = Math.ceil(msLeft / DAY_MS);
      issues.push({
        severity: "warning",
        line: `${c.name}'s free trial ends in ${days} day${days === 1 ? "" : "s"}. Decide now: comp them or ask them to pick a plan.`,
      });
    }
  }
  return issues;
}

/** Hours of silence from Retell before it's worth a look, at the very least. */
const RETELL_SILENCE_MIN_HOURS = 30;
/** …and only when that much silence would normally have held this many events. */
const RETELL_SILENCE_MIN_EXPECTED_EVENTS = 3;
const WEEK_HOURS = 7 * 24;

export interface RetellSilenceInput {
  /** Businesses that currently hold a number and should be receiving calls. */
  answeringBusinesses: number;
  /** Retell webhook events received in the last 7 days. */
  eventsLast7Days: number;
  /** When the most recent Retell webhook event arrived (any age), or null. */
  lastEventAt: Date | null;
  now: Date;
}

/**
 * Has Retell gone quiet? A broken signing secret, a wrong webhook URL or a
 * Retell-side outage all look identical from here: calls are answered but no
 * call data ever arrives, so no recaps, no texts, no dashboard — and nothing
 * throws, because nothing is arriving to throw on. The only evidence is the
 * silence, so compare it to the platform's own normal rhythm: flag only when
 * the quiet stretch would usually have held several events (a slow Sunday for
 * one small business is not an outage).
 */
export function issueFromRetellSilence(input: RetellSilenceInput): HealthIssue[] {
  if (input.answeringBusinesses === 0 || !input.lastEventAt) return [];
  const quietHours = (input.now.getTime() - input.lastEventAt.getTime()) / 3_600_000;
  if (quietHours < RETELL_SILENCE_MIN_HOURS) return [];
  const expected = (input.eventsLast7Days / WEEK_HOURS) * quietHours;
  if (expected < RETELL_SILENCE_MIN_EXPECTED_EVENTS) return [];
  const hours = Math.floor(quietHours);
  return [
    {
      severity: "critical",
      line: `No call data has arrived from Retell in ${hours} hours, when about ${Math.round(expected)} events would normally have come in. Calls may be answered but not recorded — check the Retell webhook URL and signing key, and Retell's status page.`,
    },
  ];
}

/** Without a Sentry DSN every caught error and cron monitor is a silent no-op. */
export function issueFromMissingErrorReporting(
  sentryDsn: string | undefined,
  isProduction: boolean,
): HealthIssue[] {
  if (!isProduction || sentryDsn?.trim()) return [];
  return [
    {
      severity: "warning",
      line: "Error reporting is not connected (SENTRY_DSN is unset in Vercel), so crashes and failed scheduled jobs are only in the function log, which keeps one hour. Add the DSN and redeploy.",
    },
  ];
}

/** The call problems worth waking the operator for, and how to say them. */
const SERIOUS_CALL_PROBLEMS: Partial<Record<CallProblem, string>> = {
  transfer_dropped: "a transfer that dropped",
  transferred_to_voicemail: "a transfer that reached voicemail instead of a person",
  stranded_asking_for_human: "a caller stranded asking for a person",
  possible_emergency: "a possible emergency on the line",
};

export interface CallRow {
  clientName: string;
  transcript: string | null;
  durationSec: number | null;
  outcome: string | null;
}

export function issuesFromCalls(rows: CallRow[]): HealthIssue[] {
  const byClient = new Map<string, Map<CallProblem, number>>();
  for (const row of rows) {
    const health = analyzeCall({
      transcript: row.transcript,
      durationSec: row.durationSec,
      outcome: row.outcome,
    });
    for (const problem of health.problems) {
      if (!(problem in SERIOUS_CALL_PROBLEMS)) continue;
      const counts = byClient.get(row.clientName) ?? new Map<CallProblem, number>();
      counts.set(problem, (counts.get(problem) ?? 0) + 1);
      byClient.set(row.clientName, counts);
    }
  }
  return [...byClient].map(([name, counts]) => {
    const parts = [...counts].map(([problem, n]) =>
      n === 1 ? SERIOUS_CALL_PROBLEMS[problem]! : `${n}× ${SERIOUS_CALL_PROBLEMS[problem]}`,
    );
    return {
      severity: "critical" as const,
      line: `${name} had ${parts.join(", ")} in the last day. Listen to the recordings on the Calls page.`,
    };
  });
}

function escapeHtml(s: string): string {
  return s.replace(/[<>&]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&amp;"));
}

/** The same shell every other operator email wears — dark brand bar, readable
 *  sections, one button. A watcher that emails in bare monospace reads like a
 *  crash log; this reads like the product checking in. */
function healthEmailHtml(opts: {
  critical: HealthIssue[];
  warnings: HealthIssue[];
  now: Date;
  appUrl: string;
}): string {
  const section = (title: string, color: string, items: HealthIssue[]) =>
    items.length === 0
      ? ""
      : `<p style="margin:18px 0 6px;font-size:12px;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;color:${color}">${title}</p>
  ${items
    .map(
      (i) =>
        `<p style="margin:0 0 8px;font-size:15px;line-height:1.5;color:#1f2937">• ${escapeHtml(i.line)}</p>`,
    )
    .join("\n  ")}`;
  return `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto">
  <div style="background:#0b1120;border-radius:12px 12px 0 0;padding:16px 24px">
    <span style="color:#fff;font-size:16px;font-weight:600">FrontDesk AI</span>
    <span style="color:#8b95ad;font-size:13px"> · morning health check</span>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:0;border-radius:0 0 12px 12px;padding:20px 24px 24px">
    ${section("Needs fixing today", "#dc2626", opts.critical)}
    ${section("Worth a look", "#d97706", opts.warnings)}
    <a href="${opts.appUrl}/dashboard" style="display:inline-block;margin-top:16px;background:#0b1120;color:#fff;text-decoration:none;font-size:14px;font-weight:500;padding:10px 18px;border-radius:8px">Open dashboard</a>
    <p style="color:#9ca3af;font-size:12px;margin:20px 0 0">${opts.now.toISOString().slice(0, 10)} — you only get this email when something needs attention, plus a Monday all-clear.</p>
  </div>
</div>`;
}

export function renderHealthEmail(
  issues: HealthIssue[],
  opts: { now: Date; appUrl: string },
): { subject: string; text: string; html: string } {
  const critical = issues.filter((i) => i.severity === "critical");
  const warnings = issues.filter((i) => i.severity === "warning");
  const subject =
    critical.length > 0
      ? `FrontDesk AI needs you: ${critical.length} problem${critical.length === 1 ? "" : "s"} found`
      : `FrontDesk AI heads-up: ${warnings.length} thing${warnings.length === 1 ? "" : "s"} to watch`;
  const lines: string[] = [];
  if (critical.length > 0) {
    lines.push("NEEDS FIXING TODAY:");
    for (const i of critical) lines.push(`  • ${i.line}`);
  }
  if (warnings.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("Worth a look:");
    for (const i of warnings) lines.push(`  • ${i.line}`);
  }
  lines.push("");
  lines.push(`Dashboard: ${opts.appUrl}/dashboard`);
  lines.push(
    `— automated morning health check, ${opts.now.toISOString().slice(0, 10)}. You only get this email when something needs attention (plus a Monday all-clear).`,
  );
  return {
    subject,
    text: lines.join("\n"),
    html: healthEmailHtml({ critical, warnings, now: opts.now, appUrl: opts.appUrl }),
  };
}

/* ------------------------------ the sweep ------------------------------- */

export interface HealthCheckResult {
  issues: HealthIssue[];
  emailed: boolean;
  emailError?: string;
}

export async function runHealthCheck(now = new Date()): Promise<HealthCheckResult> {
  const since = new Date(now.getTime() - WINDOW_HOURS * 60 * 60 * 1000);
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const webhookCutoff = new Date(now.getTime() - WEBHOOK_GRACE_MIN * 60 * 1000);

  const [failedTexts, stuckWebhooks, trialClients, recentCalls, retellStats, answering] = await Promise.all([
    db
      .select({ clientName: clients.name, error: reminders.error })
      .from(reminders)
      .innerJoin(clients, eq(clients.id, reminders.clientId))
      .where(and(eq(reminders.status, "failed"), gte(reminders.createdAt, since))),
    db
      .select({
        source: webhookEvents.source,
        eventType: webhookEvents.eventType,
        status: webhookEvents.status,
      })
      .from(webhookEvents)
      .where(
        and(
          gte(webhookEvents.createdAt, since),
          lte(webhookEvents.createdAt, webhookCutoff),
          ne(webhookEvents.status, "processed"),
          ne(webhookEvents.status, "ignored"),
        ),
      ),
    db
      .select({ name: clients.name, trialEndsAt: clients.trialEndsAt })
      .from(clients)
      .where(and(eq(clients.status, "trial"), isNotNull(clients.trialEndsAt))),
    db
      .select({
        clientName: clients.name,
        transcript: calls.transcript,
        durationSec: calls.durationSec,
        outcome: calls.outcome,
      })
      .from(calls)
      .innerJoin(clients, eq(clients.id, calls.clientId))
      .where(
        and(gte(calls.createdAt, since), inArray(clients.status, ["trial", "live"])),
      ),
    db
      .select({
        last: max(webhookEvents.createdAt),
        recent: count(sql`case when ${webhookEvents.createdAt} >= ${weekAgo} then 1 end`),
      })
      .from(webhookEvents)
      .where(eq(webhookEvents.source, "retell")),
    db
      .select({ n: count() })
      .from(clients)
      .where(
        and(
          isNull(clients.deletedAt),
          inArray(clients.status, ["trial", "live"]),
          isNotNull(clients.retellPhoneNumber),
        ),
      ),
  ]);

  // Minute caps: emails owners past cap + grace (once per billing period) and
  // hands back the businesses to flag here. Fail-soft — the health check is
  // the watcher, and must still run if this part breaks.
  let capFlags: AdminCapFlag[] = [];
  try {
    capFlags = (await runMinuteCapAlerts(now)).adminFlags;
  } catch (err) {
    logger.warn("health_check.minute_cap_failed", { error: err instanceof Error ? err.message : String(err) });
  }

  const issues: HealthIssue[] = [
    ...capFlags.map((f) => ({ severity: "warning" as const, line: f.line })),
    ...issuesFromFailedTexts(failedTexts),
    ...issuesFromWebhooks(stuckWebhooks),
    ...issuesFromTrials(trialClients, now),
    ...issuesFromCalls(recentCalls),
    ...issueFromRetellSilence({
      answeringBusinesses: Number(answering[0]?.n ?? 0),
      eventsLast7Days: Number(retellStats[0]?.recent ?? 0),
      lastEventAt: retellStats[0]?.last ?? null,
      now,
    }),
    ...issueFromMissingErrorReporting(process.env.SENTRY_DSN, process.env.NODE_ENV === "production"),
  ];

  // Sunday=0 … Monday=1 in UTC. The Monday all-clear is the proof-of-life:
  // without it, "no email" and "the watcher itself died" look identical.
  const mondayAllClear = issues.length === 0 && now.getUTCDay() === 1;

  let emailed = false;
  let emailError: string | undefined;
  if (issues.length > 0) {
    const { subject, text, html } = renderHealthEmail(issues, { now, appUrl: env.APP_URL });
    const sent = await notifier.sendEmail({ to: env.ALERT_EMAIL, subject, text, html });
    emailed = sent.ok;
    if (!sent.ok && !sent.skipped) emailError = sent.error;
    // Only once it actually reached you: a failed send flags them again tomorrow.
    if (sent.ok && capFlags.length > 0) await markAdminFlagged(capFlags, now);
  } else if (mondayAllClear) {
    const allClearText = `Nothing needed your attention this week — texts sending, webhooks processing, calls healthy, no trials expiring.\n\n— automated morning health check, ${now.toISOString().slice(0, 10)}.`;
    const sent = await notifier.sendEmail({
      to: env.ALERT_EMAIL,
      subject: "FrontDesk AI: all clear",
      text: allClearText,
      html: `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto">
  <div style="background:#0b1120;border-radius:12px 12px 0 0;padding:16px 24px">
    <span style="color:#fff;font-size:16px;font-weight:600">FrontDesk AI</span>
    <span style="color:#8b95ad;font-size:13px"> · morning health check</span>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:0;border-radius:0 0 12px 12px;padding:20px 24px 24px">
    <p style="margin:0;font-size:15px;line-height:1.5;color:#1f2937"><strong style="color:#059669">All clear.</strong> Nothing needed your attention this week — texts sending, webhooks processing, calls healthy, no trials expiring.</p>
    <p style="color:#9ca3af;font-size:12px;margin:20px 0 0">${now.toISOString().slice(0, 10)} — weekly proof-of-life from your morning health check.</p>
  </div>
</div>`,
    });
    emailed = sent.ok;
    if (!sent.ok && !sent.skipped) emailError = sent.error;
  }

  logger.info("health_check.ran", {
    issues: issues.length,
    critical: issues.filter((i) => i.severity === "critical").length,
    emailed,
  });
  return { issues, emailed, ...(emailError ? { emailError } : {}) };
}
