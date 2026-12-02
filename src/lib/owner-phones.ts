import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { alertContacts, providers } from "@/db/schema";

/** Last ten digits: matches "(415) 555-0100", "+1 415 555 0100" and "14155550100" alike. */
export function phoneKey(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\D/g, "").slice(-10);
}

/**
 * The phones "Call my phone" may ring for a business: the owner's alert phone
 * (escalation number), anyone on its alert roster, and its staff. These are
 * numbers the business has already put on file as its own people, so the
 * button can't be used to place an AI call to an arbitrary third party.
 */
export async function ownerCallablePhoneKeys(client: {
  id: string;
  escalationNumber?: string | null;
}): Promise<Set<string>> {
  const keys = new Set<string>();
  const add = (p: string | null | undefined) => {
    const k = phoneKey(p);
    if (k.length === 10) keys.add(k);
  };
  add(client.escalationNumber);
  try {
    const [contacts, staff] = await Promise.all([
      db.select({ phone: alertContacts.phone }).from(alertContacts).where(eq(alertContacts.clientId, client.id)),
      db.select({ phone: providers.phone }).from(providers).where(eq(providers.clientId, client.id)),
    ]);
    for (const c of contacts) add(c.phone);
    for (const p of staff) add(p.phone);
  } catch {
    // A lagging migration shouldn't widen the allow-list: fall back to the alert phone alone.
  }
  return keys;
}
