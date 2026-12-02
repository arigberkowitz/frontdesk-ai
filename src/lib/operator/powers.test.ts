import { describe, expect, it } from "vitest";
import { effectiveRole, hasOperatorPowers } from "./powers";

describe("hasOperatorPowers", () => {
  it("an operator of an agency workspace has them", () => {
    expect(hasOperatorPowers({ role: "operator", orgKind: "agency", superAdmin: false })).toBe(true);
  });
  it("a legacy self-serve 'operator' of their own business workspace does NOT", () => {
    expect(hasOperatorPowers({ role: "operator", orgKind: "business", superAdmin: false })).toBe(false);
    expect(hasOperatorPowers({ role: "operator", orgKind: null, superAdmin: false })).toBe(false);
  });
  it("the platform owner always does, whatever their workspace says", () => {
    expect(hasOperatorPowers({ role: "operator", orgKind: "business", superAdmin: true })).toBe(true);
  });
  it("owners and staff never do", () => {
    expect(hasOperatorPowers({ role: "client_admin", orgKind: "agency", superAdmin: false })).toBe(false);
    expect(hasOperatorPowers({ role: "client_viewer", orgKind: "agency", superAdmin: true })).toBe(false);
  });
});

describe("effectiveRole", () => {
  it("downgrades a business workspace's operator to its owner role", () => {
    expect(effectiveRole({ role: "operator", orgKind: "business", superAdmin: false })).toBe("client_admin");
  });
  it("leaves real operators and other roles alone", () => {
    expect(effectiveRole({ role: "operator", orgKind: "agency", superAdmin: false })).toBe("operator");
    expect(effectiveRole({ role: "operator", orgKind: "business", superAdmin: true })).toBe("operator");
    expect(effectiveRole({ role: "client_viewer", orgKind: "business", superAdmin: false })).toBe("client_viewer");
  });
});
