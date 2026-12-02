"use server";

import { revalidatePath } from "next/cache";
import { languagesFromForm, parseLanguages, serializeLanguages } from "@/lib/languages";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { clients, users, type NewClient } from "@/db/schema";
import {
  assertClientAccess,
  OWNER_ONLY_ERROR,
  requireClientEditor,
  userIsClientOwner,
} from "@/lib/auth-guard";
import { ownerOnlyFieldsIn } from "@/lib/team-rules";
import { toE164 } from "@/lib/format";
import { assertClientInOrg, getClientByIdUnsafe, updateClient } from "@/lib/data/clients";
import { applyClientEdit, withSyncNote } from "@/lib/agent-publish";
import { notifier } from "@/lib/notifier";
import { logger } from "@/lib/logger";
import { type ActionState } from "./types";

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * Save the business's own settings from the portal: display name, timezone, and
 * where booking / message alerts should go (owner email + alert phone). Each
 * card submits only its own fields, so we patch just what was sent.
 */
export async function savePortalProfileAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const guard = await requireClientEditor(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  const user = guard.user;
  await assertClientInOrg(user.orgId, clientId);

  // Where alerts go (and the live-transfer number) is owner-only. The edit
  // code unlocks AI settings for staff, not this.
  if (ownerOnlyFieldsIn(formData).length > 0 && !userIsClientOwner(user, clientId)) {
    return { ok: false, error: OWNER_ONLY_ERROR };
  }

  const patch: Partial<NewClient> = {};

  if (formData.has("name")) {
    const name = String(formData.get("name") ?? "").trim();
    if (!name) return { ok: false, fieldErrors: { name: ["Business name is required"] } };
    if (name.length > 120) return { ok: false, fieldErrors: { name: ["Keep it under 120 characters"] } };
    patch.name = name;
  }
  if (formData.has("address")) {
    const address = String(formData.get("address") ?? "").trim();
    if (address.length > 300) return { ok: false, fieldErrors: { address: ["Keep it under 300 characters"] } };
    patch.address = address || null;
  }
  if (formData.has("howToFindUs")) {
    const note = String(formData.get("howToFindUs") ?? "").trim();
    if (note.length > 200) return { ok: false, fieldErrors: { howToFindUs: ["Keep it under 200 characters"] } };
    patch.howToFindUs = note || null;
  }
  if (formData.has("timezone")) {
    const tz = String(formData.get("timezone") ?? "").trim();
    if (tz) patch.timezone = tz;
  }
  if (formData.has("primaryLanguage")) {
    // Settings → Phone & AI: the opening language plus any others the AI may switch to.
    patch.languages = languagesFromForm(formData.get("primaryLanguage"), formData.getAll("extraLanguages"));
  } else if (formData.has("languages")) {
    patch.languages = serializeLanguages(parseLanguages(String(formData.get("languages") ?? "")));
  }
  if (formData.has("ownerEmail")) {
    const email = String(formData.get("ownerEmail") ?? "").trim();
    if (email && !EMAIL_RE.test(email)) {
      return { ok: false, fieldErrors: { ownerEmail: ["Enter a valid email"] } };
    }
    patch.ownerEmail = email || null;
  }
  if (formData.has("alertPhone")) {
    const phone = String(formData.get("alertPhone") ?? "").trim();
    if (phone.length > 40) return { ok: false, fieldErrors: { alertPhone: ["That doesn't look right"] } };
    // The transfer loop: their forwarded line points at the AI, so transferring
    // a caller there sends the call straight back to the AI and the caller never
    // reaches a person. It's an easy mistake — the forwarded line is the number
    // most people think of as "our phone" — and it fails silently on live calls,
    // so refuse it here rather than let them find out from an angry customer.
    if (phone) {
      const existing = await db.query.clients.findFirst({
        where: (c, { eq: e }) => e(c.id, clientId),
        columns: { forwardingNumber: true },
      });
      const bare = (s: string) => s.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
      const fwd = existing?.forwardingNumber ? bare(existing.forwardingNumber) : "";
      if (fwd && bare(phone) === fwd) {
        return {
          ok: false,
          fieldErrors: {
            alertPhone: [
              "That's the line you forwarded to your AI — transferring a caller there would send them right back to the AI. Use a mobile or a direct line instead.",
            ],
          },
        };
      }
    }
    // Store E.164 or reject. Retell's transfer tool demands it, and a number
    // that reaches provisioning malformed fails the whole publish.
    if (phone) {
      const e164 = toE164(phone);
      if (!e164) {
        return {
          ok: false,
          fieldErrors: {
            alertPhone: [
              "That doesn't look like a full phone number — include the area code, like (415) 555-0100.",
            ],
          },
        };
      }
      patch.escalationNumber = e164;
    } else {
      patch.escalationNumber = null;
    }
  }
  if (formData.has("humanHandoffEnabled")) {
    patch.humanHandoffEnabled = String(formData.get("humanHandoffEnabled")) === "on";
  }
  if (formData.has("humanHoursNote")) {
    const note = String(formData.get("humanHoursNote") ?? "").trim();
    if (note.length > 200) return { ok: false, fieldErrors: { humanHoursNote: ["Keep it under 200 characters"] } };
    patch.humanHoursNote = note || null;
  }
  if (formData.has("outboundRecoveryEnabled")) {
    patch.outboundRecoveryEnabled = String(formData.get("outboundRecoveryEnabled")) === "on";
  }
  if (formData.has("smsAlertsEnabled")) {
    patch.smsAlertsEnabled = String(formData.get("smsAlertsEnabled")) === "on";
  }
  if (formData.has("weeklySummaryEnabled")) {
    patch.weeklySummaryEnabled = String(formData.get("weeklySummaryEnabled")) === "on";
  }

  // Daily briefing lives in setup_flags (jsonb, no migration). Merge just this
  // key so a concurrent write to another flag isn't clobbered.
  let briefingSaved = false;
  if (formData.has("dailyBriefingEnabled")) {
    const on = String(formData.get("dailyBriefingEnabled")) === "on";
    await db
      .update(clients)
      .set({ setupFlags: sql`${clients.setupFlags} || jsonb_build_object('dailyBriefing', ${on}::boolean)` })
      .where(eq(clients.id, clientId));
    briefingSaved = true;
  }
  if (formData.has("morningUnbookedTextEnabled")) {
    const on = String(formData.get("morningUnbookedTextEnabled")) === "on";
    await db
      .update(clients)
      .set({ setupFlags: sql`${clients.setupFlags} || jsonb_build_object('morningUnbookedText', ${on}::boolean)` })
      .where(eq(clients.id, clientId));
    briefingSaved = true;
  }
  if (formData.has("dayRecapTextEnabled")) {
    const on = String(formData.get("dayRecapTextEnabled")) === "on";
    await db
      .update(clients)
      .set({ setupFlags: sql`${clients.setupFlags} || jsonb_build_object('dayRecapText', ${on}::boolean)` })
      .where(eq(clients.id, clientId));
    briefingSaved = true;
  }

  if (Object.keys(patch).length === 0) {
    if (briefingSaved) {
      revalidatePath("/portal", "layout");
      return { ok: true, message: "Saved." };
    }
    return { ok: false, error: "Nothing to save." };
  }

  // Renaming the business must not leave a stale name inside the spoken
  // greeting ("thanks for calling Your Business…"). If the saved greeting
  // mentions the old name — or the starter placeholder — rewrite it.
  if (patch.name) {
    const existing = await getClientByIdUnsafe(clientId);
    if (existing?.greeting) {
      let greeting = existing.greeting;
      if (existing.name !== patch.name && greeting.includes(existing.name)) {
        greeting = greeting.replaceAll(existing.name, patch.name);
      }
      if (greeting.includes("Your business")) {
        greeting = greeting.replaceAll("Your business", patch.name);
      }
      if (greeting !== existing.greeting) patch.greeting = greeting;
    }
  }

  await updateClient(user.orgId, clientId, patch);
  // Business name lives in the agent prompt, so keep the live agent in sync.
  const sync = await applyClientEdit(user, clientId);
  revalidatePath("/portal/settings", "layout");
  return { ok: true, message: withSyncNote("Saved.", sync) };
}

