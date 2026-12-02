import { describe, expect, it } from "vitest";
import { commandFromModel, parseClockTime, parseOwnerCommand, prettyDay, prettyTime } from "./owner-sms-commands";
import { activeOwnerNotices, liveOwnerTextChanges } from "./owner-text-notices";
import { buildGeneralPrompt } from "./prompt";

// Wednesday, Dec 2 2026, 10:00 in New York.
const NOW = new Date("2026-12-02T15:00:00Z");
const TZ = "America/New_York";
const parse = (s: string) => parseOwnerCommand(s, NOW, TZ);

describe("closures", () => {
  it("closed tomorrow / today", () => {
    expect(parse("Closed tomorrow")).toEqual({ kind: "closed", startDate: "2026-12-03", endDate: "2026-12-03" });
    expect(parse("we're closed today!")).toEqual({ kind: "closed", startDate: "2026-12-02", endDate: "2026-12-02" });
  });
  it("weekday names resolve to the next one (today counts)", () => {
    expect(parse("closed friday")).toMatchObject({ startDate: "2026-12-04" });
    expect(parse("Closed Wednesday")).toMatchObject({ startDate: "2026-12-02" });
    expect(parse("closed next monday")).toMatchObject({ startDate: "2026-12-07" });
    expect(parse("closed next friday")).toMatchObject({ startDate: "2026-12-11" });
  });
  it("dates, ranges and the year rolling over", () => {
    expect(parse("Closed Dec 24-26")).toEqual({ kind: "closed", startDate: "2026-12-24", endDate: "2026-12-26" });
    expect(parse("closed december 24th through december 26")).toEqual({
      kind: "closed",
      startDate: "2026-12-24",
      endDate: "2026-12-26",
    });
    expect(parse("closed 1/2")).toMatchObject({ startDate: "2027-01-02" });
    expect(parse("closed today and tomorrow")).toEqual({ kind: "closed", startDate: "2026-12-02", endDate: "2026-12-03" });
    expect(parse("closed friday through monday")).toMatchObject({ startDate: "2026-12-04", endDate: "2026-12-07" });
  });
  it("allows a short reason, refuses junk after the date", () => {
    expect(parse("closed tomorrow for the holiday")).toMatchObject({ kind: "closed", startDate: "2026-12-03" });
    expect(parse("closed tomorrow 555 1234 call me")).toBeNull();
  });
  it("needs a day — a bare 'closed' is not guessed", () => {
    expect(parse("closed")).toBeNull();
    expect(parse("we are closed at night normally")).toBeNull();
  });
});

describe("early close", () => {
  it("open until 4 today (a bare closing hour reads as PM)", () => {
    expect(parse("Open until 4 today")).toEqual({ kind: "early_close", date: "2026-12-02", time: "16:00" });
    expect(parse("open until 3pm")).toEqual({ kind: "early_close", date: "2026-12-02", time: "15:00" });
    expect(parse("we're open till 2:30 tomorrow")).toEqual({ kind: "early_close", date: "2026-12-03", time: "14:30" });
    expect(parse("closing early at 3 friday")).toEqual({ kind: "early_close", date: "2026-12-04", time: "15:00" });
  });
  it("clock times", () => {
    expect(parseClockTime("4")).toBe("16:00");
    expect(parseClockTime("11am")).toBe("11:00");
    expect(parseClockTime("12")).toBe("12:00");
    expect(parseClockTime("noon")).toBe("12:00");
    expect(parseClockTime("13:30")).toBe("13:30");
    expect(parseClockTime("25")).toBeNull();
    expect(parseClockTime("4:75")).toBeNull();
  });
});

describe("notes and stock", () => {
  it("out of something", () => {
    expect(parse("We're out of the 2-hour package")).toEqual({
      kind: "note",
      item: "2-hour package",
      text: "We're currently unavailable: 2-hour package",
    });
    expect(parse("no more oil changes today")).toMatchObject({ kind: "note", item: "oil changes" });
    expect(parse("sold out of gift cards")).toMatchObject({ kind: "note", item: "gift cards" });
  });
  it("'out of office' is not a product", () => {
    expect(parse("we're out of the office today")).toBeNull();
  });
  it("back in stock", () => {
    expect(parse("We have the 2-hour package again")).toEqual({ kind: "restock", item: "2-hour package" });
    expect(parse("gift cards are back")).toEqual({ kind: "restock", item: "gift cards" });
  });
  it("free note", () => {
    expect(parse("Note: parking lot is being repaved, use the side street")).toEqual({
      kind: "note",
      item: null,
      text: "parking lot is being repaved, use the side street",
    });
  });
});

