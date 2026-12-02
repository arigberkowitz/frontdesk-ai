import { sendAppointmentReminders } from "@/lib/appointment-texts";
import { authorizeCron } from "@/lib/cron-auth";

export const runtime = "nodejs";
// Sweeping every client takes longer than the default 10s ceiling, and hitting
// it kills the run partway through — some businesses texted, some silently
// not, differently each night.
export const maxDuration = 300;

/**
 * The day-before reminder sweep.
 *
 * Registered at 16:00, 17:00, 18:00 and 19:00 UTC (see REMINDER_CRON_UTC_HOURS)
 * so every US time zone — Pacific, Mountain, Central, Eastern, Alaska, and
 * Hawaii — gets a run at or after 9am local in both winter and summer. Each
 * client is checked against its own local clock before anyone is texted,
 * because a reminder that arrives at 4am is worse than no reminder. Sending
 * the same appointment twice is prevented by textsAlreadySent.
 */
export async function GET(req: Request): Promise<Response> {
  const denied = authorizeCron(req, "appointment-reminders");
  if (denied) return denied;

  const result = await sendAppointmentReminders();
  return Response.json({ ok: result.failed === 0, ...result }, {
    status: result.failed === 0 ? 200 : 500,
  });
}