/**
 * Resolve where a portal "contact support" message should land:
 *   1. An explicit SUPPORT_EMAIL inbox, if configured.
 *   2. The workspace operator (agency owner) — the human who manages this client.
 *   3. Platform support (super admin) as a last resort.
 * Never the sender themselves (a self-serve owner shouldn't email their own inbox).
 */
async function resolveSupportRecipient(orgId: string, senderEmail: string): Promise<string | null> {
  const explicit = (process.env.SUPPORT_EMAIL ?? "").trim();
  if (explicit) return explicit;

  const ops = await db.query.users.findMany({
    where: and(eq(users.orgId, orgId), eq(users.role, "operator"), isNull(users.deletedAt)),
    orderBy: (u, { asc }) => [asc(u.createdAt)],
  });
  const other = ops.find((o) => o.email && o.email.toLowerCase() !== senderEmail.toLowerCase());
  if (other?.email) return other.email;

  const fallback = (process.env.SUPER_ADMIN_EMAILS ?? "arigberkowitz@gmail.com")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)[0];
  return fallback ?? null;
}

function esc(s: string): string {
  return s.replace(/[<>&]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&amp;"));
}

/**
 * "Get help" form in the portal: emails the workspace operator / support a
 * question or issue from the business owner, with the sender + business in the body.
 */
export async function contactSupportAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const user = await assertClientAccess(clientId);
  await assertClientInOrg(user.orgId, clientId);

  const subject = String(formData.get("subject") ?? "").trim();
  const message = String(formData.get("message") ?? "").trim();
  if (!message) return { ok: false, fieldErrors: { message: ["Tell us what's going on"] } };
  if (message.length > 4000) return { ok: false, fieldErrors: { message: ["That's a bit long — keep it under 4000 characters"] } };

  const client = await getClientByIdUnsafe(clientId);
  const business = client?.name ?? "a client";
  const to = await resolveSupportRecipient(user.orgId, user.email);
  if (!to) return { ok: false, error: "Support contact isn't set up yet — please try again later." };

  const subjectLine = subject ? `Portal help: ${subject}` : `Portal help from ${business}`;
  const lines = [
    `<strong>From:</strong> ${esc(user.email)}`,
    `<strong>Business:</strong> ${esc(business)}`,
    subject ? `<strong>Subject:</strong> ${esc(subject)}` : "",
    "",
    ...message.split("\n").map((l) => esc(l) || "&nbsp;"),
  ].filter((l) => l !== "");

  const result = await notifier.sendEmail({
    to,
    subject: subjectLine,
    html: `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;font-size:15px;line-height:1.5">
  ${lines.map((l) => `<p style="margin:0 0 6px">${l}</p>`).join("\n  ")}
  <p style="color:#999;font-size:12px;margin-top:18px">Sent from the FrontDesk AI client portal · reply to ${esc(user.email)}</p>
</div>`,
    text: `From: ${user.email}\nBusiness: ${business}\n${subject ? `Subject: ${subject}\n` : ""}\n${message}`,
  });

  if (result.skipped) {
    logger.warn("portal.support.email_skipped", { clientId, reason: "resend unset" });
    return { ok: false, error: "Email isn't connected yet, so we couldn't send that. Please reach out directly." };
  }
  if (!result.ok) return { ok: false, error: "Couldn't send your message — please try again." };
  return { ok: true };
}
