import { describe, expect, it } from "vitest";
import { emailFooterHtml, emailFooterText, listUnsubscribeHeaders, withEmailFooter } from "./email-compliance";

const c = { supportEmail: "support@frontdeskai.company", postalAddress: "PO Box 123, San Francisco, CA 94103" };

describe("listUnsubscribeHeaders", () => {
  it("is a mailto List-Unsubscribe, and not a one-click Post header (no https endpoint exists)", () => {
    const h = listUnsubscribeHeaders("support@frontdeskai.company");
    expect(h["List-Unsubscribe"]).toBe("<mailto:support@frontdeskai.company?subject=Unsubscribe>");
    expect(h["List-Unsubscribe-Post"]).toBeUndefined();
  });
});

describe("email footer", () => {
  it("carries the opt-out line and the configured postal address", () => {
    expect(emailFooterText(c)).toContain('with "unsubscribe"');
    expect(emailFooterText(c)).toContain("FrontDesk AI · PO Box 123, San Francisco, CA 94103");
    expect(emailFooterHtml(c)).toContain("PO Box 123, San Francisco, CA 94103");
    expect(emailFooterHtml(c)).toContain("mailto:support@frontdeskai.company");
  });

  it("never invents an address: unset means the line is left out", () => {
    for (const postalAddress of [undefined, null, "", "   "]) {
      const t = emailFooterText({ supportEmail: c.supportEmail, postalAddress });
      expect(t).toContain("unsubscribe");
      expect(t).not.toMatch(/FrontDesk AI ·/);
      expect(emailFooterHtml({ supportEmail: c.supportEmail, postalAddress })).not.toContain("&middot;");
    }
  });

  it("escapes the address so configuration can't inject markup", () => {
    const h = emailFooterHtml({ supportEmail: c.supportEmail, postalAddress: "1 Main St <script>x</script> & Co" });
    expect(h).not.toContain("<script>");
    expect(h).toContain("&amp; Co");
  });

  it("is added to html (before </body> when present) and to the text part", () => {
    const out = withEmailFooter({ html: "<html><body><p>Hi</p></body></html>", text: "Hi" }, c);
    expect(out.html).toMatch(/<p>Hi<\/p><div[^>]*>.*PO Box 123.*<\/div><\/body><\/html>$/);
    expect(out.text).toMatch(/^Hi\n\n--\n/);
    expect(out.text).toContain("PO Box 123");
  });

  it("handles html-only and text-only messages", () => {
    const h = withEmailFooter({ html: "<p>Hi</p>" }, c);
    expect(h.html).toContain("PO Box 123");
    expect(h.text).toBeUndefined();
    const t = withEmailFooter({ text: "Hi" }, c);
    expect(t.html).toBeUndefined();
    expect(t.text).toContain("PO Box 123");
  });
});
