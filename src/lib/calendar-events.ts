import "server-only";
import { and, eq, gte, isNotNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { appointments, type Appointment } from "@/db/schema";
import { getClientByIdUnsafe } from "@/lib/data/clients";
import {
  getBookingProviderForClient,
  isOwnCalendarProvider,
  type BookingProvider,
  type ClientCalendarConnection,
} from "./booking";
import { logger } from "./logger";
import { discardZoomMeeting, moveZoomMeeting, planMeeting } from "./meeting-links";
import type { ServiceLocationFields } from "./service-location";

/**
 * Calendar side effects that happen AFTER an appointment already exists
 * locally: pushing a hand-entered appointment to the owner's calendar, and
 * moving the event when an appointment is rescheduled.
 *
 * The rule for everything in here: the local appointment is the booking. A
 * calendar that is down, expired, or refuses the write is logged and the
 * booking stands. Nothing in this file throws.
 */

type Conn = ClientCalendarConnection & {
  id: string;
  name?: string;
  zoomSecret?: string | null;
  address?: string | null;
  industry?: string | null;
};

/** A service as the calendar side needs it: where it happens, and its name for the Zoom topic. */
type ServiceInfo = ServiceLocationFields & { name?: string | null };

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function resolveProvider(client: Conn, provider?: BookingProvider | null): BookingProvider | null {
  if (provider !== undefined) return provider && provider.isConfigured() ? provider : null;
  try {
    const p = getBookingProviderForClient(client);
    return p.isConfigured() ? p : null;
  } catch {
    return null;
  }
}

async function setEventOnRow(
  clientId: string,
  appointmentId: string,
  externalBookingId: string | null,
  meetingUrl: string | null | undefined,
  zoomMeetingId?: string | null,
): Promise<void> {
  try {
    await db
      .update(appointments)
      .set({
        externalBookingId,
        ...(meetingUrl === undefined ? {} : { meetingUrl }),
        ...(zoomMeetingId === undefined ? {} : { zoomMeetingId }),
      })
      .where(and(eq(appointments.id, appointmentId), eq(appointments.clientId, clientId)));
  } catch (err) {
    logger.error("calendar.events.row_update_failed", { clientId, appointmentId, error: errMsg(err) });
  }
}

export type PushResult =
  | { status: "pushed"; externalBookingId: string; meetingUrl: string | null; videoLinkMissing?: boolean }
  | { status: "skipped" } // no Google/Outlook calendar connected
  | { status: "failed"; error: string };

/**
 * Put a hand-entered portal appointment on the owner's Google / Outlook
 * calendar, and remember the event id so a later cancel or reschedule can
 * find it. Cal.com is skipped on purpose (it would email a made-up attendee).
 */
export async function pushAppointmentToCalendar(
  client: Conn & { timezone: string },
  appt: Pick<Appointment, "id" | "startAt" | "endAt" | "customerName" | "customerPhone"> &
    Partial<Pick<Appointment, "customerEmail" | "serviceAddress">>,
  opts: { virtual?: boolean; service?: ServiceInfo | null; provider?: BookingProvider | null } = {},
): Promise<PushResult> {
  const provider = resolveProvider(client, opts.provider);
  if (!provider || !isOwnCalendarProvider(provider)) return { status: "skipped" };
  const endMs = appt.endAt ? appt.endAt.getTime() : appt.startAt.getTime() + 30 * 60_000;
  const durationMin = Math.max(5, Math.round((endMs - appt.startAt.getTime()) / 60_000));
  const mc = { ...client, name: client.name ?? "" };
  let zoomMeetingId: string | null = null;
  try {
    // Where it happens: video gets a Meet / Teams / Zoom link, phone is written
    // into the event. `virtual` alone still means "Meet / Teams link".
    const plan = opts.service
      ? await planMeeting({
          client: mc,
          service: opts.service,
          provider,
          startAt: appt.startAt,
          durationMin,
          serviceAddress: appt.serviceAddress,
        })
      : null;
    zoomMeetingId = plan?.zoomMeetingId ?? null;
    let r: Awaited<ReturnType<BookingProvider["createBooking"]>>;
    try {
      r = await provider.createBooking({
        startAt: appt.startAt.toISOString(),
        durationMin,
        customerName: appt.customerName ?? "",
        customerPhone: appt.customerPhone ?? "",
        timezone: client.timezone,
        ...(plan ? plan.fields : { virtual: Boolean(opts.virtual) }),
        // A hand-entered appointment with an email on it: the invite carries the link.
        ...(plan?.location.type === "video" && appt.customerEmail
          ? { customerEmail: appt.customerEmail, inviteCustomer: true }
          : {}),
        source: "manual",
      });
    } catch (err) {
      await discardZoomMeeting(mc, zoomMeetingId);
      throw err;
    }
    await setEventOnRow(client.id, appt.id, r.externalBookingId, r.meetingUrl ?? null, zoomMeetingId ?? undefined);
    logger.info("calendar.events.manual_pushed", { clientId: client.id, appointmentId: appt.id });
    return {
      status: "pushed",
      externalBookingId: r.externalBookingId,
      meetingUrl: r.meetingUrl ?? null,
      videoLinkMissing: plan ? plan.location.type === "video" && !r.meetingUrl : false,
    };
  } catch (err) {
    logger.error("calendar.events.manual_push_failed", {
      clientId: client.id,
      appointmentId: appt.id,
      error: errMsg(err),
    });
    return { status: "failed", error: errMsg(err) };
  }
}

export type MoveResult = {
  /**
   * moved     — the old event was moved in place (same id / Meet / Teams link)
   * recreated — a new event was made for the new time (old one deleted if possible)
   * none      — no calendar connected, nothing to do
   * failed    — the calendar couldn't be updated; the booking stands anyway
   */
  mode: "moved" | "recreated" | "none" | "failed";
  externalBookingId: string | null;
  meetingUrl: string | null;
  /** The Zoom meeting now behind this appointment's link, if any. */
  zoomMeetingId?: string | null;
};

/**
 * Bring the calendar along when appointment `from` is replaced by `to`
 * (a reschedule: `to` is already reserved locally, `from` is about to be
 * cancelled). Tries an in-place move first; if the provider can't move or the
 * move fails, makes a new event and deletes the old one. Writes the resulting
 * event id onto `to`, and clears it from `from` when the event moved — so
 * cancelling `from` afterwards can never delete the moved event.
 *
 * The caller must NOT delete `from`'s calendar event itself: this function
 * has already moved or deleted it.
 */
export async function moveAppointmentEvent(
  client: Conn & { timezone: string },
  from: Pick<Appointment, "id" | "externalBookingId" | "meetingUrl"> & Partial<Pick<Appointment, "zoomMeetingId">>,
  to: Pick<Appointment, "id" | "startAt" | "endAt" | "customerName" | "customerPhone">,
  opts: { virtual?: boolean; service?: ServiceInfo | null; provider?: BookingProvider | null } = {},
): Promise<MoveResult> {
  const provider = resolveProvider(client, opts.provider);
  if (!provider) return { mode: "none", externalBookingId: null, meetingUrl: null };
  const endMs = to.endAt ? to.endAt.getTime() : to.startAt.getTime() + 30 * 60_000;
  const durationMin = Math.max(5, Math.round((endMs - to.startAt.getTime()) / 60_000));

  if (from.externalBookingId && provider.moveBooking) {
    try {
      await provider.moveBooking(from.externalBookingId, {
        startAt: to.startAt.toISOString(),
        durationMin,
        timezone: client.timezone,
      });
      // A Zoom meeting follows the appointment to its new time.
      const zoomId = from.zoomMeetingId ?? null;
      if (zoomId) await moveZoomMeeting({ ...client, name: client.name ?? "" }, zoomId, { startAt: to.startAt, durationMin });
      await setEventOnRow(client.id, to.id, from.externalBookingId, from.meetingUrl ?? null, zoomId ?? undefined);
      await setEventOnRow(client.id, from.id, null, undefined, zoomId ? null : undefined);
      logger.info("calendar.events.moved", { clientId: client.id, from: from.id, to: to.id });
      return {
        mode: "moved",
        externalBookingId: from.externalBookingId,
        meetingUrl: from.meetingUrl ?? null,
        zoomMeetingId: zoomId,
      };
    } catch (err) {
      logger.error("calendar.events.move_failed", {
        clientId: client.id,
        appointmentId: from.id,
        error: errMsg(err),
        detail: "Falling back to a new event for the new time and deleting the old one.",
      });
    }
  }

  let result: MoveResult = { mode: "failed", externalBookingId: null, meetingUrl: null };
  const mc = { ...client, name: client.name ?? "" };
  let newZoomId: string | null = null;
  try {
    const plan = opts.service
      ? await planMeeting({ client: mc, service: opts.service, provider, startAt: to.startAt, durationMin })
      : null;
    newZoomId = plan?.zoomMeetingId ?? null;
    let r: Awaited<ReturnType<BookingProvider["createBooking"]>>;
    try {
      r = await provider.createBooking({
        startAt: to.startAt.toISOString(),
        durationMin,
        customerName: to.customerName ?? "",
        customerPhone: to.customerPhone ?? "",
        timezone: client.timezone,
        ...(plan ? plan.fields : { virtual: Boolean(opts.virtual) }),
      });
    } catch (err) {
      await discardZoomMeeting(mc, newZoomId);
      throw err;
    }
    await setEventOnRow(client.id, to.id, r.externalBookingId, r.meetingUrl ?? null, newZoomId ?? undefined);
    result = {
      mode: "recreated",
      externalBookingId: r.externalBookingId,
      meetingUrl: r.meetingUrl ?? null,
      zoomMeetingId: newZoomId,
    };
  } catch (err) {
    logger.error("calendar.events.reschedule_create_failed", {
      clientId: client.id,
      appointmentId: to.id,
      error: errMsg(err),
      detail: "The new time is booked locally but isn't on the owner's calendar.",
    });
  }

  // The old appointment's Zoom meeting is replaced by the new one (or, if the
  // new event failed, it's still the one the customer has — leave it).
  if (newZoomId && from.zoomMeetingId) await discardZoomMeeting(mc, from.zoomMeetingId);
  if (from.externalBookingId) {
    try {
      await provider.cancelBooking(from.externalBookingId, "Rescheduled via FrontDesk AI");
      await setEventOnRow(client.id, from.id, null, undefined);
    } catch (err) {
      logger.error("calendar.events.reschedule_delete_old_failed", {
        clientId: client.id,
        appointmentId: from.id,
        externalBookingId: from.externalBookingId,
        error: errMsg(err),
        detail: "The old time is still on the owner's calendar — needs manual removal.",
      });
    }
  }
  return result;
}

/* ------------------------- taking an event back off ------------------------ */

export type RemoveEventResult =
  /** The event is gone (deleted now, or already gone: 404 / 410). */
  | "removed"
  /** This appointment never had a calendar event. */
  | "none"
  /** We could not delete it; the event is still on the calendar, blocking the slot. */
  | "failed";

/** A provider's "no such event" — the outcome a cancel wants anyway. */
function alreadyGone(err: unknown): boolean {
  return /\b(404|410)\b/.test(errMsg(err));
}

/**
 * Delete the calendar event behind an appointment that is being cancelled.
 *
 * A cancelled appointment whose event is left on Google / Outlook still shows
 * as busy there, and availability reads the calendar — so that slot is never
 * offered again. Every cancel path (the AI's cancel tool, the portal button,
 * a text-back reschedule) goes through here so they all behave the same:
 *
 *  - one bounded attempt (the provider calls carry a timeout; a caller may be
 *    on the line);
 *  - a missing event (404 / 410) counts as removed, never as a failure;
 *  - on success the stored event id is cleared, so nothing retries it;
 *  - on failure the id is KEPT and "failed" is returned, so the caller can
 *    retry in the background and the nightly sweep (below) can finish the job.
 *
 * Never throws: the local cancel stands whatever the calendar does.
 */
export async function removeAppointmentEvent(
  client: Conn & { timezone: string },
  appt: Pick<Appointment, "id" | "externalBookingId"> & Partial<Pick<Appointment, "zoomMeetingId">>,
  reason: string,
  opts: { provider?: BookingProvider | null } = {},
): Promise<RemoveEventResult> {
  if (!appt.externalBookingId) return "none";
  const provider = resolveProvider(client, opts.provider);
  if (!provider) {
    logger.warn("calendar.events.cancel_no_provider", {
      clientId: client.id,
      appointmentId: appt.id,
      detail: "The calendar isn't connected (or can't be read), so the event could not be deleted.",
    });
    return "failed";
  }
  try {
    await provider.cancelBooking(appt.externalBookingId, reason);
  } catch (err) {
    if (!alreadyGone(err)) {
      logger.error("calendar.events.cancel_failed", {
        clientId: client.id,
        appointmentId: appt.id,
        externalBookingId: appt.externalBookingId,
        error: errMsg(err),
        detail: "The event is still on the owner's calendar — it will be retried.",
      });
      return "failed";
    }
    logger.info("calendar.events.cancel_already_gone", { clientId: client.id, appointmentId: appt.id });
  }
  // The Zoom meeting made for this appointment goes too (best-effort).
  if (appt.zoomMeetingId) {
    await discardZoomMeeting({ ...client, name: client.name ?? "" }, appt.zoomMeetingId).catch(() => undefined);
  }
  await setEventOnRow(client.id, appt.id, null, undefined);
  return "removed";
}

/**
 * Finish the deletions that failed at cancel time. Looks at appointments
 * cancelled in the last two weeks that still carry an event id and are not yet
 * long past, and tries each once more. Run from a daily cron; bounded.
 */
export async function sweepCancelledAppointmentEvents(
  now: Date = new Date(),
  limit = 100,
): Promise<{ checked: number; removed: number; failed: number }> {
  const rows = await db
    .select()
    .from(appointments)
    .where(
      and(
        eq(appointments.status, "cancelled"),
        isNotNull(appointments.externalBookingId),
        gte(appointments.startAt, new Date(now.getTime() - 24 * 3_600_000)),
        gte(appointments.updatedAt, new Date(now.getTime() - 14 * 86_400_000)),
        sql`${appointments.deletedAt} is null`,
      ),
    )
    .limit(limit);
  const clientCache = new Map<string, Awaited<ReturnType<typeof getClientByIdUnsafe>>>();
  let removed = 0;
  let failed = 0;
  for (const appt of rows) {
    let client = clientCache.get(appt.clientId);
    if (client === undefined) {
      client = await getClientByIdUnsafe(appt.clientId);
      clientCache.set(appt.clientId, client);
    }
    if (!client) continue;
    const r = await removeAppointmentEvent(client, appt, "Cancelled via FrontDesk AI");
    if (r === "removed") removed++;
    else if (r === "failed") failed++;
  }
  return { checked: rows.length, removed, failed };
}
