import { cronRoute } from "@/lib/cron-run";
import { sendMissingMessageRecaps } from "@/lib/message-fallback";

export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * Hourly: alert the owner about messages callers left whose call recap never
 * went out (Retell's post-call analysis didn't arrive). See lib/message-fallback.
 */
export const GET = cronRoute("message-fallback", async () => {
  const result = await sendMissingMessageRecaps();
  return Response.json({ ok: result.failed === 0, ...result }, { status: result.failed === 0 ? 200 : 500 });
});
