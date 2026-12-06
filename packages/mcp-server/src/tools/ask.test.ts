import { describe, expect, it } from "vitest";
import { askHelp, flattenHeaders, parseAskInput } from "./ask.js";

describe("parseAskInput", () => {
  it("takes a question and an optional session id from an earlier answer", () => {
    expect(parseAskInput({ question: "  Which tool for code tasks?  " })).toEqual({ question: "Which tool for code tasks?" });
    expect(parseAskInput({ question: "And the price?", session_id: "0b5c3f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f" })).toEqual({
      question: "And the price?",
      session_id: "0b5c3f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f",
    });
  });

  it("refuses a missing, too short or too long question and a session id we did not issue", () => {
    expect(parseAskInput(undefined)).toBeUndefined();
    expect(parseAskInput({})).toBeUndefined();
    expect(parseAskInput({ question: "hi" })).toBeUndefined();
    expect(parseAskInput({ question: "x".repeat(2001) })).toBeUndefined();
    expect(parseAskInput({ question: "Which tool?", session_id: "not-a-session" })).toBeUndefined();
  });
});

describe("flattenHeaders", () => {
  it("lower-cases names and keeps the first of repeated values", () => {
    expect(flattenHeaders({ "User-Agent": "agent/1", "X-Forwarded-For": ["1.1.1.1", "2.2.2.2"] })).toEqual({
      "user-agent": "agent/1",
      "x-forwarded-for": "1.1.1.1",
    });
    expect(flattenHeaders(undefined)).toEqual({});
  });
});

describe("askHelp", () => {
  it("points an agent at the free route on its own origin and names the MCP tool", () => {
    expect(askHelp("https://mcp.example")).toEqual({
      ask: expect.stringContaining("POST https://mcp.example/v1/ask"),
      mcp_tool: "ask_touchstone",
    });
  });
});
