"use client";

import { useActionState } from "react";
import { ArrowUpRight } from "lucide-react";
import { toast } from "sonner";
import { changePlanAction } from "@/lib/actions/billing";
import { initialActionState, type ActionState } from "@/lib/actions/types";
import { SubmitButton } from "@/components/form/submit-button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { PLANS, PRO_EXTRAS, planList, type PlanKey } from "@/config/plans";
import type { MinutesUsage } from "@/lib/minutes";
import { planSwitchWarning } from "@/lib/forwarding-change";

const fmt = (cents: number) => `$${Math.round(cents / 100)}`;

/** Settings card: the plan you're on, minutes used, and switching plans. */
export function PlanCard({
  clientId,
  plan,
  usage,
  interval = "month",
  plusTax = false,
  paidMonthlyCents = null,
}: {
  /**
   * The monthly equivalent of what their subscription charges (a yearly plan
   * is its yearly price / 12), from the subscription row. Earlier customers keep the price they signed at, so this
   * wins over today's list price for the plan they're on.
   */
  paidMonthlyCents?: number | null;
  /** What they actually pay: prices are quoted per month or per year to match. */
  interval?: "month" | "year";
  clientId: string;
  plan: PlanKey;
  usage: MinutesUsage;
  /** STRIPE_AUTOMATIC_TAX=on: prices are exclusive, so say so. */
  plusTax?: boolean;
}) {
  const [, action, pending] = useActionState(async (prev: ActionState, fd: FormData) => {
    const next = await changePlanAction(prev, fd);
    if (next.error) toast.error(next.error);
    else if (next.message) toast.success(next.message);
    return next;
  }, initialActionState);

  const current = PLANS[plan];
  const per = interval === "year" ? "/yr" : "/mo";
  const tax = plusTax ? " + applicable tax" : "";
  const price = (cents: number) => fmt(interval === "year" ? cents * 10 : cents) + per + tax;
  // The stored value is a monthly equivalent (yearly price / 12), so a yearly
  // plan's charge is 12 of them. List prices (`price`) are on the 10-month basis.
  const paidPrice = (monthlyEquivalentCents: number) =>
    fmt(interval === "year" ? monthlyEquivalentCents * 12 : monthlyEquivalentCents) + per + tax;
  const others = planList().filter((p) => p.key !== plan);
  const bar =
    usage.tone === "over" ? "bg-red-500" : usage.tone === "near" ? "bg-amber-500" : "bg-emerald-500";

  const onPro = plan === "pro" || plan === "scale";

  return (
    <Card id="plan" className="scroll-mt-20">
      <CardHeader>
        <CardTitle>Your plan: {current?.name ?? plan}</CardTitle>
        <CardDescription>{current
            ? `${paidMonthlyCents != null ? paidPrice(paidMonthlyCents) : price(current.monthlyPriceCents)}${interval === "year" ? " (billed yearly)" : ""} · no overage charges`
            : null}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-1.5">
          {usage.percent !== null ? (
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted" aria-hidden>
              <div className={`h-full ${bar}`} style={{ width: `${usage.percent}%` }} />
            </div>
          ) : null}
          <p className="text-sm text-muted-foreground" data-testid="minutes-used">
            {usage.text}
          </p>
        </div>
        {onPro ? null : (
          <p className="rounded-lg border border-indigo-500/30 bg-indigo-500/5 px-3 py-2 text-sm" data-testid="pro-compare">
            <span className="font-medium">Pro is {price(PLANS.pro.monthlyPriceCents)}, one flat monthly price.</span>{" "}
            It adds {PRO_EXTRAS.slice(0, -1).join(", ")} and {PRO_EXTRAS.at(-1)}.
          </p>
        )}
        {planSwitchWarning(plan, others.map((p) => p.key)) ? (
          <p
            role="note"
            data-testid="rescue-switch-warning"
            className="rounded-lg border border-amber-500/40 bg-amber-50 px-3 py-2 text-sm text-amber-950"
          >
            {planSwitchWarning(plan, others.map((p) => p.key))}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {others.map((p) => {
            const up = p.monthlyPriceCents > (current?.monthlyPriceCents ?? 0);
            return (
              <form key={p.key} action={action}>
                <input type="hidden" name="clientId" value={clientId} />
                <input type="hidden" name="plan" value={p.key} />
                <SubmitButton pending={pending} size="sm" variant={up ? "default" : "outline"}>
                  {up ? <ArrowUpRight className="size-4" /> : null}
                  {up ? "Upgrade" : "Switch"} to {p.name} · {price(p.monthlyPriceCents)}
                </SubmitButton>
              </form>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">Changes are prorated and your receptionist updates within a minute.</p>
      </CardContent>
    </Card>
  );
}
