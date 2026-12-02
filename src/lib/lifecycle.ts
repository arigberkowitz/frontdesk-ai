import "server-only";
import { forwardingCodes } from "@/lib/forwarding-codes";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { clients, subscriptions } from "@/db/schema";
import { notifier } from "@/lib/notifier";
import { env, integrations } from "@/lib/env";
import { formatPhone, formatCurrencyCents } from "@/lib/format";
import { getClientPeriodSummary } from "@/lib/data/metrics";
import { planList, TRIAL_DAYS } from "@/config/plans";
import { trialStart } from "@/lib/trial-progress";
import { getTrialSummaryStats } from "@/lib/data/trial-summary";
import { trialSummaryEmail } from "@/lib/trial-summary-email";
import { logger } from "@/lib/logger";

/**
 * The three emails between "signed up" and "paid".
 *
 * A signup who closes the tab used to hear nothing from the product until
 * a call happened — and a business that hasn't forwarded its line has no
 * calls, so it heard nothing at all, for two weeks, and then found its
 * trial had ended. Three emails, none of them clever:
 *
 *   welcome   — the moment signup finishes: your number, call it, forward
 *               your line (the actual dial code), where alerts go.
 *   7 days    — halfway: the real counts so far (calls answered, booked,
 *               messages, after-hours), or — with no calls yet — how to
 *               forward the line / finish setup. One flat monthly price, no
 *               prices in the email. Rendered by trial-summary-email.ts.
 *   3 days    — OPT-IN only (the owner ticks "Email me 3 days before it
 *               ends" on their Overview): what it's done, and the upgrade link.
 *   1 day     — tomorrow it ends and the AI only takes messages; three days
 *               after that the number goes.
 *
 * Dedupe lives in setupFlags.trialEmails — per-client state, no migration.
 */

/** "Just reply" only when replies actually reach someone (SUPPORT_EMAIL set). */
export function questionsLine(helpUrl: string): string {
  return env.SUPPORT_EMAIL ? "Questions? Just reply to this email." : `Questions? Get help here: ${helpUrl}`;
}
export function questionsLineHtml(helpUrl: string): string {
  return env.SUPPORT_EMAIL
    ? "Questions? Just reply to this email."
    : `Questions? <a href="${helpUrl}">Get help in your portal</a>.`;
}

