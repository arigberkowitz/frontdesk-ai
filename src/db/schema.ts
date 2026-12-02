import { relations, sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  smallint,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

/* ============================================================================
 * FrontDesk AI — data model (PRD §6)
 *
 * Conventions:
 *  - UUID primary keys (defaultRandom)
 *  - created_at / updated_at on every table; updated_at auto-bumps
 *  - deleted_at (soft delete) where losing data would hurt
 *  - Money stored as integer *cents* (column names suffixed *_cents)
 *  - Every tenant-owned row carries client_id; queries must scope by it (§12)
 * ========================================================================== */

/* ----------------------------------- helpers ----------------------------- */
const pk = () => uuid("id").primaryKey().defaultRandom();

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

const softDelete = {
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
};

/* ------------------------------------ enums ------------------------------ */
// client_admin = the business owner/manager: full portal control including the
// AI's configuration. client_viewer = staff: works calls/leads/appointments but
// can only change the AI after unlocking with the admin's edit code.
export const userRole = pgEnum("user_role", ["operator", "client_admin", "client_viewer"]);
export const clientStatus = pgEnum("client_status", [
  "draft",
  "trial",
  "live",
  "paused",
  "churned",
]);
export const knowledgeSource = pgEnum("knowledge_source", ["scraped", "manual"]);
export const callDirection = pgEnum("call_direction", ["inbound", "outbound"]);
export const callOutcome = pgEnum("call_outcome", [
  "booked",
  "lead",
  "faq_answered",
  "escalated",
  "spam",
  "missed",
  "other",
]);
export const callSentiment = pgEnum("call_sentiment", [
  "positive",
  "neutral",
  "negative",
  "unknown",
]);
export const appointmentStatus = pgEnum("appointment_status", [
  "booked",
  "confirmed",
  "cancelled",
  "no_show",
]);
export const leadStatus = pgEnum("lead_status", ["new", "contacted", "won", "lost"]);
export const reminderChannel = pgEnum("reminder_channel", ["call", "sms"]);
export const reminderStatus = pgEnum("reminder_status", ["queued", "sent", "failed"]);
/**
 * What a given outbound text WAS.
 *
 * Every message this product sends already landed in `reminders`, but they were
 * indistinguishable once there — which is fine while there is one kind of
 * follow-up and wrong the moment there are several. Dedupe is the reason: "have
 * we already asked this customer for a review?" and "have we already nudged
 * this no-show?" are different questions about the same appointment, and
 * without a kind the first one answers the second by accident.
 *
 * `other` is the backfill value for every row written before this existed. It
 * means "we don't know", not "none of the above".
 */
export const reminderKind = pgEnum("reminder_kind", [
  "other",
  "appointment_reminder",
  "recovery_lead",
  "recovery_no_show",
  "review_request",
  "recall",
  "waitlist_offer",
  "deposit_request",
]);
/**
 * Where a booking's deposit stands.
 *
 * `not_required` is the overwhelming default and the only value most rows will
 * ever hold. `requested` means we sent the link; it does NOT mean anyone owes
 * us anything — the money is between the customer and the business.
 */
export const depositStatus = pgEnum("deposit_status", [
  "not_required",
  "requested",
  "paid",
  "waived",
]);
export const waitlistStatus = pgEnum("waitlist_status", [
  "waiting",
  "notified",
  "booked",
  "expired",
  "cancelled",
]);
export const notificationChannel = pgEnum("notification_channel", ["email", "sms"]);
export const notificationType = pgEnum("notification_type", [
  "booking",
  "lead",
  "digest_daily",
  "digest_weekly",
  "system",
]);
export const notificationStatus = pgEnum("notification_status", ["queued", "sent", "failed"]);
export const subscriptionStatus = pgEnum("subscription_status", [
  "trialing",
  "active",
  "past_due",
  "canceled",
  "paused",
  "incomplete",
]);
export const agentRunKind = pgEnum("agent_run_kind", [
  "nightly_improve",
  "qa_review",
  "post_call",
  "outbound_recovery",
  // One row per portal-copilot exchange: durable rate limiting + usage analytics.
  "copilot_chat",
  "review_request",
  "recall",
  // Durable caps for the public website chat (src/lib/data/chat-limits.ts):
  // one row per visitor message, and one per customer text the chat triggers.
  "web_chat_turn",
  "web_chat_sms",
]);
export const agentRunStatus = pgEnum("agent_run_status", ["running", "succeeded", "failed"]);
export const suggestionType = pgEnum("suggestion_type", ["knowledge", "guidance"]);
export const suggestionStatus = pgEnum("suggestion_status", [
  "proposed",
  "applied",
  "dismissed",
]);
export const gradeStatus = pgEnum("grade_status", ["open", "reviewed"]);
/** Which way an SMS went, from the business's point of view. */
export const smsDirection = pgEnum("sms_direction", ["inbound", "outbound"]);
/**
 * Where a stored text stands. `received` is every inbound message; outbound
 * starts at `sent` (Twilio accepted it) or `failed`, and the carrier's later
 * verdict (status callback) can move it to `delivered` or `failed`.
 */
export const smsMessageStatus = pgEnum("sms_message_status", [
  "received",
  "sent",
  "delivered",
  "failed",
]);
export const webhookSource = pgEnum("webhook_source", ["retell", "stripe", "cal", "twilio"]);
export const webhookStatus = pgEnum("webhook_status", [
  "received",
  "processed",
  "failed",
  "ignored",
]);

/* ----------------------------------- tables ------------------------------ */

/** A company workspace. Self-serve signups create one; teammates with the same
 *  company email domain share it. */
export const organizations = pgTable(
  "organizations",
  {
    id: pk(),
    name: text("name").notNull(),
    // 'agency' = manages many client businesses with the full admin; 'business' =
    // a self-serve company that manages its own business(es) via the simpler portal.
    kind: text("kind").notNull().default("business"),
    // Company email domain that owns this workspace (e.g. "acme.com"), so two
    // @acme.com employees share it. Null = a personal / free-email workspace,
    // which is never grouped by domain.
    domain: text("domain"),
    // Agency-only: when true (default), every self-serve signup is attached to
    // this agency as a client_admin so the operator oversees every account.
    // When false, new signups bootstrap their own isolated workspace instead.
    autoAttachSignups: boolean("auto_attach_signups").notNull().default(true),
    // Operator-held access code for free trials: a business owner enters this
    // code in their portal to request a trial; the operator approves it.
    trialAccessCode: text("trial_access_code"),
    ...timestamps,
  },
  (t) => [uniqueIndex("organizations_domain_idx").on(t.domain)],
);

/** A client business — the unit of tenancy. */
export const clients = pgTable(
  "clients",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    websiteUrl: text("website_url"),
    industry: text("industry"),
    address: text("address"),
    // Parking, suite, which door — said to callers and added to in-person texts. ≤200 chars.
    howToFindUs: text("how_to_find_us"),
    timezone: text("timezone").notNull().default("America/Los_Angeles"),
    status: clientStatus("status").notNull().default("draft"),
    trialEndsAt: timestamp("trial_ends_at", { withTimezone: true }),
    // Set when the owner redeems the operator's trial code; cleared on decline.
    // status flips to "trial" only when the operator approves.
    trialRequestedAt: timestamp("trial_requested_at", { withTimezone: true }),
    // Set when the owner clicks "I'm done" and the AI readiness check passes.
    // Hides the overview setup checklist; it stays reachable under Settings.
    setupCompletedAt: timestamp("setup_completed_at", { withTimezone: true }),
    // Last successful submit of the public intake form. Any intake link issued
    // before this is dead. Migration: drizzle/manual/0019_intake_completed_at.sql.
    intakeCompletedAt: timestamp("intake_completed_at", { withTimezone: true }),
    // Staff mode: named team members, per-person booking + views. Off = solo.
    staffModeEnabled: boolean("staff_mode_enabled").notNull().default(false),
    // Setup profile: 'solo' | 'team' | 'big' — shapes which tabs/features lead.
    companySize: text("company_size").notNull().default("solo"),
    // Manual checklist state, plus the last time we warned about a silent line.
    // `quietAlertAt` lives here rather than in its own column so the quiet-line
    // check needs no migration: it's dedupe state, not business data.
    setupFlags: jsonb("setup_flags")
      .$type<{
        calendarSkipped?: boolean;
        forwardingDone?: boolean;
        /**
         * ISO time a "Test my forwarding" call actually reached the AI number
         * (forwarding-test.ts). Cleared when forwarding is switched off or the
         * business line changes. Reusable by anything that wants "did forwarding
         * ever work?" (the quiet-line alert reads it).
         */
        forwardingVerifiedAt?: string;
        /** The latest "Test my forwarding" run: pending, passed or failed (forwarding-test.ts). */
        forwardingTest?: {
          id: string;
          status: "pending" | "passed" | "failed";
          startedAt: string;
          finishedAt?: string;
          mode: "all_calls" | "missed_only";
          /** Number the test call came FROM (matched on arrival). */
          callerNumber: string;
          /** Business line the test dialed. */
          dialed: string;
          callSid?: string;
          matchedBy?: "caller" | "business_line";
          /** Why it failed, in a machine-readable word (forwarding-test.ts). */
          reason?: string;
        };
        /** Self-serve signup: pre-filled setup steps need the owner's OK (setup-steps.ts). */
        reviewRequired?: boolean;
        reviewed?: Partial<Record<"services" | "hours" | "faqs" | "greeting", boolean>>;
        /** Owner hid the unfinished setup checklist from the Overview (ISO). */
        checklistHiddenAt?: string;
        /**
         * Owner went through (or skipped) the optional "Choose your features"
         * setup step. Only ticks that optional row; never gates anything.
         */
        featuresReviewed?: boolean;
        quietAlertAt?: string;
        /** Advisory notes from the AI setup review — suggestions, not blockers. */
        reviewNotes?: string[];
        /**
         * Numbers the owner has blocked, stored as last-ten-digits. Here rather
         * than in its own table for the same reason as quietAlertAt: it needs no
         * migration, it's per-client config rather than business records, and a
         * blocklist that outgrows a jsonb array is a different problem.
         */
        blockedNumbers?: string[];
        /**
         * Numbers the owner said to always let through, even if our call log
         * keeps marking them as spam (spam.ts screenInboundCaller). Last ten
         * digits. Overrides only the automatic rule, never the owner's own
         * block list.
         */
        allowedNumbers?: string[];
        /**
         * Calls the inbound screen hung up on before the AI answered (newest
         * first, last 30 days, at most 100). Rejected calls leave no row in
         * `calls` on purpose (so the automatic rule ages out), so this is the
         * only place an owner can see them. Dedupe state like quietAlertAt:
         * written atomically by recordTurnedAway, never by a settings save.
         */
        turnedAway?: { at: string; phone: string; reason: "blocked" | "repeat_spam"; callId?: string }[];
        /**
         * Comped: someone we know, on the full product for free, indefinitely.
         * Set by redeeming the comp code. No trial clock, no plan, no card —
         * so nothing that chases a business for payment should chase this one.
         */
        comped?: boolean;
        /**
         * When an operator approved this business's free trial (trial-code
         * flow). An operator vouched for it, so it gets its phone number
         * without the first-test-call step (number-gate.ts).
         */
        trialApprovedAt?: string;
        /**
         * When a phone number was bought for this business while it was an
         * unpaid trial (ISO). Feeds the platform-wide daily cap on trial
         * numbers (TRIAL_NUMBERS_PER_DAY in number-gate.ts).
         */
        trialNumberAt?: string;
        /** The pricing card they clicked before signing up. Preselects checkout. */
        intendedPlan?: string;
        /** Billing interval picked on the pricing page ("month" | "year"). */
        intendedInterval?: string;
        /**
         * When the AI may hand a caller to a person: always, only while the
         * business is open, or never. Off-hours transfers are the common case
         * for wanting this — nobody wants the office line ringing their mobile
         * at 11pm, and a transfer nobody answers is worse than a message taken
         * properly.
         */
        handoffMode?: "always" | "open_hours" | "never";
        /**
         * Emergencies (trades). `transfer247`: a caller with a genuine
         * emergency is put through to `onCallNumber` (or the escalation number)
         * at any hour, whatever handoffMode says. Off: the AI takes an urgent
         * message and the owner is texted + emailed immediately.
         */
        emergency?: {
          transfer247?: boolean;
          onCallNumber?: string | null;
          /**
           * Second on-call person (E.164), tried once if `onCallNumber` doesn't
           * connect (transfer_emergency_backup). Optional; additive, no migration.
           */
          backupNumber?: string | null;
        };
        /**
         * Links the AI may text a caller mid-call after they say yes
         * (caller-links.ts, send_caller_link). https only, validated on save and
         * again on read. The website link is clients.website_url. Additive.
         */
        callerLinks?: { bookingUrl?: string; photoUrl?: string; intakeUrl?: string };
        /**
         * Changes the owner made by TEXT ("Closed tomorrow", "We're out of the
         * 2-hour package"). Short-lived by design: each carries its own expiry
         * and is dropped on the next change after that. Closures/early closes
         * also have a one-off row in `availability_blocks` (blockId) so the
         * booking engine honors them; the notice line is what the AI SAYS.
         * No migration — setup_flags is jsonb (owner-text-notices.ts).
         */
        ownerTextChanges?: {
          id: string;
          kind: "closed" | "early_close" | "note";
          /** What the owner sees in the confirmation / status text. */
          summary: string;
          /** The line the live AI is given (absolute dates — never "tomorrow"). */
          notice: string;
          /** Normalized thing that ran out (note only), so "we have X again" can clear it. */
          item?: string;
          blockId?: string;
          createdAt: string;
          expiresAt: string;
        }[];
        /**
         * Short-lived lock (ISO) while a first provision (the one that buys the
         * phone number) is running, so a double-click or two tabs can't buy two.
         */
        provisioningAt?: string;
        /**
         * Short-lived lock (ISO) while a toll-free texting number is being
         * bought, so concurrent Stripe webhooks / setup finishes can't buy two.
         * See claimTollfreeBuy in lib/data/tollfree.ts.
         */
        tollfreeBuyingAt?: string;
        /**
         * Daily owner briefing email (portal Settings → Alerts). Opt-in: off
         * unless the owner turns it on. jsonb rather than a column so the
         * feature ships without a migration (dedupe lives in notifications).
         */
        dailyBriefing?: boolean;
        /**
         * End-of-day owner text: "Today: 6 calls, 2 booked ($240), 1 needs a
         * call back" (lib/day-recap.ts). Opt-in, off by default; dedupe lives
         * in notifications like the morning texts, so it needs no migration.
         */
        dayRecapText?: boolean;
        /**
         * Morning owner text listing last night's after-hours callers who
         * didn't book (lib/morning-unbooked.ts). Opt-in, off by default; dedupe
         * lives in notifications, so no migration.
         */
        morningUnbookedText?: boolean;
        /** When each trial-lifecycle email went out (ISO). Dedupe state, not business data. */
        trialEmails?: { welcome?: string; d7?: string; d3?: string; d1?: string };
        /**
         * Owner asked for the "3 days left" trial reminder email (opt-in, off by
         * default; the 7-day and 1-day check-ins are separate and unchanged).
         */
        trialReminderOptIn?: boolean;
        /**
         * The free trial ended unpaid and the live agent was switched to
         * taking messages only (lib/trial-lapse.ts). ISO. Dedupe state: the
         * hold itself is worked out from the trial date and subscription.
         */
        trialHoldAt?: string;
        /**
         * An unpaid trial used its minute allowance (TRIAL_MINUTE_CAP,
         * lib/trial-minute-cap.ts), so its agent now takes messages only —
         * the same hold as an ended trial. ISO; paying clears it.
         */
        trialMinuteCapAt?: string;
        /**
         * Paused by the trial-lapse job (number released), not by the owner.
         * Paying clears it and turns the receptionist back on; an owner's own
         * pause is never undone by a payment.
         */
        trialLapsedAt?: string;
        /**
         * The number the trial-lapse job released (E.164). Survives paying
         * (which clears trialLapsedAt) so that when the new number is bought
         * we know this owner had a different one and must redo forwarding.
         * Removed once the new number is announced (forwarding-change.ts).
         */
        releasedNumber?: string;
        /**
         * "Your call forwarding needs updating" — set when the number changes
         * after a lapse, or the plan switches to/from Missed-Call Rescue (which
         * answers calls differently). Drives the portal banner and the owner
         * email (forwarding-change.ts). The banner clears itself once a
         * forwarding test passes after `at`, or when the owner dismisses it.
         */
        forwardingChange?: {
          at: string;
          kind: "to_rescue" | "from_rescue" | "new_number";
          /** The answering mode the codes in the notice are for. */
          mode: string;
          /** The AI number to forward to (E.164). */
          number?: string;
          /** The number it replaced, for kind "new_number". */
          oldNumber?: string;
          dismissedAt?: string;
        };
        /**
         * Stripe marked the subscription "unpaid" (every retry failed and the
         * account is set to keep it rather than cancel). We store "unpaid" as
         * past_due in the enum, so this is what tells the two apart: it puts
         * the AI on the messages-only billing hold (billing-hold.ts). Cleared
         * the moment the subscription is active again.
         */
        stripeUnpaidAt?: string;
        /**
         * When the owner and Ari were told about a failed payment / an ended
         * plan (ISO), so a replayed or repeated Stripe event doesn't email
         * twice for the same invoice or cancellation.
         */
        billingAlerts?: { paymentFailedInvoice?: string; holdNotifiedAt?: string };
        /**
         * Minute-cap emails sent this billing period (lib/minute-cap.ts).
         * `period` is the ISO period start; a new period starts clean.
         */
        minuteCap?: { period?: string; ownerWarnedAt?: string; adminFlaggedAt?: string };
        /**
         * Operator kill switch (lib/operator/controls.ts). Present = the
         * business is suspended: status is forced to "paused", the portal shows
         * a suspended page, crons / texts / owner emails skip it, and the voice
         * line is either detached ("off") or messages-only. Reactivate restores
         * `previousStatus`. jsonb rather than a column so it needs no migration.
         */
        suspended?: {
          at: string;
          by: string;
          mode: "off" | "messages_only";
          previousStatus: "draft" | "trial" | "live" | "paused" | "churned";
          reason?: string;
          /** What was done to the Stripe subscription when suspending. */
          stripe: { action: "cancel" | "pause" | "none"; prorate: boolean };
          /** True while / after a "Delete company" — never reactivated. */
          deleting?: boolean;
        };
        /**
         * An operator released this business's number on purpose (ISO). The
         * automatic number-buying paths (Stripe webhook, first test call) skip
         * it so a paying business isn't quietly given a new billing number;
         * the operator's own Re-provision clears it.
         */
        operatorNumberHoldAt?: string;
        /** The signup matched an operator fraud flag, so no free trial was started. */
        trialBlocked?: boolean;
        /**
         * Last automatic (or Retry) prompt push failed (ISO). Cleared on a
         * successful sync. The operator agent tab shows "Update failed — Retry"
         * while this is set. No migration: jsonb flag only.
         */
        agentSyncFailedAt?: string | null;
        /**
         * Win-back texts (Pro; lib/winback.ts). Off unless the owner turns it
         * on. `months` is how long a customer has to be away; `lastRunMonth`
         * ("2026-11", business time zone) is dedupe state for "once a month".
         * jsonb rather than columns so it ships without a migration; the send
         * history lives in sms_messages (kind "winback").
         */
        winback?: { enabled?: boolean; months?: number; template?: string | null; lastRunMonth?: string | null };
        /**
         * ISO time we learned the connected calendar's OAuth grant is dead
         * (invalid_grant / revoked). Cleared on reconnect or disconnect.
         * Dedupe state for owner + operator alerts so a busy day of calls
         * does not spam. No migration: jsonb flag only.
         */
        calendarNeedsReconnectAt?: string | null;
        /**
         * Hours after a visit ends before the review request goes out (Pro;
         * lib/review-requests.ts REVIEW_DELAY_OPTIONS). Unset = 2. The switch
         * and link stay in clients.review_requests_enabled / review_url.
         */
        reviewDelayHours?: number;
      }>()
      .notNull()
      .default({}),
    retellAgentId: text("retell_agent_id"),
    retellLlmId: text("retell_llm_id"),
    retellPhoneNumber: text("retell_phone_number"),
    forwardingNumber: text("forwarding_number"),
    escalationNumber: text("escalation_number"),
    // Flat trip / service-call fee quoted to callers, in cents (0020 migration).
    tripFeeCents: integer("trip_fee_cents"),
    // Owner's email for booking / message alerts (Resend).
    ownerEmail: text("owner_email"),
    voiceId: text("voice_id"),
    // What the receptionist calls itself (e.g. "Riley"). Null → DEFAULT_AGENT_NAME.
    agentName: text("agent_name"),
    greeting: text("greeting"),
    // Company-authored agent guardrails ("what it may say") + booking rules.
    agentGuidance: text("agent_guidance"),
    bookingInstructions: text("booking_instructions"),
    // Per-business calendar connection — bookings land on each client's own calendar.
    calendarProvider: text("calendar_provider"), // 'calcom' | 'google'
    calendarAccount: text("calendar_account"), // connected email / label, for display
    calendarId: text("calendar_id"), // cal.com eventTypeId or google calendarId
    calendarSecret: text("calendar_secret"), // encrypted (api key or refresh token)
    calendarConnectedAt: timestamp("calendar_connected_at", { withTimezone: true }),
    // Extra calendars whose events also block booking (Google calendar ids typed
    // by the owner, or Graph calendar ids picked from the Outlook list). Null /
    // empty = only the calendar we book into. Cleared on connect/disconnect.
    calendarBusyIds: jsonb("calendar_busy_ids").$type<string[]>(),
    // Zoom, connected separately from the calendar (a business can keep Google
    // Calendar and still send Zoom links). Encrypted JSON of the rotating
    // refresh token + the current access token; see src/lib/zoom.ts.
    zoomSecret: text("zoom_secret"),
    zoomAccount: text("zoom_account"), // connected Zoom email, for display
    zoomConnectedAt: timestamp("zoom_connected_at", { withTimezone: true }),
    // §12 recording/AI disclosure toggle (default-on) + optional custom line.
    recordingDisclosureEnabled: boolean("recording_disclosure_enabled").notNull().default(true),
    recordingDisclosureLine: text("recording_disclosure_line"),
    // "Human touch": when on, the AI proactively offers to connect callers to a
    // real person (and always promises a callback if no one's free). The note
    // tells the AI when a human is actually reachable, e.g. "weekdays 9–5".
    humanHandoffEnabled: boolean("human_handoff_enabled").notNull().default(true),
    humanHoursNote: text("human_hours_note"),
    // Spoken languages the AI handles, primary first: 'en' | 'en-es' | 'es' |
    // a comma list like 'en,es,fr' (see lib/languages.ts). Drives the agent's
    // Retell locales, voice model and prompt (match the caller, switch on request).
    languages: text("languages").notNull().default("en"),
    // Agent #5 opt-in: the recovery loop may text this client's cold leads and
    // no-shows. Off by default — outbound to real customers is opt-in only.
    outboundRecoveryEnabled: boolean("outbound_recovery_enabled").notNull().default(false),
    // Review requests: after a visit that happened, text the customer a link and
    // ask. Off by default and useless without `reviewUrl` — both on purpose. A
    // business that hasn't chosen where reviews should go has not agreed to ask
    // its customers for them, and this product texts from THEIR number.
    reviewRequestsEnabled: boolean("review_requests_enabled").notNull().default(false),
    // Where to send them: the business's Google review link, or Yelp, or
    // anything else they'd rather collect on.
    reviewUrl: text("review_url"),
    // Recall: text a past customer when they're due for their next visit. Off
    // by default like everything else that texts a real person unprompted.
    recallEnabled: boolean("recall_enabled").notNull().default(false),
    // Waitlist: when a booking is cancelled, text the people who wanted that
    // window. Off by default like every other unprompted outbound.
    waitlistEnabled: boolean("waitlist_enabled").notNull().default(false),
    depositsEnabled: boolean("deposits_enabled").notNull().default(false),
    /**
     * THE BUSINESS'S OWN payment link — their Stripe Payment Link, Square
     * checkout, whatever they already use.
     *
     * Deliberately not a checkout we run. Our Stripe account belongs to the
     * operator, so collecting a dentist's deposits through it would put us in
     * the middle of money that isn't ours — holding customer funds on a
     * business's behalf is a regulated thing to do, not a feature flag. Doing
     * it properly means Stripe Connect and each business onboarding its own
     * account. Until then the honest version is: they bring the link, we send
     * it at the right moment, and the money never touches us.
     */
    depositLinkUrl: text("deposit_link_url"),
    // Website chat: the same receptionist — same knowledge, same booking tools —
    // as a chat bubble on the business's own site. Off by default because the
    // endpoint that powers it is public by design (it has to be reachable from
    // somebody else's website), and a public endpoint that spends model tokens
    // should exist only for businesses that asked for it.
    chatWidgetEnabled: boolean("chat_widget_enabled").notNull().default(false),
    // Hash of the admin-chosen edit code. When set, staff (client_viewer) can
    // unlock AI-configuration editing by entering it. Null = staff can't edit.
    editCodeHash: text("edit_code_hash"),
    // Text-message alerts to the owner's alert phone on bookings/leads.
    // On by default; the owner can switch them off in portal Settings.
    smsAlertsEnabled: boolean("sms_alerts_enabled").notNull().default(true),
    // Monday "your week" summary email to the owner email. On by default; the
    // owner can switch it off in portal Settings. (drizzle/manual/0008)
    weeklySummaryEnabled: boolean("weekly_summary_enabled").notNull().default(true),
    // How the business routes calls to the AI. "all_calls" = full receptionist
    // (forward everything); "missed_only" = backup mode via carrier conditional
    // forwarding — the AI answers only what the team misses, and the prompt
    // acknowledges the caller tried a person first.
    answeringMode: text("answering_mode").notNull().default("all_calls"),
    // This business's OWN texting number (E.164, e.g. "+14155550123"), bought in
    // the platform's Twilio account and pasted in by an operator. Null = texts
    // go out from the shared TWILIO_FROM_NUMBER and replies are routed by
    // "who last texted this customer". Set = texts go out from this number and
    // anything texted TO it belongs to this business, no guessing.
    // Migration: drizzle/manual/0009_client_sms_numbers.sql.
    smsNumber: text("sms_number"),
    // AI text replies: when a customer texts, Claude drafts and sends a reply
    // grounded only in this business's services/hours/FAQ, and can check
    // availability / book / reschedule / cancel through the same agent-tool
    // endpoints the phone agent uses. OFF by default like every other
    // automated customer text. (drizzle/manual/0010_ai_text_replies.sql)
    aiTextRepliesEnabled: boolean("ai_text_replies_enabled").notNull().default(false),
    // After the owner replies by hand in a thread, the AI stays quiet in that
    // thread for this many hours.
    aiTextPauseHours: integer("ai_text_pause_hours").notNull().default(12),
    // Missed/dropped-call text-back: when a call ends without a booking because
    // the caller hung up early, the line dropped, or they left mid-booking,
    // text them (templated) offering to finish booking. OFF by default like
    // every automated customer text. (drizzle/manual/0011_missed_call_callbacks.sql)
    missedCallTextsEnabled: boolean("missed_call_texts_enabled").notNull().default(false),
    // Optional: have the AI phone them back instead of texting. Separate switch,
    // and also needs MISSED_CALL_AI_CALLBACKS=on in the environment. Off by default.
    missedCallAiCallbacksEnabled: boolean("missed_call_ai_callbacks_enabled").notNull().default(false),
    // Smart rebooking: when the owner blocks time over booked appointments,
    // let them (and only them, on confirmation) text those customers 2–3 new
    // times and handle the "1 / 2 / 3 / NO" replies. OFF by default.
    // (drizzle/manual/0013_smart_rebooking.sql)
    smartRebookingEnabled: boolean("smart_rebooking_enabled").notNull().default(false),
    ...timestamps,
    ...softDelete,
  },
  (t) => [
    index("clients_org_id_idx").on(t.orgId),
    index("clients_status_idx").on(t.status),
    // One live business per texting number, or inbound routing is ambiguous.
    uniqueIndex("clients_sms_number_idx")
      .on(t.smsNumber)
      .where(sql`${t.smsNumber} is not null and ${t.deletedAt} is null`),
  ],
);

