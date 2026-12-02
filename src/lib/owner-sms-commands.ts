/**
 * Plain-English commands an owner can TEXT to change what the AI says.
 *
 *   "Closed tomorrow"            → whole day blocked + AI told
 *   "Closed Dec 24-26"           → date range
 *   "Open until 4 today"         → rest of today blocked after 4:00 PM
 *   "We're out of the 2-hour package" → AI told it's unavailable
 *   "We have the 2-hour package again" → clears that note
 *   "Undo" / "Back to normal" / "Status" / "Commands"
 *
 * This is the deterministic parser: no network, no model, fully testable. The
 * optional model helper (agents/owner-text.ts) only runs when this returns null
 * and its output is validated through `commandFromModel` below, so a model can
 * never do anything this module couldn't express.
 *
 * Pure and client-safe. Dates are YYYY-MM-DD in the BUSINESS's time zone.
 */
import { localDayParts } from "@/lib/booking-window";

export type OwnerCommand =
  | { kind: "closed"; startDate: string; endDate: string }
  | { kind: "early_close"; date: string; time: string }
  | { kind: "note"; item: string | null; text: string }
  | { kind: "restock"; item: string }
  | { kind: "undo" }
  | { kind: "clear" }
  | { kind: "status" }
  | { kind: "commands" };

export const MAX_ITEM_LEN = 100;
export const MAX_NOTE_LEN = 240;
/** A closure further out than this is almost certainly a typo. */
export const MAX_DAYS_AHEAD = 366;

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const WEEKDAY_ABBR: Record<string, number> = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, weds: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};
const MONTHS: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3, may: 4, jun: 5, june: 5,
  jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10,
  november: 10, dec: 11, december: 11,
};
const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
  "November", "December",
];

interface Ymd {
  y: number;
  mo: number; // 0-based
  dd: number;
}

const pad = (n: number) => String(n).padStart(2, "0");
export const ymdKey = (d: Ymd) => `${d.y}-${pad(d.mo + 1)}-${pad(d.dd)}`;

export function parseYmd(key: string): Ymd | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const dd = Number(m[3]);
  const t = new Date(Date.UTC(y, mo, dd));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo || t.getUTCDate() !== dd) return null;
  return { y, mo, dd };
}

function addDays(d: Ymd, n: number): Ymd {
  const t = new Date(Date.UTC(d.y, d.mo, d.dd + n));
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth(), dd: t.getUTCDate() };
}
const dayNumber = (d: Ymd) => Math.round(Date.UTC(d.y, d.mo, d.dd) / 86_400_000);
const dowOf = (d: Ymd) => new Date(Date.UTC(d.y, d.mo, d.dd)).getUTCDay();

/** "Thu, Dec 3" — the business-local date, for confirmations and the AI's notice. */
export function prettyDay(key: string): string {
  const d = parseYmd(key);
  if (!d) return key;
  return `${WEEKDAYS[dowOf(d)].slice(0, 3).replace(/^./, (c) => c.toUpperCase())}, ${MONTH_NAMES[d.mo].slice(0, 3)} ${d.dd}`;
}

