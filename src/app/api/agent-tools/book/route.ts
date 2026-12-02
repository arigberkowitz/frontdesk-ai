import { authorizeAgentTool } from "@/lib/agent-tools-auth";
import { getCallByRetellId } from "@/lib/data/calls";
import {
  cancelAppointment,
  findUpcomingAppointmentsByPhone,
  hasOverlappingAppointment,
  reserveAppointment,
} from "@/lib/data/appointments";
import { findFreeProvider, listProviders } from "@/lib/data/providers";
import { listActiveBlocks } from "@/lib/data/availability-blocks";
import { calendarSlotIsFree, getBookingProviderForClient, type BookingProvider } from "@/lib/booking";
import { moveAppointmentEvent } from "@/lib/calendar-events";
import { offerFreedSlot } from "@/lib/agents/waitlist-backfill";
import { spokenDateTime } from "@/lib/slot-label";
import { blocksForProvider, businessWideBlocks, checkSlot, slotRefusal } from "@/lib/booking-window";
import { matchService, serviceClarification } from "@/lib/service-match";
import { parseInClientTimezone } from "@/lib/hours-util";
import { toE164 } from "@/lib/format";
import { notifyOwnerBooking, notifyOwnerCancellation, notifyOwnerVideoLinkFailed } from "@/lib/notify";
import {
  checkMeetingResult,
  discardZoomMeeting,
  meetingNote,
  planMeeting,
  type MeetingPlan,
} from "@/lib/meeting-links";
import { serviceLocation } from "@/lib/service-location";
import { sendBookingConfirmation } from "@/lib/appointment-texts";
import { recordSmsConsent } from "@/lib/data/sms-consents";
import { followupConsentWordingFor, parseTextConsentAsks } from "@/lib/text-consent-asks";
import { rememberCustomerLanguage } from "@/lib/data/customer-languages";
import { normalizeCustomerLanguage } from "@/lib/languages";
import { allowChatSms } from "@/lib/data/chat-limits";
import { after } from "next/server";
import { logger } from "@/lib/logger";
import { emitWebhook } from "@/lib/webhooks-emit";
import { cleanConflictCheck } from "@/lib/vertical-intake";
import { requestDeposit } from "@/lib/deposit-request";

/**
 * Take a calendar event back off when the booking behind it never happened.
 * An orphaned event is a phantom appointment: the business will honour it and
 * we have no record of who it's for.
 */
async function releaseExternalBooking(
  client: Parameters<typeof getBookingProviderForClient>[0] & { id: string; name: string; timezone: string; zoomSecret?: string | null },
  externalBookingId: string | null,
  zoomMeetingId: string | null = null,
): Promise<void> {
  // The Zoom meeting made for this booking goes with it.
  await discardZoomMeeting(client, zoomMeetingId);
  if (!externalBookingId) return;
  try {
    await getBookingProviderForClient(client).cancelBooking(externalBookingId);
  } catch (err) {
    logger.error("agent-tools.book.rollback_failed", {
      clientId: client.id,
      externalBookingId,
      error: err instanceof Error ? err.message : String(err),
      detail: "A calendar event exists with no appointment behind it — needs manual removal.",
    });
  }
}

import { cleanEmail } from "@/lib/email-address";

export const runtime = "nodejs";

