/**
 * `fetch` with a hard deadline.
 *
 * A calendar provider that stops answering used to hold a live phone call open
 * for as long as the platform would let the function run: the caller sat in
 * silence after "let me book that" while we waited on Google, Outlook, Zoom or
 * Cal.com. Every calendar-side request now has a ceiling, and a request that
 * hits it fails like any other provider error — which every caller already
 * handles (offer another time, take a message, never say "booked").
 *
 * Any signal the caller passes is honoured as well: whichever fires first wins.
 */

/** Longest a calendar / meeting-link request may take mid-call. */
export const CALENDAR_REQUEST_TIMEOUT_MS = 6_000;

export function timedFetch(
  input: string | URL | Request,
  init: RequestInit = {},
  timeoutMs: number = CALENDAR_REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  return fetch(input, { ...init, signal });
}
