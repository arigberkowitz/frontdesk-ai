import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { clients } from "@/db/schema";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { notifier } from "@/lib/notifier";
import { forwardingChangeEmail, type ForwardingChange } from "@/lib/forwarding-change";

/**
 * Record that this owner must update their call forwarding (drives the portal
 * banner) and email them how. Best-effort and idempotent in effect: a replayed
 * event just rewrites the same notice. Never throws — the caller is a payment
 * webhook or a provisioning step that must not fail because an email did.
 */
export async function announceForwardingChange(clientId: string, change: ForwardingChange): Promise<void> {
  try {
    const clearReleased = change.kind === "new_number";
    await db
      .update(clients)
      .set({
        setupFlags: clearReleased
          ? sql`jsonb_set(coalesce(${clients.setupFlags}, '{}'::jsonb), '{forwardingChange}', ${JSON.stringify(change)}::jsonb) - 'releasedNumber'`
          : sql`jsonb_set(coalesce(${clients.setupFlags}, '{}'::jsonb), '{forwardingChange}', ${JSON.stringify(change)}::jsonb)`,
      })
      .where(eq(clients.id, clientId));

    const row = await db.query.clients.findFirst({
      where: eq(clients.id, clientId),
      columns: { name: true, ownerEmail: true, retellPhoneNumber: true },
    });
    const to = row?.ownerEmail?.trim();
    const aiNumber = row?.retellPhoneNumber ?? change.number;
    if (!row || !to || !aiNumber) return;
    const mail = forwardingChangeEmail({ businessName: row.name, change, aiNumber, appUrl: env.APP_URL });
    const sent = await notifier.sendEmail({ to, subject: mail.subject, text: mail.text, html: mail.html });
    if (!sent.ok && !sent.skipped) throw new Error(sent.error ?? "send failed");
    logger.info("forwarding_change.announced", { clientId, kind: change.kind });
  } catch (err) {
    logger.warn("forwarding_change.announce_failed", { clientId, kind: change.kind, error: err });
  }
}
