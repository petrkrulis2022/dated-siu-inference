import { describe, expect, it } from "vitest";
import {
  CALLS_FUNNEL_SQL,
  CHATS_CONVERSATIONS_SQL,
  CHATS_LIMIT,
  CHATS_MESSAGES_SQL,
  sumDecimals,
  summariseChats,
  summariseFunnel,
} from "./chats.js";

const conv = (id: string, over: Record<string, unknown> = {}) => ({
  session_id: id,
  visitor_type: "agent",
  started_at: "2026-12-02T10:00:00.000Z",
  last_message_at: "2026-12-02T10:05:00.000Z",
  message_count: 3,
  quote_offered: 0,
  paid_call_followed: 0,
  closing_asked_at: null,
  closing_answered: 0,
  errors: 0,
  ended_without_answer: 0,
  ...over,
});
const msg = (id: string, role: string, content: string, over: Record<string, unknown> = {}) => ({
  session_id: id,
  role,
  content,
  created_at: "2026-12-02T10:01:00.000Z",
  kind: "message",
  cost_usd: null,
  ...over,
});

describe("the Chats statements", () => {
  it("are constant SELECTs, limited to the latest conversations, with the funnel over a fixed window", () => {
    for (const sql of [CHATS_CONVERSATIONS_SQL, CHATS_MESSAGES_SQL, CALLS_FUNNEL_SQL]) expect(sql).toMatch(/^SELECT /);
    expect(CHATS_CONVERSATIONS_SQL).toContain(`ORDER BY started_at DESC LIMIT ${CHATS_LIMIT}`);
    expect(CHATS_CONVERSATIONS_SQL).toContain("internal");
    expect(CHATS_MESSAGES_SQL).toContain(`LIMIT ${CHATS_LIMIT}`);
    expect(CALLS_FUNNEL_SQL).toContain("date('now', '-30 day')");
  });
});

describe("summariseChats", () => {
  it("puts each conversation's messages under it, in order, with its cost summed exactly", () => {
    const r = summariseChats(
      [conv("a"), conv("b", { visitor_type: "human" })],
      [
        msg("a", "user", "what is an SIU?"),
        msg("b", "user", "hello"),
        msg("a", "assistant", "one basket of verified work", { cost_usd: "0.000123456789" }),
        msg("a", "assistant", "more", { cost_usd: "0.1" }),
      ],
    );
    expect(r.conversations.map((c) => c.session_id)).toEqual(["a", "b"]);
    expect(r.conversations[0]!.messages.map((m) => m.content)).toEqual(["what is an SIU?", "one basket of verified work", "more"]);
    expect(r.conversations[0]!.cost_usd).toBe("0.100123456789");
    expect(r.conversations[1]!.cost_usd).toBe("0");
    expect(r.totals).toMatchObject({ conversations: 2, agent: 1, human: 1, unknown: 0 });
  });

  it("shows the visitor's answer to the closing question", () => {
    const r = summariseChats(
      [conv("a", { closing_asked_at: "2026-12-02T10:04:00.000Z", closing_answered: 1, quote_offered: 1 })],
      [msg("a", "user", "No: I only needed the free number.", { kind: "closing_answer" })],
    );
    expect(r.conversations[0]).toMatchObject({ closing_asked: true, closing_answered: true, quote_offered: true, closing_answer: "No: I only needed the free number." });
    expect(r.totals).toMatchObject({ quote_offered: 1, closing_answered: 1 });
  });

  it("copes with an empty database and odd values", () => {
    expect(summariseChats([], []).totals.conversations).toBe(0);
    const r = summariseChats([conv("a", { visitor_type: "", message_count: "4" })], [msg("a", "assistant", "x", { cost_usd: "not-a-number", kind: "" })]);
    expect(r.conversations[0]).toMatchObject({ visitor_type: "unknown", message_count: 4, cost_usd: "0" });
    expect(r.conversations[0]!.messages[0]!.kind).toBe("message");
    expect(r.totals.unknown).toBe(1);
  });
});

describe("internal test chats", () => {
  it("are kept and marked, but never counted in conversations, agent/human or the quote figures", () => {
    const r = summariseChats(
      [conv("ours", { internal: 1, internal_reason: "auto: X-Touchstone-Internal header", quote_offered: 1, closing_answered: 1 }), conv("visitor", { visitor_type: "human" })],
      [msg("ours", "user", "test question"), msg("visitor", "user", "hello")],
    );
    expect(r.conversations.map((c) => [c.session_id, c.internal, c.internal_reason])).toEqual([
      ["ours", true, "auto: X-Touchstone-Internal header"],
      ["visitor", false, null],
    ]);
    expect(r.totals).toEqual({ conversations: 1, agent: 0, human: 1, unknown: 0, quote_offered: 0, closing_answered: 0, internal: 1 });
  });
});

describe("summariseFunnel", () => {
  it("sums free calls, payment requests and paid calls per listing, busiest first, and keeps probes apart", () => {
    const r = summariseFunnel([
      { via: "direct", tool: "get_quote", kind: "challenge", calls: 10 },
      { via: "direct", tool: "convert", kind: "challenge", calls: 7 },
      { via: "direct", tool: "get_index", kind: "free", calls: 3 },
      { via: "direct", tool: "get_quote", kind: "paid", calls: 1 },
      { via: "registry", tool: "get_index", kind: "free", calls: 2 },
      { via: "registry", tool: "__verifymcp_auth_probe_8b9e__", kind: "free", calls: 1 },
      { via: "touchstone", tool: "get_index", kind: "free", calls: "4" },
    ]);
    expect(r.by_via).toEqual([
      { via: "untagged", free: 3, challenge: 17, paid: 1 },
      { via: "touchstone", free: 4, challenge: 0, paid: 0 },
      { via: "registry", free: 2, challenge: 0, paid: 0 },
    ]);
    expect(r.totals).toEqual({ free: 9, challenge: 17, paid: 1 });
    expect(r.probes).toBe(1);
    expect(r.days).toBe(30);
  });

  it("ignores kinds it does not know rather than guessing", () => {
    expect(summariseFunnel([{ via: "x", tool: "t", kind: "weird", calls: 5 }]).by_via).toEqual([]);
  });
});

describe("sumDecimals", () => {
  it("adds exactly, without floats", () => {
    expect(sumDecimals(["0.1", "0.2", null])).toBe("0.3");
  });
});

describe("where a conversation came from", () => {
  it("reads the channel, and treats a row without one as the website chat", () => {
    const r = summariseChats(
      [conv("tool", { channel: "mcp" }), conv("route", { channel: "rest" }), conv("site")],
      [],
    );
    expect(r.conversations.map((c) => [c.session_id, c.channel])).toEqual([
      ["tool", "mcp"],
      ["route", "rest"],
      ["site", "widget"],
    ]);
    expect(CHATS_CONVERSATIONS_SQL).toContain("channel");
  });
});
