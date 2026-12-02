/**
 * "Text me a link" during a call.
 *
 * A caller who wants to see the open times, send photos of the problem
 * (trades), or fill in an intake form (law offices) is a caller better served
 * by a link than by the AI reading a URL aloud. The AI gets a `send_caller_link`
 * tool, but only for links the owner has actually configured, and the text only
 * goes out after the caller clearly says yes to THIS text.
 *
 * Pure and client-safe (no DB): the settings card, the prompt, the tool
 * endpoint and the consent receipt all read the same constants here so they
 * cannot drift. No migration: the owner's links live in `setup_flags.callerLinks`
 * (the website link is the existing `clients.website_url`).
 *
 * Scope of the consent ("link-v1"): ONE text containing the link the caller
 * asked for. It does not cover reminders, follow-ups or marketing, and is not
 * counted as consent for any other purpose (see CONSENT_COVERAGE.caller_link).
 */

export type CallerLinkKind = "booking" | "photos" | "intake" | "website";
export const CALLER_LINK_KINDS: readonly CallerLinkKind[] = ["booking", "photos", "intake", "website"];

/** Owner-configured links (setup_flags.callerLinks). All optional. */
export interface CallerLinkSettings {
  bookingUrl?: string;
  photoUrl?: string;
  intakeUrl?: string;
}

export const LINK_CONSENT_WORDING = "link-v1";

export function linkConsentWordingFor(language: string | null | undefined): string {
  const code = String(language ?? "").trim().toLowerCase().slice(0, 5);
  return code && code !== "en" && /^[a-z]{2}(-[a-z]{2})?$/.test(code)
    ? `${LINK_CONSENT_WORDING}-${code}`
    : LINK_CONSENT_WORDING;
}

export function linkConsentQuestion(business: string): string {
  return `Would you like me to text you that link? It's one text from ${business}, message and data rates may apply, and you can reply STOP at any time.`;
}

export function linkConsentQuestionEs(business: string): string {
  return `¿Le gustaría que le envíe ese enlace por mensaje de texto? Es un solo mensaje de ${business}, pueden aplicarse tarifas de mensajes y datos, y puede responder STOP en cualquier momento.`;
}

const MAX_URL = 300;

/**
 * A link safe to text to a stranger on the owner's behalf: https only, a real
 * hostname, no embedded credentials, no localhost/private addresses, no
 * whitespace. A bare "example.com/book" gets https:// added. Null if unusable.
 */
export function cleanLinkUrl(raw: string | null | undefined): string | null {
  let text = (raw ?? "").trim();
  if (!text || text.length > MAX_URL || /\s/.test(text)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (!host.includes(".") || host.endsWith(".local") || host.endsWith(".internal")) return null;
  if (host === "localhost" || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return null;
  return u.toString();
}

/** The owner's saved links, each re-validated (a bad stored value is dropped, not trusted). */
export function parseCallerLinks(flags: unknown): CallerLinkSettings {
  const raw = (flags as { callerLinks?: unknown } | null | undefined)?.callerLinks;
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: CallerLinkSettings = {};
  const booking = cleanLinkUrl(typeof r.bookingUrl === "string" ? r.bookingUrl : null);
  const photo = cleanLinkUrl(typeof r.photoUrl === "string" ? r.photoUrl : null);
  const intake = cleanLinkUrl(typeof r.intakeUrl === "string" ? r.intakeUrl : null);
  if (booking) out.bookingUrl = booking;
  if (photo) out.photoUrl = photo;
  if (intake) out.intakeUrl = intake;
  return out;
}

/** Every link the AI may text right now, by kind. Empty = the tool is not attached. */
export function availableCallerLinks(
  flags: unknown,
  websiteUrl: string | null | undefined,
): Partial<Record<CallerLinkKind, string>> {
  const s = parseCallerLinks(flags);
  const website = cleanLinkUrl(websiteUrl);
  return {
    ...(s.bookingUrl ? { booking: s.bookingUrl } : {}),
    ...(s.photoUrl ? { photos: s.photoUrl } : {}),
    ...(s.intakeUrl ? { intake: s.intakeUrl } : {}),
    ...(website ? { website } : {}),
  };
}

export function availableCallerLinkKinds(
  flags: unknown,
  websiteUrl: string | null | undefined,
): CallerLinkKind[] {
  const links = availableCallerLinks(flags, websiteUrl);
  return CALLER_LINK_KINDS.filter((k) => links[k]);
}

const LABEL_EN: Record<CallerLinkKind, string> = {
  booking: "to see open times and book",
  photos: "to send us photos",
  intake: "to fill out our intake form",
  website: "our website",
};
const LABEL_ES: Record<CallerLinkKind, string> = {
  booking: "para ver los horarios disponibles y reservar",
  photos: "para enviarnos fotos",
  intake: "para llenar nuestro formulario",
  website: "nuestro sitio web",
};

/** The one text: who it's from, what it is, the link, and how to opt out. */
export function linkTextBody(opts: {
  business: string;
  kind: CallerLinkKind;
  url: string;
  language?: string | null;
}): string {
  const es = String(opts.language ?? "").toLowerCase().startsWith("es");
  return es
    ? `${opts.business}: aquí está el enlace que pidió, ${LABEL_ES[opts.kind]}: ${opts.url} Responda STOP para no recibir más mensajes.`
    : `${opts.business}: here's the link you asked for, ${LABEL_EN[opts.kind]}: ${opts.url} Reply STOP to opt out.`;
}

/** What the model reads to decide whether and when to offer a link. */
export function callerLinkToolDescription(kinds: readonly CallerLinkKind[]): string {
  return (
    "Text the caller a link they asked for, at the number they are calling from. ONLY after you asked the text question and the caller clearly said yes. " +
    `Kinds available: ${kinds.join(", ")}. ` +
    "Never use it to text anyone other than the caller, never send a link nobody asked for, and never use it during an emergency."
  );
}

/** The prompt rule for offering links. Null when the owner has configured none. */
export function callerLinkPromptRule(
  kinds: readonly CallerLinkKind[],
  opts: { business: string; spanish: boolean },
): string | null {
  if (kinds.length === 0) return null;
  const when: string[] = [];
  if (kinds.includes("booking")) when.push('"booking" when a caller wants to see the open times themselves or book online');
  if (kinds.includes("photos")) when.push('"photos" when a caller needs to send pictures of the problem');
  if (kinds.includes("intake")) when.push('"intake" when a caller should fill in the intake form');
  if (kinds.includes("website")) when.push('"website" when a caller asks for the website');
  return [
    `Texting a link: you can text the caller a link with send_caller_link, for ${when.join("; ")}.`,
    "Only offer it when it clearly helps, once. Then ask this exact question and wait for the answer:",
    `"${linkConsentQuestion(opts.business)}"`,
    opts.spanish ? `In Spanish, ask exactly: "${linkConsentQuestionEs(opts.business)}"` : "",
    "In any other language, translate it faithfully and keep the word STOP in English.",
    "Only a clear yes counts. If they say no or hesitate, say that's fine and carry on; never ask twice. Call send_caller_link with caller_agreed true only after a clear yes, and never during an emergency.",
    "The text goes only to the number they are calling from. If the tool says it couldn't send (texting off, opted out, no caller ID), say so plainly and offer to have the team follow up instead. Never read a long link aloud, and say \"I've sent you a text\" only when the tool says it was sent.",
  ]
    .filter(Boolean)
    .join(" ");
}
