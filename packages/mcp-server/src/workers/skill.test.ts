import { describe, expect, it } from "vitest";
import type { NetworkProfile } from "../networks.js";
import type { ToolName } from "../tools/run.js";
import { bazaarExtension } from "./bazaar.js";
import { buildOpenApi, priceText, routeList } from "./openapi.js";
import { buildSkillMd } from "./skill.js";

const ORIGIN = "https://mcp.example";
const docFor = (profile: NetworkProfile) =>
  buildOpenApi({ profile, origin: ORIGIN, ask: true, refunds: true });
const skillFor = (profile: NetworkProfile) => buildSkillMd(docFor(profile));

describe("buildSkillMd", () => {
  it("opens with frontmatter naming the host it is served from", () => {
    const text = skillFor("mainnet");
    expect(text.startsWith("---\nname: mcp.example\ndescription: ")).toBe(true);
  });

  it("lists every route of the same request's OpenAPI document, each paid one with the price it states", () => {
    for (const profile of ["mainnet", "testnet"] as const) {
      const text = skillFor(profile);
      for (const r of routeList(docFor(profile).paths)) {
        expect(text, `${profile} ${r.path}`).toContain(`\`${r.method} ${ORIGIN}${r.path}\``);
        if (r.price)
          expect(text).toContain(`\`${r.method} ${ORIGIN}${r.path}\` | ${priceText(r.price)} |`);
      }
    }
  });

  it("gives each GET route's example from its Bazaar block, so every example uses arguments the route takes", () => {
    const text = skillFor("mainnet");
    const tools: [string, ToolName][] = [
      ["/v1/quote", "get_quote"],
      ["/v1/convert", "convert"],
      ["/v1/cost-per-correct-answer", "cost_per_correct_answer"],
    ];
    for (const [path, tool] of tools) {
      const params = (
        bazaarExtension(tool, "GET")!.info as {
          input: { queryParams: Record<string, string | number> };
        }
      ).input.queryParams;
      const query = new URLSearchParams(
        Object.entries(params).map(([k, v]) => [k, String(v)]),
      ).toString();
      expect(text).toContain(`- \`GET ${ORIGIN}${path}?${query}\``);
    }
  });

  it("on mainnet, names Circle's Gateway on Base and Arc and the standard route's floor, and nothing mainnet holds back", () => {
    const text = skillFor("mainnet");
    expect(text).toContain("Circle Gateway on Base (eip155:8453) or Arc (eip155:5042)");
    expect(text).toContain("at least $0.002 per call");
    expect(text).not.toMatch(/verify-receipt|Kite|eip155:2366/);
  });

  it("points to the free ask route only where it is offered", () => {
    expect(skillFor("mainnet")).toContain(`POST ${ORIGIN}/v1/ask`);
    expect(buildSkillMd(buildOpenApi({ profile: "mainnet", origin: ORIGIN }))).not.toContain(
      "/v1/ask",
    );
  });

  it("never uses a word CLAUDE.md bans from listings and docs, and spells out SIU", () => {
    for (const profile of ["mainnet", "testnet", "base-sepolia"] as const) {
      const text = skillFor(profile);
      expect(text).not.toMatch(/backed by|\bpeg\b|invest|real-time|oracle|AIXD/i);
      expect(text).toContain("SIU (Standard Inference Unit)");
    }
  });
});
