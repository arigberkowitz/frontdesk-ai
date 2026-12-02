"use client";

import { useActionState, useEffect, useState } from "react";
import { PencilLine } from "lucide-react";
import { toast } from "sonner";
import { fixAnswerFromCallAction } from "@/lib/actions/fix-answer";
import { initialActionState } from "@/lib/actions/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { SubmitButton } from "@/components/form/submit-button";

/**
 * "That's wrong — here's the right answer", right under an AI turn in the
 * transcript. Saves the corrected answer to the business's FAQ and re-syncs the
 * live agent, so the next caller hears the right thing.
 */
export function FixAnswer({
  clientId,
  callId,
  turnIndex,
  agentText,
  suggestedQuestion,
}: {
  clientId: string;
  callId: string;
  turnIndex: number;
  /** What the AI said (shown for context while the owner writes the fix). */
  agentText: string;
  /** The caller's question, pre-filled; the owner can edit it. */
  suggestedQuestion: string;
}) {
  const [open, setOpen] = useState(false);
  const [state, action, pending] = useActionState(fixAnswerFromCallAction, initialActionState);

  // Fixed once the action reports success; the effect only announces results.
  const done = state.ok === true;

  useEffect(() => {
    if (state.ok) {
      toast.success(state.message ?? "Got it — your AI now knows the right answer.");
    } else if (state.error) {
      toast.error(state.error);
    }
  }, [state]);

  if (done) {
    return (
      <p className="mt-1 px-1 text-[11px] font-medium text-emerald-700" role="status">
        Fixed — your AI now has the right answer.
      </p>
    );
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mt-0.5 inline-flex items-center gap-1 rounded px-1 text-[11px] font-medium text-brand underline-offset-2 hover:underline"
        data-testid={`fix-answer-open-${turnIndex}`}
      >
        <PencilLine className="size-3" aria-hidden />
        Fix this answer
      </button>
    );
  }

  return (
    <form
      action={action}
      className="mt-2 w-[min(34rem,100%)] space-y-2.5 rounded-xl border border-border bg-white p-3.5 text-sm shadow-sm"
    >
      <input type="hidden" name="clientId" value={clientId} />
      <input type="hidden" name="callId" value={callId} />
      <p className="text-xs text-muted-foreground">
        Your AI said: <span className="italic">“{agentText.length > 160 ? `${agentText.slice(0, 157)}…` : agentText}”</span>
      </p>
      <div className="space-y-1">
        <label htmlFor={`fix-q-${turnIndex}`} className="text-xs font-medium">
          When a caller asks…
        </label>
        <Input
          id={`fix-q-${turnIndex}`}
          name="question"
          defaultValue={suggestedQuestion}
          maxLength={500}
          required
          placeholder="e.g. Do you offer weekend appointments?"
        />
        {state.fieldErrors?.question ? (
          <p className="text-xs text-destructive">{state.fieldErrors.question[0]}</p>
        ) : null}
      </div>
      <div className="space-y-1">
        <label htmlFor={`fix-a-${turnIndex}`} className="text-xs font-medium">
          The right answer is…
        </label>
        <Textarea
          id={`fix-a-${turnIndex}`}
          name="answer"
          rows={3}
          maxLength={4000}
          required
          placeholder="Type what your AI should say."
        />
        {state.fieldErrors?.answer ? (
          <p className="text-xs text-destructive">{state.fieldErrors.answer[0]}</p>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        <SubmitButton size="sm" pending={pending}>
          Teach my AI
        </SubmitButton>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
        <span className="ml-auto text-[11px] text-muted-foreground">Applies to the next call.</span>
      </div>
    </form>
  );
}
