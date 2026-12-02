import type { Metadata } from "next";
import Link from "next/link";
import { Phone } from "lucide-react";
import { RoiCalculator } from "@/components/roi-calculator";
import { Button } from "@/components/ui/button";
import { APP_NAME } from "@/config/app";
import { GUARANTEE_HEADLINE, resultsGuaranteeOn } from "@/config/guarantee";
import { env } from "@/lib/env";

export const metadata: Metadata = {
  title: "Missed-call calculator — what are unanswered calls costing you?",
  description:
    "Free calculator: enter how many calls you miss, what a customer is worth and how many callers become customers — see what missed calls cost you every month and every year.",
  alternates: { canonical: `${env.APP_URL.replace(/\/$/, "")}/calculator` },
};

/**
 * Free missed-call calculator — a public page for people who find us by
 * searching "how much do missed calls cost". Light-only (theme-routes.ts), no
 * account, no card. The numbers are the visitor's own arithmetic; see
 * lib/roi-calculator.ts for the honesty rules.
 */
export default function CalculatorPage() {
  const guarantee = resultsGuaranteeOn() ? GUARANTEE_HEADLINE : null;
  return (
    <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex h-16 max-w-5xl items-center gap-2.5 px-4 sm:px-6">
          <Link href="/" className="flex items-center gap-2.5">
            <span
              className="flex size-8 items-center justify-center rounded-lg text-white"
              style={{ background: "linear-gradient(135deg,#6366f1,#10b981)" }}
            >
              <Phone className="size-4" />
            </span>
            <span className="font-heading text-lg font-semibold tracking-tight">{APP_NAME}</span>
          </Link>
          <Button size="sm" className="ml-auto h-9" nativeButton={false} render={<Link href="/sign-up" />}>
            Start free
          </Button>
        </div>
      </header>

      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-10 sm:px-6 sm:py-14">
        <div className="mb-8 max-w-2xl space-y-3">
          <p className="text-xs font-semibold tracking-wider text-indigo-700 uppercase">Free calculator</p>
          <h1 className="font-heading text-3xl font-semibold tracking-tight text-balance sm:text-4xl">
            How much are your missed calls costing you?
          </h1>
          <p className="text-slate-600">
            Most callers who get voicemail don&apos;t leave a message — they call the next business on the list. Plug in
            your own numbers and see what that adds up to. No sign-up needed.
          </p>
        </div>

        <RoiCalculator guarantee={guarantee} />

        <div className="mt-10 flex flex-col items-start gap-3 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:flex-row sm:items-center">
          <div className="flex-1">
            <p className="font-heading text-lg font-semibold">Stop losing those calls.</p>
            <p className="text-sm text-slate-600">
              FrontDesk AI answers every call you miss, books the appointment and texts you the details. Free for two weeks,
              no card.
            </p>
          </div>
          <Button size="lg" nativeButton={false} render={<Link href="/sign-up" />}>
            Start your free trial
          </Button>
        </div>
      </main>

      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 px-4 py-6 text-sm text-slate-500 sm:px-6">
          <span>
            © {new Date().getFullYear()} {APP_NAME}
          </span>
          <span className="flex gap-4">
            <Link href="/terms" className="hover:text-slate-900">
              Terms
            </Link>
            <Link href="/privacy" className="hover:text-slate-900">
              Privacy
            </Link>
            <Link href="/sms-consent" className="hover:text-slate-900">
              SMS consent
            </Link>
            <Link href="/contact" className="hover:text-slate-900">
              Contact
            </Link>
          </span>
        </div>
      </footer>
    </div>
  );
}
