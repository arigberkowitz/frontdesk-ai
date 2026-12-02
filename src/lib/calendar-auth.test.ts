import { describe, expect, it } from "vitest";
import {
  CalendarAuthRevokedError,
  isCalendarAuthRevoked,
  shouldNotifyCalendarDisconnect,
  tokenBodyIsRevoked,
} from "@/lib/calendar-auth";

describe("tokenBodyIsRevoked", () => {
  it("detects Google/Microsoft invalid_grant JSON", () => {
    expect(tokenBodyIsRevoked(JSON.stringify({ error: "invalid_grant" }))).toBe(true);
    expect(tokenBodyIsRevoked(JSON.stringify({ error: "INVALID_GRANT", error_description: "expired" }))).toBe(true);
  });

  it("ignores other token errors", () => {
    expect(tokenBodyIsRevoked(JSON.stringify({ error: "invalid_client" }))).toBe(false);
    expect(tokenBodyIsRevoked("")).toBe(false);
    expect(tokenBodyIsRevoked("server exploded")).toBe(false);
  });
});

describe("shouldNotifyCalendarDisconnect", () => {
  it("notifies once, then stays silent until the owner reconnects (flag cleared)", () => {
    expect(shouldNotifyCalendarDisconnect(undefined)).toBe(true);
    expect(shouldNotifyCalendarDisconnect(null)).toBe(true);
    expect(shouldNotifyCalendarDisconnect("2026-12-01T15:00:00.000Z")).toBe(false);
  });
});

describe("CalendarAuthRevokedError", () => {
  it("is identifiable and keeps the existing 'token refresh failed' wording", () => {
    const err = new CalendarAuthRevokedError("google", 400, "invalid_grant");
    expect(isCalendarAuthRevoked(err)).toBe(true);
    expect(isCalendarAuthRevoked(new Error("Google token refresh failed: 500"))).toBe(false);
    expect(err.message).toMatch(/token refresh failed/);
    expect(err.message).toMatch(/invalid_grant/);
  });
});
