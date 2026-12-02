import { authorizeAgentTool } from "@/lib/agent-tools-auth";
import { env } from "@/lib/env";
import { toE164 } from "@/lib/format";
import { getCallByRetellId } from "@/lib/data/calls";
import { recordSmsConsent } from "@/lib/data/sms-consents";
import { isOptedOut } from "@/lib/data/sms-optouts";
import { getTextingPrefs } from "@/lib/data/texting-prefs";
import { notifier } from "@/lib/notifier";
import { decideText } from "@/lib/texting-policy";
import { normalizeCustomerLanguage } from "@/lib/languages";
import {
  availableCallerLinks,
  CALLER_LINK_KINDS,
  linkConsentWordingFor,
  linkTextBody,
  type CallerLinkKind,
} from "@/lib/caller-links";
import { logger } from "@/lib/logger";

export const runtime = "nodejs";

/**
 * "Text me that link" (send_caller_link): the AI texts the caller ONE link the
 * owner configured, mid-call.
 *
 * Every gate here is a decision, not a request (a prompt is only a request):
 *  - phone calls only, and only the number the caller is calling FROM (the
 *    signed, Retell-verified caller ID). Never a number the model typed in, so
 *    a confused or manipulated model can't text a stranger on the owner's
 *    behalf. No caller ID (withheld/anonymous) → no text.
 *  - the caller clearly agreed to THIS text (`caller_agreed`); the receipt is
 *    stored as link-v1, which covers only this one text.
 *  - the link must be one the owner configured (never a URL from the model).
 *  - an opted-out number is never texted; the platform switch (SMS_ENABLED),
 *    the business's texting switch and quiet hours are all honoured.
 *  - one text per call per kind (idempotency key), so a retried tool call or a
 *    chatty model can't send the same link twice.
 * Every refusal tells the model what to say instead, so the caller is never
 * left waiting on a text that isn't coming.
 */
export async function POST(req: Request): Promise<Response> {
  const auth = await authorizeAgentTool(req);
  if (!auth.ok) return auth.response;
  const { client, args, retellCallId, channel, call } = auth;

  const refuse = (reason: string, message: string) => {
    logger.info("agent-tools.send_link.refused", { clientId: client.id, reason });
    return Response.json({ sent: false, message });
  };

  if (channel !== "voice" || !retellCallId) {
    return refuse("not_voice", "Links can only be texted during a phone call. Tell them you'll have the team follow up.");
  }

  const kind = String(args.kind ?? "").trim() as CallerLinkKind;
  if (!CALLER_LINK_KINDS.includes(kind)) {
    return refuse("bad_kind", "I don't have that kind of link. Offer to have the team follow up instead.");
  }
  const url = availableCallerLinks(client.setupFlags, client.websiteUrl)[kind];
  if (!url) {
    return refuse("no_link", "I don't have a link for that. Offer to have the team follow up instead.");
  }

  const agreed = args.caller_agreed === true || String(args.caller_agreed ?? "") === "true";
  if (!agreed) {
    return refuse(
      "no_consent",
      "The caller hasn't said yes to a text yet. Ask the text question first, and only send it after a clear yes.",
    );
  }

  const to = toE164(call.fromNumber);
  if (!to) {
    return refuse(
      "no_caller_id",
      "I can't see the number they're calling from, so I can't text them. Tell them that, and offer to have the team follow up.",
    );
  }

  if (!env.SMS_ENABLED) {
    return refuse("texting_not_approved", "Texting isn't available right now. Offer to have the team follow up instead.");
  }

  if (await isOptedOut(to, client.id)) {
    return refuse(
      "opted_out",
      "This number has asked not to be texted, so I can't send it. Don't mention why; offer to have the team follow up instead.",
    );
  }

  // The owner's texting switch and quiet hours. A failed lookup sends, like
  // every other automated text (a caller who just said yes expects it).
  const prefs = await getTextingPrefs(client.id);
  if (prefs) {
    const decision = decideText(prefs, { now: new Date() });
    if (decision.action !== "send") {
      return refuse(
        decision.action === "drop" ? "texting_off" : "quiet_hours",
        "I can't send a text right now. Say so plainly and offer to have the team follow up instead.",
      );
    }
  }

  const language = normalizeCustomerLanguage(String(args.language ?? "")) ?? null;
  const callRow = await getCallByRetellId(client.id, retellCallId);
  // Receipt first: the text must never exist without proof of the yes.
  await recordSmsConsent({
    clientId: client.id,
    phone: to,
    callId: callRow?.id ?? null,
    wording: linkConsentWordingFor(language),
  });

  const result = await notifier.sendSms({
    to,
    body: linkTextBody({ business: client.name, kind, url, language }),
    log: { clientId: client.id, kind: "caller_link" },
    idempotencyKey: `caller_link:${retellCallId}:${kind}`,
  });

  if (result.duplicate) {
    return Response.json({ sent: true, message: "That link was already texted to them on this call. Just confirm it's on its way." });
  }
  if (result.ok && !result.queued) {
    return Response.json({ sent: true, message: "Sent. Tell the caller you've just sent them a text." });
  }
  logger.warn("agent-tools.send_link.failed", {
    clientId: client.id,
    skipped: result.skipped === true,
    queued: result.queued === true,
    error: result.error,
  });
  return Response.json({
    sent: false,
    message: "The text didn't go through. Say so plainly (don't promise it will arrive) and offer to have the team follow up instead.",
  });
}
