import { runOutboundRecovery } from "@/lib/agents/recovery";
import { cronRoute } from "@/lib/cron-run";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Agent #5 cron — outbound recovery (cold leads + no-shows). Scheduled for
 * mid-morning US time; the agent itself enforces per-client local quiet hours.
 */
export const GET = cronRoute("outbound-recovery", async () => {
  const results = await runOutboundRecovery();
  return Response.json({
    ok: true,
    clients: results.length,
    sent: results.reduce((n, r) => n + r.sent, 0),
    results,
  });
});
