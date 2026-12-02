import "server-only";
import { and, asc, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { appointments, calls, clients, leads, services } from "@/db/schema";
import { callerKey } from "@/lib/callers";
import {
  returningCallerVariables,
  type ReturningCallerFacts,
  type ReturningCallerVariables,
} from "@/lib/returning-caller";

/**
 * Every name this business has ever captured against a phone number — from
 * bookings and from messages — most recent first, so the freshest name for a
 * number wins when the caller index is built.
 */
export async function listCallerNames(
  clientId: string,
): Promise<{ phone: string | null; name: string | null; at: Date }[]> {
  const [appts, msgs] = await Promise.all([
    db
      .select({ phone: appointments.customerPhone, name: appointments.customerName, at: appointments.createdAt })
      .from(appointments)
      .where(and(eq(appointments.clientId, clientId), isNull(appointments.deletedAt)))
      .orderBy(desc(appointments.createdAt))
      .limit(500),
    db
      .select({ phone: leads.phone, name: leads.name, at: leads.createdAt })
      .from(leads)
      .where(and(eq(leads.clientId, clientId), isNull(leads.deletedAt)))
      .orderBy(desc(leads.createdAt))
      .limit(500),
  ]);
  return [...appts, ...msgs].sort((a, b) => b.at.getTime() - a.at.getTime());
}

/**
 * What a receptionist would know the moment a number comes up: the name we
 * have for it and how many times it has called before `before`. One number,
 * two small queries — for the call page and the live strip, where loading the
 * whole log to answer "who is this?" would be silly.
 */
export async function getCallerContext(
  clientId: string,
  phone: string | null | undefined,
  before: Date | null,
): Promise<{ name: string | null; priorCalls: number }> {
  const key = callerKey(phone);
  if (!key) return { name: null, priorCalls: 0 };
  // Match on the last ten digits so formatting and country code don't split
  // one caller into several.
  const sameNumber = (col: typeof calls.fromNumber | typeof calls.toNumber) =>
    sql`right(regexp_replace(coalesce(${col}, ''), '\\D', '', 'g'), 10) = ${key}`;
  const [[row], [appt], [lead]] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(calls)
      .where(
        and(
          eq(calls.clientId, clientId),
          isNull(calls.deletedAt),
          before ? lt(calls.startAt, before) : sql`true`,
          or(
            and(eq(calls.direction, "inbound"), sameNumber(calls.fromNumber)),
            and(eq(calls.direction, "outbound"), sameNumber(calls.toNumber)),
          ),
        ),
      ),
    db
      .select({ name: appointments.customerName })
      .from(appointments)
      .where(
        and(
          eq(appointments.clientId, clientId),
          isNull(appointments.deletedAt),
          sql`right(regexp_replace(coalesce(${appointments.customerPhone}, ''), '\\D', '', 'g'), 10) = ${key}`,
          sql`coalesce(${appointments.customerName}, '') <> ''`,
        ),
      )
      .orderBy(desc(appointments.createdAt))
      .limit(1),
    db
      .select({ name: leads.name })
      .from(leads)
      .where(
        and(
          eq(leads.clientId, clientId),
          isNull(leads.deletedAt),
          sql`right(regexp_replace(coalesce(${leads.phone}, ''), '\\D', '', 'g'), 10) = ${key}`,
          sql`coalesce(${leads.name}, '') <> ''`,
        ),
      )
      .orderBy(desc(leads.createdAt))
      .limit(1),
  ]);
  return { name: appt?.name?.trim() || lead?.name?.trim() || null, priorCalls: row?.n ?? 0 };
}

/**
 * What the AI should know about a number the moment the phone rings: name on
 * file, prior calls, the next appointment that isn't cancelled, and a few words
 * about the last enquiry. Feeds returning-caller recognition (lib/returning-caller.ts)
 * through Retell's inbound webhook. Null when the caller ID is missing or
 * withheld — then nothing is looked up and nothing is shared.
 */
export async function getReturningCallerFacts(
  clientId: string,
  phone: string | null | undefined,
  now: Date = new Date(),
): Promise<ReturningCallerFacts | null> {
  const key = callerKey(phone);
  if (!key) return null;
  const same = (col: typeof appointments.customerPhone | typeof leads.phone) =>
    sql`right(regexp_replace(coalesce(${col}, ''), '\\D', '', 'g'), 10) = ${key}`;
  const [ctx, [next], [lead]] = await Promise.all([
    getCallerContext(clientId, phone, null),
    db
      .select({ startAt: appointments.startAt, serviceName: services.name })
      .from(appointments)
      .leftJoin(services, eq(services.id, appointments.serviceId))
      .where(
        and(
          eq(appointments.clientId, clientId),
          isNull(appointments.deletedAt),
          inArray(appointments.status, ["booked", "confirmed"]),
          gte(appointments.startAt, now),
          same(appointments.customerPhone),
        ),
      )
      .orderBy(asc(appointments.startAt))
      .limit(1),
    db
      .select({ service: leads.service, reason: leads.reason })
      .from(leads)
      .where(
        and(
          eq(leads.clientId, clientId),
          isNull(leads.deletedAt),
          gte(leads.createdAt, new Date(now.getTime() - 30 * 24 * 3_600_000)),
          same(leads.phone),
        ),
      )
      .orderBy(desc(leads.createdAt))
      .limit(1),
  ]);
  return {
    name: ctx.name,
    priorCalls: ctx.priorCalls,
    upcoming: next ? { startAt: next.startAt, serviceName: next.serviceName ?? null } : null,
    recent: lead ? lead.service?.trim() || lead.reason?.trim() || null : null,
  };
}

/**
 * The dynamic variables for Retell's `call_inbound` answer, or null when this
 * caller has no history (or no usable caller ID). Throws on a database error;
 * the webhook treats that as "no variables" and lets the call through.
 */
export async function getReturningCallerVariables(
  clientId: string,
  phone: string | null | undefined,
  now: Date = new Date(),
): Promise<ReturningCallerVariables | null> {
  if (!callerKey(phone)) return null;
  const [[client], facts] = await Promise.all([
    db.select({ timezone: clients.timezone }).from(clients).where(eq(clients.id, clientId)).limit(1),
    getReturningCallerFacts(clientId, phone, now),
  ]);
  return returningCallerVariables(facts, client?.timezone ?? "America/Los_Angeles", now);
}