/** Operators and scoped client viewers. Mirrors a Clerk user. */
export const users = pgTable(
  "users",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    clerkUserId: text("clerk_user_id"),
    email: text("email").notNull(),
    role: userRole("role").notNull().default("operator"),
    // client_viewer rows are scoped to exactly one client; operators leave null.
    clientId: uuid("client_id").references((): AnyPgColumn => clients.id, {
      onDelete: "set null",
    }),
    ...timestamps,
    ...softDelete,
  },
  (t) => [
    uniqueIndex("users_clerk_user_id_idx").on(t.clerkUserId),
    index("users_org_id_idx").on(t.orgId),
    index("users_client_id_idx").on(t.clientId),
  ],
);

/** FAQ / knowledge entries the agent answers from. */
export const knowledgeItems = pgTable(
  "knowledge_items",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    question: text("question").notNull(),
    answer: text("answer").notNull(),
    source: knowledgeSource("source").notNull().default("manual"),
    isActive: boolean("is_active").notNull().default(true),
    ...timestamps,
    ...softDelete,
  },
  (t) => [index("knowledge_items_client_id_idx").on(t.clientId)],
);

/** Bookable services. */
export const services = pgTable(
  "services",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    durationMin: integer("duration_min").notNull().default(30),
    priceCents: integer("price_cents"),
    // Optional top of a price range ("$150–$300"). Migration: drizzle/manual/0021_trades_essentials.sql.
    priceMaxCents: integer("price_max_cents"),
    // "Starts at $X": priceCents is a floor, not the price.
    priceFrom: boolean("price_from").notNull().default(false),
    // How many staff can perform this service at the same time. 1 = solo (no
    // overlapping bookings for this service); 3 = up to three simultaneous.
    providerCount: integer("provider_count").notNull().default(1),
    description: text("description"),
    // "Can be done by video": bookings on a connected Google/Microsoft calendar
    // get a Meet/Teams link attached automatically.
    virtualOk: boolean("virtual_ok").notNull().default(false),
    // Where it happens: 'in_person' | 'phone' | 'video'. Kept in step with
    // virtual_ok on every save. Migration: drizzle/manual/0024_meeting_links.sql.
    locationType: text("location_type").notNull().default("in_person"),
    // For video: 'meet' (the calendar's own link — Meet / Teams) or 'zoom'.
    videoProvider: text("video_provider"),
    // How long until this customer is due again. A dental cleaning is 6 months,
    // a fade is 4 weeks, a furnace service is 6 months. Null means "this isn't
    // a repeat service" — a consultation, a one-off repair — and those must
    // never generate a "time for your next visit" text.
    recallIntervalDays: integer("recall_interval_days"),
    // Deposit to hold this slot, in cents. Null = no deposit, which is right
    // for most services. Only worth it where a no-show costs real money.
    depositCents: integer("deposit_cents"),
    isActive: boolean("is_active").notNull().default(true),
    ...timestamps,
    ...softDelete,
  },
  (t) => [index("services_client_id_idx").on(t.clientId)],
);