/** "4:00 PM" from "16:00". */
export function prettyTime(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  const ap = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${pad(m)} ${ap}`;
}

function today(now: Date, tz: string): Ymd {
  const p = localDayParts(now.getTime(), tz);
  return { y: p.y, mo: p.mo, dd: p.dd };
}

/** First day-expression at the start of `s`: returns the date and what's left. */
function takeDay(s: string, now: Date, tz: string): { date: Ymd; rest: string } | null {
  const t0 = today(now, tz);
  let m: RegExpExecArray | null;
  const str = s.trim();

  if ((m = /^(?:for\s+)?(?:the rest of\s+)?(today|tonight)\b/.exec(str))) {
    return { date: t0, rest: str.slice(m[0].length) };
  }
  if ((m = /^(?:for\s+)?(tomorrow)\b/.exec(str))) {
    return { date: addDays(t0, 1), rest: str.slice(m[0].length) };
  }
  if ((m = /^(?:on\s+|this\s+|for\s+)?(next\s+)?(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:s|nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b/.exec(str))) {
    const want = WEEKDAY_ABBR[m[2]];
    if (want == null) return null;
    const cur = dowOf(t0);
    let delta = (want - cur + 7) % 7; // today counts for a bare weekday
    if (m[1]) {
      delta = delta === 0 ? 7 : delta;
      if (cur + delta < 7) delta += 7; // "next friday" is never later THIS week
    }
    return { date: addDays(t0, delta), rest: str.slice(m[0].length) };
  }
  // "dec 24", "december 24th"
  if ((m = /^(?:on\s+|for\s+)?([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/.exec(str)) && MONTHS[m[1]] != null) {
    return fixYear(MONTHS[m[1]], Number(m[2]), t0, str.slice(m[0].length));
  }
  // "12/24"
  if ((m = /^(?:on\s+|for\s+)?(\d{1,2})\/(\d{1,2})\b/.exec(str))) {
    return fixYear(Number(m[1]) - 1, Number(m[2]), t0, str.slice(m[0].length));
  }
  return null;
}

function fixYear(mo: number, dd: number, t0: Ymd, rest: string): { date: Ymd; rest: string } | null {
  if (mo < 0 || mo > 11 || dd < 1 || dd > 31) return null;
  let date: Ymd = { y: t0.y, mo, dd };
  if (!parseYmd(ymdKey(date))) return null;
  // A date already behind us means next year's.
  if (dayNumber(date) < dayNumber(t0)) {
    date = { y: t0.y + 1, mo, dd };
    if (!parseYmd(ymdKey(date))) return null;
  }
  return { date, rest };
}

/** "4", "4pm", "4:30 pm", "noon" → "16:00". A bare closing hour is read as PM. */
export function parseClockTime(raw: string, assume: "pm_closing" | "literal" = "pm_closing"): string | null {
  const s = raw.trim().toLowerCase();
  if (s === "noon") return "12:00";
  const m = /^(\d{1,2})(?::(\d{2}))?\s*([ap])?\.?m?\.?$/.exec(s);
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  if (min > 59) return null;
  if (m[3] === "p") {
    if (h < 1 || h > 12) return null;
    if (h !== 12) h += 12;
  } else if (m[3] === "a") {
    if (h < 1 || h > 12) return null;
    if (h === 12) h = 0;
  } else if (h >= 1 && h <= 11 && assume === "pm_closing") {
    h += 12;
  }
  if (h > 23) return null;
  return `${pad(h)}:${pad(min)}`;
}

function cleanItem(raw: string): string {
  return raw
    .replace(/\b(right now|for now|today|this week|at the moment|currently|until further notice)\b/g, " ")
    .replace(/^(the|our|any|all of our)\s+/, "")
    .replace(/[^\p{L}\p{N}\s'&\-\/.]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ITEM_LEN);
}

function normalizeBody(body: string): string {
  return body
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[!?]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.,;:]+$/g, "")
    .trim();
}

/** Normalize an item name so "2 hour package" and "the 2-hour package" compare equal. */
export function itemKey(item: string): string {
  return item.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/^the /, "").trim();
}

/**
 * Parse a plain-English owner text into a command, or null when it isn't one.
 * `now`/`tz` anchor words like "today" and "Friday" in the business's own day.
 */
export function parseOwnerCommand(body: string, now: Date, tz: string): OwnerCommand | null {
  const s = normalizeBody(body);
  if (!s || s.length > 280) return null;

  if (/^(commands|owner commands|what can i text)$/.test(s)) return { kind: "commands" };
  if (/^(status|changes|what changed|what's changed|current changes)$/.test(s)) return { kind: "status" };
  if (/^(undo|undo that|undo last|revert|revert that|oops)$/.test(s)) return { kind: "undo" };
  if (/^(back to normal|reset|clear all|clear everything|undo all|all clear|we're back to normal)$/.test(s)) {
    return { kind: "clear" };
  }

  let m: RegExpExecArray | null;

  // ── Early close: "open until 4 today", "closing early at 3", "close at 2pm tomorrow"
  if (
    (m = /^(?:we(?:'re| are)?\s+)?(?:will be\s+|only\s+|staying\s+)?(?:open|here)\s+(?:until|till|til)\s+([\d:]+\s*(?:[ap]\.?m\.?)?|noon)\s*(.*)$/.exec(s)) ||
    (m = /^(?:we(?:'re| are)?\s+)?(?:will be\s+)?clos(?:e|ing)\s+(?:early\s+)?(?:at|by)\s+([\d:]+\s*(?:[ap]\.?m\.?)?|noon)\s*(.*)$/.exec(s))
  ) {
    const time = parseClockTime(m[1]);
    if (!time) return null;
    const tail = m[2].trim();
    const day = tail ? takeDay(tail, now, tz) : { date: today(now, tz), rest: "" };
    if (!day) return null;
    if (day.rest.trim() && !/^[a-z ,']{0,30}$/.test(day.rest.trim())) return null;
    return { kind: "early_close", date: ymdKey(day.date), time };
  }
  // "closing early today at 3" / "close early today"(no time → can't act)
  if ((m = /^(?:we(?:'re| are)?\s+)?clos(?:e|ing)\s+early\s+(.+?)\s+at\s+([\d:]+\s*(?:[ap]\.?m\.?)?|noon)$/.exec(s))) {
    const time = parseClockTime(m[2]);
    const day = takeDay(m[1], now, tz);
    if (!time || !day) return null;
    return { kind: "early_close", date: ymdKey(day.date), time };
  }

  // ── Closed: "closed tomorrow", "we're closed friday", "closed dec 24-26", "closed today and tomorrow"
  if ((m = /^(?:we(?:'re| are)?\s+)?(?:will be\s+|going to be\s+|gonna be\s+)?(?:closed|shut)\s+(.+)$/.exec(s))) {
    const first = takeDay(m[1], now, tz);
    if (!first) return null;
    let end = first.date;
    let rest = first.rest.trim();
    // "dec 24-26" / "dec 24 to 26" / "friday through monday"
    const range = /^(?:-|to|through|thru|until|till)\s*(.+)$/.exec(rest);
    const and = /^(?:and|&)\s+(.+)$/.exec(rest);
    if (range) {
      const bareDay = /^(\d{1,2})(?:st|nd|rd|th)?\b(.*)$/.exec(range[1]);
      let second: { date: Ymd; rest: string } | null = null;
      if (bareDay && first.date) {
        // "dec 24-26": same month as the start.
        const d: Ymd = { y: first.date.y, mo: first.date.mo, dd: Number(bareDay[1]) };
        if (parseYmd(ymdKey(d))) second = { date: d, rest: bareDay[2] };
      }
      second ??= takeDay(range[1], now, tz);
      if (!second) return null;
      end = second.date;
      // A second weekday/date earlier than the first means it rolled into next week/year.
      if (dayNumber(end) < dayNumber(first.date)) {
        end = addDays(end, dowOnlyWeek(range[1]) ? 7 : 0);
        if (dayNumber(end) < dayNumber(first.date)) return null;
      }
      rest = second.rest.trim();
    } else if (and) {
      const second = takeDay(and[1], now, tz);
      if (!second || dayNumber(second.date) !== dayNumber(first.date) + 1) return null;
      end = second.date;
      rest = second.rest.trim();
    }
    // Allow a short reason after the dates ("for the holiday", "due to weather"); nothing numeric/odd.
    if (rest && !/^(?:(?:for|due to|because|since|cause|bc)\b.{0,60}|[a-z ,']{0,40})$/.test(rest)) return null;
    return { kind: "closed", startDate: ymdKey(first.date), endDate: ymdKey(end) };
  }

  // ── Back in stock: "we have the 2-hour package again", "X is back", "X back in stock"
  if (
    (m = /^(?:we(?:'ve| have| got|'re| are)?\s*(?:got\s+)?)?(.+?)\s+(?:again|back in stock|available again|is back|are back|is available again)$/.exec(s)) &&
    !/^(?:open|closed)\b/.test(s)
  ) {
    const item = cleanItem(m[1].replace(/^(?:we have|we've got|we got|we now have|we again have)\s+/, ""));
    if (item && !/\b(open|closed|here|back)\b/.test(item)) return { kind: "restock", item };
  }

  // ── Out of something: "we're out of the 2-hour package", "no more oil changes today", "sold out of X"
  if (
    (m = /^(?:we(?:'re| are| ran| have run| just ran| just)?\s+)?(?:completely |totally |all )?(?:out of|sold out of|ran out of|run out of|no more|not offering|no longer offering|not doing|not taking|can't do|cannot do)\s+(.+)$/.exec(s))
  ) {
    const item = cleanItem(m[1]);
    // "we're out of the office" is a whereabouts note, not a product that ran out.
    if (!item || /^(?:office|town|the office|pocket|time)\b/.test(item)) return null;
    const text = `We're currently unavailable: ${item}`;
    return { kind: "note", item, text };
  }

  // ── Free note: "note: ...", "tell callers ...", "fyi ..."
  if ((m = /^(?:note|notice|announcement|tell callers|tell people|tell customers|fyi)\s*[:,-]?\s+(.+)$/.exec(s))) {
    const text = m[1].trim().slice(0, MAX_NOTE_LEN);
    if (text.length < 3) return null;
    return { kind: "note", item: null, text };
  }

  return null;
}

