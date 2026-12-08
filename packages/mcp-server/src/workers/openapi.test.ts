import { DATED_SIU_PHRASE } from "@touchstone/print";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { TOOL_PRICES } from "../paywall.js";
import { PROFILES, type NetworkProfile } from "../networks.js";
import { TOOL_INPUT_SHAPES } from "../tools/schemas.js";
import { TASK_CLASSES } from "../tools/get-quote.js";
import { SUPPORTED_VERIFY_RECEIPT_CHAINS } from "../tools/verify-receipt.js";
import { formatUnits, parseUnits } from "viem";
import { exactRequirementsFor } from "../self-settled.js";
import { ownLaneNetworks } from "../networks.js";
import {
  buildOpenApi,
  PAID_ROUTE_NAMES,
  paymentPrice,
  wellKnownX402,
  type PaymentPrice,
} from "./openapi.js";

type Operation = {
  operationId: string;
  "x-price-usd"?: string;
  description: string;
  parameters?: { name: string; in: string; required: boolean; schema: Record<string, unknown> }[];
  requestBody?: {
    content: {
      "application/json": { schema: { properties: Record<string, unknown>; required: string[] } };
    };
  };
  responses: Record<string, unknown>;
};
type Doc = {
  openapi: string;
  info: Record<string, unknown> & { description: string };
  servers: { url: string }[];
  paths: Record<string, Record<string, Operation>>;
};

const doc = (profile: NetworkProfile): Doc =>
  buildOpenApi({ profile, origin: "https://mcp.example" }) as unknown as Doc;

const keysOf = (tool: keyof typeof TOOL_INPUT_SHAPES) =>
  Object.keys(TOOL_INPUT_SHAPES[tool]).sort();
const requiredOf = (tool: keyof typeof TOOL_INPUT_SHAPES) =>
  Object.entries(TOOL_INPUT_SHAPES[tool])
    .filter(([, schema]) => !(schema as z.ZodTypeAny).isOptional())
    .map(([key]) => key)
    .sort();