/** Weekly business hours; drives `is_after_hours` classification. */
export const businessHours = pgTable(
  "business_hours",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    dayOfWeek: integer("day_of_week").notNull(), // 0 = Sunday … 6 = Saturday
    openTime: text("open_time"), // "09:00" (client-local)
    closeTime: text("close_time"), // "17:00"
    isClosed: boolean("is_closed").notNull().default(false),
    ...timestamps,
  },
  (t) => [
    index("business_hours_client_id_idx").on(t.clientId),
    uniqueIndex("business_hours_client_day_idx").on(t.clientId, t.dayOfWeek),
  ],
);

/**
 * Times the business is open on paper but genuinely can't take a booking: the
 * lunch hour, a holiday closure, the boiler being replaced, one person on
 * leave. Weekly open/close hours can't express any of these, so the AI would
 * cheerfully book straight through them.
 *
 * Two shapes share the table, told apart by which columns are set:
 *   recurring — dayOfWeek + startTime/endTime  ("Lunch, Mondays 12:00–13:00")
 *   one-off   — startsAt/endsAt                ("Closed Dec 24–26")
 * `providerId` null blocks the whole business; set blocks only that staff
 * member, leaving the rest of the team bookable.
 */
export const availabilityBlocks = pgTable(
  "availability_blocks",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    providerId: uuid("provider_id").references((): AnyPgColumn => providers.id, {
      onDelete: "cascade",
    }),
    /** For the owner's eyes only — never read to callers. "Lunch", "Thanksgiving". */
    label: text("label").notNull(),
    /** Recurring: 0=Sun…6=Sat, or null meaning every day. Null on one-off rows. */
    dayOfWeek: integer("day_of_week"),
    startTime: text("start_time"), // "12:00", client-local
    endTime: text("end_time"), // "13:00"
    /** One-off window, absolute instants. Null on recurring rows. */
    startsAt: timestamp("starts_at", { withTimezone: true }),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("availability_blocks_client_idx").on(t.clientId),
    index("availability_blocks_provider_idx").on(t.providerId),
  ],
);

