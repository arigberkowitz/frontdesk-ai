"use server";

import { revalidatePath } from "next/cache";
import { requireClientEditor, requireOperator, withEffectiveRole } from "@/lib/auth-guard";
import { agentConfigSchema, emptyToNull } from "@/lib/validation";
import { assertClientInOrg, getClient, updateClient } from "@/lib/data/clients";
import { createAgentVersion } from "@/lib/data/agent-versions";
import { agentPlanOptions, applyClientEdit, buildPromptForClient, withSyncNote } from "@/lib/agent-publish";
import { DEFAULT_VOICE_ID, updateAgentVoice } from "@/lib/retell";
import { integrations } from "@/lib/env";
import { clientMayActivate } from "@/lib/data/trial";
import { OWNER_PHONE_ERROR, runProvision } from "@/lib/provision";
import { type ActionState, fieldErrorsOf } from "./types";
import { isUsableVoiceId, UNUSABLE_VOICE_ERROR } from "@/config/voice";

export async function saveAgentConfigAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const user = await requireOperator();
  const clientId = String(formData.get("clientId") ?? "");
  const parsed = agentConfigSchema.safeParse({
    greeting: formData.get("greeting"),
    agentName: formData.get("agentName"),
    voiceId: formData.get("voiceId"),
    escalationNumber: formData.get("escalationNumber"),
    recordingDisclosureEnabled: formData.get("recordingDisclosureEnabled") !== null,
    recordingDisclosureLine: formData.get("recordingDisclosureLine"),
    agentGuidance: formData.get("agentGuidance"),
    bookingInstructions: formData.get("bookingInstructions"),
  });
  if (!parsed.success) return { ok: false, fieldErrors: fieldErrorsOf(parsed.error) };

  await assertClientInOrg(user.orgId, clientId);
  const existing = await getClient(user.orgId, clientId);
  const d = parsed.data;
  const newVoiceId = emptyToNull(d.voiceId);
  if (newVoiceId && !isUsableVoiceId(newVoiceId)) {
    return { ok: false, fieldErrors: { voiceId: [UNUSABLE_VOICE_ERROR] } };
  }
  await updateClient(user.orgId, clientId, {
    greeting: emptyToNull(d.greeting),
    agentName: emptyToNull(d.agentName),
    voiceId: newVoiceId,
    escalationNumber: emptyToNull(d.escalationNumber),
    recordingDisclosureEnabled: d.recordingDisclosureEnabled,
    recordingDisclosureLine: emptyToNull(d.recordingDisclosureLine),
    agentGuidance: emptyToNull(d.agentGuidance),
    bookingInstructions: emptyToNull(d.bookingInstructions),
  });

  // Push a voice change straight to the live Retell agent — a DB-only save would
  // otherwise leave the provisioned agent on its old voice until the next
  // re-provision. (Mirrors the client-portal voice picker.)
  let voiceError: string | null = null;
  if (
    existing?.retellAgentId &&
    integrations.retell() &&
    newVoiceId !== existing.voiceId
  ) {
    try {
      await updateAgentVoice(existing.retellAgentId, newVoiceId || DEFAULT_VOICE_ID, existing.languages);
    } catch (err) {
      voiceError = err instanceof Error ? err.message : "unknown";
    }
  }

  // Greeting, name, guidance, booking rules and the disclosure all live in the
  // published prompt — push them now. Never call runProvision from a save: that
  // path can buy a phone number.
  const sync = await applyClientEdit(user, clientId);
  if (voiceError) {
    return {
      ok: false,
      error: withSyncNote(
        `Saved, but updating the live agent's voice failed: ${voiceError}.`,
        sync,
      ),
      data: { sync },
    };
  }
  return { ok: true, message: withSyncNote("Saved.", sync), data: { sync } };
}

/**
 * Shared provisioning core: create/update the Retell LLM + agent + number and
 * snapshot a version (§B2/B5). Used by both the operator dashboard and the
 * self-serve client portal — each wraps this with its own auth guard.
 */