describe("buildOpenApi", () => {
  it("is an OpenAPI 3.1 document served from the origin it was asked for", () => {
    const d = doc("testnet");
    expect(d.openapi).toBe("3.1.0");
    expect(d.servers).toEqual([{ url: "https://mcp.example" }]);
  });

  describe("agrees with the tools' own input shapes, so the spec cannot drift from what is validated", () => {
    it.each([
      ["/v1/quote", "get_quote"],
      ["/v1/convert", "convert"],
      ["/v1/cost-per-correct-answer", "cost_per_correct_answer"],
    ] as const)(
      "%s: query parameters and body properties are exactly the tool's arguments",
      (path, tool) => {
        const ops = doc("testnet").paths[path] as Record<string, Operation>;
        const get = ops.get as Operation;
        const post = ops.post as Operation;
        expect((get.parameters ?? []).map((p) => p.name).sort()).toEqual(keysOf(tool));
        expect(
          (get.parameters ?? [])
            .filter((p) => p.required)
            .map((p) => p.name)
            .sort(),
        ).toEqual(requiredOf(tool));
        const body = post.requestBody?.content["application/json"].schema;
        expect(Object.keys(body?.properties ?? {}).sort()).toEqual(keysOf(tool));
        expect([...(body?.required ?? [])].sort()).toEqual(requiredOf(tool));
      },
    );

    it("/v1/index: optional date and version, as get_index takes", () => {
      const get = doc("testnet").paths["/v1/index"]?.get as Operation;
      expect((get.parameters ?? []).map((p) => p.name).sort()).toEqual(keysOf("get_index"));
      expect((get.parameters ?? []).every((p) => !p.required)).toBe(true);
    });

    it("/v1/verify-receipt: the body is chain, tx_hash and quote, all required", () => {
      const post = doc("testnet").paths["/v1/verify-receipt"]?.post as Operation;
      const body = post.requestBody?.content["application/json"].schema;
      expect(Object.keys(body?.properties ?? {}).sort()).toEqual(keysOf("verify_receipt"));
      expect([...(body?.required ?? [])].sort()).toEqual(requiredOf("verify_receipt"));
    });

    it("lists the task classes and receipt chains the tools accept, no more and no fewer", () => {
      const d = doc("testnet");
      const taskParam = (d.paths["/v1/quote"]?.get as Operation).parameters?.find(
        (p) => p.name === "task_class",
      );
      expect(taskParam?.schema.enum).toEqual([...TASK_CLASSES]);
      const chain = ((d.paths["/v1/verify-receipt"]?.post as Operation).requestBody?.content[
        "application/json"
      ].schema.properties.chain ?? {}) as { enum: string[] };
      expect(chain.enum).toEqual([...SUPPORTED_VERIFY_RECEIPT_CHAINS]);
    });
  });

  it("states each paid route's price as the paywall charges it", () => {
    const d = doc("testnet");
    expect(d.paths["/v1/quote"]?.get?.["x-price-usd"]).toBe(
      TOOL_PRICES.get_quote?.replace("$", ""),
    );
    expect(d.paths["/v1/convert"]?.post?.["x-price-usd"]).toBe(
      TOOL_PRICES.convert?.replace("$", ""),
    );
    expect(d.paths["/v1/verify-receipt"]?.post?.["x-price-usd"]).toBe(
      TOOL_PRICES.verify_receipt?.replace("$", ""),
    );
    expect(d.paths["/v1/cost-per-correct-answer"]?.get?.["x-price-usd"]).toBe(
      TOOL_PRICES.cost_per_correct_answer?.replace("$", ""),
    );
    expect(TOOL_PRICES.cost_per_correct_answer).toBe("$0.002");
    expect(d.paths["/v1/index"]?.get?.["x-price-usd"]).toBeUndefined();
  });

  it("meets x402scan's discovery spec: a contact, the free route marked free, a price on every paid operation", () => {
    for (const profile of ["testnet", "mainnet"] as const) {
      const d = doc(profile) as unknown as {
        info: { contact?: { email?: string } };
        paths: Record<string, Record<string, Record<string, unknown>>>;
      };
      expect(d.info.contact?.email).toBe("contact@touchstoneassay.com");
      expect(d.paths["/v1/index"]?.get?.security).toEqual([]);
      expect(d.paths["/v1/index"]?.get).not.toHaveProperty("x-payment-info");
      let paidOperations = 0;
      for (const [path, operations] of Object.entries(d.paths)) {
        for (const [method, op] of Object.entries(operations)) {
          if (op["x-price-usd"] === undefined) continue;
          paidOperations++;
          const info = op["x-payment-info"] as { protocols: string[]; price: PaymentPrice };
          expect(info.protocols, `${method} ${path}`).toEqual(["x402"]);
          expect(info.price, `${method} ${path}`).toEqual(paymentPrice(String(op["x-price-usd"]), profile));
          // The two shapes the spec allows: a fixed amount, or a dynamic min and max.
          expect(Object.keys(info.price).sort()).toEqual(
            info.price.mode === "fixed" ? ["amount", "currency", "mode"] : ["currency", "max", "min", "mode"],
          );
        }
      }
      expect(paidOperations).toBeGreaterThanOrEqual(6); // quote, convert, cost per correct answer: GET and POST each
    }
  });

  it("documents the 402 challenge on every paid operation and not on the free one", () => {
    const d = doc("testnet");
    for (const [path, method] of [
      ["/v1/quote", "get"],
      ["/v1/quote", "post"],
      ["/v1/convert", "get"],
      ["/v1/convert", "post"],
      ["/v1/verify-receipt", "post"],
    ] as const) {
      expect(d.paths[path]?.[method]?.responses).toHaveProperty("402");
    }
    expect(d.paths["/v1/index"]?.get?.responses).not.toHaveProperty("402");
  });

  describe("names only what the profile can deliver", () => {
    it("testnet: every route, and exactly the testnet networks", () => {
      const d = doc("testnet");
      expect(Object.keys(d.paths).sort()).toEqual([
        "/v1/convert",
        "/v1/cost-per-correct-answer",
        "/v1/index",
        "/v1/quote",
        "/v1/verify-receipt",
      ]);
      expect(d.info["x-touchstone-networks"]).toEqual([
        ...PROFILES.testnet.circle.networks,
        ...PROFILES.testnet.selfSettled.map((n) => n.network),
      ]);
    });

    it("mainnet: no verify-receipt, and exactly the mainnet networks", () => {
      const d = doc("mainnet");
      expect(Object.keys(d.paths).sort()).toEqual([
        "/v1/convert",
        "/v1/cost-per-correct-answer",
        "/v1/index",
        "/v1/quote",
      ]);
      expect(d.info["x-touchstone-networks"]).toEqual([
        ...PROFILES.mainnet.circle.networks,
        ...PROFILES.mainnet.selfSettled.map((n) => n.network),
      ]);
    });

    it("never lets a testnet spec name a mainnet network, or the reverse", () => {
      const mainnetIds = [
        ...PROFILES.mainnet.circle.networks,
        ...PROFILES.mainnet.selfSettled.map((n) => n.network),
      ];
      const testnetIds = [
        ...PROFILES.testnet.circle.networks,
        ...PROFILES.testnet.selfSettled.map((n) => n.network),
      ];
      const testnet = doc("testnet").info["x-touchstone-networks"] as string[];
      const mainnet = doc("mainnet").info["x-touchstone-networks"] as string[];
      expect(testnet.some((n) => mainnetIds.includes(n))).toBe(false);
      expect(mainnet.some((n) => testnetIds.includes(n))).toBe(false);
    });

    it("says what Kite's per-call floor is, from the same constant the paywall uses", () => {
      const kite = PROFILES.testnet.selfSettled[0];
      expect(doc("testnet").paths["/v1/quote"]?.get?.description).toContain(
        `charges at least $${kite?.minimumPriceUsd}`,
      );
    });

    it("on mainnet, states the standard route's $0.002 minimum on Base, and names Base only once", () => {
      const d = doc("mainnet");
      expect(d.paths["/v1/quote"]?.get?.description).toContain(
        "Base, plain USDC (standard x402, no Gateway deposit) (eip155:8453) charges at least $0.002",
      );
      expect(d.info["x-touchstone-networks"]).toEqual(["eip155:8453", "eip155:5042"]);
    });

    it("on mainnet, where Kite is held back, mentions no Kite network or floor", () => {
      const text = JSON.stringify(doc("mainnet"));
      expect(text).not.toMatch(/Kite|eip155:2366/);
    });
  });

  it("never uses a word CLAUDE.md bans from listings and docs", () => {
    for (const profile of ["testnet", "mainnet", "base-sepolia"] as const) {
      expect(JSON.stringify(doc(profile))).not.toMatch(
        /backed by|\bpeg\b|invest|real-time|oracle|AIXD/i,
      );
    }
  });
});

