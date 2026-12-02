/**
 * Who really holds OPERATOR powers — comping a business for free, running the
 * operator's own checkout, buying phone numbers without a plan, setting trial
 * codes. Pure, so the rule is unit-tested without a session.
 *
 * `users.role = "operator"` alone is NOT enough. Before self-serve signups were
 * auto-attached to the house agency, a fresh signup with no agency to join
 * bootstrapped their OWN workspace and was written in as role "operator" of an
 * organization of kind "business". Those accounts still exist, and a bare role
 * check treated them as the platform operator: they could comp themselves,
 * open the operator checkout, or skip the plan gate on number purchases.
 *
 * The role only means something inside an AGENCY workspace — an org the
 * platform owner governs (auth-guard.ts upgrades the super-admin's workspace to
 * an agency; nothing a signup does can). The platform owner (SUPER_ADMIN_EMAILS)
 * always qualifies, so Ari can never be locked out by a workspace-kind mixup.
 */
export interface PowerFacts {
  role: "operator" | "client_admin" | "client_viewer" | string;
  /** kind of the user's own workspace ("agency" | "business"), null if unknown */
  orgKind: string | null;
  superAdmin: boolean;
}

export function hasOperatorPowers(f: PowerFacts): boolean {
  if (f.role !== "operator") return false;
  return f.superAdmin || f.orgKind === "agency";
}

/**
 * The role to treat this user as when deciding what they may do. A "business"
 * workspace's operator is that business's owner — a client_admin — never the
 * platform operator.
 */
export function effectiveRole<R extends string>(f: PowerFacts & { role: R }): R | "client_admin" {
  if (f.role !== "operator") return f.role;
  return hasOperatorPowers(f) ? f.role : "client_admin";
}
