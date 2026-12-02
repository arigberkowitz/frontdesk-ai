import "server-only";
import { timedFetch } from "./timed-fetch";
import { env, integrations } from "./env";
import { wallClockToInstant } from "./hours-util";
import { CalendarAuthRevokedError, tokenBodyIsRevoked } from "./calendar-auth";
import {
  blockWindowsForDay,
  type AvailabilityBlockLite,
  type BusinessHourLite,
} from "./booking-window";
import { clearSlots, spreadSlots, withBuffer, type BusySpan } from "./slot-picker";

/**
 * Google Calendar integration (§EPIC D): OAuth connect + free/busy availability
 * + event create/cancel, so each business's bookings land in its OWN calendar.
 * All calls are raw REST (no SDK). Tokens: we store only the refresh token
 * (encrypted) and exchange it for a short-lived access token per request.
 */

// Must point at the public app URL in production (baked into the OAuth round-trip).
export const GOOGLE_REDIRECT_URI = `${env.APP_URL.replace(/\/$/, "")}/api/calendar/google/callback`;
/**
 * Ask for exactly what the product does, and nothing more.
 *
 * This used to request `auth/calendar` — the full-access scope, which Google
 * describes to the business owner as "See, edit, share, and permanently
 * delete all the calendars you can access." That is a frightening sentence to
 * read at the exact moment someone is deciding whether to trust a stranger's
 * software with their day, and it was never true of what we do.
 *
 * The calls this app actually makes are freeBusy.query, events.insert,
 * events.patch (reschedules) and events.delete. Those need:
 *   calendar.freebusy — "View your availability in your calendar"
 *   calendar.events   — "View and edit events on your calendars"
 *
 * Existing connections keep working: a token granted the broader scope still
 * satisfies these. Only new consents get the narrower ask.
 *
 * Deliberately NOT here: calendarList.list. Listing the owner's calendars
 * needs calendar.calendarlist.readonly (or broader), which would reopen
 * Google's verification review. The "also count these calendars as busy"
 * picker therefore takes calendar IDs typed by the owner and checks them
 * with freeBusy, which needs nothing beyond calendar.freebusy.
 */
const SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy",
].join(" ");

export function googleConfigured(): boolean {
  return integrations.google();
}

/** Build the consent-screen URL. `state` carries the client id through the round-trip. */
export function googleAuthUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: GOOGLE_REDIRECT_URI,
    response_type: "code",
    scope: SCOPES,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

function emailFromIdToken(idToken: string | undefined): string | null {
  if (!idToken) return null;
  try {
    const [, payload] = idToken.split(".");
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { email?: string };
    return json.email ?? null;
  } catch {
    return null;
  }
}

/** Exchange an auth code for tokens. Returns the long-lived refresh token + connected email. */
export async function exchangeCodeForTokens(
  code: string,
): Promise<{ refreshToken: string | null; accessToken: string; email: string | null }> {
  const res = await timedFetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: GOOGLE_REDIRECT_URI,
      grant_type: "authorization_code",
    }),
  });
  if (!res.ok) throw new Error(`Google token exchange failed: ${res.status} ${await res.text()}`);
  const data = (await res.json()) as {
    access_token: string;
    refresh_token?: string;
    id_token?: string;
  };
  return {
    refreshToken: data.refresh_token ?? null,
    accessToken: data.access_token,
    email: emailFromIdToken(data.id_token),
  };
}

/** Exchange a stored refresh token for a fresh access token. */
export async function getAccessToken(refreshToken: string): Promise<string> {
  const res = await timedFetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    if (tokenBodyIsRevoked(body)) throw new CalendarAuthRevokedError("google", res.status, "invalid_grant");
    throw new Error(`Google token refresh failed: ${res.status}`);
  }
  const data = (await res.json()) as { access_token: string };
  return data.access_token;
}

