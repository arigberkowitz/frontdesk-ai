import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/lib/actions/calculator", () => ({ emailCalculatorBreakdownAction: vi.fn() }));

const { RoiCalculator } = await import("./roi-calculator");

describe("RoiCalculator", () => {
  it("renders the default scenario: $3,900/mo at risk, $46,800/yr, break-even vs the real price", () => {
    const html = renderToStaticMarkup(createElement(RoiCalculator, { guarantee: null }));
    expect(html).toContain("$3,900");
    expect(html).toContain("$46,800 a year");
    expect(html).toContain("Missed-Call Rescue is $199 a month");
    expect(html).toContain("1</strong>");
    expect(html).toContain("Email me this breakdown");
    expect(html).toContain("arithmetic, not a forecast or a promise");
  });

  it("has the honeypot and the raw inputs the server recomputes from", () => {
    const html = renderToStaticMarkup(createElement(RoiCalculator, { guarantee: null }));
    expect(html).toContain('name="company"');
    for (const n of ["missedCallsPerWeek", "avgJobValueDollars", "closeRatePct", "recoveryPct"]) {
      expect(html).toContain(`name="${n}"`);
    }
  });

  it("shows the guarantee only when it's passed in (it's off by default)", () => {
    expect(renderToStaticMarkup(createElement(RoiCalculator, { guarantee: null }))).not.toMatch(/Books 5 appointments/);
    expect(
      renderToStaticMarkup(createElement(RoiCalculator, { guarantee: "Books 5 appointments in your first 30 days — or your next month is free." })),
    ).toContain("Books 5 appointments");
  });
});
