import { afterEach, describe, expect, it } from "vitest";
import { GUARANTEE_HEADLINE, resultsGuaranteeOn } from "./guarantee";

describe("results guarantee", () => {
  const prev = process.env.RESULTS_GUARANTEE;
  afterEach(() => {
    if (prev === undefined) delete process.env.RESULTS_GUARANTEE;
    else process.env.RESULTS_GUARANTEE = prev;
  });

  it("is OFF unless Ari turns it on — no unapproved promise ships by default", () => {
    delete process.env.RESULTS_GUARANTEE;
    expect(resultsGuaranteeOn()).toBe(false);
    process.env.RESULTS_GUARANTEE = "true";
    expect(resultsGuaranteeOn()).toBe(false);
    process.env.RESULTS_GUARANTEE = "on";
    expect(resultsGuaranteeOn()).toBe(true);
  });

  it("the wording is the one Ari proposed", () => {
    expect(GUARANTEE_HEADLINE).toBe("Books 5 appointments in your first 30 days — or your next month is free.");
  });
});
