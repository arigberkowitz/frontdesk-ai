/**
 * Helpers for the transcript's "Fix this answer" action. Pure + client-safe.
 */
import type { Turn } from "@/lib/call-moment";

/**
 * The caller's question that the AI was answering at `agentIndex`: the nearest
 * caller turn before it, trimmed to a reasonable FAQ question length. Empty
 * string when there isn't one (e.g. the greeting) — the owner types it.
 */
export function precedingCallerQuestion(turns: Turn[], agentIndex: number): string {
  for (let i = agentIndex - 1; i >= 0; i--) {
    const t = turns[i];
    if (t?.role === "user" && t.text.trim()) {
      const text = t.text.trim().replace(/\s+/g, " ");
      return text.length > 300 ? `${text.slice(0, 297).trimEnd()}…` : text;
    }
    // Stop at the previous agent turn: that question belongs to an earlier answer.
    if (t?.role === "agent") break;
  }
  return "";
}
