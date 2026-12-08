import { DATED_SIU_PHRASE } from "@touchstone/print";
import { PROFILES, type NetworkProfile } from "../networks.js";
import type { ToolName } from "../tools/run.js";
import { bazaarExtension } from "./bazaar.js";
import {
  SIU_DEFINITION,
  priceText,
  routeList,
  waysToPay,
  type OpenApiDocument,
} from "./openapi.js";

/**
 * GET /skill.md (and the same at /llms.txt): a short Markdown page an agent can be pointed at ("connect
 * to mcp.touchstoneassay.com/skill.md") to learn the routes, the prices and how to pay. x402 Doctor
 * suggested it, 2026-12-08. Built from the OpenAPI document of the same request, and its example
 * requests from the Bazaar block's own examples (./bazaar.ts), so it cannot name a route, a price, a
 * network or an argument the service does not take.
 */

/** Which tool each paid route runs, for its example request. */
const ROUTE_TOOLS: Record<string, ToolName> = {
  "/v1/quote": "get_quote",
  "/v1/convert": "convert",
  "/v1/cost-per-correct-answer": "cost_per_correct_answer",
  "/v1/verify-receipt": "verify_receipt",
};

/** The route's GET example from its Bazaar block, as a full URL; undefined when it has none. */
function exampleUrl(origin: string, path: string): string | undefined {
  const tool = ROUTE_TOOLS[path];
  const input = tool ? bazaarExtension(tool, "GET")?.info : undefined;
  const params = (
    input as { input?: { queryParams?: Record<string, string | number> } } | undefined
  )?.input?.queryParams;
  if (!params) return undefined;
  const query = new URLSearchParams(
    Object.entries(params).map(([k, v]) => [k, String(v)]),
  ).toString();
  return `${origin}${path}?${query}`;
}

export function buildSkillMd(doc: OpenApiDocument): string {
  const origin = (doc.servers as { url: string }[])[0]!.url;
  const info = doc.info as Record<string, unknown>;
  const profile = info["x-touchstone-network-profile"] as NetworkProfile;
  const routes = routeList(doc.paths);
  const free = routes.filter((r) => !r.price);
  const paid = routes.filter((r) => r.price);
  const examples = paid
    .map((r) => exampleUrl(origin, r.path))
    .filter((u): u is string => u !== undefined);
  const hasAsk = free.some((r) => r.path === "/v1/ask");

  const lines = [
    "---",
    `name: ${new URL(origin).host}`,
    `description: Touchstone Assay publishes Dated SIU, ${DATED_SIU_PHRASE}. Quotes, conversions and cost per correct answer by model, paid per call in USDC over x402.`,
    "---",
    "",
    "# Touchstone Assay: Dated SIU",
    "",
    `Touchstone Assay publishes Dated SIU, ${DATED_SIU_PHRASE}, as a signed daily print. ${SIU_DEFINITION}`,
    "",
    "## Start free",
    "",
    ...free.map((r) => `- \`${r.method} ${origin}${r.path}\`: ${r.summary}.`),
    ...(hasAsk
      ? [
          "",
          `Questions or feedback: \`POST ${origin}/v1/ask\` with \`{"question": "..."}\`. Free, and read by the Touchstone Assay team.`,
        ]
      : []),
    "",
    "## Paid routes",
    "",
    "| Route | Price | What you get |",
    "|---|---|---|",
    ...paid.map(
      (r) => `| \`${r.method} ${origin}${r.path}\` | ${priceText(r.price!)} | ${r.summary} |`,
    ),
    "",
    ...(examples.length > 0 ? ["Examples:", "", ...examples.map((u) => `- \`GET ${u}\``), ""] : []),
    "Every route's arguments and answer are described in the OpenAPI document: " +
      `${origin}/openapi.json`,
    "",
    "## How to pay",
    "",
    "1. Call a paid route without a payment. It answers HTTP 402: the `PAYMENT-REQUIRED` header (x402 version 2) lists each way to pay and its amount, and the JSON body repeats it.",
    "2. Sign one of the offers and call again with it in the `PAYMENT-SIGNATURE` header.",
    "",
    "Ways to pay:",
    "",
    ...waysToPay(PROFILES[profile]).map((w) => `- ${w}.`),
    "",
    "Once a payment is attached, the arguments are checked before it settles: a quote, conversion or ranking that cannot be answered is refused and nothing is charged.",
    "",
    "## Also",
    "",
    `- The same tools over MCP: \`${origin}/mcp\``,
    `- OpenAPI: \`${origin}/openapi.json\``,
    `- Paid routes for crawlers: \`${origin}/.well-known/x402\``,
    "",
  ];
  return lines.join("\n");
}
