import { describe, expect, it } from "vitest";
import {
  confirmationText,
  formatWhen,
  textLanguage,
  dueForReminder,
  reminderText,
  withinTextingHours,
  REMINDER_CRON_UTC_HOURS,
  QUIET_BEFORE_HOUR,
  type ReminderCandidate,
  stripPhoneNumbers,
} from "./appointment-messages";
import vercel from "../../vercel.json";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-08-05T17:00:00Z");

const appt = (over: Partial<ReminderCandidate> = {}): ReminderCandidate => ({
  id: "a1",
  startAt: new Date(NOW + 24 * HOUR),
  customerPhone: "+14155550134",
  customerName: "Dana Reed",
  status: "booked",
  textsAlreadySent: 1,
  ...over,
});

describe("who gets a day-before reminder", () => {
  it("sends to a booked appointment about a day out", () => {
    expect(dueForReminder([appt()], NOW)).toHaveLength(1);
  });

  // The permission rule. Zero prior texts means they never agreed to be
  // texted — the confirmation is the consent record, so no confirmation means
  // no reminder, ever.
  it("never texts someone who never got the confirmation", () => {
    expect(dueForReminder([appt({ textsAlreadySent: 0 })], NOW)).toHaveLength(0);
  });

  it("doesn't text twice", () => {
    expect(dueForReminder([appt({ textsAlreadySent: 2 })], NOW)).toHaveLength(0);
  });

  it("stands down if the owner already texted them by hand", () => {
    // A manual reminder counts. Someone already contacted about tomorrow
    // doesn't need us doing it again.
    expect(dueForReminder([appt({ textsAlreadySent: 2 })], NOW)).toHaveLength(0);
  });

  it("skips cancellations and no-shows", () => {
    expect(dueForReminder([appt({ status: "cancelled" })], NOW)).toHaveLength(0);
    expect(dueForReminder([appt({ status: "no_show" })], NOW)).toHaveLength(0);
  });

  it("skips anyone with no number on file", () => {
    expect(dueForReminder([appt({ customerPhone: null })], NOW)).toHaveLength(0);
  });

  it("covers both ends of tomorrow from one daily sweep", () => {
    const early = appt({ id: "early", startAt: new Date(NOW + 14 * HOUR) });
    const late = appt({ id: "late", startAt: new Date(NOW + 34 * HOUR) });
    expect(dueForReminder([early, late], NOW).map((a) => a.id)).toEqual(["early", "late"]);
  });

  it("leaves alone anything too soon or too far out", () => {
    // Three hours away: they're on their way, a reminder is noise.
    expect(dueForReminder([appt({ startAt: new Date(NOW + 3 * HOUR) })], NOW)).toHaveLength(0);
    // Next week: tomorrow's sweep will get it.
    expect(dueForReminder([appt({ startAt: new Date(NOW + 200 * HOUR) })], NOW)).toHaveLength(0);
    // Already happened.
    expect(dueForReminder([appt({ startAt: new Date(NOW - 2 * HOUR) })], NOW)).toHaveLength(0);
  });
});

