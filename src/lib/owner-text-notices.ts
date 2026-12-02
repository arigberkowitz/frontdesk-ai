/**
 * Owner text changes that are still in effect, as lines for the live AI.
 *
 * Pure + client-safe (no db), so the prompt builder can use it. The writer is
 * owner-text-changes.ts.
 */

export interface OwnerTextChange {
  id: string;
  kind: "closed" | "early_close" | "note";
  summary: string;
  notice: string;
  item?: string;
  blockId?: string;
  createdAt: string;
  expiresAt: string;
}

type FlagsWithChanges = { ownerTextChanges?: OwnerTextChange[] } | null | undefined;

/** Changes whose expiry hasn't passed. Malformed entries are ignored, never thrown on. */
export function liveOwnerTextChanges(flags: FlagsWithChanges, now: Date = new Date()): OwnerTextChange[] {
  const list = flags?.ownerTextChanges;
  if (!Array.isArray(list)) return [];
  return list.filter((c) => {
    if (!c || typeof c.notice !== "string" || typeof c.expiresAt !== "string") return false;
    const t = Date.parse(c.expiresAt);
    return Number.isFinite(t) && t > now.getTime();
  });
}

/** The prompt lines, oldest first, capped so a runaway list can't bloat the prompt. */
export function activeOwnerNotices(flags: FlagsWithChanges, now: Date = new Date()): string[] {
  return liveOwnerTextChanges(flags, now)
    .slice(-10)
    .map((c) => c.notice);
}
