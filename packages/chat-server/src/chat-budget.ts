import type { Channel } from "./agent-ask.js";

/**
 * Which daily spending ceiling a turn spends against (owner's decision, 2026-12-07). The existing
 * $3.00 is split rather than raised: $2.00 for the website widget, $1.00 for agents' questions
 * (ask_touchstone and POST /v1/ask), so a bot spread over many addresses can use up only the agents'
 * share, never switch off the website chat. Each is its own ChatBudgetTracker instance; the website's
 * keeps the name it always had, so the day's spend so far carries over.
 */
export const WIDGET_BUDGET_TRACKER = "global";
export const AGENT_BUDGET_TRACKER = "agents";

export interface CeilingEnv {
  CHAT_DAILY_CEILING_USD: string;
  CHAT_AGENT_DAILY_CEILING_USD: string;
}

export function budgetFor(channel: Channel, env: CeilingEnv): { tracker: string; ceilingUsd: string } {
  return channel === "widget"
    ? { tracker: WIDGET_BUDGET_TRACKER, ceilingUsd: env.CHAT_DAILY_CEILING_USD }
    : { tracker: AGENT_BUDGET_TRACKER, ceilingUsd: env.CHAT_AGENT_DAILY_CEILING_USD };
}
