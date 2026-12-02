import { sweepMissedCallCallbacks } from "@/lib/agents/missed-call-callback";
import { cronRoute } from "@/lib/cron-run";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Daily sweep for missed-call text-backs that were held because the call ended
 * outside texting hours (9am–8pm local). Most are sent straight from the Retell
 * webhook within a minute or two of the call; this only catches the overnight
 * ones, and drops anything older than MAX_CALL_AGE_HOURS.
 */
export const GET = cronRoute("missed-call-callbacks", async () => {
  const summary = await sweepMissedCallCallbacks();
  return Response.json({ ok: true, ...summary });
});