describe("texting hours", () => {
  const at = (iso: string) => new Date(iso);

  it("texts during the working day, in the business's own timezone", () => {
    // 17:00 UTC is 10am in Los Angeles and 1pm in New York.
    expect(withinTextingHours(at("2026-08-05T17:00:00Z"), "America/Los_Angeles")).toBe(true);
    expect(withinTextingHours(at("2026-08-05T17:00:00Z"), "America/New_York")).toBe(true);
  });

  it("won't text at 4am", () => {
    // 11:00 UTC is 4am in Los Angeles.
    expect(withinTextingHours(at("2026-08-05T11:00:00Z"), "America/Los_Angeles")).toBe(false);
  });

  it("won't text late at night", () => {
    // 04:00 UTC is 9pm the previous day in Los Angeles.
    expect(withinTextingHours(at("2026-08-06T04:00:00Z"), "America/Los_Angeles")).toBe(false);
  });

  it("blocks the old single 16:00 UTC run in winter PST, and allows 17:00 UTC", () => {
    // 2026-01-15 is standard time: PT is UTC-8, so 16:00Z is 8am PST (< 9am).
    expect(withinTextingHours(at("2026-01-15T16:00:00Z"), "America/Los_Angeles")).toBe(false);
    expect(withinTextingHours(at("2026-01-15T17:00:00Z"), "America/Los_Angeles")).toBe(true);
  });

  it("allows the 16:00 UTC run in summer PDT (9am Pacific)", () => {
    // 2026-08-05 is daylight time: PT is UTC-7, so 16:00Z is 9am PDT.
    expect(withinTextingHours(at("2026-08-05T16:00:00Z"), "America/Los_Angeles")).toBe(true);
  });

  it("covers Eastern, Central, Mountain, Pacific, Alaska, and Hawaii in winter and summer", () => {
    const zones = [
      "America/New_York",
      "America/Chicago",
      "America/Denver",
      "America/Los_Angeles",
      "America/Anchorage",
      "Pacific/Honolulu",
    ];
    const winter = "2026-01-15";
    const summer = "2026-08-05";
    for (const day of [winter, summer]) {
      for (const tz of zones) {
        const hits = REMINDER_CRON_UTC_HOURS.filter((hour) =>
          withinTextingHours(at(`${day}T${String(hour).padStart(2, "0")}:00:00Z`), tz),
        );
        expect(hits.length, `${tz} on ${day}`).toBeGreaterThan(0);
        expect(QUIET_BEFORE_HOUR).toBe(9);
      }
    }
  });

  it("registers those UTC hours in vercel.json so the schedule cannot drift from the tests", () => {
    const hours = vercel.crons
      .filter((c) => c.path === "/api/cron/appointment-reminders")
      .map((c) => Number(/^0 (\d+) \* \* \*$/.exec(c.schedule)?.[1]))
      .sort((a, b) => a - b);
    expect(hours).toEqual([...REMINDER_CRON_UTC_HOURS]);
  });
});

describe("what the texts say", () => {
  it("confirms with the business, service and time, and an opt-out", () => {
    const body = confirmationText({
      business: "Lawyers for Justice",
      customerName: "Dana Reed",
      serviceName: "Consultation",
      when: "Aug 6, 2026, 2:00 PM",
    });
    expect(body).toContain("Hi Dana");
    expect(body).toContain("Lawyers for Justice");
    expect(body).toContain("Consultation");
    expect(body).toContain("Aug 6, 2026, 2:00 PM");
    // Required on every message under the A2P campaign we registered.
    expect(body).toContain("Reply STOP to opt out.");
  });

  it("copes with no name rather than saying 'Hi ,'", () => {
    const body = confirmationText({
      business: "Bayside Plumbing",
      customerName: null,
      when: "Thursday at 2",
    });
    expect(body.startsWith("Hi, you're booked")).toBe(true);
    expect(body).not.toContain("Hi  ");
  });

  it("includes a video link when there is one", () => {
    const body = confirmationText({
      business: "Firm",
      customerName: "Sam",
      when: "tomorrow",
      meetingUrl: "https://meet.example/abc",
    });
    expect(body).toContain("https://meet.example/abc");
  });

  it("the reminder reads as a reminder, not a second booking", () => {
    const body = reminderText({ business: "Firm", customerName: "Sam", when: "tomorrow at 2" });
    expect(body).toContain("a reminder of your appointment");
    expect(body).toContain("Reply STOP to opt out.");
  });

  const PHONE = /\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}|\+\d{10,}/;

  it("the booking confirmation never contains a phone number", () => {
    const body = confirmationText({
      business: "Lawyers for Justice",
      customerName: "Ari",
      serviceName: "standard appointment",
      when: "Thu, Oct 1, 2026, 2:00 PM",
      meetingUrl: "https://meet.example/abc",
    });
    expect(body).toBe(
      "Hi Ari, you're booked with Lawyers for Justice — standard appointment on Thu, Oct 1, 2026, 2:00 PM." +
        " Join by video: https://meet.example/abc" +
        " Need to change it? Give Lawyers for Justice a call. Reply STOP to opt out.",
    );
    expect(body).not.toMatch(PHONE);
  });

  it("ignores a callback number even if a caller still passes one", () => {
    const body = confirmationText({
      business: "Lawyers for Justice",
      customerName: "Ari",
      when: "tomorrow at 2",
      // Old call shape — must not leak into the text.
      ...({ callbackNumber: "+14085551234" } as object),
    });
    expect(body).not.toContain("4085551234");
    expect(body).not.toMatch(PHONE);
    expect(body).toContain("Reply STOP to opt out.");
  });

  it("scrubs phone-like digits that arrive through name, service or business", () => {
    const body = confirmationText({
      business: "Lawyers for Justice 408-555-1234",
      customerName: "4085551234",
      serviceName: "Consult (call +1 408 555 1234)",
      when: "Oct 1, 2026, 2:00 PM",
    });
    expect(body).not.toMatch(PHONE);
    expect(body).not.toContain("555");
    expect(body.startsWith("Hi, you're booked with Lawyers for Justice")).toBe(true);
    expect(body).toContain("Oct 1, 2026, 2:00 PM");
    expect(body).toContain("Reply STOP to opt out.");
  });

  it("the reminder never contains a phone number and keeps business + STOP", () => {
    const body = reminderText({
      business: "Lawyers for Justice",
      customerName: "Ari",
      when: "tomorrow at 2:00 PM",
      ...({ callbackNumber: "(408) 832-9827" } as object),
    });
    expect(body).not.toMatch(PHONE);
    expect(body).toContain("Lawyers for Justice");
    expect(body).toContain("Reply STOP to opt out.");
  });
});

