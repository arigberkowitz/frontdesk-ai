import type { ChipTone } from "@/components/portal/visual";

/**
 * One glance at whether a client is actually working, for the operator's
 * client list: when it last got a call, whether its calendar is connected,
 * whether its phone forwarding has been proven, and how many minutes it has
 * used. Pure — the facts come from `data/client-health.ts` — so every rule is
 * testable without a database.
 *
 * "Is anything wrong" is judged only for businesses that are supposed to be
 * answering (live or trial with a number); a draft or paused client showing a
 * red "no calls" would be noise.
 */

export interface HealthCell {
  text: string;
  tone: ChipTone;
  /** Longer explanation for a tooltip. */
  title?: string;
}

export interface ClientHealthFacts {
  status: string;
  hasNumber: boolean;
  lastCallAt: Date | null;
  calendarConnected: boolean;
  forwardingVerifiedAt: string | null | undefined;
  /** The owner ticked "I set up forwarding" without testing it. */
  forwardingDone: boolean;
  /** Minutes counted this billing period (or the last 30 days without a plan). */
  usedMinutes: number;
  /** The plan's included minutes; null = no plan or unlimited. */
  includedMinutes: number | null;
  now: Date;
}

export interface ClientHealth {
  lastCall: HealthCell;
  calendar: HealthCell;
  forwarding: HealthCell;
  minutes: HealthCell;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A live business with a number that hasn't heard from a caller in this long is worth a look. */
export const QUIET_DAYS = 7;

export function isExpectedToAnswer(status: string, hasNumber: boolean): boolean {
  return (status === "live" || status === "trial") && hasNumber;
}

export function agoLabel(then: Date, now: Date): string {
  const ms = Math.max(0, now.getTime() - then.getTime());
  if (ms < HOUR) return `${Math.max(1, Math.round(ms / 60_000))}m ago`;
  if (ms < DAY) return `${Math.round(ms / HOUR)}h ago`;
  return `${Math.round(ms / DAY)}d ago`;
}

export function clientHealth(f: ClientHealthFacts): ClientHealth {
  const expected = isExpectedToAnswer(f.status, f.hasNumber);

  let lastCall: HealthCell;
  if (f.lastCallAt) {
    const quiet = f.now.getTime() - f.lastCallAt.getTime() > QUIET_DAYS * DAY;
    lastCall = {
      text: agoLabel(f.lastCallAt, f.now),
      tone: expected && quiet ? "amber" : "slate",
      title: quiet && expected ? `No calls in over ${QUIET_DAYS} days — is forwarding still on?` : f.lastCallAt.toISOString(),
    };
  } else {
    lastCall = {
      text: "No calls yet",
      tone: expected ? "amber" : "slate",
      title: expected ? "This business has a number but has never had a call." : undefined,
    };
  }

  const calendar: HealthCell = f.calendarConnected
    ? { text: "Connected", tone: "emerald" }
    : {
        text: "Not connected",
        tone: expected ? "amber" : "slate",
        title: "Without a calendar the AI can only take messages, not book.",
      };

  let forwarding: HealthCell;
  if (!f.hasNumber) {
    forwarding = { text: "No number", tone: "slate" };
  } else if (f.forwardingVerifiedAt) {
    forwarding = { text: "Verified", tone: "emerald", title: `A test call reached the AI on ${f.forwardingVerifiedAt.slice(0, 10)}.` };
  } else if (f.forwardingDone) {
    forwarding = {
      text: "Set, untested",
      tone: "amber",
      title: "The owner says forwarding is set up, but no test call has reached the AI.",
    };
  } else {
    forwarding = { text: "Not verified", tone: expected ? "amber" : "slate", title: "No test call has reached the AI yet." };
  }

  const used = Math.max(0, Math.round(f.usedMinutes));
  let minutes: HealthCell;
  if (f.includedMinutes == null) {
    minutes = { text: `${used.toLocaleString("en-US")} min`, tone: "slate" };
  } else {
    const pct = used / f.includedMinutes;
    minutes = {
      text: `${used.toLocaleString("en-US")} / ${f.includedMinutes.toLocaleString("en-US")} min`,
      tone: pct >= 1 ? "rose" : pct >= 0.8 ? "amber" : "slate",
      title: pct >= 1 ? "Past the included minutes." : undefined,
    };
  }

  return { lastCall, calendar, forwarding, minutes };
}
