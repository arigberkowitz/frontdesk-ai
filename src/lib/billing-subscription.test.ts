import { describe, expect, it } from "vitest";
import { EXISTING_SUB_STATUSES, shouldIgnoreSubscriptionEvent } from "./billing-subscription";

describe("shouldIgnoreSubscriptionEvent", () => {
  it("lets the current subscription's own cancel through (a real cancellation)", () => {
    expect(
      shouldIgnoreSubscriptionEvent({
        incomingId: "sub_1",
        incomingStatus: "canceled",
        currentId: "sub_1",
        currentStatus: "past_due",
      }),
    ).toBe(false);
  });

  it("ignores a canceled duplicate when another subscription is still current", () => {
    expect(
      shouldIgnoreSubscriptionEvent({
        incomingId: "sub_old",
        incomingStatus: "canceled",
        currentId: "sub_live",
        currentStatus: "active",
      }),
    ).toBe(true);
  });

  it("ignores an incomplete_expired leftover after a second checkout succeeded", () => {
    expect(
      shouldIgnoreSubscriptionEvent({
        incomingId: "sub_abandoned",
        incomingStatus: "incomplete_expired",
        currentId: "sub_live",
        currentStatus: "trialing",
      }),
    ).toBe(true);
  });

  it("does not ignore a new active subscription (it should become current)", () => {
    expect(
      shouldIgnoreSubscriptionEvent({
        incomingId: "sub_new",
        incomingStatus: "active",
        currentId: "sub_old",
        currentStatus: "active",
      }),
    ).toBe(false);
  });
});

describe("EXISTING_SUB_STATUSES", () => {
  it("blocks a second checkout for any in-flight subscription, including past_due", () => {
    expect(EXISTING_SUB_STATUSES.has("active")).toBe(true);
    expect(EXISTING_SUB_STATUSES.has("past_due")).toBe(true);
    expect(EXISTING_SUB_STATUSES.has("incomplete")).toBe(true);
    expect(EXISTING_SUB_STATUSES.has("canceled")).toBe(false);
  });
});
