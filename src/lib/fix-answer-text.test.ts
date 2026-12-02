import { describe, expect, it } from "vitest";
import { precedingCallerQuestion } from "./fix-answer-text";
import type { Turn } from "./call-moment";

const t = (role: Turn["role"], text: string): Turn => ({ role, speaker: role, text, startSec: null });

describe("precedingCallerQuestion", () => {
  const turns = [
    t("agent", "Thanks for calling Acme."),
    t("user", "Do you do weekend appointments?"),
    t("agent", "No, we're closed weekends."),
    t("agent", "Anything else?"),
  ];
  it("finds the caller turn the AI was answering", () => {
    expect(precedingCallerQuestion(turns, 2)).toBe("Do you do weekend appointments?");
  });
  it("is empty for the greeting and stops at an earlier AI turn", () => {
    expect(precedingCallerQuestion(turns, 0)).toBe("");
    expect(precedingCallerQuestion(turns, 3)).toBe("");
  });
  it("trims very long questions", () => {
    const long = "word ".repeat(200);
    const q = precedingCallerQuestion([t("user", long), t("agent", "ok")], 1);
    expect(q.length).toBeLessThanOrEqual(300);
    expect(q.endsWith("…")).toBe(true);
  });
});