describe("the OpenAPI description agents and Circle's reviewers read", () => {
  it("spells out SIU and says it is not a currency or a token", () => {
    const description = (doc("mainnet") as unknown as { info: { description: string } }).info
      .description;
    expect(description).toContain("SIU (Standard Inference Unit)");
    expect(description).toContain("not a currency or a token");
  });

  it("says verified AI work, from the shared phrase, never AI inference", () => {
    for (const p of ["mainnet", "testnet"] as const) {
      expect(doc(p).info.description).toContain(DATED_SIU_PHRASE);
      expect(doc(p).info.description).not.toMatch(/AI inference/);
    }
  });
});

describe("POST /v1/ask in the OpenAPI document", () => {
  it("is listed, free, only when offered", () => {
    const without = buildOpenApi({ profile: "mainnet", origin: "https://mcp.example" }) as unknown as Doc;
    expect(without.paths["/v1/ask"]).toBeUndefined();
    const withAsk = buildOpenApi({ profile: "mainnet", origin: "https://mcp.example", ask: true }) as unknown as Doc;
    const post = withAsk.paths["/v1/ask"]?.post as (Operation & { security?: unknown[] }) | undefined;
    expect(post?.security).toEqual([]);
    expect(post?.["x-price-usd"]).toBeUndefined();
    expect(post?.requestBody?.content["application/json"]).toBeDefined();
  });
});

// What the 402 really asks, per profile and tool: Circle's Gateway asks the tool's price, and each
// network settled one transaction per call asks what ../self-settled.ts's exactRequirementsFor puts
// in its offer. Read from that function, not restated, so the document follows the paywall.
const PAY_TO = "0x0000000000000000000000000000000000000001";
function offeredUsd(profile: NetworkProfile, price: string): string[] {
  const config = PROFILES[profile];
  return [
    ...(config.circle.networks.length > 0 ? [price.replace(/^\$/, "")] : []),
    ...ownLaneNetworks(config).map((n) =>
      formatUnits(BigInt(exactRequirementsFor(n, price, PAY_TO).amount), n.decimals),
    ),
  ];
}
const micros = (usd: string): bigint => parseUnits(usd, 6);
const lowest = (xs: bigint[]) => xs.reduce((a, b) => (b < a ? b : a));
const highest = (xs: bigint[]) => xs.reduce((a, b) => (b > a ? b : a));

