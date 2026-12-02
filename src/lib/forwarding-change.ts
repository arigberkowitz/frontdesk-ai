import { forwardingCodes } from "@/lib/forwarding-codes";
import { formatPhone } from "@/lib/format";

/**
 * Telling an owner their call forwarding has to change.
 *
 * Two events silently break an owner's forwarding setup:
 *
 *  - The plan switches to or from Missed-Call Rescue. Rescue answers only the
 *    calls the owner misses (conditional "busy / no answer" forwarding);
 *    every other plan answers every call (forward everything). Keep the old
 *    code after a switch and the owner's own phone stops ringing (all calls
 *    still forwarded on Rescue) or the AI never gets the calls it's paid to
 *    answer (conditional code on a full receptionist).
 *  - A lapsed trial's number was released and the owner later paid, so the
 *    business got a NEW number. Their carrier is still forwarding to the old
 *    one, which now rings nowhere.
 *
 * Pure: the same facts produce the portal banner and the email, and the
 * rules are tested without a database or an email provider.
 */

export type ForwardingChangeKind = "to_rescue" | "from_rescue" | "new_number";

export interface ForwardingChange {
  at: string;
  kind: ForwardingChangeKind;
  mode: string;
  number?: string;
  oldNumber?: string;
  dismissedAt?: string;
}

/**
 * Did this plan change cross the Rescue boundary? `previous` is the plan we
 * had stored (null on a first purchase, which is a fresh setup, not a switch).
 */
export function rescueSwitchKind(
  previous: string | null | undefined,
  next: string | null | undefined,
): "to_rescue" | "from_rescue" | null {
  if (!previous || !next || previous === next) return null;
  if (next === "backup") return "to_rescue";
  if (previous === "backup") return "from_rescue";
  return null;
}

/**
 * What a subscription change means for forwarding. A switch across Rescue is
 * the main case; also a first purchase (no previous plan) that flips the
 * answering mode, e.g. a trial on "answer every call" buying Rescue.
 */
export function planForwardingChange(
  previousPlan: string | null | undefined,
  plan: string | null | undefined,
  currentMode: string | null | undefined,
  newMode: string | null | undefined,
): "to_rescue" | "from_rescue" | null {
  const switched = rescueSwitchKind(previousPlan, plan);
  if (switched) return switched;
  if (newMode && newMode !== currentMode) return newMode === "missed_only" ? "to_rescue" : "from_rescue";
  return null;
}

/** The answering mode a plan implies, for picking the right codes. */
export function modeForKind(kind: "to_rescue" | "from_rescue", currentMode: string | null | undefined): string {
  if (kind === "to_rescue") return "missed_only";
  // Leaving Rescue the owner may keep missed-only if they chose it; default to full.
  return currentMode === "missed_only" ? "missed_only" : "all_calls";
}

interface BannerFlags {
  forwardingChange?: ForwardingChange;
  forwardingVerifiedAt?: string;
}

/**
 * Show the banner until the owner proves it (a passing forwarding test after
 * the change) or dismisses it.
 */
export function shouldShowForwardingBanner(flags: BannerFlags | null | undefined): boolean {
  const change = flags?.forwardingChange;
  if (!change || change.dismissedAt) return false;
  const verified = flags?.forwardingVerifiedAt ? Date.parse(flags.forwardingVerifiedAt) : NaN;
  const at = Date.parse(change.at);
  if (Number.isFinite(verified) && Number.isFinite(at) && verified >= at) return false;
  return true;
}

export interface ForwardingNotice {
  title: string;
  /** Plain sentences, in order. */
  paragraphs: string[];
}

/** The on-screen wording (also the email body's lead). `aiNumber` is the number to forward to. */
export function forwardingNotice(change: ForwardingChange, aiNumber: string | null | undefined): ForwardingNotice {
  const number = aiNumber ?? change.number ?? "";
  const pretty = number ? formatPhone(number) : "your FrontDesk number";
  if (change.kind === "to_rescue") {
    return {
      title: "Update your call forwarding for Missed-Call Rescue",
      paragraphs: [
        "Missed-Call Rescue answers only the calls you don't pick up. If your line still forwards every call (*72), your own phone will stop ringing.",
        number
          ? `Turn off forward-everything first (*73; AT&T/T-Mobile: ##21#), then set up busy / no-answer forwarding to ${pretty}.`
          : "Turn off forward-everything first (*73; AT&T/T-Mobile: ##21#), then set up busy / no-answer forwarding to your FrontDesk number.",
      ],
    };
  }
  if (change.kind === "from_rescue") {
    return {
      title: "Update your call forwarding to use your full receptionist",
      paragraphs: [
        "Your plan now answers every call, not just the ones you miss. Your current busy / no-answer forwarding still works, but the AI only sees calls you don't pick up until you forward all calls.",
        number
          ? `To have it answer every call, forward all calls to ${pretty} (*72). Prefer to keep answering first yourself? Leave forwarding as it is.`
          : "To have it answer every call, forward all calls to your FrontDesk number (*72). Prefer to keep answering first yourself? Leave forwarding as it is.",
      ],
    };
  }
  const old = change.oldNumber ? ` (not ${formatPhone(change.oldNumber)})` : "";
  return {
    title: "You have a new FrontDesk number — update your call forwarding",
    paragraphs: [
      `Your free trial's number was released after the trial ended, so your new plan comes with a new number: ${pretty}${old}.`,
      "If your business line was forwarded to the old number, callers now reach a dead line until you point forwarding at the new one.",
    ],
  };
}

