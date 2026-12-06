import { describe, expect, it } from "vitest";
import type { AnthropicMessage, AnthropicResponse } from "./anthropic-client.js";
import { MAX_TOOL_ROUNDS, runTurn, type TurnDeps } from "./turn.js";

const usage = { input_tokens: 100, output_tokens: 10 };
const text = (t: string): AnthropicResponse => ({
  content: [{ type: "text", text: t }],
  stop_reason: "end_turn",
  usage,
});
const toolUse = (name: string, id = `tu_${name}`): AnthropicResponse => ({
  content: [{ type: "tool_use", id, name, input: {} }],
  stop_reason: "tool_use",
  usage,
});

function deps(
  responses: AnthropicResponse[],
  fetchIndex: () => Promise<unknown> = async () => ({ dated_siu: "0.007470", date: "2026-11-30" }),
) {
  const seen: AnthropicMessage[][] = [];
  const d: TurnDeps = {
    callClaude: async (_system, messages) => {
      seen.push(structuredClone(messages));
      const next = responses.shift();
      if (!next) throw new Error("no more scripted responses");
      return next;
    },
    fetchIndex,
    siteUrl: "https://prints.touchstoneassay.com",
    mcpServerUrl: "https://mcp.touchstoneassay.com/mcp",
  };
  return { d, seen };
}

const history: AnthropicMessage[] = [{ role: "user", content: "What's today's price?" }];

describe("runTurn", () => {
  it("returns the model's text and adds up the tokens of every round", async () => {
    const { d } = deps([toolUse("get_index"), text("Dated SIU for 2026-11-30 is $0.007470.")]);
    const r = await runTurn(history, d);
    expect(r.text).toBe("Dated SIU for 2026-11-30 is $0.007470.");
    expect([r.inputTokens, r.outputTokens]).toEqual([200, 20]);
  });

  it("runs get_index for real and keeps its result as the only source a number may come from", async () => {
    const { d, seen } = deps([toolUse("get_index"), text("ok")]);
    const r = await runTurn(history, d);
    expect(r.indexResults).toHaveLength(1);
    expect(r.indexResults[0]).toMatchObject({ date: "2026-11-30", dated_siu_usd: "0.007470" });
    const toolResult = JSON.stringify(seen[1]);
    expect(toolResult).toContain("0.007470");
  });

  it("tells the model the lookup failed rather than letting it guess", async () => {
    const { d, seen } = deps([toolUse("get_index"), text("The lookup failed.")], async () => {
      throw new Error("down");
    });
    const r = await runTurn(history, d);
    expect(r.indexResults).toEqual([]);
    expect(JSON.stringify(seen[1])).toContain("lookup failed");
  });

  it("never runs a paid tool: it marks the turn and tells the model where to send the visitor, with no price", async () => {
    const { d, seen } = deps([
      toolUse("get_quote"),
      text("Agents call get_quote on the MCP server."),
    ]);
    const r = await runTurn(history, d);
    expect(r.quoteOffered).toBe(true);
    const told = JSON.stringify(seen[1]);
    expect(told).toContain("https://mcp.touchstoneassay.com/mcp");
    expect(told).toContain("State no price");
  });

  it("gives the model only what a plain answer needs, never the per-model tables, signature or anchors", async () => {
    const full = {
      print_id: "2026-11-30",
      date: "2026-11-30",
      version: "SIU-2026a",
      status: "provisional",
      dated_siu: "0.007470",
      weights: { values: [{ model_id: "a" }, { model_id: "b" }] },
      exchange_rate_table: [{ model_id: "a", usd_per_siu: "0.0018" }],
      signature: "0xabc",
      anchor: { chain: "base-sepolia" },
    };
    const { d, seen } = deps([toolUse("get_index"), text("ok")], async () => full);
    const r = await runTurn(history, d);
    expect(r.indexResults[0]).toEqual({
      date: "2026-11-30",
      dated_siu_usd: "0.007470",
      unit: expect.stringMatching(/^USD per SIU/),
      basket: "SIU-2026a",
      models_in_this_print: 2,
      this_print: "https://prints.touchstoneassay.com/prints/2026-11-30",
      method: "https://prints.touchstoneassay.com/methodology",
    });
    const told = JSON.stringify(seen[1]);
    expect(told).not.toMatch(/usd_per_siu|0x[a-f0-9]+|base-sepolia|provisional/);
  });

  it("stops after MAX_TOOL_ROUNDS even if the model keeps asking for tools", async () => {
    const { d, seen } = deps(
      Array.from({ length: MAX_TOOL_ROUNDS + 2 }, () => toolUse("get_index")),
    );
    await runTurn(history, d);
    expect(seen).toHaveLength(MAX_TOOL_ROUNDS);
  });

  it("lets an API error reach the caller, which sends the friendly reply", async () => {
    const d: TurnDeps = {
      ...deps([]).d,
      callClaude: async () => Promise.reject(new Error("400 credit balance is too low")),
    };
    await expect(runTurn(history, d)).rejects.toThrow(/credit balance/);
  });
});

describe("runTurn for an AI agent's question (agentCatalog set)", () => {
  it("gives the model the catalog and lets it state the tools' prices", async () => {
    const systems: string[] = [];
    const { d } = deps([text("Call cost_per_correct_answer with task_class T2; it costs $0.002.")]);
    const inner = d.callClaude;
    d.callClaude = async (system, messages, tools) => {
      systems.push(system);
      return inner(system, messages, tools);
    };
    d.agentCatalog = "cost_per_correct_answer: POST /v1/cost-per-correct-answer, $0.002";
    await runTurn([{ role: "user", content: "Which tool says which model is cheapest for long documents?" }], d);
    expect(systems[0]).toContain("comes from an AI agent");
    expect(systems[0]).toContain("cost_per_correct_answer: POST /v1/cost-per-correct-answer, $0.002");
  });

  it("tells the model the agent can call a paid tool itself, with the catalog's price", async () => {
    const { d, seen } = deps([toolUse("get_quote"), text("Call get_quote yourself.")]);
    d.agentCatalog = "get_quote: $0.001";
    const r = await runTurn(history, d);
    expect(r.quoteOffered).toBe(true);
    const toolResult = JSON.stringify(seen[1]);
    expect(toolResult).toContain("The agent can call it itself");
    expect(toolResult).not.toContain("State no price");
  });

  it("a website visitor's brief carries no catalog and still withholds prices", async () => {
    const systems: string[] = [];
    const { d, seen } = deps([toolUse("get_quote"), text("Agents call it on the MCP server.")]);
    const inner = d.callClaude;
    d.callClaude = async (system, messages, tools) => {
      systems.push(system);
      return inner(system, messages, tools);
    };
    await runTurn(history, d);
    expect(systems[0]).not.toContain("comes from an AI agent");
    expect(JSON.stringify(seen[1])).toContain("State no price");
  });
});
