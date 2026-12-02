"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { clients } from "@/db/schema";
import { requireClientEditor } from "@/lib/auth-guard";
import { assertClientInOrg } from "@/lib/data/clients";
import { getClientSetupStatus } from "@/lib/data/setup";
import { checkSetupReadiness } from "@/lib/agents/setup-check";
import { logger } from "@/lib/logger";
import { REVIEWABLE_STEPS, type ReviewableStep } from "@/lib/setup-steps";
import { markSetupReviewed } from "@/lib/data/setup-review";
import { ensureTollfreeNumberSafely } from "@/lib/provision";
import { type ActionState } from "./types";

/**
 * Owner says "I'm done" → re-derive the checklist, run the AI readiness check,
 * and only then mark setup complete (hides the overview checklist; it stays
 * available under Settings → Setup).
 */
export async function finishSetupAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const guard = await requireClientEditor(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  const user = guard.user;
  await assertClientInOrg(user.orgId, clientId);

  const status = await getClientSetupStatus(clientId);
  const missing = status.steps.filter((s) => !s.done);
  if (missing.length > 0) {
    return {
      ok: false,
      error: `Not quite — still open: ${missing.map((s) => s.label.toLowerCase()).join(", ")}.`,
    };
  }

  // The reviewer's findings are ADVICE, not a gate. Every mechanical step is
  // done by this point — the AI has a number, hours, a calendar and a greeting,
  // and it will answer the phone correctly. "Your consultation has no price" is
  // worth knowing and worth ignoring; refusing to let someone finish over it
  // told them they'd failed when they'd actually succeeded.
  const check = await checkSetupReadiness(clientId);
  const notes = check.issues.slice(0, 6);

  const existing = await db.query.clients.findFirst({
    where: (c, { eq: e }) => e(c.id, clientId),
    columns: { setupFlags: true },
  });
  await db
    .update(clients)
    .set({
      setupCompletedAt: new Date(),
      setupFlags: { ...(existing?.setupFlags ?? {}), reviewNotes: notes },
    })
    .where(eq(clients.id, clientId));

  logger.info("setup.finished", { clientId, aiChecked: check.checked, notes: notes.length });
  // Setup is done: if the business has already paid (subscription active, not
  // just trialing), this is when its toll-free texting number gets bought
  // (once). Trialing or unpaid → no-op; the Stripe webhook does it when the
  // first payment goes through. After the response, never blocking.
  after(() => ensureTollfreeNumberSafely(clientId, "setup"));
  revalidatePath("/portal", "layout");
  return {
    ok: true,
    message: notes.length
      ? `Setup complete — you're ready for live calls. The AI also left ${notes.length === 1 ? "a suggestion" : `${notes.length} suggestions`} below, none of them blocking.`
      : check.checked
        ? "Setup complete — the AI reviewed everything and you're ready for live calls. You can revisit setup anytime under Settings."
        : "Setup complete — you're ready for live calls. You can revisit setup anytime under Settings.",
  };
}

/** Manual checklist flags: skip calendar / confirm phone forwarding. */
export async function setSetupFlagAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const flag = String(formData.get("flag") ?? "");
  const value = String(formData.get("value") ?? "") === "true";
  const guard = await requireClientEditor(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  const user = guard.user;
  await assertClientInOrg(user.orgId, clientId);
  if (flag.startsWith("reviewed:")) {
    const key = flag.slice("reviewed:".length) as ReviewableStep;
    if (!REVIEWABLE_STEPS.includes(key)) return { ok: false, error: "Unknown setting." };
    await markSetupReviewed(clientId, key);
    revalidatePath("/portal", "layout");
    return { ok: true, message: "Thanks — marked as checked." };
  }
  if (flag === "featuresReviewed") {
    // Merge just this key so a concurrent write to another flag isn't clobbered.
    await db
      .update(clients)
      .set({ setupFlags: sql`${clients.setupFlags} || jsonb_build_object('featuresReviewed', ${value}::boolean)` })
      .where(eq(clients.id, clientId));
    revalidatePath("/portal", "layout");
    return {
      ok: true,
      message: value
        ? "Got it. You can change any feature anytime in Settings → Features."
        : "Features step reopened.",
    };
  }
  if (flag !== "calendarSkipped" && flag !== "forwardingDone") {
    return { ok: false, error: "Unknown setting." };
  }

  // Merge just this key (not read-modify-write) so a forwarding test finishing
  // at the same moment isn't clobbered. Switching forwarding OFF also forgets
  // when it was last proven: that proof no longer describes the line.
  await db
    .update(clients)
    .set({
      setupFlags:
        flag === "forwardingDone" && !value
          ? sql`(coalesce(${clients.setupFlags}, '{}'::jsonb) || jsonb_build_object('forwardingDone', false)) - 'forwardingVerifiedAt'`
          : sql`coalesce(${clients.setupFlags}, '{}'::jsonb) || jsonb_build_object(${flag}::text, ${value}::boolean)`,
    })
    .where(eq(clients.id, clientId));
  revalidatePath("/portal", "layout");
  return {
    ok: true,
    message:
      flag === "calendarSkipped"
        ? value
          ? "Skipped for now — your AI takes messages instead of booking. Connect a calendar anytime to unlock live booking."
          : "Calendar step reopened."
        : value
          ? "Forwarding is marked on. Tap Test my forwarding to make sure calls really reach your AI."
          : "Forwarding is marked off here. To stop forwarding at your phone company too, dial the turn-off code shown on this page from your business phone.",
  };
}

