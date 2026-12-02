import { NextResponse } from "next/server";
import { calendarReturnPath, parseCalendarOAuthState } from "@/lib/calendar-oauth";
import { applyClientEdit } from "@/lib/agent-publish";
import { cookies } from "next/headers";
import { timingSafeEqual } from "node:crypto";
import { getCurrentDbUserSafe, userMayEditClient } from "@/lib/auth-guard";
import { getClient, updateClient } from "@/lib/data/clients";
import { exchangeCodeForTokens } from "@/lib/google-calendar";
import { encryptSecret } from "@/lib/crypto";
import { clearCalendarNeedsReconnect } from "@/lib/calendar-disconnect";
import { logger } from "@/lib/logger";

export const runtime = "nodejs";

const OAUTH_STATE_COOKIE = "gcal_oauth_state";
const OAUTH_COOKIE_PATH = "/api/calendar/google";

/** OAuth callback: store the (encrypted) refresh token on the client. */
export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const { clientId, nonce, from } = parseCalendarOAuthState(url.searchParams.get("state"));
  const oauthError = url.searchParams.get("error");

  const back = (status: string) => {
    const res = NextResponse.redirect(new URL(calendarReturnPath(from, status), req.url));
    // Clear the one-time CSRF cookie on the way out.
    res.cookies.set(OAUTH_STATE_COOKIE, "", { path: OAUTH_COOKIE_PATH, maxAge: 0 });
    return res;
  };

  // CSRF: the nonce in `state` must match the one-time cookie set when the flow started.
  const cookieNonce = (await cookies()).get(OAUTH_STATE_COOKIE)?.value;
  const nonceOk =
    !!nonce &&
    !!cookieNonce &&
    nonce.length === cookieNonce.length &&
    timingSafeEqual(Buffer.from(nonce), Buffer.from(cookieNonce));
  if (!nonceOk) {
    logger.warn("calendar.google.state_mismatch", { clientId });
    return back("error");
  }

  const user = await getCurrentDbUserSafe();
  if (!user) return NextResponse.redirect(new URL("/sign-in", req.url));
  // Tenant rule lives in one place — a role-specific check here would let a
  // client_admin act on another business in the same house-agency org.
  // Editor rule, not just tenant access: connecting replaces the calendar the
  // AI books into, which the Cal.com connect action already limits to
  // editors. Staff could do it here with a plain link.
  if (!(await userMayEditClient(user, clientId))) {
    return new Response("Forbidden", { status: 403 });
  }
  const client = await getClient(user.orgId, clientId);
  if (!client) return new Response("Client not found", { status: 404 });

  if (oauthError || !code) return back("error");

  try {
    const { refreshToken, email } = await exchangeCodeForTokens(code);
    if (!refreshToken) return back("noaccess");
    await updateClient(user.orgId, clientId, {
      calendarProvider: "google",
      calendarSecret: encryptSecret(refreshToken),
      calendarId: "primary",
      calendarAccount: email,
      calendarConnectedAt: new Date(),
      // A (re)connect may be a different account: old picks don't carry over.
      calendarBusyIds: null,
    });
    await clearCalendarNeedsReconnect(clientId);
    // Booking just became possible — republish so the live agent starts
    // offering it (the prompt only promises booking when a calendar is
    // connected). Best-effort: applyClientEdit never throws.
    await applyClientEdit(user, clientId);
    return back("connected");
  } catch (err) {
    logger.error("calendar.google.callback_failed", {
      clientId,
      error: err instanceof Error ? err.message : String(err),
    });
    return back("error");
  }
}
