"use server";

import { headers } from "next/headers";
import { db } from "@/db";
import { auditLog } from "@/db/schema";
import { notifier } from "@/lib/notifier";
import { consumeSharedAttempt } from "@/lib/rate-limit-shared";
import { formatRetryAfter } from "@/lib/rate-limit";
import { WAF_RATE_LIMIT_IDS, wafRateLimited } from "@/lib/waf-rate-limit";
import { checkPublicBot } from "@/lib/botid";
import { formatCurrencyCents } from "@/lib/format";
import { breakdownText, calculateMissedCallRevenue } from "@/lib/roi-calculator";
import { logger } from "@/lib/logger";
import { env } from "@/lib/env";
import { type ActionState } from "./types";

/**
 * "Email me this breakdown" on the public /calculator page.
 *
 * Unauthenticated, so it has to survive being posted by anybody: honeypot,
 * BotID, an edge rate-limit hook, a Postgres-backed per-IP and per-address
 * throttle, strict email validation (no header-injection characters), and the
 * numbers are recomputed here from the raw inputs — the browser's totals are
 * never trusted or stored.
 *
 * The lead is saved to audit_log (clientId null = a platform-level event, action
 * `calculator.lead`) BEFORE any email goes out, so a mail outage never loses a
 * person who asked. No new table: it's greppable with
 *   select detail from audit_log where action = 'calculator.lead'.
 */

const EMAIL_RE = /^[^@\s<>"',;]+@[^@\s<>"',;]+\.[^@\s<>"',;]+$/;
const OWNER_EMAIL = "arigberkowitz@gmail.com";
const PER_IP = 5;
const PER_EMAIL = 2;
const DAY_MS = 24 * 60 * 60_000;

async function clientIp(): Promise<string> {
  try {
    const h = await headers();
    return h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || "unknown";
  } catch {
    return "unknown";
  }
}

const esc = (s: string) => s.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]!);

export async function emailCalculatorBreakdownAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  // A bot fills every field it can see, including the one nobody can.
  if (String(formData.get("company") ?? "").trim()) {
    logger.info("calculator.honeypot");
    return { ok: true, message: "Sent — check your inbox." };
  }

  const email = String(formData.get("email") ?? "").trim().slice(0, 200);
  if (!email) return { ok: false, fieldErrors: { email: ["Enter your email and we'll send the breakdown"] } };
  if (!EMAIL_RE.test(email)) {
    return { ok: false, fieldErrors: { email: ["That doesn't look like an email address"] } };
  }

  const bot = await checkPublicBot();
  if (bot.isBot) return { ok: false, error: bot.message };

  if (await wafRateLimited(WAF_RATE_LIMIT_IDS.calculator, { headers: await headers() })) {
    logger.warn("calculator.rate_limited", { via: "waf" });
    return { ok: false, error: "That's a lot of requests in a row — try again in a few minutes." };
  }
  const ip = await consumeSharedAttempt(`calculator:ip:${await clientIp()}`, PER_IP, 60 * 60_000);
  if (!ip.ok) {
    logger.warn("calculator.rate_limited", { via: "ip" });
    return { ok: false, error: `That's a lot of requests in a row — try again in ${formatRetryAfter(ip.retryAfterSec)}.` };
  }
  const perEmail = await consumeSharedAttempt(`calculator:email:${email.toLowerCase()}`, PER_EMAIL, DAY_MS);
  if (!perEmail.ok) {
    return { ok: true, message: "We already sent that to you today — check your inbox (and spam)." };
  }

  const result = calculateMissedCallRevenue({
    missedCallsPerWeek: formData.get("missedCallsPerWeek"),
    avgJobValueDollars: formData.get("avgJobValueDollars"),
    closeRatePct: formData.get("closeRatePct"),
    recoveryPct: formData.get("recoveryPct"),
  });

  // Save first: a mail outage must never lose a person who asked.
  try {
    await db.insert(auditLog).values({
      clientId: null,
      actor: "public:calculator",
      action: "calculator.lead",
      detail: {
        email,
        input: result.input,
        lostMonthlyCents: result.lostMonthlyCents,
        lostYearlyCents: result.lostYearlyCents,
      },
    });
  } catch (err) {
    logger.error("calculator.save_failed", { error: err instanceof Error ? err.message : String(err) });
    return { ok: false, error: "Something went wrong saving that — please try again in a minute." };
  }

  const body = breakdownText(result, formatCurrencyCents);
  const signUpUrl = `${env.APP_URL.replace(/\/$/, "")}/sign-up`;
  const visitor = await notifier.sendEmail({
    to: email,
    subject: `Your missed-call breakdown: ${formatCurrencyCents(result.lostMonthlyCents)} a month at risk`,
    text: `${body}\n\nSee how it works, or start a free two-week trial (no card): ${signUpUrl}\n\nQuestions? Just reply to this email.`,
    html:
      `<p>${esc(body).replace(/\n/g, "<br>")}</p>` +
      `<p><a href="${signUpUrl}">Start a free two-week trial (no card)</a> · Questions? Just reply to this email.</p>`,
  });
  // Tell the owner a calculator lead came in (best-effort; the row above is the record).
  await notifier
    .sendEmail({
      to: OWNER_EMAIL,
      replyTo: /[\r\n]/.test(email) ? undefined : email,
      subject: `FrontDesk AI — calculator lead: ${formatCurrencyCents(result.lostMonthlyCents)}/mo at risk`,
      text: `${email} used the calculator.\n\n${body}`,
    })
    .catch(() => undefined);

  if (!visitor.ok) {
    logger.warn("calculator.email_not_sent", { skipped: visitor.skipped, error: visitor.error });
    return {
      ok: true,
      message: "Got it — we couldn't send the email just now, but your numbers are on this page and we'll follow up.",
    };
  }
  logger.info("calculator.lead", { lostMonthlyCents: result.lostMonthlyCents });
  return { ok: true, message: "Sent — check your inbox (and spam)." };
}
