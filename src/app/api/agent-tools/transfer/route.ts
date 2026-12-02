import { authorizeAgentTool } from "@/lib/agent-tools-auth";
import { isAfterHours } from "@/lib/hours-util";
import { logger } from "@/lib/logger";

export const runtime = "nodejs";

/**
 * The escalation target, or a refusal.
 *
 * The owner's handoff setting is enforced HERE as well as in the prompt,
 * because a prompt is a request and this is a decision. "Only during opening
 * hours" has to mean it, not mostly mean it — the whole point of the setting is
 * that nobody's phone rings at eleven at night.
 */
export async function POST(req: Request): Promise<Response> {
  const auth = await authorizeAgentTool(req);
  if (!auth.ok) return auth.response;
  const { client } = auth;

  const mode = client.setupFlags?.handoffMode ?? "always";
  const takeMessage = (reason: string) => {
    logger.info("agent-tools.transfer.declined", { clientId: client.id, reason });
    return Response.json({
      transfer: false,
      message:
        reason === "closed"
          ? "The team's out of hours right now, so I can't put you through — but I can take a message and have someone call you first thing. Can I get your name and the best number?"
          : "I'm not able to put you through, but I'd be glad to take a message and have someone call you right back.",
    });
  };

  if (mode === "never") return takeMessage("handoff_off");

  if (mode === "open_hours" && isAfterHours(new Date(), client.timezone, client.businessHours)) {
    return takeMessage("closed");
  }

  // A custom function tool cannot actually move a call — it only returns
  // text to the model. If we ever reach here with a number, still refuse
  // rather than say "connecting you" and leave the caller in dead air.
  return takeMessage(client.escalationNumber?.trim() ? "custom_tool_cannot_transfer" : "no_number");
}