/**
 * Revoke a refresh token at Google (disconnect). Best-effort by design: the
 * token is deleted from our database regardless, and a failed revoke only
 * means the grant lingers in the owner's Google account until they remove it
 * (myaccount.google.com → Security → Third-party access). Never throws.
 */
export async function revokeGoogleToken(refreshToken: string): Promise<boolean> {
  try {
    const res = await timedFetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refreshToken }),
    });
    // 400 = already revoked/expired — the outcome we wanted anyway.
    return res.ok || res.status === 400;
  } catch {
    return false;
  }
}

export async function freeBusy(
  accessToken: string,
  calendarId: string,
  timeMin: string,
  timeMax: string,
): Promise<Array<{ start: string; end: string }>> {
  return freeBusyMany(accessToken, [calendarId], timeMin, timeMax);
}

/** Per-calendar outcome of a freeBusy query: busy periods, or Google's error reason. */
export type FreeBusyByCalendar = Record<
  string,
  { busy: Array<{ start: string; end: string }>; error: string | null }
>;

/**
 * One freeBusy call for several calendars. Google answers per calendar, and a
 * calendar the account can't see comes back with `errors` (e.g. "notFound")
 * instead of failing the whole request. Uses only the calendar.freebusy scope.
 */
export async function freeBusyRaw(
  accessToken: string,
  calendarIds: string[],
  timeMin: string,
  timeMax: string,
): Promise<FreeBusyByCalendar> {
  const ids = [...new Set(calendarIds.filter(Boolean))];
  const res = await timedFetch("https://www.googleapis.com/calendar/v3/freeBusy", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ timeMin, timeMax, items: ids.map((id) => ({ id })) }),
  });
  if (!res.ok) throw new Error(`Google freeBusy failed: ${res.status}`);
  const data = (await res.json()) as {
    calendars?: Record<
      string,
      { busy?: Array<{ start: string; end: string }>; errors?: Array<{ reason?: string }> }
    >;
  };
  const out: FreeBusyByCalendar = {};
  for (const id of ids) {
    const entry = data.calendars?.[id];
    const error = entry?.errors?.length ? (entry.errors[0]?.reason ?? "error") : entry ? null : "missing";
    out[id] = { busy: entry?.busy ?? [], error };
  }
  return out;
}

/**
 * Busy periods across the booking calendar plus any extra calendars the owner
 * marked as "counts as busy". The FIRST id is the calendar we book into: if
 * Google can't read it, that's a real failure and we throw (the booking path
 * already treats an unreadable calendar as "not available"). An extra
 * calendar that errors (unshared, deleted) is skipped with a warning — a
 * stale side calendar must never stop the business taking bookings.
 */
export async function freeBusyMany(
  accessToken: string,
  calendarIds: string[],
  timeMin: string,
  timeMax: string,
  onSkipped?: (calendarId: string, reason: string) => void,
): Promise<Array<{ start: string; end: string }>> {
  const [main] = calendarIds;
  const byCal = await freeBusyRaw(accessToken, calendarIds, timeMin, timeMax);
  const busy: Array<{ start: string; end: string }> = [];
  for (const [id, r] of Object.entries(byCal)) {
    if (r.error) {
      if (id === main) throw new Error(`Google freeBusy failed for the booking calendar: ${r.error}`);
      onSkipped?.(id, r.error);
      continue;
    }
    busy.push(...r.busy);
  }
  return busy;
}

/**
 * The individual events on one calendar between two instants (not Google's
 * merged free/busy blocks), skipping cancelled and "free" ones. Staff mode needs
 * this: freeBusy folds three overlapping appointments into one solid block, so
 * it cannot tell "one of three people is busy" from "everyone is busy".
 * Uses the calendar.events scope the connection already holds.
 */