/** One row per call. `retell_call_id` is the idempotency key for webhook upserts. */
export const calls = pgTable(
  "calls",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    retellCallId: text("retell_call_id"),
    direction: callDirection("direction").notNull().default("inbound"),
    fromNumber: text("from_number"),
    toNumber: text("to_number"),
    startAt: timestamp("start_at", { withTimezone: true }),
    endAt: timestamp("end_at", { withTimezone: true }),
    durationSec: integer("duration_sec"),
    recordingUrl: text("recording_url"),
    transcript: text("transcript"),
    summary: text("summary"),
    sentiment: callSentiment("sentiment"),
    outcome: callOutcome("outcome"),
    isAfterHours: boolean("is_after_hours").notNull().default(false),
    confidenceFlag: boolean("confidence_flag").notNull().default(false),
    retellCostCents: integer("retell_cost_cents"),
    rawPayload: jsonb("raw_payload"),
    ...timestamps,
    ...softDelete,
  },
  (t) => [
    uniqueIndex("calls_retell_call_id_idx").on(t.retellCallId),
    index("calls_client_id_start_at_idx").on(t.clientId, t.startAt),
    index("calls_outcome_idx").on(t.outcome),
  ],
);

/** Appointments booked during calls (and pushed to the booking provider). */
export const appointments = pgTable(
  "appointments",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    callId: uuid("call_id").references(() => calls.id, { onDelete: "set null" }),
    customerName: text("customer_name"),
    customerPhone: text("customer_phone"),
    // Optional; collected by the web chat. Migration: drizzle/manual/0018_appointment_customer_email.sql.
    customerEmail: text("customer_email"),
    // Where the job is (trades go to the customer). Migration: drizzle/manual/0021_trades_essentials.sql.
    serviceAddress: text("service_address"),
    serviceId: uuid("service_id").references(() => services.id, { onDelete: "set null" }),
    // Staff mode: which team member this appointment is with.
    providerId: uuid("provider_id").references((): AnyPgColumn => providers.id, {
      onDelete: "set null",
    }),
    startAt: timestamp("start_at", { withTimezone: true }).notNull(),
    endAt: timestamp("end_at", { withTimezone: true }),
    status: appointmentStatus("status").notNull().default("booked"),
    externalBookingId: text("external_booking_id"),
    // Video-visit link (Google Meet / Teams) when the service allows video.
    meetingUrl: text("meeting_url"),
    // The Zoom meeting behind meetingUrl, so a cancel or reschedule can update
    // or delete it. Null for Meet / Teams links (those live on the event).
    zoomMeetingId: text("zoom_meeting_id"),
    depositStatus: depositStatus("deposit_status").notNull().default("not_required"),
    // What we asked for, in cents, captured at booking time. Stored on the
    // appointment rather than read back off the service, because a business
    // that changes its deposit next month must not retroactively change what
    // it asked this customer for.
    depositAmountCents: integer("deposit_amount_cents"),
    depositMarkedAt: timestamp("deposit_marked_at", { withTimezone: true }),
    ...timestamps,
    ...softDelete,
  },
  (t) => [
    index("appointments_client_id_start_at_idx").on(t.clientId, t.startAt),
    index("appointments_call_id_idx").on(t.callId),
  ],
);

