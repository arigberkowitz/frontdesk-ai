import { authorizeAgentTool } from "@/lib/agent-tools-auth";
import { toE164 } from "@/lib/format";
import { getCallByRetellId } from "@/lib/data/calls";
import { upsertLeadForCall } from "@/lib/data/leads";
import { notifyOwnerLead } from "@/lib/notify";
import { leadAlertDeferredToRecap } from "@/lib/call-recap";
import { emitWebhook } from "@/lib/webhooks-emit";
import { after } from "next/server";
import { recordSmsConsent } from "@/lib/data/sms-consents";
import { normalizeCustomerLanguage } from "@/lib/languages";
import { planAccessFor } from "@/lib/plan-access";
import { quoteConsentAskOn, quoteConsentWordingFor } from "@/lib/revenue/quote-consent";
import { messageConsentWordingFor, parseTextConsentAsks } from "@/lib/text-consent-asks";
import { parseSettings as parseQuoteSettings } from "@/lib/revenue/quote-followup";
import { logger } from "@/lib/logger";
import { cleanConflictCheck, withConflictCheck } from "@/lib/vertical-intake";

export const runtime = "nodejs";

export async function POST(req: Request): Promise<Response> {
  const auth = await authorizeAgentTool(req);
  if (!auth.ok) return auth.response;
  const { client, args, retellCallId, channel } = auth;

  // Normalize the number the moment it arrives. A message whose phone field
  // holds "four one five..." or a half-heard string is a lead the business
  // cannot chase, and it looks identical to a good one in the list.
  const spokenPhone = String(args.phone ?? "").trim();
  const phone = toE164(spokenPhone);
  if (spokenPhone && !phone) {
    return Response.json({
      message:
        "I want to make sure they can reach you — could you read me the number one digit at a time?",
    });
  }

  // An emergency is flagged by the AI (take_message emergency: true) or said
  // in so many words. Either way the owner hears about it NOW, not when the
  // call ends — a burst pipe at 2am can't wait for the recap.
  const emergency = args.emergency === true || String(args.emergency ?? "") === "true";
  const urgencyArg = String(args.urgency ?? "").trim();

  // Law office: the other party the caller named, kept with the message so the
  // firm sees it where it already reads the lead.
  const conflictCheck = cleanConflictCheck(args.conflict_check, client.industry);

  const callRow = retellCallId ? await getCallByRetellId(client.id, retellCallId) : null;
  // Saved on the live call, idempotently (see upsertLeadForCall): the message
  // exists whether or not Retell's after-call summary ever arrives, and a
  // repeated take_message refines it instead of filing a duplicate.
  const { lead, created, escalated } = await upsertLeadForCall(client.id, {
    callId: callRow?.id ?? null,
    name: String(args.name ?? "").trim() || null,
    phone,
    reason: String(args.reason ?? "").trim() || null,
    message: withConflictCheck(String(args.message ?? "").trim() || null, conflictCheck),
    service: String(args.service ?? "").trim() || null,
    urgency: emergency ? (urgencyArg ? `EMERGENCY — ${urgencyArg}` : "EMERGENCY") : urgencyArg || null,
    budget: String(args.budget ?? "").trim() || null,
    serviceAddress: String(args.service_address ?? "").trim().slice(0, 300) || null,
    status: "new",
  });

  // "Can we text you about your quote?" (quote-consent.ts). Only on a phone
  // call, only when the AI says the caller clearly said yes, and only when the
  // owner's switches allow the ask RIGHT NOW (Pro + quote follow-up + ask on).
  // A stale prompt from before the owner switched it off records nothing.
  const textConsent = args.text_consent === true || String(args.text_consent ?? "") === "true";
  if (textConsent && phone && channel === "voice") {
    const access = await planAccessFor(client).catch(() => null);
    const askOn = quoteConsentAskOn({
      planAllows: access ? access.has("quote_followup") : false,
      settings: parseQuoteSettings(client.setupFlags),
    });
    if (askOn) {
      await recordSmsConsent({
        clientId: client.id,
        phone,
        callId: callRow?.id ?? null,
        wording: quoteConsentWordingFor(normalizeCustomerLanguage(String(args.language ?? "")) ?? null),
      });
    } else {
      logger.info("agent-tools.message.quote_consent_ignored", { clientId: client.id });
    }
  }

  // "Can we text you about your message?" (text-consent-asks.ts). Same rules
  // as the quote ask: voice only, a clear yes, and the owner's switch on now.
  const messageYes = args.message_text_consent === true || String(args.message_text_consent ?? "") === "true";
  if (messageYes && phone && channel === "voice") {
    if (parseTextConsentAsks(client.setupFlags).message) {
      await recordSmsConsent({
        clientId: client.id,
        phone,
        callId: callRow?.id ?? null,
        wording: messageConsentWordingFor(normalizeCustomerLanguage(String(args.language ?? "")) ?? null),
      });
    } else {
      logger.info("agent-tools.message.message_consent_ignored", { clientId: client.id });
    }
  }

  // On a phone call, the alert waits for the call to end: the call recap
  // (lib/call-recap.ts) then sends ONE alert with who called, what they want,
  // urgency and a suggested reply — instead of a bare "New message" now and a
  // second email later. Web chat (no call to recap) still alerts right away.
  // Emergencies skip the wait: alerted immediately (text + email); the recap
  // still follows with the full call summary.
  // A repeated take_message for a message we've already alerted about is not a
  // second alert — unless it has just become an emergency.
  if (emergency) {
    if (created || escalated) await notifyOwnerLead(client, lead, { emergency: true });
  } else if (created && !leadAlertDeferredToRecap({ channel, call: callRow ?? null })) {
    await notifyOwnerLead(client, lead);
  }

  // The caller is still on the line, so this goes after the response. A CRM
  // that is slow, or down, must never become dead air on a phone call.
  if (created) {
    after(() =>
      emitWebhook(client.id, "lead.created", {
        leadId: lead.id,
        name: lead.name,
        phone: lead.phone,
        reason: lead.reason,
        message: lead.message,
        service: lead.service,
        urgency: lead.urgency,
        budget: lead.budget,
        serviceAddress: lead.serviceAddress,
        emergency,
        callId: lead.callId,
        createdAt: lead.createdAt.toISOString(),
      }),
    );
  }

  return Response.json({
    success: true,
    message: emergency
      ? "Done — the team has been alerted right now and someone will call you back as soon as possible. If anyone is in danger, hang up and call 911."
      : "Got it — I've passed your message along and someone will follow up shortly.",
  });
}
