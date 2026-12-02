import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  seen: new Set<string>(),
  fail: false,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/db", () => ({
  db: {
    insert: () => ({
      values: ({ key }: { key: string }) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            if (m.fail) throw new Error('relation "sms_send_claims" does not exist');
            if (m.seen.has(key)) return [];
            m.seen.add(key);
            return [{ key }];
          },
        }),
      }),
    }),
    delete: () => ({ where: async () => undefined }),
  },
}));

import { claimSmsSend } from "./sms-claims";

beforeEach(() => {
  m.seen.clear();
  m.fail = false;
});

describe("claimSmsSend", () => {
  it("lets exactly one of two runs send the same text", async () => {
    const results = await Promise.all([
      claimSmsSend("appointment_reminder:a1:2026-12-03T17:00:00.000Z"),
      claimSmsSend("appointment_reminder:a1:2026-12-03T17:00:00.000Z"),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("does not block different texts", async () => {
    expect(await claimSmsSend("recall:a1:2026-12")).toBe(true);
    expect(await claimSmsSend("recall:a2:2026-12")).toBe(true);
  });

  it("fails open when the ledger table isn't migrated yet", async () => {
    m.fail = true;
    expect(await claimSmsSend("recall:a1:2026-12")).toBe(true);
  });
});