/**
 * People who wanted a time we couldn't give them.
 *
 * Until now that caller became a lead or nothing at all, and the slot they
 * wanted quietly died when somebody else cancelled it. A cancellation is the
 * most perishable inventory a service business has: Thursday at 2 is worth
 * something on Wednesday and nothing on Friday.
 *
 * The window is stored as a range rather than an exact time on purpose —
 * "sometime next week" and "Thursday afternoon" are both real answers, and a
 * waitlist that only matches exact times matches almost nothing.
 */
export const waitlistEntries = pgTable(
  "waitlist_entries",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    callId: uuid("call_id").references(() => calls.id, { onDelete: "set null" }),
    serviceId: uuid("service_id").references(() => services.id, { onDelete: "set null" }),
    customerName: text("customer_name"),
    customerPhone: text("customer_phone").notNull(),
    /** Earliest time they'd accept. */
    earliestAt: timestamp("earliest_at", { withTimezone: true }).notNull(),
    /** Latest time they'd accept. Past this the entry expires on its own. */
    latestAt: timestamp("latest_at", { withTimezone: true }).notNull(),
    /** Anything they said about the timing, in their words. */
    note: text("note"),
    status: waitlistStatus("status").notNull().default("waiting"),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    /** How many openings we've offered this person. Capped, so a bad week of
     *  cancellations doesn't turn into six texts. */
    notifyCount: integer("notify_count").notNull().default(0),
    ...timestamps,
    ...softDelete,
  },
  (t) => [
    index("waitlist_client_status_idx").on(t.clientId, t.status),
    index("waitlist_client_window_idx").on(t.clientId, t.earliestAt, t.latestAt),
  ],
);

/** Captured non-booking leads (messages). */
export const leads = pgTable(
  "leads",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    callId: uuid("call_id").references(() => calls.id, { onDelete: "set null" }),
    name: text("name"),
    phone: text("phone"),
    reason: text("reason"),
    message: text("message"),
    // Qualification captured on the call, so a person can prioritize follow-up.
    service: text("service"), // what they want
    urgency: text("urgency"), // how soon (e.g. "this week", "ASAP")
    budget: text("budget"), // budget signal, when offered
    serviceAddress: text("service_address"), // where the job is (0020 migration)
    status: leadStatus("status").notNull().default("new"),
    // Set when the person texts back — the human conversation has started, so
    // automated recovery stands down and the owner takes over.
    lastReplyAt: timestamp("last_reply_at", { withTimezone: true }),
    ...timestamps,
    ...softDelete,
  },
  (t) => [index("leads_client_id_idx").on(t.clientId)],
);

/** Alert routing roster: who at the business receives booking/lead/emergency
 *  alerts. The on-duty toggle lets shops route alerts to whoever is actually
 *  holding the phone tonight; with no on-duty contacts, alerts fall back to
 *  the business's owner email / alert phone. */
export const alertContacts = pgTable(
  "alert_contacts",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    email: text("email"),
    phone: text("phone"),
    onDuty: boolean("on_duty").notNull().default(true),
    ...timestamps,
  },
  (t) => [index("alert_contacts_client_id_idx").on(t.clientId)],
);

export type AlertContact = typeof alertContacts.$inferSelect;

/**
 * One business's toll-free texting number and its Toll-Free Verification.
 * Its own table (not clients columns) so the code can deploy before the
 * migration without breaking every page that loads a client.
 * Migration: drizzle/manual/0020_tollfree_texting.sql.
 */
export const clientTollfree = pgTable(
  "client_tollfree",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    /** needs_number | needs_details | submitted | approved | rejected | error */
    status: text("status").notNull().default("needs_number"),
    phoneNumber: text("phone_number"),
    phoneNumberSid: text("phone_number_sid"),
    verificationSid: text("verification_sid"),
    /** Twilio's raw status: PENDING_REVIEW | IN_REVIEW | TWILIO_APPROVED | TWILIO_REJECTED. */
    twilioStatus: text("twilio_status"),
    /** The owner's business details as entered (see lib/tollfree/details.ts). */
    details: jsonb("details").$type<Record<string, string>>(),
    rejectionReason: text("rejection_reason"),
    editAllowed: boolean("edit_allowed"),
    lastError: text("last_error"),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("client_tollfree_client_id_idx").on(t.clientId),
    index("client_tollfree_verification_sid_idx").on(t.verificationSid),
  ],
);

export type ClientTollfree = typeof clientTollfree.$inferSelect;

/** Owner texting switch + quiet hours. No row = defaults. Migration: drizzle/manual/0020_tollfree_texting.sql. */
export const clientTextingPrefs = pgTable("client_texting_prefs", {
  clientId: uuid("client_id")
    .primaryKey()
    .references(() => clients.id, { onDelete: "cascade" }),
  textingEnabled: boolean("texting_enabled").notNull().default(true),
  quietStartHour: smallint("quiet_start_hour").notNull().default(21),
  quietEndHour: smallint("quiet_end_hour").notNull().default(8),
  ...timestamps,
});

/** Automated customer texts held during quiet hours. */
export const smsQueue = pgTable(
  "sms_queue",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    toPhone: text("to_phone").notNull(),
    body: text("body").notNull(),
    log: jsonb("log").$type<{ clientId: string; kind: string; appointmentId?: string | null; leadId?: string | null }>().notNull(),
    sendAfter: timestamp("send_after", { withTimezone: true }).notNull(),
    /** queued | sent | failed | dropped */
    status: text("status").notNull().default("queued"),
    result: text("result"),
    ...timestamps,
  },
  (t) => [index("sms_queue_due_idx").on(t.status, t.sendAfter)],
);

/** SMS opt-outs (STOP), keyed by phone — GLOBAL, because all outbound SMS
 *  shares one Twilio number. Once a number opts out, nothing texts it again. */
export const smsOptOuts = pgTable(
  "sms_opt_outs",
  {
    id: pk(),
    phone: text("phone").notNull(),
    keyword: text("keyword"),
    ...timestamps,
  },
  (t) => [uniqueIndex("sms_opt_outs_phone_idx").on(t.phone)],
);

/**
 * STOP sent to ONE business's own texting number (clients.sms_number).
 *
 * `sms_opt_outs` above stays what it always was: a STOP to the shared number,
 * which speaks for every business on it, so it blocks everyone. A STOP to a
 * business's dedicated number is that customer telling THAT business to stop —
 * Twilio blocks that number at the carrier, and we block that business (from
 * any number, including the shared one if its own number is later removed).
 * `business_phone` records which of our numbers received it.
 * Migration: drizzle/manual/0009_client_sms_numbers.sql.
 */
export const clientSmsOptOuts = pgTable(
  "client_sms_opt_outs",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    /** Normalized digits, same format as sms_opt_outs.phone. */
    phone: text("phone").notNull(),
    businessPhone: text("business_phone"),
    keyword: text("keyword"),
    ...timestamps,
  },
  (t) => [uniqueIndex("client_sms_opt_outs_phone_client_idx").on(t.phone, t.clientId)],
);

/**
 * The language a customer spoke with the AI (per business, per phone), so
 * their confirmation and reminder texts go out in it. Written when the agent
 * books and passes `language`; the latest call wins.
 * Migration: drizzle/manual/0012_customer_languages.sql. Reads and writes are
 * fail-soft, so a deploy that runs before the migration just texts in English.
 */
export const customerLanguages = pgTable(
  "customer_languages",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    /** Normalized digits, same format as sms_opt_outs.phone. */
    phone: text("phone").notNull(),
    /** One of LANGUAGE_OPTIONS codes (lib/languages.ts), e.g. "es". */
    language: text("language").notNull(),
    ...timestamps,
  },
  (t) => [uniqueIndex("customer_languages_client_phone_idx").on(t.clientId, t.phone)],
);

/**
 * Proof of texting consent, one row per yes.
 *
 * The privacy policy has promised this record since it was written — "the fact
 * that you consented on the call and when" — while the actual consent lived
 * for milliseconds as a tool-call argument and was gone. If a customer ever
 * disputes a text, this row (when, on which call, under which wording) is the
 * business's whole defense; without it the recorded promise pointed at nothing.
 *
 * `wording` pins the version of the question the agent asked, because consent
 * is to a specific ask — if the registered script ever changes, old rows still
 * say what those people actually agreed to.
 */
