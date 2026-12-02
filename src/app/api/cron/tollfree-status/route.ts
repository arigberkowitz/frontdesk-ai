import { cronRoute } from "@/lib/cron-run";
import { liveTollfreeDeps } from "@/lib/tollfree/deps";
import { pollTollfree } from "@/lib/tollfree/service";

export const runtime = "nodejs";
export const maxDuration = 300;

/** Daily backstop for the Event Streams webhook: re-check every pending verification. */
export const GET = cronRoute("tollfree-status", async () => {
  return Response.json({ ok: true, ...(await pollTollfree(liveTollfreeDeps())) });
});