export async function listEventSpans(
  accessToken: string,
  calendarId: string,
  timeMin: string,
  timeMax: string,
): Promise<Array<BusySpan & { allDay: boolean }>> {
  const out: Array<BusySpan & { allDay: boolean }> = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({
      timeMin,
      timeMax,
      singleEvents: "true",
      maxResults: "250",
      fields: "nextPageToken,items(status,transparency,start,end)",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const res = await timedFetch(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!res.ok) throw new Error(`Google events list failed: ${res.status}`);
    const data = (await res.json()) as {
      nextPageToken?: string;
      items?: Array<{
        status?: string;
        transparency?: string;
        start?: { dateTime?: string; date?: string };
        end?: { dateTime?: string; date?: string };
      }>;
    };
    for (const ev of data.items ?? []) {
      if (ev.status === "cancelled" || ev.transparency === "transparent") continue;
      const start = ev.start?.dateTime ?? ev.start?.date;
      const end = ev.end?.dateTime ?? ev.end?.date;
      if (!start || !end) continue;
      out.push({ start: new Date(start).toISOString(), end: new Date(end).toISOString(), allDay: !ev.start?.dateTime });
    }
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

export type GoogleEventInput = {
  summary: string;
  description?: string;
  start: string;
  end: string;
  timeZone: string;
  /** Attach a Google Meet link (video services on the calendar's own link). */
  withMeet?: boolean;
  /** Shown as the event location (a Zoom join link, or "Phone call"). */
  location?: string;
  /**
   * Put this person on the event as a guest and let Google email them the
   * invite (which carries the Meet / Zoom link and puts it on their
   * calendar). Needs only the calendar.events scope already granted.
   */
  attendee?: { email: string; name?: string };
};

/**
 * Create the event. When a Meet link was asked for and Google refuses the
 * conference part (a Workspace admin turned Meet off, say), book the
 * appointment anyway without it — `meetingUrl` comes back null and the caller
 * alerts the owner. A refusal of the event itself still throws.
 */
export async function insertEvent(
  accessToken: string,
  calendarId: string,
  event: GoogleEventInput,
): Promise<{ id: string; meetingUrl: string | null }> {
  if (!event.withMeet) return insertEventOnce(accessToken, calendarId, event);
  try {
    return await insertEventOnce(accessToken, calendarId, event);
  } catch (err) {
    if (!/insert failed: 400/.test(err instanceof Error ? err.message : "")) throw err;
    return insertEventOnce(accessToken, calendarId, { ...event, withMeet: false });
  }
}

async function insertEventOnce(
  accessToken: string,
  calendarId: string,
  event: GoogleEventInput,
): Promise<{ id: string; meetingUrl: string | null }> {
  const params = new URLSearchParams();
  if (event.withMeet) params.set("conferenceDataVersion", "1");
  if (event.attendee) params.set("sendUpdates", "all");
  const qs = params.size ? `?${params.toString()}` : "";
  const base = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
  const res = await timedFetch(`${base}${qs}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      summary: event.summary,
      description: event.description,
      ...(event.location ? { location: event.location } : {}),
      start: { dateTime: event.start, timeZone: event.timeZone },
      end: { dateTime: event.end, timeZone: event.timeZone },
      ...(event.attendee
        ? { attendees: [{ email: event.attendee.email, ...(event.attendee.name ? { displayName: event.attendee.name } : {}) }] }
        : {}),
      ...(event.withMeet
        ? {
            conferenceData: {
              createRequest: {
                requestId: crypto.randomUUID(),
                conferenceSolutionKey: { type: "hangoutsMeet" },
              },
            },
          }
        : {}),
    }),
  });
  if (!res.ok) throw new Error(`Google event insert failed: ${res.status} ${await res.text()}`);
  const data = (await res.json()) as GoogleEventResponse;
  let url = meetUrlOf(data);
  // Meet creation can come back "pending" for a moment. Ask once more before
  // reporting that no link was made.
  if (event.withMeet && !url && data.conferenceData?.createRequest?.status?.statusCode === "pending") {
    await new Promise((r) => setTimeout(r, 800));
    const again = await timedFetch(`${base}/${encodeURIComponent(data.id)}?conferenceDataVersion=1`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (again.ok) url = meetUrlOf((await again.json()) as GoogleEventResponse);
  }
  return { id: data.id, meetingUrl: url };
}

interface GoogleEventResponse {
  id: string;
  hangoutLink?: string;
  conferenceData?: {
    entryPoints?: Array<{ entryPointType?: string; uri?: string }>;
    createRequest?: { status?: { statusCode?: string } };
  };
}

function meetUrlOf(d: GoogleEventResponse): string | null {
  return (
    d.hangoutLink ??
    d.conferenceData?.entryPoints?.find((e) => e.entryPointType === "video")?.uri ??
    null
  );
}

/**
 * Move an existing event to a new time (events.patch). Keeps the event id,
 * its Meet link, and anything the owner added to it. calendar.events scope.
 */
export async function patchEventTime(
  accessToken: string,
  calendarId: string,
  eventId: string,
  time: { start: string; end: string; timeZone: string },
): Promise<void> {
  const res = await timedFetch(
    // sendUpdates=all: a guest on the event (a customer given an invite for a
    // video appointment) is told about the new time. No guests, no emails.
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}?sendUpdates=all`,
    {
      method: "PATCH",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        start: { dateTime: time.start, timeZone: time.timeZone },
        end: { dateTime: time.end, timeZone: time.timeZone },
      }),
    },
  );
  if (!res.ok) throw new Error(`Google event patch failed: ${res.status}`);
}

export async function deleteEvent(
  accessToken: string,
  calendarId: string,
  eventId: string,
): Promise<void> {
  const res = await timedFetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
    { method: "DELETE", headers: { Authorization: `Bearer ${accessToken}` } },
  );
  if (!res.ok && res.status !== 404 && res.status !== 410) {
    throw new Error(`Google event delete failed: ${res.status}`);
  }
}

