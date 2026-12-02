"use server";

import { revalidatePath } from "next/cache";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { clients } from "@/db/schema";
import { audit } from "@/lib/data/audit";
import { requireClientEditor } from "@/lib/auth-guard";
import { assertClientInOrg } from "@/lib/data/clients";
import { applyClientEdit, withSyncNote } from "@/lib/agent-publish";
import { cleanLinkUrl, type CallerLinkSettings } from "@/lib/caller-links";
import { type ActionState } from "./types";

const FIELDS = [
  ["bookingUrl", "Booking link"],
  ["photoUrl", "Photo upload link"],
  ["intakeUrl", "Intake form link"],
] as const;

/**
 * Settings → Phone & AI → "Links your AI can text": the booking, photo-upload
 * and intake-form links the AI may text a caller mid-call (after the caller
 * says yes). Saved in setup_flags (no migration) and pushed to the live agent,
 * which only gets the send_caller_link tool once at least one link exists.
 */
export async function setCallerLinksAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const links: CallerLinkSettings = {};
  const fieldErrors: Record<string, string[]> = {};
  for (const [key, label] of FIELDS) {
    const raw = String(formData.get(key) ?? "").trim();
    if (!raw) continue;
    const url = cleanLinkUrl(raw);
    if (!url) {
      fieldErrors[key] = [`${label} must be a full https:// web address.`];
      continue;
    }
    links[key] = url;
  }
  if (Object.keys(fieldErrors).length) return { ok: false, fieldErrors };

  const guard = await requireClientEditor(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  await assertClientInOrg(guard.user.orgId, clientId);

  const client = await db.query.clients.findFirst({
    where: eq(clients.id, clientId),
    columns: { setupFlags: true },
  });
  const next = { ...(client?.setupFlags ?? {}) };
  if (Object.keys(links).length) next.callerLinks = links;
  else delete next.callerLinks;
  await db.update(clients).set({ setupFlags: next }).where(eq(clients.id, clientId));
  void audit({
    clientId,
    actor: guard.user.id,
    action: "caller_links.set",
    detail: { kinds: Object.keys(links) },
  });
  const sync = await applyClientEdit(guard.user, clientId);
  revalidatePath("/portal/settings", "layout");
  return {
    ok: true,
    message: withSyncNote(
      Object.keys(links).length
        ? "Saved. Your AI can now text these links when a caller asks and says yes."
        : "Links removed. Your AI won't offer to text a link.",
      sync,
    ),
  };
}