function dowOnlyWeek(s: string): boolean {
  return /^(?:on\s+|this\s+)?(sun|mon|tue|wed|thu|fri|sat)/.test(s.trim());
}

/** The commands the owner can text, as one SMS-sized reply. */
export const OWNER_COMMANDS_HELP =
  'Text me changes in plain English:\n"Closed tomorrow" · "Closed Dec 24-26"\n"Open until 4 today"\n"We\'re out of the 2-hour package"\n"UNDO" · "BACK TO NORMAL" · "STATUS"';

/**
 * Validate what the optional model helper returned and turn it into a command.
 * Anything off (bad date, past date, absurd range, free-form kind) → null, so a
 * model slip becomes "didn't understand", never a wrong closure.
 */
export function commandFromModel(raw: unknown, now: Date, tz: string): OwnerCommand | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const t0 = today(now, tz);
  const inWindow = (key: unknown): Ymd | null => {
    if (typeof key !== "string") return null;
    const d = parseYmd(key);
    if (!d) return null;
    const delta = dayNumber(d) - dayNumber(t0);
    return delta >= 0 && delta <= MAX_DAYS_AHEAD ? d : null;
  };
  switch (r.kind) {
    case "closed": {
      const a = inWindow(r.startDate);
      const b = inWindow(r.endDate ?? r.startDate);
      if (!a || !b || dayNumber(b) < dayNumber(a) || dayNumber(b) - dayNumber(a) > 60) return null;
      return { kind: "closed", startDate: ymdKey(a), endDate: ymdKey(b) };
    }
    case "early_close": {
      const d = inWindow(r.date);
      const time = typeof r.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(r.time) ? r.time : null;
      if (!d || !time) return null;
      return { kind: "early_close", date: ymdKey(d), time };
    }
    case "note": {
      const item = typeof r.item === "string" ? cleanItem(r.item) : "";
      const text = typeof r.text === "string" ? r.text.replace(/\s+/g, " ").trim().slice(0, MAX_NOTE_LEN) : "";
      if (!text || text.length < 3) return null;
      return { kind: "note", item: item || null, text };
    }
    default:
      return null;
  }
}