function esc(s: string): string {
  return s.replace(/[<>&]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&amp;"));
}

export function forwardingChangeEmail(opts: {
  businessName: string;
  change: ForwardingChange;
  aiNumber: string;
  appUrl: string;
}): { subject: string; text: string; html: string } {
  const { change, aiNumber } = opts;
  const notice = forwardingNotice(change, aiNumber);
  const codes = forwardingCodes(change.mode, aiNumber);
  const phoneUrl = `${opts.appUrl.replace(/\/$/, "")}/portal/settings/phone`;
  const subject =
    change.kind === "new_number"
      ? `${opts.businessName}: new FrontDesk number — update your call forwarding`
      : `${opts.businessName}: update your call forwarding (plan change)`;
  const text = [
    notice.title,
    "",
    ...notice.paragraphs,
    "",
    `How: ${codes.turnOn}`,
    codes.turnOff,
    "",
    `Then check it works with “Test my forwarding”: ${phoneUrl}`,
  ].join("\n");
  const html = `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;line-height:1.5">
  <h2 style="margin:0 0 14px;font-size:19px">${esc(notice.title)}</h2>
  ${notice.paragraphs.map((p) => `<p style="margin:0 0 12px;font-size:15px">${esc(p)}</p>`).join("\n  ")}
  <p style="margin:0 0 12px;font-size:15px"><strong>How:</strong> ${codes.turnOnHtml}</p>
  <p style="margin:0 0 12px;font-size:14px;color:#555">${esc(codes.turnOff)}</p>
  <p style="margin:0 0 12px;font-size:15px"><a href="${phoneUrl}">Open Phone &amp; AI and run “Test my forwarding”</a></p>
  <p style="color:#999;font-size:12px;margin-top:20px">FrontDesk AI</p>
</div>`;
  return { subject, text, html };
}

/**
 * The billing page's wording for a trial that has ended unpaid: when the number
 * goes (the grace window), and what paying after that costs the owner — a new
 * number and a forwarding setup to redo. Surfaced before the number is gone,
 * not only in the email after.
 */
export function trialLapseNotice(input: { hasNumber: boolean; releasedOn: string | null }): string {
  const base = "Pick a plan to keep your receptionist answering. Everything you set up is still here.";
  if (input.hasNumber) {
    const when = input.releasedOn ?? "a few days after the trial ended";
    return `${base} Your FrontDesk number is held until ${when}. Pick a plan before then and you keep it — after that it's released, and a plan after that comes with a new number you'll need to point your call forwarding at.`;
  }
  return `${base} Your old FrontDesk number was released, so choosing a plan gives you a new number — you'll need to point your call forwarding at it (we'll show you the codes).`;
}

/**
 * The warning shown beside the plan-switch buttons, before anyone clicks:
 * moving to or from Missed-Call Rescue changes how calls are answered, and
 * their carrier forwarding has to change with it. Null when no plan on offer
 * crosses that line (never the case today, but cheap to keep honest).
 */
export function planSwitchWarning(currentPlan: string, offeredPlans: string[]): string | null {
  const crossing = offeredPlans.some((p) => rescueSwitchKind(currentPlan, p) !== null);
  if (!crossing) return null;
  return currentPlan === "backup"
    ? "Heads up: moving off Missed-Call Rescue changes how calls are answered — the AI picks up every call, not just the ones you miss. Afterwards you'll need to update your call forwarding (we'll email you the codes and show them in your portal)."
    : "Heads up: Missed-Call Rescue answers only the calls you miss. If you switch to it, your line must use busy / no-answer forwarding instead of forward-everything — otherwise your own phone stops ringing. We'll email you the codes and show them in your portal.";
}
