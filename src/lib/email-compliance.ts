/**
 * What every email we send must carry (CAN-SPAM, and the Gmail/Yahoo bulk-sender
 * rules): a way to opt out that mail clients can surface (the List-Unsubscribe
 * header) and the sender's physical postal address in the body.
 *
 * Pure, so the rules are testable without Resend.
 *
 * The postal address is NEVER invented. It comes from BUSINESS_POSTAL_ADDRESS
 * (a street address or PO box where the business can receive mail). Unset, the
 * footer simply omits it and the sender logs a warning — set it before sending
 * any commercial email.
 *
 * List-Unsubscribe is mailto-only: a one-click (RFC 8058) `List-Unsubscribe-Post`
 * header is only valid alongside an https endpoint that accepts the POST, and we
 * don't have an email suppression list for one yet. A mailto: unsubscribe is
 * fully valid on its own; requests land in the support inbox.
 */

export interface ComplianceInput {
  /** Where "unsubscribe" requests go (the configured support address). */
  supportEmail: string;
  /** Physical mailing address, one line. Empty/undefined = not configured. */
  postalAddress?: string | null;
}

export function listUnsubscribeHeaders(supportEmail: string): Record<string, string> {
  return {
    "List-Unsubscribe": `<mailto:${supportEmail}?subject=${encodeURIComponent("Unsubscribe")}>`,
  };
}

function cleanAddress(address: string | null | undefined): string {
  return (address ?? "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function emailFooterText(c: ComplianceInput): string {
  const address = cleanAddress(c.postalAddress);
  return [
    "--",
    `Don't want these emails? Reply to this message or write to ${c.supportEmail} with "unsubscribe".`,
    address ? `FrontDesk AI · ${address}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function emailFooterHtml(c: ComplianceInput): string {
  const address = cleanAddress(c.postalAddress);
  return (
    `<div style="margin-top:24px;padding-top:12px;border-top:1px solid #e5e5e5;color:#888;font-size:12px;line-height:1.5">` +
    `Don't want these emails? Reply to this message or write to <a href="mailto:${escapeHtml(c.supportEmail)}?subject=Unsubscribe" style="color:#888">${escapeHtml(c.supportEmail)}</a> with &ldquo;unsubscribe&rdquo;.` +
    (address ? `<br>FrontDesk AI &middot; ${escapeHtml(address)}` : "") +
    `</div>`
  );
}

/** Add the opt-out line and postal address to a message body, once. */
export function withEmailFooter(
  body: { html?: string; text?: string },
  c: ComplianceInput,
): { html?: string; text?: string } {
  const out: { html?: string; text?: string } = {};
  if (body.html !== undefined) {
    const footer = emailFooterHtml(c);
    out.html = /<\/body>/i.test(body.html) ? body.html.replace(/<\/body>/i, `${footer}</body>`) : body.html + footer;
  }
  // The plain-text part gets the footer too. An html-only message leaves text
  // unset (Resend derives one from the html, footer included).
  if (body.text !== undefined) out.text = `${body.text}\n\n${emailFooterText(c)}`;
  return out;
}
