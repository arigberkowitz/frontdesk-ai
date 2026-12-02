import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, availabilityBlocks, clients, type Client } from "@/db/schema";
import { applyClientEdit, type AgentSyncStatus } from "@/lib/agent-publish";
import { audit } from "@/lib/data/audit";
import { findClientBySmsNumber } from "@/lib/data/sms-numbers";
import { zonedTime } from "@/lib/google-calendar";
import { integrations } from "@/lib/env";
import { logger } from "@/lib/logger";
import {
  MAX_DAYS_AHEAD,
  OWNER_COMMANDS_HELP,
  parseOwnerCommand,
  parseYmd,
  prettyDay,
  prettyTime,
  itemKey,
  ymdKey,
  type OwnerCommand,
} from "@/lib/owner-sms-commands";
import { liveOwnerTextChanges, type OwnerTextChange } from "@/lib/owner-text-notices";
import { localDayParts } from "@/lib/booking-window";

/**
 * "Closed tomorrow" by text → the AI knows, without opening the website.
 *
 * WHO may do this is the whole security question, so it is deliberately narrow:
 *  - the text must come from a business's OWN alert phone (clients.escalation_number,
 *    the number the owner typed into Settings while signed in), matched on its
 *    last ten digits;
 *  - that number must belong to exactly ONE business — ambiguity refuses, it
 *    never guesses (a number on two businesses never edits either);
 *  - if the text was sent to a DIFFERENT business's dedicated texting number, it
 *    is a customer message to that business, not an owner command;
 *  - the Twilio signature was already verified by the webhook before we got here.
 * Nothing here reads or writes any business other than the one matched.
 */

const NOTE_DAYS = 7;
const MAX_CHANGES = 12;

const last10 = (raw: string | null | undefined) => (raw ?? "").replace(/\D/g, "").slice(-10);

/** Businesses whose alert phone is this number (soft-deleted ones excluded). */
export async function findOwnerClients(from: string): Promise<Client[]> {
  const digits = last10(from);
  if (digits.length < 10) return [];
  return db
    .select()
    .from(clients)
    .where(
      and(
        isNull(clients.deletedAt),
        sql`right(regexp_replace(coalesce(${clients.escalationNumber}, ''), '[^0-9]', '', 'g'), 10) = ${digits}`,
      ),
    )
    .limit(5);
}

export type OwnerTextResult = { handled: false } | { handled: true; reply: string };

async function alreadyHandled(clientId: string, messageSid: string | null): Promise<boolean> {
  if (!messageSid) return false;
  const row = await db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.clientId, clientId),
        eq(auditLog.action, "owner_sms.command"),
        sql`${auditLog.detail}->>'messageSid' = ${messageSid}`,
      ),
    )
    .limit(1);
  return row.length > 0;
}

function syncSentence(sync: AgentSyncStatus): string {
  if (sync === "synced") return "Your AI has it now.";
  if (sync === "not_provisioned") return "It'll apply once your AI line is activated.";
  return "Saved, but we couldn't update your live AI just now — save anything in the portal to retry.";
}

function rangeSummary(startDate: string, endDate: string): string {
  return startDate === endDate
    ? `Closed ${prettyDay(startDate)}`
    : `Closed ${prettyDay(startDate)} – ${prettyDay(endDate)}`;
}

function dayAfter(key: string): string {
  const d = parseYmd(key)!;
  const t = new Date(Date.UTC(d.y, d.mo, d.dd + 1));
  return ymdKey({ y: t.getUTCFullYear(), mo: t.getUTCMonth(), dd: t.getUTCDate() });
}

function instant(tz: string, key: string, hhmm: string): Date {
  const d = parseYmd(key)!;
  const [h, m] = hhmm.split(":").map(Number);
  return zonedTime(tz, d.y, d.mo, d.dd, h, m);
}

async function saveChanges(clientId: string, list: OwnerTextChange[]): Promise<void> {
  await db
    .update(clients)
    .set({
      setupFlags: sql`jsonb_set(coalesce(${clients.setupFlags}, '{}'::jsonb), '{ownerTextChanges}', ${JSON.stringify(list)}::jsonb, true)`,
    })
    .where(eq(clients.id, clientId));
}

async function freshChanges(clientId: string, now: Date): Promise<OwnerTextChange[]> {
  const row = await db.query.clients.findFirst({
    where: and(eq(clients.id, clientId), isNull(clients.deletedAt)),
    columns: { setupFlags: true },
  });
  return liveOwnerTextChanges(row?.setupFlags, now);
}

