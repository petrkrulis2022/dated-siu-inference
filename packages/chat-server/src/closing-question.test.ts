import { describe, expect, it } from "vitest";
import {
  CLOSING_QUESTION,
  isClosingAnswer,
  shouldAskClosingQuestion,
  withClosingQuestion,
} from "./closing-question.js";

describe("the closing question", () => {
  it("uses the owner's exact words", () => {
    expect(CLOSING_QUESTION).toBe("Would you pay for a quote, and why or why not?");
  });

  it("is not asked on the first message of an ordinary conversation", () => {
    expect(
      shouldAskClosingQuestion({ alreadyAsked: false, visitorMessages: 1, quoteOffered: false }),
    ).toBe(false);
  });

  it("is asked with the reply to the visitor's second message", () => {
    expect(
      shouldAskClosingQuestion({ alreadyAsked: false, visitorMessages: 2, quoteOffered: false }),
    ).toBe(true);
  });

  it("is asked at once when the visitor wanted a quote or a conversion", () => {
    expect(
      shouldAskClosingQuestion({ alreadyAsked: false, visitorMessages: 1, quoteOffered: true }),
    ).toBe(true);
  });

  it("is asked at most once per conversation", () => {
    expect(
      shouldAskClosingQuestion({ alreadyAsked: true, visitorMessages: 5, quoteOffered: true }),
    ).toBe(false);
  });

  it("goes on its own line after the reply", () => {
    expect(withClosingQuestion("Dated SIU is ...  ")).toBe(
      `Dated SIU is ...\n\n${CLOSING_QUESTION}`,
    );
  });

  it("takes the next visitor message after the question as the answer, and only that one", () => {
    expect(
      isClosingAnswer({ closing_asked_at: "2026-11-30T15:00:00.000Z", closing_answered: 0 }),
    ).toBe(true);
    expect(
      isClosingAnswer({ closing_asked_at: "2026-11-30T15:00:00.000Z", closing_answered: 1 }),
    ).toBe(false);
    expect(isClosingAnswer({ closing_asked_at: null, closing_answered: 0 })).toBe(false);
    expect(isClosingAnswer(null)).toBe(false);
  });
});

describe("the closing question is for the website widget only (2026-12-07)", () => {
  it("is never asked on an agent channel, however the conversation goes", () => {
    for (const channel of ["mcp", "rest"] as const) {
      expect(shouldAskClosingQuestion({ alreadyAsked: false, visitorMessages: 2, quoteOffered: true, channel })).toBe(false);
    }
  });

  it("is still asked on the widget, as before", () => {
    expect(shouldAskClosingQuestion({ alreadyAsked: false, visitorMessages: 2, quoteOffered: false, channel: "widget" })).toBe(true);
  });
});
