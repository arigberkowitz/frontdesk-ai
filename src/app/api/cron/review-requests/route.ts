import { runReviewRequests } from "@/lib/agents/review-requests";
import { cronRoute } from "@/lib/cron-run";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Review-request sweep, hourly across the US day (13:00–03:00 UTC).
 *
 * Hourly because the owner's delay (default 2 hours after the visit ends) has
 * to mean roughly that. The old schedule left a 15-hour hole between the last
 * evening run and the next afternoon's, so a late-day visit could wait most of
 * a day. The agent enforces each business's own 9 AM–7 PM local window and the
 * Pro plan on top, so extra runs that aren't due simply send nothing.
 */
export const GET = cronRoute("review-requests", async () => {
  const results = await runReviewRequests();
  return Response.json({
    ok: true,
    clients: results.length,
    sent: results.reduce((n, r) => n + r.sent, 0),
    results,
  });
});
