import "server-only";

/**
 * Centralized, server-only access to environment variables (§13).
 *
 * We intentionally do NOT throw at module load for missing keys — the app must
 * boot for local dev and CI even when optional integrations are unconfigured.
 * Each integration exposes a `has*()` guard so callers can degrade gracefully
 * (e.g. the Notifier no-ops without Resend/Twilio keys instead of crashing).
 *
 * `DATABASE_URL` is the one hard requirement for any DB operation; the db client
 * (src/db/index.ts) throws a clear error only when it is actually used unset.
 */
export const env = {
  DATABASE_URL: process.env.DATABASE_URL ?? "",
  RETELL_API_KEY: process.env.RETELL_API_KEY ?? "",
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? "",
  STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY ?? "",
  STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET ?? "",
  RESEND_API_KEY: process.env.RESEND_API_KEY ?? "",
  // frontdesk.ai is somebody else's domain. The original fallback pointed there,
  // so a missing RESEND_FROM didn't fail loudly — it asked Resend to send as a
  // domain nobody here controls, which bounces or lands in spam, silently, for
  // every confirmation and reminder.
  //
  // The verified domain is frontdeskai.company, and that is what the From
  // header must use. `send.frontdeskai.company` is NOT a second sending
  // identity — it is the custom MAIL FROM subdomain Resend uses for the
  // envelope, which is why the SPF record lives there while the DKIM key
  // (resend._domainkey) sits on the root. Production really does send as
  // notifications@frontdeskai.company; a From on the send. subdomain would be
  // rejected as an unverified domain.
  RESEND_FROM: process.env.RESEND_FROM ?? "FrontDesk AI <notifications@frontdeskai.company>",
  TWILIO_ACCOUNT_SID: process.env.TWILIO_ACCOUNT_SID ?? "",
  TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN ?? "",
  TWILIO_FROM_NUMBER: process.env.TWILIO_FROM_NUMBER ?? "",
  // Optional: the number "Test my forwarding" dials FROM. Falls back to
  // TWILIO_FROM_NUMBER. Must be a voice-capable number in our Twilio account.
  FORWARDING_TEST_FROM_NUMBER: process.env.FORWARDING_TEST_FROM_NUMBER ?? "",
  CALCOM_API_KEY: process.env.CALCOM_API_KEY ?? "",
  CALCOM_EVENT_TYPE_ID: process.env.CALCOM_EVENT_TYPE_ID ?? "",
  // Encryption key for per-client calendar credentials stored at rest.
  CREDENTIALS_SECRET: process.env.CREDENTIALS_SECRET ?? "",
  // Google Calendar OAuth app (per-business one-click calendar connect).
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID ?? "",
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET ?? "",
  // Zoom General (user-managed OAuth) app — "Connect Zoom" for video bookings.
  // Unset = the Zoom option is hidden everywhere.
  ZOOM_CLIENT_ID: process.env.ZOOM_CLIENT_ID ?? "",
  ZOOM_CLIENT_SECRET: process.env.ZOOM_CLIENT_SECRET ?? "",
  // Microsoft (Azure AD) OAuth app — one-click Outlook / Microsoft 365 connect.
  // MICROSOFT_CLIENT_ID / MICROSOFT_CLIENT_SECRET are the documented names;
  // the older MS_* names still work so an existing deployment doesn't break.
  MS_CLIENT_ID: process.env.MICROSOFT_CLIENT_ID || process.env.MS_CLIENT_ID || "",
  MS_CLIENT_SECRET: process.env.MICROSOFT_CLIENT_SECRET || process.env.MS_CLIENT_SECRET || "",
  // Public number for the sales demo agent (§11 screen 9).
  DEMO_PHONE_NUMBER: process.env.DEMO_PHONE_NUMBER ?? "",
  // Public base URL for webhook + agent-tool callbacks (baked into Retell at
  // provision time). Prefer an explicit APP_URL; on Vercel, fall back to the
  // stable production domain it injects; otherwise local dev.
  APP_URL:
    process.env.APP_URL ||
    (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : "http://localhost:3300"),
  // Shared secret the agent-tool callbacks check (baked into Retell tool URLs).
  // Use `||` so an empty RETELL_API_KEY doesn't become the secret. The dev
  // default NEVER applies in production — a guessable public string as the
  // only auth on booking/cancel/message endpoints would be an open door;
  // authorizeAgentTool rejects an empty secret, so prod without env vars
  // fails closed instead.
  // NOT the Retell API key. It used to fall back to it, which meant the key
  // that can provision numbers and read every tenant's transcripts was baked
  // into agent tool URLs as ?token=… — visible in Retell's dashboard and in
  // every access log. Unset in production now fails closed instead.
  AGENT_TOOLS_SECRET:
    process.env.AGENT_TOOLS_SECRET ||
    (process.env.NODE_ENV === "production" ? "" : "dev-agent-tools-secret"),
  // Whether agent-tool requests MUST carry a valid signature (Retell's
  // x-retell-signature, or our own for web-chat tool calls). "enforce"
  // (default) rejects unsigned calls with 401. "report" logs them and lets
  // them through — a rollout escape hatch only, for the first deploy, in case
  // Retell's signing key isn't the RETELL_API_KEY this app holds. Don't leave
  // it on "report": in that mode the URL token alone is the whole defence.
  // Last moment the pre-header agent-tool credentials still work: a token in
  // `?token=` (agents synced before tool tokens moved to a header) and the raw
  // shared AGENT_TOOLS_SECRET as a token. Re-sync every agent, then set this to
  // a past date (or "off"). Unset → the built-in cutoff in agent-tools-auth.ts.
  AGENT_TOOLS_LEGACY_UNTIL: process.env.AGENT_TOOLS_LEGACY_UNTIL ?? "",
  // Dedicated key for public intake (setup) links. Separate from
  // AGENT_TOOLS_SECRET so a leak of either can't forge the other. Until it is
  // set, links are signed with the old derived key (transition only).
  INTAKE_LINK_SECRET: process.env.INTAKE_LINK_SECRET ?? "",
  AGENT_TOOLS_SIGNATURE_MODE:
    process.env.AGENT_TOOLS_SIGNATURE_MODE === "report" ? ("report" as const) : ("enforce" as const),
  // Secret protecting the digest cron endpoint (digests disabled until set).
  CRON_SECRET: process.env.CRON_SECRET ?? "",
  // Where the morning health check sends its "something is wrong" email. The
  // default is the operator's real inbox on purpose: an alert address that
  // needs configuring before it works is itself a silent failure.
  ALERT_EMAIL: process.env.ALERT_EMAIL ?? "arigberkowitz@gmail.com",
  // The comp code: hand it to a business you know and they get the full
  // product free, indefinitely, with no card and no approval step. Deliberately
  // not in the database — nothing that grants free access forever should sit in
  // a table that gets exported, backed up, or rendered onto a page by mistake.
  // Unset means no such code exists, and the check below fails closed.
  COMP_ACCESS_CODE: process.env.COMP_ACCESS_CODE ?? "",
  // Platform-wide second key for AI phone callbacks after a missed/dropped
  // call. A business's own toggle does nothing unless this is exactly "on":
  // a robot dialing consumers unprompted needs a deliberate operator decision
  // (and a legal one — see DECISIONS.md "Missed-call text-back").
  MISSED_CALL_AI_CALLBACKS: process.env.MISSED_CALL_AI_CALLBACKS === "on",
  // Texting to consumers needs carrier approval (A2P 10DLC). Until the
  // operator sets this to exactly "on", the portal shows texting features as
  // "pending carrier approval" and owner alerts also go out by email.
  SMS_ENABLED: process.env.SMS_ENABLED === "on",
  // Per-business toll-free texting numbers + Toll-Free Verification. Off unless
  // exactly "on": with it off nothing is bought, submitted, or shown, so merging
  // the code changes nothing live. See drizzle/manual/0020_tollfree_texting.sql.
  TOLLFREE_SMS_ENABLED: process.env.TOLLFREE_SMS_ENABLED === "on",
  // Whisper before a transfer: the person who answers hears a one-sentence
  // briefing ("Sam, leak under the sink, wants someone today") before the
  // caller is bridged in (retell.ts transferOption). On unless exactly "off":
  // set TRANSFER_WHISPER=off, then "Update all agents now", to go back to a
  // plain warm transfer if a carrier or phone drops the bridge after the whisper.
  TRANSFER_WHISPER: process.env.TRANSFER_WHISPER !== "off",
  // Owner texting switch + quiet hours (Settings → Phone & AI). Off unless
  // exactly "on", so merging changes no live sending.
  OWNER_TEXTING_CONTROLS: process.env.OWNER_TEXTING_CONTROLS === "on",
  // Stripe Tax on Checkout and subscription updates. Off unless exactly "on",
  // so merging collects no tax until the operator flips the flag. Live prices
  // are tax-exclusive; the pricing copy adds "+ applicable tax" only when on.
  STRIPE_AUTOMATIC_TAX: process.env.STRIPE_AUTOMATIC_TAX === "on",
  // Shared secret in the Event Streams webhook URL (?token=...). The webhook
  // never trusts the event body anyway; it re-reads the verification from Twilio.
  TOLLFREE_WEBHOOK_SECRET: (process.env.TOLLFREE_WEBHOOK_SECRET ?? "").trim(),
  // Where customer replies to our emails land, and the HELP-text contact.
  // Unset = no reply-to (the sending domain has no inbox) and emails point to
  // the in-portal Help page instead of "just reply".
  SUPPORT_EMAIL: (process.env.SUPPORT_EMAIL ?? "").trim(),
  // The business's physical mailing address, printed in every email footer
  // (CAN-SPAM requires a valid postal address in commercial email). A street
  // address or a PO box / mail drop where you can receive mail, on one line,
  // e.g. "PO Box 123, San Francisco, CA 94103". Deliberately no default: it is
  // never invented, and emails omit the line (with a logged warning) until set.
  BUSINESS_POSTAL_ADDRESS: (process.env.BUSINESS_POSTAL_ADDRESS ?? "").trim(),
  // Web push (owner phone notifications for new texts and bookings). All three
  // or nothing: without them the opt-in in Settings → Alerts is hidden and no
  // push is ever attempted. Generate with `npx web-push generate-vapid-keys`
  // (see LAUNCH.md). The public key is also handed to the browser, the private
  // key never leaves the server. Rotating the pair orphans every existing
  // subscription (they 403 and get cleaned up), so treat it as set-once.
  VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY ?? "",
  VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY ?? "",
  // "mailto:you@yourdomain" or an https URL — push services contact it about abuse.
  VAPID_SUBJECT: process.env.VAPID_SUBJECT ?? "",
} as const;

/** Runtime guards — true only when an integration has the keys it needs. */
export const integrations = {
  retell: () => Boolean(env.RETELL_API_KEY),
  anthropic: () => Boolean(env.ANTHROPIC_API_KEY),
  stripe: () => Boolean(env.STRIPE_SECRET_KEY),
  resend: () => Boolean(env.RESEND_API_KEY),
  twilio: () =>
    Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM_NUMBER),
  forwardingTest: () =>
    Boolean(
      env.TWILIO_ACCOUNT_SID &&
        env.TWILIO_AUTH_TOKEN &&
        (env.FORWARDING_TEST_FROM_NUMBER || env.TWILIO_FROM_NUMBER),
    ),
  calcom: () => Boolean(env.CALCOM_API_KEY),
  google: () => Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
  microsoft: () => Boolean(env.MS_CLIENT_ID && env.MS_CLIENT_SECRET),
  zoom: () => Boolean(env.ZOOM_CLIENT_ID && env.ZOOM_CLIENT_SECRET),
  webPush: () => Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT),
} as const;

/** Absolute URL for webhook targets (Retell/Stripe call back into us). */
export function webhookUrl(path: string): string {
  const base = env.APP_URL.replace(/\/$/, "");
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}
