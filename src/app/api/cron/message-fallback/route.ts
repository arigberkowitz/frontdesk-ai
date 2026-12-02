import { authorizeCron } from "@/lib/cron-auth";
import { sendMissingMessageRecaps } from "@/lib/message-fallback";

export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * Hourly: alert the owner about messages callers left whose call recap never
 * went out (Retell's post-call analysis didn't arrive). See lib/message-fallback.
 */
export async function GET(req: Request): Promise<Response> {
  const denied = authorizeCron(req, "message-fallback");
  if (denied) return denied;

  const result = await sendMissingMessageRecaps();
  return Response.json({ ok: result.failed === 0, ...result }, { status: result.failed === 0 ? 200 : 500 });
}
