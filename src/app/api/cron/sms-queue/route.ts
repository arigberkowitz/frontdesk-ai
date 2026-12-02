import { cronRoute } from "@/lib/cron-run";
import { env } from "@/lib/env";
import { flushSmsQueue } from "@/lib/sms-queue";

export const runtime = "nodejs";
export const maxDuration = 300;

/** Hourly: send texts that were held for quiet hours and whose window has ended. */
export const GET = cronRoute("sms-queue", async () => {
  if (!env.OWNER_TEXTING_CONTROLS) return Response.json({ ok: true, skipped: "OWNER_TEXTING_CONTROLS off" });
  return Response.json({ ok: true, ...(await flushSmsQueue()) });
});