/* --------------------------- timezone-aware slots ------------------------- */

/**
 * A Date for local Y/M/D H:M in `timeZone`.
 *
 * Shares one implementation with the agent's datetime parsing — this used to be
 * a second copy of the same single-pass offset lookup, and so had the same
 * DST bug in a second place. Slot generation and booking must agree about what
 * "9 AM" means or the calendar disagrees with the confirmation.
 */
export function zonedTime(timeZone: string, y: number, m0: number, d: number, h: number, min: number): Date {
  return wallClockToInstant(timeZone, y, m0, d, h, min);
}

/** Why availability came back empty — so the agent can say something true. */
export type NoSlotsReason =
  | "no_hours" // nobody ever set opening hours
  | "all_booked" // hours exist, every slot is taken or blocked
  | "none"; // slots were found

export interface AvailabilityResult {
  slots: Array<{ startAt: string; endAt: string }>;
  reason: NoSlotsReason;
}

// Business hours, blocks, and the day-window arithmetic live in booking-window
// so the slot grid and the booking check can't drift apart.
export type { AvailabilityBlockLite, BusinessHourLite };

/**
 * Open slots = the business-hours grid (in the client's tz) minus busy periods,
 * future-only. A simple, calendar-respecting availability for Google.
 */
export function computeFreeSlots(opts: {
  busy: Array<{ start: string; end: string }>;
  businessHours: BusinessHourLite[];
  /** Lunch breaks, closures, staff leave — subtracted like calendar busy. */
  blocks?: AvailabilityBlockLite[];
  durationMin: number;
  rangeStart: string;
  rangeEnd: string;
  timezone: string;
  nowMs: number;
  limit?: number;
  /**
   * More obstacles from outside the calendar — chiefly FrontDesk's own
   * appointments, which the calendar doesn't always show (manual, imported,
   * or an event that failed to sync).
   */
  extraBusy?: BusySpan[];
  /** Minutes kept free before and after anything busy. Default 0. */
  bufferMin?: number;
  /** A slot must start at least this many minutes from now. Default 0. */
  minLeadMin?: number;
}): Array<{ startAt: string; endAt: string }> {
  return computeAvailability(opts).slots;
}

