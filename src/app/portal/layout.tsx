import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { Phone } from "lucide-react";
import { getPortalEditAccess, resolvePortalClient } from "@/lib/auth-guard";
import { getClientByIdUnsafe } from "@/lib/data/clients";
import { countUnreadMessages } from "@/lib/data/sms-messages";
import { PortalSidebar, PortalTabBar } from "@/components/portal/portal-nav";
import { CopilotBubble } from "@/components/portal/copilot-bubble";
import { UserMenuButton } from "@/components/user-menu-button";
import { CommandPalette } from "@/components/command-palette";
import { LiveCallStrip } from "@/components/portal/live-call-strip";
import { env, integrations } from "@/lib/env";
import { getTrialState } from "@/lib/data/trial";
import { getTrialProgress } from "@/lib/data/trial-progress";
import { daysLeftLabel, trialStripSummary, upgradePlan } from "@/lib/trial-progress";
import { formatCurrencyCents } from "@/lib/format";
import { TrialStrip } from "@/components/portal/trial-strip";
import { SuspendedPage } from "@/components/portal/suspended-page";
import { isSuspended } from "@/lib/operator/suspension";
import { forwardingNotice, shouldShowForwardingBanner } from "@/lib/forwarding-change";
import { ForwardingChangeBanner } from "@/components/portal/forwarding-change-banner";
import { numberReleaseDate } from "@/lib/billing-hold";

/**
 * "Add to Home Screen" for owners: the portal installs as its own app
 * (public/portal.webmanifest — a static file because browsers fetch manifests
 * without cookies, and everything under /portal is behind sign-in). Only the
 * portal links it, so the marketing site and operator dashboard don't offer
 * an install that would land somewhere else.
 */
