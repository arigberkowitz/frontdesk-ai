/**
 * The end-of-day owner text recap — the pure half. No DB, no env, no model.
 *
 *   "Today at Acme Plumbing: 6 calls, 2 booked ($240), 1 needs a call back.
 *    Tap to call: Sam (415) 555-0100 — leak under the sink
 *    https://frontdeskai.company/portal/leads"
 *
 * Owners read texts; they don't read dashboards. Every number comes from our
 * own call, appointment and lead rows — nothing is estimated except the dollar
 * figure, and that is only ever the SUM of prices the owner set on services
 * (a "starts at" price is a floor, not a charge, so it isn't counted). When
 * some bookings have no price the figure carries a "+" instead of inventing one.
 *
 * Opt-in like the morning briefing and the morning "didn't book" text.
 * 5–8pm in the business's own timezone, once per local day, never on a day
 * with nothing to report.
 */
import { formatCurrencyCents, formatPhone } from "./format";
import { briefingWindow, type BriefingWindow } from "./daily-briefing";
import { shortWanted } from "./morning-unbooked";

/** Notification payload.kind used for the per-day claim (no migration needed). */
export const DAY_RECAP_KIND = "day_recap_text";

/** Local hours the recap may go out. Wider than one cron slot on purpose. */
export const DAY_RECAP_START_HOUR = 17;
export const DAY_RECAP_END_HOUR = 20;

/** Names listed in the text; the rest are a count plus the link. */
export const MAX_RECAP_CALLBACKS = 2;

export function dayRecapEnabled(client: { setupFlags?: { dayRecapText?: boolean } | null }): boolean {
  return client.setupFlags?.dayRecapText === true;
}

function localHour(at: Date, timeZone: string): number {
  const p = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).formatToParts(at);
  return Number(p.find((x) => x.type === "hour")?.value ?? 0) % 24;
}

/** Is it recap time for this business right now? Unknown zone → never. */
export function dayRecapDue(now: Date, timeZone: string): boolean {
  let hour: number;
  try {
    hour = localHour(now, timeZone);
  } catch {
    return false;
  }
  return hour >= DAY_RECAP_START_HOUR && hour < DAY_RECAP_END_HOUR;
}

/** "Today" = the business's own calendar day, start of day to start of the next. */
export function dayRecapWindow(now: Date, timeZone: string): BriefingWindow {
  return briefingWindow(now, timeZone);
}

export interface RecapCallback {
  leadId: string;
  name: string | null;
  phone: string | null;
  reason: string | null;
  urgent: boolean;
  createdAt: Date;
}

export interface DayRecapFacts {
  calls: number;
  booked: number;
  /** Sum of real (non-"starts at") service prices for today's bookings, in cents. Null = none priced. */
  bookedValueCents: number | null;
  /** Today's bookings with no usable price (the figure is a floor when > 0). */
  unpricedBookings: number;
  /** Every open message needing a call back, best first (urgent, then newest). */
  callbackCount: number;
  callbacks: RecapCallback[];
}

/** Open messages ranked for "who first": urgent, then most recent. */
export function rankCallbacks<T extends Pick<RecapCallback, "urgent" | "createdAt">>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    if (a.urgent !== b.urgent) return a.urgent ? -1 : 1;
    return b.createdAt.getTime() - a.createdAt.getTime();
  });
}

/** Whether there's anything worth a text. A day with no calls, bookings or callbacks sends nothing. */
export function hasRecapNews(f: DayRecapFacts): boolean {
  return f.calls > 0 || f.booked > 0 || f.callbackCount > 0;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "($240)", "($240+)", or "" when nothing booked has a price. */
export function bookedValueLabel(f: Pick<DayRecapFacts, "bookedValueCents" | "unpricedBookings">): string {
  if (f.bookedValueCents == null || f.bookedValueCents <= 0) return "";
  const amount = formatCurrencyCents(f.bookedValueCents);
  return ` (${amount}${f.unpricedBookings > 0 ? "+" : ""})`;
}

function callbackLine(c: RecapCallback): string {
  const who = c.name?.trim() || "Caller";
  const phone = c.phone ? ` ${formatPhone(c.phone)}` : "";
  const why = shortWanted(c.reason, 50);
  return `${who}${phone}${why ? ` — ${why}` : ""}`;
}

/** The text, or null on a day with nothing to report. */
export function renderDayRecapText(input: {
  businessName: string;
  facts: DayRecapFacts;
  baseUrl: string;
}): string | null {
  const f = input.facts;
  if (!hasRecapNews(f)) return null;
  const base = input.baseUrl.replace(/\/$/, "");
  const parts = [
    plural(f.calls, "call", "calls"),
    `${f.booked} booked${bookedValueLabel(f)}`,
    f.callbackCount > 0
      ? `${f.callbackCount} ${f.callbackCount === 1 ? "needs" : "need"} a call back`
      : "no call-backs waiting",
  ];
  const lines = [`Today at ${input.businessName}: ${parts.join(", ")}.`];
  const listed = f.callbacks.slice(0, MAX_RECAP_CALLBACKS);
  if (listed.length) {
    lines.push(`Tap to call: ${listed.map(callbackLine).join("; ")}`);
    if (f.callbackCount > listed.length) lines.push(`+${f.callbackCount - listed.length} more`);
  }
  lines.push(`${base}/portal/${f.callbackCount > 0 ? "leads" : "calls"}`);
  return lines.join("\n");
}
