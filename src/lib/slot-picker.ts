/**
 * Pure helpers that decide WHICH open times the agent offers.
 *
 * Three complaints from the field, all in how the offered list was built:
 *  - the eight times were almost always eight consecutive slots on the first
 *    open morning (a caller hears "Monday 9, 9:30, 10, 10:30…");
 *  - times 2 minutes away were offered (the caller can't possibly make them);
 *  - appointments sat back to back with no gap.
 *
 * No I/O here, so every rule is unit-tested.
 */

/** Earliest a time may be offered, counted from now. */
export const MIN_LEAD_MINUTES = 60;
/** Gap kept before and after an existing appointment or calendar event. */
export const DEFAULT_BUFFER_MINUTES = 15;
/** How many times the agent offers at once. */
export const OFFER_COUNT = 8;

export interface BusySpan {
  start: string; // ISO
  end: string; // ISO
}

export interface SlotLite {
  startAt: string;
  endAt: string;
}

/** Widen every busy span by `bufferMin` on both sides (the gap between appointments). */
export function withBuffer(busy: BusySpan[], bufferMin: number): Array<readonly [number, number]> {
  const pad = Math.max(0, bufferMin) * 60_000;
  const out: Array<readonly [number, number]> = [];
  for (const b of busy) {
    const s = Date.parse(b.start);
    const e = Date.parse(b.end);
    if (Number.isFinite(s) && Number.isFinite(e)) out.push([s - pad, e + pad] as const);
  }
  return out;
}

/**
 * The stretches of time where AT LEAST `capacity` of the given spans overlap.
 *
 * With capacity 1 that is just the union of the spans. With a team of three
 * sharing one calendar it is only the stretches where all three are taken, so
 * one person's appointment no longer makes the whole business look full.
 */
export function capacityBusy(spans: BusySpan[], capacity: number): BusySpan[] {
  const cap = Math.max(1, Math.floor(capacity));
  const edges: Array<[number, number]> = [];
  for (const sp of spans) {
    const s = Date.parse(sp.start);
    const e = Date.parse(sp.end);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) continue;
    edges.push([s, 1], [e, -1]);
  }
  // Ends before starts at the same instant: touching spans don't overlap.
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: BusySpan[] = [];
  let depth = 0;
  let from: number | null = null;
  for (const [t, d] of edges) {
    const before = depth;
    depth += d;
    if (before < cap && depth >= cap) from = t;
    if (before >= cap && depth < cap && from !== null) {
      if (t > from) out.push({ start: new Date(from).toISOString(), end: new Date(t).toISOString() });
      from = null;
    }
  }
  return out;
}

/** Local calendar day ("2026-08-03") and hour (0-23) of an instant in `timeZone`. */
function localDayAndHour(iso: string, timeZone: string): { day: string; hour: number } {
  const p: Record<string, string> = {};
  for (const part of new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso)))
    if (part.type !== "literal") p[part.type] = part.value;
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

/**
 * Choose up to `limit` slots from a chronologically ordered list, spread out.
 *
 * Days are taken in order, and each day contributes a morning and an afternoon
 * time before any day contributes a second of either. Eight times over a normal
 * week therefore span about four days and both halves of the day, instead of
 * eight half-hour steps through the first morning. If a day has only mornings
 * (or only afternoons) it simply contributes those. The result is returned in
 * chronological order.
 */
export function spreadSlots<T extends SlotLite>(slots: T[], timeZone: string, limit = OFFER_COUNT): T[] {
  if (slots.length <= limit) return [...slots].sort(byStart);

  type Day = { morning: T[]; afternoon: T[] };
  const days = new Map<string, Day>();
  for (const s of [...slots].sort(byStart)) {
    const { day, hour } = localDayAndHour(s.startAt, timeZone);
    const bucket = days.get(day) ?? { morning: [], afternoon: [] };
    (hour < 12 ? bucket.morning : bucket.afternoon).push(s);
    days.set(day, bucket);
  }

  // Per-day pick order: morning, afternoon, morning, afternoon…
  const queues = [...days.values()].map((d) => {
    const q: T[] = [];
    for (let i = 0; i < Math.max(d.morning.length, d.afternoon.length); i++) {
      if (d.morning[i]) q.push(d.morning[i]);
      if (d.afternoon[i]) q.push(d.afternoon[i]);
    }
    return q;
  });

  const picked: T[] = [];
  // Each pass hands every day (in date order) up to two more slots.
  for (let pass = 0; picked.length < limit; pass++) {
    let tookAny = false;
    for (const q of queues) {
      for (const s of q.slice(pass * 2, pass * 2 + 2)) {
        if (picked.length >= limit) break;
        picked.push(s);
        tookAny = true;
      }
      if (picked.length >= limit) break;
    }
    if (!tookAny) break;
  }
  return picked.sort(byStart);
}

const byStart = (a: SlotLite, b: SlotLite) => Date.parse(a.startAt) - Date.parse(b.startAt);

/**
 * Drop slots that start too soon, or that run into (or sit right next to) a
 * busy span. `busy` is in epoch ms and is expected to be buffer-widened already.
 */
export function clearSlots<T extends SlotLite>(
  slots: T[],
  opts: { nowMs: number; minLeadMin?: number; busy: Array<readonly [number, number]> },
): T[] {
  const earliest = opts.nowMs + (opts.minLeadMin ?? MIN_LEAD_MINUTES) * 60_000;
  return slots.filter((s) => {
    const st = Date.parse(s.startAt);
    const en = Date.parse(s.endAt);
    if (!(st >= earliest)) return false;
    return !opts.busy.some(([bs, be]) => st < be && en > bs);
  });
}

export interface ExistingAppointment {
  startAt: Date;
  endAt: Date | null;
  serviceId: string | null;
}

/**
 * FrontDesk's own appointments as busy spans, following the same capacity rules
 * the booking step enforces (so a time is never offered that booking would then
 * refuse, nor hidden when booking would accept it):
 *  - staff mode: full only when every active person is taken;
 *  - a service with several providers: full when that many of ITS bookings overlap;
 *  - otherwise (one person): any overlap at all.
 */
export function appointmentBusy(
  appts: ExistingAppointment[],
  rules: { staffCapacity?: number; serviceId?: string | null; serviceCapacity?: number | null },
): BusySpan[] {
  const toSpan = (a: ExistingAppointment): BusySpan => ({
    start: a.startAt.toISOString(),
    end: (a.endAt ?? new Date(a.startAt.getTime() + 30 * 60_000)).toISOString(),
  });
  const staff = Math.floor(rules.staffCapacity ?? 0);
  if (staff >= 1) return capacityBusy(appts.map(toSpan), staff);
  const cap = Math.max(1, Math.floor(rules.serviceCapacity ?? 1));
  if (cap <= 1) return appts.map(toSpan);
  return capacityBusy(
    appts.filter((a) => a.serviceId === (rules.serviceId ?? null)).map(toSpan),
    cap,
  );
}
