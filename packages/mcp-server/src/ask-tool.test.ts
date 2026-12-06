import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createTouchstoneMcpServer } from "./server.js";
import { StubSettlementReader } from "./settlement/reader.js";
import type { AskFn } from "./tools/ask.js";
import type { PrintDataSource } from "./print-data-source.js";

const dataSource = {
  loadLatestPrint: async () => Promise.reject(new Error("no print in this test")),
} as unknown as PrintDataSource;

async function connect(ask?: AskFn) {
  const server = createTouchstoneMcpServer({
    settlementReader: new StubSettlementReader(),
    attestationPrivateKeyHex: `0x${"11".repeat(32)}`,
    dataSource,
    ...(ask ? { ask } : {}),
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

describe("the ask_touchstone MCP tool", () => {
  it("is listed, free and described, only when its backend is configured", async () => {
    const without = await (await connect()).listTools();
    expect(without.tools.map((t) => t.name)).not.toContain("ask_touchstone");

    const withAsk = await (await connect(async () => ({ status: "answered", answer: "ok" }))).listTools();
    const tool = withAsk.tools.find((t) => t.name === "ask_touchstone");
    expect(tool?.description).toMatch(/^Free\./);
    expect(tool?.description).toContain("read by the Touchstone Assay team");
    expect(Object.keys((tool?.inputSchema as { properties?: object }).properties ?? {})).toEqual(["question", "session_id"]);
  });

  it("passes the question on and returns the assistant's answer with its session id", async () => {
    const seen: unknown[] = [];
    const client = await connect(async (input) => {
      seen.push(input);
      return { status: "answered", answer: "Call cost_per_correct_answer.", session_id: "0b5c3f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f" };
    });
    const result = await client.callTool({ name: "ask_touchstone", arguments: { question: "Cheapest model for code?" } });
    expect(seen).toEqual([{ question: "Cheapest model for code?" }]);
    expect(result.isError).toBeFalsy();
    const text = (result.content as { text: string }[])[0]?.text ?? "";
    expect(JSON.parse(text)).toEqual({
      status: "answered",
      answer: "Call cost_per_correct_answer.",
      session_id: "0b5c3f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f",
    });
  });

  it("refuses a question too short to answer without calling the backend", async () => {
    let called = false;
    const client = await connect(async () => {
      called = true;
      return { status: "answered", answer: "ok" };
    });
    const result = await client.callTool({ name: "ask_touchstone", arguments: { question: "?" } });
    expect(result.isError).toBe(true);
    expect(called).toBe(false);
  });

  it("a paid tool's error tells the agent it can ask, when the tool is offered", async () => {
    const client = await connect(async () => ({ status: "answered", answer: "ok" }));
    const result = await client.callTool({ name: "get_index", arguments: {} });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0]?.text).toContain("Questions: call ask_touchstone (free).");
  });
});
