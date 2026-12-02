"use client";

import { useActionState, useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { PhoneForwarded } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { dismissForwardingChangeAction } from "@/lib/actions/setup";
import { initialActionState } from "@/lib/actions/types";

/**
 * "Your call forwarding needs updating" — shown on every portal page after a
 * plan switch to/from Missed-Call Rescue, or when a lapsed trial's owner got a
 * new number (forwarding-change.ts). Stays until a forwarding test passes or
 * the owner says it's done. Light theme only, like the rest of the portal.
 */
export function ForwardingChangeBanner({
  clientId,
  title,
  paragraphs,
  canDismiss,
}: {
  clientId: string;
  title: string;
  paragraphs: string[];
  /** Hidden in an operator preview, which must not change the owner's state. */
  canDismiss: boolean;
}) {
  const router = useRouter();
  const [state, action, pending] = useActionState(dismissForwardingChangeAction, initialActionState);

  useEffect(() => {
    if (state.ok) router.refresh();
    else if (state.error) toast.error(state.error);
  }, [state]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div
      role="alert"
      data-testid="forwarding-change-banner"
      className="flex flex-wrap items-start gap-3 border-b border-amber-500/40 bg-amber-50 px-4 py-3 text-sm text-amber-950 sm:px-6"
    >
      <PhoneForwarded className="mt-0.5 size-4 shrink-0 text-amber-700" />
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-semibold">{title}</p>
        {paragraphs.map((p) => (
          <p key={p}>{p}</p>
        ))}
        <p>
          <Link href="/portal/settings/phone" className="font-medium underline underline-offset-2">
            Get the exact codes and test it
          </Link>
        </p>
      </div>
      {canDismiss ? (
        <form action={action}>
          <input type="hidden" name="clientId" value={clientId} />
          <Button type="submit" size="sm" variant="outline" disabled={pending}>
            I&apos;ve updated it
          </Button>
        </form>
      ) : null}
    </div>
  );
}
