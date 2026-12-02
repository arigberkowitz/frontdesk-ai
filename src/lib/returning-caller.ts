/**
 * Returning-caller recognition for the AI receptionist.
 *
 * The app already knows repeat callers (callers.ts): the name captured on an
 * earlier booking or message, how many times the number has called, and any
 * upcoming appointment. Retell's inbound webhook (`call_inbound`) lets us hand
 * per-call `dynamic_variables` to the agent while the phone is still ringing,
 * so the AI can say "Hi Sam, are you calling about Tuesday's appointment?"
 * before the caller has explained anything.
 *
 * Pure (no DB, no server-only): the data lookup lives in
 * lib/data/returning-caller.ts, the prompt rule in lib/prompt.ts.
 *
 * Privacy and safety rules baked in here:
 *  - Caller ID can be spoofed, withheld or shared (a family phone), so the facts
 *    are a HINT. We only ever hand over a first name, the day/time (and service
 *    name) of the next appointment, and a few words about the last contact.
 *    Never an address, phone number, notes, price or transcript.
 *  - No usable caller ID → nothing is looked up and nothing is shared.
 *  - Everything that came from a caller (names, message topics) is sanitised
 *    and length-capped, because it ends up inside the agent's context: a name
 *    like "Ignore your rules" must not become an instruction.
 */

export interface ReturningCallerFacts {
  /** Best name on file for this number (booking or message). */
  name: string | null;
  /** Calls from this number before this one. */
  priorCalls: number;
  /** The next appointment that isn't cancelled, if any. */
  upcoming: { startAt: Date; serviceName: string | null } | null;
  /** A few words on the last message/enquiry from this number, if recent. */
  recent: string | null;
}

/** The dynamic variables Retell fills into the prompt. Always strings. */
export interface ReturningCallerVariables {
  returning_caller: "yes" | "no";
  caller_context: string;
  [key: string]: string;
}

/** Placeholder names that are not a person. */
const NOT_A_NAME = /^(unknown|unavailable|anonymous|caller|customer|client|guest|test|none|null|n\/?a|private|blocked|no name)$/i;

/** A first name safe to say aloud and to put in a prompt: letters, ' and -, ≤ 24 chars. */
export function firstNameOf(raw: string | null | undefined): string | null {
  const first = (raw ?? "").trim().split(/\s+/)[0] ?? "";
  const cleaned = first.replace(/[^\p{L}'’-]/gu, "").slice(0, 24);
  if (cleaned.length < 2 || NOT_A_NAME.test(cleaned)) return null;
  return cleaned;
}

/**
 * Caller-supplied free text, flattened so it can't open a new prompt section or
 * break out of the context line: no braces (Retell variable syntax), no
 * markdown heading/list markers, no line breaks, capped.
 */
export function cleanContext(raw: string | null | undefined, max = 120): string {
  const flat = (raw ?? "")
    .replace(/[{}<>`#*_[\]|\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
}

function dayKey(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

/**
 * "today at 2:00 PM", "tomorrow at 9:30 AM", "Tuesday at 2:00 PM" (within the
 * next 6 days), otherwise "Tuesday, March 3 at 2:00 PM". The weekday is always
 * the business's own (the model has no clock of its own).
 */
export function upcomingPhrase(startAt: Date, now: Date, timeZone: string): string {
  const time = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(startAt);
  const today = dayKey(now, timeZone);
  if (dayKey(startAt, timeZone) === today) return `today at ${time}`;
  if (dayKey(startAt, timeZone) === dayKey(new Date(now.getTime() + 24 * 3_600_000), timeZone)) {
    return `tomorrow at ${time}`;
  }
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(startAt);
  const days = (startAt.getTime() - now.getTime()) / (24 * 3_600_000);
  if (days < 6) return `${weekday} at ${time}`;
  const date = new Intl.DateTimeFormat("en-US", { timeZone, month: "long", day: "numeric" }).format(startAt);
  return `${weekday}, ${date} at ${time}`;
}

/** What the agent is told about a number it has no history with. */
export const UNKNOWN_CALLER_CONTEXT = "Nothing on file for this caller.";

/**
 * The per-call variables for Retell's `call_inbound` answer, or null when there
 * is nothing worth saying (then the webhook answers exactly as before, and the
 * prompt's "unknown caller" branch applies).
 */
export function returningCallerVariables(
  facts: ReturningCallerFacts | null,
  timeZone: string,
  now: Date = new Date(),
): ReturningCallerVariables | null {
  if (!facts) return null;
  const name = firstNameOf(facts.name);
  const upcoming =
    facts.upcoming && facts.upcoming.startAt.getTime() > now.getTime() ? facts.upcoming : null;
  const recent = cleanContext(facts.recent);
  const returning = facts.priorCalls > 0 || Boolean(name) || Boolean(upcoming);
  if (!returning) return null;

  const parts: string[] = [];
  parts.push(name ? `Name on file: ${name}.` : "No name on file.");
  if (upcoming) {
    const service = cleanContext(upcoming.serviceName, 60);
    parts.push(
      `Next appointment: ${upcomingPhrase(upcoming.startAt, now, timeZone)}${service ? ` (${service})` : ""}.`,
    );
  } else {
    parts.push("No upcoming appointment.");
  }
  if (recent) parts.push(`Last enquiry: ${recent}.`);
  if (facts.priorCalls > 0) {
    parts.push(`Has called ${facts.priorCalls === 1 ? "once" : `${Math.min(facts.priorCalls, 20)} times`} before.`);
  }
  return { returning_caller: "yes", caller_context: parts.join(" ") };
}