/** Reopen the checklist on the overview (from Settings → Setup). */
export async function reopenSetupAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const guard = await requireClientEditor(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  const user = guard.user;
  await assertClientInOrg(user.orgId, clientId);

  const existing = await db.query.clients.findFirst({
    where: eq(clients.id, clientId),
    columns: { setupFlags: true },
  });
  // Brings back a finished checklist AND one hidden with "Hide for now".
  const flags = { ...(existing?.setupFlags ?? {}) };
  delete flags.checklistHiddenAt;
  await db
    .update(clients)
    .set({ setupCompletedAt: null, setupFlags: flags })
    .where(eq(clients.id, clientId));
  revalidatePath("/portal", "layout");
  return { ok: true, message: "Setup checklist is back on your Overview." };
}

/**
 * "Hide for now": take the unfinished checklist off the Overview without
 * pretending setup is done. Nothing else changes — progress keeps tracking
 * real data, and it's one click to bring back from Settings → Setup.
 */
export async function hideSetupChecklistAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const guard = await requireClientEditor(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  await assertClientInOrg(guard.user.orgId, clientId);

  const existing = await db.query.clients.findFirst({
    where: eq(clients.id, clientId),
    columns: { setupFlags: true },
  });
  await db
    .update(clients)
    .set({
      setupFlags: { ...(existing?.setupFlags ?? {}), checklistHiddenAt: new Date().toISOString() },
    })
    .where(eq(clients.id, clientId));
  revalidatePath("/portal", "layout");
  return {
    ok: true,
    message: "Hidden. You can bring the checklist back anytime from Settings → Setup.",
  };
}

/**
 * Clear the AI's setup suggestions. They're optional by definition, so a
 * business that has read them and decided otherwise should be able to put them
 * away for good rather than living with a permanent nag.
 */
export async function dismissReviewNotesAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const guard = await requireClientEditor(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  await assertClientInOrg(guard.user.orgId, clientId);

  const existing = await db.query.clients.findFirst({
    where: (c, { eq: e }) => e(c.id, clientId),
    columns: { setupFlags: true },
  });
  await db
    .update(clients)
    .set({ setupFlags: { ...(existing?.setupFlags ?? {}), reviewNotes: [] } })
    .where(eq(clients.id, clientId));

  revalidatePath("/portal", "layout");
  return { ok: true, message: "Dismissed." };
}

/**
 * "I've updated it": put away the call-forwarding notice (forwarding-change.ts)
 * without waiting for a forwarding test. The notice also clears on its own once
 * "Test my forwarding" passes after the change.
 */
export async function dismissForwardingChangeAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const guard = await requireClientEditor(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  await assertClientInOrg(guard.user.orgId, clientId);

  await db
    .update(clients)
    .set({
      setupFlags: sql`case when ${clients.setupFlags} ? 'forwardingChange'
        then jsonb_set(${clients.setupFlags}, '{forwardingChange,dismissedAt}', to_jsonb(${new Date().toISOString()}::text))
        else ${clients.setupFlags} end`,
    })
    .where(eq(clients.id, clientId));
  revalidatePath("/portal", "layout");
  return { ok: true, message: "Got it." };
}
