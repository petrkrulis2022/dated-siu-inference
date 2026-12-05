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
    ["touchstone-reply-check/1.0", "us"],
    ["node", "unknown"],
    ["curl/7.68.0", "unknown"],
    ["(none)", "unknown"],
    ["my-buyer-agent/1.0", "unknown"],
  ])("%s → %s (the 402s Cloudflare saw, 30 Nov to 2 Dec 2026)", (agent, expected) => {
    expect(classifyAgent(agent, "direct")).toBe(expected);
  });

  it.each([
    ["x402station/0.1 (+https://x402station.io) uptime-probe", "monitor"],
    ["alalanet-prober/1.0 (+https://alalanet.com/prober)", "monitor"],
    ["BrickBlueBot/0.1 (+https://brick.blue/bot?h=mcp.touchstoneassay.com; agentic-web registry)", "monitor"],
    ["Mozilla/5.0 (compatible; ZeroBot/1.0; +https://zero.xyz/bot)", "monitor"],
    ["x402-census-probe/2.1 (independent index research)", "monitor"],
    ["AgenstryBot/0.3.0 (+https://agenstry.com/bot)", "monitor"],
    ["CoinbaseBazaarDiscovery/1.0 (+https://docs.cdp.coinbase.com/x402)", "monitor"],
    ["Nitrograph-HealthCheck/1.0 (+https://api.nitrograph.com/bot)", "monitor"],
    ["MPP32-Health/1.0 (+https://mpp32.org)", "monitor"],
    ["OCEAN_OBSERVER-002.1/0.2.1 (read-only public temporal market research)", "monitor"],
    ["TiagScovik-AgentEconomyObservatory/0.1 (+read-only; no payment; contact via repo)", "monitor"],
    ["x402statsweb/1.0 (+https://x402stats.decredcommunity.org; daily x402 ecosystem survey)", "monitor"],
    ["agentsvc.io-market-index/1.0 (+https://agentsvc.io/services/service-finder; agents@agentsvc.io)", "monitor"],
    ["apix402data-network-verifier/5.5", "monitor"],
    ["ApisTrust/1.0 (+https://apistrust.com)", "monitor"],
    ["BlockchainIQ-ETL (team@blockchainiq.co) x402-roster", "monitor"],
    ["Crosspeel/0.1 (+https://crosspeel.com; measurement; contact tom@crosspeel.com)", "monitor"],
    ["Deno/2.9.8", "unknown"],
    ["axios/1.20.0", "unknown"],
    ["undici", "unknown"],
    ["python-requests/2.32.3", "unknown"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36", "unknown"],
    ["agentic-router/0.1 (+https://agenticrouter.io)", "unknown"],
  ])("%s → %s (seen 3 Dec 2026, the first day on Coinbase's Bazaar)", (agent, expected) => {
    expect(classifyAgent(agent, "direct")).toBe(expected);
  });

  it("a third party whose agent merely starts with touchstone- is not us (seen 3-4 Dec 2026)", () => {
    expect(classifyAgent("touchstone-probe/0.1 (+https://touchstone.neilkpatel.com) quality-review-bot", "direct")).toBe("monitor");
    expect(classifyAgent("touchstone-buyer/1.0", "direct")).toBe("unknown");
    expect(classifyAgent("touchstone-internal-test/2 extra", "direct")).toBe("unknown");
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
