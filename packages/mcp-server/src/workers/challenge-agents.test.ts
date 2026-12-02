import { describe, expect, it } from "vitest";
import { CHALLENGE_AGENTS_SCHEMA, classifyAgent, countChallengeAgent, normaliseAgent } from "./challenge-agents.js";

describe("classifyAgent", () => {
  it.each([
    ["x402-observer/1.0 (uptime+trust monitor; +https://x402-trust.com/trust)", "monitor"],
    ["x402lint/0.1 (+https://x402lint.dev)", "monitor"],
    ["agentprobe/0.1.0 (+https://agentprobe.org/methodology; read-only liveness probe)", "monitor"],
    ["verified-catalog-spotcheck/0.11 (weekly self-checked crawl; never pays)", "monitor"],
    ["x402-seller-probe/0.1 (+https://probe.x402jp.com)", "monitor"],
    ["Mozilla/5.0 (compatible; P0-catalog/1.0; +https://x402-bazaar-rank.x402-bazaar-rank-worker.workers.dev; unpaid", "monitor"],
    ["touchstone-internal-test", "us"],
    ["node", "unknown"],
    ["curl/7.68.0", "unknown"],
    ["(none)", "unknown"],
    ["my-buyer-agent/1.0", "unknown"],
  ])("%s → %s (the 402s Cloudflare saw, 30 Nov to 2 Dec 2026)", (agent, expected) => {
    expect(classifyAgent(agent, "direct")).toBe(expected);
  });

  it("anything from Touchstone's own services (the touchstone listing) is us", () => {
    expect(classifyAgent("node", "touchstone")).toBe("us");
  });
});

describe("normaliseAgent", () => {
  it("keeps printable ASCII, trims, caps at 120 characters, and names an empty agent", () => {
    expect(normaliseAgent("  node\n")).toBe("node");
    expect(normaliseAgent("a\u0000béc")).toBe("abc");
    expect(normaliseAgent("x".repeat(300))).toHaveLength(120);
    expect(normaliseAgent(undefined)).toBe("(none)");
    expect(normaliseAgent("")).toBe("(none)");
  });
});

describe("countChallengeAgent", () => {
  it("adds one to today's row for the agent and its class, and never throws", async () => {
    const writes: unknown[][] = [];
    const db = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          run: async () => {
            writes.push([sql, ...args]);
            return {};
          },
        }),
      }),
    };
    await countChallengeAgent(db, "x402lint/0.1", "direct", new Date("2026-12-03T10:00:00Z"));
    expect(writes[0]?.slice(1)).toEqual(["2026-12-03", "monitor", "x402lint/0.1"]);
    expect(String(writes[0]?.[0])).toMatch(/ON CONFLICT\(day, agent_class, agent\) DO UPDATE SET calls = calls \+ 1/);

    let reported = false;
    const broken = { prepare: () => ({ bind: () => ({ run: async () => Promise.reject(new Error("no such table")) }) }) };
    await countChallengeAgent(broken, "node", "direct", new Date(), () => (reported = true));
    expect(reported).toBe(true);
  });

  it("stores no IP or wallet: the table has day, class, agent and a count only", () => {
    expect(CHALLENGE_AGENTS_SCHEMA).not.toMatch(/ip|address|wallet|payer/i);
  });
});
