"use server";

import { revalidatePath } from "next/cache";
import { audit } from "@/lib/data/audit";
import { requireClientEditor } from "@/lib/auth-guard";
import { assertClientInOrg, getClientByIdUnsafe } from "@/lib/data/clients";
import { getClientLead } from "@/lib/data/leads";
import { createReminder } from "@/lib/data/reminders";
import { getRetellClient } from "@/lib/retell";
import { outboundAgent, placeCallErrorMessage } from "@/lib/retell-outbound";
import { withRequiredDisclosure } from "@/lib/prompt";
import { planAccessFor, UPGRADE_MESSAGES } from "@/lib/plan-access";
import { withinTextingHours } from "@/lib/appointment-messages";
import { env, integrations } from "@/lib/env";
import { toE164, formatPhone } from "@/lib/format";
import { logger } from "@/lib/logger";
import { aiCallBlockMessage, aiCallBlockReason } from "@/lib/voice-call-gate";
import { type ActionState } from "./types";

/**
 * Have the AI ring a lead back.
 *
 * The only "Call" this product had opened the operating system's phone handler
 * — which on a laptop is a dialog asking to launch an app that mostly isn't
 * there, and which never placed a call under any circumstances. It was a
 * gesture at calling, not calling.
 *
 * This actually dials, from the business's own number, using the agent the
 * business already trained. The call is logged against the lead so the portal
 * stops claiming nobody has been in touch.
 */
export async function callLeadWithAiAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const leadId = String(formData.get("leadId") ?? "");

  const guard = await requireClientEditor(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  await assertClientInOrg(guard.user.orgId, clientId);

  // Platform kill switch for outbound AI voice. aiCallbackAllowed() also
  // requires the business's automatic missed-call callback switch, which this
  // button must not: an owner can ring one lead back without turning on
  // automatic callbacks for every missed call. SMS consent is also not a
  // gate here — hasSmsConsent covers texts, and the SMS follow-up path
  // already tells the owner to call instead when that consent is missing.
  if (!env.MISSED_CALL_AI_CALLBACKS) {
    return { ok: false, error: "AI phone call-backs aren't available yet." };
  }

  if (!integrations.retell()) {
    return { ok: false, error: "Calling isn't connected yet." };
  }

  const lead = await getClientLead(clientId, leadId);
  if (!lead) return { ok: false, error: "Lead not found." };

  const to = toE164(lead.phone ?? "");
  if (!to) {
    return { ok: false, error: "There's no number on this lead we can dial." };
  }

  const client = await getClientByIdUnsafe(clientId);
  if (!client) return { ok: false, error: "Business not found." };

  if (!(await planAccessFor(client)).has("outbound_ai_calls")) {
    return { ok: false, error: UPGRADE_MESSAGES.outbound_ai_calls };
  }

  // An AI-voiced call is a robocall: never ring someone who opted out (STOP or
  // a plain-language request) or whom the business blocked.
  const block = await aiCallBlockReason(client, to);
  if (block) return { ok: false, error: aiCallBlockMessage(block) };

  // Your AI calls from your number, so their phone shows the business they
  // rang — and a callback to it reaches the receptionist rather than nothing.
  const from = toE164(client.retellPhoneNumber ?? "");
  if (!from) {
    return {
      ok: false,
      error: "Your AI doesn't have a phone number yet, so it can't place calls. Activate it first.",
    };
  }

  if (!client.retellAgentId) {
    return { ok: false, error: "Build your receptionist first — there's nothing to place the call yet." };
  }

  // A robot ringing someone at 6am on the business's behalf is worse than not
  // ringing them at all. Same civilized window the texts use.
  if (!withinTextingHours(new Date(), client.timezone)) {
    return {
      ok: false,
      error: "It's outside calling hours where you are (9 AM–8 PM). Try again in the morning.",
    };
  }

  // The agent's prompt is written for answering, so left alone it would open a
  // call it just PLACED with "thanks for calling". Overriding the first
  // utterance reframes the whole conversation: the model sees itself mid-call
  // having already said it's ringing them back, and behaves accordingly.
  const firstName = (lead.name ?? "").trim().split(/\s+/)[0];
  const about = lead.service?.trim() || lead.reason?.trim();
  // An AI placing a call to a consumer says so in its first sentence, and the
  // recording notice rides along when enabled — same guarantee as inbound.
  const beginMessage = withRequiredDisclosure(
    `Hi${firstName ? ` ${firstName}` : ""}, this is ${client.agentName?.trim() || "the assistant"}, the AI assistant for ${client.name}, calling back` +
      (about ? ` about the ${about.toLowerCase()} you asked about` : " — you called us earlier") +
      `. Is now an okay time?`,
    { businessName: client.name, recording: client.recordingDisclosureEnabled },
  );

  try {
    const call = await getRetellClient().call.createPhoneCall({
      from_number: from,
      to_number: to,
      ...outboundAgent(client.retellAgentId),
      agent_override: { retell_llm: { begin_message: beginMessage, start_speaker: "agent" } },
      // Read back by the post-call pipeline; also how this call is told apart
      // from one the customer placed.
      metadata: { clientId, leadId, direction: "outbound", placedBy: guard.user.id },
    });
    logger.info("outbound.lead_call.placed", { clientId, leadId, callId: call.call_id });
    void audit({
      clientId,
      actor: guard.user.id,
      action: "call.outbound_placed",
      detail: { leadId, to, retellCallId: call.call_id },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("outbound.lead_call.failed", { clientId, leadId, error: message });
    return { ok: false, error: placeCallErrorMessage(err) };
  }

  // Logged as contact, because it is: their phone is ringing right now.
  await createReminder(clientId, {
    leadId,
    channel: "call",
    status: "sent",
    sentAt: new Date(),
    error: null,
  });
  revalidatePath("/portal/leads");

  return { ok: true, message: `Calling ${formatPhone(to)} now — it'll ring in a few seconds.` };
}
