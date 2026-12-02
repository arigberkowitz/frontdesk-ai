/**
 * Shared calendar OAuth failure helpers.
 *
 * Google's OAuth consent screen, while still in Testing, expires refresh
 * tokens after 7 days. Microsoft grants can also come back as invalid_grant
 * when the owner revokes access. In both cases the AI must stop offering
 * bookable slots (they would fail) and the owner has to reconnect.
 */

export type CalendarAuthProvider = "google" | "microsoft";

export class CalendarAuthRevokedError extends Error {
  readonly provider: CalendarAuthProvider;
  readonly status: number;

  constructor(provider: CalendarAuthProvider, status: number, detail?: string) {
    const label = provider === "google" ? "Google" : "Microsoft";
    super(`${label} token refresh failed: ${status}${detail ? ` ${detail}` : ""}`);
    this.name = "CalendarAuthRevokedError";
    this.provider = provider;
    this.status = status;
  }
}

export function isCalendarAuthRevoked(err: unknown): err is CalendarAuthRevokedError {
  return err instanceof CalendarAuthRevokedError;
}

/** Parse a token-endpoint body (JSON or text) for a revoked/expired grant. */
export function tokenBodyIsRevoked(body: string): boolean {
  const text = body.trim();
  if (!text) return false;
  try {
    const parsed = JSON.parse(text) as { error?: unknown; error_codes?: unknown };
    if (typeof parsed.error === "string" && parsed.error.toLowerCase() === "invalid_grant") {
      return true;
    }
  } catch {
    // fall through to a plain-text match
  }
  return /invalid_grant/i.test(text);
}

/**
 * An already-recorded reconnect flag means we already told the owner (and
 * operator). Stay silent until they reconnect, which clears the flag.
 */
export function shouldNotifyCalendarDisconnect(
  needsReconnectAt: string | null | undefined,
): boolean {
  return !needsReconnectAt;
}
