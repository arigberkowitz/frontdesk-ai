import { isFieldService } from "./vocab";
import type { CallerLinkKind } from "./caller-links";

/**
 * Business-specific questions the AI asks, by kind of business.
 *
 * - Trades (plumbing, HVAC, electrical, locksmith, home services): the service
 *   address is already required (prompt.ts fieldService rule). This adds
 *   "what's going on?" in one question and, when the owner has configured a
 *   photo link, an offer to text a link for a photo of the problem.
 * - Law offices: a quick conflict check before a consultation is booked: the
 *   other side's name, so the firm can check for conflicts before meeting.
 *
 * Pure so it unit-tests and so prompt.ts and the tool schema share one
 * definition of "is this a law office".
 */

/** Law firms and legal practices. Not "lawn": a bare "law" substring matched landscapers. */
export function isLawFirm(industry: string | null | undefined): boolean {
  return /\blaws?\b|\blegal\b|attorney|lawyer|solicitor|paralegal|notary|immigration|litigation|estate planning/i.test(
    industry ?? "",
  );
}

/** Max length of a captured conflict-check answer. */
export const CONFLICT_CHECK_MAX = 200;

export function verticalIntakeRules(opts: {
  industry: string | null | undefined;
  linkKinds: readonly CallerLinkKind[];
  canBook: boolean;
}): string[] {
  const rules: string[] = [];
  if (isLawFirm(opts.industry)) {
    rules.push(
      `Conflict check: before you ${opts.canBook ? "book a consultation" : "take a message about a consultation"}, ask once, in one short question, "Who is the other party in this matter?" and say it's so the firm can check for conflicts of interest before meeting. If they have no other party, or prefer not to say, that's fine: carry on and note they declined. Pass their answer as conflict_check${opts.canBook ? " on book_appointment" : ""} (or on take_message). Don't ask for details of the case beyond the other party's name and the kind of matter, never comment on the merits, and never give legal advice.`,
    );
    if (opts.linkKinds.includes("intake")) {
      rules.push(
        "If the caller would rather fill in the firm's intake form than explain the matter over the phone, offer to text it (send_caller_link kind intake).",
      );
    }
  } else if (isFieldService(opts.industry)) {
    rules.push(
      "For a repair or service problem, ask \"What's going on?\" in one short question and capture the answer as the service or reason, in the caller's own words, so the technician arrives prepared. Skip this for an emergency: the emergency rule comes first.",
    );
    if (opts.linkKinds.includes("photos")) {
      rules.push(
        "When the problem is something a photo would help with (a leak, a broken fixture, a lock, a unit, damage), offer once, after the address is confirmed and never during an emergency: \"Want me to text you a link so you can send a photo of it?\" If they say yes, use send_caller_link with kind photos. Photos are optional: never hold up a booking or message for one.",
      );
    }
  }
  return rules;
}

/**
 * The conflict-check answer as stored and shown to the owner: one line, capped,
 * no markup. Only meaningful for a law office; anyone else's value is ignored
 * so a stray argument can't write into another kind of business's alerts.
 */
export function cleanConflictCheck(
  raw: unknown,
  industry: string | null | undefined,
): string | null {
  if (!isLawFirm(industry) || typeof raw !== "string") return null;
  const flat = raw.replace(/[<>`]/g, " ").replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length > CONFLICT_CHECK_MAX ? flat.slice(0, CONFLICT_CHECK_MAX).trimEnd() : flat;
}

/** Append the conflict-check answer to a lead's message, once (a repeated take_message must not stack it). */
export function withConflictCheck(message: string | null, conflictCheck: string | null): string | null {
  if (!conflictCheck) return message;
  const line = `Conflict check (other party): ${conflictCheck}`;
  if (message?.includes(line)) return message;
  return message ? `${message}\n${line}` : line;
}