/**
 * Receipts for consequential actions — who did what, to which business, when.
 *
 * The pattern this closes: something goes wrong on a phone line, and the
 * question "who changed the handoff mode last Tuesday?" has no answer because
 * the change was a row UPDATE and the previous value is simply gone. Rows
 * here are written best-effort and never read on any hot path; they exist to
 * be grepped after the fact, which is the whole job of a receipt.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: pk(),
    /** Null for platform-level events with no single business. */
    clientId: uuid("client_id").references(() => clients.id, { onDelete: "set null" }),
    /** User id, or "system" / "webhook:stripe" style tags for machine actors. */
    actor: text("actor").notNull(),
    /** Dotted verb, e.g. "handoff.set", "trial.comped", "call.outbound_placed". */
    action: text("action").notNull(),
    /** What changed — old/new values, targets, message text. Shape varies by action. */
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    ...timestamps,
  },
  (t) => [index("audit_log_client_id_idx").on(t.clientId), index("audit_log_created_at_idx").on(t.createdAt)],
);

export type AuditEntry = typeof auditLog.$inferSelect;

export const smsConsents = pgTable(
  "sms_consents",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    /** E.164 of the number that consented. */
    phone: text("phone").notNull(),
    /** The call it happened on, when we have it — the recording is the receipt. */
    callId: uuid("call_id").references(() => calls.id, { onDelete: "set null" }),
    /** Which consent script was in force, e.g. "booking-v1". */
    wording: text("wording").notNull(),
    ...timestamps,
  },
  (t) => [index("sms_consents_client_id_idx").on(t.clientId), index("sms_consents_phone_idx").on(t.phone)],
);

export type SmsConsent = typeof smsConsents.$inferSelect;

/** Appointment reminder log: one row per call/text reminder a business sends a
 *  customer about an upcoming appointment, so the portal can show exactly when
 *  each customer was pinged (and whether it went through). */
export const reminders = pgTable(
  "reminders",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    appointmentId: uuid("appointment_id").references(() => appointments.id, {
      onDelete: "set null",
    }),
    // Set when the outreach is a follow-up to a captured lead (vs. an appointment).
    leadId: uuid("lead_id").references(() => leads.id, { onDelete: "set null" }),
    channel: reminderChannel("channel").notNull(),
    kind: reminderKind("kind").notNull().default("other"),
    status: reminderStatus("status").notNull().default("queued"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    error: text("error"),
    // Twilio's message SID. "Sent" below means Twilio ACCEPTED the message —
    // the carrier can still bounce it minutes later, and without this id the
    // status callback that says so has no row to correct. A reminder marked
    // sent that was never delivered is the quietest possible failure.
    providerSid: text("provider_sid"),
    ...timestamps,
  },
  (t) => [
    index("reminders_client_id_idx").on(t.clientId),
    index("reminders_appointment_id_idx").on(t.appointmentId),
    index("reminders_lead_id_idx").on(t.leadId),
  ],
);

/**
 * Every text between a business and one of its customers, both directions —
 * the record behind the portal's Messages inbox.
 *
 * `reminders` logs THAT a text went out (kind, status) but never what it said,
 * and inbound replies used to exist only as an email to the owner plus an
 * audit row. This table is the conversation itself: one row per message, so an
 * owner can see "we sent the confirmation → they replied 'can we do 3pm?'".
 *
 * Tenant-owned like everything else: every read scopes by `client_id`. The
 * customer is keyed by `customer_phone` (normalized digits, see
 * normalizePhone), so "(415) 555-0100" and "+14155550100" are one thread.
 *
 * `provider_sid` is Twilio's MessageSid. It's unique so a webhook replay (or
 * the same outbound logged twice) can never create a duplicate row; NULLs are
 * allowed for outbound sends where Twilio returned no sid (a failed send).
 *
 * `read_at` only means anything on inbound rows: null = the owner hasn't opened
 * the thread since it arrived.
 */
export const smsMessages = pgTable(
  "sms_messages",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    direction: smsDirection("direction").notNull(),
    /** Normalized digits of the customer's number (e.g. "14155550100"). */
    customerPhone: text("customer_phone").notNull(),
    /** The business-side number: `To` on inbound, our sending number on outbound. */
    businessPhone: text("business_phone"),
    body: text("body").notNull(),
    status: smsMessageStatus("status").notNull(),
    /**
     * What the message was. Outbound: the reminder kind that sent it
     * ("appointment_reminder", "recall", "lead_followup", ...). Inbound:
     * "reply", or the compliance keyword class ("opt_out", "opt_in", "help").
     */
    kind: text("kind"),
    providerSid: text("provider_sid"),
    appointmentId: uuid("appointment_id").references(() => appointments.id, {
      onDelete: "set null",
    }),
    leadId: uuid("lead_id").references(() => leads.id, { onDelete: "set null" }),
    error: text("error"),
    readAt: timestamp("read_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("sms_messages_provider_sid_idx").on(t.providerSid),
    index("sms_messages_client_phone_created_idx").on(t.clientId, t.customerPhone, t.createdAt),
    index("sms_messages_client_created_idx").on(t.clientId, t.createdAt),
    index("sms_messages_customer_phone_idx").on(t.customerPhone),
  ],
);

/**
 * Per-conversation AI state for AI text replies (one row per business +
 * customer, created lazily). Absent row = defaults (AI may reply if the
 * business turned the feature on). (drizzle/manual/0010_ai_text_replies.sql)
 */
export const smsThreads = pgTable(
  "sms_threads",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    /** Normalized digits, same key as sms_messages.customer_phone. */
    customerPhone: text("customer_phone").notNull(),
    /** True = the AI does not reply in this thread until someone resumes it. */
    aiPaused: boolean("ai_paused").notNull().default(false),
    /** 'owner' (Pause AI button) or 'handoff:<reason>' (the AI stood down). */
    aiPausedReason: text("ai_paused_reason"),
    aiPausedAt: timestamp("ai_paused_at", { withTimezone: true }),
    /** Owner replies before this instant no longer count toward the auto-pause. */
    aiResumedAt: timestamp("ai_resumed_at", { withTimezone: true }),
    /** Short claim so two texts arriving together can't produce two AI replies. */
    aiBusyUntil: timestamp("ai_busy_until", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex("sms_threads_client_phone_idx").on(t.clientId, t.customerPhone)],
);

/**
 * Missed/dropped-call callbacks: one row per call we considered (unique
 * call_id = idempotent across Retell webhook replays and the sweep cron).
 * (drizzle/manual/0011_missed_call_callbacks.sql)
 */
