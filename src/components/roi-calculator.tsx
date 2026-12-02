"use client";

import { useActionState, useMemo, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Mail, PhoneMissed } from "lucide-react";
import { emailCalculatorBreakdownAction } from "@/lib/actions/calculator";
import { initialActionState } from "@/lib/actions/types";
import { formatCurrencyCents } from "@/lib/format";
import { calculateMissedCallRevenue, DEFAULT_INPUT, LIMITS, type CalculatorInput } from "@/lib/roi-calculator";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const money = (cents: number) => formatCurrencyCents(cents);

function NumberField({
  id,
  label,
  hint,
  value,
  onChange,
  prefix,
  suffix,
  min,
  max,
}: {
  id: string;
  label: string;
  hint: string;
  value: string;
  onChange: (v: string) => void;
  prefix?: string;
  suffix?: string;
  min: number;
  max: number;
}) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-sm font-medium text-slate-900">
        {label}
      </label>
      <div className="relative">
        {prefix ? (
          <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm text-slate-500">{prefix}</span>
        ) : null}
        <Input
          id={id}
          name={id}
          type="number"
          inputMode="decimal"
          min={min}
          max={max}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className={`h-11 bg-white text-base ${prefix ? "pl-7" : ""} ${suffix ? "pr-9" : ""}`}
        />
        {suffix ? (
          <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-slate-500">{suffix}</span>
        ) : null}
      </div>
      <p className="text-xs text-slate-500">{hint}</p>
    </div>
  );
}

/**
 * The free missed-call calculator. Everything above the email box runs in the
 * browser (no account, no request); the email box posts the raw inputs and the
 * server recomputes the numbers before saving or sending anything.
 */
