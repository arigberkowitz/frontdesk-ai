import "server-only";
import { and, inArray, isNull } from "drizzle-orm";
import { db } from "@/db";
import { clients, type Client } from "@/db/schema";
import { mapLimit, outOfBudget } from "@/lib/agents/util";
import { getAlertRecipients } from "@/lib/data/alert-contacts";
import { claimDayRecap, finishDayRecap, getDayRecapFacts } from "@/lib/data/day-recap";
import { isOptedOut } from "@/lib/data/sms-optouts";
import { getTextingPrefs } from "@/lib/data/texting-prefs";
import { dayRecapDue, dayRecapEnabled, dayRecapWindow, hasRecapNews, renderDayRecapText } from "@/lib/day-recap";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { notifier } from "@/lib/notifier";
import { inQuietHours } from "@/lib/texting-policy";

export interface DayRecapRunResult {
  clients: number;
  optedOut: number;
  /** On, but it isn't 5–8pm for them (or their quiet hours) right now. */
  notDue: number;
  /** Texting isn't carrier-approved yet (SMS_ENABLED off) — nothing goes out. */
  smsPending: number;
  /** On, but text alerts are off or there's no phone that may be texted. */
  noRecipient: number;
  /** A quiet day (or a failed lookup): no text by design. */
  nothingToSend: number;
  alreadySent: number;
  sent: number;
  skipped: number;
  failed: number;
}

function hourIn(at: Date, timeZone: string): number {
  const p = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).formatToParts(at);
  return Number(p.find((x) => x.type === "hour")?.value ?? 0) % 24;
}

/** The owner phones this may go to: the existing SMS-alert recipients, minus anyone who texted STOP. */
async function textableOwnerPhones(client: Client): Promise<string[]> {
  if (!client.smsAlertsEnabled) return [];
  const { phones } = await getAlertRecipients(client);
  const ok: string[] = [];
  for (const p of phones) {
    // No clientId: owner texts leave from the shared number, so any STOP blocks.
    if (!(await isOptedOut(p))) ok.push(p);
  }
  return ok;
}

/**
 * Evening cron: text each opted-in live/trial business a one-glance recap of
 * today — once per local day (the per-day claim, plus a per-phone SMS
 * idempotency key so two overlapping runs can't both send), 5–8pm their time,
 * outside their quiet hours, and only when there is something to report.
 */
export async function sendDayRecapTexts(
  now: Date = new Date(),
  opts: { budgetMs?: number } = {},
): Promise<DayRecapRunResult> {
  const deadline = Date.now() + (opts.budgetMs ?? 240_000);
  const active = await db.query.clients.findMany({
    where: and(inArray(clients.status, ["live", "trial"]), isNull(clients.deletedAt)),
  });
  const r: DayRecapRunResult = {
    clients: active.length,
    optedOut: 0,
    notDue: 0,
    smsPending: 0,
    noRecipient: 0,
    nothingToSend: 0,
    alreadySent: 0,
    sent: 0,
    skipped: 0,
    failed: 0,
  };

  const due = active.filter((c) => {
    if (!dayRecapEnabled(c)) {
      r.optedOut++;
      return false;
    }
    if (!dayRecapDue(now, c.timezone)) {
      r.notDue++;
      return false;
    }
    if (!env.SMS_ENABLED) {
      r.smsPending++;
      return false;
    }
    return true;
  });

  await mapLimit(due, 3, async (client) => {
    if (outOfBudget(deadline, 15_000)) {
      r.skipped++; // Not claimed, so the next slot picks it up.
      return;
    }
    let claim: string | null = null;
    const w = dayRecapWindow(now, client.timezone);
    try {
      // The owner's own quiet hours for texts: a later slot may still be inside the window.
      const prefs = await getTextingPrefs(client.id);
      if (prefs && inQuietHours(hourIn(now, client.timezone), prefs.quietStartHour, prefs.quietEndHour)) {
        r.notDue++;
        return;
      }
      const to = await textableOwnerPhones(client);
      if (!to.length) {
        r.noRecipient++;
        return;
      }
      const facts = await getDayRecapFacts(client, w);
      if (!facts || !hasRecapNews(facts)) {
        r.nothingToSend++;
        return;
      }
      claim = await claimDayRecap(client.id, w.dayKey, to[0]);
      if (!claim) {
        r.alreadySent++;
        return;
      }
      const body = renderDayRecapText({ businessName: client.name, facts, baseUrl: env.APP_URL });
      if (!body) {
        await finishDayRecap(claim, { status: "skipped", dayKey: w.dayKey, body: "", recipients: to });
        r.nothingToSend++;
        return;
      }
      const results = [];
      for (const phone of to) {
        results.push(
          await notifier.sendSms({
            to: phone,
            body,
            idempotencyKey: `day_recap:${client.id}:${w.dayKey}:${phone.replace(/\D/g, "")}`,
          }),
        );
      }
      const anyOk = results.some((x) => x.ok);
      const allSkipped = results.every((x) => x.skipped);
      const status = anyOk ? "sent" : allSkipped ? "skipped" : "failed";
      await finishDayRecap(claim, {
        status,
        dayKey: w.dayKey,
        body,
        recipients: to,
        error: results.find((x) => x.error)?.error ?? null,
      });
      if (status === "sent") r.sent++;
      else if (status === "skipped") r.skipped++;
      else r.failed++;
    } catch (err) {
      r.failed++;
      logger.error("day_recap.client_failed", {
        clientId: client.id,
        error: err instanceof Error ? err.message : String(err),
      });
      // Release the day so a later slot retries.
      if (claim) {
        await finishDayRecap(claim, {
          status: "failed",
          dayKey: w.dayKey,
          body: "",
          recipients: [],
          error: err instanceof Error ? err.message : String(err),
        }).catch(() => undefined);
      }
    }
  });

  logger.info("day_recap.run", { ...r });
  return r;
}
