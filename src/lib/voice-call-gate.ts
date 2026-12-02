import "server-only";
import { isOptedOut } from "@/lib/data/sms-optouts";
import { isBlocked } from "@/lib/spam";

/**
 * Can the AI place an outbound phone call to this number?
 *
 * An AI-voiced call is a robocall under the FCC's 2024 TCPA ruling, and the
 * FCC's 2025 revocation rule says a consumer who revokes consent by any
 * reasonable means (a STOP text, "please stop") revokes it for every automated
 * call and text from that sender. So the SAME opt-out list that stops our texts
 * must stop our AI calls — previously the manual "AI calls them back" button
 * checked nothing, and the automatic callback only checked it on the text path.
 *
 * There is no external National DNC registry integration; the do-not-call lists
 * we do have are (1) the STOP / plain-language opt-out list and (2) the
 * business's own blocked-numbers list. Both are honoured here.
 */
export type AiCallBlock = "opted_out" | "blocked_number";

export async function aiCallBlockReason(
  client: { id: string; setupFlags?: { blockedNumbers?: string[] } | null },
  phone: string,
): Promise<AiCallBlock | null> {
  if (isBlocked(phone, client.setupFlags?.blockedNumbers ?? [])) return "blocked_number";
  if (await isOptedOut(phone, client.id)) return "opted_out";
  return null;
}

/** Owner-facing wording for a refused AI call. */
export function aiCallBlockMessage(reason: AiCallBlock): string {
  return reason === "opted_out"
    ? "This person asked us to stop contacting them, so the AI can't call them. Call them yourself if it's a one-off personal call."
    : "This number is on your blocked list, so the AI won't call it.";
}