export async function POST(req: Request): Promise<Response> {
  const auth = await authorizeAgentTool(req);
  if (!auth.ok) return auth.response;
  const { client, args, retellCallId, channel, call } = auth;

  const startAt = parseInClientTimezone(String(args.datetime ?? ""), client.timezone);
  if (!startAt) {
    return Response.json({ error: "I didn't catch a valid date and time." });
  }
  if (startAt.getTime() <= Date.now()) {
    return Response.json({
      message: "That time has already passed — what day and time works for you?",
    });
  }

  const match = matchService(String(args.service ?? ""), client.services);
  if (match.kind !== "exact") {
    return Response.json({ message: serviceClarification(match) });
  }
  const service = match.service;
  const location = serviceLocation(service);

  const durationMin = service.durationMin ?? 30;
  const endAt = new Date(startAt.getTime() + durationMin * 60_000);
  const customerName = String(args.name ?? "").trim();
  // A booking with an unusable number is a booking nobody can confirm, move, or
  // chase — and "ended with no way to call back" is one of the failures we
  // report to the business. Better to ask again on the call than to write a
  // record that quietly can't be acted on.
  // AI text replies (channel "sms"): the booking goes under the number that is
  // texting — the signed, Twilio-verified sender — never a number typed into
  // the conversation, so a text thread can't book (and later text) a stranger.
  const spokenPhone =
    channel === "sms" ? String(call.fromNumber ?? "").trim() : String(args.phone ?? "").trim();
  if (!spokenPhone) {
    return Response.json({ message: "What's the best callback number to put on the booking?" });
  }
  const customerPhone = toE164(spokenPhone);
  if (!customerPhone) {
    logger.info("agent-tools.book.unusable_phone", { clientId: client.id });
    return Response.json({
      message:
        "I didn't quite catch that number. Could you read me the ten digits one at a time?",
    });
  }

  // Reschedule (AI text replies): `reschedule_from` names the customer's
  // existing appointment. Only by text, where the sender is Twilio-verified —
  // the same caller-ID rule the cancel tool applies — so a thread can only
  // move its own appointments. Resolved before anything writes.
  const rescheduleArg = String(args.reschedule_from ?? "").trim();
  let moving: Awaited<ReturnType<typeof findUpcomingAppointmentsByPhone>>[number] | null = null;
  if (rescheduleArg) {
    if (channel !== "sms") {
      return Response.json({
        success: false,
        error:
          "Moving an appointment in one step only works by text. Book the new time, then cancel the old one with cancel_appointment.",
      });
    }
    const mine = await findUpcomingAppointmentsByPhone(client.id, customerPhone);
    const wanted = parseInClientTimezone(rescheduleArg, client.timezone);
    const hit = wanted
      ? mine.find((a) => Math.abs(a.startAt.getTime() - wanted.getTime()) < 60 * 60_000)
      : mine.length === 1
        ? mine[0]
        : undefined;
    if (!hit) {
      return Response.json({
        success: false,
        error:
          mine.length === 0
            ? "I couldn't find an upcoming appointment under the number they're texting from, so there's nothing to move. Hand the conversation to the owner."
            : `I couldn't tell which appointment to move. Their upcoming appointments: ${mine
                .slice(0, 4)
                .map((a) => `${a.service?.name ?? "appointment"} on ${spokenDateTime(a.startAt, client.timezone)}`)
                .join("; ")}. Ask which one, then call book_appointment again with reschedule_from set to its start time.`,
      });
    }
    moving = hit;
  }

  // ---------------------------------------------------------------------
  // Everything that can say no comes BEFORE anything that writes.
  //
  // This used to create the Google event first and check for a double-booking
  // second, so a clash left a real event on a real calendar with no appointment
  // behind it and nobody to clean it up. Check first, write last, and undo the
  // calendar event if the local insert falls over.
  // ---------------------------------------------------------------------

  const blocks = await listActiveBlocks(client.id);

  // A caller can name any time they like. Google's free/busy says nothing about
  // whether the business is even open — an empty calendar at 3 AM looks free —
  // so the hours and the owner's blocked-out windows are checked here.
  const verdict = checkSlot({
    hours: client.businessHours,
    blocks: businessWideBlocks(blocks),
    tz: client.timezone,
    startMs: startAt.getTime(),
    endMs: endAt.getTime(),
  });
  if (verdict === "closed" || verdict === "blocked") {
    return Response.json({ success: false, error: slotRefusal(verdict) });
  }

  // Double-booking guard. Staff mode: assign a free team member (honoring a
  // requested person); each person holds one appointment at a time. Otherwise:
  // capacity-aware per service (N providers = N overlapping slots; default 1).
  let providerId: string | null = null;
  let providerName: string | null = null;
  if (client.staffModeEnabled) {
    const preferred = String(args.person ?? "").trim() || null;
    const free = await findFreeProvider(client.id, startAt, endAt, preferred, {
      blocks,
      timezone: client.timezone,
    });
    if (!free) {
      return Response.json({
        success: false,
        error: preferred
          ? `${preferred} isn't available at that time. Offer a different time, or ask if someone else on the team is okay.`
          : "The whole team is booked at that time. Apologize briefly and offer a different time.",
      });
    }
    providerId = free.id;
    providerName = free.name;
  } else if (await hasOverlappingAppointment(client.id, startAt, endAt, service)) {
    return Response.json({
      success: false,
      error:
        "That time slot is already booked. Apologize briefly and offer the caller a different time.",
    });
  }

  // Sanity check on the assignment: a person on leave is not available, even if
  // their appointment book happens to be empty that afternoon.
  if (providerId && blocks.length) {
    const personBusy = checkSlot({
      hours: client.businessHours,
      blocks: blocksForProvider(blocks, providerId),
      tz: client.timezone,
      startMs: startAt.getTime(),
      endMs: endAt.getTime(),
    });
    if (personBusy === "blocked") {
      return Response.json({
        success: false,
        error: "That person is away at that time. Offer a different time or another team member.",
      });
    }
  }

  // Push to the booking provider if configured; always record locally. Resolving the
  // provider decrypts a stored secret, so keep it inside the try — a bad/rotated key
  // must degrade to a local booking, not 500 mid-call.
  let externalBookingId: string | null = null;
  let meetingUrl: string | null = null;
  // The email the caller gave (optional). For a VIDEO booking made by phone it
  // goes on the calendar event so their provider emails them the invite with
  // the link. Not on web chat: there an anonymous visitor types the address,
  // and an invite from the owner's own account must not be mailable to anyone.
  const customerEmail = cleanEmail(args.email) ?? moving?.customerEmail ?? null;
  const inviteGuest = location.type === "video" && channel === "voice" && Boolean(customerEmail);
  // What kind of link this booking gets, and (for Zoom) the meeting already made.
  let plan: MeetingPlan = {
    location,
    fields: { locationType: location.type },
    zoomMeetingId: null,
    setupFailure: null,
  };
  // A reschedule whose old appointment already has a Google / Outlook event
  // moves that event in place AFTER the local reserve (see below), instead of
  // creating a second event now.
  let mover: BookingProvider | null = null;
  try {
    // Staff sharing one calendar: it's only full when every person is taken
    // (see GoogleCalendarBookingProvider.busy), so say how many there are.
    const staffCapacity = client.staffModeEnabled
      ? Math.max(1, (await listProviders(client.id)).filter((p) => p.isActive).length)
      : undefined;
    const provider = getBookingProviderForClient(client, { staffCapacity });
    if (provider.isConfigured()) {
      if (moving?.externalBookingId && provider.moveBooking) mover = provider;
      // A caller-named time must be free on the REAL calendar too (Google and
      // Outlook don't refuse overlapping events). Nothing has been written yet.
      if (!(await calendarSlotIsFree(provider, startAt, endAt))) {
        logger.info("agent-tools.book.calendar_busy", { clientId: client.id });
        return Response.json({
          success: false,
          error:
            "That time is already taken on the business's calendar. Apologize briefly and offer a different time (check availability first).",
        });
      }
      if (!mover) {
        // Video → make the link (Meet / Teams on the calendar, or a Zoom
        // meeting on the owner's Zoom). A link that can't be made never fails
        // the booking; it's alerted on below.
        plan = await planMeeting({
          client,
          service,
          provider,
          startAt,
          durationMin,
          serviceAddress: String(args.service_address ?? ""),
        });
        const r = await provider.createBooking({
          startAt: startAt.toISOString(),
          durationMin,
          customerName,
          customerPhone,
          timezone: client.timezone,
          ...plan.fields,
          ...(inviteGuest ? { customerEmail: customerEmail!, inviteCustomer: true } : {}),
        });
        externalBookingId = r.externalBookingId;
        meetingUrl = r.meetingUrl ?? null;
      }
    }
  } catch (err) {
    // A Zoom meeting made for a booking whose event then failed would be left
    // on the owner's Zoom with nothing behind it.
    await discardZoomMeeting(client, plan.zoomMeetingId);
    logger.error("agent-tools.book.provider_failed", {
      clientId: client.id,
      error: err instanceof Error ? err.message : String(err),
    });
    // The real calendar refused (slot taken, outside hours, auth issue). Never
    // tell the caller "booked" when nothing landed on the actual calendar.
    return Response.json({
      success: false,
      error:
        "That time isn't available on the calendar after all. Apologize and offer the caller a different time.",
    });
  }

  const callRow = retellCallId ? await getCallByRetellId(client.id, retellCallId) : null;
  // Re-checked and inserted atomically: the pre-flight check above is for
  // giving the caller a fast, kind answer; this is the one that's actually
  // binding. Between them sits every other caller on the line right now.
  let appt;
  try {
    appt = await reserveAppointment(
      client.id,
      {
        callId: callRow?.id ?? null,
        // Moving an appointment keeps the name it was booked under unless a
        // new one was given.
        customerName: customerName || moving?.customerName || null,
        customerPhone: customerPhone || null,
        customerEmail,
        serviceAddress:
          String(args.service_address ?? "").trim().slice(0, 300) || moving?.serviceAddress || null,
        serviceId: service.id ?? null,
        providerId,
        startAt,
        endAt,
        status: "booked",
        externalBookingId,
        meetingUrl,
        zoomMeetingId: plan.zoomMeetingId,
      },
      service,
    );
  } catch (err) {
    // The event is already on their calendar and we have nothing to attach it
    // to. Take it back off — an orphan event is a phantom appointment that the
    // business will honour and we have no record of.
    logger.error("agent-tools.book.local_insert_failed", {
      clientId: client.id,
      externalBookingId,
      error: err instanceof Error ? err.message : String(err),
    });
    await releaseExternalBooking(client, externalBookingId, plan.zoomMeetingId);
    return Response.json({
      success: false,
      error:
        "Something went wrong saving that booking. Apologize, take their name and number, and say the team will call to confirm.",
    });
  }

  if (!appt) {
    // Someone else took it in the seconds we spent talking to the calendar.
    logger.info("agent-tools.book.lost_race", { clientId: client.id, startAt: startAt.toISOString() });
    await releaseExternalBooking(client, externalBookingId, plan.zoomMeetingId);
    return Response.json({
      success: false,
      error:
        "That time was just taken by someone else. Apologize briefly and offer the caller a different time.",
    });
  }

  if (moving) {
    // Bring the calendar along, then release the old time. The event move
    // never blocks: the new appointment is already reserved.
    if (mover) {
      const moved = await moveAppointmentEvent(client, moving, appt, { service, provider: mover });
      appt = {
        ...appt,
        externalBookingId: moved.externalBookingId,
        meetingUrl: moved.meetingUrl,
        zoomMeetingId: moved.zoomMeetingId ?? null,
      };
    } else if (moving.externalBookingId) {
      await releaseExternalBooking(client, moving.externalBookingId, moving.zoomMeetingId ?? null);
    }
    const released = await cancelAppointment(client.id, moving.id);
    if (released) {
      after(() =>
        offerFreedSlot(client, {
          startAt: released.startAt,
          endAt: released.endAt,
          serviceId: released.serviceId,
        }),
      );
      // The owner's alert goes out after the reply: the caller is waiting.
      after(() =>
        notifyOwnerCancellation(client, released, "text").catch((err) =>
          logger.error("agent-tools.book.cancel_alert_failed", {
            clientId: client.id,
            appointmentId: released.id,
            error: err instanceof Error ? err.message : String(err),
          }),
        ),
      );
    }
    logger.info("agent-tools.book.rescheduled", { clientId: client.id, from: moving.id, to: appt.id });
  }

  // The owner's "new booking" text and email go out AFTER the reply. Awaiting
  // them here made the caller wait, in silence, for Twilio and the mail API
  // before the agent could say "you're booked" (2–5 seconds on a slow day).
  // The booking is already saved; an alert that fails is logged, not fatal.
  // Law office conflict check: the other party the caller named. Shown in the
  // owner's alert and the webhook; ignored for any other kind of business.
  const conflictCheck = cleanConflictCheck(args.conflict_check, client.industry);
  after(() =>
    notifyOwnerBooking(client, appt, conflictCheck ? { conflictCheck } : undefined).catch((err) =>
      logger.error("agent-tools.book.owner_alert_failed", {
        clientId: client.id,
        appointmentId: appt.id,
        error: err instanceof Error ? err.message : String(err),
      }),
    ),
  );

  // Video appointment whose link couldn't be made: the booking stands, the
  // owner is told (and the agent is told, below, not to promise a link).
  const meetingFailure = checkMeetingResult(plan, appt.meetingUrl);
  if (meetingFailure) {
    logger.warn("agent-tools.book.video_link_missing", {
      clientId: client.id,
      appointmentId: appt.id,
      reason: meetingFailure.reason,
    });
    after(() =>
      notifyOwnerVideoLinkFailed(client, appt, meetingFailure).catch((err) =>
        logger.error("agent-tools.book.video_alert_failed", {
          clientId: client.id,
          appointmentId: appt.id,
          error: err instanceof Error ? err.message : String(err),
        }),
      ),
    );
  }

  // Declared before the after() callbacks below that read it (it used to be
  // declared after them, which only worked because after() runs later).
  // By text there is no separate "may we text you?" ask: the customer is
  // already in a text conversation and the AI's reply confirms the booking.
  // So no consent receipt and no separate confirmation/reminder series is
  // started from an SMS booking (an open product decision — see DECISIONS.md).
  const consented =
    channel !== "sms" && (args.sms_consent === true || String(args.sms_consent) === "true");
  // The language the caller spoke (multilingual agents pass it), so their
  // texts follow it. Unknown or unsupported → null → English, as before.
  const language = normalizeCustomerLanguage(args.language);
  if (language) {
    after(() => rememberCustomerLanguage({ clientId: client.id, phone: customerPhone, language }));
  }
  // On the anonymous web chat, "yes, text me" is typed by whoever is at the
  // keyboard about whatever number they typed. Cap how many texts the chat can
  // make this business send, per number and per day, so it can't be used to
  // text strangers. Voice consent comes from the caller on a recorded line.
  const mayText =
    consented &&
    (channel !== "web_chat" || (await allowChatSms(client.id, customerPhone, "booking_confirmation")));
  if (consented && !mayText) {
    logger.warn("agent-tools.book.chat_sms_capped", { clientId: client.id, appointmentId: appt.id });
  }

  // The deposit goes out while they still have the appointment in mind. Asked
  // for three days later it just gets ignored.
  after(() =>
    requestDeposit({
      client,
      appointment: appt,
      serviceDepositCents: service.depositCents,
      smsConsent: mayText,
      language,
    }),
  );

  after(() =>
    emitWebhook(client.id, "appointment.booked", {
      appointmentId: appt.id,
      customerName: appt.customerName,
      customerPhone: appt.customerPhone,
      service: service.name,
      startAt: appt.startAt.toISOString(),
      endAt: appt.endAt?.toISOString() ?? null,
      status: appt.status,
      source: "ai_call",
      callId: callRow?.id ?? null,
      ...(conflictCheck ? { conflictCheck } : {}),
    }),
  );

  // The confirmation text the caller was asked about, and agreed to, moments
  // ago. Until now the agent asked, they said yes, and nothing was ever sent.
  // Sent inline so it lands while they're still holding the phone.
  if (consented) {
    // The receipt the privacy policy promises: who said yes, when, on which
    // call, to which version of the ask. Until now the yes lived for
    // milliseconds as a tool argument and vanished — the one fact a business
    // needs if a text is ever disputed, and we were throwing it away.
    after(() =>
      recordSmsConsent({ clientId: client.id, phone: customerPhone, callId: callRow?.id, language }),
    );
    // The separate, optional follow-up ask (win-back, review, recall texts).
    // Voice only, and only while the owner's switch is on RIGHT NOW: a stale
    // prompt from before they switched it off records nothing.
    const followupYes =
      args.followup_text_consent === true || String(args.followup_text_consent ?? "") === "true";
    if (followupYes && channel === "voice") {
      if (parseTextConsentAsks(client.setupFlags).followup) {
        after(() =>
          recordSmsConsent({
            clientId: client.id,
            phone: customerPhone,
            callId: callRow?.id,
            wording: followupConsentWordingFor(language),
          }),
        );
      } else {
        logger.info("agent-tools.book.followup_consent_ignored", { clientId: client.id });
      }
    }
  }
  if (mayText) {
    after(() =>
      sendBookingConfirmation(client, appt, service.name, language, { locationType: location.type }).catch((err) =>
        logger.error("agent-tools.book.confirmation_failed", {
          clientId: client.id,
          appointmentId: appt.id,
          error: err instanceof Error ? err.message : String(err),
        }),
      ),
    );
  } else {
    logger.info("agent-tools.book.no_sms_consent", { clientId: client.id, appointmentId: appt.id });
  }

  if (moving) {
    return Response.json({
      success: true,
      confirmation_id: appt.id,
      message: `Moved ${service.name} from ${spokenDateTime(moving.startAt, client.timezone)} to ${spokenDateTime(appt.startAt, client.timezone)}${providerName ? ` with ${providerName}` : ""}. The old time is already released — do NOT call cancel_appointment.`,
    });
  }

  // What to say about the link. "I've sent you a video link" only when it
  // exists and actually reached them: the invite to their email, or the
  // confirmation text they agreed to.
  const note = meetingNote({
    location,
    calendarProvider: client.calendarProvider,
    link: appt.meetingUrl ?? null,
    invited: inviteGuest && Boolean(appt.meetingUrl),
    texted: mayText,
    channel,
    customerPhone,
  });

  return Response.json({
    success: true,
    confirmation_id: appt.id,
    message: `Booked ${service.name}${providerName ? ` with ${providerName}` : ""} for ${customerName || "you"} on ${spokenDateTime(appt.startAt, client.timezone)}. We'll see you then!${note}`,
  });
}
