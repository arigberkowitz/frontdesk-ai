import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { linkConsentQuestion } from "@/lib/caller-links";

/**
 * Pins the public legal pages to the product they describe: /calculator email
 * leads, 14-day/30-day raw-payload pruning, Retell recording storage, and the
 * mid-call "text me that link" consent (send_caller_link / link-v1).
 */

const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8");
const flat = (s: string) =>
  s
    .replace(/&rsquo;|&lsquo;|’|‘/g, "'")
    .replace(/&ldquo;|&rdquo;|“|”/g, '"')
    .replace(/\{" "\}/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase();

const privacy = flat(read("src/app/(legal)/privacy/page.tsx"));
const smsConsent = flat(read("src/app/(legal)/sms-consent/page.tsx"));
const calculatorPage = read("src/app/calculator/page.tsx");
const roiCalculator = read("src/components/roi-calculator.tsx");

describe("Privacy Policy covers the missed-call calculator", () => {
  it("says what we collect when someone emails themselves a breakdown", () => {
    expect(privacy).toMatch(/missed-call calculator/);
    expect(privacy).toMatch(/email address/);
    expect(privacy).toMatch(/how many calls you miss/);
  });

  it("says why we collect it and that they can unsubscribe", () => {
    expect(privacy).toMatch(/send you that breakdown/);
    expect(privacy).toMatch(/follow up about frontdesk ai/);
    expect(privacy).toMatch(/unsubscribe/);
  });

  it("says how long calculator requests are kept, and how to delete them", () => {
    expect(privacy).toMatch(/calculator email requests are stored/);
    expect(privacy).toMatch(/not removed by the 90-day account-closure job/);
    expect(privacy).toMatch(/want a calculator request deleted/);
  });

  it("still describes 14-day / 30-day raw-payload pruning and Retell storage", () => {
    expect(privacy).toMatch(/raw vendor webhook payloads are removed from our database after 14 days/);
    expect(privacy).toMatch(/removed after 30 days/);
    expect(privacy).toMatch(/recordings themselves are stored in retell ai's storage/);
  });
});

describe("SMS consent covers one-time caller-requested link texts", () => {
  it("lists one-time link texts alongside booking, reminders and follow-ups", () => {
    expect(smsConsent).toMatch(/one-time link texts/);
    expect(smsConsent).toMatch(/booking texts/);
    expect(smsConsent).toMatch(/confirmation, a reminder, and a quick follow-up/);
  });

  it("quotes the same mid-call consent question the AI actually asks", () => {
    // The page calls the shared helper (not a pasted copy of the wording), so
    // a script change updates /sms-consent automatically.
    expect(read("src/app/(legal)/sms-consent/page.tsx")).toContain(
      'linkConsentQuestion("Ace Plumbing")',
    );
    expect(linkConsentQuestion("Ace Plumbing")).toMatch(/Would you like me to text you that link\?/);
  });

  it("a yes covers only that one text, not other message kinds", () => {
    expect(smsConsent).toMatch(/covers only that one text/);
    expect(smsConsent).toMatch(/does not sign you up for confirmations, reminders, or follow-ups/);
  });

  it("the Privacy Policy lists the same one-time link texts", () => {
    expect(privacy).toMatch(/one-time link texts/);
    expect(privacy).toMatch(/single text with a booking, photo-upload/);
  });
});

describe("public footer and calculator disclosure", () => {
  it("the calculator footer links to SMS consent, like the other public pages", () => {
    expect(calculatorPage).toContain('href="/sms-consent"');
    expect(calculatorPage).toContain('href="/privacy"');
    expect(calculatorPage).toContain('href="/terms"');
  });

  it("the email-me form points at the Privacy Policy", () => {
    expect(roiCalculator).toContain('href="/privacy"');
    expect(roiCalculator).toMatch(/Privacy Policy/);
  });
});