describe("stripPhoneNumbers", () => {
  it("removes numbers but leaves short digit runs like times and suites", () => {
    expect(stripPhoneNumbers("Call (408) 832-9827 now")).toBe("Call now");
    expect(stripPhoneNumbers("+1 408 832 9827")).toBe("");
    expect(stripPhoneNumbers("Suite 200, 2:00 PM")).toBe("Suite 200, 2:00 PM");
    expect(stripPhoneNumbers(null)).toBe("");
  });
});

describe("texts in the customer's language", () => {
  const at = new Date("2026-10-06T19:00:00Z");
  it("never doubles the period after a Spanish 'a.m.'/'p.m.' time", () => {
    const when = formatWhen(at, "America/New_York", "es");
    const c = confirmationText({ business: "Acme", customerName: null, when, language: "es" });
    const r = reminderText({ business: "Acme", customerName: null, when, language: "es" });
    expect(c).not.toContain("..");
    expect(r).not.toContain("..");
  });

  it("English reminder reads 'with <business> on <time>'", () => {
    const r = reminderText({ business: "Acme", customerName: null, when: "Oct 6, 2026, 3:00 PM" });
    expect(r).toContain("appointment with Acme on Oct 6, 2026, 3:00 PM.");
  });

  it("Spanish confirmation and reminder, STOP kept, no phone numbers", () => {
    const when = formatWhen(at, "America/New_York", "es");
    expect(when).toMatch(/oct/i);
    expect(when).not.toMatch(/Oct 6/);
    const c = confirmationText({ business: "Acme 415-555-0100", customerName: "María López", serviceName: "Limpieza", when, language: "es" });
    expect(c).toBe(`Hola María, su cita con Acme está confirmada: Limpieza, ${when.replace(/\.$/, "")}. ¿Necesita cambiarla? Llame a Acme. Responda STOP para no recibir más mensajes.`);
    const r = reminderText({ business: "Acme", customerName: null, when, meetingUrl: "https://meet.test/x", language: "es" });
    expect(r).toBe(`Hola, le recordamos su cita con Acme: ${when.replace(/\.$/, "")}. Únase por video: https://meet.test/x ¿Necesita cambiarla? Llame a Acme. Responda STOP para no recibir más mensajes.`);
  });

  it("English and unknown/unsupported languages get the English text, unchanged", () => {
    const when = formatWhen(at, "America/New_York", null);
    expect(when).toBe("Oct 6, 2026, 3:00 PM");
    const en = confirmationText({ business: "Acme", customerName: "Pat", when });
    expect(confirmationText({ business: "Acme", customerName: "Pat", when, language: "fr" })).toBe(en);
    expect(confirmationText({ business: "Acme", customerName: "Pat", when, language: "en" })).toBe(en);
    expect(textLanguage("fr")).toBe("en");
    expect(textLanguage("es")).toBe("es");
  });
});

describe("business line in appointment texts (owner audit)", () => {
  it("reminder and confirmation give the business's own AI line when passed", () => {
    const r = reminderText({ business: "Joe's Plumbing", customerName: "Ana", when: "Nov 5, 2026, 9:00 AM", businessLine: "(305) 555-0142" });
    expect(r).toContain("Call Joe's Plumbing at (305) 555-0142.");
    const c = confirmationText({ business: "Joe's Plumbing", customerName: "Ana", when: "Nov 5, 2026, 9:00 AM", businessLine: "(305) 555-0142", language: "es" });
    expect(c).toContain("Llame al (305) 555-0142.");
  });
  it("ignores a businessLine that isn't a phone number", () => {
    const r = reminderText({ business: "Joe's Plumbing", customerName: null, when: "Nov 5", businessLine: "call my cell lol" });
    expect(r).toContain("Give Joe's Plumbing a call.");
  });
});
