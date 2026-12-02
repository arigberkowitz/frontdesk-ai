import { runRecall } from "@/lib/agents/recall";
import { cronRoute } from "@/lib/cron-run";

export const runtime = "nodejs";
export const maxDuration = 300;

/** Daily recall sweep. The agent enforces each client's local daytime window. */
export const GET = cronRoute("recall", async () => {
  const results = await runRecall();
  return Response.json({
    ok: true,
    clients: results.length,
    sent: results.reduce((n, r) => n + r.sent, 0),
    results,
  });
});