function esc(s: string): string {
  return s.replace(/[<>&]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&amp;"));
}

function shell(title: string, paragraphs: string[]): string {
  return `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;line-height:1.5">
  <h2 style="margin:0 0 14px;font-size:19px">${title}</h2>
  ${paragraphs.map((p) => `<p style="margin:0 0 12px;font-size:15px">${p}</p>`).join("\n  ")}
  <p style="color:#999;font-size:12px;margin-top:20px">${questionsLineHtml(appUrl("/portal/settings/help"))} · FrontDesk AI</p>
</div>`;
}

function appUrl(path: string): string {
  return `${env.APP_URL.replace(/\/$/, "")}${path}`;
}

function plansLine(): string {
  return planList()
    .map((p) => `${p.name} ${formatCurrencyCents(p.monthlyPriceCents)}/mo`)
    .join(" · ");
}

/** Sent once, right after signup — fire-and-forget from the onboarding action. */
export async function sendWelcomeEmail(clientId: string): Promise<void> {
  if (!integrations.resend()) return;
  const c = await db.query.clients.findFirst({
    where: and(eq(clients.id, clientId), isNull(clients.deletedAt)),
    columns: { id: true, name: true, ownerEmail: true, retellPhoneNumber: true, agentName: true, setupFlags: true, answeringMode: true },
  });
  const to = c?.ownerEmail?.trim();
  if (!c || !to) return;
  if (c.setupFlags?.trialEmails?.welcome) return;

  const agent = c.agentName?.trim() || "Riley";
  const num = c.retellPhoneNumber;
  const subject = num
    ? `${agent} is answering for ${c.name} — call ${formatPhone(num)}`
    : `${agent} is ready for ${c.name}`;

  const fwd = num ? forwardingCodes(c.answeringMode, num) : null;
  const paragraphs = num
    ? [
        `Your AI receptionist is live. Its number is <strong>${formatPhone(num)}</strong> — <strong>call it right now</strong> from your cell and ask it something a customer would.`,
        `When you're happy with how it sounds, forward your business line to it. ${fwd!.turnOnHtml} ${fwd!.turnOff} Then tap <strong>Test my forwarding</strong> under <a href="${appUrl("/portal/settings/phone#forwarding")}">Settings → Phone &amp; AI</a> to check it works. Your customers keep calling the number they already know.`,
        `Every booking and message it takes is emailed to <strong>${esc(to)}</strong> the moment it happens — change that, and add a phone for texts, under <a href="${appUrl("/portal/settings/alerts")}">Settings → Alerts</a>.`,
        `Its services, hours and answers are drafted for your industry. <a href="${appUrl("/portal/services")}">Check the prices</a> especially — they're examples until you say otherwise.`,
        `Your free trial runs ${TRIAL_DAYS} days with everything switched on, and no card needed. We'll check in once near the end.`,
      ]
    : [
        `Your AI receptionist is built and ready to talk to in your browser — <a href="${appUrl("/portal/guidelines")}">try a test call</a>.`,
        `To get its own phone number, make one test call in your browser. When you hang up, the number is set up for you (it's included in your free trial) and shows on <a href="${appUrl("/portal/guidelines")}">Your AI</a> within a minute.`,
        `Its services, hours and answers are drafted for your industry. <a href="${appUrl("/portal/services")}">Check the prices</a> especially — they're examples until you say otherwise.`,
        `Your free trial runs ${TRIAL_DAYS} days with everything switched on, phone number included. No card needed.`,
      ];

  const text = paragraphs.map((p) => p.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&")).join("\n\n");
  const r = await notifier.sendEmail({ to, subject, html: shell(subject, paragraphs), text });
  if (r.ok) {
    await stamp(c.id, c.setupFlags, "welcome");
    logger.info("lifecycle.welcome.sent", { clientId: c.id });
  }
}

async function stamp(
  clientId: string,
  flags: (typeof clients.$inferSelect)["setupFlags"],
  key: "welcome" | "d7" | "d3" | "d1",
): Promise<void> {
  await db
    .update(clients)
    .set({
      setupFlags: {
        ...(flags ?? {}),
        trialEmails: { ...(flags?.trialEmails ?? {}), [key]: new Date().toISOString() },
      },
    })
    .where(eq(clients.id, clientId));
}

export interface TrialReminderResult {
  sent: number;
  failed: number;
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * Which trial email (if any) a business is due today. Windows, not exact days:
 * a cron that ran late or skipped a night still sends once, never twice.
 * The 3-day one only for owners who opted in; once it's gone, a late "one week
 * left" would be wrong, so d7 is skipped after it.
 */
export function dueTrialEmail(
  daysLeft: number,
  done: { d7?: string; d3?: string; d1?: string },
  optedIn: boolean,
): "d7" | "d3" | "d1" | null {
  if (daysLeft <= 1 && daysLeft >= 0) return done.d1 ? null : "d1";
  if (optedIn && daysLeft <= 3 && daysLeft >= 2 && !done.d3) return "d3";
  if (daysLeft <= 7 && daysLeft >= 2 && !done.d7 && !done.d3) return "d7";
  return null;
}

/** Daily. Sends the 7-day and 1-day trial emails (and the opt-in 3-day one) to whoever is due one. */
export async function runTrialReminders(now = new Date()): Promise<TrialReminderResult> {
  if (!integrations.resend()) return { sent: 0, failed: 0 };
  const rows = await db
    .select({
      id: clients.id,
      name: clients.name,
      ownerEmail: clients.ownerEmail,
      phone: clients.retellPhoneNumber,
      agentName: clients.agentName,
      answeringMode: clients.answeringMode,
      trialEndsAt: clients.trialEndsAt,
      createdAt: clients.createdAt,
      setupFlags: clients.setupFlags,
    })
    .from(clients)
    .leftJoin(subscriptions, eq(subscriptions.clientId, clients.id))
    .where(
      and(
        isNull(clients.deletedAt),
        eq(clients.status, "trial"),
        isNotNull(clients.trialEndsAt),
        isNotNull(clients.ownerEmail),
        sql`coalesce(${subscriptions.status}::text, '') not in ('active', 'trialing')`,
      ),
    );

  let sent = 0;
  let failed = 0;
  for (const c of rows) {
    if (c.setupFlags?.comped || !c.trialEndsAt || !c.ownerEmail) continue;
    const daysLeft = Math.ceil((c.trialEndsAt.getTime() - now.getTime()) / DAY);
    const done = c.setupFlags?.trialEmails ?? {};
    const key = dueTrialEmail(daysLeft, done, Boolean(c.setupFlags?.trialReminderOptIn));
    if (!key) continue;

    try {
      if (key === "d7") {
        const stats = await getTrialSummaryStats(c.id, trialStart(c.trialEndsAt, c.createdAt));
        const helpUrl = appUrl("/portal/settings/help");
        const m = trialSummaryEmail({
          businessName: c.name,
          agentName: c.agentName ?? "",
          stats,
          daysLeft,
          aiNumber: c.phone,
          answeringMode: c.answeringMode,
          forwardingDone: Boolean(c.setupFlags?.forwardingDone),
          baseUrl: env.APP_URL,
          questionsHtml: questionsLineHtml(helpUrl),
          questionsText: questionsLine(helpUrl),
        });
        const r = await notifier.sendEmail({ to: c.ownerEmail, subject: m.subject, html: m.html, text: m.text });
        if (!r.ok) throw new Error(r.error ?? "send failed");
        await stamp(c.id, c.setupFlags, key);
        sent += 1;
        logger.info("lifecycle.trial_reminder.sent", { clientId: c.id, key, daysLeft, calls: stats.calls });
        continue;
      }

      const s = await getClientPeriodSummary(c.id, TRIAL_DAYS);
      const did =
        s.calls > 0
          ? `So far it has answered <strong>${s.calls} call${s.calls === 1 ? "" : "s"}</strong>` +
            (s.bookings ? `, booked <strong>${s.bookings} appointment${s.bookings === 1 ? "" : "s"}</strong>` : "") +
            (s.leads ? ` and taken <strong>${s.leads} message${s.leads === 1 ? "" : "s"}</strong>` : "") +
            (s.afterHours ? ` — ${s.afterHours} of those after hours, when nobody else would have picked up` : "") +
            `.`
          : c.phone
            ? `It hasn't had a call yet — which usually means the business line isn't forwarded. ${forwardingCodes(c.answeringMode, c.phone).turnOnHtml} Then it starts catching your calls.`
            : `It hasn't had a call yet.`;

      const plansUrl = appUrl("/portal/guidelines#plans");
      const subject =
        key === "d3" ? `${c.name}: 3 days left on your free trial` : `${c.name}: your free trial ends tomorrow`;
      const paragraphs =
        key === "d3"
          ? [
              `Your free trial has 3 days to go.`,
              did,
              `<a href="${plansUrl}">Upgrade in a minute</a> and nothing changes — ${esc(plansLine())}. Everything you've set up stays.`,
              `You asked us for this reminder. Turn it off any time from your Overview.`,
            ]
          : [
              `Your free trial ends tomorrow.`,
              did,
              `<a href="${plansUrl}">Pick a plan</a> and nothing changes — ${esc(plansLine())}.`,
              c.phone
                ? `If you don't, from tomorrow it only takes messages (no booking, no answering questions), and three days later ${formatPhone(c.phone)} is released — and if you pick a plan after that you'll get a different number and have to redo your call forwarding. If your line is forwarded to it, dial <strong>*73</strong> (AT&amp;T/T-Mobile: <strong>##21#</strong>) from that phone first so callers don't reach a dead number.`
                : `If you don't, it switches off three days later. Everything you set up is kept.`,
            ];
      const text = paragraphs.map((p) => p.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&")).join("\n\n");
      const r = await notifier.sendEmail({ to: c.ownerEmail, subject, html: shell(subject, paragraphs), text });
      if (!r.ok) throw new Error(r.error ?? "send failed");
      await stamp(c.id, c.setupFlags, key);
      sent += 1;
      logger.info("lifecycle.trial_reminder.sent", { clientId: c.id, key, daysLeft });
    } catch (err) {
      failed += 1;
      logger.error("lifecycle.trial_reminder.failed", {
        clientId: c.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { sent, failed };
}