/**
 * Same grid as `computeFreeSlots`, but it also reports WHY it came back empty.
 *
 * That distinction is the whole point: an empty list can mean "genuinely booked
 * solid" or "this business never set opening hours". Collapsing both into `[]`
 * is what let the agent tell callers a wide-open week was fully booked.
 */
export function computeAvailability(opts: {
  busy: Array<{ start: string; end: string }>;
  businessHours: BusinessHourLite[];
  blocks?: AvailabilityBlockLite[];
  durationMin: number;
  rangeStart: string;
  rangeEnd: string;
  timezone: string;
  nowMs: number;
  limit?: number;
  /**
   * More obstacles from outside the calendar — chiefly FrontDesk's own
   * appointments, which the calendar doesn't always show (manual, imported,
   * or an event that failed to sync).
   */
  extraBusy?: BusySpan[];
  /** Minutes kept free before and after anything busy. Default 0. */
  bufferMin?: number;
  /** A slot must start at least this many minutes from now. Default 0. */
  minLeadMin?: number;
}): AvailabilityResult {
  const { timezone: tz, durationMin, nowMs } = opts;
  const limit = opts.limit ?? 8;
  const blocks = opts.blocks ?? [];
  const byDay = new Map(opts.businessHours.map((h) => [h.dayOfWeek, h]));
  const busy = withBuffer([...opts.busy, ...(opts.extraBusy ?? [])], opts.bufferMin ?? 0);
  const rangeEndMs = Date.parse(opts.rangeEnd);
  const slotMs = durationMin * 60_000;
  const out: Array<{ startAt: string; endAt: string }> = [];

  // Did any day in the window actually have opening hours? Distinguishes
  // "closed solid" from "never configured".
  let sawOpenDay = false;

  const startDate = new Date(opts.rangeStart);
  // Collect every open time across the window first; WHICH of them to offer is
  // decided at the end (spreadSlots), not by whichever come first.
  for (let i = 0; i < 14; i++) {
    const day = new Date(startDate.getTime() + i * 86_400_000);
    const ymd: Record<string, string> = {};
    for (const part of new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
    }).formatToParts(day))
      if (part.type !== "literal") ymd[part.type] = part.value;
    const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(ymd.weekday);
    const bh = byDay.get(dow);
    if (!bh || bh.isClosed || !bh.openTime || !bh.closeTime) continue;
    sawOpenDay = true;

    const [oh, om] = bh.openTime.split(":").map(Number);
    const [ch, cm] = bh.closeTime.split(":").map(Number);
    const y = Number(ymd.year);
    const mo = Number(ymd.month) - 1;
    const dd = Number(ymd.day);
    const open = zonedTime(tz, y, mo, dd, oh, om).getTime();
    const close = zonedTime(tz, y, mo, dd, ch, cm).getTime();

    // Calendar busy plus this day's blocks are the same kind of obstacle.
    const dayBlocks = blockWindowsForDay(blocks, tz, y, mo, dd, dow);
    const blocked = (s: number, e: number) =>
      busy.some(([bs, be]) => s < be && e > bs) ||
      dayBlocks.some(([bs, be]) => s < be && e > bs);

    for (let t = open; t + slotMs <= close; t += slotMs) {
      if (t > nowMs && t < rangeEndMs && !blocked(t, t + slotMs)) {
        out.push({ startAt: new Date(t).toISOString(), endAt: new Date(t + slotMs).toISOString() });
      }
    }
  }

  // Too-soon times are dropped here (busy was already widened by the buffer
  // and is checked above), so "no open times" still reads as all_booked.
  const offerable = clearSlots(out, { nowMs, minLeadMin: opts.minLeadMin ?? 0, busy: [] });
  const reason: NoSlotsReason = offerable.length > 0 ? "none" : sawOpenDay ? "all_booked" : "no_hours";
  return { slots: spreadSlots(offerable, tz, limit), reason };
}
