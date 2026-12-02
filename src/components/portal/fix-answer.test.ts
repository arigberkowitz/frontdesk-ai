import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/actions/fix-answer", () => ({ fixAnswerFromCallAction: vi.fn() }));
vi.mock("@/components/portal/call-audio-player", () => ({ seekRecording: vi.fn() }));

const { CallTranscript } = await import("./call-transcript");

const turns = [
  { role: "agent" as const, speaker: "Riley", text: "Thanks for calling Acme.", startSec: null },
  { role: "user" as const, speaker: "Caller", text: "Do you do weekends?", startSec: null },
  { role: "agent" as const, speaker: "Riley", text: "No, we're closed weekends.", startSec: null },
];
const render = (fix?: { clientId: string; callId: string } | null) =>
  renderToStaticMarkup(createElement(CallTranscript, { turns, flagged: [], hasRecording: false, fix }));

describe("transcript: Fix this answer", () => {
  it("offers it next to every AI turn (and only AI turns) when the viewer can edit", () => {
    const html = render({ clientId: "c1", callId: "k1" });
    expect(html.match(/Fix this answer/g)).toHaveLength(2);
    expect(html).toContain('data-testid="fix-answer-open-0"');
    expect(html).toContain('data-testid="fix-answer-open-2"');
    expect(html).not.toContain('data-testid="fix-answer-open-1"'); // the caller's turn
  });

  it("shows nothing for viewers who can't edit (locked staff) or when not wired", () => {
    expect(render(null)).not.toContain("Fix this answer");
    expect(render(undefined)).not.toContain("Fix this answer");
  });
});

describe("light theme only", () => {
  it("the new UI uses no dark: variants", () => {
    for (const f of [
      "src/components/portal/fix-answer.tsx",
      "src/components/portal/trades-cards.tsx",
      "src/components/roi-calculator.tsx",
      "src/app/calculator/page.tsx",
    ]) {
      expect(readFileSync(resolve(process.cwd(), f), "utf8"), f).not.toMatch(/\bdark:/);
    }
  });
});
