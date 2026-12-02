import { cronRoute } from "@/lib/cron-run";
import { sendDayRecapTexts } from "@/lib/day-recap-send";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * End-of-day owner text: "Today at Acme: 6 calls, 2 booked ($240), 1 needs a
 * call back." Registered once per UTC hour that is 5–8pm somewhere in the US
 * (vercel.json), because Hobby crons are once-a-day. Each run only texts
 * opted-in businesses for whom it's 5–8pm right now, once per local day, and
 * only when there's something to report — so slots can overlap, fire late, or
 * be re-run by hand without double-sending.
 */
export const GET = cronRoute("day-recap", async () => {
  const result = await sendDayRecapTexts();
  return Response.json({ ok: result.failed === 0, ...result }, { status: result.failed === 0 ? 200 : 500 });
});