/** Operator dashboard: create or update the Retell agent + number (§B2/B5). */
export async function provisionAgentAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const user = await requireOperator();
  const clientId = String(formData.get("clientId") ?? "");
  return runProvision(user, clientId);
}

const OWNER_PROVISION_UNAVAILABLE =
  "We couldn't switch your receptionist on just now. Try again in a little while, or message us from Settings → Help.";
const OPERATOR_ONLY_PROVISION_ERRORS = new Set([
  "Client not found.",
  "Connect Retell first — add RETELL_API_KEY to your environment.",
]);

/**
 * Client portal: a self-serve business owner activates / re-syncs their own AI
 * receptionist. Guarded by tenant access; read-only client viewers can't provision.
 */
export async function provisionAgentPortalAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const guard = await requireClientEditor(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  // An "operator" of a self-serve business workspace (the legacy signup
  // bootstrap) is that business's owner, not the platform operator: they get
  // the owner's plan / number gates, not the operator's bypass.
  const user = await withEffectiveRole(guard.user);
  // Self-serve owners sign up as client_admin (they're a client of the house
  // agency, not an operator) — they MUST be able to activate their own AI, or
  // the whole signup funnel dead-ends here. Unlocked staff (client_viewer with
  // an edit cookie) can tune content but not provision infrastructure.
  if (user.role !== "operator" && user.role !== "client_admin") {
    return { ok: false, error: "Only the business owner can activate the receptionist." };
  }
  await assertClientInOrg(user.orgId, clientId);
  // Owners activate once a plan or an approved free trial is in place —
  // otherwise anyone who signed up could provision real phone infrastructure.
  if (user.role !== "operator" && !(await clientMayActivate(clientId))) {
    return {
      ok: false,
      error:
        "Activation unlocks with a plan or an approved free trial — enter your trial code on this page, or contact us.",
    };
  }
  const result = await runProvision(user, clientId);
  // runProvision speaks to operators (it can name missing config); owners get
  // a plain sentence instead. The cause is already in the server log.
  if (user.role !== "operator" && !result.ok && result.error && OPERATOR_ONLY_PROVISION_ERRORS.has(result.error)) {
    return { ok: false, error: OWNER_PROVISION_UNAVAILABLE };
  }
  const data = result.data as { phoneNumber?: string | null; phoneError?: string | null } | undefined;
  if (user.role !== "operator" && data?.phoneError) {
    return { ...result, data: { ...data, phoneError: OWNER_PHONE_ERROR } };
  }
  return result;
}

/**
 * Manual retry: push the current prompt (and speech settings) to the live
 * receptionist, then snapshot a version. Saves already do this automatically;
 * this is the "Retry" control when that push failed. Never provisions a
 * number.
 */
export async function publishAgentAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const user = await requireOperator();
  const clientId = String(formData.get("clientId") ?? "");
  const notes = String(formData.get("notes") ?? "").trim();
  const client = await getClient(user.orgId, clientId);
  if (!client) return { ok: false, error: "Client not found." };

  const sync = await applyClientEdit(user, clientId);
  if (sync === "failed") {
    return {
      ok: false,
      error: "We couldn't update the live receptionist just now. Try again in a minute.",
      data: { sync },
    };
  }
  if (sync === "not_provisioned") {
    return {
      ok: false,
      error: "This business doesn't have a live receptionist yet.",
      data: { sync },
    };
  }

  const prompt = buildPromptForClient(client, await agentPlanOptions(client));
  await createAgentVersion(clientId, {
    promptSnapshot: prompt,
    knowledgeSnapshot: client.knowledgeItems,
    publishedBy: user.id,
    notes: notes || "Retry sync",
  });
  revalidatePath(`/clients/${clientId}`);
  return { ok: true, message: "Live receptionist is up to date.", data: { sync } };
}