async function dropBlocks(clientId: string, changes: OwnerTextChange[]): Promise<void> {
  for (const c of changes) {
    if (!c.blockId) continue;
    await db
      .delete(availabilityBlocks)
      .where(and(eq(availabilityBlocks.id, c.blockId), eq(availabilityBlocks.clientId, clientId)));
  }
}

async function affectedSentence(
  clientId: string,
  tz: string,
  block: { startsAt: Date; endsAt: Date },
): Promise<string> {
  try {
    const { countAffectedByBlock } = await import("@/lib/rebooking");
    const n = await countAffectedByBlock(clientId, { providerId: null, ...block }, tz);
    return n > 0 ? ` Heads up: ${n} booked appointment${n === 1 ? "" : "s"} fall in that time — see the portal.` : "";
  } catch {
    return "";
  }
}

/** Run one parsed command for one business. Returns the SMS reply to send back. */
export async function applyOwnerCommand(
  client: Client,
  cmd: OwnerCommand,
  now: Date = new Date(),
): Promise<string> {
  const tz = client.timezone || "America/Los_Angeles";
  const live = await freshChanges(client.id, now);

  if (cmd.kind === "commands") return OWNER_COMMANDS_HELP;

  if (cmd.kind === "status") {
    if (!live.length) return "No texted changes right now — your AI is using your normal hours and info.";
    return `Right now: ${live.map((c) => c.summary).join("; ")}. Reply UNDO to reverse the last one, or BACK TO NORMAL to clear all.`;
  }

  if (cmd.kind === "undo" || cmd.kind === "clear") {
    if (!live.length) return "Nothing to undo — no texted changes are active.";
    const removing = cmd.kind === "clear" ? live : [live[live.length - 1]];
    const removeIds = new Set(removing.map((c) => c.id));
    await dropBlocks(client.id, removing);
    await saveChanges(client.id, live.filter((c) => !removeIds.has(c.id)));
    const sync = await applyClientEdit({ orgId: client.orgId }, client.id);
    return `Undone: ${removing.map((c) => c.summary).join("; ")}. ${syncSentence(sync)}`;
  }

  if (cmd.kind === "restock") {
    const key = itemKey(cmd.item);
    const gone = live.filter((c) => c.kind === "note" && c.item && (itemKey(c.item) === key || itemKey(c.item).includes(key) || key.includes(itemKey(c.item))));
    if (!gone.length) return `I don't have "${cmd.item}" marked as unavailable. Text STATUS to see what's changed.`;
    const ids = new Set(gone.map((c) => c.id));
    await saveChanges(client.id, live.filter((c) => !ids.has(c.id)));
    const sync = await applyClientEdit({ orgId: client.orgId }, client.id);
    return `Got it — ${gone.map((c) => c.item).join(", ")} is available again. ${syncSentence(sync)}`;
  }

  const id = randomUUID();
  const createdAt = now.toISOString();
  let entry: OwnerTextChange;
  let extra = "";

  if (cmd.kind === "note") {
    const key = cmd.item ? itemKey(cmd.item) : null;
    const dup = live.find((c) => c.kind === "note" && (key ? c.item && itemKey(c.item) === key : c.summary === `Note: ${cmd.text}`));
    if (dup) return `Already set: ${dup.summary}. Reply UNDO to remove it.`;
    const expiresAt = new Date(now.getTime() + NOTE_DAYS * 86_400_000).toISOString();
    entry = cmd.item
      ? {
          id,
          kind: "note",
          item: cmd.item,
          summary: `Out of ${cmd.item}`,
          notice: `${cmd.text}. Don't offer or book it; if a caller asks, say it isn't available right now and offer an alternative or take a message. (Set by the owner by text; expires ${prettyDay(expiresAt.slice(0, 10))}.)`,
          createdAt,
          expiresAt,
        }
      : {
          id,
          kind: "note",
          summary: `Note: ${cmd.text}`,
          notice: `Note from the owner: ${cmd.text}. Tell callers when it's relevant. (Expires ${prettyDay(expiresAt.slice(0, 10))}.)`,
          createdAt,
          expiresAt,
        };
  } else {
    const t0 = localDayParts(now.getTime(), tz);
    const todayKey = ymdKey({ y: t0.y, mo: t0.mo, dd: t0.dd });
    const first = cmd.kind === "closed" ? cmd.startDate : cmd.date;
    const last = cmd.kind === "closed" ? cmd.endDate : cmd.date;
    const a = parseYmd(first);
    const b = parseYmd(last);
    if (!a || !b || last < first || first < todayKey) {
      return "That date is already past or isn't valid — try again, like \"Closed tomorrow\" or \"Closed Dec 24-26\".";
    }
    const horizon = (Date.UTC(a.y, a.mo, a.dd) - Date.UTC(t0.y, t0.mo, t0.dd)) / 86_400_000;
    if (horizon > MAX_DAYS_AHEAD) return "That's more than a year away — set it in the portal instead.";

    const startsAt = cmd.kind === "closed" ? instant(tz, first, "00:00") : instant(tz, first, cmd.time);
    const endsAt = instant(tz, dayAfter(last), "00:00");
    const summary =
      cmd.kind === "closed"
        ? rangeSummary(first, last)
        : `Open until ${prettyTime(cmd.time)} on ${prettyDay(first)}`;
    const dup = live.find((c) => c.summary === summary);
    if (dup) return `Already set: ${dup.summary}. Reply UNDO to remove it.`;
    const [block] = await db
      .insert(availabilityBlocks)
      .values({
        clientId: client.id,
        providerId: null,
        label: `${summary} (texted)`.slice(0, 80),
        startsAt,
        endsAt,
      })
      .returning({ id: availabilityBlocks.id });
    extra = await affectedSentence(client.id, tz, { startsAt, endsAt });
    entry = {
      id,
      kind: cmd.kind,
      summary,
      notice:
        cmd.kind === "closed"
          ? `The business is CLOSED ${first === last ? `all day on ${prettyDay(first)}` : `from ${prettyDay(first)} through ${prettyDay(last)}`}. Don't book anything then; if a caller asks, say we're closed${first === last ? " that day" : " those days"} and offer the next open day or take a message.`
          : `On ${prettyDay(first)} the business is closing early: open only until ${prettyTime(cmd.time)}. Don't book anything that runs past then.`,
      blockId: block?.id,
      createdAt,
      expiresAt: endsAt.toISOString(),
    };
  }

  const next = [...live, entry].slice(-MAX_CHANGES);
  await saveChanges(client.id, next);
  const sync = await applyClientEdit({ orgId: client.orgId }, client.id);
  return `Done — ${entry.summary}. ${syncSentence(sync)}${extra} Reply UNDO to reverse it.`;
}