export function RoiCalculator({ guarantee }: { guarantee: string | null }) {
  const [fields, setFields] = useState({
    missedCallsPerWeek: String(DEFAULT_INPUT.missedCallsPerWeek),
    avgJobValueDollars: String(DEFAULT_INPUT.avgJobValueDollars),
    closeRatePct: String(DEFAULT_INPUT.closeRatePct),
    recoveryPct: String(DEFAULT_INPUT.recoveryPct),
  });
  const set = (k: keyof CalculatorInput) => (v: string) => setFields((f) => ({ ...f, [k]: v }));
  const r = useMemo(() => calculateMissedCallRevenue(fields), [fields]);
  const [state, action, pending] = useActionState(emailCalculatorBreakdownAction, initialActionState);
  const L = LIMITS;

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_1.1fr]">
      <section aria-labelledby="calc-inputs" className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
        <h2 id="calc-inputs" className="font-heading text-lg font-semibold text-slate-900">
          Your numbers
        </h2>
        <div className="mt-5 space-y-5">
          <NumberField
            id="missedCallsPerWeek"
            label="Calls you miss in a typical week"
            hint="After hours, on jobs, at lunch, busy lines — your phone's missed-call list is a good guide."
            value={fields.missedCallsPerWeek}
            onChange={set("missedCallsPerWeek")}
            min={L.missedCallsPerWeek.min}
            max={L.missedCallsPerWeek.max}
          />
          <NumberField
            id="avgJobValueDollars"
            label="What a new customer is worth"
            hint="An average job or first appointment, in dollars."
            value={fields.avgJobValueDollars}
            onChange={set("avgJobValueDollars")}
            prefix="$"
            min={L.avgJobValueDollars.min}
            max={L.avgJobValueDollars.max}
          />
          <NumberField
            id="closeRatePct"
            label="How many callers become customers"
            hint="Of the people you do reach, the share who book or buy."
            value={fields.closeRatePct}
            onChange={set("closeRatePct")}
            suffix="%"
            min={L.closeRatePct.min}
            max={L.closeRatePct.max}
          />
          <div className="space-y-1.5">
            <label htmlFor="recoveryPct" className="flex items-center justify-between text-sm font-medium text-slate-900">
              <span>If FrontDesk wins back…</span>
              <span className="tabular-nums text-slate-600">{r.input.recoveryPct}% of them</span>
            </label>
            <input
              id="recoveryPct"
              name="recoveryPct"
              type="range"
              min={0}
              max={100}
              step={5}
              value={fields.recoveryPct}
              onChange={(e) => set("recoveryPct")(e.target.value)}
              className="w-full accent-indigo-600"
            />
            <p className="text-xs text-slate-500">Your assumption — change it to see how little it takes to pay off.</p>
          </div>
        </div>
      </section>

      <section aria-labelledby="calc-results" aria-live="polite" className="space-y-4">
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-6">
          <p className="flex items-center gap-2 text-sm font-medium text-rose-800">
            <PhoneMissed className="size-4" aria-hidden />
            Revenue at risk from missed calls
          </p>
          <h2 id="calc-results" className="sr-only">
            Results
          </h2>
          <p className="mt-2 font-heading text-4xl font-semibold tracking-tight text-rose-900 tabular-nums" data-testid="lost-monthly">
            {money(r.lostMonthlyCents)}
            <span className="text-lg font-medium text-rose-800/80"> / month</span>
          </p>
          <p className="mt-1 text-sm text-rose-800" data-testid="lost-yearly">
            {money(r.lostYearlyCents)} a year · about {Math.round(r.missedCallsPerMonth)} missed calls a month, roughly{" "}
            {r.lostCustomersPerMonth.toFixed(1)} customers
          </p>
        </div>

        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-6">
          <p className="text-sm font-medium text-emerald-800">
            If FrontDesk wins back {r.input.recoveryPct}% of them
          </p>
          <p className="mt-1 font-heading text-3xl font-semibold tracking-tight text-emerald-900 tabular-nums" data-testid="recovered-monthly">
            {money(r.recoveredMonthlyCents)}
            <span className="text-base font-medium text-emerald-800/80"> / month</span>
          </p>
          <p className="mt-2 text-sm text-emerald-900">
            {r.planName} is {money(r.planMonthlyCents)} a month
            {r.breakEvenCustomersPerMonth != null ? (
              <>
                {" "}
                — it pays for itself with{" "}
                <strong>
                  {r.breakEvenCustomersPerMonth} extra customer{r.breakEvenCustomersPerMonth === 1 ? "" : "s"}
                </strong>{" "}
                a month.
              </>
            ) : (
              "."
            )}{" "}
            {r.netMonthlyCents > 0 ? (
              <>
                That&apos;s <strong>{money(r.netMonthlyCents)}</strong> more a month than it costs.
              </>
            ) : null}
          </p>
          <p className="mt-2 text-xs text-emerald-800/80">
            Based only on the numbers you entered. It&apos;s arithmetic, not a forecast or a promise.
          </p>
        </div>

        {guarantee ? (
          <p className="rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm font-medium text-indigo-900">
            {guarantee}
          </p>
        ) : null}

        <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          {state.ok ? (
            <p className="flex items-start gap-2 text-sm text-slate-900" role="status">
              <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-emerald-600" aria-hidden />
              {state.message}
            </p>
          ) : (
            <form action={action} className="space-y-3">
              {/* Honeypot: invisible to people, irresistible to scripts. */}
              <div aria-hidden className="absolute -left-[9999px] h-0 w-0 overflow-hidden">
                <label>
                  Company
                  <input type="text" name="company" tabIndex={-1} autoComplete="off" />
                </label>
              </div>
              <input type="hidden" name="missedCallsPerWeek" value={r.input.missedCallsPerWeek} />
              <input type="hidden" name="avgJobValueDollars" value={r.input.avgJobValueDollars} />
              <input type="hidden" name="closeRatePct" value={r.input.closeRatePct} />
              <input type="hidden" name="recoveryPct" value={r.input.recoveryPct} />
              <label htmlFor="calc-email" className="text-sm font-medium text-slate-900">
                Email me this breakdown
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  id="calc-email"
                  name="email"
                  type="email"
                  required
                  autoComplete="email"
                  placeholder="you@yourbusiness.com"
                  className="h-11 bg-white text-base"
                  aria-invalid={Boolean(state.fieldErrors?.email)}
                />
                <Button type="submit" size="lg" disabled={pending} className="h-11 shrink-0">
                  <Mail className="size-4" />
                  {pending ? "Sending…" : "Send it"}
                </Button>
              </div>
              {state.fieldErrors?.email ? <p className="text-xs text-red-600">{state.fieldErrors.email[0]}</p> : null}
              {state.error ? <p className="text-xs text-red-600">{state.error}</p> : null}
              <p className="text-xs text-slate-500">
                We&apos;ll email this once and may follow up about FrontDesk AI. No spam; unsubscribe anytime. See our{" "}
                <Link href="/privacy" className="underline underline-offset-2 hover:text-slate-900">
                  Privacy Policy
                </Link>
                .
              </p>
            </form>
          )}
        </div>
      </section>
    </div>
  );
}
