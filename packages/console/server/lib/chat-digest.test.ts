import { describe, expect, it } from "vitest";
import {
  CHAT_AGENT_DAYS_SQL,
  CHAT_COSTS_TODAY_SQL,
  CHAT_DIGEST_STATEMENTS,
  CHAT_QUOTES_SQL,
  CHAT_TODAY_SQL,
  summariseChatDigest,
} from "./chat-digest.js";

describe("the Chat analytics figures", () => {
  it("count visitors only: every query leaves our internal test chats out", () => {
    // Six sub-queries in the today figures and three in the quotes, each filtered; the cost and agent queries.
    expect(CHAT_TODAY_SQL.match(/internal = 0/g)?.length).toBe(6);
    expect(CHAT_QUOTES_SQL.match(/internal = 0/g)?.length).toBe(3);
    expect(CHAT_COSTS_TODAY_SQL).toContain("internal = 0");
    expect(CHAT_AGENT_DAYS_SQL).toContain("internal = 0");
    for (const sql of CHAT_DIGEST_STATEMENTS) expect(sql).toMatch(/^SELECT /);
  });
});

describe("the corrected quote and agent figures (2026-12-07)", () => {
  it("counts a decline only where a payment can be followed (MCP), and the website and REST as not measured", () => {
    expect(CHAT_QUOTES_SQL).toMatch(/channel = 'mcp' AND .*paid_call_followed = 0/);
    expect(CHAT_QUOTES_SQL).toMatch(/channel IN \('widget', 'rest'\) AND .*quote_offered = 1 AND last_message_at/);
    expect(CHAT_QUOTES_SQL).not.toMatch(/channel IN \('widget', 'rest'\)[^)]*paid_call_followed/);
  });

  it("leaves known monitors out of the agent questions and counts them apart; the closing question is the website's", () => {
    expect(CHAT_AGENT_DAYS_SQL).toContain("visitor_type != 'agent-monitor'");
    expect(CHAT_AGENT_DAYS_SQL).toContain("visitor_type = 'agent-monitor'");
    expect(CHAT_AGENT_DAYS_SQL).toContain("c.channel IN ('mcp', 'rest')");
    expect(CHAT_TODAY_SQL).toMatch(/channel = 'widget' AND closing_asked_at IS NOT NULL\) AS closing_asked/);
  });

  it("splits today's spend between the website and agents, exactly", () => {
    const r = summariseChatDigest([], [{}], [
      { cost_usd: "0.1", channel: "widget" },
      { cost_usd: "0.2", channel: "rest" },
      { cost_usd: "0.3", channel: "mcp" },
    ]);
    expect(r.today).toMatchObject({ spent_usd: "0.6", spent_widget_usd: "0.1", spent_agents_usd: "0.5" });
    expect(r.agent_questions).toEqual([]);
    expect(r.quotes_7d).toEqual({ mcp_declined: 0, mcp_paid: 0, unmeasured: 0 });
  });
});