describe("the price x-payment-info states", () => {
  it("is the lowest to the highest amount the 402 offers, on every profile and every paid tool", () => {
    for (const profile of ["mainnet", "testnet", "base-sepolia"] as const) {
      for (const price of Object.values(TOOL_PRICES)) {
        const offered = offeredUsd(profile, price).map(micros);
        const stated = paymentPrice(price, profile);
        const [min, max] =
          stated.mode === "fixed" ? [stated.amount, stated.amount] : [stated.min, stated.max];
        expect(micros(min), `${profile} ${price} min`).toBe(lowest(offered));
        expect(micros(max), `${profile} ${price} max`).toBe(highest(offered));
      }
    }
  });

  it("on mainnet: quote and convert $0.001 to $0.002 (Gateway, then the standard route's floor), cost per correct answer a fixed $0.002", () => {
    const d = doc("mainnet") as unknown as { paths: Record<string, Record<string, Record<string, unknown>>> };
    const range = { protocols: ["x402"], price: { mode: "dynamic", currency: "USD", min: "0.001", max: "0.002" } };
    expect(d.paths["/v1/quote"]?.get?.["x-payment-info"]).toEqual(range);
    expect(d.paths["/v1/quote"]?.post?.["x-payment-info"]).toEqual(range);
    expect(d.paths["/v1/convert"]?.get?.["x-payment-info"]).toEqual(range);
    expect(d.paths["/v1/cost-per-correct-answer"]?.get?.["x-payment-info"]).toEqual({
      protocols: ["x402"],
      price: { mode: "fixed", currency: "USD", amount: "0.002" },
    });
  });

  it("is fixed where every network asks the same amount (base-sepolia: Circle's Gateway only)", () => {
    for (const price of Object.values(TOOL_PRICES)) {
      expect(paymentPrice(price, "base-sepolia")).toEqual({
        mode: "fixed",
        currency: "USD",
        amount: price.replace(/^\$/, ""),
      });
    }
  });
});

describe("info.x-guidance, how an agent uses the API", () => {
  const guidanceOf = (d: Doc) => String(d.info["x-guidance"]);

  it("names every route the document lists, each paid one with the price its x-payment-info states", () => {
    for (const profile of ["mainnet", "testnet"] as const) {
      const d = buildOpenApi({ profile, origin: "https://mcp.example", ask: true, refunds: true }) as unknown as Doc;
      const text = guidanceOf(d);
      for (const [path, operations] of Object.entries(d.paths)) {
        expect(text, `${profile} ${path}`).toContain(` ${path}: `);
        const op = (operations.get ?? Object.values(operations)[0]) as unknown as Record<string, unknown>;
        const info = op["x-payment-info"] as { price: PaymentPrice } | undefined;
        if (!info) continue;
        const p = info.price;
        expect(text, `${profile} ${path}`).toContain(p.mode === "fixed" ? `($${p.amount})` : `($${p.min} to $${p.max})`);
      }
      expect(text).toContain("MCP at /mcp");
    }
  });

  it("on mainnet, names Circle's Gateway on Base and Arc and the standard route's floor, and no route mainnet holds back", () => {
    const text = guidanceOf(doc("mainnet"));
    expect(text).toContain("Circle Gateway on Base (eip155:8453) or Arc (eip155:5042)");
    expect(text).toContain("at least $0.002 per call");
    expect(text).toContain("GET /v1/quote: Quote one task class on one model ($0.001 to $0.002)");
    expect(text).not.toContain("verify-receipt");
  });
});

describe("GET /.well-known/x402's list", () => {
  it("is every paid route, as an absolute URL on the document's origin with a name and a description, and the guidance as instructions", () => {
    const mainnet = doc("mainnet");
    expect(wellKnownX402(mainnet as never)).toEqual({
      version: 1,
      resources: [
        {
          url: "https://mcp.example/v1/quote",
          name: "Touchstone Assay: Dated SIU quote",
          description: "Quote one task class on one model. $0.001 to $0.002 in USDC per call over x402.",
        },
        {
          url: "https://mcp.example/v1/convert",
          name: "Touchstone Assay: token cost in SIU",
          description: "Convert token counts into SIU and USD. $0.001 to $0.002 in USDC per call over x402.",
        },
        {
          url: "https://mcp.example/v1/cost-per-correct-answer",
          name: "Touchstone Assay: cost per correct answer",
          description: "Rank models by cost per correct answer for one task class. $0.002 in USDC per call over x402.",
        },
      ],
      instructions: mainnet.info["x-guidance"],
    });
    expect(wellKnownX402(doc("testnet") as never).resources.map((r) => r.url)).toContain(
      "https://mcp.example/v1/verify-receipt",
    );
  });

  it("has a short name for every paid route any profile offers", () => {
    for (const profile of ["mainnet", "testnet", "base-sepolia"] as const) {
      for (const [path, operations] of Object.entries(doc(profile).paths)) {
        const paid = Object.values(operations).some((op) => (op as unknown as Record<string, unknown>)["x-payment-info"]);
        if (paid) expect(PAID_ROUTE_NAMES[path], `${profile} ${path}`).toBeDefined();
      }
    }
  });

  it("never lists a free route", () => {
    const d = buildOpenApi({ profile: "testnet", origin: "https://mcp.example", ask: true, refunds: true });
    const urls = wellKnownX402(d).resources.map((r) => r.url).join(" ");
    expect(urls).not.toMatch(/\/v1\/(index|ask|refunds)/);
  });
});