/**
 * Entry point from the inbound-SMS webhook, called AFTER the STOP/START/HELP
 * compliance handling. Returns `handled: false` for anything that isn't a
 * command from a verified owner phone, so the normal reply flow carries on.
 */
export async function handleOwnerText(input: {
  from: string;
  to: string;
  body: string;
  messageSid: string | null;
  now?: Date;
}): Promise<OwnerTextResult> {
  const now = input.now ?? new Date();
  try {
    const candidates = await findOwnerClients(input.from);
    if (!candidates.length) return { handled: false };

    // Sent to some business's own texting number → that's a customer text to them.
    if (input.to) {
      const dedicated = await findClientBySmsNumber(input.to);
      if (dedicated && !candidates.some((c) => c.id === dedicated.id)) return { handled: false };
    }

    const client = candidates[0];
    const tz = client.timezone || "America/Los_Angeles";
    let cmd = parseOwnerCommand(input.body, now, tz);
    if (!cmd && input.body.length <= 280 && integrations.anthropic() && candidates.length === 1) {
      const { interpretOwnerText } = await import("@/lib/agents/owner-text");
      cmd = await interpretOwnerText(input.body, now, tz);
    }
    if (!cmd) return { handled: false };

    if (candidates.length > 1) {
      logger.warn("owner_sms.ambiguous_number", { count: candidates.length });
      return {
        handled: true,
        reply: "This phone number is the alert phone for more than one business, so I can't tell which to change. Please use the portal.",
      };
    }

    if (await alreadyHandled(client.id, input.messageSid)) return { handled: true, reply: "" };

    const reply = await applyOwnerCommand(client, cmd, now);
    await audit({
      clientId: client.id,
      actor: `sms:${last10(input.from).slice(-4)}`,
      action: "owner_sms.command",
      detail: { messageSid: input.messageSid, kind: cmd.kind, body: input.body.slice(0, 280), reply },
    });
    logger.info("owner_sms.applied", { clientId: client.id, kind: cmd.kind });
    return { handled: true, reply };
  } catch (err) {
    logger.error("owner_sms.failed", { error: err instanceof Error ? err.message : String(err) });
    return { handled: false };
  }
}
