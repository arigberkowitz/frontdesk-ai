"use server";

import { revalidatePath } from "next/cache";
import { requireClientEditor } from "@/lib/auth-guard";
import { assertClientInOrg } from "@/lib/data/clients";
import { getCallForClient } from "@/lib/data/calls";
import { createKnowledge, listKnowledge, updateKnowledge } from "@/lib/data/knowledge";
import { markSetupReviewed } from "@/lib/data/setup-review";
import { applyClientEdit, withSyncNote } from "@/lib/agent-publish";
import { knowledgeSchema } from "@/lib/validation";
import { type ActionState, fieldErrorsOf } from "./types";

/** Same question, asked slightly differently by the owner twice → one entry. */
function normalizeQuestion(q: string): string {
  return q.toLowerCase().replace(/\s+/g, " ").replace(/[?.!\s]+$/g, "").trim();
}

/**
 * "That's wrong — here's the right answer", from the call transcript.
 *
 * The owner saw the AI give a wrong answer to a caller's question and types the
 * right one. It goes into the business's FAQ (the knowledge the agent answers
 * from) and the live Retell agent is re-synced immediately, so the very next
 * caller gets the corrected answer.
 *
 * Authz: `requireClientEditor` (operator / client admin / unlocked staff of THIS
 * business) AND the call must belong to that same business — so a crafted
 * `callId` from another tenant can't be used as a springboard.
 */
export async function fixAnswerFromCallAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const callId = String(formData.get("callId") ?? "");
  const guard = await requireClientEditor(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  const user = guard.user;

  const parsed = knowledgeSchema.safeParse({
    question: formData.get("question"),
    answer: formData.get("answer"),
    isActive: true,
  });
  if (!parsed.success) return { ok: false, fieldErrors: fieldErrorsOf(parsed.error) };

  await assertClientInOrg(user.orgId, clientId);
  const call = callId ? await getCallForClient(clientId, callId) : null;
  if (!call) return { ok: false, error: "We couldn't find that call." };

  const existing = (await listKnowledge(clientId)).find(
    (k) => normalizeQuestion(k.question) === normalizeQuestion(parsed.data.question),
  );
  if (existing) {
    await updateKnowledge(clientId, existing.id, {
      answer: parsed.data.answer,
      isActive: true,
    });
  } else {
    await createKnowledge(clientId, {
      question: parsed.data.question,
      answer: parsed.data.answer,
      source: "manual",
      isActive: true,
    });
  }
  await markSetupReviewed(clientId, "faqs");
  const sync = await applyClientEdit(user, clientId);
  revalidatePath("/portal/calls", "layout");
  return {
    ok: true,
    message: withSyncNote("Got it — your AI now knows the right answer.", sync),
    data: { replaced: Boolean(existing) },
  };
}
