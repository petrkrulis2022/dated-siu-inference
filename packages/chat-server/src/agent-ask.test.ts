import { describe, expect, it } from "vitest";
import { AGENT_CATALOG_MAX_LENGTH, AGENT_QUESTION_MAX_LENGTH, normaliseAgentAsk } from "./agent-ask.js";

const base = { question: "Which tool gives cost per correct answer?", channel: "mcp", catalog: "get_quote: $0.001" };

describe("normaliseAgentAsk", () => {
  it("accepts a question from the payment server and keeps what it forwards", () => {
    const r = normaliseAgentAsk({
      ...base,
      session_id: "0b5c3f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f",
      user_agent: "  my-buyer-agent/1.0 ",
      client_ip: "203.0.113.7",
      internal_header: true,
    });
    expect(r).toEqual({
      ok: true,
      value: {
        question: "Which tool gives cost per correct answer?",
        channel: "mcp",
        catalog: "get_quote: $0.001",
        session_id: "0b5c3f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f",
        user_agent: "my-buyer-agent/1.0",
        client_ip: "203.0.113.7",
        internal_header: true,
      },
    });
  });

  it("refuses an empty or too short question, a session id that is not one we issued, and an unknown channel", () => {
    expect(normaliseAgentAsk({ ...base, question: " hi " })).toMatchObject({ ok: false });
    expect(normaliseAgentAsk({ ...base, question: 42 })).toMatchObject({ ok: false });
    expect(normaliseAgentAsk({ ...base, session_id: "../etc/passwd" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/session_id/),
    });
    expect(normaliseAgentAsk({ ...base, channel: "widget" })).toMatchObject({ ok: false });
    expect(normaliseAgentAsk({ ...base, catalog: "" })).toMatchObject({ ok: false });
    expect(normaliseAgentAsk("question")).toMatchObject({ ok: false });
  });

  it("caps the question and the catalog, so neither can inflate a turn's cost", () => {
    const r = normaliseAgentAsk({
      ...base,
      question: "q".repeat(AGENT_QUESTION_MAX_LENGTH + 500),
      catalog: "c".repeat(AGENT_CATALOG_MAX_LENGTH + 500),
    });
    expect(r.ok && r.value.question.length).toBe(AGENT_QUESTION_MAX_LENGTH);
    expect(r.ok && r.value.catalog.length).toBe(AGENT_CATALOG_MAX_LENGTH);
  });

  it("a missing session id starts a new conversation (the Worker issues one)", () => {
    const r = normaliseAgentAsk({ ...base, channel: "rest" });
    expect(r.ok && r.value.session_id).toBeUndefined();
    expect(r.ok && r.value.internal_header).toBe(false);
  });
});

describe("the monitor label from the payment server (2026-12-07)", () => {
  const base = { question: "Which tool gives a quote?", channel: "mcp", catalog: "tools..." };

  it("keeps agent_class only when it is exactly monitor", async () => {
    const { visitorTypeForAgent, MONITOR_VISITOR, AGENT_VISITOR } = await import("./agent-ask.js");
    const monitor = normaliseAgentAsk({ ...base, agent_class: "monitor" });
    const other = normaliseAgentAsk({ ...base, agent_class: "buyer" });
    const none = normaliseAgentAsk(base);
    if (!monitor.ok || !other.ok || !none.ok) throw new Error("expected valid requests");
    expect(monitor.value.agent_class).toBe("monitor");
    expect(other.value.agent_class).toBeUndefined();
    expect(visitorTypeForAgent(monitor.value)).toBe(MONITOR_VISITOR);
    expect(visitorTypeForAgent(other.value)).toBe(AGENT_VISITOR);
    expect(visitorTypeForAgent(none.value)).toBe("agent");
  });
});