export const callCallbacks = pgTable(
  "call_callbacks",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    callId: uuid("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    /** Normalized digits of the caller ("14155550100"). */
    customerPhone: text("customer_phone").notNull(),
    /** 'hung_up_early' | 'dropped' | 'abandoned_booking' */
    reason: text("reason").notNull(),
    /** 'pending' | 'sent' | 'skipped' | 'failed' */
    status: text("status").notNull().default("pending"),
    skipReason: text("skip_reason"),
    /** 'sms' | 'ai_call' */
    channel: text("channel"),
    sendAfter: timestamp("send_after", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    /** Retell call id when the AI phoned them back. */
    retellCallId: text("retell_call_id"),
    error: text("error"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("call_callbacks_call_id_idx").on(t.callId),
    index("call_callbacks_client_phone_idx").on(t.clientId, t.customerPhone, t.createdAt),
    index("call_callbacks_status_send_after_idx").on(t.status, t.sendAfter),
  ],
);

/**
 * Smart rebooking offers: "we need to move your appointment — reply 1, 2 or 3".
 * One live offer per appointment (partial unique index on status = 'sent').
 * (drizzle/manual/0013_smart_rebooking.sql)
 */
export const rebookOffers = pgTable(
  "rebook_offers",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    appointmentId: uuid("appointment_id")
      .notNull()
      .references(() => appointments.id, { onDelete: "cascade" }),
    /** Normalized digits of the customer's number ("14155550100"). */
    customerPhone: text("customer_phone").notNull(),
    /** The offered times, in order: [{ startAt, endAt }] (ISO). */
    slots: jsonb("slots").$type<{ startAt: string; endAt: string }[]>().notNull().default([]),
    /**
     * 'sent' (waiting on a reply) | 'rescheduled' | 'cancelled' | 'needs_owner'
     * | 'skipped' (never sent — see skip_reason) | 'failed' | 'expired'
     */
    status: text("status").notNull(),
    skipReason: text("skip_reason"),
    /** The replacement appointment, when they picked a time. */
    newAppointmentId: uuid("new_appointment_id").references(() => appointments.id, {
      onDelete: "set null",
    }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    /** The portal user who confirmed the send. */
    createdBy: text("created_by"),
    ...timestamps,
  },
  (t) => [
    index("rebook_offers_client_phone_idx").on(t.clientId, t.customerPhone, t.status),
    index("rebook_offers_appointment_idx").on(t.appointmentId),
    uniqueIndex("rebook_offers_one_live_per_appt_idx")
      .on(t.appointmentId)
      .where(sql`${t.status} = 'sent'`),
  ],
);

/**
 * Web push subscriptions: one row per browser/device an owner turned phone
 * notifications on from (Settings → Alerts). The endpoint is the push
 * service's URL for that device and is globally unique; p256dh/auth are the
 * keys the payload is encrypted to. Rows are deleted when the push service
 * says the subscription is gone (404/410) or the owner turns it off.
 * (drizzle/manual/0017_push_subscriptions.sql)
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    /** Shown in Settings so an owner can tell "iPhone" from "work laptop". */
    userAgent: text("user_agent"),
    notifyTexts: boolean("notify_texts").notNull().default(true),
    notifyBookings: boolean("notify_bookings").notNull().default(true),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    /** Consecutive non-fatal send failures; reset on success. */
    failureCount: integer("failure_count").notNull().default(0),
    lastError: text("last_error"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("push_subscriptions_endpoint_idx").on(t.endpoint),
    index("push_subscriptions_client_idx").on(t.clientId),
    index("push_subscriptions_user_idx").on(t.userId),
  ],
);


/** Outbound notification log (`recipient` instead of reserved word `to`). */
export const notifications = pgTable(
  "notifications",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    type: notificationType("type").notNull(),
    channel: notificationChannel("channel").notNull(),
    recipient: text("recipient").notNull(),
    payload: jsonb("payload"),
    status: notificationStatus("status").notNull().default("queued"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [index("notifications_client_id_idx").on(t.clientId)],
);

/**
 * Weekly summary email ledger: one row per business per ISO week. The unique
 * (client_id, week_key) index is what stops a retried or overlapping cron run
 * from emailing a business twice in the same week. (drizzle/manual/0008)
 */
export const weeklySummarySends = pgTable(
  "weekly_summary_sends",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    /** ISO week of the run, e.g. "2026-W40". */
    weekKey: text("week_key").notNull(),
    recipient: text("recipient").notNull(),
    /** 'sending' | 'sent' | 'skipped' | 'failed' — only failed/skipped may be retried that week. */
    status: text("status").notNull().default("sending"),
    stats: jsonb("stats"),
    error: text("error"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex("weekly_summary_sends_client_week_idx").on(t.clientId, t.weekKey)],
);

export type WeeklySummarySend = typeof weeklySummarySends.$inferSelect;

/** Stripe subscription mirror (one active per client). */
export const subscriptions = pgTable(
  "subscriptions",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    stripeCustomerId: text("stripe_customer_id"),
    stripeSubscriptionId: text("stripe_subscription_id"),
    plan: text("plan"),
    monthlyPriceCents: integer("monthly_price_cents"),
    setupFeeCents: integer("setup_fee_cents"),
    status: subscriptionStatus("status"),
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
    // Set when Stripe collected a real payment (amount_paid > 0). A 100%-off
    // promo can leave status = 'active' with this still null — those accounts
    // are not treated as paying. Migration: drizzle/manual/0022_subscription_first_paid_at.sql.
    firstPaidAt: timestamp("first_paid_at", { withTimezone: true }),
    ...timestamps,
    ...softDelete,
  },
  (t) => [
    uniqueIndex("subscriptions_client_id_idx").on(t.clientId),
    index("subscriptions_stripe_customer_idx").on(t.stripeCustomerId),
  ],
);

/** Prompt iteration history ("it improves"). */
export const agentVersions = pgTable(
  "agent_versions",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    promptSnapshot: text("prompt_snapshot").notNull(),
    knowledgeSnapshot: jsonb("knowledge_snapshot"),
    publishedBy: uuid("published_by").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    publishedAt: timestamp("published_at", { withTimezone: true }).notNull().defaultNow(),
    notes: text("notes"),
    ...timestamps,
  },
  (t) => [
    index("agent_versions_client_id_idx").on(t.clientId),
    uniqueIndex("agent_versions_client_version_idx").on(t.clientId, t.version),
  ],
);

/** Webhook idempotency + audit. Unique (source, external_id) dedupes replays. */
export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: pk(),
    source: webhookSource("source").notNull(),
    externalId: text("external_id"),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload"),
    status: webhookStatus("status").notNull().default("received"),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("webhook_events_source_external_idx").on(t.source, t.externalId),
    index("webhook_events_status_idx").on(t.status),
  ],
);

/* ------------------------------ agentic layer ---------------------------- */

/** One record per agent execution (nightly improve, QA batch, per-call extract).
 *  The observe→decide→act loop's audit trail. */
export const agentRuns = pgTable(
  "agent_runs",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    kind: agentRunKind("kind").notNull(),
    status: agentRunStatus("status").notNull().default("running"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** Counters + notes: calls reviewed, suggestions drafted, critic rejections, etc. */
    stats: jsonb("stats"),
    error: text("error"),
    ...timestamps,
  },
  (t) => [index("agent_runs_client_kind_idx").on(t.clientId, t.kind)],
);

/** A drafted improvement awaiting human approval — "Your AI learned 3 things this
 *  week." Nothing ships to a live phone line without a person clicking approve. */
