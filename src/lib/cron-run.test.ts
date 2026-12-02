import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { captureCheckIn, captureException, flush, authorizeCron } = vi.hoisted(() => ({
  captureCheckIn: vi.fn((..._a: unknown[]) => "chk_1"),
  captureException: vi.fn(),
  flush: vi.fn(async () => true),
  authorizeCron: vi.fn<(req: Request, route: string) => Response | null>(() => null),
}));
vi.mock("@sentry/nextjs", () => ({ captureCheckIn, captureException, flush }));
vi.mock("@/lib/cron-auth", () => ({ authorizeCron }));

import { CRON_SCHEDULES, cronRoute } from "@/lib/cron-run";

const req = () => new Request("https://x.test/api/cron/digest");

beforeEach(() => {
  captureCheckIn.mockClear();
  captureException.mockClear();
  flush.mockClear();
  authorizeCron.mockReset();
  authorizeCron.mockReturnValue(null);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("cronRoute", () => {
  it("an unauthorized call runs nothing and checks in nothing (a probe must not look like a heartbeat)", async () => {
    authorizeCron.mockReturnValue(new Response("Unauthorized", { status: 401 }));
    const handler = vi.fn();
    const res = await cronRoute("digest", handler)(req());
    expect(res.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
    expect(captureCheckIn).not.toHaveBeenCalled();
  });

  it("a good run checks in started → ok, with the monitor's schedule", async () => {
    const res = await cronRoute("digest", async () => Response.json({ ok: true }))(req());
    expect(res.status).toBe(200);
    const [start, cfg] = captureCheckIn.mock.calls[0] as unknown as [Record<string, unknown>, Record<string, unknown>];
    expect(start).toMatchObject({ monitorSlug: "cron-digest", status: "in_progress" });
    expect(cfg.schedule).toEqual({ type: "crontab", value: CRON_SCHEDULES.digest });
    const [end] = captureCheckIn.mock.calls[1] as unknown as [Record<string, unknown>];
    expect(end).toMatchObject({ monitorSlug: "cron-digest", status: "ok", checkInId: "chk_1" });
    expect(flush).toHaveBeenCalled();
  });

  it("a run that finishes but answers 500 (every business failed) is an error check-in and a report", async () => {
    const res = await cronRoute("digest", async () => Response.json({ ok: false }, { status: 500 }))(req());
    expect(res.status).toBe(500);
    expect(captureCheckIn.mock.calls[1][0]).toMatchObject({ status: "error" });
    expect(captureException).toHaveBeenCalledTimes(1); // via logger.error("cron.reported_failure")
    expect(captureException.mock.calls[0][1].fingerprint).toEqual(["cron.reported_failure", "digest"]);
  });

  it("a job that throws is reported with its stack and answered as a JSON 500, not a bare crash", async () => {
    const boom = new Error("neon is suspended");
    const res = await cronRoute("recall", async () => {
      throw boom;
    })(req());
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false, error: "neon is suspended" });
    expect(captureException.mock.calls[0][0]).toBe(boom);
    expect(captureCheckIn.mock.calls[1][0]).toMatchObject({ status: "error" });
    expect(flush).toHaveBeenCalled();
  });

  it("monitoring failing never stops the job", async () => {
    captureCheckIn.mockImplementation(() => {
      throw new Error("sentry down");
    });
    const res = await cronRoute("digest", async () => Response.json({ ok: true }))(req());
    expect(res.status).toBe(200);
    captureCheckIn.mockImplementation(() => "chk_1");
  });
});

/* ------------- the monitor schedules must match vercel.json ------------- */

type Field = (n: number) => boolean;
function parseField(src: string, min: number, max: number): number[] {
  const out = new Set<number>();
  for (const part of src.split(",")) {
    if (part === "*") for (let i = min; i <= max; i++) out.add(i);
    else if (part.includes("-")) {
      const [a, b] = part.split("-").map(Number);
      for (let i = a; i <= b; i++) out.add(i);
    } else out.add(Number(part));
  }
  return [...out].sort((a, b) => a - b);
}
const expand = (cron: string) => {
  const [m, h, dom, mon, dow] = cron.split(/\s+/);
  expect([dom, mon]).toEqual(["*", "*"]);
  return { minutes: parseField(m, 0, 59), hours: parseField(h, 0, 23), dow: parseField(dow, 0, 6) };
};
void (null as unknown as Field);

describe("CRON_SCHEDULES vs vercel.json", () => {
  const vercel = JSON.parse(readFileSync(resolve(process.cwd(), "vercel.json"), "utf8")) as {
    crons: { path: string; schedule: string }[];
  };
  const byJob = new Map<string, string[]>();
  for (const c of vercel.crons) {
    const job = c.path.replace("/api/cron/", "");
    byJob.set(job, [...(byJob.get(job) ?? []), c.schedule]);
  }

  it("every scheduled job has a monitor schedule, and nothing extra", () => {
    expect([...byJob.keys()].sort()).toEqual(Object.keys(CRON_SCHEDULES).sort());
  });

  it.each([...byJob.entries()])("%s runs exactly when its monitor expects", (job, schedules) => {
    const want = new Set<string>();
    for (const s of schedules) {
      const { minutes, hours, dow } = expand(s);
      for (const h of hours) for (const m of minutes) for (const d of dow) want.add(`${d}-${h}:${m}`);
    }
    const { minutes, hours, dow } = expand(CRON_SCHEDULES[job]);
    const got = new Set<string>();
    for (const h of hours) for (const m of minutes) for (const d of dow) got.add(`${d}-${h}:${m}`);
    expect([...got].sort()).toEqual([...want].sort());
  });

  // The old schedule left 01:00 → 16:00 UTC (15 hours) with no run, so a late
  // visit's review request waited most of a day.
  it("review requests run hourly across the whole US day, so none waits more than an hour", () => {
    const hours = new Set(
      vercel.crons
        .filter((c) => c.path === "/api/cron/review-requests")
        .map((c) => Number(c.schedule.split(" ")[1])),
    );
    // 9am Eastern in winter is 14:00 UTC; 7pm Pacific in summer is 02:00 UTC next day.
    for (const h of [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2]) expect(hours.has(h), `hour ${h}`).toBe(true);
    // The longest gap between consecutive runs (wrapping the day).
    const sorted = [...hours].sort((a, b) => a - b);
    let longest = 0;
    for (let i = 0; i < sorted.length; i++) {
      const next = sorted[(i + 1) % sorted.length];
      longest = Math.max(longest, (next - sorted[i] + 24) % 24 || 24);
    }
    expect(longest).toBeLessThanOrEqual(10); // only the overnight stretch nobody is texted in
    // …and no more of the daytime 15h hole.
    for (let h = 13; h < 24; h++) expect(hours.has(h)).toBe(true);
  });

  it("stays under Vercel's 100 cron limit", () => {
    expect(vercel.crons.length).toBeLessThan(100);
  });
});
