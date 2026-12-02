import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { clients, notifications, type Client } from "@/db/schema";
import { getAlertRecipients } from "@/lib/data/alert-contacts";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { isSuspended } from "@/lib/operator/suspension";
import { notifier, type SendResult } from "@/lib/notifier";
import {
  isCalendarAuthRevoked,
  shouldNotifyCalendarDisconnect,
  type CalendarAuthProvider,
} from "@/lib/calendar-auth";

async function logNotification(
  clientId: string,
  channel: "email" | "sms",
  recipient: string,
  payload: unknown,
  result: SendResult,
): Promise<void> {
  await db.insert(notifications).values({
    clientId,
    type: "system",
    channel,
    recipient,
    payload: payload as object,
    status: result.skipped ? "queued" : result.ok ? "sent" : "failed",
    sentAt: result.ok ? new Date() : null,
  });
}

/**
 * Persist "this calendar needs a reconnect" and tell the owner + operator,
 * once. Called when Google/Microsoft token refresh comes back invalid_grant
 * (the common case: Google OAuth app still in Testing, so refresh tokens die
 * after 7 days). Without this, the AI keeps offering times, every booking
 * fails, and nobody is told.
 */

function operatorAlertEmail(): string | null {
  const support = env.SUPPORT_EMAIL.trim();
  if (support) return support;
  return (
    (process.env.SUPER_ADMIN_EMAILS ?? "arigberkowitz@gmail.com")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)[0] ?? null
  );
}

function providerLabel(provider: CalendarAuthProvider): string {
  return provider === "microsoft" ? "Outlook / Microsoft 365" : "Google Calendar";
}

function settingsUrl(): string {
  return `${env.APP_URL.replace(/\/$/, "")}/portal/settings/calendar`;
}

export async function clearCalendarNeedsReconnect(clientId: string): Promise<void> {
  await db
    .update(clients)
    .set({ setupFlags: sql`${clients.setupFlags} - 'calendarNeedsReconnectAt'` })
    .where(eq(clients.id, clientId));
}

/**
 * Mark the calendar as needing a reconnect and notify, if we haven't already.
 * Safe to call on every failed refresh: the flag is the dedupe. Returns
 * whether this call sent the alerts.
 */
export async function reportCalendarAuthFailure(
  clientId: string,
  err: unknown,
  provider: CalendarAuthProvider = "google",
): Promise<{ notified: boolean }> {
  if (!isCalendarAuthRevoked(err)) return { notified: false };

  const client = await db.query.clients.findFirst({
    where: and(eq(clients.id, clientId)),
  });
  if (!client) return { notified: false };
  if (!shouldNotifyCalendarDisconnect(client.setupFlags?.calendarNeedsReconnectAt)) {
    return { notified: false };
  }

  const claimedAt = new Date().toISOString();
  const claimed = await db
    .update(clients)
    .set({
      setupFlags: sql`coalesce(${clients.setupFlags}, '{}'::jsonb) || jsonb_build_object('calendarNeedsReconnectAt', ${claimedAt}::text)`,
    })
    .where(
      and(
        eq(clients.id, clientId),
        sql`coalesce(${clients.setupFlags}->>'calendarNeedsReconnectAt', '') = ''`,
      ),
    )
    .returning({ id: clients.id });
  if (claimed.length === 0) return { notified: false };

  try {
    await notifyCalendarNeedsReconnect(client, provider);
  } catch (notifyErr) {
    logger.error("calendar.disconnect.notify_failed", {
      clientId,
      provider,
      error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
    });
  }
  logger.warn("calendar.disconnect.needs_reconnect", {
    clientId,
    provider,
    error: err instanceof Error ? err.message : String(err),
  });
  return { notified: true };
}

async function notifyCalendarNeedsReconnect(
  client: Client,
  provider: CalendarAuthProvider,
): Promise<void> {
  if (isSuspended(client)) return;
  const label = providerLabel(provider);
  const url = settingsUrl();
  const { emails, phones } = await getAlertRecipients(client);
  const smsTargets = client.smsAlertsEnabled ? phones : [];

  const ownerBody =
    `${client.name}: your ${label} connection has expired, so your AI cannot book appointments until you reconnect. ` +
    `Reconnect here: ${url}`;
  const ownerSubject = `Reconnect ${label} — ${client.name}`;
  const ownerHtml = `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:480px">
  <h2 style="margin:0 0 2px;font-size:18px">Reconnect your calendar</h2>
  <p style="color:#666;margin:0 0 16px">for ${escapeHtml(client.name)}</p>
  <p style="margin:0 0 6px;font-size:15px">Your ${escapeHtml(label)} connection has expired or been revoked. Until you reconnect, the AI will take a message instead of offering appointment times that would fail to book.</p>
  <p style="margin:16px 0"><a href="${escapeHtml(url)}">Reconnect ${escapeHtml(label)} →</a></p>
  <p style="color:#999;font-size:12px;margin-top:18px">Sent by your AI receptionist · FrontDesk AI</p>
</div>`;

  for (const sms of smsTargets) {
    const r = await notifier.sendSms({ to: sms, body: ownerBody });
    await logNotification(client.id, "sms", sms, { body: ownerBody, kind: "calendar_reconnect" }, r);
  }
  for (const email of emails) {
    const r = await notifier.sendEmail({
      to: email,
      subject: ownerSubject,
      html: ownerHtml,
      text: ownerBody,
    });
    await logNotification(client.id, "email", email, { subject: ownerSubject, kind: "calendar_reconnect" }, r);
  }

  const operator = operatorAlertEmail();
  if (operator && !emails.some((e) => e.toLowerCase() === operator.toLowerCase())) {
    const subject = `Calendar disconnected — ${client.name} (${label})`;
    const r = await notifier.sendEmail({
      to: operator,
      subject,
      html: ownerHtml,
      text: `${client.name}'s ${label} connection expired. The owner has been asked to reconnect at ${url}`,
    });
    await logNotification(client.id, "email", operator, { subject, kind: "calendar_reconnect_operator" }, r);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[<>&]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&amp;"));
}