describe("control words", () => {
  it("undo / clear / status / commands", () => {
    expect(parse("UNDO")).toEqual({ kind: "undo" });
    expect(parse("back to normal")).toEqual({ kind: "clear" });
    expect(parse("Status")).toEqual({ kind: "status" });
    expect(parse("commands")).toEqual({ kind: "commands" });
  });
  it("ordinary texts are not commands", () => {
    for (const s of ["ok thanks", "Call me back about the quote", "yes", "", "x".repeat(400)]) {
      expect(parse(s), s).toBeNull();
    }
  });
});

describe("formatting", () => {
  it("pretty day/time", () => {
    expect(prettyDay("2026-12-03")).toBe("Thu, Dec 3");
    expect(prettyTime("16:00")).toBe("4:00 PM");
    expect(prettyTime("00:30")).toBe("12:30 AM");
  });
});

describe("model output is validated, never trusted", () => {
  it("accepts in-range closures and notes", () => {
    expect(commandFromModel({ kind: "closed", startDate: "2026-12-07", endDate: "2026-12-08" }, NOW, TZ)).toEqual({
      kind: "closed",
      startDate: "2026-12-07",
      endDate: "2026-12-08",
    });
    expect(commandFromModel({ kind: "early_close", date: "2026-12-03", time: "15:00" }, NOW, TZ)).toEqual({
      kind: "early_close",
      date: "2026-12-03",
      time: "15:00",
    });
    expect(commandFromModel({ kind: "note", item: "", text: "Short staffed, longer waits" }, NOW, TZ)).toMatchObject({
      kind: "note",
      item: null,
    });
  });
  it("rejects past dates, absurd ranges, junk shapes and unknown kinds", () => {
    expect(commandFromModel({ kind: "closed", startDate: "2026-11-01", endDate: "2026-11-02" }, NOW, TZ)).toBeNull();
    expect(commandFromModel({ kind: "closed", startDate: "2026-12-07", endDate: "2027-12-08" }, NOW, TZ)).toBeNull();
    expect(commandFromModel({ kind: "closed", startDate: "2026-12-09", endDate: "2026-12-07" }, NOW, TZ)).toBeNull();
    expect(commandFromModel({ kind: "early_close", date: "2026-12-03", time: "25:00" }, NOW, TZ)).toBeNull();
    expect(commandFromModel({ kind: "delete_everything" }, NOW, TZ)).toBeNull();
    expect(commandFromModel({ kind: "none" }, NOW, TZ)).toBeNull();
    expect(commandFromModel(null, NOW, TZ)).toBeNull();
    expect(commandFromModel("closed", NOW, TZ)).toBeNull();
  });
});

describe("notices reach the live prompt, and expire", () => {
  const change = (id: string, notice: string, expiresAt: string) => ({
    id,
    kind: "note" as const,
    summary: id,
    notice,
    createdAt: NOW.toISOString(),
    expiresAt,
  });
  const flags = {
    ownerTextChanges: [
      change("a", "CLOSED all day on Thu, Dec 3.", "2026-12-04T05:00:00Z"),
      change("b", "Old notice", "2026-12-01T00:00:00Z"),
    ],
  };
  it("only live changes become notices", () => {
    expect(liveOwnerTextChanges(flags, NOW).map((c) => c.id)).toEqual(["a"]);
    expect(activeOwnerNotices(flags, NOW)).toEqual(["CLOSED all day on Thu, Dec 3."]);
    expect(activeOwnerNotices(null, NOW)).toEqual([]);
    expect(activeOwnerNotices({ ownerTextChanges: [{ bad: true } as never] }, NOW)).toEqual([]);
  });
  it("the prompt carries them above the guidance, and omits the section when empty", () => {
    const base = {
      agentName: "Riley",
      services: [],
      hours: [],
      knowledge: [],
      client: { name: "Acme Plumbing", timezone: TZ, recordingDisclosureEnabled: true },
    } as unknown as Parameters<typeof buildGeneralPrompt>[0];
    const withNotice = buildGeneralPrompt({
      ...base,
      client: { ...base.client, ownerNotices: ["CLOSED all day on Thu, Dec 3."] },
    });
    expect(withNotice).toContain("Right-now updates from Acme Plumbing");
    expect(withNotice).toContain("- CLOSED all day on Thu, Dec 3.");
    expect(buildGeneralPrompt(base)).not.toContain("Right-now updates");
  });
});
