import { describe, expect, it } from "vitest";
import { AGENT_BUDGET_TRACKER, budgetFor, WIDGET_BUDGET_TRACKER } from "./chat-budget.js";

const env = { CHAT_DAILY_CEILING_USD: "2.00", CHAT_AGENT_DAILY_CEILING_USD: "1.00" };

describe("budgetFor (the day's ceiling, split, 2026-12-07)", () => {
  it("the website widget spends against its own share, under the tracker it always had", () => {
    expect(budgetFor("widget", env)).toEqual({ tracker: WIDGET_BUDGET_TRACKER, ceilingUsd: "2.00" });
    expect(WIDGET_BUDGET_TRACKER).toBe("global");
  });

  it("agents' questions, on either channel, spend against theirs", () => {
    expect(budgetFor("mcp", env)).toEqual({ tracker: AGENT_BUDGET_TRACKER, ceilingUsd: "1.00" });
    expect(budgetFor("rest", env)).toEqual({ tracker: AGENT_BUDGET_TRACKER, ceilingUsd: "1.00" });
    expect(AGENT_BUDGET_TRACKER).not.toBe(WIDGET_BUDGET_TRACKER);
  });
});
