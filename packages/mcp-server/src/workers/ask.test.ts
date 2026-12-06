import { describe, expect, it } from "vitest";
import { PAID_TOOL_PRICES_USD } from "@touchstone/print";
import { askCatalog, askViaChat, sessionIdFromMcpSession, type ChatAskBinding } from "./ask.js";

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