export const metadata: Metadata = {
  manifest: "/portal.webmanifest",
  appleWebApp: { capable: true, title: "FrontDesk", statusBarStyle: "default" },
  icons: { apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180" }] },
};

/** Light browser chrome to match the light-only portal header. */
export const viewport: Viewport = {
  themeColor: "#f5f6fb",
};

/** "Dec 5" — the day an unpaid trial's number is released (billing-hold.ts). */
function releaseDay(trialEndsAt: Date): string {
  return numberReleaseDate(trialEndsAt).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export default async function PortalLayout({ children }: { children: React.ReactNode }) {
  const { clientId, preview } = await resolvePortalClient();
  const [client, unreadMessages] = await Promise.all([
    getClientByIdUnsafe(clientId),
    // Never throws (0 until the sms_messages migration has run).
    countUnreadMessages(clientId),
  ]);
  // An operator suspended or deleted this business: owners and staff see only
  // a suspended page (an operator previewing still sees the portal, with a banner).
  if (!preview && (!client || isSuspended(client))) {
    return <SuspendedPage closed={!client} businessName={client?.name} />;
  }
  const showTeam = Boolean(client && (client.staffModeEnabled || client.companySize !== "solo"));

  // Trial countdown on every page (the Overview has the full card instead).
  const trial = await getTrialState(clientId);
  let strip: React.ComponentProps<typeof TrialStrip> | null = null;
  if (client && (trial.active || trial.expired)) {
    const [progress, access] = await Promise.all([
      getTrialProgress(clientId),
      getPortalEditAccess(clientId),
    ]);
    const plan = upgradePlan(client.setupFlags?.intendedPlan);
    strip = {
      headline: trial.expired
        ? client.retellPhoneNumber
          ? `Your free trial has ended — your AI is only taking messages${
              trial.endsAt ? `. Pick a plan by ${releaseDay(trial.endsAt)} to keep your number` : ""
            }`
          : "Your free trial has ended — pick a plan to turn your AI back on"
        : daysLeftLabel(trial.daysLeft),
      shortHeadline: trial.expired
        ? "Free trial ended"
        : trial.daysLeft <= 0
          ? "Last day of trial"
          : `${trial.daysLeft} day${trial.daysLeft === 1 ? "" : "s"} left in trial`,
      summary: progress ? trialStripSummary(progress) : null,
      urgent: trial.expired || trial.daysLeft <= 3,
      upgrade:
        !preview && access.isAdmin && integrations.stripe()
          ? { clientId, planKey: plan.key, label: `Upgrade — pay ${formatCurrencyCents(plan.monthlyPriceCents)} today${env.STRIPE_AUTOMATIC_TAX ? " + applicable tax" : ""}` }
          : null,
    };
  }

  return (
    <div data-fd-app="portal" className="flex min-h-screen flex-col">
      {preview ? (
        <div className="flex items-center justify-between gap-3 border-b border-amber-500/40 bg-amber-500/15 px-4 py-2 text-sm text-amber-800 dark:text-amber-300 sm:px-6">
          <span>
            Operator preview — this is the portal exactly as{" "}
            <strong>{client?.name ?? "this client"}</strong> sees it (their data only).
          </span>
          <Link
            href="/exit-preview"
            className="shrink-0 font-medium underline underline-offset-2"
            prefetch={false}
          >
            Exit preview
          </Link>
        </div>
      ) : null}
      {preview && isSuspended(client) ? (
        <div role="status" className="border-b border-red-500/40 bg-red-500/10 px-4 py-2 text-sm text-red-800 sm:px-6">
          This company is suspended — its owners see only a suspended page.
        </div>
      ) : null}
      <header className="fd-header sticky top-0 z-30 flex h-16 items-center gap-3 border-b bg-background/80 px-4 backdrop-blur sm:px-6">
        <div
          className="fd-mark flex size-8 items-center justify-center rounded-lg text-white"
          style={{ background: "linear-gradient(135deg,#6a3df5,#0e7490)" }}
        >
          <Phone className="size-4" />
        </div>
        <div className="min-w-0">
          <p className="truncate font-heading text-sm font-semibold leading-tight">
            {client?.name ?? "Your business"}
          </p>
          <p className="text-xs font-medium tracking-wide text-muted-foreground leading-tight">FrontDesk AI</p>
        </div>
        <div className="ml-auto flex items-center gap-2 sm:gap-3">
          <CommandPalette portal />
          <UserMenuButton />
        </div>
      </header>
      <LiveCallStrip clientId={clientId} />
      {strip ? <TrialStrip {...strip} /> : null}
      {client && shouldShowForwardingBanner(client.setupFlags) ? (
        <ForwardingChangeBanner
          clientId={clientId}
          canDismiss={!preview}
          {...forwardingNotice(client.setupFlags!.forwardingChange!, client.retellPhoneNumber)}
        />
      ) : null}
      <div className="flex flex-1">
        {/* Desktop: grouped left rail. Phones use the bottom tab bar below. */}
        <aside className="hidden w-64 shrink-0 border-r border-border/60 bg-white/50 backdrop-blur-sm md:block">
          <div className="sticky top-16 max-h-[calc(100vh-4rem)] overflow-y-auto px-3 py-6">
            <PortalSidebar showTeam={showTeam} unreadMessages={unreadMessages} />
          </div>
        </aside>
        {/* Phones: the bottom padding clears the tab bar AND the assistant
            bubble that floats above it (bubble top ≈ 9.5rem + safe area), so
            the last card on every page can scroll fully into view. */}
        <main className="min-w-0 flex-1 px-4 pb-[calc(10.5rem+env(safe-area-inset-bottom))] pt-6 sm:px-6 md:pb-10 lg:px-10 lg:pt-10">
          <div className="fd-fade-up fd-portal-content mx-auto w-full max-w-5xl">{children}</div>
        </main>
      </div>
      <PortalTabBar showTeam={showTeam} unreadMessages={unreadMessages} />
      {/* Owner copilot on every portal page. Not the customer-facing
          ChatBubble / widget.js — that can't see the owner's data. */}
      <CopilotBubble preview={preview} />
      <footer className="border-t border-border/70 px-4 py-4 text-center text-xs text-muted-foreground sm:px-6">
        FrontDesk AI ·{" "}
        <Link
          href="/terms"
          target="_blank"
          className="underline-offset-2 hover:text-foreground hover:underline"
        >
          Terms
        </Link>{" "}
        ·{" "}
        <Link
          href="/privacy"
          target="_blank"
          className="underline-offset-2 hover:text-foreground hover:underline"
        >
          Privacy
        </Link>
      </footer>
    </div>
  );
}