export const agentSuggestions = pgTable(
  "agent_suggestions",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    runId: uuid("run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    type: suggestionType("type").notNull(),
    /** knowledge: proposed Q/A pair. */
    question: text("question"),
    answer: text("answer"),
    /** guidance: a line to append to the agent's behavioral guidance. */
    guidance: text("guidance"),
    /** Why the agent believes this helps, in owner-readable language. */
    rationale: text("rationale").notNull(),
    /** { callIds: string[], excerpt?: string } — the transcript moments that triggered it. */
    evidence: jsonb("evidence"),
    status: suggestionStatus("status").notNull().default("proposed"),
    reviewedBy: uuid("reviewed_by").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [index("agent_suggestions_client_status_idx").on(t.clientId, t.status)],
);

/** Structured post-call extraction: intent, entities, spam, and a ready-to-send
 *  follow-up draft. Turns each call into an action. */
export const callInsights = pgTable(
  "call_insights",
  {
    id: pk(),
    callId: uuid("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    intent: text("intent"),
    /** { service?, requestedDate?, budget?, name?, phone? } */
    entities: jsonb("entities"),
    isSpam: boolean("is_spam").notNull().default(false),
    followUpChannel: text("follow_up_channel"),
    followUpSubject: text("follow_up_subject"),
    followUpDraft: text("follow_up_draft"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("call_insights_call_id_idx").on(t.callId),
    index("call_insights_client_id_idx").on(t.clientId),
  ],
);

/**
 * Questions a caller asked that the AI couldn't answer from what it knew — one
 * row per call the post-call extraction checked (so the row is the
 * denominator, and `questions` empty means "checked, nothing missed").
 *
 * Written by the same per-call extraction pass as call_insights (no extra
 * model call). Its own table rather than a call_insights column so the code can
 * ship before the migration without breaking extraction: writes and reads here
 * are fail-soft.
 */
export const callKnowledgeGaps = pgTable(
  "call_knowledge_gaps",
  {
    id: pk(),
    callId: uuid("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    /** Short, generalized questions (no names/numbers). Empty = none missed. */
    questions: jsonb("questions").$type<string[]>().notNull().default([]),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("call_knowledge_gaps_call_id_idx").on(t.callId),
    index("call_knowledge_gaps_client_created_idx").on(t.clientId, t.createdAt),
  ],
);

/**
 * Send claims: the database-level "this exact text has already been taken"
 * ledger for scheduled SMS. Vercel crons are at-least-once and the cron
 * schedules overlap (a retry, two schedules, a slow run still going when the
 * next fires), and every sender used to read "has this been sent?" and then
 * send — so two runs both saw "no" and both texted. A row here is inserted
 * with ON CONFLICT DO NOTHING *before* the send; only the run whose insert
 * succeeds may send. Its own table, written fail-open, so the code can ship
 * before the migration. (drizzle/manual/0025_sms_send_claims.sql)
 */
export const smsSendClaims = pgTable("sms_send_claims", {
  /** e.g. "appointment_reminder:<appointmentId>:<startAt>" */
  key: text("key").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** QA supervisor output: per-call grade + flags feeding the operator review
 *  queue and the nightly improvement loop. */
export const callGrades = pgTable(
  "call_grades",
  {
    id: pk(),
    callId: uuid("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    runId: uuid("run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    /** 1 (bad) – 5 (great). */
    score: integer("score").notNull(),
    /** e.g. ["missed_booking", "wrong_hours", "caller_frustrated", "compliance_risk"] */
    flags: jsonb("flags"),
    complianceRisk: boolean("compliance_risk").notNull().default(false),
    coachingNote: text("coaching_note"),
    status: gradeStatus("status").notNull().default("open"),
    reviewedBy: uuid("reviewed_by").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("call_grades_call_id_idx").on(t.callId),
    index("call_grades_client_status_idx").on(t.clientId, t.status),
  ],
);

/* --------------------------------- relations ----------------------------- */
export const organizationsRelations = relations(organizations, ({ many }) => ({
  clients: many(clients),
  users: many(users),
}));

/** Staff mode: a named team member who takes appointments and shifts. */
export const providers = pgTable(
  "providers",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Matches a portal user's login email → that user sees "my day" for this provider.
    email: text("email"),
    phone: text("phone"),
    // On the clock right now: gets alerts, is bookable "today".
    onClock: boolean("on_clock").notNull().default(false),
    isActive: boolean("is_active").notNull().default(true),
    ...timestamps,
    ...softDelete,
  },
  (t) => [index("providers_client_id_idx").on(t.clientId)],
);

export const providersRelations = relations(providers, ({ one, many }) => ({
  client: one(clients, { fields: [providers.clientId], references: [clients.id] }),
  appointments: many(appointments),
}));

export const clientsRelations = relations(clients, ({ one, many }) => ({
  organization: one(organizations, {
    fields: [clients.orgId],
    references: [organizations.id],
  }),
  viewers: many(users),
  knowledgeItems: many(knowledgeItems),
  providers: many(providers),
  services: many(services),
  businessHours: many(businessHours),
  availabilityBlocks: many(availabilityBlocks),
  calls: many(calls),
  appointments: many(appointments),
  leads: many(leads),
  reminders: many(reminders),
  notifications: many(notifications),
  subscription: one(subscriptions),
  agentVersions: many(agentVersions),
}));

export const usersRelations = relations(users, ({ one }) => ({
  organization: one(organizations, { fields: [users.orgId], references: [organizations.id] }),
  client: one(clients, { fields: [users.clientId], references: [clients.id] }),
}));

export const knowledgeItemsRelations = relations(knowledgeItems, ({ one }) => ({
  client: one(clients, { fields: [knowledgeItems.clientId], references: [clients.id] }),
}));

export const servicesRelations = relations(services, ({ one, many }) => ({
  client: one(clients, { fields: [services.clientId], references: [clients.id] }),
  appointments: many(appointments),
}));

export const businessHoursRelations = relations(businessHours, ({ one }) => ({
  client: one(clients, { fields: [businessHours.clientId], references: [clients.id] }),
}));

export const availabilityBlocksRelations = relations(availabilityBlocks, ({ one }) => ({
  client: one(clients, { fields: [availabilityBlocks.clientId], references: [clients.id] }),
  provider: one(providers, {
    fields: [availabilityBlocks.providerId],
    references: [providers.id],
  }),
}));

export const callsRelations = relations(calls, ({ one, many }) => ({
  client: one(clients, { fields: [calls.clientId], references: [clients.id] }),
  appointments: many(appointments),
  leads: many(leads),
}));

export const appointmentsRelations = relations(appointments, ({ one, many }) => ({
  client: one(clients, { fields: [appointments.clientId], references: [clients.id] }),
  call: one(calls, { fields: [appointments.callId], references: [calls.id] }),
  service: one(services, { fields: [appointments.serviceId], references: [services.id] }),
  provider: one(providers, { fields: [appointments.providerId], references: [providers.id] }),
  reminders: many(reminders),
}));

export const remindersRelations = relations(reminders, ({ one }) => ({
  client: one(clients, { fields: [reminders.clientId], references: [clients.id] }),
  appointment: one(appointments, {
    fields: [reminders.appointmentId],
    references: [appointments.id],
  }),
  lead: one(leads, { fields: [reminders.leadId], references: [leads.id] }),
}));

export const waitlistEntriesRelations = relations(waitlistEntries, ({ one }) => ({
  client: one(clients, { fields: [waitlistEntries.clientId], references: [clients.id] }),
  call: one(calls, { fields: [waitlistEntries.callId], references: [calls.id] }),
  service: one(services, { fields: [waitlistEntries.serviceId], references: [services.id] }),
}));

export const leadsRelations = relations(leads, ({ one }) => ({
  client: one(clients, { fields: [leads.clientId], references: [clients.id] }),
  call: one(calls, { fields: [leads.callId], references: [calls.id] }),
}));

export const subscriptionsRelations = relations(subscriptions, ({ one }) => ({
  client: one(clients, { fields: [subscriptions.clientId], references: [clients.id] }),
}));

export const agentVersionsRelations = relations(agentVersions, ({ one }) => ({
  client: one(clients, { fields: [agentVersions.clientId], references: [clients.id] }),
  publisher: one(users, { fields: [agentVersions.publishedBy], references: [users.id] }),
}));

export const agentRunsRelations = relations(agentRuns, ({ one, many }) => ({
  client: one(clients, { fields: [agentRuns.clientId], references: [clients.id] }),
  suggestions: many(agentSuggestions),
  grades: many(callGrades),
}));

export const agentSuggestionsRelations = relations(agentSuggestions, ({ one }) => ({
  client: one(clients, { fields: [agentSuggestions.clientId], references: [clients.id] }),
  run: one(agentRuns, { fields: [agentSuggestions.runId], references: [agentRuns.id] }),
  reviewer: one(users, { fields: [agentSuggestions.reviewedBy], references: [users.id] }),
}));

export const callInsightsRelations = relations(callInsights, ({ one }) => ({
  call: one(calls, { fields: [callInsights.callId], references: [calls.id] }),
  client: one(clients, { fields: [callInsights.clientId], references: [clients.id] }),
}));

export const callKnowledgeGapsRelations = relations(callKnowledgeGaps, ({ one }) => ({
  call: one(calls, { fields: [callKnowledgeGaps.callId], references: [calls.id] }),
  client: one(clients, { fields: [callKnowledgeGaps.clientId], references: [clients.id] }),
}));

export const callGradesRelations = relations(callGrades, ({ one }) => ({
  call: one(calls, { fields: [callGrades.callId], references: [calls.id] }),
  client: one(clients, { fields: [callGrades.clientId], references: [clients.id] }),
  run: one(agentRuns, { fields: [callGrades.runId], references: [agentRuns.id] }),
  reviewer: one(users, { fields: [callGrades.reviewedBy], references: [users.id] }),
}));

/* ----------------------------- inferred types ---------------------------- */
export type Organization = typeof organizations.$inferSelect;
export type NewOrganization = typeof organizations.$inferInsert;
export type Client = typeof clients.$inferSelect;
export type NewClient = typeof clients.$inferInsert;
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type KnowledgeItem = typeof knowledgeItems.$inferSelect;
export type NewKnowledgeItem = typeof knowledgeItems.$inferInsert;
export type Service = typeof services.$inferSelect;
export type Provider = typeof providers.$inferSelect;
export type NewService = typeof services.$inferInsert;
export type BusinessHour = typeof businessHours.$inferSelect;
export type NewBusinessHour = typeof businessHours.$inferInsert;
export type Call = typeof calls.$inferSelect;
export type NewCall = typeof calls.$inferInsert;
export type Appointment = typeof appointments.$inferSelect;
export type NewAppointment = typeof appointments.$inferInsert;
export type Lead = typeof leads.$inferSelect;
export type NewLead = typeof leads.$inferInsert;
export type WaitlistEntry = typeof waitlistEntries.$inferSelect;
export type NewWaitlistEntry = typeof waitlistEntries.$inferInsert;
export type Reminder = typeof reminders.$inferSelect;
export type NewReminder = typeof reminders.$inferInsert;
export type SmsMessageRow = typeof smsMessages.$inferSelect;
export type SmsThreadRow = typeof smsThreads.$inferSelect;
export type CallCallbackRow = typeof callCallbacks.$inferSelect;
/**
 * Shared attempt counters for guess-able secrets (staff edit code, trial code,
 * comp code): lib/rate-limit-shared.ts. One row per throttle key, counted with
 * an atomic upsert so every serverless instance sees the same number.
 * Migration: drizzle/manual/0025_rate_limit_buckets.sql.
 */
export const rateLimitBuckets = pgTable(
  "rate_limit_buckets",
  {
    key: text("key").primaryKey(),
    count: integer("count").notNull().default(0),
    resetAt: timestamp("reset_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("rate_limit_buckets_reset_at_idx").on(t.resetAt)],
);

export type RebookOfferRow = typeof rebookOffers.$inferSelect;
export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;
export type NewSmsMessageRow = typeof smsMessages.$inferInsert;
export type Notification = typeof notifications.$inferSelect;
export type NewNotification = typeof notifications.$inferInsert;
export type Subscription = typeof subscriptions.$inferSelect;
export type NewSubscription = typeof subscriptions.$inferInsert;
export type AgentVersion = typeof agentVersions.$inferSelect;
export type NewAgentVersion = typeof agentVersions.$inferInsert;
export type WebhookEvent = typeof webhookEvents.$inferSelect;
export type NewWebhookEvent = typeof webhookEvents.$inferInsert;

export type AgentRun = typeof agentRuns.$inferSelect;
export type NewAgentRun = typeof agentRuns.$inferInsert;
export type AgentSuggestion = typeof agentSuggestions.$inferSelect;
export type NewAgentSuggestion = typeof agentSuggestions.$inferInsert;
export type CallInsight = typeof callInsights.$inferSelect;
export type NewCallInsight = typeof callInsights.$inferInsert;
export type CallKnowledgeGap = typeof callKnowledgeGaps.$inferSelect;
export type CallGrade = typeof callGrades.$inferSelect;
export type NewCallGrade = typeof callGrades.$inferInsert;
export type SmsOptOut = typeof smsOptOuts.$inferSelect;

export type ClientStatus = (typeof clientStatus.enumValues)[number];
export type CallOutcome = (typeof callOutcome.enumValues)[number];
export type UserRole = (typeof userRole.enumValues)[number];
export type SuggestionStatus = (typeof suggestionStatus.enumValues)[number];

export type AvailabilityBlock = typeof availabilityBlocks.$inferSelect;
export type NewAvailabilityBlock = typeof availabilityBlocks.$inferInsert;
