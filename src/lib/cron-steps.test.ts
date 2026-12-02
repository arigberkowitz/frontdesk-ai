import { describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn(), flush: vi.fn() }));
import { runSteps } from "@/lib/cron-steps";

describe("runSteps", () => {
  it("runs every step in order and returns each result", async () => {
    const order: string[] = [];
    const out = await runSteps("r", {
      a: async () => (order.push("a"), 1),
      b: async () => (order.push("b"), "two"),
    });
    expect(order).toEqual(["a", "b"]);
    expect(out.results).toEqual({ a: 1, b: "two" });
    expect(out.failed).toEqual([]);
  });

  it("a step that throws never skips the steps after it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const later = vi.fn(async () => "ran");
    const out = await runSteps("r", {
      cleanup: async () => {
        throw new Error("db hiccup");
      },
      trial: later,
    });
    expect(later).toHaveBeenCalledTimes(1);
    expect(out.failed).toEqual(["cleanup"]);
    expect(out.results.cleanup).toBeUndefined();
    expect(out.results.trial).toBe("ran");
  });
});
