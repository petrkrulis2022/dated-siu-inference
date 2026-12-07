import { describe, expect, it } from "vitest";
import { PAID_TOOL_PRICES_USD } from "@touchstone/print";
import { askCatalog, askViaChat, isKnownMonitor, markAskFollowedByPaidCall, sessionIdFromMcpSession, type ChatAskBinding } from "./ask.js";

const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function binding(reply: unknown | (() => Promise<unknown>)) {
  const requests: Record<string, unknown>[] = [];
  const b: ChatAskBinding = {
    ask: async (request) => {
      requests.push(request as Record<string, unknown>);
      return typeof reply === "function" ? (reply as () => Promise<unknown>)() : reply;
    },
  };
  return { b, requests };
}

describe("askCatalog", () => {
  it("states every tool with its route, its price from the one price table, and the payment route", () => {
    const catalog = askCatalog("https://mcp.example");
    for (const [tool, usd] of Object.entries(PAID_TOOL_PRICES_USD)) {
      expect(catalog).toContain(`- ${tool} (`);
      const line = catalog.split("\n").find((l) => l.startsWith(`- ${tool} (`)) ?? "";
      expect(line).toContain(`Price: $${usd}`);
    }
    expect(catalog).toContain("- get_index (MCP tool; REST GET /v1/index): The signed Dated SIU print. Free");
    expect(catalog).toContain("REST GET or POST /v1/cost-per-correct-answer");
    expect(catalog).toContain("https://mcp.example/openapi.json");
    expect(catalog).toContain("PAYMENT-SIGNATURE");
    expect(catalog).toContain("plain USDC on Base");
    expect(catalog).toContain("ask_touchstone");
    // verify_receipt's mainnet note travels with it, so the assistant cannot offer it there.
    expect(catalog).toMatch(/verify_receipt[^\n]*Not available on mainnet yet/);
  });
});

describe("sessionIdFromMcpSession", () => {
  it("gives one MCP session one conversation id, shaped as the chat server expects", async () => {
    const a = await sessionIdFromMcpSession("mcp-session-1");
    expect(a).toMatch(SESSION);
    expect(await sessionIdFromMcpSession("mcp-session-1")).toBe(a);
    expect(await sessionIdFromMcpSession("mcp-session-2")).not.toBe(a);
  });
});

describe("askViaChat", () => {
  it("is not offered without the CHAT binding", () => {
    expect(askViaChat(undefined, "https://mcp.example", "rest")).toBeUndefined();
  });

  it("forwards the question with the agent's own User-Agent, IP, internal mark and the catalog", async () => {
    const { b, requests } = binding({ status: "answered", answer: "Use get_quote.", session_id: "0b5c3f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f" });
    const ask = askViaChat(b, "https://mcp.example", "rest");
    const answer = await ask?.(
      { question: "How do I get a quote?" },
      { "user-agent": "my-buyer-agent/1.0", "cf-connecting-ip": "203.0.113.7", "x-touchstone-internal": "1" },
    );
    expect(answer).toEqual({ status: "answered", answer: "Use get_quote.", session_id: "0b5c3f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f" });
    expect(requests[0]).toMatchObject({
      question: "How do I get a quote?",
      channel: "rest",
      user_agent: "my-buyer-agent/1.0",
      client_ip: "203.0.113.7",
      internal_header: true,
    });
    expect(requests[0]?.session_id).toBeUndefined();
    expect(String(requests[0]?.catalog)).toContain("get_quote");
  });

  it("on MCP, continues one conversation per MCP session unless the agent names one", async () => {
    const { b, requests } = binding({ status: "answered", answer: "ok" });
    const ask = askViaChat(b, "https://mcp.example", "mcp");
    await ask?.({ question: "First question" }, { "mcp-session-id": "s-1" });
    await ask?.({ question: "Second question" }, { "mcp-session-id": "s-1" });
    expect(requests[0]?.session_id).toBe(await sessionIdFromMcpSession("s-1"));
    expect(requests[1]?.session_id).toBe(requests[0]?.session_id);
    await ask?.({ question: "Named", session_id: "0b5c3f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f" }, { "mcp-session-id": "s-1" });
    expect(requests[2]?.session_id).toBe("0b5c3f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f");
  });

  it("never throws: an unreachable chat server or a malformed reply becomes 'unavailable'", async () => {
    const down = askViaChat(binding(async () => Promise.reject(new Error("no such entrypoint"))).b, "https://mcp.example", "rest");
    expect(await down?.({ question: "Anyone there?" }, {})).toMatchObject({ status: "unavailable" });
    const odd = askViaChat(binding({ nonsense: true }).b, "https://mcp.example", "rest");
    expect(await odd?.({ question: "Anyone there?" }, {})).toMatchObject({ status: "unavailable" });
  });
});

describe("known monitors are labelled, by the 402 list (2026-12-07)", () => {
  it("passes agent_class monitor for a client that names itself one, and nothing for anyone else", async () => {
    const { b, requests } = binding({ status: "answered", answer: "ok" });
    const ask = askViaChat(b, "https://mcp.example", "mcp");
    await ask?.({ question: "test" }, { "user-agent": "x402station/0.1 (+https://x402station.io) uptime-probe" });
    await ask?.({ question: "test" }, { "user-agent": "my-buyer-agent/1.0" });
    await ask?.({ question: "test" }, {});
    expect(requests[0]?.agent_class).toBe("monitor");
    expect(requests[1]).not.toHaveProperty("agent_class");
    expect(requests[2]).not.toHaveProperty("agent_class");
    expect(String(requests[0]?.user_agent)).toContain("x402station");
  });

  it("uses the 402 list's own rule: a published bot page or a self-description counts, a generic client does not", () => {
    expect(isKnownMonitor("Mozilla/5.0 (compatible; ZeroBot/1.0; +https://zero.xyz/bot)")).toBe(true);
    expect(isKnownMonitor("KertivoStatus/1.0 (unpaid x402 uptime probe)")).toBe(true);
    expect(isKnownMonitor("node")).toBe(false);
    expect(isKnownMonitor(undefined)).toBe(false);
    expect(isKnownMonitor("touchstone-internal-test")).toBe(false); // ours: the chat server marks it internal
  });
});

describe("markAskFollowedByPaidCall (asked, then paid, 2026-12-07)", () => {
  it("marks the conversation askViaChat would have used for that MCP session", async () => {
    const marked: string[] = [];
    const b: ChatAskBinding = { ask: async () => ({}), markPaidCallFollowed: async (id) => void marked.push(id) };
    await markAskFollowedByPaidCall(b, "s-1");
    expect(marked).toEqual([await sessionIdFromMcpSession("s-1")]);
  });

  it("does nothing without a session or the method, and never throws", async () => {
    const calls: string[] = [];
    const b: ChatAskBinding = { ask: async () => ({}), markPaidCallFollowed: async (id) => void calls.push(id) };
    await markAskFollowedByPaidCall(b, undefined);
    await markAskFollowedByPaidCall(undefined, "s-1");
    await markAskFollowedByPaidCall({ ask: async () => ({}) }, "s-1");
    expect(calls).toEqual([]);
    const failing: ChatAskBinding = {
      ask: async () => ({}),
      markPaidCallFollowed: async () => {
        throw new Error("no such method");
      },
    };
    await expect(markAskFollowedByPaidCall(failing, "s-1")).resolves.toBeUndefined();
  });
});
